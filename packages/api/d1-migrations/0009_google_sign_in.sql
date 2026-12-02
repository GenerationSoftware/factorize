CREATE TABLE native_google_accounts (
  subject TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL UNIQUE REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  managed INTEGER NOT NULL CHECK (managed IN (0,1)),
  observed_at INTEGER NOT NULL,
  candidate TEXT,
  confirmed INTEGER NOT NULL DEFAULT 0 CHECK (confirmed IN (0,1)),
  recovery_revision INTEGER NOT NULL DEFAULT 0,
  change_id TEXT
) STRICT;

CREATE TABLE native_google_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  browser_digest TEXT NOT NULL UNIQUE,
  verifier TEXT,
  nonce TEXT NOT NULL,
  return_to TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  exchange_id TEXT,
  subject TEXT,
  email TEXT,
  existing_user_id TEXT,
  email_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (email_confirmed IN (0,1)),
  managed INTEGER NOT NULL DEFAULT 0 CHECK (managed IN (0,1)),
  observed_at INTEGER NOT NULL DEFAULT 0,
  password_attempts INTEGER NOT NULL DEFAULT 0,
  password_user_id TEXT,
  totp_settings_version INTEGER,
  recovery_revision INTEGER,
  email_token_digest TEXT,
  email_sent_at INTEGER,
  proof_id TEXT
) STRICT;
CREATE INDEX native_google_attempts_expiry ON native_google_attempts(expires_at);
