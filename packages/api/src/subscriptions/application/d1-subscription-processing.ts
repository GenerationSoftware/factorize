import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { OAuthProps } from "../../types";
import type { acknowledgeEventsInput, setProcessingAcknowledgmentsInput } from "../api/mcp-event-contracts";
import { forbidden,requestPrincipal } from "./subscription-lifecycle";

type Processing = { id: string; ack_epoch: string | null; ack_timeout_seconds: number; cooldown_until: number | null };
const fields = "id,ack_epoch,ack_timeout_seconds,cooldown_until";
const selection = `FROM active_mcp_event_subscriptions s
  WHERE (s.tenant_id,s.user_id,s.grant_id,s.client_id,s.active_grant_id,s.active_session_version,s.id)=(?1,?2,?3,?4,?5,?6,?7)
    AND s.expires_at>?8`;
const owned = `SELECT ${fields} ${selection}`;
const byEpoch = `EXISTS (SELECT 1 ${selection} AND s.generation=mcp_event_deliveries.generation AND s.ack_epoch=mcp_event_deliveries.ack_epoch)`;
const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();
const settings = (row: Processing) => ({
  subscriptionId:row.id,enabled:row.ack_epoch!==null,ackTimeoutSeconds:row.ack_timeout_seconds,cooldownUntil:iso(row.cooldown_until),
});

function scope(auth: OAuthProps,id: string) {
  const principal = requestPrincipal(auth);
  return [principal.tenant_id,principal.user_id,principal.grant_id,principal.client_id,
    principal.credential_id ?? "",principal.session_version,id,Date.now()] as const;
}

export async function getD1Processing(db: D1Database,auth: OAuthProps,id: string) {
  const row = await db.prepare(owned).bind(...scope(auth,id)).first<Processing>();
  if (!row) throw forbidden();
  return settings(row);
}

export async function setD1Processing(db: D1Database,auth: OAuthProps,input: z.infer<typeof setProcessingAcknowledgmentsInput>) {
  if (!input.enabled && input.ack_timeout_seconds!==undefined) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams,"Set an acknowledgment timeout only when enabling acknowledgments.");
  }
  const key = scope(auth,input.subscription_id);
  const [, result] = await db.batch<Processing>([
    db.prepare(`UPDATE mcp_event_deliveries SET ack_state='waived',ack_due_at=NULL,ack_updated_at=?8,recovery_event_id=NULL,
      claim_id=CASE WHEN status='accepted' THEN NULL ELSE claim_id END
      WHERE tenant_id=?1 AND subscription_id=?7 AND ?9=0 AND ${byEpoch}
        AND ack_state IN ('pending','awaiting_ack','exhausted')`).bind(...key,Number(input.enabled)),
    db.prepare(`UPDATE mcp_event_subscriptions SET
      ack_epoch=CASE WHEN ?9=1 THEN coalesce(ack_epoch,?10) END,
      ack_timeout_seconds=coalesce(?11,ack_timeout_seconds),cooldown_until=CASE WHEN ?9=1 THEN cooldown_until END
      WHERE tenant_id=?1 AND id=?7 AND EXISTS(${owned}) RETURNING ${fields}`)
      .bind(...key,Number(input.enabled),crypto.randomUUID(),input.ack_timeout_seconds ?? null),
  ]);
  if (!result.results[0]) throw forbidden();
  return settings(result.results[0]);
}

export async function acknowledgeD1Events(db: D1Database,auth: OAuthProps,input: z.infer<typeof acknowledgeEventsInput>) {
  const key = scope(auth,input.subscription_id);
  const ids = JSON.stringify(input.event_ids), operation = crypto.randomUUID();
  const cooldownEnd = key[7]+(input.cooldown_seconds ?? 0)*1000;
  const [marked,,snapshot,processed] = await db.batch<Processing & {occurrence_id:string}>([
    db.prepare(`UPDATE mcp_event_deliveries SET ack_state='processed',ack_due_at=NULL,ack_updated_at=?8,
      recovery_event_id=NULL,claim_id=CASE WHEN status='accepted' THEN NULL ELSE claim_id END,ack_operation=?10
      WHERE tenant_id=?1 AND subscription_id=?7 AND ${byEpoch}
        AND occurrence_id IN (SELECT value FROM json_each(?9)) AND ack_state IN ('pending','awaiting_ack','exhausted')
        AND (last_outcome IS NOT NULL OR status='accepted') RETURNING occurrence_id`).bind(...key,ids,operation),
    db.prepare(`UPDATE mcp_event_subscriptions SET cooldown_until=?11,last_cooldown_started_at=?8,last_cooldown_ends_at=?11
      WHERE tenant_id=?1 AND id=?7 AND ?11>?8 AND ?11>coalesce(cooldown_until,0) AND EXISTS(${owned})
      AND EXISTS(SELECT 1 FROM mcp_event_deliveries WHERE tenant_id=?1 AND subscription_id=?7 AND ack_operation=?10)`)
      .bind(...key,null,operation,cooldownEnd),
    db.prepare(owned).bind(...key),
    db.prepare(`SELECT occurrence_id FROM mcp_event_deliveries d JOIN active_mcp_event_subscriptions s
      ON (s.tenant_id,s.id,s.generation)=(d.tenant_id,d.subscription_id,d.generation)
      WHERE (s.tenant_id,s.user_id,s.grant_id,s.client_id,s.active_grant_id,s.active_session_version,s.id)=(?1,?2,?3,?4,?5,?6,?7)
      AND s.expires_at>?8 AND d.ack_state='processed' AND d.occurrence_id IN (SELECT value FROM json_each(?9))`).bind(...key,ids),
  ]);
  if (!snapshot.results[0]) throw forbidden();
  const changed = new Set(marked.results.map(row=>row.occurrence_id)), all = new Set(processed.results.map(row=>row.occurrence_id));
  return {subscriptionId:input.subscription_id,acknowledged:input.event_ids.filter(id=>changed.has(id)),
    alreadyAcknowledged:input.event_ids.filter(id=>all.has(id)&&!changed.has(id)),
    notAcknowledged:input.event_ids.filter(id=>!all.has(id)),cooldownUntil:iso(snapshot.results[0].cooldown_until)};
}

export async function replayD1Events(db: D1Database,auth: OAuthProps,id: string,ids: string[]) {
  const key = scope(auth,id);
  const [snapshot, result] = await db.batch<{occurrence_id:string}>([
    db.prepare(owned).bind(...key),
    db.prepare(`UPDATE mcp_event_deliveries SET
      next_attempt_at=CASE WHEN status='failed' THEN ?8 ELSE next_attempt_at END,
      attempts=CASE WHEN status='failed' THEN 0 ELSE attempts END,
      status=CASE WHEN status='failed' THEN 'pending' ELSE status END,
      ack_due_at=CASE WHEN status='accepted' THEN ?8 END,ack_updated_at=?8,
      recovery_attempts=CASE WHEN ack_state='exhausted' THEN 0 ELSE recovery_attempts END,
      ack_state=CASE WHEN status='accepted' THEN 'awaiting_ack' ELSE 'pending' END
      WHERE tenant_id=?1 AND subscription_id=?7 AND ${byEpoch} AND claim_id IS NULL
        AND occurrence_id IN (SELECT value FROM json_each(?9)) AND
        ((status='accepted' AND (ack_state='exhausted' OR (ack_state='awaiting_ack' AND ack_due_at>?8)))
          OR (status='failed' AND ack_state='pending')) RETURNING occurrence_id`).bind(...key,JSON.stringify(ids)),
  ]);
  if (!snapshot.results.length) throw forbidden();
  const queued = new Set(result.results.map(row=>row.occurrence_id));
  return {subscriptionId:id,queued:ids.filter(value=>queued.has(value)),notQueued:ids.filter(value=>!queued.has(value))};
}
