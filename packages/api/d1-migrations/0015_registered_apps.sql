CREATE TABLE oauth_apps (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL CHECK(json_valid(redirect_uris)),
  is_public INTEGER NOT NULL CHECK(is_public IN (0,1)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  secret_digest TEXT,
  secret_version INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX oauth_apps_tenant ON oauth_apps(tenant_id);

CREATE TABLE oidc_requests (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES oauth_apps(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  state TEXT,
  nonce TEXT,
  scopes TEXT NOT NULL CHECK(json_valid(scopes)),
  expires_at INTEGER NOT NULL,
  decision_id TEXT
) STRICT;
CREATE INDEX oidc_requests_expiry ON oidc_requests(expires_at);

CREATE TABLE oauth_app_connections (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES oauth_apps(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  session_version INTEGER NOT NULL,
  scopes TEXT NOT NULL CHECK(json_valid(scopes)),
  authorized_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE INDEX oauth_app_connections_owner ON oauth_app_connections(tenant_id,user_id);
CREATE INDEX oauth_app_connections_app ON oauth_app_connections(app_id);

CREATE TABLE oidc_codes (
  digest TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES oauth_app_connections(id) ON DELETE CASCADE,
  secret_version INTEGER NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  nonce TEXT,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX oidc_codes_expiry ON oidc_codes(expires_at);
CREATE INDEX oidc_codes_connection ON oidc_codes(connection_id);

CREATE TABLE oidc_tokens (
  access_digest TEXT PRIMARY KEY,
  refresh_digest TEXT UNIQUE,
  connection_id TEXT NOT NULL REFERENCES oauth_app_connections(id) ON DELETE CASCADE,
  secret_version INTEGER NOT NULL,
  scopes TEXT NOT NULL CHECK(json_valid(scopes)),
  access_expires_at INTEGER NOT NULL,
  refresh_expires_at INTEGER
) STRICT;
CREATE INDEX oidc_tokens_expiry ON oidc_tokens(access_expires_at);
CREATE INDEX oidc_tokens_connection ON oidc_tokens(connection_id);

CREATE TABLE oidc_signing_key (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  kid TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL CHECK(json_valid(public_key)),
  encrypted_private_key TEXT NOT NULL
) STRICT;
