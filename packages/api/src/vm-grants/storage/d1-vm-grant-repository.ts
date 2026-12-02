import type { VmGrant, VmIdentityBinding, VmTarget } from "./vm-grant-repository";

type Row = Omit<VmGrant, "created_at" | "updated_at" | "activated_at" | "revoked_at" | "scopes" | "public_key"> & {
  created_at: number; updated_at: number; activated_at: number | null; revoked_at: number | null;
  scopes: string; public_key: string | null;
};
const decode = (row: Row): VmGrant => ({ ...row, created_at: new Date(row.created_at), updated_at: new Date(row.updated_at),
  activated_at: row.activated_at === null ? null : new Date(row.activated_at),
  revoked_at: row.revoked_at === null ? null : new Date(row.revoked_at),
  scopes: JSON.parse(row.scopes), public_key: row.public_key ? JSON.parse(row.public_key) : null });
const target = "tenant_id=?1 AND id=?2";
const provider = `EXISTS(SELECT 1 FROM agent_integrations p
  WHERE p.tenant_id=vm_permission_grants.tenant_id AND p.id=vm_permission_grants.provider_id
    AND p.kind=vm_permission_grants.provider_kind AND p.available=1 AND p.policy<>'disabled'
    AND p.operation_epoch=vm_permission_grants.provider_epoch)`;
const active = `activated_at IS NOT NULL AND revoked_at IS NULL AND ${provider}`;

export class D1VmGrantRepository {
  constructor(private db: D1Database, private tenant: string) {}
  private prepare(sql: string, ...args: (number | string | null)[]) { return this.db.prepare(sql).bind(this.tenant,...args); }
  private async one(statement: D1PreparedStatement) {
    const row = await statement.first<Row>();
    return row && decode(row);
  }

  async list() {
    const { results } = await this.prepare(`SELECT * FROM vm_permission_grants WHERE tenant_id=?1
      AND activated_at IS NOT NULL AND revoked_at IS NULL ORDER BY created_at DESC,id`).all<Row>();
    return results.map(decode);
  }

  get(id: string) {
    return this.one(this.prepare(`SELECT * FROM vm_permission_grants WHERE ${target}`,id));
  }

  async reserve(selected: VmTarget, key: string, scopes: string[], actor: string) {
    const grant = await this.one(this.prepare(`INSERT INTO vm_permission_grants
      (tenant_id,id,provider_id,provider_kind,provider_epoch,vm,vm_app,request_key,scopes,created_by,updated_by,created_at,updated_at)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10,?11,?11 WHERE EXISTS(
        SELECT 1 FROM agent_integrations p WHERE p.tenant_id=?1 AND p.id=?3 AND p.kind=?4 AND p.operation_epoch=?5
          AND p.available=1 AND p.policy<>'disabled')
      ON CONFLICT DO NOTHING RETURNING *`,crypto.randomUUID(),selected.provider_id,selected.provider_kind,
      selected.provider_epoch,selected.vm,selected.vm_app,key,JSON.stringify(scopes),actor,Date.now()));
    return grant ?? this.one(this.prepare("SELECT * FROM vm_permission_grants WHERE tenant_id=?1 AND request_key=?2",key));
  }

  activate(id: string, binding: VmIdentityBinding) {
    return this.one(this.prepare(`UPDATE vm_permission_grants SET machine_key=?3,issuer=?4,subject=?5,public_key=?6,
      activated_at=?7,updated_at=?7 WHERE ${target} AND activated_at IS NULL AND revoked_at IS NULL AND ${provider} RETURNING *`,
      id,binding.machine_key,binding.issuer,binding.subject,JSON.stringify(binding.public_key),Date.now()));
  }

  replace(id: string, revision: number, scopes: string[], actor: string) {
    return this.one(this.prepare(`UPDATE vm_permission_grants SET scopes=?4,preset_id=NULL,revision=revision+1,
      updated_at=?5,updated_by=?6 WHERE ${target} AND revision=?3 AND activated_at IS NOT NULL AND revoked_at IS NULL RETURNING *`,
      id,revision,JSON.stringify(scopes),Date.now(),actor));
  }

  revoke(id: string, actor: string) {
    return this.one(this.prepare(`UPDATE vm_permission_grants SET revoked_at=?3,updated_at=?3,updated_by=?4,
      cleaned_at=iif(provider_kind='fly',?3,NULL) WHERE ${target} AND revoked_at IS NULL RETURNING *`,id,Date.now(),actor));
  }
}

export async function activeD1VmGrant(db: D1Database, id: string, tenant?: string) {
  const row = await db.prepare(`SELECT * FROM vm_permission_grants WHERE id=?1 AND (?2 IS NULL OR tenant_id=?2)
    AND ${active}`).bind(id,tenant??null).first<Row>();
  return row && decode(row);
}

export async function consumeD1VmProof(db: D1Database, grant: VmGrant, proof: string, expiry: number, tokenExpiry: number) {
  const [consumed, current] = await db.batch<Row>([
    db.prepare(`INSERT INTO vm_permission_proofs(tenant_id,grant_id,proof_id,expires_at)
      SELECT tenant_id,id,?3,?4 FROM vm_permission_grants WHERE ${target} AND ${active}
        AND ?4>?5 AND ?6>?5 AND CAST(public_key AS TEXT)=?7
      ON CONFLICT DO NOTHING RETURNING grant_id`).bind(grant.tenant_id,grant.id,proof,expiry,Date.now(),tokenExpiry,JSON.stringify(grant.public_key)),
    db.prepare(`SELECT * FROM vm_permission_grants WHERE ${target} AND ${active}`).bind(grant.tenant_id,grant.id),
  ]);
  return consumed.results.length && current.results[0] ? decode(current.results[0]) : null;
}
