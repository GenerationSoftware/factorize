CREATE TABLE x_connections (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  client_id TEXT NOT NULL,
  scopes TEXT NOT NULL CHECK (json_valid(scopes) AND json_type(scopes)='array'),
  granted_scopes TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(granted_scopes) AND json_type(granted_scopes)='array'),
  account_id TEXT,
  account_handle TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','connected','reconnect_required','revoked')),
  encrypted_secret TEXT NOT NULL,
  credential_version INTEGER NOT NULL DEFAULT 1,
  refresh_claim TEXT,
  refresh_deadline INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,id)
) STRICT;

CREATE UNIQUE INDEX x_connections_active_name ON x_connections(tenant_id,name) WHERE status<>'revoked';

CREATE TABLE x_oauth_attempts (
  tenant_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  session_version INTEGER NOT NULL,
  connection_id TEXT NOT NULL,
  scopes TEXT NOT NULL CHECK (json_valid(scopes) AND json_type(scopes)='array'),
  encrypted_verifier TEXT NOT NULL,
  credential_version INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  PRIMARY KEY (tenant_id,nonce),
  FOREIGN KEY (tenant_id,connection_id) REFERENCES x_connections(tenant_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX x_oauth_attempts_expiration ON x_oauth_attempts(expires_at);
