import type { OAuthProps } from "../../types";

type TokenMetadata = {
  id: string; name: string; scopes: string; created_at: number; expires_at: number;
  revoked_at: number | null; last_used_at: number | null;
};

const metadata = "id,name,scopes,created_at,expires_at,revoked_at,last_used_at";
const authorizedOwner = `EXISTS (SELECT 1 FROM native_accounts a JOIN auth_users u ON u.id=a.user_id
 WHERE (a.tenant_id,a.user_id,a.session_version)=(t.tenant_id,t.user_id,t.session_version) AND u.email_verified=1)`;
const iso = (time: number) => new Date(time).toISOString();

function present(row: TokenMetadata) {
  return {
    id: row.id, name: row.name, scopes: JSON.parse(row.scopes) as string[],
    created_at: iso(row.created_at), expires_at: iso(row.expires_at),
    revoked_at: row.revoked_at === null ? null : iso(row.revoked_at),
    last_used_at: row.last_used_at === null ? null : iso(row.last_used_at),
  };
}

export class D1AccessTokenRepository {
  constructor(private db: D1Database, private tenantId: string) {}

  async list() {
    const { results } = await this.db.prepare(`SELECT ${metadata} FROM access_tokens
      WHERE tenant_id=?1 ORDER BY created_at DESC,id`).bind(this.tenantId).all<TokenMetadata>();
    return results.map(present);
  }

  async create(input: { name: string; digest: string; userId: string; sessionVersion: number; scopes: string[]; expiresAt: string }) {
    const row = await this.db.prepare(`INSERT INTO access_tokens(tenant_id,id,user_id,session_version,digest,name,scopes,created_at,expires_at)
      SELECT a.tenant_id,?2,a.user_id,a.session_version,?5,?6,?7,?8,?9
      FROM native_accounts a JOIN auth_users u ON u.id=a.user_id
      WHERE (a.tenant_id,a.user_id,a.session_version)=(?1,?3,?4) AND u.email_verified=1 RETURNING ${metadata}`)
      .bind(this.tenantId,crypto.randomUUID(),input.userId,input.sessionVersion,input.digest,input.name,
        JSON.stringify(input.scopes),Date.now(),Date.parse(input.expiresAt)).first<TokenMetadata>();
    return row ? present(row) : null;
  }

  async authenticate(digest: string): Promise<OAuthProps | null> {
    const row = await this.db.prepare(`UPDATE access_tokens AS t SET last_used_at=?3
      WHERE tenant_id=?1 AND digest=?2 AND revoked_at IS NULL AND expires_at>?3 AND ${authorizedOwner}
      RETURNING id,user_id,session_version,scopes`).bind(this.tenantId,digest,Date.now())
      .first<{id:string;user_id:string;session_version:number;scopes:string}>();
    return row ? {
      tenantId: this.tenantId, userId: row.user_id, sessionVersion: row.session_version,
      scopes: JSON.parse(row.scopes), accessTokenId: row.id,
    } : null;
  }

  async active(id: string) {
    return (await this.db.prepare(`SELECT 1 FROM access_tokens t
      WHERE tenant_id=?1 AND id=?2 AND revoked_at IS NULL AND expires_at>?3 AND ${authorizedOwner}`)
      .bind(this.tenantId,id,Date.now()).first()) !== null;
  }

  async activeScopes(id: string, userId: string, sessionVersion: number) {
    const scopes = await this.db.prepare(`SELECT scopes FROM access_tokens t
      WHERE (tenant_id,id,user_id,session_version)=(?1,?2,?3,?4)
        AND revoked_at IS NULL AND expires_at>?5 AND ${authorizedOwner}`)
      .bind(this.tenantId,id,userId,sessionVersion,Date.now()).first<string>("scopes");
    return scopes === null ? null : JSON.parse(scopes) as string[];
  }

  async revoke(id: string) {
    return (await this.db.prepare(`UPDATE access_tokens SET revoked_at=COALESCE(revoked_at,?3)
      WHERE tenant_id=?1 AND id=?2 RETURNING id`).bind(this.tenantId,id,Date.now()).first()) !== null;
  }
}
