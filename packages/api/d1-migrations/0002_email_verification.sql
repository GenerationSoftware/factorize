CREATE TABLE auth_users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1))
) STRICT;

CREATE TABLE auth_verification_tokens (
  digest TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
) STRICT;

CREATE INDEX auth_verification_tokens_user ON auth_verification_tokens(user_id);

CREATE TRIGGER verify_email_on_token_consumption AFTER UPDATE OF used_at ON auth_verification_tokens
WHEN OLD.used_at IS NULL AND NEW.used_at IS NOT NULL
BEGIN
  UPDATE auth_users SET email_verified = 1 WHERE id = NEW.user_id;
END;
