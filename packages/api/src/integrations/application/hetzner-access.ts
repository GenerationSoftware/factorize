import { getOAuthInstallation } from "../../access-control/application/oauth-installations";
import type { DatabaseClient } from "../../postgres/database";
import { requiredIntegrationScope, type AgentIntegration } from "../../proxy/application/agent-integration-access";

export type HetznerOAuthClient = {
  tenantId: string; userId: string; sessionVersion: number;
  installationId: string; grantId: string; expiresAt: number;
};

export async function activeHetznerScope(db: DatabaseClient, client: HetznerOAuthClient) {
  if (!Number.isFinite(client.expiresAt) || client.expiresAt <= Date.now() / 1000) return null;
  const [installation, integration] = await Promise.all([
    getOAuthInstallation(db, client.tenantId, client.userId, client.installationId),
    db.query<AgentIntegration>("SELECT * FROM app.agent_integrations WHERE tenant_id=$1 AND kind='hetzner' AND credential_id='hetzner'", [client.tenantId])
      .then(r => r.rows[0]),
  ]);
  if (!integration?.available || integration.policy === "disabled" || !installation || installation.revoked_at ||
      installation.active_grant_id !== client.grantId || installation.active_session_version !== client.sessionVersion ||
      (installation.active_expires_at && installation.active_expires_at.getTime() <= Date.now())) return null;
  const scope = requiredIntegrationScope(integration);
  // Like AWS Use, this is owner-managed authorization evaluated against a
  // live installation, not a new OAuth bearer scope.
  return installation.selected_scopes.includes(scope) ? scope : null;
}

export async function activeD1HetznerScope(db: D1Database, client: HetznerOAuthClient) {
  if (!Number.isFinite(client.expiresAt) || client.expiresAt <= Date.now() / 1000) return null;
  return db.prepare(`SELECT 'integration:'||g.id||':'||g.epoch AS scope FROM oauth_installations i
    JOIN native_accounts a ON (a.tenant_id,a.user_id,a.session_version)=(i.tenant_id,i.user_id,i.active_session_version)
    JOIN auth_users u ON u.id=a.user_id AND u.email_verified=1
    JOIN agent_integrations g ON g.tenant_id=i.tenant_id AND g.kind='hetzner' AND g.credential_id='hetzner'
    WHERE (i.tenant_id,i.user_id,i.id,i.active_grant_id,a.session_version)=(?1,?2,?3,?4,?5)
      AND i.revoked_at IS NULL AND g.available=1 AND g.policy<>'disabled'
      AND EXISTS(SELECT 1 FROM json_each(i.selected_scopes) WHERE value='integration:'||g.id||':'||g.epoch)`)
    .bind(client.tenantId,client.userId,client.installationId,client.grantId,client.sessionVersion).first<string>("scope");
}
