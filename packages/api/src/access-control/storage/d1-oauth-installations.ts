import type { OAuthProps } from "../../types";
import { AGENT_SCOPES, normalizeScopes } from "../domain/scopes";

export const d1OAuthScopes: string[] = [...AGENT_SCOPES];
export type D1Installation = {
  id: string; tenant_id: string; user_id: string; client_id: string; redirect_uri: string;
  active_grant_id: string | null; active_session_version: number | null; selected_scopes: string; active_scopes: string; live_scopes: string;
  revoked_at: number | null; policy_revision: number; display_name: string | null; created_at: number;
};

export function oauthScopesFromJson(value: string): string[] {
  return normalizeScopes(JSON.parse(value) as string[]);
}

export async function inspectD1OAuthGrant(db: D1Database, auth: OAuthProps, grantId: string, credentialScopes?: string[]) {
  const installation = await db.prepare(`SELECT i.* FROM oauth_installations i
    JOIN native_accounts a ON (a.tenant_id,a.user_id,a.session_version)=(i.tenant_id,i.user_id,i.active_session_version)
    JOIN auth_users u ON u.id=a.user_id AND u.email_verified=1
    WHERE (i.tenant_id,i.user_id,i.id,i.active_grant_id,a.session_version,i.client_id)=(?1,?2,?3,?4,?5,?6)
      AND i.revoked_at IS NULL`).bind(auth.tenantId,auth.userId,auth.oauthInstallationId ?? "",grantId,
      auth.sessionVersion,auth.oauthClientId ?? "").first<D1Installation>();
  if (!installation) return null;
  const selected = new Set(oauthScopesFromJson(installation.selected_scopes));
  const active = oauthScopesFromJson(installation.active_scopes);
  if (!credentialScopes) return active.filter(scope => selected.has(scope));
  const usable = new Set([...credentialScopes, ...oauthScopesFromJson(installation.live_scopes)]);
  return active.filter(scope => selected.has(scope) && usable.has(scope));
}
