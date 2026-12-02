import { subscriptionLimits } from "../../config/limits";

const leaseMs = 60_000;
const maxAttempts = subscriptionLimits.maxDeliveryAttempts;
const maxRecoveryAttempts = subscriptionLimits.maxRecoveryAttempts;
const due = "CASE WHEN d.status='accepted' THEN d.ack_due_at ELSE d.next_attempt_at END";
const ready = "((d.status IN ('pending','sending') AND d.ack_state IS NOT 'processed') OR (d.status='accepted' AND d.ack_state='awaiting_ack' AND d.ack_epoch=s.ack_epoch))";
const paced = `max(${due},COALESCE(s.cooldown_until,${due}))`;
const activeJoin = `FROM mcp_event_deliveries d JOIN active_mcp_event_subscriptions s
  ON (s.tenant_id,s.id,s.generation)=(d.tenant_id,d.subscription_id,d.generation)`;

export type D1DeliveryClaim = {
  tenant_id: string; subscription_id: string; occurrence_id: string;
  generation: string; claim_id: string; attempts: number;
  status: "sending" | "accepted"; recovery_attempts: number; recovery_event_id: string | null;
};

export async function claimD1Delivery(db: D1Database, now = Date.now()) {
  return db.prepare(`UPDATE mcp_event_deliveries SET claim_id=?3,
    status=CASE WHEN status='accepted' THEN status ELSE 'sending' END,
    attempts=CASE WHEN status='accepted' THEN attempts ELSE min(attempts+1,?4) END,
    recovery_attempts=CASE WHEN status='accepted' THEN min(recovery_attempts+1,?5) ELSE recovery_attempts END,
    recovery_event_id=CASE WHEN status='accepted' THEN COALESCE(recovery_event_id,?6) END,
    next_attempt_at=CASE WHEN status='accepted' THEN next_attempt_at ELSE ?2 END,
    ack_due_at=CASE WHEN status='accepted' THEN ?2 ELSE ack_due_at END,
    updated_at=CASE WHEN status='accepted' THEN updated_at ELSE ?1 END
    WHERE (tenant_id,subscription_id,occurrence_id)=(
      SELECT d.tenant_id,d.subscription_id,d.occurrence_id ${activeJoin}
      WHERE ${ready} AND s.expires_at>?1 AND ${paced}<=?1
      ORDER BY ${paced},d.tenant_id,d.subscription_id,d.occurrence_id LIMIT 1)
    RETURNING tenant_id,subscription_id,occurrence_id,generation,claim_id,attempts,status,recovery_attempts,recovery_event_id`)
    .bind(now,now+leaseMs,crypto.randomUUID(),maxAttempts+1,maxRecoveryAttempts+1,crypto.randomUUID())
    .first<D1DeliveryClaim>();
}

export async function nextD1DeliveryDelay(db: D1Database, now = Date.now()) {
  const next = await db.prepare(`SELECT min(${paced}) AS next ${activeJoin} WHERE ${ready} AND s.expires_at>?1`)
    .bind(now).first<number>("next");
  return next === null ? 60_000 : Math.min(60_000,Math.max(100,next-now));
}

type Dispatch = {
  callback_url: string; arguments: string; encrypted_secret: string; previous_encrypted_secret: string | null;
  rotated_at: number | null; ack_timeout_seconds: number; active_grant_id: string; active_session_version: number;
  user_id: string; grant_id: string; client_id: string; definition_id: string; occurred_at: number;
};

// Read immediately before dispatch. A grant revoked after this decision can
// leave a send in flight, while its old claim cannot overwrite new state.
export function readD1Dispatch(db: D1Database, claim: D1DeliveryClaim, now = Date.now()) {
  return db.prepare(`SELECT s.callback_url,s.arguments,s.encrypted_secret,s.previous_encrypted_secret,s.rotated_at,
    s.ack_timeout_seconds,s.active_grant_id,s.active_session_version,s.user_id,s.grant_id,s.client_id,s.definition_id,o.occurred_at
    ${activeJoin} JOIN event_occurrences o ON (o.tenant_id,o.id,o.definition_id)=(d.tenant_id,d.occurrence_id,s.definition_id)
    WHERE (d.tenant_id,d.subscription_id,d.occurrence_id,d.generation,d.claim_id)=(?1,?2,?3,?4,?5)
      AND ${ready} AND ${due}>?6 AND s.expires_at>?6 AND (s.cooldown_until IS NULL OR s.cooldown_until<=?6)`)
    .bind(...claimKey(claim),now).first<Dispatch>();
}

export async function canDispatchD1Delivery(db: D1Database, claim: D1DeliveryClaim, now = Date.now()) {
  return claim.attempts<=maxAttempts && !!await readD1Dispatch(db,claim,now);
}

export async function finishD1Delivery(db: D1Database, claim: D1DeliveryClaim, outcome: {
  status: "pending" | "accepted" | "failed"; reason: string; nextAttemptAt: number; httpStatus?: number;
}, now = Date.now()) {
  const result = await db.prepare(`UPDATE mcp_event_deliveries AS d SET
    claim_id=NULL,status=?6,last_outcome=?7,next_attempt_at=?8,updated_at=?9,http_status=?10,
    ack_state=CASE WHEN ?6='accepted' AND ack_state='pending' AND d.ack_epoch=s.ack_epoch THEN 'awaiting_ack' ELSE ack_state END,
    ack_updated_at=CASE WHEN ?6='accepted' AND ack_state='pending' AND d.ack_epoch=s.ack_epoch THEN ?9 ELSE ack_updated_at END,
    ack_due_at=CASE WHEN ?6='accepted' AND ack_state='pending' AND d.ack_epoch=s.ack_epoch
      THEN ?9+s.ack_timeout_seconds*1000 ELSE ack_due_at END
    FROM mcp_event_subscriptions s
    WHERE (d.tenant_id,d.subscription_id,d.occurrence_id,d.generation,d.claim_id)=(?1,?2,?3,?4,?5)
      AND d.status='sending' AND d.next_attempt_at>?9
      AND (s.tenant_id,s.id,s.generation)=(d.tenant_id,d.subscription_id,d.generation)`)
    .bind(...claimKey(claim),outcome.status,outcome.reason,outcome.nextAttemptAt,now,outcome.httpStatus ?? null).run();
  return result.meta.changes===1;
}

export async function finishD1Recovery(db: D1Database, claim: D1DeliveryClaim, state: "awaiting_ack" | "exhausted",
  delayMs: number, reuseId: boolean, now = Date.now()) {
  await db.prepare(`UPDATE mcp_event_deliveries SET claim_id=NULL,ack_state=?6,ack_updated_at=?7,
    ack_due_at=CASE WHEN ?6='awaiting_ack' THEN ?8 END,recovery_event_id=CASE WHEN ?9=1 THEN recovery_event_id END
    WHERE (tenant_id,subscription_id,occurrence_id,generation,claim_id)=(?1,?2,?3,?4,?5)
      AND status='accepted' AND ack_state='awaiting_ack' AND ack_due_at>?7`)
    .bind(...claimKey(claim),state,now,now+delayMs,Number(reuseId)).run();
}

export async function deferD1Delivery(db: D1Database, claim: D1DeliveryClaim, now = Date.now()) {
  await db.prepare(`UPDATE mcp_event_deliveries SET claim_id=NULL,
    attempts=CASE WHEN status='sending' THEN max(attempts-1,0) ELSE attempts END,
    recovery_attempts=CASE WHEN status='accepted' THEN max(recovery_attempts-1,0) ELSE recovery_attempts END,
    next_attempt_at=CASE WHEN status='sending' THEN ?6 ELSE next_attempt_at END,
    ack_due_at=CASE WHEN status='accepted' AND ack_state='awaiting_ack' THEN ?6 ELSE ack_due_at END
    WHERE (tenant_id,subscription_id,occurrence_id,generation,claim_id)=(?1,?2,?3,?4,?5)`)
    .bind(...claimKey(claim),now+leaseMs).run();
}

function claimKey(claim: D1DeliveryClaim) {
  return [claim.tenant_id,claim.subscription_id,claim.occurrence_id,claim.generation,claim.claim_id] as const;
}
