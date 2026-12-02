import { D1OperationsRepository } from "../storage/d1-operations-repository";
import { providerConnections } from "../../credentials/storage/d1-provider-connections";
import { D1EventDefinitions } from "../../events/storage/d1-event-definition-repository";
import { recordD1MatchedEvent } from "../../events/storage/d1-event-match";
import { D1TriggerRepository } from "../storage/d1-trigger-repository";
import { signingConfig } from "../../config/runtime";
import type { Env, OAuthProps } from "../../types";
import type { AGENT_SCOPES } from "../../access-control/domain/scopes";
import { authorizeEnrichment } from "../../events/application/event-enrichment";

import { eventContextCatalog } from "../domain/trigger-context";

import { type TriggerInput, type FireTriggerInput, triggerConditionsTestSchema } from "../api/trigger-schemas";
import { nextOccurrence, validateScheduleConfig } from "../domain/schedule";
import { databaseFor } from "../../postgres/database";

import { triggerResponse } from "../api/trigger-contracts";
import { PostgresTriggerRepository, StaleTriggerEdit } from "../storage/trigger-repository";
import { ConnectionRepository } from "../../credentials/storage/connection-repository";

import { decrypt, encrypt } from "../../crypto";
import { type Trigger, type TriggerSource } from "../domain/trigger-domain";
import { GitHubRepository } from "../../credentials/storage/github-repository";

import { OperationsRepository } from "../storage/operations-repository";
import { installedEventAvailability } from "../domain/trigger-availability";
import { evaluateWebhookConditions } from "../domain/webhook-conditions";

import { EventMatchRepository } from "../../events/storage/event-match-repository";
import { wakeMcpDeliveries } from "../../subscriptions/application/wake-delivery";
import { EventDefinitionRepository } from "../../events/storage/event-definition-repository";

import { ServiceError, publicValue } from "../../service-contract";

export class TriggersService {
  constructor(private env: Env, private auth: OAuthProps, private authorize: (scope: (typeof AGENT_SCOPES)[number]) => Promise<void>) {}
  private eventDefinitions() { return this.env.DB ? new D1EventDefinitions(this.env.DB, this.auth.tenantId) : new EventDefinitionRepository(databaseFor(this.env), this.auth.tenantId); }
  private connections() { return new ConnectionRepository(databaseFor(this.env), this.auth.tenantId, signingConfig(this.env).credentialKey); }
  private triggers() {
    const key = signingConfig(this.env).credentialKey;
    const seal = (value: string) => encrypt(value, key), open = (value: string) => decrypt(value, key);
    return this.env.DB ? new D1TriggerRepository(this.env.DB, this.auth.tenantId, seal, open)
      : new PostgresTriggerRepository(databaseFor(this.env), this.auth.tenantId, seal, open);
  }

  private normalizedSources(input: TriggerInput["sources"], existing: TriggerSource[] = []): TriggerSource[] {
    const sources = input.some(source => source.kind === "manual") ? input : [{ kind: "manual" as const, enabled: true, config: {} }, ...input];
    const prior = new Map(existing.map(source => [source.id, source])), used = new Set(existing.map(source => source.slug));
    let next = 1, timestamp = new Date().toISOString();
    return sources.map(source => {
      // A source's kind is part of its identity. Changing kind is a removal
      // plus an insertion, never an in-place mutation of historical identity.
      const candidate = source.id ? prior.get(source.id) : undefined;
      const old = candidate?.kind === source.kind ? candidate : undefined;
      if (source.kind === "webhook" && source.config.provider === "cloudflareTail") {
        if (!old || old.config.provider !== "cloudflareTail" || old.config.integrationId !== source.config.integrationId) {
          throw new ServiceError(400, "invalid_request", "Cloudflare Tail is retired. Remove this source or choose a different provider.");
        }
        // Retain historical configuration unchanged when editing other fields.
        return { ...old, enabled: false };
      }
      while (used.has(`source-${next}`)) next++;
      const slug = old?.slug ?? source.slug ?? `source-${next++}`; used.add(slug);
      return { id: old?.id ?? crypto.randomUUID(), triggerId: old?.triggerId ?? "", kind: source.kind, slug, enabled: source.enabled !== false, config: source.config, template:source.template, createdAt: old?.createdAt ?? timestamp, updatedAt: timestamp };
    });
  }

  private operations() {
    return this.env.DB ? new D1OperationsRepository(this.env.DB,this.auth.tenantId)
      : new OperationsRepository(databaseFor(this.env),this.auth.tenantId);
  }

  private async presentTrigger(trigger: Trigger) {
    return publicValue(triggerResponse, { ...trigger, eventId: trigger.eventId ?? null, sources: trigger.sources.map(source => ({ ...source, enabled: source.kind === "webhook" && source.config.provider === "cloudflareTail" ? false : source.enabled, config: source.kind === "webhook" ? { ...source.config, ...(source.config.signingSecret || source.config.secret ? { secretConfigured: true } : {}) } : source.config })) });
  }

  private async wakeScheduler() {
    if (this.env.SCHEDULER) await this.env.SCHEDULER.get(this.env.SCHEDULER.idFromName("global")).fetch("https://scheduler/wake", { method: "POST" });
  }

  async eventContextMetadata() { await this.authorize("triggers:read"); return eventContextCatalog; }

  async listTriggers() { await this.authorize("triggers:read"); return Promise.all((await this.triggers().list()).map(trigger => this.presentTrigger(trigger))); }

  async getTrigger(triggerId: string) { await this.authorize("triggers:read"); const trigger = await this.triggers().getTrigger(triggerId); if (!trigger) throw new ServiceError(404, "not_found", "Trigger not found"); return this.presentTrigger(trigger); }

  async listTriggerEvents(triggerId: string, limit = 50) { await this.authorize("triggers:read"); return this.operations().triggerEvents(triggerId, limit); }

  async listWebhookDeliveries(query: URLSearchParams) { await this.authorize("triggers:read"); return this.operations().deliveries(query); }

  async getWebhookDelivery(deliveryId: string) { await this.authorize("triggers:read"); const value = await this.operations().delivery(deliveryId); if (!value) throw new ServiceError(404,"not_found","Webhook delivery not found"); return value; }

  async testTriggerConditions(input: unknown) { await this.authorize("triggers:write"); const parsed = triggerConditionsTestSchema.parse(input); return evaluateWebhookConditions(parsed.conditions, parsed.webhook); }

  async createTrigger(request: TriggerInput) {
    await this.authorize("triggers:write");
    const event = await this.eventDefinitions().get(request.eventId);
    if (!event) throw new ServiceError(404, "not_found", "Event not found");
    if (event.enrichment) await authorizeEnrichment(this.env, this.auth, event.enrichment);
    const id = crypto.randomUUID(), timestamp = new Date().toISOString();
    const sources = this.normalizedSources(request.sources).map(source => ({ ...source, triggerId: id }));
    const trigger: Trigger = { id, eventId: request.eventId, name: request.name, description: "", slug: request.name, revision: 1, enabled: true, sources, ...(request.inputMapping ? {inputMapping: request.inputMapping} : {}), createdAt: timestamp, updatedAt: timestamp };
    try { const saved = await this.triggers().create(trigger); await this.wakeScheduler(); return this.presentTrigger(saved); }
    catch (error: any) { if ((error?.code ?? error?.cause?.code) === "23505") throw new ServiceError(409, "conflict", "Trigger name is already in use"); throw error; }
  }

  async updateTrigger(triggerId: string, request: TriggerInput & { expectedUpdatedAt?: string }) {
    await this.authorize("triggers:write");
    const repository = this.triggers(), current = await repository.getTrigger(triggerId);
    if (!current) throw new ServiceError(404, "not_found", "Trigger not found");
    const eventId = request.eventId;
    const event = await this.eventDefinitions().get(eventId);
    if (!event) throw new ServiceError(404, "not_found", "Event not found");
    if (event.enrichment) await authorizeEnrichment(this.env, this.auth, event.enrichment);
    const sources = this.normalizedSources(request.sources, current.sources).map(source => ({ ...source, triggerId }));
    try { const saved = await repository.update({ ...current, eventId, name: request.name, slug: request.name, sources, inputMapping: request.inputMapping === null ? undefined : request.inputMapping ?? current.inputMapping, updatedAt: new Date().toISOString() }, request.expectedUpdatedAt); await this.wakeScheduler(); return this.presentTrigger(saved); }
    catch (error) { if ((error as any)?.code === "23505") throw new ServiceError(409, "conflict", "Trigger name is already in use"); if (error instanceof StaleTriggerEdit) throw new ServiceError(409, "stale_trigger", "This Trigger changed. Reload it before saving."); throw error; }
  }

  async deleteTrigger(triggerId: string) {
    await this.authorize("triggers:write");
    if (!(await this.triggers().delete(triggerId))) throw new ServiceError(404, "not_found", "Trigger not found");
    return { id: triggerId, deleted: true };
  }

  async setTriggerEnabled(triggerId: string, enabled: boolean) { await this.authorize("triggers:write"); if (!await this.triggers().setEnabled(triggerId, enabled, new Date().toISOString())) throw new ServiceError(404, "not_found", "Trigger not found"); await this.wakeScheduler(); return { id: triggerId, enabled }; }

  async fireTrigger(triggerId: string, input: FireTriggerInput) {
    await this.authorize("triggers:write"); const trigger = await this.triggers().getTrigger(triggerId); if (!trigger) throw new ServiceError(404, "not_found", "Trigger not found");
    const source = trigger.sources.find(value => value.kind === "manual" && value.enabled); if (!source) throw new ServiceError(409, "operation_failed", "The manual Trigger source is disabled");
    const deduplicationKey = input.idempotencyKey ?? crypto.randomUUID();
    const match = { tenantId: this.auth.tenantId, triggerId, triggerRevision: trigger.revision,
      sourceIdentity: `manual:${source.id}`, deduplicationKey, evidence: input.data ?? {} };
    if (this.env.DB && !trigger.enabled) throw new ServiceError(409, "operation_failed", "The Trigger is disabled");
    const result = this.env.DB ? await recordD1MatchedEvent(this.env.DB, match)
      : await new EventMatchRepository(databaseFor(this.env), () => wakeMcpDeliveries(this.env), this.env)
        .match({ ...match, decision: "matched" });
    if (this.env.DB && result.occurrence && !result.duplicate) await wakeMcpDeliveries(this.env).catch(()=>{});
    return { occurrenceId: result.occurrence?.id ?? null, duplicate: result.duplicate, ...(result.evaluationId ? {evaluationId:result.evaluationId} : {}) };
  }

  async listTriggerEventAvailability() { await this.authorize("triggers:read"); if (this.env.DB) { const kinds = await providerConnections(this.env,this.auth.tenantId).kinds(); return installedEventAvailability(kinds.includes("linear"),kinds.includes("clickup"),[]); } const [kinds, installations] = await Promise.all([this.connections().kinds(), new GitHubRepository(databaseFor(this.env),this.auth.tenantId).installations()]), states=installations.map((x:any)=>x.state); return installedEventAvailability(kinds.includes("linear"),kinds.includes("clickup"),states); }

  async previewSchedule(input: unknown) {
    await this.authorize("triggers:read");
    try {
      const config = validateScheduleConfig(input);
      return { nextRunAt: nextOccurrence(config, new Date()).toISOString() };
    } catch (error) {
      throw new ServiceError(400, "invalid_request", error instanceof Error ? error.message : "Invalid schedule");
    }
  }
}
