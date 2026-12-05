import { OAuthError, type TokenExchangeCallbackOptions } from "@cloudflare/workers-oauth-provider";
import { inspectD1OAuthGrant, oauthScopesFromJson } from "../../access-control/storage/d1-oauth-installations";
import type { OAuthProps } from "../../types";

type Hook = (options: TokenExchangeCallbackOptions) => Promise<{accessTokenScope:string[]}>;
type Issuance = { id: string; claim: string; grantId: string; scopes: string[] };

function invalid(): never {
  throw new OAuthError("invalid_grant", { description:"The authorization is no longer active." });
}

export async function admitD1OAuth(db: D1Database, redirectUri: string | null, run: (hook: Hook)=>Promise<Response>) {
  let issuance: Issuance | undefined;
  let response: Response;
  try {
    response = await run(async options => {
      const props = options.props as OAuthProps | undefined;
      if (!props?.oauthInstallationId || props.userId!==options.userId || !options.grantId) return invalid();
      const requested = options.requestedScope.filter(scope=>props.scopes.includes(scope));
      if (options.grantType==="refresh_token") {
        const allowed = await inspectD1OAuthGrant(db,{...props,oauthClientId:options.clientId},options.grantId);
        if (!allowed) return invalid();
        return { accessTokenScope:requested.filter(scope=>allowed.includes(scope)) };
      }
      if (options.grantType!=="authorization_code" || !props.oauthIssuanceId || !redirectUri) return invalid();
      const claim = crypto.randomUUID();
      const row = await db.prepare(`UPDATE native_oauth_issuances AS p SET claim=?2
        WHERE (id,tenant_id,user_id,installation_id,session_version)=(?1,?3,?4,?5,?6)
          AND expires_at>?7 AND claim IS NULL AND EXISTS (
            SELECT 1 FROM oauth_installations i JOIN native_accounts a ON (a.tenant_id,a.user_id)=(i.tenant_id,i.user_id)
            JOIN auth_users u ON u.id=a.user_id AND u.email_verified=1
            WHERE (i.tenant_id,i.user_id,i.id,i.policy_revision,a.session_version)=(p.tenant_id,p.user_id,p.installation_id,p.expected_revision,p.session_version)
              AND i.revoked_at IS NULL AND i.client_id=?8 AND i.redirect_uri=?9)
          AND NOT EXISTS (SELECT 1 FROM json_each(p.credential_scopes) s WHERE s.value LIKE 'integration:%'
            AND NOT EXISTS (SELECT 1 FROM agent_integrations g WHERE g.tenant_id=p.tenant_id AND g.available=1
              AND g.policy<>'disabled' AND s.value='integration:'||g.id||':'||g.epoch))
        RETURNING credential_scopes`).bind(props.oauthIssuanceId,claim,props.tenantId,props.userId,props.oauthInstallationId,
        props.sessionVersion,Date.now(),options.clientId,redirectUri).first<{credential_scopes:string}>();
      if (!row) return invalid();
      const allowed = oauthScopesFromJson(row.credential_scopes);
      const scopes = requested.filter(scope=>allowed.includes(scope));
      issuance = { id:props.oauthIssuanceId,claim,grantId:options.grantId,scopes };
      return { accessTokenScope:scopes };
    });
  } catch (error) {
    if (issuance) await release(db,issuance);
    throw error;
  }

  if (!issuance) return response;
  if (!response.ok) {
    await release(db,issuance);
    return response;
  }
  const [activated] = await db.batch([
    db.prepare(`UPDATE oauth_installations AS i SET
      active_grant_id=?3,
      active_session_version=(SELECT session_version FROM native_oauth_issuances WHERE id=?1 AND claim=?2),
      active_scopes=?4,live_scopes='[]',
      selected_scopes=(SELECT selected_scopes FROM native_oauth_issuances WHERE id=?1 AND claim=?2),
      policy_revision=policy_revision+1
      WHERE revoked_at IS NULL AND EXISTS (
        SELECT 1 FROM native_oauth_issuances p JOIN native_accounts a
          ON (a.tenant_id,a.user_id,a.session_version)=(p.tenant_id,p.user_id,p.session_version)
        JOIN auth_users u ON u.id=a.user_id AND u.email_verified=1
        WHERE (p.id,p.claim,p.tenant_id,p.user_id,p.installation_id,p.expected_revision)=(?1,?2,i.tenant_id,i.user_id,i.id,i.policy_revision)
          AND p.expires_at>?5)
      RETURNING id`).bind(issuance.id,issuance.claim,issuance.grantId,JSON.stringify(issuance.scopes),Date.now()),
    db.prepare("DELETE FROM native_oauth_issuances WHERE (id,claim)=(?1,?2)").bind(issuance.id,issuance.claim),
  ]);
  if (!activated.results.length) return Response.json({error:"invalid_grant"},{status:400,headers:{"Cache-Control":"no-store"}});
  return response;
}

async function release(db: D1Database, issuance: Issuance) {
  await db.prepare("UPDATE native_oauth_issuances SET claim=NULL WHERE (id,claim)=(?1,?2)").bind(issuance.id,issuance.claim).run();
}
