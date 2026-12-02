import type { z } from "zod";
import { randomBytes } from "node:crypto";
import { accessTokenDigest } from "../../access-control/application/access-tokens";
import type { appRegistrationInput, appRegistrationUpdate } from "../api/apps-contracts";

type Row = { id: string; name: string; redirect_uris: string; is_public: number; enabled: number; secret_configured: number };
const metadata = "id,name,redirect_uris,is_public,enabled,secret_digest IS NOT NULL AS secret_configured";
const serialize = (row: Row) => ({
  id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) as string[],
  public: Boolean(row.is_public), enabled: Boolean(row.enabled), secretConfigured: Boolean(row.secret_configured),
});

export class D1AppsRepository {
  constructor(private db: D1Database, private tenant: string) {}

  async list() {
    const { results } = await this.db.prepare(`SELECT ${metadata} FROM oauth_apps WHERE tenant_id=? ORDER BY lower(name),id`)
      .bind(this.tenant).all<Row>();
    return results.map(serialize);
  }

  async find(id: string) {
    const app = await this.db.prepare(`SELECT ${metadata} FROM oauth_apps WHERE tenant_id=? AND id=?`)
      .bind(this.tenant,id).first<Row>();
    return app ? serialize(app) : undefined;
  }

  async create(input: z.infer<typeof appRegistrationInput>) {
    const id = crypto.randomUUID();
    const app = await this.db.prepare(`INSERT INTO oauth_apps (id,tenant_id,name,redirect_uris,is_public)
      VALUES (?,?,?,?,?) RETURNING ${metadata}`).bind(id,this.tenant,input.name,JSON.stringify(input.redirectUris),Number(input.public)).first<Row>();
    return serialize(app!);
  }

  async update(id: string, input: z.infer<typeof appRegistrationUpdate>) {
    const [update] = await this.db.batch<Row>([
      this.db.prepare(`UPDATE oauth_apps SET name=?3,redirect_uris=?4,is_public=?5,enabled=?6
        WHERE tenant_id=?1 AND id=?2 RETURNING ${metadata}`)
        .bind(this.tenant,id,input.name,JSON.stringify(input.redirectUris),Number(input.public),Number(input.enabled)),
      this.db.prepare(`UPDATE oauth_app_connections SET revoked_at=?3 WHERE app_id=?2 AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM oauth_apps a WHERE a.id=?2 AND a.tenant_id=?1
          AND (a.enabled=0 OR (a.is_public=0 AND oauth_app_connections.tenant_id<>?1)))`).bind(this.tenant,id,Date.now()),
    ]);
    return update.results[0] ? serialize(update.results[0]) : undefined;
  }

  async rotateSecret(id: string) {
    const clientSecret = randomBytes(32).toString("base64url");
    const result = await this.db.prepare(`UPDATE oauth_apps SET secret_digest=?3,secret_version=secret_version+1
      WHERE tenant_id=?1 AND id=?2 RETURNING id`).bind(this.tenant,id,await accessTokenDigest(clientSecret)).first();
    return result ? { clientId:id,clientSecret } : undefined;
  }

  async connected(userId: string) {
    const { results } = await this.db.prepare(`SELECT c.id,c.app_id AS appId,a.name,c.scopes,c.authorized_at
      FROM oauth_app_connections c JOIN oauth_apps a ON a.id=c.app_id
      WHERE c.tenant_id=?1 AND c.user_id=?2 AND c.revoked_at IS NULL AND a.enabled=1
      ORDER BY c.authorized_at DESC,c.id`).bind(this.tenant,userId)
      .all<{ id:string; appId:string; name:string; scopes:string; authorized_at:number }>();
    return results.map(({ authorized_at,scopes,...row })=>({ ...row,scopes:JSON.parse(scopes) as string[],authorizedAt:new Date(authorized_at).toISOString() }));
  }

  async revoke(userId: string,id: string) {
    return !!await this.db.prepare(`UPDATE oauth_app_connections SET revoked_at=coalesce(revoked_at,?4)
      WHERE tenant_id=?1 AND user_id=?2 AND id=?3 RETURNING id`).bind(this.tenant,userId,id,Date.now()).first();
  }
}
