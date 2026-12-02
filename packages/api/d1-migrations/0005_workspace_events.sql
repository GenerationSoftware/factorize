ALTER TABLE event_definitions ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE event_definitions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE event_definitions ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;

ALTER TABLE triggers ADD COLUMN name TEXT;
ALTER TABLE triggers ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE triggers ADD COLUMN input_mapping TEXT CHECK (input_mapping IS NULL OR json_valid(input_mapping));
ALTER TABLE triggers ADD COLUMN sources TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(sources) AND json_type(sources)='array');
ALTER TABLE triggers ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE triggers ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX triggers_tenant_name ON triggers(tenant_id,name);
CREATE INDEX triggers_event ON triggers(tenant_id,event_definition_id);
CREATE INDEX event_occurrences_occurred ON event_occurrences(tenant_id,definition_id,occurred_at DESC,id DESC);
CREATE INDEX event_occurrences_recorded ON event_occurrences(tenant_id,definition_id,created_at,id);
ALTER TABLE mcp_event_deliveries ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mcp_event_deliveries ADD COLUMN http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599);
UPDATE mcp_event_deliveries SET updated_at=next_attempt_at;
DROP TRIGGER event_occurrence_enqueue;
CREATE TRIGGER event_occurrence_enqueue AFTER INSERT ON event_occurrences
BEGIN
  INSERT INTO mcp_event_deliveries (tenant_id,subscription_id,occurrence_id,generation,next_attempt_at,updated_at)
  SELECT tenant_id,id,NEW.id,generation,NEW.created_at,NEW.created_at FROM active_mcp_event_subscriptions
  WHERE tenant_id=NEW.tenant_id AND definition_id=NEW.definition_id AND expires_at>NEW.created_at;
END;

CREATE INDEX mcp_event_deliveries_occurrence ON mcp_event_deliveries(tenant_id,occurrence_id);

CREATE TRIGGER event_definition_delete_triggers BEFORE DELETE ON event_definitions
BEGIN
  DELETE FROM triggers WHERE tenant_id=OLD.tenant_id AND event_definition_id=OLD.id;
END;
