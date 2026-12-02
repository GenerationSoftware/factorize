CREATE TABLE native_totp (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  generation TEXT NOT NULL,
  encrypted_secret TEXT NOT NULL,
  last_counter INTEGER NOT NULL,
  proof_id TEXT
) STRICT;

CREATE TABLE native_totp_recovery (
  user_id TEXT NOT NULL REFERENCES native_totp(user_id) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  PRIMARY KEY (user_id,digest)
) STRICT;

CREATE TABLE native_totp_enrollments (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  session_version INTEGER NOT NULL,
  encrypted_secret TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE native_totp_challenges (
  digest TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES native_totp(user_id) ON DELETE CASCADE,
  generation TEXT NOT NULL,
  session_version INTEGER NOT NULL,
  return_to TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX native_totp_challenges_user ON native_totp_challenges(user_id);

CREATE TABLE native_totp_limits (
  user_id TEXT NOT NULL REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('code','settings','challenge')),
  attempts INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(user_id,kind)
) STRICT;
