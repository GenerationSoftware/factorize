CREATE TABLE app.portable_grants (
  tenant_id uuid NOT NULL REFERENCES app.tenants(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  workload uuid NOT NULL,
  integration_scope text NOT NULL,
  path text NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id,id)
);
CREATE TABLE app.portable_attachments (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  grant_id uuid NOT NULL,
  enrollment_hash text,
  expires_at timestamptz NOT NULL,
  public_key jsonb,
  sequence bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,grant_id) REFERENCES app.portable_grants(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX portable_attachment_expiry ON app.portable_attachments(expires_at);
