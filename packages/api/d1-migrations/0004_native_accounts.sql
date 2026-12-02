CREATE TABLE native_accounts (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  session_version INTEGER NOT NULL DEFAULT 0 CHECK (session_version >= 0)
) STRICT;

CREATE TABLE auth_password_reset_tokens (
  digest TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  consumed_by TEXT
) STRICT;

CREATE INDEX auth_password_reset_tokens_user ON auth_password_reset_tokens(user_id);

CREATE TABLE revoked_browser_sessions (
  digest TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
