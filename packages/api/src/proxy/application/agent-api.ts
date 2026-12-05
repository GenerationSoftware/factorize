import { accessTokensFor } from "../../access-control/application/access-tokens";
import { inspectD1OAuthGrant } from "../../access-control/storage/d1-oauth-installations";
import { activeD1HetznerScope } from "../../integrations/application/hetzner-access";
import { D1AgentResponses, expiredD1AgentResponses } from "../storage/d1-agent-responses";
import { D1AgentIntegrations } from "../storage/d1-agent-integrations";
import { activeHetznerScope } from "../../integrations/application/hetzner-access";
import { proxyLimits } from "../../config/limits";
import { appConfig } from "../../config/runtime";
import { CredentialBackedEgress } from "../transport/credential-backed-egress";
import { getOAuthInstallation, installationScopes } from "../../access-control/application/oauth-installations";
import { initialIntegrationOverrides } from "../../access-control/application/oauth-reconnect";
import { activeVmAuthorization } from "../../vm-grants/application/vm-auth";
import { connectionAccess, requiredIntegrationScope, type AgentIntegration, type ConnectionPolicy } from "./agent-integration-access";
export { connectionAccess, requiredIntegrationScope, type AgentIntegration } from "./agent-integration-access";
import { proxyRequestBody } from "./proxy-payloads";
import { search } from "@jmespath-community/jmespath";
import { proxyResultSize, proxyReceipt } from "./proxy-result";
import { queryApiResponseInput, requestApiResponse } from "../api/agent-api-contracts";
import { AgentApiError } from "../api/agent-api-error";
export {AgentApiError} from "../api/agent-api-error";
import { Buffer } from "node:buffer";

import type { Env, OAuthProps } from "../../types";
import { databaseFor } from "../../postgres/database";
import { IdentityRepository } from "../../auth/storage/identity-repository";
import { normalizeScopes } from "../../access-control/domain/scopes";
import { requestApiInput, readApiResponseInput } from "../api/agent-api-contracts";
import { integrationScopePattern } from "../../access-control/domain/scopes";

import type { z } from "zod";

const STORAGE_BLOCK_BYTES = proxyLimits.artifactBlockBytes;
const forbidden = () => new AgentApiError(403, "forbidden", "This integration is not authorized.");
const invalidIdentity = () => new AgentApiError(401, "invalid_token", "The agent authorization is no longer active.");
const publicIntegration = (row: AgentIntegration) => ({ id: row.id, kind: row.kind, credentialId: row.credential_id, name: row.name, description: row.kind === "hetzner" ? "Native Hetzner Cloud project API, bounded by the project token’s permissions." : row.description, available: row.available, policy: row.policy, revision: row.revision, requiredScope: requiredIntegrationScope(row) });

/** These are structural checks only: reflection never refreshes/decrypts secrets. */
export async function integrationConsentLabels(env: Env, tenantId: string, scopes: string[]) {
  const labels: Array<{scope: string; name: string; description: string | null}> = [];
  for (const scope of scopes) {
    const match = integrationScopePattern.exec(scope);
    if (!match) { if (scope.startsWith("integration:")) throw forbidden(); continue; }
    const row = env.DB ? await new D1AgentIntegrations(env.DB, tenantId).get(match[1]!)
      : (await databaseFor(env).pool.query<AgentIntegration>("SELECT * FROM app.agent_integrations WHERE tenant_id=$1 AND id=$2", [tenantId, match[1]])).rows[0];
    if (!row || !row.available || row.policy === "disabled" || requiredIntegrationScope(row) !== scope) throw forbidden();
    labels.push({scope, name: row.name, description: row.description});
  }
  return labels;
}

export class AgentApiService {
  constructor(private env: Env, private auth: OAuthProps) {}
  private get database() { return databaseFor(this.env); }
  private async d1OAuthIdentity(db: D1Database) {
    const auth = this.auth;
    const { tenantId, userId, oauthGrantId, oauthInstallationId, oauthExpiresAt, sessionVersion } = auth;
    if (auth.authMethod !== "oauth" || !oauthGrantId || !oauthInstallationId || !oauthExpiresAt ||
      oauthExpiresAt <= Date.now() / 1000) throw invalidIdentity();
    const allowed = await inspectD1OAuthGrant(db, auth, oauthGrantId);
    if (!allowed) throw invalidIdentity();
    const identity = await db.prepare(`INSERT INTO agent_identities
      (tenant_id,id,kind,subject,user_id,session_version,installation_id,created_at)
      VALUES (?1,?2,'oauth',?3,?4,?5,?6,?7)
      ON CONFLICT(tenant_id,kind,subject) DO UPDATE SET subject=excluded.subject
        WHERE user_id=excluded.user_id AND session_version=excluded.session_version AND installation_id=excluded.installation_id
      RETURNING id`).bind(tenantId,crypto.randomUUID(),oauthGrantId,userId,sessionVersion,oauthInstallationId,Date.now())
      .first<{ id: string }>();
    if (!identity) throw invalidIdentity();
    return { id: identity.id, kind: "oauth" as const, policy: { disabled_scopes: [], integration_overrides: {} },
      scopes: auth.scopes.filter(scope => allowed.includes(scope)), explicit: true };
  }

  private async d1VmIdentity(db: D1Database) {
    const { tenantId, vmGrantId } = this.auth;
    const scopes = await activeVmAuthorization(this.env, this.auth);
    if (!scopes || !vmGrantId) throw invalidIdentity();
    if (!scopes.includes("proxy:use")) throw new AgentApiError(403,"insufficient_scope","The proxy:use scope is required.","proxy:use");
    await db.prepare(`INSERT INTO agent_identities(tenant_id,id,kind,subject,user_id,session_version,created_at)
      VALUES(?1,?2,'vm',?2,?2,0,?3) ON CONFLICT(tenant_id,id) DO NOTHING`).bind(tenantId,vmGrantId,Date.now()).run();
    return { id:vmGrantId,kind:"vm" as const,scopes,policy:{ disabled_scopes:[],integration_overrides:{} } };
  }

  private async accessTokenIdentity(accessTokenId: string) {
    const { tenantId, userId, sessionVersion } = this.auth;
    const scopes = await accessTokensFor(this.env, tenantId).activeScopes(accessTokenId, userId, sessionVersion);
    if (!scopes) throw invalidIdentity();
    if (!scopes.includes("proxy:use")) {
      throw new AgentApiError(403, "insufficient_scope", "The proxy:use scope is required.", "proxy:use");
    }

    // The owner-credential storage kind is shared with OAuth. A reserved subject
    // prefix gives each API key its own response, payload and operation identity.
    const subject = "access-token:" + accessTokenId;
    const id = crypto.randomUUID();
    const row = this.env.DB
      ? await this.env.DB.prepare(`INSERT INTO agent_identities
          (tenant_id,id,kind,subject,user_id,session_version,created_at)
          VALUES (?1,?2,'oauth',?3,?4,?5,?6)
          ON CONFLICT(tenant_id,kind,subject) DO UPDATE SET subject=excluded.subject
            WHERE user_id=excluded.user_id AND session_version=excluded.session_version AND installation_id IS NULL
          RETURNING id`).bind(tenantId,id,subject,userId,sessionVersion,Date.now()).first<{ id: string }>()
      : (await this.database.pool.query<{ id: string }>(`INSERT INTO app.agent_identities
          (tenant_id,id,kind,subject,user_id,session_version)
          VALUES ($1,$2,'oauth',$3,$4,$5)
          ON CONFLICT(tenant_id,kind,subject) DO UPDATE SET subject=excluded.subject
            WHERE agent_identities.user_id=excluded.user_id AND agent_identities.session_version=excluded.session_version
              AND agent_identities.revoked_at IS NULL
          RETURNING id`, [tenantId,id,subject,userId,sessionVersion])).rows[0];
    if (!row) throw invalidIdentity();
    return { id: row.id, kind: "access_token" as const, scopes: normalizeScopes(scopes),
      policy: { disabled_scopes: [], integration_overrides: {} }, explicit: true };
  }

  async identity(): Promise<{id: string; kind: "vm" | "oauth" | "access_token"; policy: ConnectionPolicy; scopes: string[]; explicit?: boolean}> {
    const auth = this.auth;
    if (auth.authMethod === "access_token" && auth.accessTokenId && !auth.oidcAccessDigest) {
      return this.accessTokenIdentity(auth.accessTokenId);
    }
    if (this.env.DB) return auth.authMethod === "vm" ? this.d1VmIdentity(this.env.DB) : this.d1OAuthIdentity(this.env.DB);
    if (auth.authMethod === "vm") {
      const scopes = await activeVmAuthorization(this.env, auth);
      if (!scopes || !auth.vmGrantId) throw invalidIdentity();
      if (!scopes.includes("proxy:use")) throw new AgentApiError(403, "insufficient_scope", "The proxy:use scope is required.", "proxy:use");
      await this.database.pool.query(
        `INSERT INTO app.agent_identities(tenant_id,id,kind,subject,user_id,session_version)
         VALUES($1,$2,'vm',$2::uuid::text,$2,0) ON CONFLICT(tenant_id,id) DO NOTHING`,
        [auth.tenantId, auth.vmGrantId],
      );
      const policy: ConnectionPolicy = { disabled_scopes: [], integration_overrides: {} };
      return { id: auth.vmGrantId, kind: "vm" as const, policy, scopes };
    }
    const member = await new IdentityRepository(this.database, auth.tenantId).member(auth.userId);
    if (member?.role !== "owner" || member.sessionVersion !== auth.sessionVersion) throw invalidIdentity();
    let kind: "oauth", subject: string;
    if (auth.authMethod === "oauth" && auth.oauthGrantId && auth.oauthClientId && auth.oauthExpiresAt && auth.oauthExpiresAt > Date.now()/1000) {
      kind = "oauth"; subject = auth.oauthGrantId;
    } else throw invalidIdentity();
    const installation = await getOAuthInstallation(this.database.pool, auth.tenantId, auth.userId, auth.oauthInstallationId ?? subject);
    if (auth.oauthInstallationId && !installation || installation && (installation.revoked_at || installation.active_grant_id !== subject ||
      installation.active_session_version !== auth.sessionVersion || installation.client_id !== auth.oauthClientId)) throw invalidIdentity();
    const row = (await this.database.pool.query<ConnectionPolicy & {id: string; user_id: string; session_version: number; revoked_at: Date | null}>(`INSERT INTO app.agent_identities(tenant_id,kind,subject,user_id,session_version,integration_overrides)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,kind,subject) DO UPDATE SET subject=excluded.subject
      RETURNING id,user_id,session_version,revoked_at,integration_overrides,disabled_scopes`, [auth.tenantId, kind, subject, auth.userId, auth.sessionVersion, JSON.stringify(initialIntegrationOverrides(auth.initialIntegrationDenials))])).rows[0]!;
    if (row.revoked_at || row.user_id !== auth.userId || row.session_version !== auth.sessionVersion) throw invalidIdentity();
    // Short-lived receipts remain tied to the exact credential. The durable
    // connection changes only authorization, not ownership of transient data.
    return {id: row.id, kind, policy: installation ? { disabled_scopes: [], integration_overrides: {} } : row,
      scopes: installation ? installationScopes(installation, auth.scopes) : auth.scopes, explicit: !!installation };
  }
  async authorize(integration: string) {
    const identity = await this.identity();
    const row = this.env.DB ? await new D1AgentIntegrations(this.env.DB, this.auth.tenantId).get(integration)
      : (await this.database.pool.query<AgentIntegration>("SELECT * FROM app.agent_integrations WHERE tenant_id=$1 AND id=$2", [this.auth.tenantId, integration])).rows[0];
    if (!row || row.policy === "disabled") throw forbidden();
    if (row.kind === "hetzner" && identity.kind !== "access_token") {
      const { tenantId, userId, sessionVersion, oauthInstallationId, oauthGrantId, oauthExpiresAt } = this.auth;
      if (identity.kind !== "oauth" || row.credential_id !== "hetzner" || !oauthInstallationId || !oauthGrantId ||
          typeof oauthExpiresAt !== "number") throw forbidden();
      const client = { tenantId, userId, sessionVersion, installationId: oauthInstallationId, grantId: oauthGrantId, expiresAt: oauthExpiresAt };
      const scope = this.env.DB ? await activeD1HetznerScope(this.env.DB, client) : await activeHetznerScope(this.database.pool, client);
      if (scope !== requiredIntegrationScope(row)) throw forbidden();
      return { identity, integration: row };
    }
    if (identity.kind !== "oauth" && (!row.available || !identity.scopes.includes(requiredIntegrationScope(row)))) throw forbidden();
    const access = connectionAccess(row, identity.scopes, identity.policy, identity.explicit || this.auth.explicitIntegrationScopes);
    if (access === "blocked") throw forbidden();
    if (access === "requestable") throw new AgentApiError(403, "insufficient_scope", "Approve this integration before making the request.", requiredIntegrationScope(row));
    return {identity, integration: row};
  }
  async reflection() {
    const identity = await this.identity();
    const rows = this.env.DB ? await new D1AgentIntegrations(this.env.DB, this.auth.tenantId).list()
      : (await this.database.pool.query<AgentIntegration>("SELECT * FROM app.agent_integrations WHERE tenant_id=$1 ORDER BY name,id", [this.auth.tenantId])).rows;
    const result = [];
    for (const row of rows) {
      if (row.policy === "disabled" || (identity.kind !== "oauth" && ((identity.kind === "vm" && row.kind === "hetzner") || !identity.scopes.includes(requiredIntegrationScope(row))))) continue;
      let access: "granted" | "requestable" | "unavailable" = "granted";
      try { await this.authorize(row.id); } catch (error) {
        if (!(error instanceof AgentApiError) || error.status === 401) throw error;
        access = error.code === "insufficient_scope" ? "requestable" : "unavailable";
      }
      const path = row.kind === "linear" ? "/graphql" : row.kind === "x" ? "/2/users/me" : row.kind === "cloudflare" ? "/zones" : row.kind === "fly" ? "/v1/apps" : row.kind === "hetzner" ? "/v1/servers" : row.kind === "exe" ? "/exec" : "/";
      const method = row.kind === "linear" || row.kind === "exe" ? "POST" : "GET";
      const requestExample = {integration:row.id,method,path,...(row.kind === "linear" ? {headers:{"Content-Type":"application/json"},body:JSON.stringify({query:"query { viewer { id name } }"})} : row.kind === "exe" ? {headers:{"Content-Type":"text/plain"},body:"help"} : {})};
      result.push({...publicIntegration(row), access, requestExample, instructions: "Call MCP request_api with this integration ID and requestExample; no shell, local VM, raw HTTP client or access token is needed. Read retained results with read_api_response. " + (row.kind === "cloudflare" ? "Use paths relative to the Cloudflare v4 REST API. Cloudflare enforces the accounts and permissions authorized on its consent screen." : row.kind === "x" ? "Use the HTTP request endpoint with an X API v2 path, such as /2/users/me. Only granted OAuth scopes and supported resources are available." : row.kind === "linear" ? "Use the HTTP request endpoint with path /graphql and a JSON GraphQL body." : row.kind === "exe" ? "Use the HTTP request endpoint with POST /exec and a text/plain exe.dev command body." : row.kind === "amp" ? "Use the HTTP request endpoint with a path relative to the configured Amp API base." : row.kind === "clickup" ? "Use the HTTP request endpoint with a path relative to /api/v2." : row.kind === "fly" ? "Use the HTTP request endpoint with a Fly Machines API path, such as /v1/apps." : row.kind === "hetzner" ? "Use native Hetzner Cloud /v1 paths, methods, query and body. The owner’s Hetzner checkbox grants access to the project API. Hetzner enforces the token’s permissions; a Read & Write token permits changes, deletions, and billable resources." : row.kind === "model" ? "Use the HTTP request endpoint with an OpenAI-compatible path relative to /v1." : "Use the HTTP request endpoint with a relative API path and query. Access covers this integration, bounded by the upstream credential permissions.")});
    }
    return {identity: {id: identity.id, kind: identity.kind}, scopes: normalizeScopes(identity.scopes).filter(scope => !identity.policy.disabled_scopes.includes(scope)), proxy: {
      requestUrl: appConfig(this.env).origin + "/api/v1/agent/requests",
      readResponseUrl: appConfig(this.env).origin + "/api/v1/agent/responses/read",
      requestTool: "request_api", readResponseTool: "read_api_response",
      authentication: "Call MCP request_api with integration, method and relative path (see each requestExample). MCP supplies authorization. Client connections and API keys need proxy:use and the integration permission. read_api_response retrieves retained response handles. If these tools are missing from the client catalog, refresh/reconnect the connector and compare server tools/list; an HTTP URL alone is not usable by a tool-only client.",
    }, integrations: result};
  }
  private egress() {
    return new CredentialBackedEgress(this.env, this.auth.tenantId,
      async integration => {
        const grant = await this.authorize(integration);
        this.requireProxyScope(grant.identity);
        return grant;
      }, () => this.identity());
  }
  forward(integration: string, path: string, request: Request, expectedOperationEpoch?: number) {
    return this.egress().forward(integration, path, request, expectedOperationEpoch);
  }
  assertRequest(integration: AgentIntegration, path: string) {
    return this.egress().assertRequest(integration, path);
  }
  forwardX(connectionId: string, path: string, request: Request) {
    return this.egress().forwardX(connectionId, path, request);
  }
  private requireProxyScope(identity: { kind: string; scopes: string[] }) {
    if (identity.kind === "oauth" && !identity.scopes.includes("proxy:use")) {
      throw new AgentApiError(403,"insufficient_scope","The proxy:use scope is required.","proxy:use");
    }
  }

  private async reserveResponse(id: string, identityId: string, integrationId: string, epoch: number, key: string, expiresAt: string) {
    if (this.env.DB) {
      return new D1AgentResponses(this.env.DB, this.auth.tenantId).reserve(id,identityId,integrationId,epoch,key,expiresAt);
    }
    await this.database.pool.query(`INSERT INTO app.agent_proxy_responses
      (tenant_id,id,identity_id,integration_id,integration_epoch,object_key,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [this.auth.tenantId,id,identityId,integrationId,epoch,key,expiresAt]);
  }

  private async completeResponse(id: string, size: number) {
    if (this.env.DB) return new D1AgentResponses(this.env.DB, this.auth.tenantId).complete(id,size);
    await this.database.pool.query("UPDATE app.agent_proxy_responses SET size=$3 WHERE tenant_id=$1 AND id=$2",[this.auth.tenantId,id,size]);
  }

  async request(input: z.infer<typeof requestApiInput>, signal?: AbortSignal):Promise<z.infer<typeof requestApiResponse>> {
    if(this.auth.authMethod==="oauth"&&!this.auth.scopes.includes("proxy:use"))throw new AgentApiError(403,"insufficient_scope","The proxy:use scope is required.","proxy:use");
    const parsed = requestApiInput.parse(input);
    // Decode and size-check before any upstream operation.
    let bytes: Uint8Array | undefined;
    try { bytes = parsed.body === undefined ? undefined : parsed.encoding === "base64" ? decodeBase64(parsed.body) : new TextEncoder().encode(parsed.body); }
    catch { throw new AgentApiError(400, "invalid_request", "Invalid base64 request body."); }
    if (bytes && bytes.byteLength > proxyLimits.requestBytes) throw new AgentApiError(413, "request_too_large", "Request body exceeds the proxy limit.");
    const outbound=await proxyRequestBody(this.env,this.auth,parsed);
    const { integration } = await this.authorize(parsed.integration);
    const checkOriginalOperation = async () => {
      const grant = await this.authorize(parsed.integration);
      this.requireProxyScope(grant.identity);
      if (grant.integration.operation_epoch !== integration.operation_epoch) throw forbidden();
      return grant;
    };
    const response = await this.forward(parsed.integration, parsed.path, new Request(`${appConfig(this.env).origin}/mcp`, {method:parsed.method,headers:outbound.headers,body:outbound.body,signal,duplex:"half"} as RequestInit),integration.operation_epoch);
    const headers: Record<string,string> = {}; response.headers.forEach((value,key) => {headers[key]=value;});
    const reader = response.body?.getReader(), chunks: Uint8Array[] = [];
    let size = 0, buffered = 0, block = 0;
    let preview="";
    const inlineLimit=parsed.maxResultBytes ? Math.min(32768,Math.floor(parsed.maxResultBytes/4)) : 32768;
    let handle: string | undefined, expiresAt: string | undefined, key: string | undefined;
    // R2 accepts known-length byte buffers. Store bounded 1 MiB blocks while
    // consuming upstream, rather than buffering the complete response in memory.
    const pending = new Uint8Array(STORAGE_BLOCK_BYTES); let pendingSize = 0;
    const write = async (value: Uint8Array) => {
      for (let offset=0;offset<value.byteLength;) {
        const count=Math.min(pending.length-pendingSize,value.byteLength-offset);
        pending.set(value.subarray(offset,offset+count),pendingSize);pendingSize+=count;offset+=count;
        if(pendingSize===pending.length) { await this.env.PROXY_ARTIFACTS!.put(`${key}/${block++}`,pending.slice().buffer);pendingSize=0; }
      }
    };
    try {
      if (reader) for (;;) {
        const {done,value} = await reader.read(); if (done) break;
        if(!size)preview=new TextDecoder().decode(value.subarray(0,160));
        size += value.byteLength;
        if (size > proxyLimits.responseBytes) throw new Error("Proxy response exceeds limit");
        if (!key && size > inlineLimit) {
          if (!this.env.PROXY_ARTIFACTS) throw new Error("Response storage unavailable");
          const grant = await checkOriginalOperation();
          handle = crypto.randomUUID(); expiresAt = new Date(Date.now()+1800_000).toISOString();
          key = `agent-responses/${this.auth.tenantId}/${grant.identity.id}/${handle}`;
          await this.reserveResponse(handle,grant.identity.id,parsed.integration,grant.integration.operation_epoch,key,expiresAt);
          // Start the maintenance heartbeat even on otherwise idle tenants.
          if(this.env.SCHEDULER) await this.env.SCHEDULER.get(this.env.SCHEDULER.idFromName("global")).fetch("https://scheduler/wake",{method:"POST"});
          for (const chunk of chunks) await write(chunk);
          chunks.length = 0;
        }
        if (key) await write(value); else { chunks.push(value); buffered += value.byteLength; }
      }
      if (key) {
        if(pendingSize) await this.env.PROXY_ARTIFACTS!.put(`${key}/${block++}`,pending.slice(0,pendingSize).buffer);
        await checkOriginalOperation();
        await this.completeResponse(handle!,size);
        const receipt={status:response.status,headers,size,encoding:"base64" as const,handle:handle!,expiresAt:expiresAt!};
        return parsed.maxResultBytes ? proxyReceipt(receipt,parsed.maxResultBytes,preview) : receipt;
      }
      const body = new Uint8Array(buffered); let offset = 0; for (const chunk of chunks) {body.set(chunk,offset);offset+=chunk.byteLength;}
      await checkOriginalOperation();
      let result:{status:number;headers:Record<string,string>;size:number;encoding:"utf8"|"base64";body:string};
      try { result={status:response.status,headers,size,encoding:"utf8",body:new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(body)}; }
      catch { result={status:response.status,headers,size,encoding:"base64",body:encodeBase64(body)}; }
      if(!parsed.maxResultBytes || proxyResultSize(result)<=parsed.maxResultBytes)return result;
      if(!this.env.PROXY_ARTIFACTS)throw new Error("Response storage unavailable");
      const grant=await checkOriginalOperation();handle=crypto.randomUUID();expiresAt=new Date(Date.now()+1800_000).toISOString();key=`agent-responses/${this.auth.tenantId}/${grant.identity.id}/${handle}`;
      await this.reserveResponse(handle,grant.identity.id,parsed.integration,grant.integration.operation_epoch,key,expiresAt);
      await write(body);if(pendingSize)await this.env.PROXY_ARTIFACTS.put(`${key}/${block++}`,pending.slice(0,pendingSize).buffer);
      await checkOriginalOperation();await this.completeResponse(handle!,size);
      if(this.env.SCHEDULER)await this.env.SCHEDULER.get(this.env.SCHEDULER.idFromName("global")).fetch("https://scheduler/wake",{method:"POST"});
      return proxyReceipt({status:response.status,headers,size,encoding:"base64",handle,expiresAt},parsed.maxResultBytes,preview);
    } catch (error) {
      await reader?.cancel().catch(() => {});
      if (error instanceof AgentApiError) throw error;
      throw new AgentApiError(502,"proxy_failed","The upstream response could not be retained.");
    }
  }
  async query(input:z.infer<typeof queryApiResponseInput>) {
    const value=queryApiResponseInput.parse(input),row=await this.authorizeRead({handle:value.handle,offset:0});
    if(this.auth.authMethod==="oauth"&&!this.auth.scopes.includes("proxy:use"))throw new AgentApiError(403,"insufficient_scope","The proxy:use scope is required.","proxy:use");
    const readBytes=async(offset:number,length:number)=>{
      const parts:Uint8Array[]=[];let size=0;
      while(size<length){const chunk=await this.read({handle:value.handle,offset:offset+size,limit:Math.min(65536,length-size)});const bytes=decodeBase64(chunk.body);if(!bytes.length)break;parts.push(bytes);size+=bytes.length;}
      const bytes=new Uint8Array(size);let at=0;for(const part of parts){bytes.set(part,at);at+=part.length;}return bytes;
    };
    if(value.mode==="bytes"){
      if(value.offset>row.size)throw new AgentApiError(400,"invalid_request","Offset exceeds response size.");
      const bytes=await readBytes(value.offset,Math.min(value.limit,row.size-value.offset));
      let length=bytes.length;
      const result=()=>({handle:value.handle,mode:value.mode,data:encodeBase64(bytes.subarray(0,length)),offset:value.offset,nextOffset:value.offset+length,done:value.offset+length>=row.size,encoding:"base64" as const});
      while(length&&proxyResultSize(result())>value.maxResultBytes)length--;
      return result();
    }
    // Bounded parsing protects the Worker from arbitrary-size JSON and lines.
    if(row.size>1024*1024)throw new AgentApiError(413,"query_too_large","JSON/text query parsing is limited to 1 MiB. Use bounded byte ranges instead.");
    let text:string;try{text=new TextDecoder("utf-8",{fatal:true}).decode(await readBytes(0,row.size));}catch{throw new AgentApiError(400,"invalid_encoding","Response is binary; use mode bytes.");}
    let selected:unknown;
    if(value.mode==="text")selected=text.split("\n");
    else {
      // No root reference, function calls or multi-select constructors: those can
      // amplify a small document into quadratic/exponential intermediate data.
      if(/[(${},]/.test(value.expression))throw new AgentApiError(400,"query_not_supported","Use JMESPath field/index projections, slices and filters; functions, root references and constructors are not supported.");
      try{selected=search(JSON.parse(text),value.expression);}catch{throw new AgentApiError(400,"invalid_query","Response must be valid JSON and expression valid JMESPath.");}
    }
    const array=Array.isArray(selected),items=array?selected as unknown[]:[selected];
    if(value.offset>items.length)throw new AgentApiError(400,"invalid_request","Offset exceeds selected result length.");
    let count=Math.min(value.limit,items.length-value.offset);
    const result=()=>({handle:value.handle,mode:value.mode,data:array?items.slice(value.offset,value.offset+count):items[value.offset]??null,offset:value.offset,nextOffset:value.offset+count,done:value.offset+count>=items.length,encoding:value.mode==="text"?"utf8" as const:"json" as const});
    while(count>0&&proxyResultSize(result())>value.maxResultBytes)count--;
    if(!count&&value.offset<items.length)throw new AgentApiError(413,"query_result_too_large","A selected value exceeds the result budget. Select narrower fields or use byte ranges.");
    await this.authorizeRead({handle:value.handle,offset:0});return result();
  }

  async authorizeRead(input: z.infer<typeof readApiResponseInput>) {
    const {handle,offset} = readApiResponseInput.parse(input), identity = await this.identity();
    this.requireProxyScope(identity);
    const row = this.env.DB ? await new D1AgentResponses(this.env.DB, this.auth.tenantId).get(handle,identity.id)
      : (await this.database.pool.query<{object_key: string; size: number; integration_id: string; integration_epoch: number}>("SELECT object_key,size,integration_id,integration_epoch FROM app.agent_proxy_responses WHERE tenant_id=$1 AND id=$2 AND identity_id=$3 AND expires_at>clock_timestamp() AND size IS NOT NULL", [this.auth.tenantId,handle,identity.id])).rows[0];
    if (!row) throw new AgentApiError(404,"not_found","Response handle not found or expired.");
    const grant = await this.authorize(row.integration_id);
    if (grant.integration.operation_epoch !== row.integration_epoch) throw forbidden();
    if (offset > row.size) throw new AgentApiError(400,"invalid_request","Offset exceeds response size.");
    return row;
  }
  async read(input: z.infer<typeof readApiResponseInput>) {
    if(this.auth.authMethod==="oauth"&&!this.auth.scopes.includes("proxy:use"))throw new AgentApiError(403,"insufficient_scope","The proxy:use scope is required.","proxy:use");
    const {handle,offset} = readApiResponseInput.parse(input), row = await this.authorizeRead(input);
    const length = Math.min(input.limit ?? 65536,row.size-offset), body = new Uint8Array(length);
    let copied=0;
    while(copied<length) {
      const absolute=offset+copied, part=Math.floor(absolute/STORAGE_BLOCK_BYTES), within=absolute%STORAGE_BLOCK_BYTES, count=Math.min(length-copied,STORAGE_BLOCK_BYTES-within);
      const object=await this.env.PROXY_ARTIFACTS?.get(`${row.object_key}/${part}`,{range:{offset:within,length:count}});
      if(!object) throw new AgentApiError(404,"not_found","Response body unavailable.");
      const bytes=new Uint8Array(await object.arrayBuffer());
      if(bytes.byteLength!==count) throw new AgentApiError(502,"proxy_failed","Stored response chunk is incomplete.");
      body.set(bytes,copied);copied+=count;
    }
    await this.authorizeRead(input);
    return {handle,offset,nextOffset:offset+body.byteLength,size:row.size,encoding:"base64" as const,body:encodeBase64(body),done:offset+body.byteLength>=row.size};
  }
}
export async function listAgentPolicies(env: Env, tenantId: string) {
  const rows = env.DB ? await new D1AgentIntegrations(env.DB, tenantId).list()
    : (await databaseFor(env).pool.query<AgentIntegration>("SELECT * FROM app.agent_integrations WHERE tenant_id=$1 ORDER BY name,id",[tenantId])).rows;
  return { integrations: rows.map(publicIntegration) };
}
export async function cleanupAgentResponses(env: Env) {
  if (!env.PROXY_ARTIFACTS) return;
  const now = Date.now();
  const rows = env.DB ? await expiredD1AgentResponses(env.DB,now)
    : (await databaseFor(env).pool.query<{tenant_id:string;id:string;object_key:string}>("SELECT tenant_id,id,object_key FROM app.agent_proxy_responses WHERE expires_at<clock_timestamp() ORDER BY expires_at LIMIT 100")).rows;
  for (const row of rows) {
    let cursor: string | undefined;
    do {
      const page = await env.PROXY_ARTIFACTS.list({prefix: row.object_key+"/",cursor,limit:1000});
      if(page.objects.length) await env.PROXY_ARTIFACTS.delete(page.objects.map(object=>object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while(cursor);
    if (env.DB) await env.DB.prepare("DELETE FROM agent_proxy_responses WHERE tenant_id=?1 AND id=?2 AND expires_at<=?3")
      .bind(row.tenant_id,row.id,now).run();
    else await databaseFor(env).pool.query("DELETE FROM app.agent_proxy_responses WHERE tenant_id=$1 AND id=$2 AND expires_at<clock_timestamp()",[row.tenant_id,row.id]);
  }
}
export function encodeBase64(bytes: Uint8Array) { return Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength).toString("base64"); }
function decodeBase64(body:string): Uint8Array<ArrayBuffer> {
  if (body.length%4 || /[^A-Za-z0-9+/=]/.test(body) || !/^[A-Za-z0-9+/]*={0,2}$/.test(body)) throw new Error();
  const alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if(body.endsWith("==") ? (alphabet.indexOf(body.at(-3)!) & 15)!==0 : body.endsWith("=") && (alphabet.indexOf(body.at(-2)!) & 3)!==0) throw new Error();
  return Buffer.from(body,"base64");
}
