import { appConfig, signingConfig } from "../../config/runtime";
import { decrypt } from "../../crypto";
import type { Env } from "../../types";
import { deliveryEventName } from "../api/mcp-event-contracts";
import { callbackAccepted, sendMcpWebhook, type WebhookOutcome } from "../delivery/mcp-webhook";
import { claimD1Delivery, deferD1Delivery, finishD1Delivery, finishD1Recovery, readD1Dispatch, type D1DeliveryClaim } from "../storage/d1-delivery-leases";
import { deliveryOutcome, maxAttempts, maxRecoveryAttempts, retryInterval } from "./delivery-policy";
import { activeGrantScopes } from "./subscription-access";

const concurrency = 4;
const workerBatch = 5;
export const d1DeliveryBatchSize = concurrency*workerBatch;

async function dispatch(db: D1Database,env: Env,claim: D1DeliveryClaim) {
  const row = await readD1Dispatch(db,claim);
  if (!row) return;
  const recovery = claim.status==="accepted";
  if (recovery && claim.recovery_attempts>maxRecoveryAttempts) {
    await finishD1Recovery(db,claim,"exhausted",0,false);
    return;
  }
  if (!recovery && claim.attempts>maxAttempts) {
    await finishD1Delivery(db,claim,{status:"failed",reason:"claim_interrupted",nextAttemptAt:Date.now()});
    return;
  }
  const scopes = await activeGrantScopes(env,{
    tenant_id:claim.tenant_id,user_id:row.user_id,grant_id:row.grant_id,client_id:row.client_id,
    credential_id:row.active_grant_id,session_version:row.active_session_version,
  }).catch(()=>null);
  if (!scopes?.includes("triggers:read")) {
    await deferD1Delivery(db,claim);
    return;
  }
  const name = deliveryEventName(row.definition_id,JSON.parse(row.arguments));
  let outcome: WebhookOutcome = { reason:"connection_failed" };
  if (name && row.encrypted_secret && row.callback_url) {
    try {
      const key = signingConfig(env).credentialKey;
      const secrets = [await decrypt(row.encrypted_secret,key)];
      if (row.previous_encrypted_secret && (row.rotated_at ?? 0)>Date.now()-300_000) {
        secrets.push(await decrypt(row.previous_encrypted_secret,key));
      }
      const current = await readD1Dispatch(db,claim);
      if (!current || current.active_grant_id!==row.active_grant_id || current.encrypted_secret!==row.encrypted_secret) {
        await deferD1Delivery(db,claim);
        return;
      }
      const eventId = recovery ? claim.recovery_event_id! : claim.occurrence_id;
      outcome = await sendMcpWebhook(appConfig(env).origin,{
        url:row.callback_url,subscriptionId:claim.subscription_id,id:eventId,secrets,
        payload:{eventId,name,timestamp:new Date(row.occurred_at).toISOString(),
          data:{occurrenceId:claim.occurrence_id,definitionId:row.definition_id},cursor:null},
      });
    } catch { /* The lease retains bounded retry state. */ }
  }
  if (recovery) {
    if (callbackAccepted(outcome)) {
      const seconds = row.ack_timeout_seconds + Math.min(3600,row.ack_timeout_seconds*(2**(claim.recovery_attempts-1)-1));
      await finishD1Recovery(db,claim,"awaiting_ack",seconds*1000,false);
    } else if (claim.recovery_attempts<maxRecoveryAttempts && deliveryOutcome(outcome,claim.recovery_attempts).status==="pending") {
      await finishD1Recovery(db,claim,"awaiting_ack",15_000*2**(claim.recovery_attempts-1),true);
    } else {
      await finishD1Recovery(db,claim,"exhausted",0,false);
    }
    return;
  }
  const result = deliveryOutcome(outcome,claim.attempts);
  await finishD1Delivery(db,claim,{
    ...result,httpStatus:outcome.status,nextAttemptAt:Date.now()+retryInterval*2**Math.max(0,claim.attempts-1),
  });
}

export async function dispatchD1McpEvents(db: D1Database,env: Env) {
  let handled = 0;
  await Promise.all(Array.from({length:concurrency},async()=>{
    for (let index=0;index<workerBatch;index++) {
      const claim = await claimD1Delivery(db);
      if (!claim) return;
      handled++;
      await dispatch(db,env,claim);
    }
  }));
  return handled;
}
