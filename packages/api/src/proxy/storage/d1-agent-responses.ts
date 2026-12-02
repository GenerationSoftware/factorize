type AgentResponse = { object_key: string; size: number; integration_id: string; integration_epoch: number };

export class D1AgentResponses {
  constructor(private db: D1Database, private tenant: string) {}

  async reserve(id: string, identityId: string, integrationId: string, epoch: number, key: string, expiresAt: string) {
    await this.db.prepare(`INSERT INTO agent_proxy_responses
      (tenant_id,id,identity_id,integration_id,integration_epoch,object_key,expires_at) VALUES (?1,?2,?3,?4,?5,?6,?7)`)
      .bind(this.tenant,id,identityId,integrationId,epoch,key,Date.parse(expiresAt)).run();
  }

  async complete(id: string, size: number) {
    await this.db.prepare("UPDATE agent_proxy_responses SET size=?3 WHERE tenant_id=?1 AND id=?2")
      .bind(this.tenant,id,size).run();
  }

  get(id: string, identityId: string) {
    return this.db.prepare(`SELECT object_key,size,integration_id,integration_epoch FROM agent_proxy_responses
      WHERE tenant_id=?1 AND id=?2 AND identity_id=?3 AND expires_at>?4 AND size IS NOT NULL`)
      .bind(this.tenant,id,identityId,Date.now()).first<AgentResponse>();
  }
}

export async function expiredD1AgentResponses(db: D1Database, now: number) {
  return (await db.prepare(`SELECT tenant_id,id,object_key FROM agent_proxy_responses WHERE expires_at<=?1
    ORDER BY expires_at LIMIT 100`).bind(now).all<{ tenant_id: string; id: string; object_key: string }>()).results;
}
