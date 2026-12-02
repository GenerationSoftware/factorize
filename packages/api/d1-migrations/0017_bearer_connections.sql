CREATE TABLE bearer_changes (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  idempotency_key TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  description TEXT,
  encrypted_payload TEXT,
  PRIMARY KEY (tenant_id, revision),
  UNIQUE (tenant_id, idempotency_key)
) STRICT;

CREATE TABLE bearer_connections (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  description TEXT,
  revision INTEGER NOT NULL,
  encrypted_payload TEXT,
  PRIMARY KEY (tenant_id, id)
) STRICT;

CREATE TRIGGER bearer_connection_apply_change AFTER INSERT ON bearer_changes
BEGIN
  INSERT INTO bearer_connections (tenant_id,id,name,origin,description,revision,encrypted_payload)
  VALUES (NEW.tenant_id,NEW.id,NEW.name,NEW.origin,NEW.description,NEW.revision,NEW.encrypted_payload)
  ON CONFLICT (tenant_id,id) DO UPDATE SET name=excluded.name,origin=excluded.origin,
    description=excluded.description,revision=excluded.revision,encrypted_payload=excluded.encrypted_payload;
END;
