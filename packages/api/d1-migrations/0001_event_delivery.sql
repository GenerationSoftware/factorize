-- Timestamps are Unix milliseconds. IDs are allocated by the caller.
CREATE TABLE tenants (
  id TEXT PRIMARY KEY NOT NULL
) STRICT;

CREATE TABLE event_definitions (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  current_revision INTEGER NOT NULL CHECK (current_revision > 0),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, name)
) STRICT;

CREATE TABLE event_definition_revisions (
  tenant_id TEXT NOT NULL,
  definition_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  payload_schema TEXT NOT NULL CHECK (json_valid(payload_schema)),
  PRIMARY KEY (tenant_id, definition_id, revision),
  FOREIGN KEY (tenant_id, definition_id)
    REFERENCES event_definitions(tenant_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE triggers (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  event_definition_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, event_definition_id) REFERENCES event_definitions(tenant_id, id)
) STRICT;

CREATE TABLE event_occurrences (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  definition_id TEXT NOT NULL,
  definition_revision INTEGER NOT NULL,
  source_identity TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  producer_identity TEXT NOT NULL CHECK (json_valid(producer_identity)),
  evidence TEXT NOT NULL CHECK (json_valid(evidence)),
  occurred_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, definition_id, source_identity, idempotency_key),
  FOREIGN KEY (tenant_id, definition_id, definition_revision)
    REFERENCES event_definition_revisions(tenant_id, definition_id, revision) ON DELETE CASCADE
) STRICT;

CREATE TABLE trigger_matches (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  trigger_revision INTEGER NOT NULL,
  source_identity TEXT NOT NULL,
  deduplication_key TEXT NOT NULL,
  occurrence_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, trigger_id, trigger_revision, source_identity, deduplication_key),
  FOREIGN KEY (tenant_id, trigger_id) REFERENCES triggers(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES event_occurrences(tenant_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE oauth_installations (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  active_grant_id TEXT,
  active_session_version INTEGER,
  selected_scopes TEXT NOT NULL CHECK (json_valid(selected_scopes) AND json_type(selected_scopes) = 'array'),
  active_scopes TEXT NOT NULL CHECK (json_valid(active_scopes) AND json_type(active_scopes) = 'array'),
  revoked_at INTEGER,
  PRIMARY KEY (tenant_id, user_id, id),
  CHECK ((active_grant_id IS NULL) = (active_session_version IS NULL))
) STRICT;

CREATE TABLE mcp_event_subscriptions (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  definition_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'stopped')),
  expires_at INTEGER NOT NULL,
  cooldown_until INTEGER,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, definition_id) REFERENCES event_definitions(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id, grant_id) REFERENCES oauth_installations(tenant_id, user_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX mcp_event_subscriptions_active
  ON mcp_event_subscriptions(tenant_id, definition_id, expires_at) WHERE status = 'active';

CREATE TABLE mcp_event_deliveries (
  tenant_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  occurrence_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'accepted', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at INTEGER NOT NULL,
  claim_id TEXT,
  last_outcome TEXT,
  PRIMARY KEY (tenant_id, subscription_id, occurrence_id),
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES mcp_event_subscriptions(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES event_occurrences(tenant_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX mcp_event_deliveries_due
  ON mcp_event_deliveries(next_attempt_at, tenant_id, subscription_id, occurrence_id)
  WHERE status IN ('pending', 'sending');

CREATE VIEW active_mcp_event_subscriptions AS
SELECT s.*
FROM mcp_event_subscriptions s
JOIN oauth_installations i ON (i.tenant_id, i.user_id, i.id) = (s.tenant_id, s.user_id, s.grant_id)
WHERE s.status = 'active' AND i.revoked_at IS NULL AND i.active_grant_id IS NOT NULL AND i.client_id = s.client_id
  AND EXISTS (SELECT 1 FROM json_each(i.selected_scopes) WHERE value = 'triggers:read')
  AND EXISTS (SELECT 1 FROM json_each(i.active_scopes) WHERE value = 'triggers:read');

CREATE TRIGGER event_occurrence_enqueue AFTER INSERT ON event_occurrences
BEGIN
  INSERT INTO mcp_event_deliveries (tenant_id, subscription_id, occurrence_id, generation, next_attempt_at)
  SELECT tenant_id, id, NEW.id, generation, NEW.created_at FROM active_mcp_event_subscriptions
  WHERE tenant_id = NEW.tenant_id AND definition_id = NEW.definition_id AND expires_at > NEW.created_at;
END;
