const iso = (value: number | null) => value === null ? null : new Date(value).toISOString();
const sources = new Set(["manual","schedule","github","linear","cloudflare","webhook"]);
type Row = {
  id: string; definition_id: string; name: string; grant_id: string; status: string; ack_epoch: string | null;
  expires_at: number; last_cooldown_started_at: number | null; last_cooldown_ends_at: number | null;
};

export async function readD1Subscriptions(db: D1Database,tenant: string,user: string,id?: string) {
  const { results } = await db.prepare(`SELECT s.id,s.definition_id,d.name,s.grant_id,s.status,s.ack_epoch,s.expires_at,
    s.last_cooldown_started_at,s.last_cooldown_ends_at
    FROM mcp_event_subscriptions s JOIN event_definitions d ON (d.tenant_id,d.id)=(s.tenant_id,s.definition_id)
    WHERE s.tenant_id=?1 AND s.user_id=?2 AND (?3 IS NULL OR s.id=?3) ORDER BY d.name,s.id`)
    .bind(tenant,user,id ?? null).all<Row>();
  return results.map(row=>({id:row.id,eventId:row.definition_id,eventName:row.name,grantId:row.grant_id,
    status:row.status==="stopped"?"stopped":row.expires_at<=Date.now()?"expired":"active",
    acknowledgmentMode:row.ack_epoch?"required":"off",expiresAt:iso(row.expires_at),
    lastCooldownStartedAt:iso(row.last_cooldown_started_at),lastCooldownEndsAt:iso(row.last_cooldown_ends_at)}));
}

export async function readD1SubscriptionOccurrences(db: D1Database,tenant: string,user: string,id: string,limit: number,boundary?: [string,string]) {
  type Summary = { id: string; occurred_at: number; source_identity: string; delivery: string; acknowledgment: string };
  const [parent,entries] = await db.batch<Summary>([
    db.prepare("SELECT id FROM mcp_event_subscriptions WHERE (tenant_id,user_id,id)=(?1,?2,?3)").bind(tenant,user,id),
    db.prepare(`SELECT o.id,o.occurred_at,o.source_identity,d.status AS delivery,coalesce(d.ack_state,'off') AS acknowledgment
      FROM mcp_event_subscriptions s JOIN mcp_event_deliveries d ON (d.tenant_id,d.subscription_id)=(s.tenant_id,s.id)
      JOIN event_occurrences o ON (o.tenant_id,o.id)=(d.tenant_id,d.occurrence_id)
      WHERE (s.tenant_id,s.user_id,s.id)=(?1,?2,?3) AND (?4 IS NULL OR (o.occurred_at,o.id)<(?4,?5))
      ORDER BY o.occurred_at DESC,o.id DESC LIMIT ?6`).bind(tenant,user,id,boundary ? Date.parse(boundary[0]) : null,boundary?.[1] ?? null,limit+1),
  ]);
  if (!parent.results.length) return null;
  const items = entries.results.slice(0,limit).map(row=>{
    const source = row.source_identity.split(":",1)[0];
    return {id:row.id,occurredAt:new Date(row.occurred_at).toISOString(),source:sources.has(source)?source:"unknown",
      delivery:row.delivery,acknowledgment:row.acknowledgment};
  });
  const last = items.at(-1);
  return {items,nextCursor:entries.results.length>limit && last ? btoa(JSON.stringify([id,last.occurredAt,last.id])) : null};
}
