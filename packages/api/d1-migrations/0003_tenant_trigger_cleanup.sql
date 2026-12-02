-- Triggers must be removed before their tenant's event definitions.
CREATE TRIGGER tenant_delete_triggers BEFORE DELETE ON tenants
BEGIN
  DELETE FROM triggers WHERE tenant_id = OLD.id;
END;
