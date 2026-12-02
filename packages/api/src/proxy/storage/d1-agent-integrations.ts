import type { AgentIntegration } from "../application/agent-integration-access";

type Row = Omit<AgentIntegration, "available"> & { available: number };

export class D1AgentIntegrations {
  constructor(private db: D1Database, private tenant: string) {}

  private prepare(sql: string, ...values: (string | number)[]) {
    return this.db.prepare(sql).bind(this.tenant, ...values);
  }

  async list() {
    const { results } = await this.prepare("SELECT * FROM agent_integrations WHERE tenant_id=?1 ORDER BY name,id").all<Row>();
    return results.map(row => ({ ...row, available: row.available === 1 }));
  }

  async get(id: string) {
    const row = await this.prepare("SELECT * FROM agent_integrations WHERE tenant_id=?1 AND id=?2", id).first<Row>();
    return row && { ...row, available: row.available === 1 };
  }

  async forCredential(kind: AgentIntegration["kind"], credentialId: string) {
    const row = await this.prepare("SELECT * FROM agent_integrations WHERE tenant_id=?1 AND kind=?2 AND credential_id=?3",
      kind, credentialId).first<Row>();
    return row && { ...row, available: row.available === 1 };
  }

  async updatePolicy(id: string, policy: AgentIntegration["policy"], revision: number) {
    return this.prepare(`UPDATE agent_integrations SET policy=?3,revision=revision+1,
      epoch=epoch+(policy<>'disabled' AND ?3='disabled'),operation_epoch=operation_epoch+(policy<>'disabled' AND ?3='disabled')
      WHERE tenant_id=?1 AND id=?2 AND revision=?4 RETURNING id`, id, policy, revision).first();
  }
}
