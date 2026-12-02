CREATE TABLE access_tokens (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES native_accounts(user_id) ON DELETE CASCADE,
  session_version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  name TEXT NOT NULL,
  scopes TEXT NOT NULL CHECK (json_valid(scopes) AND json_type(scopes)='array'),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_used_at INTEGER,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,digest)
) STRICT;
CREATE INDEX access_tokens_tenant_created ON access_tokens(tenant_id,created_at DESC,id);
CREATE INDEX access_tokens_user ON access_tokens(user_id);
