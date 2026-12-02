import { AgentsService } from "./agents/application/agents-service";
import { D1OidcRepository } from "./auth/storage/d1-oidc";
import { inspectD1OAuthGrant } from "./access-control/storage/d1-oauth-installations";
import { D1NativeAccounts } from "./auth/storage/d1-native-accounts";
import { PortableGrants } from "./portable/application/grants";
import { SshService } from "./ssh/application/ssh-service";
import { HetznerClientKeyService } from "./integrations/application/hetzner-client-key";
import { AwsIntegrationService } from "./integrations/application/aws-service";
import { HetznerSshService } from "./integrations/application/hetzner-ssh";
import { ProxyService } from "./proxy/application/proxy-service";
import { AccessControlService } from "./access-control/application/access-control-service";
import { AppsService } from "./apps/application/apps-service";

import { IntegrationsService } from "./integrations/application/integrations-service";
import { VmGrantsService } from "./vm-grants/application/vm-grants-service";
import { SubscriptionsService } from "./subscriptions/application/subscriptions-service";
import { TriggersService } from "./triggers/application/triggers-service";

import { eventsFor } from "./events/event-module";

import { activeVmAuthorization } from "./vm-grants/application/vm-auth";
import { BuiltinSkillError, builtinSkillDocuments, builtinSkillEntry, builtinSkill, builtinSkillResource } from "./skills/builtin-skills";

import type { Env, OAuthProps } from "./types";

import { databaseFor } from "./postgres/database";
import { IdentityRepository } from "./auth/storage/identity-repository";
import { accessTokensFor } from "./access-control/application/access-tokens";

import { AGENT_SCOPES, normalizeScopes } from "./access-control/domain/scopes";

export { ServiceError, publicValue } from "./service-contract";
import { ServiceError, publicValue } from "./service-contract";

type Scope = (typeof AGENT_SCOPES)[number];

export class ApiService {
  get agents() {
    return new AgentsService(this.env,this.auth,scope => this.authorize(scope),scope => this.authorizeOwnerSession(scope),this.ctx);
  }
  get events() {
    return eventsFor(this.env, this.auth, scope => this.authorize(scope));
  }
  get triggers() {
    return new TriggersService(this.env, this.auth, scope => this.authorize(scope));
  }
  get subscriptions() {
    return new SubscriptionsService(this.env, this.auth, scope => this.authorize(scope), scope => this.authorizeOwnerSession(scope));
  }
  get portableGrants() { return new PortableGrants(this.env,this.auth,()=>this.authorize("vms:edit"),()=>this.authorizeOwnerSession("vms:edit")); }
  get vmGrants() {
    return new VmGrantsService(this.env, this.auth, scope => this.authorize(scope));
  }
  get aws() {
    return new AwsIntegrationService(this.env, this.auth, () => this.authorizeIdentity(), scope => this.authorizeOwnerSession(scope));
  }
  get integrations() {
    return new IntegrationsService(this.env, this.auth, scope => this.authorize(scope), scope => this.authorizeOwnerSession(scope));
  }
  get ssh() { return new SshService(this.env, this.auth, scope => this.authorizeOwnerSession(scope)); }
  get hetznerKeys() { return new HetznerClientKeyService(this.env, this.auth); }
  get hetznerSsh() {
    return new HetznerSshService(this.env, this.auth, scope => this.authorizeOwnerSession(scope));
  }
  get apps() {
    return new AppsService(this.env, this.auth, scope => this.authorize(scope), scope => this.authorizeOwnerSession(scope));
  }
  get access() {
    return new AccessControlService(this.env, this.auth, scope => this.authorize(scope), scope => this.authorizeOwnerSession(scope));
  }
  get proxy() {
    return new ProxyService(this.env, this.auth, scope => this.authorize(scope), scope => this.authorizeOwnerSession(scope));
  }
  authorizationDuration = 0;
  constructor(private env: Env, private auth: OAuthProps, private ctx?: ExecutionContext) {}

  async mcpListSkills(cursor?:string) {
    await this.authorizeIdentity();
    if(cursor)throw new BuiltinSkillError("The built-in catalog has no further pages.");
    return {resultType:"complete" as const,skills:builtinSkillDocuments.map(builtinSkillEntry),ttlMs:3_600_000,cacheScope:"private" as const};
  }
  async mcpGetSkill(uri:string) {
    await this.authorizeIdentity();
    return {resultType:"complete" as const,skill:builtinSkillEntry(builtinSkill(uri)),ttlMs:3_600_000,cacheScope:"private" as const};
  }
  async mcpReadSkill(uri:string) {
    await this.authorizeIdentity();
    return {contents:[builtinSkillResource(uri)],ttlMs:3_600_000,cacheScope:"private" as const};
  }

  private async authorize(scope: Scope): Promise<void> {
    if (this.auth.authMethod === "vm") {
      const current = await this.authorizeVmIdentity();
      if (!current.includes(scope)) throw new ServiceError(403, "insufficient_scope", `The ${scope} scope is required.`);
      return;
    }
    if (!(this.auth.oauthGrantId ? this.auth.scopes : normalizeScopes(this.auth.scopes)).includes(scope)) throw new ServiceError(403, "insufficient_scope", `The ${scope} scope is required.`);
    await this.authorizeIdentity(scope);
  }
  private async authorizeVmIdentity() {
    const current = await activeVmAuthorization(this.env, this.auth);
    if (!current) throw new ServiceError(401, "invalid_token", "The VM authorization is no longer active.");
    return current;
  }
  private async authorizeIdentity(scope?: Scope): Promise<void> {
    if (this.auth.authMethod === "vm") {
      await this.authorizeVmIdentity();
      return;
    }
    const started = performance.now();
    try {
      if (this.env.DB && (this.auth.authMethod === "session" || this.auth.authMethod === "access_token" || this.auth.authMethod === "oauth")) {
        const account = await new D1NativeAccounts(this.env.DB, this.env).identity(this.auth.userId);
        const oauthScopes = this.auth.authMethod === "oauth" && this.auth.oauthGrantId
          ? await inspectD1OAuthGrant(this.env.DB,this.auth,this.auth.oauthGrantId) : null;
        const oidc = this.auth.authMethod === "access_token" && this.auth.oidcAccessDigest
          ? await new D1OidcRepository(this.env.DB).access(this.auth.oidcAccessDigest) : null;
        const tokenActive = this.auth.authMethod === "session" || (this.auth.authMethod === "oauth" ? oauthScopes!==null :
          this.auth.oidcAccessDigest ? oidc?.tenant_id === this.auth.tenantId && oidc.user_id === this.auth.userId &&
            oidc.session_version === this.auth.sessionVersion && (!scope || oidc.scopes.includes(scope)) :
          !!this.auth.accessTokenId && await accessTokensFor(this.env,this.auth.tenantId).active(this.auth.accessTokenId));
        if (oauthScopes && scope && !oauthScopes.includes(scope)) throw new ServiceError(403,"insufficient_scope",`The ${scope} scope is required.`);
        if (!tokenActive || !account || account.tenant_id !== this.auth.tenantId || account.session_version !== this.auth.sessionVersion) {
          throw new ServiceError(401, "invalid_token", "The request is not authorized.");
        }
        return;
      }
      const database = databaseFor(this.env);
      const member = await new IdentityRepository(database, this.auth.tenantId).member(this.auth.userId);
      const tokenActive = !this.auth.accessTokenId || await accessTokensFor(this.env, this.auth.tenantId).active(this.auth.accessTokenId);
      if (member?.role !== "owner" || member.sessionVersion !== this.auth.sessionVersion || !tokenActive) throw new ServiceError(401, "invalid_token", "The request is not authorized.");
    } finally { this.authorizationDuration += performance.now() - started; }
  }
  private async authorizeOwnerSession(scope: Scope): Promise<void> { await this.authorize(scope); if (this.auth.authMethod !== "session") throw new ServiceError(403, "session_required", "An interactive owner session is required."); }
}
