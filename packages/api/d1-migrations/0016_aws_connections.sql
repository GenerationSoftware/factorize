CREATE TABLE aws_connections (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  region TEXT NOT NULL,
  role_arn TEXT,
  oauth_installation_id TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id, id)
) STRICT;

CREATE INDEX aws_connections_by_owner ON aws_connections(tenant_id, user_id, created_at DESC, id);
