CREATE TABLE provider_connections (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  removal_claim TEXT,
  PRIMARY KEY(tenant_id,kind)
) STRICT;

CREATE TABLE linear_workspaces (
  organization_id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX linear_workspaces_tenant ON linear_workspaces(tenant_id);

CREATE TABLE webhook_deliveries (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  provider TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,provider,delivery_id)
) STRICT;
CREATE INDEX webhook_deliveries_recent ON webhook_deliveries(tenant_id,received_at DESC,id DESC);
CREATE INDEX webhook_deliveries_external ON webhook_deliveries(tenant_id,delivery_id);

CREATE TABLE webhook_delivery_events (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(tenant_id,id),
  FOREIGN KEY(tenant_id,delivery_id) REFERENCES webhook_deliveries(tenant_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX webhook_delivery_events_delivery ON webhook_delivery_events(tenant_id,delivery_id,created_at,id);
CREATE INDEX webhook_delivery_events_trigger ON webhook_delivery_events(tenant_id,trigger_id,created_at DESC,id DESC);
