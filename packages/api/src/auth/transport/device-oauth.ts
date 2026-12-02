import { appConfig, signingConfig } from "../../config/runtime";
import { lockIntegrationTopology } from "../../integrations/storage/integration-removal-topology";
import { lockOAuthPolicy } from "../../access-control/application/oauth-reconnect";
import { prepareOAuthIssuance } from "../../access-control/application/oauth-installations";
import { integrationConsentLabels } from "../../proxy/application/agent-api";
import { isIntegrationScope } from "../../access-control/domain/scopes";
import { staticApp } from "../../runtime/static-app";
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { hmac } from "../../crypto";
import type { Env, OAuthProps } from "../../types";
import { and, eq, gt } from "drizzle-orm";
import type { DatabaseClient } from "../../postgres/database";
import { databaseFor } from "../../postgres/database";
import { oauthDeviceAuthorizations } from "../../postgres/schema";
import { normalizeScopes } from "../../access-control/domain/scopes";

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const DEVICE_TTL = 600;
const DEFAULT_INTERVAL = 5;
const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

type OAuthClient = { clientId: string; clientName?: string; redirectUris: string[]; tokenEndpointAuthMethod?: string };
type OAuthHelpers = {
  lookupClient(clientId: string): Promise<OAuthClient | null>;
  completeAuthorization(options: { request: AuthRequest; userId: string; metadata: unknown; scope: string[]; props: OAuthProps; revokeExistingGrants?: boolean }): Promise<{ redirectTo: string }>;
};
type DeviceStatus = "pending" | "approved" | "denied";
type DeviceRecord = {
  clientId: string;
  clientName: string;
  tokenEndpointAuthMethod: string;
  scope: string[];
  resource: string;
  redirectUri: string;
  codeChallenge: string;
  createdAt: number;
  expiresAt: number;
  interval: number;
  lastPolledAt?: number;
  status: DeviceStatus;
  authorizationCode?: string;
};

const noStoreHeaders = { "Content-Type": "application/json", "Cache-Control": "no-store", Pragma: "no-cache" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: noStoreHeaders });
const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);
const random = (bytes = 32) => {
  const value = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};
const normalizeUserCode = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
const displayUserCode = (value: string) => `${value.slice(0, 4)}-${value.slice(4)}`;
const deviceKey = (code: string) => `device:${code}`;
const userKey = (code: string) => `device-user:${normalizeUserCode(code)}`;
const verifier = (deviceCode: string, secret: string) => hmac(`device-code:${deviceCode}`, secret);
async function challenge(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
async function sha256Hex(value: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), byte => byte.toString(16).padStart(2, "0")).join("");
}
export function safeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}
function basicCredentials(request: Request): { clientId: string; clientSecret: string } | null {
  const header = request.headers.get("Authorization");
  if (!header?.toLowerCase().startsWith("basic ")) return null;
  try {
    const decoded = atob(header.slice(6).trim());
    const separator = decoded.indexOf(":");
    if (separator < 0) return null;
    return { clientId: decodeURIComponent(decoded.slice(0, separator)), clientSecret: decodeURIComponent(decoded.slice(separator + 1)) };
  } catch { return null; }
}
async function authenticateDeviceClient(request: Request, env: Env, form: FormData, client: OAuthClient): Promise<boolean> {
  if ((client.tokenEndpointAuthMethod ?? "none") === "none") return true;
  const basic = basicCredentials(request);
  const clientId = basic?.clientId ?? String(form.get("client_id") ?? "");
  const clientSecret = basic?.clientSecret ?? String(form.get("client_secret") ?? "");
  if (clientId !== client.clientId || !clientSecret || !env.OAUTH_KV) return false;
  const stored = await env.OAUTH_KV.get<{ clientSecret?: string }>(`client:${client.clientId}`, "json");
  return Boolean(stored?.clientSecret && safeEqual(await sha256Hex(clientSecret), stored.clientSecret));
}
async function readDevice(env: Env, code: string): Promise<DeviceRecord | null> {
  if (env.DB) {
    const value = await env.DB.prepare("SELECT record FROM native_device_authorizations WHERE device_code=?1 AND expires_at>?2")
      .bind(code,Date.now()).first<string>("record");
    return value ? JSON.parse(value) as DeviceRecord : null;
  }
  if (!env.DATABASE && !env.HYPERDRIVE) return env.OAUTH_KV?.get<DeviceRecord>(deviceKey(code), "json") ?? null;
  const [row] = await databaseFor(env).orm.select({ record: oauthDeviceAuthorizations.record }).from(oauthDeviceAuthorizations).where(and(eq(oauthDeviceAuthorizations.deviceCode, code), gt(oauthDeviceAuthorizations.expiresAt, new Date()))).limit(1);
  return row?.record as DeviceRecord | undefined ?? null;
}
async function deviceCodeForUser(env: Env, userCode: string): Promise<string | null> {
  if (env.DB) return env.DB.prepare("SELECT device_code FROM native_device_authorizations WHERE user_code=?1 AND expires_at>?2")
    .bind(normalizeUserCode(userCode),Date.now()).first<string>("device_code");
  if (!env.DATABASE && !env.HYPERDRIVE) return env.OAUTH_KV?.get(userKey(userCode)) ?? null;
  const [row] = await databaseFor(env).orm.select({ deviceCode: oauthDeviceAuthorizations.deviceCode }).from(oauthDeviceAuthorizations).where(and(eq(oauthDeviceAuthorizations.userCode, normalizeUserCode(userCode)), gt(oauthDeviceAuthorizations.expiresAt, new Date()))).limit(1);
  return row?.deviceCode ?? null;
}
async function writeDevice(env: Env, deviceCode: string, userCode: string, record: DeviceRecord): Promise<void> {
  if (env.DB) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM native_device_authorizations WHERE user_code=?1 AND expires_at<=?2")
        .bind(normalizeUserCode(userCode),Date.now()),
      env.DB.prepare("INSERT INTO native_device_authorizations(device_code,user_code,record,expires_at) VALUES (?1,?2,?3,?4)")
        .bind(deviceCode,normalizeUserCode(userCode),JSON.stringify(record),record.expiresAt*1000),
    ]);
    return;
  }
  if (!env.DATABASE && !env.HYPERDRIVE) {
    await Promise.all([env.OAUTH_KV!.put(deviceKey(deviceCode), JSON.stringify(record), { expirationTtl: Math.max(1, record.expiresAt - Math.floor(Date.now() / 1000)) }), env.OAUTH_KV!.put(userKey(userCode), deviceCode, { expirationTtl: Math.max(1, record.expiresAt - Math.floor(Date.now() / 1000)) })]);
    return;
  }
  await databaseFor(env).orm.insert(oauthDeviceAuthorizations).values({ deviceCode, userCode: normalizeUserCode(userCode), record, expiresAt: new Date(record.expiresAt * 1000) }).onConflictDoUpdate({ target: oauthDeviceAuthorizations.deviceCode, set: { record, expiresAt: new Date(record.expiresAt * 1000), updatedAt: new Date() } });
}
async function deleteDevice(env: Env, deviceCode: string, userCode?: string): Promise<void> {
  if (!env.DATABASE && !env.HYPERDRIVE) { await Promise.all([env.OAUTH_KV!.delete(deviceKey(deviceCode)), ...(userCode ? [env.OAUTH_KV!.delete(userKey(userCode))] : [])]); return; }
  await databaseFor(env).orm.delete(oauthDeviceAuthorizations).where(eq(oauthDeviceAuthorizations.deviceCode, deviceCode));
}

export async function deviceAuthorization(request: Request, env: Env, oauth: OAuthHelpers, supportedScopes: string[]): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  if (!env.OAUTH_KV && !env.DATABASE && !env.HYPERDRIVE && !env.DB) return oauthError("server_error", "OAuth storage is unavailable.", 500);
  const form = await request.formData();
  const basic = basicCredentials(request);
  const clientId = basic?.clientId ?? String(form.get("client_id") ?? "");
  if (!clientId) return oauthError("invalid_request", "client_id is required.");
  const client = await oauth.lookupClient(clientId);
  if (!client) return oauthError("invalid_client", "The OAuth client is unknown.", 401);
  if (!await authenticateDeviceClient(request, env, form, client)) return oauthError("invalid_client", "Client authentication failed.", 401);
  if (!client.redirectUris.length) return oauthError("unauthorized_client", "The client must have a registered redirect URI.");
  const requested = String(form.get("scope") ?? "").split(/\s+/).filter(Boolean);
  const invalidScope = requested.find(value => !supportedScopes.includes(value) && (env.DB || !isIntegrationScope(value)));
  if (invalidScope) return oauthError("invalid_scope", `Unsupported scope: ${invalidScope}`);
  const resource = String(form.get("resource") ?? `${appConfig(env).origin}/mcp`);
  if (resource !== `${appConfig(env).origin}/mcp`) return oauthError("invalid_target", "The resource must be the Factorize MCP endpoint.");

  const deviceCode = random();
  const codeVerifier = await verifier(deviceCode, signingConfig(env).sessionSecret);
  let compactUserCode = "";
  for (let attempt = 0; attempt < 8; attempt++) {
    compactUserCode = Array.from(crypto.getRandomValues(new Uint8Array(8)), value => alphabet[value % alphabet.length]).join("");
    if (!await deviceCodeForUser(env, compactUserCode)) break;
    compactUserCode = "";
  }
  if (!compactUserCode) return oauthError("server_error", "Could not allocate a user code.", 500);
  const now = Math.floor(Date.now() / 1000);
  const record: DeviceRecord = {
    clientId, clientName: client.clientName ?? "this client", tokenEndpointAuthMethod: client.tokenEndpointAuthMethod ?? "none", scope: normalizeScopes(requested), resource,
    redirectUri: client.redirectUris[0], codeChallenge: await challenge(codeVerifier),
    createdAt: now, expiresAt: now + DEVICE_TTL, interval: DEFAULT_INTERVAL, status: "pending",
  };
  await writeDevice(env, deviceCode, compactUserCode, record);
  const verificationUri = `${appConfig(env).origin}/device`;
  const userCode = displayUserCode(compactUserCode);
  return json({
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(userCode)}`,
    expires_in: DEVICE_TTL,
    interval: DEFAULT_INTERVAL,
  });
}

export async function deviceToken(request: Request, env: Env, oauthProvider: { fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> }, ctx: ExecutionContext): Promise<Response> {
  if (!env.OAUTH_KV && !env.DATABASE && !env.HYPERDRIVE && !env.DB) return oauthError("server_error", "OAuth storage is unavailable.", 500);
  const form = await request.formData();
  const deviceCode = String(form.get("device_code") ?? "");
  const basic = basicCredentials(request);
  const clientId = basic?.clientId ?? String(form.get("client_id") ?? "");
  if (!deviceCode || !clientId) return oauthError("invalid_request", "device_code and client_id are required.");
  if (env.DB) return deviceD1Token(env.DB,request,env,oauthProvider,ctx,form,deviceCode,clientId);
  const process = async (transaction?: DatabaseClient): Promise<Response> => {
    const record = transaction ? (await transaction.query("SELECT record FROM app.oauth_device_authorizations WHERE device_code=$1 FOR UPDATE", [deviceCode])).rows[0]?.record as DeviceRecord | undefined : await readDevice(env, deviceCode);

    const now = Math.floor(Date.now() / 1000);
    if (!record || record.expiresAt <= now) return oauthError("expired_token", "The device code has expired.");
    if (record.clientId !== clientId) return oauthError("invalid_grant", "The device code was not issued to this client.");
    if (!await authenticateDeviceClient(request, env, form, { clientId: record.clientId, redirectUris: [record.redirectUri], tokenEndpointAuthMethod: record.tokenEndpointAuthMethod })) return oauthError("invalid_client", "Client authentication failed.", 401);
    if (record.status === "denied") return oauthError("access_denied", "The resource owner denied the request.");
    if (record.lastPolledAt !== undefined && now - record.lastPolledAt < record.interval) {
      record.interval += 5; record.lastPolledAt = now;
      if (transaction) await transaction.query("UPDATE app.oauth_device_authorizations SET record=$2,updated_at=now() WHERE device_code=$1", [deviceCode, JSON.stringify(record)]);
      else await env.OAUTH_KV!.put(deviceKey(deviceCode), JSON.stringify(record), { expirationTtl: Math.max(1, record.expiresAt - now) });
      return oauthError("slow_down", `Poll no more often than every ${record.interval} seconds.`);
    }
    record.lastPolledAt = now;
    if (transaction) await transaction.query("UPDATE app.oauth_device_authorizations SET record=$2,updated_at=now() WHERE device_code=$1", [deviceCode, JSON.stringify(record)]);
    else await env.OAUTH_KV!.put(deviceKey(deviceCode), JSON.stringify(record), { expirationTtl: Math.max(1, record.expiresAt - now) });
    if (record.status === "pending") {
      return oauthError("authorization_pending", "The resource owner has not completed authorization.");
    }
    if (!record.authorizationCode) return oauthError("server_error", "The approved device grant is incomplete.", 500);

    const response = await exchangeDeviceAuthorization(request,env,oauthProvider,ctx,form,record,deviceCode);
    if (response.ok) {
      if (transaction) await transaction.query("DELETE FROM app.oauth_device_authorizations WHERE device_code=$1", [deviceCode]);
      else await deleteDevice(env, deviceCode);
    }
    return response;
  };
  return env.DATABASE || env.HYPERDRIVE ? databaseFor(env).transaction(process) : process();
}

async function exchangeDeviceAuthorization(request: Request, env: Env,
  oauthProvider: {fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>}, ctx: ExecutionContext,
  form: FormData, record: DeviceRecord, deviceCode: string) {
  const exchange = new URLSearchParams();
  form.forEach((value, key) => { if (key === "client_id" || key === "client_secret") exchange.append(key, String(value)); });
  exchange.set("grant_type", "authorization_code");
  exchange.set("code", record.authorizationCode!);
  exchange.set("redirect_uri", record.redirectUri);
  exchange.set("code_verifier", await verifier(deviceCode, signingConfig(env).sessionSecret));
  exchange.set("resource", record.resource);
  const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded" });
  const authorization = request.headers.get("Authorization");
  if (authorization) headers.set("Authorization", authorization);
  return oauthProvider.fetch(new Request(`${appConfig(env).origin}/oauth/token`, { method: "POST", headers, body: exchange }), env, ctx);
}

async function deviceD1Token(db: D1Database, request: Request, env: Env,
  oauthProvider: {fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>}, ctx: ExecutionContext,
  form: FormData, deviceCode: string, clientId: string) {
  for (let attempt=0;attempt<4;attempt++) {
    const row = await db.prepare(`SELECT record,revision,exchange_claim,exchange_expires_at FROM native_device_authorizations
      WHERE device_code=?1 AND expires_at>?2`).bind(deviceCode,Date.now())
      .first<{record:string;revision:number;exchange_claim:string|null;exchange_expires_at:number|null}>();
    if (!row) return oauthError("expired_token","The device code has expired.");
    const record: DeviceRecord = JSON.parse(row.record);
    if (record.clientId!==clientId) return oauthError("invalid_grant","The device code was not issued to this client.");
    if (!await authenticateDeviceClient(request,env,form,{
      clientId:record.clientId,redirectUris:[record.redirectUri],tokenEndpointAuthMethod:record.tokenEndpointAuthMethod,
    })) return oauthError("invalid_client","Client authentication failed.",401);
    if (record.status==="denied") return oauthError("access_denied","The resource owner denied the request.");
    const now = Date.now(), seconds = Math.floor(now/1000);
    if (row.exchange_claim && (row.exchange_expires_at ?? 0)>now) return oauthError("slow_down","An exchange is already in progress.");
    const early = record.lastPolledAt!==undefined && seconds-record.lastPolledAt<record.interval;
    if (early) record.interval+=5;
    record.lastPolledAt=seconds;
    const claim = !early && record.status==="approved" && record.authorizationCode ? crypto.randomUUID() : null;
    const changed = await db.prepare(`UPDATE native_device_authorizations SET
      record=?3,revision=revision+1,exchange_claim=?4,exchange_expires_at=?5
      WHERE device_code=?1 AND revision=?2 AND expires_at>?6 AND (exchange_claim IS NULL OR exchange_expires_at<=?6)
      RETURNING device_code`).bind(deviceCode,row.revision,JSON.stringify(record),claim,claim ? now+60_000 : null,now).first();
    if (!changed) continue;
    if (early) return oauthError("slow_down",`Poll no more often than every ${record.interval} seconds.`);
    if (record.status==="pending") return oauthError("authorization_pending","The resource owner has not completed authorization.");
    if (!claim) return oauthError("server_error","The approved device grant is incomplete.",500);
    let success = false;
    try {
      const response = await exchangeDeviceAuthorization(request,env,oauthProvider,ctx,form,record,deviceCode);
      success=response.ok;
      return response;
    } finally {
      const sql = success ? "DELETE FROM native_device_authorizations WHERE device_code=?1 AND exchange_claim=?2" :
        "UPDATE native_device_authorizations SET exchange_claim=NULL,exchange_expires_at=NULL WHERE device_code=?1 AND exchange_claim=?2";
      await db.prepare(sql).bind(deviceCode,claim).run();
    }
  }
  return oauthError("slow_down","An exchange is already in progress.");
}

export async function deviceVerification(request: Request, env: Env, oauth: OAuthHelpers, session: { tenantId: string; userId: string; email: string; sessionVersion: number }): Promise<Response> {
  if (!env.OAUTH_KV && !env.DATABASE && !env.HYPERDRIVE && !env.DB) return new Response("OAuth storage is unavailable", { status: 500 });
  const url = new URL(request.url);
  const form = request.method === "POST" ? await request.formData() : null;
  const suppliedCode = String(form?.get("user_code") ?? url.searchParams.get("user_code") ?? "");
  if (request.method === "GET" || request.method === "HEAD") return (await staticApp(request, env))!;
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD, POST" } });
  if (request.headers.get("Origin") !== appConfig(env).origin || request.headers.get("Sec-Fetch-Site") === "cross-site") return new Response("Invalid request origin", { status: 403 });
  const decision = form?.get("decision");
  if (decision !== "allow" && decision !== "deny") return Response.redirect(`${appConfig(env).origin}/device?user_code=${encodeURIComponent(suppliedCode)}`, 303);
  const preview = await inspectDevice(env, suppliedCode);
  if (!preview || !safeEqual(String(form?.get("signature") ?? ""), await deviceConsentSignature(env, session, preview))) return new Response("Invalid device consent. Review this request before approving it.", { status: 403 });
  const result = await decideDevice(env, oauth, session, suppliedCode, decision);
  return new Response(result ? result.status === "approved" ? "Device connected. You can close this window." : "Authorization denied. You can close this window." : "Invalid or expired device code. Request a new code in your MCP client.", { status: result ? 200 : 400, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function inspectDevice(env: Env, userCode: string) {
  const normalized = normalizeUserCode(userCode);
  const code = normalized.length === 8 ? await deviceCodeForUser(env, normalized) : null;
  const record = code ? await readDevice(env, code) : null;
  if (!record || record.status !== "pending" || record.expiresAt <= Math.floor(Date.now() / 1000)) return null;
  return { userCode: displayUserCode(normalized), clientName: record.clientName, scopes: record.scope, expiresAt: new Date(record.expiresAt * 1000).toISOString() };
}
export async function decideDevice(env: Env, oauth: OAuthHelpers, session: { tenantId: string; userId: string; sessionVersion: number }, userCode: string, decision: "allow" | "deny") {
  const normalized = normalizeUserCode(userCode);
  const code = normalized.length === 8 ? await deviceCodeForUser(env, normalized) : null;
  if (!code) return null;
  if (env.DB) return decideD1Device(env.DB,env,oauth,session,code,normalized,decision);
  const authorize = async (record: DeviceRecord | null, write: (record: DeviceRecord) => Promise<void>, sql?: DatabaseClient) => {
    if (!record || record.status !== "pending" || record.expiresAt <= Math.floor(Date.now() / 1000)) return null;
    if (decision === "deny") { record.status = "denied"; await write(record); return { status: "denied" as const }; }
  await integrationConsentLabels(env, session.tenantId, record.scope);
    if (sql) {
      await lockIntegrationTopology(sql,session.tenantId);
      await lockOAuthPolicy(sql, session);
    }
    const issued = sql ? await prepareOAuthIssuance(sql, { session, installationId: null, clientId: record.clientId,
      redirectUri: record.redirectUri, policyRevision: null, selectedScopes: record.scope, credentialScopes: record.scope, expiresAt: record.expiresAt }) : null;
    const binding = issued ? { oauthInstallationId: issued.installationId, oauthIssuanceId: issued.issuanceId } : {};
    const props: OAuthProps = { ...binding, tenantId: session.tenantId, userId: session.userId, sessionVersion: session.sessionVersion, scopes: record.scope, authMethod: "oauth", explicitIntegrationScopes: true };
    const authRequest: AuthRequest = { responseType: "code", clientId: record.clientId, redirectUri: record.redirectUri, scope: record.scope, state: "", codeChallenge: record.codeChallenge, codeChallengeMethod: "S256", resource: record.resource, issuer: appConfig(env).origin };
    const result = await oauth.completeAuthorization({ request: authRequest, userId: session.userId, metadata: { tenantId: session.tenantId, explicitIntegrationScopes: true, ...(issued ? { oauthInstallationId: issued.installationId } : {}) }, scope: record.scope, props, revokeExistingGrants: false });
    record.authorizationCode = new URL(result.redirectTo).searchParams.get("code") ?? undefined;
    if (!record.authorizationCode) throw new Error("Incomplete device authorization");
    record.status = "approved"; await write(record); return { status: "approved" as const };
  };
  if (!env.DATABASE && !env.HYPERDRIVE) return authorize(await readDevice(env, code), record => writeDevice(env, code, normalized, record));
  return databaseFor(env).transaction(async client => {
    const row = (await client.query("SELECT record FROM app.oauth_device_authorizations WHERE device_code=$1 AND expires_at>now() FOR UPDATE", [code])).rows[0];
    const result = await authorize(row?.record ?? null, async record => { await client.query("UPDATE app.oauth_device_authorizations SET record=$2,updated_at=now() WHERE device_code=$1", [code, JSON.stringify(record)]); }, client);
    if (result) await client.query("UPDATE app.oauth_connections SET used_at=now(),ready=false WHERE kind='device' AND device_user_code=$1 AND used_at IS NULL", [normalized]);
    return result;
  });
}

async function decideD1Device(db: D1Database,env: Env,oauth: OAuthHelpers,
  session:{tenantId:string;userId:string;sessionVersion:number},code:string,userCode:string,decision:"allow"|"deny") {
  const claim = crypto.randomUUID(), id = crypto.randomUUID(), issuance = crypto.randomUUID(), now = Date.now();
  const [reserved] = await db.batch<{record:string}>([
    db.prepare(`UPDATE native_device_authorizations SET decision_claim=?2,revision=revision+1
      WHERE device_code=?1 AND expires_at>?3 AND decision_claim IS NULL AND record->>'status'='pending'
        AND EXISTS (SELECT 1 FROM native_accounts a JOIN auth_users u ON u.id=a.user_id AND u.email_verified=1
          WHERE (a.tenant_id,a.user_id,a.session_version)=(?4,?5,?6)) RETURNING record`)
      .bind(code,claim,now,session.tenantId,session.userId,session.sessionVersion),
    db.prepare(`INSERT INTO oauth_installations
      (tenant_id,user_id,id,client_id,redirect_uri,selected_scopes,active_scopes,display_name,created_at)
      SELECT ?4,?5,?6,record->>'clientId',record->>'redirectUri',record->'scope','[]',record->>'clientName',?3
      FROM native_device_authorizations WHERE (device_code,decision_claim)=(?1,?2) AND ?7='allow'`)
      .bind(code,claim,now,session.tenantId,session.userId,id,decision),
    db.prepare(`INSERT INTO native_oauth_issuances
      (id,tenant_id,user_id,installation_id,session_version,expected_revision,selected_scopes,credential_scopes,expires_at)
      SELECT ?3,?4,?5,?6,?7,0,record->'scope',record->'scope',expires_at
      FROM native_device_authorizations WHERE (device_code,decision_claim)=(?1,?2) AND ?8='allow'`)
      .bind(code,claim,issuance,session.tenantId,session.userId,id,session.sessionVersion,decision),
  ]);
  if (!reserved.results[0]) return null;
  let authorizationCode: string | null = null;
  try {
    if (decision==="allow") {
      const record: DeviceRecord = JSON.parse(reserved.results[0].record);
      const props: OAuthProps = {tenantId:session.tenantId,userId:session.userId,sessionVersion:session.sessionVersion,
        scopes:record.scope,authMethod:"oauth",explicitIntegrationScopes:true,oauthInstallationId:id,oauthIssuanceId:issuance};
      const request: AuthRequest = {
        responseType:"code",clientId:record.clientId,redirectUri:record.redirectUri,scope:record.scope,state:"",
        codeChallenge:record.codeChallenge,codeChallengeMethod:"S256",resource:record.resource,issuer:appConfig(env).origin,
      };
      const {redirectTo} = await oauth.completeAuthorization({request,userId:session.userId,
        metadata:{tenantId:session.tenantId,oauthInstallationId:id,explicitIntegrationScopes:true},
        scope:record.scope,props,revokeExistingGrants:false});
      authorizationCode=new URL(redirectTo).searchParams.get("code");
      if (!authorizationCode) throw new Error("Incomplete device authorization.");
    }
  } catch (error) {
    await db.batch([
      db.prepare("DELETE FROM oauth_installations WHERE (tenant_id,user_id,id)=(?1,?2,?3) AND active_grant_id IS NULL")
        .bind(session.tenantId,session.userId,id),
      db.prepare("UPDATE native_device_authorizations SET decision_claim=NULL WHERE (device_code,decision_claim)=(?1,?2)")
        .bind(code,claim),
    ]);
    throw error;
  }
  const status = decision==="allow" ? "approved" as const : "denied" as const;
  const [completed] = await db.batch([
    db.prepare(`UPDATE native_device_authorizations SET record=json_set(record,'$.status',?3,'$.authorizationCode',?4),revision=revision+1
      WHERE (device_code,decision_claim)=(?1,?2) AND expires_at>?5 RETURNING device_code`).bind(code,claim,status,authorizationCode,Date.now()),
    db.prepare(`UPDATE native_oauth_connections SET used_at=?2,ready_version=NULL WHERE kind='device' AND device_user_code=?1 AND used_at IS NULL
      AND EXISTS(SELECT 1 FROM native_device_authorizations WHERE (device_code,decision_claim)=(?3,?4)
        AND record->>'status' IN ('approved','denied'))`).bind(userCode,Date.now(),code,claim),
  ]);
  return completed.results.length ? {status} : null;
}

export async function addDeviceMetadata(response: Response, appOrigin: string): Promise<Response> {
  if (!response.ok) return response;
  const metadata = await response.json() as Record<string, unknown>;
  metadata.device_authorization_endpoint = `${appOrigin}/oauth/device_authorization`;
  const grants = Array.isArray(metadata.grant_types_supported) ? metadata.grant_types_supported as string[] : [];
  metadata.grant_types_supported = [...new Set([...grants, DEVICE_GRANT])];
  return json(metadata);
}

export async function deviceClientRegistration(request: Request, env: Env, oauthProvider: { fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> }, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST" || !request.headers.get("Content-Type")?.toLowerCase().includes("application/json")) return oauthProvider.fetch(request, env, ctx);
  let registration: Record<string, unknown>;
  try { registration = await request.clone().json() as Record<string, unknown>; }
  catch { return oauthProvider.fetch(request, env, ctx); }
  const grants = Array.isArray(registration.grant_types) ? registration.grant_types.map(String) : [];
  if (!grants.includes(DEVICE_GRANT)) return oauthProvider.fetch(request, env, ctx);
  const originallyHadAuthorizationCode = grants.includes("authorization_code");
  const originalRedirectUris = Array.isArray(registration.redirect_uris) ? registration.redirect_uris.map(String) : [];
  const translated = {
    ...registration,
    grant_types: [...new Set([...grants.filter(value => value !== DEVICE_GRANT), "authorization_code"])],
    response_types: [...new Set([...(Array.isArray(registration.response_types) ? registration.response_types.map(String) : []), "code"])],
    redirect_uris: originalRedirectUris.length ? originalRedirectUris : [`${appConfig(env).origin}/oauth/device/callback`],
  };
  const headers = new Headers(request.headers);
  headers.set("Content-Type", "application/json");
  const response = await oauthProvider.fetch(new Request(request.url, { method: "POST", headers, body: JSON.stringify(translated) }), env, ctx);
  if (!response.ok) return response;
  const result = await response.json() as Record<string, unknown>;
  const returnedGrants = Array.isArray(result.grant_types) ? result.grant_types.map(String) : [];
  result.grant_types = [...new Set([...returnedGrants.filter(value => originallyHadAuthorizationCode || value !== "authorization_code"), DEVICE_GRANT])];
  if (!originallyHadAuthorizationCode) result.response_types = [];
  result.redirect_uris = originalRedirectUris;
  return json(result, response.status);
}

export function deviceConsentSignature(env: Env, session: { tenantId: string; userId: string; sessionVersion: number }, preview: { userCode: string; expiresAt: string }) {
  return hmac(`device:${preview.userCode}:${preview.expiresAt}:${session.tenantId}:${session.userId}:${session.sessionVersion}`, signingConfig(env).sessionSecret);
}
