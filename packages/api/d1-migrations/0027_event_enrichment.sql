ALTER TABLE event_definition_revisions ADD COLUMN enrichment TEXT CHECK (enrichment IS NULL OR json_valid(enrichment));
ALTER TABLE event_definition_revisions ADD COLUMN evaluator_authority TEXT CHECK (evaluator_authority IS NULL OR json_valid(evaluator_authority));
ALTER TABLE event_definition_revisions ADD COLUMN enrichment_pause_reason TEXT;

CREATE TABLE event_enrichment_runs (
  tenant_id TEXT NOT NULL,
  definition_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  dedup_digest TEXT NOT NULL,
  id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running','matched','excluded','failed')),
  stage TEXT,
  reason TEXT,
  steps TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(steps)),
  normalized_input TEXT CHECK(normalized_input IS NULL OR json_valid(normalized_input)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,trigger_id,dedup_digest),
  FOREIGN KEY (tenant_id,definition_id) REFERENCES event_definitions(tenant_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX event_enrichment_runs_recent ON event_enrichment_runs(tenant_id,definition_id,created_at DESC,id);
