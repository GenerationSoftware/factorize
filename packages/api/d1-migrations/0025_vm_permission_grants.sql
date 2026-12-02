CREATE TABLE vm_permission_grants (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL UNIQUE,
  provider_id TEXT NOT NULL,
  provider_kind TEXT NOT NULL CHECK (provider_kind IN ('exe','fly')),
  provider_epoch INTEGER NOT NULL CHECK (provider_epoch>0),
  vm TEXT NOT NULL,
  vm_app TEXT NOT NULL DEFAULT '',
  request_key TEXT NOT NULL,
  scopes TEXT NOT NULL CHECK (json_valid(scopes) AND json_type(scopes)='array'),
  preset_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision>0),
  machine_key TEXT,
  issuer TEXT,
  subject TEXT,
  public_key TEXT,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  activated_at INTEGER,
  revoked_at INTEGER,
  cleaned_at INTEGER,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,request_key),
  FOREIGN KEY (tenant_id,provider_id) REFERENCES agent_integrations(tenant_id,id) ON DELETE CASCADE,
  CHECK ((provider_kind='fly')=(vm_app<>'')),
  CHECK ((activated_at IS NOT NULL AND machine_key IS NOT NULL AND issuer IS NOT NULL AND subject IS NOT NULL AND public_key IS NOT NULL)
    OR (activated_at IS NULL AND machine_key IS NULL AND issuer IS NULL AND subject IS NULL AND public_key IS NULL))
) STRICT;
CREATE UNIQUE INDEX vm_permission_grants_live_target ON vm_permission_grants(tenant_id,provider_id,vm_app,vm) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX vm_permission_grants_live_machine ON vm_permission_grants(tenant_id,provider_kind,machine_key)
  WHERE revoked_at IS NULL AND activated_at IS NOT NULL;

CREATE TABLE vm_permission_proofs (
  tenant_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  proof_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,grant_id,proof_id),
  FOREIGN KEY (tenant_id,grant_id) REFERENCES vm_permission_grants(tenant_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX vm_permission_proofs_expiry ON vm_permission_proofs(expires_at);
