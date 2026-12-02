CREATE TABLE portable_grants (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  workload TEXT NOT NULL,
  scopes TEXT NOT NULL CHECK (json_valid(scopes) AND json_type(scopes)='array'),
  revoked_at INTEGER,
  PRIMARY KEY (tenant_id,id)
) STRICT;
CREATE TABLE portable_attachments (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  enrollment_hash TEXT,
  expires_at INTEGER NOT NULL,
  public_key TEXT,
  sequence INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,grant_id) REFERENCES portable_grants(tenant_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX portable_attachment_expiry ON portable_attachments(expires_at);
