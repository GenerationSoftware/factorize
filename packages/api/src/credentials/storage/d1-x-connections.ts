import { signingConfig } from "../../config/runtime";
import { decrypt, encrypt } from "../../crypto";
import { databaseFor } from "../../postgres/database";
import { ServiceError } from "../../service-contract";
import type { Env } from "../../types";
import { XAccountMismatchError, XConnectionRepository, XReconnectRequiredError, type XConnectionMetadata } from "./x-connection-repository";

const fields = `id,name,client_id AS clientId,scopes,account_id AS accountId,account_handle AS accountHandle,
  granted_scopes AS grantedScopes,status,created_at AS createdAt,updated_at AS updatedAt`;
const target = "tenant_id=?1 AND id=?2";
type Row = Omit<XConnectionMetadata, "scopes" | "grantedScopes" | "createdAt" | "updatedAt"> &
  { scopes: string; grantedScopes: string; createdAt: number; updatedAt: number };
type Secret = { clientSecret?: string; accessToken?: string; refreshToken?: string; expiresAt?: string };
type Attempt = Awaited<ReturnType<XConnectionRepository["consumeOAuthAttempt"]>>;

function metadata(row: Row): XConnectionMetadata {
  return { ...row, scopes: JSON.parse(row.scopes), grantedScopes: JSON.parse(row.grantedScopes),
    createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString() };
}

export function xConnections(env: Env, tenantId: string) {
  const key = signingConfig(env).credentialKey;
  return env.DB ? new D1XConnections(env.DB, tenantId, key) : new XConnectionRepository(databaseFor(env), tenantId, key);
}

export class D1XConnections {
  constructor(private db: D1Database, private tenant: string, private key: string) {}

  private prepare(query: string, ...args: (number | string | null)[]) {
    return this.db.prepare(query).bind(this.tenant, ...args);
  }

  private async encryptSecret(secret: Secret) { return encrypt(JSON.stringify(secret), this.key); }
  private async decryptSecret(value: string): Promise<Secret> { return JSON.parse(await decrypt(value, this.key)); }

  async create(input: Parameters<XConnectionRepository["create"]>[0]) {
    const row = await this.prepare(`INSERT INTO x_connections
      (tenant_id,id,name,client_id,scopes,encrypted_secret,status,created_at,updated_at)
      VALUES (?1,?2,?3,?4,?5,?6,'pending',?7,?7) ON CONFLICT DO NOTHING RETURNING ${fields}`,
      input.id, input.name.trim(), input.clientId.trim(), JSON.stringify(input.scopes),
      await this.encryptSecret({ clientSecret: input.clientSecret }), Date.now()).first<Row>();
    if (!row) throw new ServiceError(409, "conflict", "An X connection with this ID or name already exists.");
    return metadata(row);
  }

  async get(id: string) {
    const row = await this.prepare(`SELECT ${fields} FROM x_connections WHERE ${target}`, id).first<Row>();
    return row ? metadata(row) : null;
  }

  async list() {
    const { results } = await this.prepare(`SELECT ${fields} FROM x_connections WHERE tenant_id=?1 ORDER BY created_at,id`).all<Row>();
    return results.map(metadata);
  }

  async clientCredentials(id: string) {
    const row = await this.prepare(`SELECT client_id,encrypted_secret,scopes FROM x_connections WHERE ${target} AND status<>'revoked'`, id)
      .first<{ client_id: string; encrypted_secret: string; scopes: string }>();
    if (!row) return null;
    const secret = await this.decryptSecret(row.encrypted_secret);
    if (!secret.clientSecret) throw new Error("X connection requires credential replacement");
    return { ...secret, clientSecret: secret.clientSecret, clientId: row.client_id, scopes: JSON.parse(row.scopes) as string[] };
  }

  async replaceClientCredentials(id: string, input: { clientId: string; clientSecret: string }) {
    const row = await this.prepare(`UPDATE x_connections SET client_id=?3,encrypted_secret=?4,
      credential_version=credential_version+1,status=CASE WHEN account_id IS NULL THEN 'pending' ELSE 'reconnect_required' END,
      granted_scopes='[]',refresh_claim=NULL,refresh_deadline=NULL,updated_at=?5
      WHERE ${target} AND status<>'revoked' RETURNING ${fields}`, id, input.clientId,
      await this.encryptSecret({ clientSecret: input.clientSecret }), Date.now()).first<Row>();
    return row ? metadata(row) : null;
  }

  async disconnect(id: string) {
    const tombstone = await this.encryptSecret({});
    // Read and revoke atomically so the returned upstream credentials correspond to the version that was removed.
    const [before, removed] = await this.db.batch<{ client_id: string; encrypted_secret: string }>([
      this.prepare(`SELECT client_id,encrypted_secret FROM x_connections WHERE ${target} AND status<>'revoked'`, id),
      this.prepare(`UPDATE x_connections SET status='revoked',encrypted_secret=?3,account_id=NULL,account_handle=NULL,
        granted_scopes='[]',refresh_claim=NULL,refresh_deadline=NULL,updated_at=?4
        WHERE ${target} AND status<>'revoked' RETURNING id`, id, tombstone, Date.now()),
    ]);
    const row = before.results[0];
    if (!removed.results.length || !row) return null;
    const { clientSecret, accessToken, refreshToken } = await this.decryptSecret(row.encrypted_secret);
    return clientSecret ? { clientId: row.client_id, clientSecret, accessToken, refreshToken } : null;
  }

  async createOAuthAttempt(input: Parameters<XConnectionRepository["createOAuthAttempt"]>[0]) {
    return !!(await this.prepare(`INSERT INTO x_oauth_attempts
      (tenant_id,nonce,user_id,session_version,connection_id,scopes,encrypted_verifier,expires_at,credential_version)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,credential_version FROM x_connections
      WHERE tenant_id=?1 AND id=?5 AND status<>'revoked' RETURNING nonce`, input.nonce, input.userId,
      input.sessionVersion, input.connectionId, JSON.stringify(input.scopes),
      await encrypt(input.verifier, this.key), input.expiresAt.getTime()).first());
  }

  async consumeOAuthAttempt(nonce: string): Promise<Attempt> {
    const row = await this.prepare(`UPDATE x_oauth_attempts SET consumed_at=?3
      WHERE tenant_id=?1 AND nonce=?2 AND consumed_at IS NULL AND expires_at>?3 AND EXISTS (
        SELECT 1 FROM x_connections c WHERE c.tenant_id=?1 AND c.id=x_oauth_attempts.connection_id
          AND c.status<>'revoked' AND c.credential_version=x_oauth_attempts.credential_version
      ) RETURNING user_id AS userId,session_version AS sessionVersion,connection_id AS connectionId,scopes,
      encrypted_verifier AS verifier,credential_version AS credentialVersion`, nonce, Date.now())
      .first<Omit<NonNullable<Attempt>, "scopes"> & { scopes: string }>();
    return row ? { ...row, scopes: JSON.parse(row.scopes), verifier: await decrypt(row.verifier, this.key) } : null;
  }

  async clientCredentialsForVersion(id: string, version: number) {
    const row = await this.prepare(`SELECT client_id,encrypted_secret,scopes FROM x_connections
      WHERE ${target} AND credential_version=?3 AND status<>'revoked'`, id, version)
      .first<{ client_id: string; encrypted_secret: string; scopes: string }>();
    if (!row) return null;
    const { clientSecret } = await this.decryptSecret(row.encrypted_secret);
    return clientSecret ? { clientId: row.client_id, clientSecret, scopes: JSON.parse(row.scopes) as string[] } : null;
  }

  async completeOAuth(id: string, input: Parameters<XConnectionRepository["completeOAuth"]>[1], version = 1) {
    const credentials = await this.clientCredentialsForVersion(id, version);
    if (!credentials) throw new Error("X connection not found");
    const { accessToken, refreshToken, expiresAt, accountId, accountHandle, grantedScopes } = input;
    const updated = await this.prepare(`UPDATE x_connections SET encrypted_secret=?4,account_id=?5,account_handle=?6,
      granted_scopes=?7,status='connected',updated_at=?8,refresh_claim=NULL,refresh_deadline=NULL
      WHERE ${target} AND credential_version=?3 AND status<>'revoked' AND (account_id IS NULL OR account_id=?5)
      RETURNING id`, id, version, await this.encryptSecret({ clientSecret: credentials.clientSecret, accessToken, refreshToken, expiresAt }),
      accountId, accountHandle, JSON.stringify(grantedScopes), Date.now()).first();
    if (updated) return;
    if (await this.clientCredentialsForVersion(id, version)) throw new XAccountMismatchError();
    throw new Error("X connection not found");
  }

  async resetOAuthAttempt(id: string) {
    await this.prepare(`UPDATE x_connections SET
      status=CASE WHEN account_id IS NULL THEN 'pending' ELSE 'reconnect_required' END,updated_at=?3
      WHERE ${target} AND status IN ('pending','reconnect_required')`, id, Date.now()).run();
  }

  async accessToken(id: string, refresh: Parameters<XConnectionRepository["accessToken"]>[1]): Promise<string | null> {
    const read = () => this.prepare(`SELECT client_id,encrypted_secret FROM x_connections WHERE ${target} AND status='connected'`, id)
      .first<{ client_id: string; encrypted_secret: string }>();
    const row = await read();
    if (!row) return null;
    const { clientSecret, accessToken, refreshToken, expiresAt } = await this.decryptSecret(row.encrypted_secret);
    if (accessToken && expiresAt && Date.parse(expiresAt) > Date.now() + 60_000) return accessToken;
    const claim = crypto.randomUUID(), now = Date.now();
    const claimed = await this.prepare(`UPDATE x_connections SET refresh_claim=?3,refresh_deadline=?4
      WHERE ${target} AND encrypted_secret=?5 AND status='connected'
        AND (refresh_claim IS NULL OR refresh_deadline<=?6) RETURNING id`, id, claim, now + 30_000, row.encrypted_secret, now).first();
    if (!claimed) {
      const current = await read();
      if (!current) return null;
      if (current.encrypted_secret !== row.encrypted_secret) return this.accessToken(id, refresh);
      throw new ServiceError(503, "unavailable", "An X credential refresh is already in progress.");
    }
    try {
      if (!clientSecret || !refreshToken) throw new XReconnectRequiredError();
      const rotated = await refresh({ clientId: row.client_id, clientSecret, refreshToken });
      const saved = await this.prepare(`UPDATE x_connections SET encrypted_secret=?4,updated_at=?5
        WHERE ${target} AND refresh_claim=?3 RETURNING id`, id, claim,
        await this.encryptSecret({ clientSecret, ...rotated }), Date.now()).first();
      return saved ? rotated.accessToken : null;
    } catch (error) {
      if (error instanceof XReconnectRequiredError) {
        await this.prepare(`UPDATE x_connections SET status='reconnect_required',updated_at=?4
          WHERE ${target} AND refresh_claim=?3`, id, claim, Date.now()).run();
      }
      throw error;
    } finally {
      await this.prepare(`UPDATE x_connections SET refresh_claim=NULL,refresh_deadline=NULL
        WHERE ${target} AND refresh_claim=?3`, id, claim).run();
    }
  }
}
