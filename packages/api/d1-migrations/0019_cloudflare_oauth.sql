CREATE TABLE cloudflare_oauth_attempts (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  session_version INTEGER NOT NULL,
  state TEXT NOT NULL UNIQUE,
  verifier TEXT NOT NULL,
  consumed_at INTEGER,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX cloudflare_oauth_expiry ON cloudflare_oauth_attempts(expires_at);

CREATE TABLE cloudflare_connections (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  account_id TEXT,
  name TEXT NOT NULL,
  encrypted_credentials TEXT,
  refresh_claim TEXT,
  refresh_deadline INTEGER,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,account_id)
) STRICT;
CREATE UNIQUE INDEX cloudflare_broker_connection ON cloudflare_connections(tenant_id) WHERE account_id IS NULL;
