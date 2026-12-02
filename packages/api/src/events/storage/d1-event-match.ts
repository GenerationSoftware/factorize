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

type DefinitionSnapshot = { id: string; current_revision: number; payload_schema: string };
type SavedMatch = {
  match_id: string;
  occurrence_id: string;
  definition_id: string;
  definition_revision: number;
  occurred_at: number;
  payload: string;
};

// Persists an evaluated match. Both the match and the outbox commit with the
// occurrence. The definition and trigger revision guard fences stale evaluation.
export async function recordD1MatchedEvent(db: D1Database, input: MatchedEvent): Promise<MatchResult> {
  const key = [input.tenantId, input.triggerId, input.triggerRevision, input.sourceIdentity, input.deduplicationKey] as const;
  const saved = db.prepare(`SELECT m.id AS match_id, o.id AS occurrence_id, o.definition_id,
      o.definition_revision, o.occurred_at, o.payload
    FROM trigger_matches m JOIN event_occurrences o ON (o.tenant_id,o.id)=(m.tenant_id,m.occurrence_id)
    WHERE (m.tenant_id,m.trigger_id,m.trigger_revision,m.source_identity,m.deduplication_key)=(?1,?2,?3,?4,?5)`)
    .bind(...key);
  const prior = await saved.first<SavedMatch>();
  if (prior) return matchResult(prior, true);

  const definition = await db.prepare(`SELECT d.id,d.current_revision,r.payload_schema
    FROM triggers t JOIN event_definitions d ON (d.tenant_id,d.id)=(t.tenant_id,t.event_definition_id)
    JOIN event_definition_revisions r ON (r.tenant_id,r.definition_id,r.revision)=(d.tenant_id,d.id,d.current_revision)
    WHERE (t.tenant_id,t.id,t.revision)=(?1,?2,?3) AND t.enabled=1`)
    .bind(input.tenantId,input.triggerId,input.triggerRevision).first<DefinitionSnapshot>();
  if (!definition) throw new Error("Active trigger revision is unavailable");
  validAgainstSchema(input.evidence, JSON.parse(definition.payload_schema));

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
    .bind(...key, occurrenceId, definition.id, definition.current_revision, JSON.stringify(input.evidence),
      JSON.stringify({ kind: "trigger", id: input.triggerId, revision: input.triggerRevision }),
      JSON.stringify([input.evidence]), occurredAt, now);

  const insertMatch = db.prepare(`INSERT INTO trigger_matches
    (tenant_id,id,trigger_id,trigger_revision,source_identity,deduplication_key,occurrence_id)
    SELECT ?1,?6,?2,?3,?4,?5,o.id FROM event_occurrences o
    JOIN triggers t ON (t.tenant_id,t.event_definition_id)=(o.tenant_id,o.definition_id)
    JOIN event_definitions d ON (d.tenant_id,d.id)=(o.tenant_id,o.definition_id)
    WHERE (o.tenant_id,o.definition_id,o.source_identity,o.idempotency_key)=(?1,?7,?4,?5)
      AND (t.id,t.revision,t.enabled,d.current_revision)=(?2,?3,1,?8)
    ON CONFLICT(tenant_id,trigger_id,trigger_revision,source_identity,deduplication_key) DO NOTHING`)
    .bind(...key, crypto.randomUUID(), definition.id, definition.current_revision);

  const [inserted,, result] = await db.batch<SavedMatch>([insertOccurrence, insertMatch, saved]);
  const row = result.results[0];
  if (!row) throw new Error("Trigger or definition changed during matching");
  return matchResult(row, inserted.meta.changes === 0);
}

function matchResult(row: SavedMatch, duplicate: boolean): MatchResult {
  return {
    matchId: row.match_id,
    outcome: "matched",
    duplicate,
    occurrence: {
      id: row.occurrence_id, definitionId: row.definition_id, definitionRevision: row.definition_revision,
      occurredAt: new Date(row.occurred_at).toISOString(), payload: JSON.parse(row.payload),
    },
  };
}
