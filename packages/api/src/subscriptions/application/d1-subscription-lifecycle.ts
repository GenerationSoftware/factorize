import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { inspectD1OAuthGrant } from "../../access-control/storage/d1-oauth-installations";
import { appConfig, signingConfig } from "../../config/runtime";
import { encrypt } from "../../crypto";
import type { Env, OAuthProps } from "../../types";
import type { subscribeEventInput, unsubscribeEventInput } from "../api/mcp-event-contracts";
import { callbackAccepted, canonicalWebhookSecret, sendMcpWebhook, validChallenge } from "../delivery/mcp-webhook";
import { defaultLifetime, maxLifetime } from "./delivery-policy";
import { activeGrantScopes } from "./subscription-access";
import { digest, forbidden, subscriptionKey } from "./subscription-lifecycle";

export const activeD1Installation = `SELECT 1 FROM oauth_installations i
  JOIN native_accounts a ON (a.tenant_id,a.user_id,a.session_version)=(i.tenant_id,i.user_id,i.active_session_version)
  JOIN auth_users u ON u.id=a.user_id AND u.email_verified=1
  WHERE (i.tenant_id,i.user_id,i.id,i.client_id,i.active_grant_id,i.active_session_version)=(?1,?2,?3,?4,?5,?6)
    AND i.revoked_at IS NULL AND EXISTS(SELECT 1 FROM json_each(i.selected_scopes) WHERE value='triggers:read')
    AND EXISTS(SELECT 1 FROM json_each(i.active_scopes) WHERE value='triggers:read')`;

export async function subscribeD1McpEvent(db: D1Database, env: Env, auth: OAuthProps, input: z.infer<typeof subscribeEventInput>) {
  const { id,url,args,principal,definitionId } = await subscriptionKey(auth,input);
  const secret = canonicalWebhookSecret(input.delivery.secret);
  if (!secret) throw new ProtocolError(ProtocolErrorCode.InvalidParams,"Expected a whsec_ signing key containing 24 to 64 decoded bytes.");
  if (!principal.credential_id || !(await inspectD1OAuthGrant(db,auth,principal.credential_id))?.includes("triggers:read")) throw forbidden();
  const definition = await db.prepare("SELECT 1 FROM event_definitions WHERE tenant_id=?1 AND id=?2").bind(auth.tenantId,definitionId).first();
  if (!definition) throw new ProtocolError(-32023,"Event not found.",{kind:"event"});

  const fingerprint = await digest(secret);
  let verifiedAt = await db.prepare(`SELECT verified_at FROM mcp_event_subscriptions WHERE
    (tenant_id,user_id,grant_id,callback_url,secret_fingerprint)=(?1,?2,?3,?4,?5)
    AND verified_at>?6 ORDER BY verified_at DESC LIMIT 1`)
    .bind(auth.tenantId,auth.userId,principal.grant_id,url,fingerprint,Date.now()-600_000).first<number>("verified_at");
  if (verifiedAt===null) {
    const challenge = crypto.randomUUID();
    const response = await sendMcpWebhook(appConfig(env).origin,{
      url,subscriptionId:id,id:"msg_verification_"+crypto.randomUUID(),
      payload:{type:"verification",challenge},secrets:[secret],verify:true,
    });
    if (!callbackAccepted(response) || !validChallenge(response.challenge,challenge)) {
      throw new ProtocolError(-32015,"Callback endpoint verification failed.",{
        reason:response.reason ?? (response.status && response.status>=500 ? "http_5xx" : "challenge_failed"),
      });
    }
    verifiedAt=Date.now();
  }

  if (!(await activeGrantScopes(env,principal))?.includes("triggers:read")) throw forbidden();
  const now = Date.now(), expiresAt = now+Math.min(input.ttlMs ?? defaultLifetime,maxLifetime);
  const active = "mcp_event_subscriptions.status='active' AND mcp_event_subscriptions.expires_at>?14";
  const saved = await db.prepare(`INSERT INTO mcp_event_subscriptions
    (tenant_id,user_id,grant_id,client_id,id,definition_id,arguments,callback_url,encrypted_secret,secret_fingerprint,verified_at,generation,status,expires_at)
    SELECT ?1,?2,?3,?4,?7,?8,?9,?10,?11,?12,?13,?15,'active',?16
    WHERE EXISTS(${activeD1Installation}) AND EXISTS(SELECT 1 FROM event_definitions WHERE tenant_id=?1 AND id=?8)
    ON CONFLICT(tenant_id,id) DO UPDATE SET
      encrypted_secret=excluded.encrypted_secret,secret_fingerprint=excluded.secret_fingerprint,verified_at=excluded.verified_at,
      previous_encrypted_secret=CASE WHEN NOT (${active}) THEN NULL
        WHEN mcp_event_subscriptions.secret_fingerprint<>excluded.secret_fingerprint THEN mcp_event_subscriptions.encrypted_secret
        ELSE mcp_event_subscriptions.previous_encrypted_secret END,
      rotated_at=CASE WHEN NOT (${active}) THEN NULL
        WHEN mcp_event_subscriptions.secret_fingerprint<>excluded.secret_fingerprint THEN ?14 ELSE mcp_event_subscriptions.rotated_at END,
      generation=CASE WHEN ${active} THEN mcp_event_subscriptions.generation ELSE excluded.generation END,
      ack_epoch=CASE WHEN ${active} THEN mcp_event_subscriptions.ack_epoch END,
      cooldown_until=CASE WHEN ${active} THEN mcp_event_subscriptions.cooldown_until END,
      status='active',expires_at=excluded.expires_at
    RETURNING id`).bind(principal.tenant_id,principal.user_id,principal.grant_id,principal.client_id,principal.credential_id,
    principal.session_version,id,definitionId,args,url,await encrypt(secret,signingConfig(env).credentialKey),fingerprint,
    verifiedAt,now,crypto.randomUUID(),expiresAt).first();
  if (!saved) throw forbidden();
  return {id,refreshBefore:new Date(expiresAt).toISOString(),cursor:null,truncated:false};
}

export async function unsubscribeD1McpEvent(db: D1Database, auth: OAuthProps, input: z.infer<typeof unsubscribeEventInput>) {
  const {id,principal} = await subscriptionKey(auth,input);
  await db.prepare(`UPDATE mcp_event_subscriptions SET status='stopped',previous_encrypted_secret=NULL,rotated_at=NULL,cooldown_until=NULL
    WHERE (tenant_id,user_id,grant_id,client_id,id)=(?1,?2,?3,?4,?7) AND EXISTS(${activeD1Installation})`)
    .bind(principal.tenant_id,principal.user_id,principal.grant_id,principal.client_id,principal.credential_id ?? "",principal.session_version,id).run();
  return {};
}
