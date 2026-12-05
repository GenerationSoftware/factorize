import { d1OAuthScopes, oauthScopesFromJson, type D1Installation } from "../storage/d1-oauth-installations";
import { teamPermissionPreferences } from "../storage/team-permission-preferences";
import { lockIntegrationTopology } from "../../integrations/storage/integration-removal-topology";

import { lockOAuthPolicy } from "./oauth-reconnect";
import { integrationForScope, integrationScopePattern } from "../domain/scopes";
import { installationScopes, listLegacyOAuthGrants, listOAuthInstallations, materializeLegacyOAuthInstallation } from "./oauth-installations";

import { TeamRepository } from "../storage/team-repository";
import { listAgentPolicies } from "../../proxy/application/agent-api";

import { accessToken, accessTokenBody, createdAccessToken, clientPermissionsUpdate, clientNameInput, authorizedClient } from "../api/access-contracts";
import { z } from "zod";
import { teamPermissionList, teamPermissionUpdate } from "../api/access-contracts";
import { permissionKey, standardPermissions } from "../domain/team-permission-defaults";
import type { Env, OAuthProps } from "../../types";
import { databaseFor } from "../../postgres/database";


import { accessTokenDigest, accessTokensFor, issueAccessToken } from "./access-tokens";
import { AGENT_SCOPES, normalizeScopes } from "../domain/scopes";
import { ServiceError, publicValue } from "../../service-contract";

export class AccessControlService {
  constructor(private env: Env, private auth: OAuthProps, private authorize: (scope: (typeof AGENT_SCOPES)[number]) => Promise<void>, private authorizeOwnerSession: (scope: (typeof AGENT_SCOPES)[number]) => Promise<void>) {}

  async getTeam() { await this.authorize("team:read"); if (this.env.DB) return {id:this.auth.tenantId,name:null}; const team = await new TeamRepository(databaseFor(this.env), this.auth.tenantId).get(); if (!team) throw new ServiceError(404, "not_found", "Team not found"); return team; }

  async renameMcpClient(input: unknown) {
    const { name } = clientNameInput.parse(input);
    if (this.auth.authMethod !== "oauth" || !this.auth.oauthGrantId) throw new ServiceError(403, "forbidden", "An OAuth connection is required.");
    if (this.env.DB) {
      const {tenantId,userId,sessionVersion,oauthGrantId,oauthInstallationId,oauthClientId,oauthExpiresAt}=this.auth;
      if (!oauthInstallationId || !oauthClientId || !oauthExpiresAt || oauthExpiresAt<=Date.now()/1000) {
        throw new ServiceError(403,"forbidden","An active OAuth connection is required.");
      }
      const updated=await this.env.DB.prepare(`UPDATE oauth_installations AS i SET display_name=?7
        WHERE (tenant_id,user_id,id,active_grant_id,client_id,active_session_version)=(?1,?2,?3,?4,?5,?6)
          AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM native_accounts a JOIN auth_users u ON u.id=a.user_id
            WHERE (a.tenant_id,a.user_id,a.session_version)=(?1,?2,?6) AND u.email_verified=1)
        RETURNING id`).bind(tenantId,userId,oauthInstallationId,oauthGrantId,oauthClientId,sessionVersion,name).first();
      if (!updated) throw new ServiceError(403,"forbidden","An active OAuth connection is required.");
      return {name};
    }
    await databaseFor(this.env).transaction(async sql => {
      const id = this.auth.oauthInstallationId ?? this.auth.oauthGrantId!;
      await lockIntegrationTopology(sql,this.auth.tenantId);
      await lockOAuthPolicy(sql, this.auth);
      const connection = await materializeLegacyOAuthInstallation(this.env, sql, this.auth, id);
      if (!connection || connection.active_grant_id !== this.auth.oauthGrantId) throw new ServiceError(403, "forbidden", "An active OAuth connection is required.");
      await sql.query("UPDATE app.oauth_installations SET display_name=$4 WHERE tenant_id=$1 AND user_id=$2 AND id=$3", [this.auth.tenantId, this.auth.userId, id, name]);
    });
    return { name };
  }

  async renameAuthorizedClient(grantId: string, input: unknown) {
    await this.authorizeOwnerSession("team:write");
    const { name } = clientNameInput.parse(input);
    if (this.env.DB) {
      const updated = await this.env.DB.prepare(`UPDATE oauth_installations SET display_name=?4
        WHERE (tenant_id,user_id,id)=(?1,?2,?3) AND revoked_at IS NULL RETURNING id`)
        .bind(this.auth.tenantId,this.auth.userId,grantId,name).first();
      if (!updated) throw new ServiceError(404,"not_found","Authorization not found.");
      return {name};
    }
    await databaseFor(this.env).transaction(async sql => {
      await lockIntegrationTopology(sql,this.auth.tenantId);
      await lockOAuthPolicy(sql, this.auth);
      if (!await materializeLegacyOAuthInstallation(this.env, sql, this.auth, grantId)) throw new ServiceError(404, "not_found", "Authorization not found.");
      await sql.query("UPDATE app.oauth_installations SET display_name=$4 WHERE tenant_id=$1 AND user_id=$2 AND id=$3", [this.auth.tenantId, this.auth.userId, grantId, name]);
    });
    return { name };
  }

  async listTeamPermissions() {
    await this.authorizeOwnerSession("team:read");
    const tenant = this.auth.tenantId;
    if (this.env.DB) {
      const [defaults, { integrations, scopeLabels }] = await Promise.all([
        this.env.DB.prepare("SELECT scope,enabled FROM team_permission_defaults WHERE tenant_id=?1")
          .bind(tenant).all<{scope:string;enabled:number}>(),
        permissionCatalog(this.env, tenant),
      ]);
      const saved = new Map(defaults.results.map(row=>[row.scope,row.enabled===1]));
      return publicValue(teamPermissionList, [
        ...d1OAuthScopes.map(scope=>({
          scope,name:scope,isDefault:saved.get(scope) ?? scope==="team:read",integrationId:null,kind:null,
          credentialId:null,preferenceSet:true,available:true,
        })),
        ...integrations.map(row => {
          const key = permissionKey(row.requiredScope);
          return { scope: row.requiredScope, name: row.name, label: scopeLabels[row.requiredScope], integrationId: row.id, kind: row.kind,
            credentialId: row.credentialId, available: row.available && row.policy !== "disabled",
            isDefault: saved.get(key) === true, preferenceSet: saved.has(key) };
        }),
      ]);
    }
    const [preferences, { integrations, scopeLabels }] = await Promise.all([
      teamPermissionPreferences(databaseFor(this.env).pool, tenant), permissionCatalog(this.env, tenant),
    ]);
    const permission = (scope: string, name: string, available: boolean, integration?: {id:string;kind:string;credentialId:string}) => ({
      scope, name, label: scopeLabels[scope], integrationId: integration?.id ?? null, kind: integration?.kind ?? null,
      credentialId: integration?.credentialId ?? null, available, isDefault: preferences.get(permissionKey(scope)) === true,
      preferenceSet: !integration || preferences.has(permissionKey(scope)),
    });
    return publicValue(teamPermissionList, [
      ...standardPermissions.map(scope => permission(scope, scope, true)),
      ...integrations.map(row => permission(row.requiredScope, row.name, row.available && row.policy !== "disabled", row)),
    ]);
  }

  async updateTeamPermission(input: unknown) {
    await this.authorizeOwnerSession("team:write");
    const { scope, isDefault } = teamPermissionUpdate.parse(input);
    const tenant = this.auth.tenantId;
    if (this.env.DB) {
      const match = integrationScopePattern.exec(scope);
      if (!match && !d1OAuthScopes.includes(scope)) throw new ServiceError(409,"conflict","Permission is unavailable.");
      const saved = await this.env.DB.prepare(`INSERT INTO team_permission_defaults(tenant_id,scope,enabled)
        SELECT ?1,?2,?3 WHERE ?4 IS NULL OR EXISTS(SELECT 1 FROM agent_integrations
          WHERE tenant_id=?1 AND id=?4 AND epoch=?5 AND available=1 AND policy<>'disabled')
        ON CONFLICT(tenant_id,scope) DO UPDATE SET enabled=excluded.enabled RETURNING scope`)
        .bind(tenant,permissionKey(scope),Number(isDefault),match?.[1] ?? null,match ? Number(match[2]) : null).first();
      if (!saved) throw new ServiceError(409,"conflict","Integration availability changed. Reload permissions.");
      return {ok:true};
    }
    await databaseFor(this.env).transaction(async sql => {
      await lockIntegrationTopology(sql,tenant);
      if (!standardPermissions.includes(scope)) {
        const { integrations } = await listAgentPolicies(this.env,tenant);
        if (!integrations.some(row => row.requiredScope === scope && row.available && row.policy !== "disabled")) {
          throw new ServiceError(409,"conflict","Integration availability changed. Reload permissions.");
        }
      }
      await sql.query(`INSERT INTO app.team_permission_defaults (tenant_id,permission,enabled)
        VALUES($1,$2,$3) ON CONFLICT (tenant_id,permission) DO UPDATE SET enabled=excluded.enabled`,[tenant,permissionKey(scope),isDefault]);
    });
    return {ok:true};
  }

  async updateClientPermissions(grantId: string, input: unknown) {
    await this.authorizeOwnerSession("team:write");
    const edit = clientPermissionsUpdate.parse(input);
    const { tenantId, userId } = this.auth;
    const conflict = () => new ServiceError(409, "conflict", "Connection permissions changed. Reload permissions.");
    if (this.env.DB) {
      const db = this.env.DB;
      const current = await db.prepare(`SELECT selected_scopes,active_scopes,live_scopes,policy_revision
        FROM oauth_installations WHERE (tenant_id,user_id,id)=(?1,?2,?3) AND revoked_at IS NULL`)
        .bind(tenantId,userId,grantId)
        .first<Pick<D1Installation,"selected_scopes"|"active_scopes"|"live_scopes"|"policy_revision">>();
      if (!current || (edit.expectedRevision !== undefined && current.policy_revision !== edit.expectedRevision)) throw conflict();
      const permissions = await permissionCatalog(this.env, tenantId);
      const { selected, active, live, additions } = editConnectionScopes(edit, permissions,
        oauthScopesFromJson(current.selected_scopes), oauthScopesFromJson(current.active_scopes), oauthScopesFromJson(current.live_scopes));
      const updated = await db.prepare(`UPDATE oauth_installations SET selected_scopes=?4,active_scopes=?5,live_scopes=?6,
        policy_revision=policy_revision+1
        WHERE (tenant_id,user_id,id)=(?1,?2,?3) AND revoked_at IS NULL AND policy_revision=?7
        AND NOT EXISTS(SELECT 1 FROM json_each(?8) requested WHERE NOT EXISTS (
          SELECT 1 FROM agent_integrations g WHERE g.tenant_id=?1 AND g.available=1 AND g.policy<>'disabled'
            AND requested.value='integration:'||g.id||':'||g.epoch)) RETURNING id`)
        .bind(tenantId,userId,grantId,JSON.stringify(selected),JSON.stringify(active),JSON.stringify(live),
          current.policy_revision,JSON.stringify(additions.filter(scope => integrationScopePattern.test(scope)))).first();
      if (!updated) throw conflict();
      return {ok:true};
    }
    await databaseFor(this.env).transaction(async sql => {
      await lockIntegrationTopology(sql,tenantId);
      await lockOAuthPolicy(sql, this.auth);
      const row = await materializeLegacyOAuthInstallation(this.env, sql, this.auth, grantId);
      if (!row) throw new ServiceError(404, "not_found", "Authorization not found.");
      if (edit.expectedRevision !== undefined && edit.expectedRevision !== row.policy_revision) throw conflict();
      const permissions = await permissionCatalog(this.env, tenantId);
      const { selected, active, live } = editConnectionScopes(edit, permissions, row.selected_scopes, row.active_scopes, row.live_scopes);
      await sql.query(`UPDATE app.oauth_installations SET selected_scopes=$4,active_scopes=$5,live_scopes=$6,
        legacy_implicit_scopes=$7,policy_revision=policy_revision+1 WHERE tenant_id=$1 AND user_id=$2 AND id=$3`,
        [tenantId, userId, grantId, selected, active, live, row.legacy_implicit_scopes.filter(scope => selected.includes(scope))]);
    });
    return { ok: true };
  }

  async listAuthorizedClients() {
    await this.authorizeOwnerSession("team:read");
    if (!this.env.OAUTH_PROVIDER) throw new ServiceError(503, "operation_failed", "OAuth management unavailable");
    if (this.env.DB) {
      const { results } = await this.env.DB.prepare(`SELECT * FROM oauth_installations WHERE tenant_id=?1 AND user_id=?2
        AND revoked_at IS NULL AND active_grant_id IS NOT NULL ORDER BY created_at DESC,id`)
        .bind(this.auth.tenantId,this.auth.userId).all<D1Installation>();
      const { available, scopeLabels, hetznerScope } = await permissionCatalog(this.env, this.auth.tenantId);
      return publicValue(z.array(authorizedClient),await Promise.all(results.map(async row => {
        const appName = (await this.env.OAUTH_PROVIDER!.lookupClient(row.client_id))?.clientName ?? row.client_id;
        const scopes = oauthScopesFromJson(row.selected_scopes);
        const credentialScopes = row.active_session_version===this.auth.sessionVersion
          ? oauthScopesFromJson(row.active_scopes).filter(scope=>scopes.includes(scope) && available.includes(scope)) : [];
        return {grantId:row.id,clientId:row.client_id,clientName:row.display_name ?? appName,appName,
          availableScopes:[...new Set([...available,...scopes])],scopeLabels,scopes,credentialScopes,pendingScopes:scopes.filter(scope=>!credentialScopes.includes(scope) && scope!==hetznerScope),
          revision:row.policy_revision,authorizationDate:new Date(row.created_at).toISOString(),expiresAt:null,lastUsedAt:null};
      })));
    }
    const db = databaseFor(this.env);
    const legacy = await listLegacyOAuthGrants(this.env, this.auth);
    // Materialize only exact old grants, never coalescing two installations of one OAuth client.
    if (legacy.length) await db.transaction(async sql => {
      await lockIntegrationTopology(sql,this.auth.tenantId);
      await lockOAuthPolicy(sql, this.auth);
      for (const grant of legacy) await materializeLegacyOAuthInstallation(this.env, sql, this.auth, grant.id, undefined, undefined, grant);
    });
    const [rows, owner, { available, scopeLabels, hetznerScope }] = await Promise.all([
      listOAuthInstallations(db.pool, this.auth.tenantId, this.auth.userId),
      db.pool.query<{ username: string }>("SELECT username FROM app.auth_users WHERE id=$1", [this.auth.userId]),
      permissionCatalog(this.env, this.auth.tenantId),
    ]);
    const clientIds = [...new Set(rows.map(row => row.client_id))];
    const byId = new Map(await Promise.all(clientIds.map(async clientId => [clientId, await this.env.OAUTH_PROVIDER!.lookupClient(clientId)] as const)));
    return publicValue(z.array(authorizedClient), rows.map(row => {
      const appName = byId.get(row.client_id)?.clientName ?? row.client_id;
      const inactive = (row.active_expires_at !== null && row.active_expires_at.getTime() <= Date.now()) || row.active_session_version !== this.auth.sessionVersion;
      const credentialScopes = inactive ? [] : installationScopes(row).filter(scope => !integrationForScope(scope) || available.includes(scope));
      const pendingScopes = row.selected_scopes.filter(scope => !credentialScopes.includes(scope) && scope !== hetznerScope);
      return { grantId: row.id, clientId: row.client_id, clientName: row.display_name ?? appName, appName,
        availableScopes: [...new Set([...available, ...row.selected_scopes])], scopeLabels, scopes: row.selected_scopes,
        credentialScopes, pendingScopes, revision: row.policy_revision, integrationOverrides: {}, ownerUsername: owner.rows[0]?.username,
        authorizationDate: row.created_at.toISOString(), expiresAt: row.active_expires_at?.toISOString() ?? null, lastUsedAt: null };
    }));
  }

  async revokeOAuthAuthorization(grantId: string) {
    await this.authorizeOwnerSession("team:write");
    if (!this.env.OAUTH_PROVIDER) throw new ServiceError(503,"operation_failed","OAuth management unavailable");
    if (this.env.DB) {
      const result = await this.env.DB.prepare(`UPDATE oauth_installations SET revoked_at=?4,policy_revision=policy_revision+1
          WHERE (tenant_id,user_id,id)=(?1,?2,?3) AND revoked_at IS NULL RETURNING active_grant_id`)
          .bind(this.auth.tenantId,this.auth.userId,grantId,Date.now()).all<{active_grant_id:string|null}>();
      if (!result.results.length) throw new ServiceError(404,"not_found","Authorization not found");
      const grant = result.results[0].active_grant_id;
      if (grant) await this.env.OAUTH_PROVIDER.revokeGrant(grant,this.auth.userId).catch(() => {
        console.warn("factorize.oauth_provider_revocation_pending");
      });
      return {revoked:1};
    }
    const activeGrant = await databaseFor(this.env).transaction(async sql => {
      await lockIntegrationTopology(sql,this.auth.tenantId);
      await lockOAuthPolicy(sql, this.auth);
      const row = await materializeLegacyOAuthInstallation(this.env, sql, this.auth, grantId);
      if (!row) throw new ServiceError(404,"not_found","Authorization not found");
      await sql.query("UPDATE app.oauth_installations SET revoked_at=now(),policy_revision=policy_revision+1 WHERE tenant_id=$1 AND user_id=$2 AND id=$3", [this.auth.tenantId,this.auth.userId,grantId]);
      return row.active_grant_id;
    });
    if (activeGrant) await this.env.OAUTH_PROVIDER.revokeGrant(activeGrant,this.auth.userId).catch(() => {
      // The committed installation tombstone already stops resource/refresh use.
      console.warn("factorize.oauth_provider_revocation_pending");
    });
    return {revoked:1};
  }

  async revokeAuthorizedClient(clientId: string) {
    await this.authorizeOwnerSession("team:write");
    const matching = (await this.listAuthorizedClients()).filter(row => row.clientId === clientId);
    if (matching.length !== 1) throw new ServiceError(matching.length ? 409 : 404, matching.length ? "conflict" : "not_found", "Choose the exact connection to revoke.");
    return this.revokeOAuthAuthorization(matching[0].grantId);
  }

  async listAccessTokens() { await this.authorizeOwnerSession("team:read"); return publicValue(z.array(accessToken), (await accessTokensFor(this.env, this.auth.tenantId).list()).map(token => ({ ...token, created_at: new Date(token.created_at).toISOString(), expires_at: new Date(token.expires_at).toISOString(), last_used_at: token.last_used_at ? new Date(token.last_used_at).toISOString() : null, revoked_at: token.revoked_at ? new Date(token.revoked_at).toISOString() : null, scopes: normalizeScopes(token.scopes) }))); }

  async createAccessToken(input: unknown) {
    await this.authorizeOwnerSession("team:write");
    const { name, scopes: requested, expiryDays } = accessTokenBody.parse(input);
    const { tenantId, userId, sessionVersion } = this.auth;
    const { available } = await permissionCatalog(this.env, tenantId);
    const scopes = validatePermissionSelection(requested, available);
    const token = issueAccessToken(tenantId);
    const expiresAt = new Date(Date.now() + expiryDays * 86_400_000).toISOString();
    const metadata = await accessTokensFor(this.env, tenantId).create({
      name, scopes, expiresAt, digest: await accessTokenDigest(token), userId, sessionVersion,
    });
    if (!metadata) throw new ServiceError(401, "invalid_token", "The owner session is no longer active.");
    return publicValue(createdAccessToken, {
      ...metadata, created_at: new Date(metadata.created_at).toISOString(),
      expires_at: new Date(metadata.expires_at).toISOString(), token,
    });
  }

  async revokeAccessToken(id: string) { await this.authorizeOwnerSession("team:write"); if (!await accessTokensFor(this.env, this.auth.tenantId).revoke(id)) throw new ServiceError(404, "not_found", "Access token not found"); return { revoked: true }; }
}

async function permissionCatalog(env: Env, tenantId: string) {
  const { integrations } = await listAgentPolicies(env, tenantId);
  const usable = integrations.filter(row => row.available && row.policy !== "disabled");
  const available = [...standardPermissions, ...usable.map(row => row.requiredScope)];
  const hetznerScope = usable.find(row => row.kind === "hetzner")?.requiredScope;
  const scopeLabels = Object.fromEntries(integrations.map(row => [row.requiredScope, row.kind === "hetzner"
    ? "Hetzner Cloud integration access (a Read & Write project token allows changes, deletions, and charges)"
    : row.name + " integration access"]));
  return { integrations, available, scopeLabels, hetznerScope };
}

function validatePermissionSelection(requested: string[], available: string[], saved: string[] = []) {
  const scopes = [...new Set(requested)];
  if (scopes.some(scope => !available.includes(scope) && !saved.includes(scope))) {
    throw new ServiceError(400, "invalid_request", "One or more permissions are unavailable. Reload permissions.");
  }
  return scopes;
}

function editConnectionScopes(
  edit: z.infer<typeof clientPermissionsUpdate>,
  { integrations, available }: Awaited<ReturnType<typeof permissionCatalog>>,
  saved: string[], previouslyActive: string[], previouslyLive: string[],
) {
  let requested = edit.scopes ?? saved.filter(scope => !edit.disabledScopes?.some(disabled => disabled === scope));
  // Older clients can still submit restriction-only edits.
  for (const [id, approval] of Object.entries(edit.integrationOverrides ?? {})) {
    const integration = integrations.find(row => row.id === id);
    if (!integration || (approval !== false && approval !== integration.requiredScope)) {
      throw new ServiceError(409, "conflict", "Integration availability changed. Reload permissions.");
    }
    requested = approval === false ? requested.filter(scope => integrationForScope(scope) !== id) : [...requested, approval];
  }
  const selected = validatePermissionSelection(requested, available, saved);
  const retained = previouslyActive.filter(scope => saved.includes(scope) && selected.includes(scope));
  const explicitlyApproved = edit.scopes ?? Object.values(edit.integrationOverrides ?? {});
  const additions = selected.filter(scope =>
    !retained.includes(scope) && available.includes(scope) && explicitlyApproved.includes(scope));
  return {
    selected, additions,
    active: [...retained, ...additions],
    live: [...previouslyLive.filter(scope => retained.includes(scope)), ...additions],
  };
}
