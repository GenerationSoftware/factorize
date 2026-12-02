CREATE TABLE github_installations (
  installation_id INTEGER PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_login TEXT NOT NULL,
  account_type TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','suspended')),
  updated_at INTEGER NOT NULL,
  removal_claim TEXT
) STRICT;
CREATE INDEX github_installations_tenant ON github_installations(tenant_id,account_login);

CREATE TABLE github_setup_states (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  PRIMARY KEY(tenant_id,nonce)
) STRICT;

CREATE TABLE github_pending_verifications (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  trigger_revision INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  installation_id INTEGER NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  next_attempt_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  claim TEXT,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,delivery_id,trigger_id,source_id),
  FOREIGN KEY(tenant_id,trigger_id) REFERENCES triggers(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant_id,delivery_id) REFERENCES webhook_deliveries(tenant_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX github_pending_verifications_due ON github_pending_verifications(next_attempt_at,tenant_id,id);
