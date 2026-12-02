CREATE TABLE agent_identities (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('oauth','vm')),
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL,
  session_version INTEGER NOT NULL,
  installation_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,kind,subject)
) STRICT;

CREATE TABLE agent_proxy_responses (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  integration_id TEXT NOT NULL,
  integration_epoch INTEGER NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  size INTEGER,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,identity_id) REFERENCES agent_identities(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,integration_id) REFERENCES agent_integrations(tenant_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX agent_proxy_response_expiry ON agent_proxy_responses(expires_at);
