export type OidcApp = {
  id: string; name: string; tenant_id: string; is_public: boolean; enabled: boolean;
  redirect_uris: string[]; secret_digest: string | null; secret_version: number;
};

export type OidcConsent = {
  id: string; app_id: string; redirect_uri: string; challenge: string;
  state: string | null; nonce: string | null; scopes: string[];
};

export type OidcCredential = {
  connection_id: string; tenant_id: string; user_id: string; session_version: number; scopes: string[]; email: string;
};

type RequestInput = Omit<OidcConsent,"id">;
type Owner = { tenantId: string; userId: string; sessionVersion: number };
type Exchange = { kind:"code"; digest:string; redirectUri:string; challenge:string } | { kind:"refresh"; digest:string };
type Grant = OidcCredential & { nonce: string | null; refreshUntil: number | null };
type TokenRecord = { accessDigest:string; refreshDigest:string|null; scopes:string[]; refreshUntil:number|null };

const identity = "c.id AS connection_id,c.tenant_id,c.user_id,c.session_version,u.email";
const activeConnection = `JOIN oauth_app_connections c ON c.id=t.connection_id
  JOIN oauth_apps a ON a.id=c.app_id
  JOIN native_accounts n ON (n.tenant_id,n.user_id,n.session_version)=(c.tenant_id,c.user_id,c.session_version)
  JOIN auth_users u ON u.id=n.user_id`;
const active = "c.revoked_at IS NULL AND a.enabled=1 AND (a.is_public=1 OR a.tenant_id=c.tenant_id) AND u.email_verified=1 AND t.secret_version=a.secret_version";
const scopesFrom = <T extends {scopes:string}>(row: T) => ({ ...row, scopes:JSON.parse(row.scopes) as string[] });

function exchangeSource(input: Exchange) {
  return input.kind === "code"
    ? { table:"oidc_codes", scopes:"c.scopes", info:"t.nonce,NULL AS refreshUntil",
        where:`t.digest=?1 AND t.expires_at>?4 AND t.redirect_uri=?5 AND t.challenge=?6
          AND EXISTS (SELECT 1 FROM json_each(a.redirect_uris) WHERE value=t.redirect_uri)`,
        details:[input.redirectUri,input.challenge] }
    : { table:"oidc_tokens", scopes:"t.scopes", info:"NULL AS nonce,t.refresh_expires_at AS refreshUntil",
        where:"t.refresh_digest=?1 AND t.refresh_expires_at>?4 AND ?5 IS NULL AND ?6 IS NULL", details:[null,null] };
}

export class D1OidcRepository {
  constructor(private db: D1Database) {}

  async app(id: string): Promise<OidcApp | undefined> {
    const row = await this.db.prepare("SELECT * FROM oauth_apps WHERE id=?").bind(id)
      .first<Omit<OidcApp,"enabled"|"is_public"|"redirect_uris"> & {enabled:number;is_public:number;redirect_uris:string}>();
    if (row) return { ...row, enabled:Boolean(row.enabled),is_public:Boolean(row.is_public),redirect_uris:JSON.parse(row.redirect_uris) };
  }

  async createRequest(input: RequestInput) {
    const id = crypto.randomUUID(), now = Date.now();
    const [,write] = await this.db.batch([
      this.db.prepare("DELETE FROM oidc_requests WHERE id IN (SELECT id FROM oidc_requests WHERE expires_at<? LIMIT 100)").bind(now),
      this.db.prepare(`INSERT INTO oidc_requests (id,app_id,redirect_uri,challenge,state,nonce,scopes,expires_at)
        SELECT ?1,id,?3,?4,?5,?6,?7,?8 FROM oauth_apps
        WHERE id=?2 AND enabled=1 AND secret_digest IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(redirect_uris) WHERE value=?3)`)
        .bind(id,input.app_id,input.redirect_uri,input.challenge,input.state,input.nonce,JSON.stringify(input.scopes),now+600_000),
    ]);
    return write.meta.changes ? id : null;
  }

  async pending(id: string,tenantId: string) {
    const row = await this.db.prepare(`SELECT r.*,a.name AS appName FROM oidc_requests r JOIN oauth_apps a ON a.id=r.app_id
      WHERE r.id=?1 AND r.expires_at>?2 AND r.decision_id IS NULL AND a.enabled=1 AND a.secret_digest IS NOT NULL
      AND (a.is_public=1 OR a.tenant_id=?3) AND EXISTS (SELECT 1 FROM json_each(a.redirect_uris) WHERE value=r.redirect_uri)`)
      .bind(id,Date.now(),tenantId).first<Omit<OidcConsent,"scopes"> & {scopes:string;appName:string}>();
    return row ? scopesFrom(row) : null;
  }

  async decide(id: string, owner: Owner, digest: string | null) {
    const decision = crypto.randomUUID(), now = Date.now();
    const statements = [this.db.prepare(`UPDATE oidc_requests SET decision_id=?1
      WHERE id=?2 AND decision_id IS NULL AND expires_at>?3
        AND EXISTS (SELECT 1 FROM oauth_apps a WHERE a.id=oidc_requests.app_id AND a.enabled=1 AND a.secret_digest IS NOT NULL
          AND (a.is_public=1 OR a.tenant_id=?4)
          AND EXISTS (SELECT 1 FROM json_each(a.redirect_uris) WHERE value=oidc_requests.redirect_uri))
        AND EXISTS (SELECT 1 FROM native_accounts n JOIN auth_users u ON u.id=n.user_id
          WHERE (n.tenant_id,n.user_id,n.session_version)=(?4,?5,?6) AND u.email_verified=1)
      RETURNING redirect_uri,state`)
      .bind(decision,id,now,owner.tenantId,owner.userId,owner.sessionVersion)];
    if (digest) statements.push(
      this.db.prepare(`INSERT INTO oauth_app_connections (id,app_id,tenant_id,user_id,session_version,scopes,authorized_at)
        SELECT ?1,app_id,?3,?4,?5,scopes,?6 FROM oidc_requests WHERE id=?2 AND decision_id=?1`)
        .bind(decision,id,owner.tenantId,owner.userId,owner.sessionVersion,now),
      this.db.prepare(`INSERT INTO oidc_codes (digest,connection_id,secret_version,redirect_uri,challenge,nonce,expires_at)
        SELECT ?1,?2,a.secret_version,r.redirect_uri,r.challenge,r.nonce,?4
        FROM oidc_requests r JOIN oauth_apps a ON a.id=r.app_id WHERE r.id=?3 AND r.decision_id=?2`)
        .bind(digest,decision,id,now+300_000),
    );
    const [result] = await this.db.batch<{redirect_uri:string;state:string|null}>(statements);
    return result.results[0] ?? null;
  }

  async grant(app: OidcApp,input: Exchange) {
    const source = exchangeSource(input);
    const row = await this.db.prepare(`SELECT ${identity},${source.scopes} AS scopes,${source.info}
      FROM ${source.table} t ${activeConnection}
      WHERE ${source.where} AND a.id=?2 AND a.secret_version=?3 AND ${active}`)
      .bind(input.digest,app.id,app.secret_version,Date.now(),...source.details)
      .first<Omit<Grant,"scopes"> & {scopes:string}>();
    return row ? scopesFrom(row) : null;
  }

  async exchange(app: OidcApp,input: Exchange,grant: Grant,record: TokenRecord) {
    const source = exchangeSource(input), now = Date.now();
    const saved = this.db.prepare(`INSERT INTO oidc_tokens
      (access_digest,refresh_digest,connection_id,secret_version,scopes,access_expires_at,refresh_expires_at)
      SELECT ?7,?8,c.id,a.secret_version,?9,?10,?11 FROM ${source.table} t ${activeConnection}
      WHERE ${source.where} AND a.id=?2 AND a.secret_version=?3 AND ${active} AND c.id=?12 AND u.email=?13`)
      .bind(input.digest,app.id,app.secret_version,now,...source.details,record.accessDigest,record.refreshDigest,
        JSON.stringify(record.scopes),now+3_600_000,record.refreshUntil,grant.connection_id,grant.email);
    const consume = input.kind === "code" ? "DELETE FROM oidc_codes WHERE digest=?1"
      : "UPDATE oidc_tokens SET refresh_digest=NULL,refresh_expires_at=NULL WHERE refresh_digest=?1";
    const [write] = await this.db.batch([
      saved,
      this.db.prepare(`${consume} AND EXISTS (SELECT 1 FROM oidc_tokens WHERE access_digest=?2)`).bind(input.digest,record.accessDigest),
      this.db.prepare("DELETE FROM oidc_codes WHERE digest IN (SELECT digest FROM oidc_codes WHERE expires_at<? LIMIT 100)").bind(now),
      this.db.prepare(`DELETE FROM oidc_tokens WHERE access_digest IN (SELECT access_digest FROM oidc_tokens
        WHERE access_expires_at<?1 AND coalesce(refresh_expires_at,access_expires_at)<?1 LIMIT 100)`).bind(now),
    ]);
    return write.meta.changes === 1;
  }

  async access(digest: string) {
    const row = await this.db.prepare(`SELECT ${identity},t.scopes FROM oidc_tokens t ${activeConnection}
      WHERE t.access_digest=?1 AND t.access_expires_at>?2 AND ${active}`)
      .bind(digest,Date.now()).first<Omit<OidcCredential,"scopes"> & {scopes:string}>();
    return row ? scopesFrom(row) : null;
  }
}
