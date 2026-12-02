ALTER TABLE oauth_installations ADD COLUMN redirect_uri TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_installations ADD COLUMN display_name TEXT;
ALTER TABLE oauth_installations ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE oauth_installations ADD COLUMN policy_revision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE native_oauth_connections (
  id TEXT PRIMARY KEY NOT NULL,
  browser_digest TEXT NOT NULL,
  destination TEXT NOT NULL,
  client_name TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  user_id TEXT REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  used_at INTEGER,
  ready_version INTEGER
) STRICT;

CREATE TABLE native_oauth_previews (
  id TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL,
  claim TEXT
) STRICT;

CREATE TABLE native_oauth_issuances (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  session_version INTEGER NOT NULL,
  expected_revision INTEGER NOT NULL,
  selected_scopes TEXT NOT NULL CHECK (json_valid(selected_scopes) AND json_type(selected_scopes)='array'),
  credential_scopes TEXT NOT NULL CHECK (json_valid(credential_scopes) AND json_type(credential_scopes)='array'),
  expires_at INTEGER NOT NULL,
  claim TEXT,
  FOREIGN KEY (tenant_id,user_id,installation_id) REFERENCES oauth_installations(tenant_id,user_id,id) ON DELETE CASCADE
) STRICT;

CREATE INDEX native_oauth_issuances_installation ON native_oauth_issuances(tenant_id,user_id,installation_id);
CREATE INDEX oauth_installations_client ON oauth_installations(tenant_id,user_id,client_id,redirect_uri);

ALTER TABLE auth_verification_tokens ADD COLUMN connection_id TEXT REFERENCES native_oauth_connections(id) ON DELETE SET NULL;
ALTER TABLE auth_password_reset_tokens ADD COLUMN connection_id TEXT REFERENCES native_oauth_connections(id) ON DELETE SET NULL;

CREATE TABLE team_permission_defaults (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  PRIMARY KEY (tenant_id,scope)
) STRICT;
