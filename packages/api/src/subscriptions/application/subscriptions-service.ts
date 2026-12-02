import { subscribeD1McpEvent, unsubscribeD1McpEvent } from "./d1-subscription-lifecycle";
import { acknowledgeD1Events,getD1Processing,replayD1Events,setD1Processing } from "./d1-subscription-processing";
import { readD1SubscriptionOccurrences,readD1Subscriptions } from "../storage/d1-subscription-read";
import { wakeMcpDeliveries } from "./wake-delivery";
import { readOccurrenceSummaries } from "../../events/storage/occurrence-summary-repository";
import { subscriptionOccurrenceSummaryPage, parseOccurrenceSummaryCursor } from "../../events/api/event-contracts";

import { eventPayloadSchema, occurrenceEventName, occurrenceInputSchema, type subscribeEventInput, type unsubscribeEventInput, type setProcessingAcknowledgmentsInput, type acknowledgeEventsInput } from "../api/mcp-event-contracts";
import { subscribeMcpEvent, unsubscribeMcpEvent, getProcessingAcknowledgments, setProcessingAcknowledgments, acknowledgeEvents, replayUnacknowledgedEvents } from "./mcp-event-subscriptions";

import { z } from "zod";

import { databaseFor } from "../../postgres/database";

import { readEventSubscriptions } from "../storage/event-subscription-repository";
import { eventSubscription, eventSubscriptionList } from "../../events/api/event-contracts";

import { ServiceError, publicValue } from "../../service-contract";

import type { Env, OAuthProps } from "../../types";
import type { AGENT_SCOPES } from "../../access-control/domain/scopes";
export class SubscriptionsService {
  constructor(private env: Env, private auth: OAuthProps, private authorize: (scope: (typeof AGENT_SCOPES)[number]) => Promise<void>, private authorizeOwnerSession: (scope: (typeof AGENT_SCOPES)[number]) => Promise<void>) {}

  private occurrenceSummaryBoundary(id: string, cursor?: string) {
    if (cursor === undefined) return undefined;
    const boundary = parseOccurrenceSummaryCursor(cursor, id);
    if (!boundary) throw new ServiceError(400, "invalid_request", "Cursor does not match this occurrence history.");
    return boundary;
  }

  async listDashboardEventSubscriptions() {
    await this.authorizeOwnerSession("triggers:read");
    return publicValue(eventSubscriptionList, this.env.DB
      ? await readD1Subscriptions(this.env.DB,this.auth.tenantId,this.auth.userId)
      : await readEventSubscriptions(databaseFor(this.env), this.auth.tenantId, this.auth.userId));
  }

  async getDashboardEventSubscription(id: string) {
    await this.authorizeOwnerSession("triggers:read");
    const [result] = this.env.DB ? await readD1Subscriptions(this.env.DB,this.auth.tenantId,this.auth.userId,id)
      : await readEventSubscriptions(databaseFor(this.env), this.auth.tenantId, this.auth.userId, id);
    if (!result) throw new ServiceError(404, "not_found", "Event subscription not found");
    return publicValue(eventSubscription, result);
  }

  async listSubscriptionOccurrences(id: string, limit: number, cursor?: string) {
    await this.authorizeOwnerSession("triggers:read");
    const boundary = this.occurrenceSummaryBoundary(id,cursor);
    const result = this.env.DB
      ? await readD1SubscriptionOccurrences(this.env.DB,this.auth.tenantId,this.auth.userId,id,limit,boundary)
      : await readOccurrenceSummaries(databaseFor(this.env),this.auth.tenantId,{kind:"subscription",id,userId:this.auth.userId},limit,boundary);
    if (!result) throw new ServiceError(404, "not_found", "Event subscription not found");
    return publicValue(subscriptionOccurrenceSummaryPage, result);
  }

  async mcpEventCatalog() {
    await this.authorize("triggers:read");
    return {
      events: [{
        name: occurrenceEventName,
        title: "Factorize occurrence",
        description: "A wake for the selected Factorize Event UUID. HTTP 2xx confirms callback acceptance, not processing. Optional subscription acknowledgments use exact original data.occurrenceId, never UUID ordering; recovery wakes may have a fresh eventId.",
        delivery: ["webhook"],
        inputSchema: occurrenceInputSchema,
        payloadSchema: eventPayloadSchema,
      }],
    };
  }

  async mcpSubscribeEvent(input: z.infer<typeof subscribeEventInput>) {
    await this.authorize("triggers:read");
    if (this.env.DB) return subscribeD1McpEvent(this.env.DB,this.env,this.auth,input);
    return subscribeMcpEvent(this.env, this.auth, input);
  }

  async mcpUnsubscribeEvent(input: z.infer<typeof unsubscribeEventInput>) {
    await this.authorize("triggers:read");
    if (this.env.DB) return unsubscribeD1McpEvent(this.env.DB,this.auth,input);
    return unsubscribeMcpEvent(this.env, this.auth, input);
  }

  async getEventProcessing(subscriptionId: string) {
    await this.authorize("triggers:read");
    if (this.env.DB) return getD1Processing(this.env.DB,this.auth,subscriptionId);
    return getProcessingAcknowledgments(this.env, this.auth, subscriptionId);
  }

  async setEventProcessing(input: z.infer<typeof setProcessingAcknowledgmentsInput>) {
    await this.authorize("triggers:read");
    if (this.env.DB) {
      const result = await setD1Processing(this.env.DB,this.auth,input);
      await wakeMcpDeliveries(this.env).catch(()=>{});
      return result;
    }
    return setProcessingAcknowledgments(this.env, this.auth, input);
  }

  async acknowledgeEventProcessing(input: z.infer<typeof acknowledgeEventsInput>) {
    await this.authorize("triggers:read");
    if (this.env.DB) {
      const result = await acknowledgeD1Events(this.env.DB,this.auth,input);
      await wakeMcpDeliveries(this.env).catch(()=>{});
      return result;
    }
    return acknowledgeEvents(this.env, this.auth, input);
  }

  async replayEventProcessing(subscriptionId: string, ids: string[]) {
    await this.authorize("triggers:read");
    if (this.env.DB) {
      const result = await replayD1Events(this.env.DB,this.auth,subscriptionId,ids);
      await wakeMcpDeliveries(this.env).catch(()=>{});
      return result;
    }
    return replayUnacknowledgedEvents(this.env, this.auth, subscriptionId, ids);
  }
}
