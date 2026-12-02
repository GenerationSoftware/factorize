import { subscriptionLimits } from "../../config/limits";

const leaseMs = 60_000;
const maxAttempts = subscriptionLimits.maxDeliveryAttempts;

type DeliveryClaim = {
  tenant_id: string;
  subscription_id: string;
  occurrence_id: string;
  generation: string;
  claim_id: string;
  attempts: number;
};

export async function claimD1Delivery(db: D1Database, now = Date.now()) {
  return db.prepare(`UPDATE mcp_event_deliveries
    SET status='sending', claim_id=?3, next_attempt_at=?2, attempts=min(attempts+1, ?4), updated_at=?1
    WHERE (tenant_id,subscription_id,occurrence_id) = (
      SELECT d.tenant_id,d.subscription_id,d.occurrence_id
      FROM mcp_event_deliveries d JOIN active_mcp_event_subscriptions s
        ON (s.tenant_id,s.id,s.generation)=(d.tenant_id,d.subscription_id,d.generation)
      WHERE d.status IN ('pending','sending') AND s.expires_at>?1
        AND d.next_attempt_at<=?1 AND (s.cooldown_until IS NULL OR s.cooldown_until<=?1)
      ORDER BY max(d.next_attempt_at,coalesce(s.cooldown_until,d.next_attempt_at)),
        d.tenant_id,d.subscription_id,d.occurrence_id LIMIT 1
    )
    RETURNING tenant_id,subscription_id,occurrence_id,generation,claim_id,attempts`)
    .bind(now, now + leaseMs, crypto.randomUUID(), maxAttempts + 1).first<DeliveryClaim>();
}

// Use immediately before outbound dispatch, after other authorization checks.
// Revocation can prevent new dispatch decisions while a send is in flight.
export async function canDispatchD1Delivery(db: D1Database, claim: DeliveryClaim, now = Date.now()) {
  return (await db.prepare(`SELECT 1 FROM mcp_event_deliveries d JOIN active_mcp_event_subscriptions s
    ON (s.tenant_id,s.id,s.generation)=(d.tenant_id,d.subscription_id,d.generation)
    WHERE (d.tenant_id,d.subscription_id,d.occurrence_id,d.generation,d.claim_id)=(?1,?2,?3,?4,?5)
      AND d.status='sending' AND d.attempts<=?7 AND d.next_attempt_at>?6 AND s.expires_at>?6
      AND (s.cooldown_until IS NULL OR s.cooldown_until<=?6)`)
    .bind(...claimKey(claim), now, maxAttempts).first()) !== null;
}

export async function finishD1Delivery(db: D1Database, claim: DeliveryClaim, outcome: {
  status: "pending" | "accepted" | "failed";
  reason: string;
  nextAttemptAt: number;
  httpStatus?: number;
}, now = Date.now()) {
  const result = await db.prepare(`UPDATE mcp_event_deliveries SET claim_id=NULL,status=?6,last_outcome=?7,next_attempt_at=?8,updated_at=?9,http_status=?10
    WHERE (tenant_id,subscription_id,occurrence_id,generation,claim_id)=(?1,?2,?3,?4,?5)
      AND status='sending' AND next_attempt_at>?9
      AND EXISTS (SELECT 1 FROM mcp_event_subscriptions WHERE (tenant_id,id,generation)=(?1,?2,?4))`)
    .bind(...claimKey(claim), outcome.status, outcome.reason, outcome.nextAttemptAt, now, outcome.httpStatus ?? null).run();
  return result.meta.changes === 1;
}

function claimKey(claim: DeliveryClaim) {
  return [claim.tenant_id, claim.subscription_id, claim.occurrence_id, claim.generation, claim.claim_id] as const;
}
