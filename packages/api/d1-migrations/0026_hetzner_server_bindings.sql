CREATE TABLE hetzner_server_bindings (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  project_revision TEXT NOT NULL,
  server_id INTEGER NOT NULL,
  installation_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id,owner_id,project_revision,server_id)
) STRICT;
