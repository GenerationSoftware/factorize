import type { EventDefinitionInput } from "./event-definition-repository";
import { EventDefinitionConflict } from "./event-definition-repository";
import { ServiceError } from "../../service-contract";

type Definition = {
  id: string;
  name: string;
  description: string;
  current_revision: number;
  payload_schema: string;
  enrichment: string | null;
  enrichment_pause_reason: string | null;
  created_at: number;
  updated_at: number;
  trigger_count: number;
  occurrence_count: number;
};

type Occurrence = {
  id: string;
  definition_id: string;
  definition_revision: number;
  occurred_at: number;
  created_at: number;
  payload: string;
  producer_identity: string;
  source_identity: string;
};

const lookupIntegrationsAvailable = (enrichment:string,authority:string) => `NOT EXISTS(
  SELECT 1 FROM json_each(${enrichment},'$.extraDataUrls') step WHERE NOT EXISTS(
    SELECT 1 FROM agent_integrations i WHERE i.tenant_id=?1 AND i.id=step.value->>'integration'
      AND i.available=1 AND i.policy<>'disabled' AND EXISTS(SELECT 1 FROM json_each(${authority},'$.scopes')
        WHERE value='integration:'||i.id||':'||i.epoch)))`;

const timestamp = (value: number) => new Date(value).toISOString();
const definitions = `SELECT d.*,r.payload_schema,r.enrichment,r.enrichment_pause_reason
  FROM event_definitions d JOIN event_definition_revisions r
    ON (r.tenant_id,r.definition_id,r.revision)=(d.tenant_id,d.id,d.current_revision)`;

function present(row: Definition) {
  return {
    id: row.id, name: row.name, description: row.description, revision: row.current_revision,
    payloadSchema: JSON.parse(row.payload_schema),
    ...(row.enrichment ? { enrichment: JSON.parse(row.enrichment) } : {}),
    ...(row.enrichment_pause_reason ? { enrichmentPauseReason: row.enrichment_pause_reason } : {}),
    createdAt: timestamp(row.created_at), updatedAt: timestamp(row.updated_at),
  };
}

function recorded(row: Occurrence) {
  return {
    occurrenceId: row.id, definitionId: row.definition_id, definitionRevision: row.definition_revision,
    occurredAt: timestamp(row.occurred_at), recordedAt: timestamp(row.created_at), payload: JSON.parse(row.payload),
  };
}

const safeSources = new Set(["manual", "schedule", "github", "linear", "cloudflare", "webhook"]);
const safeOutcomes = new Set(["accepted", "http_error", "connection_failed", "timeout", "forbidden_destination",
  "subscription_inactive", "authorization_inactive", "claim_interrupted", "event_mismatch"]);

export class D1EventDefinitions {
  constructor(private db: D1Database, private tenantId: string) {}

  private getStatement(id: string) {
    return this.db.prepare(definitions + " WHERE d.tenant_id=?1 AND d.id=?2").bind(this.tenantId, id);
  }

  async list() {
    const { results } = await this.db.prepare(`SELECT page.*,
      (SELECT count(*) FROM triggers t WHERE (t.tenant_id,t.event_definition_id)=(page.tenant_id,page.id)) AS trigger_count,
      (SELECT count(*) FROM event_occurrences o WHERE (o.tenant_id,o.definition_id)=(page.tenant_id,page.id)) AS occurrence_count
      FROM (${definitions} WHERE d.tenant_id=?1) page ORDER BY page.name,page.id`)
      .bind(this.tenantId).all<Definition>();
    return results.map(row => ({ ...present(row), triggerCount: row.trigger_count, occurrenceCount: row.occurrence_count }));
  }

  async get(id: string) {
    const row = await this.getStatement(id).first<Definition>();
    return row ? present(row) : undefined;
  }

  async create(input: EventDefinitionInput) {
    const id = crypto.randomUUID(), now = Date.now();
    const enrichment=input.enrichment?JSON.stringify(input.enrichment):null;
    const authority=input.evaluatorAuthority?JSON.stringify(input.evaluatorAuthority):null;
    const [created, , saved] = await this.db.batch<Definition>([
      this.db.prepare(`INSERT INTO event_definitions(tenant_id,id,name,description,current_revision,created_at,updated_at)
        SELECT ?1,?2,?3,?4,1,?5,?5 WHERE ${lookupIntegrationsAvailable("?6","?7")}
        ON CONFLICT (tenant_id,name) DO NOTHING`)
        .bind(this.tenantId,id,input.name,input.description ?? "",now,enrichment,authority),
      this.db.prepare(`INSERT INTO event_definition_revisions(tenant_id,definition_id,revision,payload_schema,enrichment,evaluator_authority)
        SELECT tenant_id,id,1,?3,?4,?5 FROM event_definitions WHERE tenant_id=?1 AND id=?2`)
        .bind(this.tenantId,id,JSON.stringify(input.payloadSchema ?? { type: "object" }),
          enrichment,authority),
      this.getStatement(id),
    ]);
    if(created.meta.changes===0){
      if(input.enrichment?.extraDataUrls.length && !await this.db.prepare(`SELECT ?1 WHERE ${lookupIntegrationsAvailable("?2","?3")}`)
        .bind(this.tenantId,enrichment,authority).first())throw new ServiceError(409,"conflict","An Event lookup integration changed. Reload the integration and retry.");
      throw new ServiceError(409,"conflict","Event name is already in use.");
    }
    return present(saved.results[0]);
  }

  async update(id: string, input: EventDefinitionInput, expectedRevision: number) {
    const revision = expectedRevision + 1;
    if (!Number.isSafeInteger(revision)) throw new EventDefinitionConflict();
    const [added,, saved] = await this.db.batch<Definition>([
      this.db.prepare(`INSERT INTO event_definition_revisions(tenant_id,definition_id,revision,payload_schema,enrichment,evaluator_authority,enrichment_pause_reason)
        SELECT d.tenant_id,d.id,?4,?5,iif(?6,r.enrichment,?7),iif(?6,r.evaluator_authority,?8),iif(?6,r.enrichment_pause_reason,NULL)
        FROM event_definitions d JOIN event_definition_revisions r ON (r.tenant_id,r.definition_id,r.revision)=(d.tenant_id,d.id,d.current_revision)
        WHERE d.tenant_id=?1 AND d.id=?2 AND d.current_revision=?3 AND ${lookupIntegrationsAvailable("?7","?8")}`)
        .bind(this.tenantId,id,expectedRevision,revision,JSON.stringify(input.payloadSchema ?? { type: "object" }),
          Number(input.enrichment === undefined),input.enrichment ? JSON.stringify(input.enrichment) : null,
          input.evaluatorAuthority ? JSON.stringify(input.evaluatorAuthority) : null),
      this.db.prepare(`UPDATE event_definitions SET current_revision=?4,name=?5,description=?6,updated_at=?7
        WHERE tenant_id=?1 AND id=?2 AND current_revision=?3 AND EXISTS(SELECT 1 FROM event_definition_revisions
          WHERE (tenant_id,definition_id,revision)=(?1,?2,?4))`)
        .bind(this.tenantId,id,expectedRevision,revision,input.name,input.description ?? "",Date.now()),
      this.getStatement(id),
    ]).catch(error => {
      if (String(error).includes("UNIQUE constraint failed: event_definitions.tenant_id, event_definitions.name")) {
        throw new ServiceError(409, "conflict", "Event name is already in use.");
      }
      throw error;
    });
    if (!saved.results[0]) return null;
    if (!added.meta.changes) throw new EventDefinitionConflict();
    return present(saved.results[0]);
  }

  async delete(id: string) {
    return (await this.db.prepare("DELETE FROM event_definitions WHERE tenant_id=?1 AND id=?2 RETURNING id")
      .bind(this.tenantId,id).first()) !== null;
  }

  async occurrence(id: string) {
    const row = await this.db.prepare("SELECT * FROM event_occurrences WHERE tenant_id=?1 AND id=?2")
      .bind(this.tenantId,id).first<Occurrence>();
    return row ? recorded(row) : undefined;
  }

  async occurrences(id: string, limit = 50, cursor?: string) {
    const [definition, rows] = await this.db.batch<Occurrence>([
      this.getStatement(id),
      this.db.prepare(`SELECT * FROM event_occurrences WHERE tenant_id=?1 AND definition_id=?2
        AND (?3 IS NULL OR (occurred_at,id)<(SELECT occurred_at,id FROM event_occurrences
          WHERE tenant_id=?1 AND definition_id=?2 AND id=?3))
        ORDER BY occurred_at DESC,id DESC LIMIT ?4`).bind(this.tenantId,id,cursor ?? null,limit),
    ]);
    if (!definition.results.length) return null;
    return {
      items: rows.results.map(row => ({
        id: row.id, revision: row.definition_revision, occurredAt: timestamp(row.occurred_at),
        createdAt: timestamp(row.created_at), payload: JSON.parse(row.payload), producer: JSON.parse(row.producer_identity),
      })),
      nextCursor: rows.results.length === limit ? rows.results.at(-1)?.id : undefined,
    };
  }

  async recordedOccurrences(id: string, since: string, limit: number, boundary?: [string, string]) {
    const { results } = await this.db.prepare(`SELECT * FROM event_occurrences
      WHERE tenant_id=?1 AND definition_id=?2 AND created_at>=?3 AND (?4 IS NULL OR (created_at,id)>(?4,?5))
      ORDER BY created_at,id LIMIT ?6`).bind(this.tenantId,id,Date.parse(since),
      boundary ? Date.parse(boundary[0]) : null,boundary?.[1] ?? null,limit+1).all<Occurrence>();
    const items = results.slice(0,limit).map(recorded), last = items.at(-1);
    return { items, nextCursor: results.length > limit && last ? btoa(JSON.stringify([id,since,last.recordedAt,last.occurrenceId])) : null };
  }

  async summaries(id: string, limit: number, boundary?: [string, string]) {
    const [definition, rows] = await this.db.batch<Pick<Occurrence,"id" | "occurred_at" | "source_identity">>([
      this.getStatement(id),
      this.db.prepare(`SELECT id,occurred_at,source_identity FROM event_occurrences WHERE tenant_id=?1 AND definition_id=?2
        AND (?3 IS NULL OR (occurred_at,id)<(?3,?4)) ORDER BY occurred_at DESC,id DESC LIMIT ?5`)
        .bind(this.tenantId,id,boundary ? Date.parse(boundary[0]) : null,boundary?.[1] ?? null,limit+1),
    ]);
    if (!definition.results.length) return null;
    const items = rows.results.slice(0,limit).map(row => {
      const source = row.source_identity.split(":",1)[0];
      return { id: row.id, occurredAt: timestamp(row.occurred_at), source: safeSources.has(source) ? source : "unknown" };
    });
    const last = items.at(-1);
    return { items, nextCursor: rows.results.length > limit && last ? btoa(JSON.stringify([id,last.occurredAt,last.id])) : null };
  }

  async states(ids: string[]) {
    const { results } = await this.db.prepare(`SELECT definition_id,id FROM (
      SELECT definition_id,id,row_number() OVER (PARTITION BY definition_id ORDER BY occurred_at DESC,id DESC) AS rank
      FROM event_occurrences WHERE tenant_id=?1 AND definition_id IN (SELECT value FROM json_each(?2))
    ) WHERE rank=1`).bind(this.tenantId,JSON.stringify(ids)).all<{definition_id:string;id:string}>();
    return results;
  }

  async enrichmentRuns(id:string) {
    const {results}=await this.db.prepare(`SELECT id,trigger_id,created_at,steps,normalized_input,
      iif(state='running' AND created_at<?3,'failed',state) AS state,
      iif(state='running' AND created_at<?3,'evaluation',stage) AS stage,
      iif(state='running' AND created_at<?3,'interrupted_no_retry',reason) AS reason
      FROM event_enrichment_runs WHERE tenant_id=?1 AND definition_id=?2 ORDER BY created_at DESC,id LIMIT 50`)
      .bind(this.tenantId,id,Date.now()-30_000).all<{id:string;trigger_id:string;created_at:number;state:string;
        stage:string|null;reason:string|null;steps:string;normalized_input:string|null}>();
    return results.map(row=>({...row,created_at:new Date(row.created_at),steps:JSON.parse(row.steps),
      normalized_input:row.normalized_input?JSON.parse(row.normalized_input):null}));
  }

  async deliveryDiagnostics(id: string) {
    type Delivery = {
      subscription_id: string; status: "pending" | "sending" | "accepted" | "failed"; attempts: number;
      last_outcome: string | null; next_attempt_at: number; updated_at: number; http_status: number | null;
      ack_state: string | null; ack_updated_at: number | null; ack_due_at: number | null; recovery_attempts: number;
    };
    const [occurrence, deliveries] = await this.db.batch<Delivery>([
      this.db.prepare("SELECT id FROM event_occurrences WHERE tenant_id=?1 AND id=?2").bind(this.tenantId,id),
      this.db.prepare(`SELECT subscription_id,status,attempts,last_outcome,next_attempt_at,updated_at,http_status,
        ack_state,ack_updated_at,ack_due_at,recovery_attempts FROM mcp_event_deliveries
        WHERE tenant_id=?1 AND occurrence_id=?2 ORDER BY updated_at DESC,subscription_id LIMIT 101`).bind(this.tenantId,id),
    ]);
    if (!occurrence.results.length) return null;
    const items = deliveries.results.slice(0,100).map(row => ({
      subscriptionId: /^sub_[a-f0-9]{64}$/.test(row.subscription_id) ? row.subscription_id : null,
      status: row.status, attempts: row.attempts,
      lastOutcome: row.last_outcome === null || safeOutcomes.has(row.last_outcome) ? row.last_outcome : "unclassified",
      httpStatus: row.http_status, updatedAt: timestamp(row.updated_at),
      nextAttemptAt: row.status === "pending" ? timestamp(row.next_attempt_at) : null,
      ...(row.ack_state === null ? {} : { processing: {
        state:row.ack_state,recoveryAttempts:Math.min(row.recovery_attempts,4),
        updatedAt:row.ack_updated_at === null ? null : timestamp(row.ack_updated_at),
        nextRecoveryAt:row.ack_due_at === null ? null : timestamp(row.ack_due_at),
      } }),
    }));
    return { occurrenceId: id, state: items.length ? "delivery_records_present" : "no_delivery_records",
      items, truncated: deliveries.results.length > 100 };
  }
}
