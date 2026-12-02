import { lockIntegrationTopology } from "../storage/integration-removal-topology";
import { appConfig, cloudflareOAuthConfig, signingConfig } from "../../config/runtime";
import { z } from "zod";
import { readBrowserOwner } from "../../auth/application/browser-session";
import { requestCookie } from "../../auth/application/session";
import { D1CloudflareConnections } from "../storage/d1-cloudflare-connections";
import { databaseFor, type DatabaseClient } from "../../postgres/database";
import { decrypt, encrypt } from "../../crypto";
import { AgentApiError } from "../../proxy/api/agent-api-error";
import { cloudflareClientCredentials, cloudflareMissingClient, credentialsSchema, exchangeCloudflareToken, reconnect, TokenFailure, type Credentials, type TokenFailureCode } from "./cloudflare-token";
import type { OutboundCredential } from "../../proxy/transport/outbound-forwarder";
import type { Env, OAuthProps } from "../../types";

export const cloudflareCallback = "/oauth/cloudflare/callback";
const cookieName = "__Host-factorize_cloudflare_oauth";
const origin = "https://api.cloudflare.com";
const apiBase = "/client/v4";
const oauthOrigin = "https://dash.cloudflare.com";
const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
type CallbackFailureCode = "configuration" | "attempt" | "storage" | TokenFailureCode;
const invalidPath = () => new AgentApiError(400, "invalid_request", "Supply a path relative to the Cloudflare v4 API without credentials.");

export const cloudflareStartResult = z.object({ authorizationUrl: z.url() });
const metadata = z.object({ id: z.uuid(), name: z.string(), connected: z.boolean(), reconnectRequired: z.boolean() });
export const cloudflareStatus = z.object({ configured: z.boolean(), connections: z.array(metadata) });
type Owner = Pick<OAuthProps, "tenantId" | "userId" | "sessionVersion">;

function cloudflareDefaultScopes(env: Env) {
  const defaults = cloudflareOAuthConfig(env).defaultScopes ?? cloudflareOAuthConfig(env).readScopes;
  return [...new Set(defaults?.trim().split(/\s+/).filter(Boolean) ?? [])];
}

export function cloudflareSettings(env: Env) {
  const defaults = cloudflareDefaultScopes(env);
  // Only the provider can validate the scope IDs. Defaults are used solely to
  // build new authorization requests, never to check an existing grant.
  return { configured: !!cloudflareClientCredentials(env) && defaults.length > 0,
    scopes: [...new Set([...defaults, "offline_access"])] };
}

const cookie = (state: string) =>
  `${cookieName}=${state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${state ? 600 : 0}`;
const lock = (sql: DatabaseClient, tenant: string) =>
  sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["cloudflare:" + tenant]);
const seal = (value: Credentials, env: Env) => encrypt(JSON.stringify(value), signingConfig(env).credentialKey);

export async function startCloudflare(env: Env, owner: Owner) {
  const client = cloudflareClientCredentials(env);
  if (!client) throw cloudflareMissingClient();
  const { configured, scopes } = cloudflareSettings(env);
  if (!configured) throw new AgentApiError(503, "unavailable", "Set the default Cloudflare OAuth scopes before authorizing a connection.");
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const state = crypto.randomUUID();
  const sealedVerifier = await encrypt(verifier, signingConfig(env).credentialKey);
  if (env.DB) await new D1CloudflareConnections(env.DB, owner.tenantId).start(owner, state, sealedVerifier);
  else await databaseFor(env).transaction(async sql => {
    await lock(sql, owner.tenantId);
    await sql.query(`INSERT INTO app.cloudflare_oauth_attempts
      (tenant_id,user_id,session_version,state,verifier,expires_at)
      VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '10 minutes')
      ON CONFLICT(tenant_id) DO UPDATE SET user_id=excluded.user_id,session_version=excluded.session_version,state=excluded.state,
        verifier=excluded.verifier,expires_at=excluded.expires_at`,
      [owner.tenantId, owner.userId, owner.sessionVersion, state, sealedVerifier]);
  });
  const target = new URL(oauthOrigin + "/oauth2/auth");
  target.search = new URLSearchParams({ client_id: client.client_id, redirect_uri: appConfig(env).origin + cloudflareCallback,
    response_type: "code", state, scope: scopes.join(" "), code_challenge: challenge, code_challenge_method: "S256" }).toString();
  return { authorizationUrl: target.href, cookie: cookie(state) };
}

export async function cloudflareOAuthCallback(request: Request, env: Env) {
  const result = (status: "connected" | "expired" | "denied" | "failed", keepCookie = false, failure?: CallbackFailureCode) => new Response(null, { status: 303, headers: {
    Location: appConfig(env).origin + "/integrations?" + new URLSearchParams({ cloudflare: status, ...(failure ? { cloudflare_error: failure } : {}) }).toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    ...(keepCookie ? {} : { "Set-Cookie": cookie("") }),
  } });
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
  let stage: CallbackFailureCode = "configuration";
  try {
    if (request.headers.has("Authorization")) return result("failed");
    if (!cloudflareClientCredentials(env)) return result("failed", false, stage);
    stage = "attempt";
    const url = new URL(request.url), state = url.searchParams.get("state"), code = url.searchParams.get("code");
    const owner = await readBrowserOwner(request, env);
    if (!owner || !z.uuid().safeParse(state).success || requestCookie(request, cookieName) !== state) return result("expired", true);
    const d1 = env.DB && new D1CloudflareConnections(env.DB, owner.tenantId);
    const attempt = d1 ? await d1.consume(owner, state!) : await databaseFor(env).transaction(async sql => {
      await lock(sql, owner.tenantId);
      const row = (await sql.query<{ verifier: string }>(`SELECT verifier FROM app.cloudflare_oauth_attempts
        WHERE tenant_id=$1 AND user_id=$2 AND session_version=$3 AND state=$4 AND verifier IS NOT NULL AND expires_at>clock_timestamp()`,
      [owner.tenantId, owner.userId, owner.sessionVersion, state])).rows[0];
      if (row) await sql.query("UPDATE app.cloudflare_oauth_attempts SET verifier=NULL WHERE tenant_id=$1 AND state=$2", [owner.tenantId, state]);
      return row;
    });
    if (!attempt) return result("expired", true);
    if (!code || code.length > 4096 || url.searchParams.has("error")) return result("denied");
    const credentials = await exchangeCloudflareToken(env, { grant_type: "authorization_code", code,
      redirect_uri: appConfig(env).origin + cloudflareCallback, code_verifier: await decrypt(attempt.verifier, signingConfig(env).credentialKey) });
    stage = "storage";
    const encrypted = await seal(credentials, env);
    if (!await readBrowserOwner(request, env)) return result("expired");
    const saved = d1 ? await d1.complete(owner, state!, encrypted) : await databaseFor(env).transaction(async sql => {
      await lockIntegrationTopology(sql, owner.tenantId);
      await lock(sql, owner.tenantId);
      const finish = await sql.query(`DELETE FROM app.cloudflare_oauth_attempts a
        WHERE tenant_id=$1 AND user_id=$2 AND session_version=$3 AND state=$4 AND verifier IS NULL AND expires_at>clock_timestamp()
          AND EXISTS (SELECT 1 FROM app.members m JOIN app.auth_users u ON u.id=m.user_id
             WHERE m.tenant_id=a.tenant_id AND m.user_id=a.user_id AND m.role='owner'
               AND m.session_version=a.session_version AND u.email_verified FOR SHARE OF m,u)
        RETURNING state`, [owner.tenantId, owner.userId, owner.sessionVersion, state]);
      if (!finish.rowCount) return false;
      // Reauthorization keeps an existing connection. Recreating a deleted one
      // must get a new identity so that no old OAuth scope can authorize it.
      await sql.query(`DELETE FROM app.cloudflare_connections
        WHERE tenant_id=$1 AND account_id IS NULL AND encrypted_credentials IS NULL`, [owner.tenantId]);
      const { rows: [connection] } = await sql.query<{ id: string }>(`INSERT INTO app.cloudflare_connections
        (tenant_id,id,account_id,account_name,encrypted_credentials) VALUES($1,$2,NULL,'Cloudflare',$3)
        ON CONFLICT (tenant_id) WHERE account_id IS NULL
        DO UPDATE SET encrypted_credentials=excluded.encrypted_credentials RETURNING id`,
      [owner.tenantId, crypto.randomUUID(), encrypted]);
      await sql.query(`INSERT INTO app.agent_integrations AS i(tenant_id,kind,credential_id,name,description,available,policy)
        VALUES($1,'cloudflare',$2,'Cloudflare','Cloudflare REST API',true,'requestable')
        ON CONFLICT(tenant_id,kind,credential_id) DO UPDATE SET available=true,operation_epoch=i.operation_epoch+1,revision=i.revision+1`,
      [owner.tenantId, connection.id]);
      return true;
    });
    return saved ? result("connected") : result("expired", true);
  } catch (error) {
    // Return fixed codes only. Neither provider data nor exception text belongs in the redirect.
    return result("failed", false, error instanceof TokenFailure ? error.diagnostic : stage);
  }
}

export async function cloudflareState(env: Env, owner: Owner) {
  const rows = env.DB ? await new D1CloudflareConnections(env.DB, owner.tenantId).list()
    : (await databaseFor(env).pool.query<{ id: string; name: string; legacy: boolean }>(
    `SELECT id,account_name AS name,account_id IS NOT NULL AS legacy FROM app.cloudflare_connections
     WHERE tenant_id=$1 AND encrypted_credentials IS NOT NULL ORDER BY account_id NULLS FIRST,id`, [owner.tenantId])).rows;
  return cloudflareStatus.parse({ configured: cloudflareSettings(env).configured,
    connections: rows.map(row => ({ id: row.id, name: row.name, connected: !row.legacy, reconnectRequired: Boolean(row.legacy) })) });
}

export function cloudflarePath(relative: string) {
  if (!relative.startsWith("/") || relative.startsWith("//") || /[\\\r\n\0#]/.test(relative)) throw invalidPath();
  const [path] = relative.split("?", 1);
  // Validate the transport boundary, not Cloudflare's resource families.
  if (/%(?:2f|5c|25|00)/i.test(path!)) throw invalidPath();
  const target = new URL(origin + apiBase + relative);
  if (!target.pathname.startsWith(apiBase + "/") ||
      [...target.searchParams.keys()].some(key => /^(access[-_]?token|api[-_]?key|x[-_]auth[-_](?:key|email|user[-_]service))$/i.test(key))) throw invalidPath();
  return target.pathname + target.search;
}

async function d1CloudflareCredentials(env: Env, repository: D1CloudflareConnections, id: string): Promise<Credentials> {
  const encrypted = await repository.credential(id);
  if (!encrypted) throw reconnect();
  const parse = async (value: string) => credentialsSchema.parse(JSON.parse(await decrypt(value, signingConfig(env).credentialKey)));
  const current = await parse(encrypted);
  if (current.expiration > Date.now() + 30_000) return current;
  if (!current.refresh) throw reconnect();
  const claim = crypto.randomUUID();
  if (!await repository.claimRefresh(id, encrypted, claim, Date.now())) {
    const latest = await repository.credential(id);
    if (!latest) throw reconnect();
    if (latest !== encrypted) {
      const refreshed = await parse(latest);
      if (refreshed.expiration > Date.now() + 30_000) return refreshed;
    }
    throw new AgentApiError(503, "unavailable", "A Cloudflare credential refresh is already in progress.");
  }
  try {
    const refreshed = await exchangeCloudflareToken(env, { grant_type: "refresh_token", refresh_token: current.refresh }, current);
    if (!await repository.completeRefresh(id, claim, await seal(refreshed, env))) throw reconnect();
    return refreshed;
  } finally {
    await repository.releaseRefresh(id, claim);
  }
}

export async function cloudflareCredential(env: Env, tenant: string, id: string, relative: string): Promise<OutboundCredential> {
  const path = cloudflarePath(relative);
  const credentials = env.DB ? await d1CloudflareCredentials(env, new D1CloudflareConnections(env.DB, tenant), id)
    : await databaseFor(env).transaction(async sql => {
    await lock(sql, tenant);
    const row = (await sql.query<{ encrypted_credentials: string | null }>(
      "SELECT encrypted_credentials FROM app.cloudflare_connections WHERE tenant_id=$1 AND id=$2 AND account_id IS NULL",
      [tenant, id])).rows[0];
    // Legacy tokens were deliberately restricted in Factorize. Only fresh
    // consent uses the new broker, even if this function is called directly.
    if (!row?.encrypted_credentials) throw reconnect();
    let current = credentialsSchema.parse(JSON.parse(await decrypt(row.encrypted_credentials, signingConfig(env).credentialKey)));
    if (current.expiration <= Date.now() + 30_000) {
      if (!current.refresh) throw reconnect();
      current = await exchangeCloudflareToken(env, { grant_type: "refresh_token", refresh_token: current.refresh }, current);
      await sql.query("UPDATE app.cloudflare_connections SET encrypted_credentials=$3 WHERE tenant_id=$1 AND id=$2",
        [tenant, id, await seal(current, env)]);
    }
    return current;
  });
  return { origin, path, credential: credentials.access, requestHeaders: ["accept", "content-type", "if-match", "if-none-match"] };
}

export async function pruneCloudflareOAuth(sql: DatabaseClient) {
  await sql.query(`DELETE FROM app.cloudflare_oauth_attempts WHERE tenant_id IN (
    SELECT tenant_id FROM app.cloudflare_oauth_attempts WHERE expires_at<clock_timestamp() ORDER BY expires_at LIMIT 250)`);
}
