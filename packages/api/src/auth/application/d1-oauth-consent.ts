import { isIntegrationScope } from "../../access-control/domain/scopes";
import { permissionKey } from "../../access-control/domain/team-permission-defaults";
import { integrationConsentLabels, listAgentPolicies } from "../../proxy/application/agent-api";
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { appConfig, signingConfig } from "../../config/runtime";
import { hmac } from "../../crypto";
import type { Env, OAuthProps } from "../../types";
import { d1OAuthScopes, oauthScopesFromJson, type D1Installation } from "../../access-control/storage/d1-oauth-installations";
import { connectionFor, matchesRegisteredRedirect, originalBrowser } from "./oauth-continuation";
import type { Session } from "./session";
import { ConsentPreviewError } from "./consent-api";

const error = () => new ConsentPreviewError("This OAuth request expired or changed. Restart the connection in your MCP client.");
const sign = (env: Env, session: Session, value: string) =>
  hmac(`${value}.${session.tenantId}.${session.userId}.${session.sessionVersion}`,signingConfig(env).sessionSecret);
const equal = (left: string, right: string) => {
  let difference = left.length ^ right.length;
  for (let index=0; index<Math.max(left.length,right.length); index++) {
    difference |= (left.charCodeAt(index)||0) ^ (right.charCodeAt(index)||0);
  }
  return difference===0;
};
type Envelope = {
  parsed: AuthRequest; allowed: string[]; expires: number; nonce: string;
  connection: string; target: string | null; expected: number;
};

export async function previewD1OAuth(db: D1Database, env: Env, session: Session, input: {
  authorizationQuery: string; target?: {kind:"installation"|"legacy";id:string};
}, browser?: Request) {
  if (!env.OAUTH_PROVIDER || !browser) throw error();
  const url = new URL("/authorize?"+input.authorizationQuery.replace(/^\?/,""),appConfig(env).origin);
  const connectionId = url.searchParams.get("connection");
  const connection = connectionId && await connectionFor(env,connectionId);
  if (!connection || connection.kind!=="callback" || !await originalBrowser(browser,env,connection) ||
      (connection.user_id && connection.user_id!==session.userId)) throw error();
  url.searchParams.delete("connection");
  if (url.pathname+url.search!==connection.destination) throw error();
  const parsed = await env.OAUTH_PROVIDER.parseAuthRequest(new Request(url));
  const client = await env.OAUTH_PROVIDER.lookupClient(parsed.clientId);
  if (!client || !matchesRegisteredRedirect(parsed.redirectUri,client.redirectUris) ||
      parsed.responseType!=="code" || !parsed.codeChallenge || parsed.codeChallengeMethod!=="S256") throw error();
  const bound = await db.prepare(`UPDATE native_oauth_connections SET user_id=?2 WHERE id=?1 AND expires_at>?3 AND used_at IS NULL
    AND (user_id IS NULL OR user_id=?2) RETURNING id`).bind(connection.id,session.userId,Date.now()).first();
  if (!bound) throw error();

  const { results } = await db.prepare(`SELECT * FROM oauth_installations WHERE tenant_id=?1 AND user_id=?2 AND client_id=?3
    AND redirect_uri=?4 AND revoked_at IS NULL AND active_grant_id IS NOT NULL ORDER BY created_at,id`)
    .bind(session.tenantId,session.userId,parsed.clientId,parsed.redirectUri).all<D1Installation>();
  const chosen = input.target?.kind==="installation" ? results.find(row=>row.id===input.target?.id) : undefined;
  if (input.target && !chosen) throw error();
  const { integrations } = await listAgentPolicies(env, session.tenantId);
  const available = integrations.filter(row => row.available && row.policy !== "disabled").map(row => row.requiredScope);
  const offered = [...d1OAuthScopes, ...available];
  const requested = url.searchParams.has("scope")
    ? (url.searchParams.get("scope")?.trim() ? parsed.scope.filter(scope => offered.includes(scope)) : []) : offered;
  const saved = chosen ? oauthScopesFromJson(chosen.selected_scopes) : [];
  const active = chosen && chosen.active_session_version === session.sessionVersion ? oauthScopesFromJson(chosen.active_scopes) : [];
  const savedOutsideRequestedScopes = saved.filter(scope => offered.includes(scope) && !requested.includes(scope));
  const allowed = [...new Set([...requested, ...savedOutsideRequestedScopes])];
  const granted = active.filter(scope => allowed.includes(scope) && saved.includes(scope));
  const { results:defaults } = await db.prepare("SELECT scope,enabled FROM team_permission_defaults WHERE tenant_id=?1")
    .bind(session.tenantId).all<{scope:string;enabled:number}>();
  const preferences = new Map(defaults.map(row=>[row.scope,row.enabled===1]));
  const selected = chosen ? allowed.filter(scope=>saved.includes(scope)) :
    allowed.filter(scope=>preferences.get(permissionKey(scope)) ?? scope==="triggers:read");
  const integrationLabels = await integrationConsentLabels(env, session.tenantId, allowed);
  const expires = Math.min(session.exp*1000,Date.now()+600_000,connection.expires_at.getTime());
  const nonce = crypto.randomUUID();
  await db.prepare("INSERT INTO native_oauth_previews(id,expires_at) VALUES(?1,?2)").bind(nonce,expires).run();
  const request = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify({
    parsed,allowed,expires,nonce,connection:connection.id,target:chosen?.id ?? null,expected:chosen?.policy_revision ?? 0,
  } satisfies Envelope))));
  return {
    integrationLabels,clientName:client.clientName ?? "this client", scopes:allowed, selectedScopes:selected, grantedScopes:granted,
    newScopes:chosen ? requested.filter(scope=>!granted.includes(scope)) : [], savedOutsideRequestedScopes,
    blockedScopes:chosen ? allowed.filter(scope => isIntegrationScope(scope) && !saved.includes(scope)) : [],
    unavailableSavedScopes:saved.filter(scope => !allowed.includes(scope)),reconnect:!!chosen,
    targets:results.map(row=>({kind:"installation" as const,id:row.id,name:row.display_name ?? client.clientName ?? "Existing connection",
      createdAt:new Date(row.created_at).toISOString()})),
    request,signature:await sign(env,session,request),expiresAt:new Date(expires).toISOString(),
  };
}

export async function decideD1OAuth(db: D1Database, env: Env, session: Session, input: {
  request:string;signature:string;decision:"allow"|"deny";scopes:string[];
}, browser?: Request) {
  if (!env.OAUTH_PROVIDER || !browser || !equal(input.signature,await sign(env,session,input.request))) return null;
  let envelope: Envelope;
  try { envelope = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(input.request),char=>char.charCodeAt(0)))); }
  catch { return null; }
  const now = Date.now();
  if (envelope.expires<=now || input.scopes.some(scope=>!envelope.allowed.includes(scope)||(!d1OAuthScopes.includes(scope) && !isIntegrationScope(scope)))) return null;
  const connection = await connectionFor(env,envelope.connection);
  if (!connection || connection.user_id!==session.userId || !await originalBrowser(browser,env,connection)) return null;
  const parsed = envelope.parsed, client = await env.OAUTH_PROVIDER.lookupClient(parsed.clientId);
  if (!client || !matchesRegisteredRedirect(parsed.redirectUri,client.redirectUris)) return null;

  const id = envelope.target ?? crypto.randomUUID(), claim = crypto.randomUUID(), issuance = crypto.randomUUID();
  const scopes = [...new Set(input.scopes)], encoded = JSON.stringify(scopes);
  const statements = [
    db.prepare(`UPDATE native_oauth_previews SET claim=?2 WHERE id=?1 AND expires_at>?3 AND claim IS NULL
      AND EXISTS(SELECT 1 FROM native_oauth_connections WHERE id=?4 AND user_id=?5 AND expires_at>?3 AND used_at IS NULL)
      AND EXISTS(SELECT 1 FROM native_accounts a JOIN auth_users u ON u.id=a.user_id
        WHERE (a.tenant_id,a.user_id,a.session_version)=(?6,?5,?7) AND u.email_verified=1)
      AND NOT EXISTS(SELECT 1 FROM json_each(?12) requested WHERE value LIKE 'integration:%' AND NOT EXISTS (
        SELECT 1 FROM agent_integrations g WHERE g.tenant_id=?6 AND g.available=1 AND g.policy<>'disabled'
          AND requested.value='integration:'||g.id||':'||g.epoch))
      AND (?8 IS NULL OR EXISTS(SELECT 1 FROM oauth_installations
        WHERE (tenant_id,user_id,id,policy_revision,client_id,redirect_uri)=(?6,?5,?8,?9,?10,?11) AND revoked_at IS NULL))
      RETURNING id`).bind(envelope.nonce,claim,now,connection.id,session.userId,session.tenantId,session.sessionVersion,
      envelope.target,envelope.expected,parsed.clientId,parsed.redirectUri,encoded),
    db.prepare(`UPDATE native_oauth_connections SET used_at=?3 WHERE id=?1
      AND EXISTS(SELECT 1 FROM native_oauth_previews WHERE id=?4 AND claim=?2)`).bind(connection.id,claim,now,envelope.nonce),
  ];
  if (input.decision==="allow") {
    if (!envelope.target) statements.push(db.prepare(`INSERT INTO oauth_installations
      (tenant_id,user_id,id,client_id,redirect_uri,selected_scopes,active_scopes,display_name,created_at)
      SELECT ?1,?2,?3,?4,?5,?6,'[]',?7,?8 FROM native_oauth_previews WHERE id=?9 AND claim=?10`)
      .bind(session.tenantId,session.userId,id,parsed.clientId,parsed.redirectUri,encoded,client.clientName ?? null,now,envelope.nonce,claim));
    statements.push(db.prepare(`INSERT INTO native_oauth_issuances
      (id,tenant_id,user_id,installation_id,session_version,expected_revision,selected_scopes,credential_scopes,expires_at)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?7,?8 FROM native_oauth_previews WHERE id=?9 AND claim=?10`)
      .bind(issuance,session.tenantId,session.userId,id,session.sessionVersion,envelope.expected,encoded,envelope.expires,envelope.nonce,claim));
  }
  const [consumed] = await db.batch(statements);
  if (!consumed.results.length) return null;
  if (input.decision==="deny") {
    const redirect = new URL(parsed.redirectUri);
    redirect.searchParams.set("error","access_denied");
    redirect.searchParams.set("state",parsed.state);
    if (parsed.issuer) redirect.searchParams.set("iss",parsed.issuer);
    return {redirectTo:redirect.href};
  }
  const props: OAuthProps = { tenantId:session.tenantId,userId:session.userId,sessionVersion:session.sessionVersion,
    scopes,authMethod:"oauth",explicitIntegrationScopes:true,oauthInstallationId:id,oauthIssuanceId:issuance };
  return env.OAUTH_PROVIDER.completeAuthorization({
    request:parsed,userId:session.userId,metadata:{tenantId:session.tenantId,oauthInstallationId:id,explicitIntegrationScopes:true},
    scope:scopes,props,revokeExistingGrants:false,
  });
}
