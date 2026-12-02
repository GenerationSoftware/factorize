ALTER TABLE native_oauth_connections ADD COLUMN kind TEXT NOT NULL DEFAULT 'callback' CHECK(kind IN ('callback','device'));
ALTER TABLE native_oauth_connections ADD COLUMN device_user_code TEXT;
CREATE INDEX native_oauth_connections_device ON native_oauth_connections(device_user_code) WHERE kind='device';

CREATE TABLE native_device_authorizations (
  device_code TEXT PRIMARY KEY NOT NULL,
  user_code TEXT NOT NULL UNIQUE,
  record TEXT NOT NULL CHECK(json_valid(record)),
  expires_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  decision_claim TEXT,
  exchange_claim TEXT,
  exchange_expires_at INTEGER
) STRICT;
CREATE INDEX native_device_authorizations_expiry ON native_device_authorizations(expires_at);
