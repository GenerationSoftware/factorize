import { proxyLimits } from "../../config/limits";

export type ProxyPayload = {
  tenant_id: string; id: string; identity_id: string; owner_user_id: string; name: string; media_type: string;
  size: number; declared_size: number | null; state: "pending" | "uploading" | "finalizing" | "ready";
  sha256: string | null; expires_at: Date; lease_id: string | null;
};
type D1Payload = Omit<ProxyPayload, "expires_at"> & { expires_at: number };
const target = "tenant_id=?1 AND id=?2";
const decoded = (row: D1Payload) => ({ ...row, expires_at: new Date(row.expires_at) });

export class D1ProxyPayloads {
  constructor(private db: D1Database, private tenant: string) {}

  private prepare(sql: string, ...values: (string | number | null)[]) {
    return this.db.prepare(sql).bind(this.tenant, ...values);
  }

  async find(id: string) {
    const row = await this.prepare(`SELECT * FROM proxy_payloads WHERE ${target} AND expires_at>?3`,
      id,Date.now()).first<D1Payload>();
    return row && decoded(row);
  }

  async browserMayUpload(user: string, version: number, identity: string) {
    return !!(await this.prepare(`SELECT 1 FROM agent_identities a
      JOIN oauth_installations i ON (i.tenant_id,i.user_id,i.id,i.active_grant_id,i.active_session_version)=
        (a.tenant_id,a.user_id,a.installation_id,a.subject,a.session_version)
      JOIN native_accounts n ON (n.tenant_id,n.user_id,n.session_version)=(a.tenant_id,a.user_id,a.session_version)
      JOIN auth_users u ON u.id=n.user_id AND u.email_verified=1
      WHERE a.tenant_id=?1 AND a.user_id=?2 AND a.session_version=?3 AND a.id=?4
        AND a.kind='oauth' AND i.revoked_at IS NULL
        AND EXISTS(SELECT 1 FROM json_each(i.active_scopes) WHERE value='proxy:use')
        AND EXISTS(SELECT 1 FROM json_each(i.selected_scopes) WHERE value='proxy:use')`,
      user,version,identity).first());
  }

  async create(identity: string, user: string, name: string, media: string, size: number | null) {
    const row = await this.prepare(`INSERT INTO proxy_payloads
      (tenant_id,id,identity_id,owner_user_id,name,media_type,declared_size,expires_at)
      VALUES (?1,?2,?3,?4,?5,?6,?7,?8) RETURNING *`,
      crypto.randomUUID(),identity,user,name,media,size,Date.now()+1800_000).first<D1Payload>();
    if (!row) throw new Error("Proxy payload creation did not return a record");
    return decoded(row);
  }

  chunk(id: string, offset: number) {
    return this.prepare(`SELECT byte_size,sha256,object_key FROM proxy_payload_chunks
      WHERE tenant_id=?1 AND payload_id=?2 AND byte_offset=?3`, id,offset)
      .first<{ byte_size: number; sha256: string; object_key: string }>();
  }

  append(id: string, offset: number, size: number, hash: string, key: string, lease: string | null) {
    return this.prepare(`INSERT INTO proxy_payload_chunks(tenant_id,payload_id,byte_offset,byte_size,sha256,object_key)
      SELECT ?1,?2,?3,?4,?5,?6 FROM proxy_payloads WHERE ${target} AND expires_at>?7
        AND (state='pending' OR (state='uploading' AND lease_id=?8 AND lease_expires_at>?7))
        AND size=?3 AND size+?4<=?9 AND (declared_size IS NULL OR size+?4<=declared_size)
      ON CONFLICT DO NOTHING RETURNING payload_id`, id,offset,size,hash,key,Date.now(),lease,proxyLimits.requestBytes).first();
  }

  async startFinalization(id: string, lease: string) {
    const row = await this.prepare(`UPDATE proxy_payloads SET state='finalizing',lease_id=?3,lease_expires_at=?4+300000
      WHERE ${target} AND expires_at>?4 AND (state='pending' OR (state='uploading' AND lease_id=?3 AND lease_expires_at>?4))
        AND (declared_size IS NULL OR size=declared_size) RETURNING *`, id,lease,Date.now()).first<D1Payload>();
    return row && decoded(row);
  }

  finishFinalization(id: string, lease: string, sha: string) {
    return this.prepare(`UPDATE proxy_payloads SET state='ready',sha256=?4,lease_id=NULL,lease_expires_at=NULL
      WHERE ${target} AND state='finalizing' AND lease_id=?3 AND expires_at>?5 RETURNING id`, id,lease,sha,Date.now()).first();
  }

  claimUpload(id: string, lease: string) {
    return this.prepare(`UPDATE proxy_payloads SET state='uploading',lease_id=?3,lease_expires_at=?4+300000
      WHERE ${target} AND state='pending' AND size=0 AND expires_at>?4 RETURNING id`, id,lease,Date.now()).first();
  }

  release(id: string, lease: string) {
    return this.prepare(`UPDATE proxy_payloads SET state='pending',lease_id=NULL,lease_expires_at=NULL
      WHERE ${target} AND lease_id=?3 AND state IN ('uploading','finalizing')`, id,lease).run();
  }
}
