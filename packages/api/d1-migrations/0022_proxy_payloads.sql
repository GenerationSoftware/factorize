CREATE TABLE proxy_payloads (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  declared_size INTEGER,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','uploading','finalizing','ready')),
  sha256 TEXT,
  expires_at INTEGER NOT NULL,
  lease_id TEXT,
  lease_expires_at INTEGER,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,identity_id) REFERENCES agent_identities(tenant_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX proxy_payload_expiry ON proxy_payloads(expires_at);

CREATE TABLE proxy_payload_chunks (
  tenant_id TEXT NOT NULL,
  payload_id TEXT NOT NULL,
  byte_offset INTEGER NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  object_key TEXT NOT NULL,
  PRIMARY KEY (tenant_id,payload_id,byte_offset),
  FOREIGN KEY (tenant_id,payload_id) REFERENCES proxy_payloads(tenant_id,id) ON DELETE CASCADE
) STRICT;

CREATE TRIGGER proxy_payload_append AFTER INSERT ON proxy_payload_chunks
BEGIN
  UPDATE proxy_payloads SET size=size+NEW.byte_size,
    lease_expires_at=iif(lease_id IS NULL,NULL,CAST(unixepoch('subsec')*1000 AS INTEGER)+300000)
  WHERE (tenant_id,id)=(NEW.tenant_id,NEW.payload_id);
END;
