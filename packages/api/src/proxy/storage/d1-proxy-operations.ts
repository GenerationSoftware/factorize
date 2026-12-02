export type ProxyOperation = {
  tenant_id: string; id: string; identity_id: string; integration_id: string; integration_epoch: number;
  encrypted_auth: string; state: "queued" | "running" | "complete" | "failed" | "canceled" | "uncertain";
  size: number; status: number | null; error_code: string | null; error_message: string | null;
  effects_uncertain: boolean; expires_at: Date;
};
type Row = Omit<ProxyOperation, "effects_uncertain" | "expires_at"> &
  { effects_uncertain: number; expires_at: number; request_digest: string; request_ready: number; request_parts: number };
const decode = (row: Row) => ({ ...row, effects_uncertain: row.effects_uncertain === 1, expires_at: new Date(row.expires_at) });
const target = "tenant_id=?1 AND id=?2";
export const operationRequestKey = (row: Pick<ProxyOperation, "tenant_id" | "identity_id" | "id">) =>
  `agent-requests/${row.tenant_id}/${row.identity_id}/${row.id}`;

export class D1ProxyOperations {
  constructor(private db: D1Database, private tenant: string) {}

  private prepare(query: string, ...values: (string | number | null)[]) {
    return this.db.prepare(query).bind(this.tenant, ...values);
  }

  async reserve(id: string, identity: string, integration: string, epoch: number, idempotency: string, digest: string, auth: string) {
    const now = Date.now();
    const row = await this.prepare(`INSERT INTO proxy_operations
      (tenant_id,id,identity_id,integration_id,integration_epoch,idempotency_key,request_digest,encrypted_auth,created_at,updated_at,expires_at)
      VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9,?9+1800000)
      ON CONFLICT(tenant_id,identity_id,idempotency_key) DO UPDATE SET idempotency_key=excluded.idempotency_key
      RETURNING *`, id,identity,integration,epoch,idempotency,digest,auth,now).first<Row>();
    if (!row) throw new Error("Proxy operation reservation returned no record");
    return decode(row);
  }

  async stage(row: ProxyOperation, responseKey: string, parts: number) {
    const now = Date.now();
    const [, saved] = await this.db.batch([
      this.prepare(`INSERT INTO agent_proxy_responses(tenant_id,id,identity_id,integration_id,integration_epoch,object_key,expires_at)
        SELECT tenant_id,id,identity_id,integration_id,integration_epoch,?3,expires_at FROM proxy_operations
        WHERE ${target} AND expires_at>?4 AND state='queued' ON CONFLICT (tenant_id,id) DO NOTHING`, row.id,responseKey,now),
      this.prepare(`UPDATE proxy_operations SET request_ready=1,request_parts=?4
        WHERE ${target} AND state='queued' AND expires_at>?3 RETURNING id`, row.id,now,parts),
    ]);
    return saved.results.length > 0;
  }

  async get(id: string, identity: string) {
    const row = await this.prepare(`SELECT * FROM proxy_operations WHERE ${target}
      AND identity_id=?3 AND expires_at>?4 AND request_ready=1`, id,identity,Date.now()).first<Row>();
    return row && decode(row);
  }

  cancel(id: string) {
    return this.prepare(`UPDATE proxy_operations SET state='canceled',effects_uncertain=state='running',
      error_code='canceled',error_message='Operation canceled. An upstream write may already have taken effect.',updated_at=?3
      WHERE ${target} AND state IN ('queued','running')`, id,Date.now()).run();
  }

  async claim(id: string) {
    const row = await this.prepare(`UPDATE proxy_operations SET state='running',started_at=?3,updated_at=?3
      WHERE ${target} AND state='queued' AND expires_at>?3 AND request_ready=1 RETURNING *`, id,Date.now()).first<Row>();
    return row && decode(row);
  }

  markInterrupted(id: string) {
    return this.prepare(`UPDATE proxy_operations SET state='uncertain',effects_uncertain=1,error_code='interrupted',
      error_message='Execution was interrupted; the upstream effect is uncertain. This request will not be replayed.',updated_at=?3
      WHERE ${target} AND state='running' AND updated_at<?3-30000`, id,Date.now()).run();
  }

  status(id: string) {
    return this.prepare(`SELECT state,expires_at FROM proxy_operations WHERE ${target}`, id)
      .first<{ state: ProxyOperation["state"]; expires_at: number }>();
  }

  heartbeat(id: string) {
    return this.prepare(`UPDATE proxy_operations SET updated_at=?3 WHERE ${target} AND state='running'`, id,Date.now()).run();
  }

  updateHeaders(id: string, status: number, headers: Record<string,string>) {
    return this.prepare(`UPDATE proxy_operations SET status=?3,headers=?4 WHERE ${target} AND state='running'`,
      id,status,JSON.stringify(headers)).run();
  }

  append(id: string, size: number) {
    return this.prepare(`UPDATE proxy_operations SET size=?3,updated_at=?4 WHERE ${target} AND state='running' RETURNING id`,
      id,size,Date.now()).first();
  }

  complete(id: string, size: number) {
    return this.prepare(`UPDATE proxy_operations SET state='complete',size=?3,updated_at=?4 WHERE ${target} AND state='running'`,
      id,size,Date.now()).run();
  }

  fail(id: string, code: string, message: string) {
    return this.prepare(`UPDATE proxy_operations SET state='failed',error_code=?3,error_message=?4,
      effects_uncertain=1,updated_at=?5 WHERE ${target} AND state='running'`, id,code,message,Date.now()).run();
  }
}
