CREATE TABLE proxy_operations (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  integration_id TEXT NOT NULL,
  integration_epoch INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  request_parts INTEGER NOT NULL DEFAULT 0,
  request_ready INTEGER NOT NULL DEFAULT 0 CHECK(request_ready IN (0,1)),
  encrypted_auth TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','complete','failed','canceled','uncertain')),
  status INTEGER,
  headers TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(headers) AND json_type(headers)='object'),
  size INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  effects_uncertain INTEGER NOT NULL DEFAULT 0 CHECK(effects_uncertain IN (0,1)),
  started_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,identity_id,idempotency_key),
  FOREIGN KEY(tenant_id,identity_id) REFERENCES agent_identities(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant_id,integration_id) REFERENCES agent_integrations(tenant_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX proxy_operations_pending ON proxy_operations(state,updated_at) WHERE request_ready=1 AND state IN ('queued','running');
CREATE INDEX proxy_operations_expiration ON proxy_operations(expires_at);

CREATE TRIGGER proxy_operation_completion AFTER UPDATE OF state ON proxy_operations
WHEN NEW.state='complete' AND OLD.state='running'
BEGIN
  UPDATE agent_proxy_responses SET size=NEW.size WHERE (tenant_id,id)=(NEW.tenant_id,NEW.id);
END;
