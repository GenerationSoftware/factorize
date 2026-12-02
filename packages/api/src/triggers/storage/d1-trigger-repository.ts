import type { Trigger, TriggerRepository, TriggerSource } from "../domain/trigger-domain";
import { ServiceError } from "../../service-contract";
import { nextOccurrence, validateScheduleConfig } from "../domain/schedule";
import { StaleTriggerEdit } from "./trigger-repository";

type StoredSource = Omit<TriggerSource, "template"> & { encryptedTemplate?: string; nextRunAt?: number };
type StoredTrigger = {
  id: string; event_definition_id: string; name: string; description: string; revision: number; enabled: number;
  created_at: number; updated_at: number; input_mapping: string | null; sources: string;
};

const validProviders = (parameter: string) => `NOT EXISTS(SELECT 1 FROM json_each(${parameter}) source
  WHERE source.value->>'kind'='webhook'
    AND NOT EXISTS (SELECT 1 FROM provider_connections c WHERE c.tenant_id=?1 AND c.kind=source.value->>'$.config.provider')
    AND NOT EXISTS (SELECT 1 FROM github_installations g WHERE g.tenant_id=?1 AND source.value->>'$.config.provider'='github'
      AND g.installation_id=source.value->>'$.config.installationId'))`;

export class D1TriggerRepository implements TriggerRepository {
  constructor(private db: D1Database, private tenantId: string,
    private encrypt: (value: string) => Promise<string>, private decrypt: (value: string) => Promise<string>) {}

  private async present(row: StoredTrigger): Promise<Trigger> {
    const stored: StoredSource[] = JSON.parse(row.sources);
    return {
      id: row.id, eventId: row.event_definition_id, name: row.name, slug: row.name,
      description: row.description, revision: row.revision, enabled: row.enabled === 1,
      createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
      ...(row.input_mapping === null ? {} : { inputMapping: JSON.parse(row.input_mapping) }),
      sources: await Promise.all(stored.map(async ({ encryptedTemplate, nextRunAt: _nextRunAt, ...source }) => ({
        ...source, ...(encryptedTemplate === undefined ? {} : { template: await this.decrypt(encryptedTemplate) }),
      }))),
    };
  }

  private async serializeSources(sources: TriggerSource[]) {
    if (sources.some(source => source.kind === "webhook" && !["linear","clickup","github"].includes(String(source.config.provider)))) {
      throw new ServiceError(503, "unavailable", "Webhook sources are temporarily unavailable.");
    }
    if (new Set(sources.map(source => source.slug)).size !== sources.length) {
      throw new ServiceError(400, "invalid_request", "Trigger source names must be unique.");
    }
    const now = new Date();
    const webhookSources = sources.filter(source=>source.kind==="webhook");
    if (webhookSources.length && !await this.db.prepare(`SELECT 1 WHERE ${validProviders("?2")}`)
      .bind(this.tenantId,JSON.stringify(webhookSources)).first()) {
      throw new ServiceError(409,"conflict","Connect the webhook provider before saving.");
    }
    return JSON.stringify(await Promise.all(sources.map(async ({ template, ...source }) => {
      const nextRunAt = source.kind === "schedule" && source.enabled
        ? nextOccurrence(validateScheduleConfig(source.config), now).getTime() : undefined;
      return { ...source, nextRunAt, ...(template === undefined ? {} : { encryptedTemplate: await this.encrypt(template) }) };
    })));
  }

  async getTrigger(id: string) {
    const row = await this.db.prepare("SELECT * FROM triggers WHERE tenant_id=?1 AND id=?2").bind(this.tenantId,id).first<StoredTrigger>();
    return row ? this.present(row) : null;
  }

  async list() {
    const { results } = await this.db.prepare("SELECT * FROM triggers WHERE tenant_id=?1 ORDER BY name,id").bind(this.tenantId).all<StoredTrigger>();
    return Promise.all(results.map(row => this.present(row)));
  }

  async create(trigger: Trigger) {
    const sources = await this.serializeSources(trigger.sources);
    const row = await this.db.prepare(`INSERT INTO triggers
      (tenant_id,id,event_definition_id,name,description,revision,enabled,created_at,updated_at,input_mapping,sources)
      SELECT ?1,?2,?3,?4,?5,1,?6,?7,?7,?8,?9 FROM event_definitions WHERE (tenant_id,id)=(?1,?3) AND ${validProviders("?9")}
      ON CONFLICT(tenant_id,name) DO NOTHING RETURNING *`)
      .bind(this.tenantId,trigger.id,trigger.eventId,trigger.name,trigger.description,Number(trigger.enabled),Date.parse(trigger.createdAt),
        trigger.inputMapping ? JSON.stringify(trigger.inputMapping) : null,sources).first<StoredTrigger>();
    if (!row) {
      const event = await this.db.prepare("SELECT 1 FROM event_definitions WHERE tenant_id=?1 AND id=?2").bind(this.tenantId,trigger.eventId).first();
      if (!event) throw new ServiceError(404, "not_found", "Event not found");
      throw new ServiceError(409, "conflict", "Trigger name is already in use");
    }
    return this.present(row);
  }

  async update(trigger: Trigger, expectedUpdatedAt?: string) {
    const sources = await this.serializeSources(trigger.sources);
    const row = await this.db.prepare(`UPDATE triggers SET event_definition_id=?3,name=?4,description=?5,
      revision=revision+1,updated_at=max(updated_at+1,?6),input_mapping=?7,sources=?8
      WHERE tenant_id=?1 AND id=?2 AND (?9 IS NULL OR updated_at=?9)
        AND EXISTS (SELECT 1 FROM event_definitions WHERE tenant_id=?1 AND id=?3) AND ${validProviders("?8")}
      RETURNING *`).bind(this.tenantId,trigger.id,trigger.eventId,trigger.name,trigger.description,Date.parse(trigger.updatedAt),
        trigger.inputMapping ? JSON.stringify(trigger.inputMapping) : null,sources,expectedUpdatedAt ? Date.parse(expectedUpdatedAt) : null)
      .first<StoredTrigger>().catch(error => {
        if (String(error).includes("UNIQUE constraint failed: triggers.tenant_id, triggers.name")) {
          throw new ServiceError(409, "conflict", "Trigger name is already in use");
        }
        throw error;
      });
    if (!row) {
      if (!await this.getTrigger(trigger.id)) throw new ServiceError(404, "not_found", "Trigger not found");
      const event = await this.db.prepare("SELECT 1 FROM event_definitions WHERE tenant_id=?1 AND id=?2").bind(this.tenantId,trigger.eventId).first();
      if (!event) throw new ServiceError(404, "not_found", "Event not found");
      throw new StaleTriggerEdit();
    }
    return this.present(row);
  }

  async setEnabled(id: string, enabled: boolean, changedAt: string) {
    const result = await this.db.prepare(`UPDATE triggers SET enabled=?3,updated_at=max(updated_at+1,?4)
      WHERE tenant_id=?1 AND id=?2`).bind(this.tenantId,id,Number(enabled),Date.parse(changedAt)).run();
    return result.meta.changes > 0;
  }

  async delete(id: string) {
    return (await this.db.prepare("DELETE FROM triggers WHERE tenant_id=?1 AND id=?2 RETURNING id").bind(this.tenantId,id).first()) !== null;
  }
}
