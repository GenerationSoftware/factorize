import type { D1IntegrationChange } from "./d1-integration-impact";
import type { OAuthProps } from "../../types";

type Owner = Pick<OAuthProps, "tenantId" | "userId" | "sessionVersion">;
const ownedAttempt = "tenant_id=?1 AND user_id=?2 AND session_version=?3 AND state=?4 AND expires_at>?5";
const ownedConnection = "tenant_id=?1 AND id=?2";

export class D1CloudflareConnections {
  constructor(private db: D1Database, private tenant: string) {}

  async start(owner: Owner, state: string, verifier: string) {
    await this.db.prepare(`INSERT INTO cloudflare_oauth_attempts
      (tenant_id,user_id,session_version,state,verifier,expires_at) VALUES (?1,?2,?3,?4,?5,?6)
      ON CONFLICT(tenant_id) DO UPDATE SET user_id=excluded.user_id,session_version=excluded.session_version,
        state=excluded.state,verifier=excluded.verifier,expires_at=excluded.expires_at,consumed_at=NULL`)
      .bind(this.tenant,owner.userId,owner.sessionVersion,state,verifier,Date.now() + 600_000).run();
  }

  consume(owner: Owner, state: string) {
    return this.db.prepare(`UPDATE cloudflare_oauth_attempts SET consumed_at=?5 WHERE ${ownedAttempt}
      AND consumed_at IS NULL RETURNING verifier`)
      .bind(this.tenant,owner.userId,owner.sessionVersion,state,Date.now()).first<{ verifier: string }>();
  }

  async complete(owner: Owner, state: string, encrypted: string) {
    const key = [this.tenant,owner.userId,owner.sessionVersion,state,Date.now()] as const;
    const authorized = `EXISTS(SELECT 1 FROM cloudflare_oauth_attempts WHERE ${ownedAttempt} AND consumed_at IS NOT NULL)
      AND EXISTS(SELECT 1 FROM native_accounts a JOIN auth_users u ON u.id=a.user_id
        WHERE a.tenant_id=?1 AND a.user_id=?2 AND a.session_version=?3 AND u.email_verified=1)`;
    const [, saved] = await this.db.batch([
      this.db.prepare(`DELETE FROM cloudflare_connections WHERE tenant_id=?1 AND account_id IS NULL
        AND encrypted_credentials IS NULL AND ${authorized}`).bind(...key),
      this.db.prepare(`INSERT INTO cloudflare_connections(tenant_id,id,account_id,name,encrypted_credentials)
        SELECT ?1,?6,NULL,'Cloudflare',?7 WHERE ${authorized}
        ON CONFLICT(tenant_id) WHERE account_id IS NULL DO UPDATE SET encrypted_credentials=excluded.encrypted_credentials,
          refresh_claim=NULL,refresh_deadline=NULL RETURNING id`).bind(...key,crypto.randomUUID(),encrypted),
      this.db.prepare(`DELETE FROM cloudflare_oauth_attempts WHERE ${ownedAttempt} AND consumed_at IS NOT NULL`).bind(...key),
    ]);
    return saved.results.length > 0;
  }

  async list() {
    const { results } = await this.db.prepare(`SELECT id,name,account_id IS NOT NULL AS legacy FROM cloudflare_connections
      WHERE tenant_id=?1 AND encrypted_credentials IS NOT NULL ORDER BY account_id NULLS FIRST,id`)
      .bind(this.tenant).all<{ id: string; name: string; legacy: number }>();
    return results;
  }

  removalStamp(id: string) {
    return this.db.prepare(`SELECT encrypted_credentials FROM cloudflare_connections WHERE ${ownedConnection}`)
      .bind(this.tenant,id).first<{ encrypted_credentials: string | null }>();
  }

  async disconnect(id: string, stamp: string, change: D1IntegrationChange) {
    const key = [this.tenant,id,stamp,change.mark] as const;
    const guard = change.guard("?1","?4");
    const [,, removed] = await this.db.batch([
      change.claim("EXISTS(SELECT 1 FROM cloudflare_connections WHERE tenant_id=?1 AND id=?4 AND encrypted_credentials=?5)", id,stamp),
      this.db.prepare(`DELETE FROM cloudflare_oauth_attempts WHERE tenant_id=?1 AND EXISTS (
        SELECT 1 FROM cloudflare_connections WHERE ${ownedConnection} AND account_id IS NULL AND encrypted_credentials=?3 AND ${guard}
      )`).bind(...key),
      this.db.prepare(`UPDATE cloudflare_connections SET encrypted_credentials=NULL,refresh_claim=NULL,refresh_deadline=NULL
        WHERE ${ownedConnection} AND encrypted_credentials=?3 AND ${guard} RETURNING id`).bind(...key),
      ...change.finish(),
    ]);
    return removed.results.length > 0;
  }

  credential(id: string) {
    return this.db.prepare(`SELECT encrypted_credentials FROM cloudflare_connections WHERE ${ownedConnection}
      AND account_id IS NULL AND encrypted_credentials IS NOT NULL`).bind(this.tenant,id).first<string>("encrypted_credentials");
  }

  claimRefresh(id: string, encrypted: string, claim: string, now: number) {
    return this.db.prepare(`UPDATE cloudflare_connections SET refresh_claim=?3,refresh_deadline=?4
      WHERE ${ownedConnection} AND account_id IS NULL AND encrypted_credentials=?5
        AND (refresh_claim IS NULL OR refresh_deadline<=?6) RETURNING id`)
      .bind(this.tenant,id,claim,now + 30_000,encrypted,now).first();
  }

  completeRefresh(id: string, claim: string, encrypted: string) {
    return this.db.prepare(`UPDATE cloudflare_connections SET encrypted_credentials=?4,refresh_claim=NULL,refresh_deadline=NULL
      WHERE ${ownedConnection} AND refresh_claim=?3 RETURNING id`).bind(this.tenant,id,claim,encrypted).first();
  }

  releaseRefresh(id: string, claim: string) {
    return this.db.prepare(`UPDATE cloudflare_connections SET refresh_claim=NULL,refresh_deadline=NULL
      WHERE ${ownedConnection} AND refresh_claim=?3`).bind(this.tenant,id,claim).run();
  }
}
