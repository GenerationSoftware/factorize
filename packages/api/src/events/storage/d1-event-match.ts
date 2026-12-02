import { createHash } from "node:crypto";
import type { Env } from "../../types";
import { evaluateEnrichment, type EnrichmentBudget, type Evaluation } from "../application/event-enrichment";
import { validAgainstSchema, type MatchResult } from "../domain/event-match";

type MatchedEvent = {
  tenantId: string;
  triggerId: string;
  triggerRevision: number;
  sourceIdentity: string;
  deduplicationKey: string;
  evidence: Record<string, unknown>;
  occurredAt?: string;
};

type DefinitionSnapshot = { id: string; current_revision: number; payload_schema: string;
  enrichment:string|null; evaluator_authority:string|null; enrichment_pause_reason:string|null; input_mapping:string|null };
type SavedMatch = {
  match_id: string;
  occurrence_id: string;
  evaluation_id: string | null;
  definition_id: string;
  definition_revision: number;
  occurred_at: number;
  payload: string;
};

// Persists an evaluated match. Both the match and the outbox commit with the
// occurrence. The definition and trigger revision guard fences stale evaluation.
export async function recordD1MatchedEvent(db: D1Database, input: MatchedEvent, env?:Env, budget?:EnrichmentBudget): Promise<MatchResult> {
  const key = [input.tenantId, input.triggerId, input.triggerRevision, input.sourceIdentity, input.deduplicationKey] as const;
  const digest=createHash("sha256").update(JSON.stringify([input.sourceIdentity,input.deduplicationKey])).digest("hex");
  const saved = db.prepare(`SELECT m.id AS match_id, o.id AS occurrence_id, o.definition_id,
      o.definition_revision, o.occurred_at, o.payload, r.id AS evaluation_id
    FROM trigger_matches m JOIN event_occurrences o ON (o.tenant_id,o.id)=(m.tenant_id,m.occurrence_id)
    LEFT JOIN event_enrichment_runs r ON (r.tenant_id,r.trigger_id,r.dedup_digest)=(m.tenant_id,m.trigger_id,?6)
    WHERE (m.tenant_id,m.trigger_id,m.trigger_revision,m.source_identity,m.deduplication_key)=(?1,?2,?3,?4,?5)`)
    .bind(...key,digest);
  const prior = await saved.first<SavedMatch>();
  if (prior) return matchResult(prior, true);

  const definition = await db.prepare(`SELECT d.id,d.current_revision,r.payload_schema,r.enrichment,r.evaluator_authority,r.enrichment_pause_reason,t.input_mapping
    FROM triggers t JOIN event_definitions d ON (d.tenant_id,d.id)=(t.tenant_id,t.event_definition_id)
    JOIN event_definition_revisions r ON (r.tenant_id,r.definition_id,r.revision)=(d.tenant_id,d.id,d.current_revision)
    WHERE (t.tenant_id,t.id,t.revision)=(?1,?2,?3) AND t.enabled=1`)
    .bind(input.tenantId,input.triggerId,input.triggerRevision).first<DefinitionSnapshot>();
  if (!definition) throw new Error("Active trigger revision is unavailable");
  const schema=JSON.parse(definition.payload_schema);
  const evalId=definition.enrichment?crypto.randomUUID():undefined;
  let evaluation:Evaluation|undefined;
  let evidence=input.evidence;
  if(evalId){
    const claimed=await db.prepare(`INSERT INTO event_enrichment_runs(tenant_id,definition_id,trigger_id,dedup_digest,id,state,created_at)
      SELECT ?1,?2,?3,?4,?5,'running',?6 WHERE EXISTS(SELECT 1 FROM triggers t JOIN event_definitions d
        ON (d.tenant_id,d.id)=(t.tenant_id,t.event_definition_id)
        WHERE (t.tenant_id,t.id,t.revision,t.enabled,d.id,d.current_revision)=(?1,?3,?7,1,?2,?8))
      ON CONFLICT(tenant_id,trigger_id,dedup_digest) DO NOTHING RETURNING id`)
      .bind(input.tenantId,definition.id,input.triggerId,digest,evalId,Date.now(),input.triggerRevision,definition.current_revision).first();
    if(!claimed){
      const latest=await saved.first<SavedMatch>();
      const previous=await db.prepare(`SELECT id,state FROM event_enrichment_runs
        WHERE (tenant_id,trigger_id,dedup_digest)=(?1,?2,?3)`).bind(input.tenantId,input.triggerId,digest)
        .first<{id:string;state:string}>();
      if(latest)return {...matchResult(latest,true),...(previous?{evaluationId:previous.id}:{})};
      return {matchId:previous?.id??evalId,duplicate:true,outcome:previous?.state==="excluded"?"excluded":"failed",
        occurrence:null,...(previous?{evaluationId:previous.id}:{})};
    }
    evaluation=await evaluateD1Match(definition,input,env,budget);
    if(evaluation.state==="matched"){
      try{validAgainstSchema(evaluation.input,schema);}
      catch{evaluation={...evaluation,state:"failed",stage:"payload",reason:"payload_schema_invalid"};}
    }
    if(evaluation.state!=="matched"){
      await finishEvaluation(db,input.tenantId,evalId,evaluation).run();
      return {matchId:evalId,evaluationId:evalId,duplicate:false,outcome:evaluation.state,occurrence:null};
    }
    evidence=evaluation.input??{};
  }else validAgainstSchema(evidence,schema);

  const occurrenceId = crypto.randomUUID();
  const now = Date.now();
  const occurredAt = input.occurredAt === undefined ? now : Date.parse(input.occurredAt);
  if (!Number.isFinite(occurredAt)) throw new Error("Invalid event occurrence time");
  const insertOccurrence = db.prepare(`INSERT INTO event_occurrences
    (tenant_id,id,definition_id,definition_revision,source_identity,idempotency_key,payload,producer_identity,evidence,occurred_at,created_at)
    SELECT ?1,?6,?7,?8,?4,?5,?9,?10,?11,?12,?13
    FROM triggers t JOIN event_definitions d ON (d.tenant_id,d.id)=(t.tenant_id,t.event_definition_id)
    WHERE (t.tenant_id,t.id,t.revision)=(?1,?2,?3) AND t.enabled=1 AND (d.id,d.current_revision)=(?7,?8)
      AND NOT EXISTS (SELECT 1 FROM trigger_matches
        WHERE (tenant_id,trigger_id,trigger_revision,source_identity,deduplication_key)=(?1,?2,?3,?4,?5))
    ON CONFLICT(tenant_id,definition_id,source_identity,idempotency_key) DO NOTHING`)
    .bind(...key, occurrenceId, definition.id, definition.current_revision, JSON.stringify(evidence),
      JSON.stringify({ kind: "trigger", id: input.triggerId, revision: input.triggerRevision }),
      JSON.stringify([evidence]), occurredAt, now);

  const insertMatch = db.prepare(`INSERT INTO trigger_matches
    (tenant_id,id,trigger_id,trigger_revision,source_identity,deduplication_key,occurrence_id)
    SELECT ?1,?6,?2,?3,?4,?5,o.id FROM event_occurrences o
    JOIN triggers t ON (t.tenant_id,t.event_definition_id)=(o.tenant_id,o.definition_id)
    JOIN event_definitions d ON (d.tenant_id,d.id)=(o.tenant_id,o.definition_id)
    WHERE (o.tenant_id,o.definition_id,o.source_identity,o.idempotency_key)=(?1,?7,?4,?5)
      AND (t.id,t.revision,t.enabled,d.current_revision)=(?2,?3,1,?8)
    ON CONFLICT(tenant_id,trigger_id,trigger_revision,source_identity,deduplication_key) DO NOTHING`)
    .bind(...key, crypto.randomUUID(), definition.id, definition.current_revision);

  const [inserted,, result] = await db.batch<SavedMatch>([insertOccurrence,insertMatch,saved,
    ...(evalId&&evaluation?[finishEvaluation(db,input.tenantId,evalId,evaluation,occurrenceId)]:[])]);
  const row = result.results[0];
  if (!row) {
    if(evalId)return {matchId:evalId,evaluationId:evalId,outcome:"failed",duplicate:false,occurrence:null};
    throw new Error("Trigger or definition changed during matching");
  }
  return {...matchResult(row,inserted.meta.changes===0),...(evalId?{evaluationId:evalId}:{})};
}

async function evaluateD1Match(definition:DefinitionSnapshot,input:MatchedEvent,env?:Env,budget?:EnrichmentBudget):Promise<Evaluation>{
  try{
    if(definition.enrichment_pause_reason)return {state:"failed",stage:"evaluation",reason:definition.enrichment_pause_reason,steps:[]};
    if(!env||!definition.evaluator_authority)return {state:"failed",stage:"authority",reason:"authority_unavailable",steps:[]};
    const config=JSON.parse(definition.enrichment!);
    const time=budget?.take(config.extraDataUrls.length)??8000;
    if(!time)return {state:"failed",stage:"evaluation",reason:"evaluation_budget_exhausted",steps:[]};
    return await evaluateEnrichment(env,input.tenantId,config,JSON.parse(definition.evaluator_authority),
      definition.input_mapping?JSON.parse(definition.input_mapping):null,input.evidence,time);
  }catch{
    return {state:"failed",stage:"evaluation",reason:"evaluation_unavailable",steps:[]};
  }
}

function finishEvaluation(db:D1Database,tenant:string,id:string,evaluation:Evaluation,occurrenceId?:string){
  const stale="(?8 IS NOT NULL AND NOT EXISTS(SELECT 1 FROM event_occurrences WHERE tenant_id=?1 AND id=?8))";
  return db.prepare(`UPDATE event_enrichment_runs SET state=iif(${stale},'failed',?3),stage=iif(${stale},'evaluation',?4),
    reason=iif(${stale},'definition_changed',?5),steps=?6,normalized_input=?7 WHERE tenant_id=?1 AND id=?2 AND state='running'`)
    .bind(tenant,id,evaluation.state,evaluation.stage,evaluation.reason,JSON.stringify(evaluation.steps),
      evaluation.input?JSON.stringify(evaluation.input):null,occurrenceId??null);
}

function matchResult(row: SavedMatch, duplicate: boolean): MatchResult {
  return {
    matchId: row.match_id,
    ...(row.evaluation_id?{evaluationId:row.evaluation_id}:{}),
    outcome: "matched",
    duplicate,
    occurrence: {
      id: row.occurrence_id, definitionId: row.definition_id, definitionRevision: row.definition_revision,
      occurredAt: new Date(row.occurred_at).toISOString(), payload: JSON.parse(row.payload),
    },
  };
}
