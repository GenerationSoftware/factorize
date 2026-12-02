CREATE TABLE integration_removal_revision (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE VIEW bump_integration_removal_revision(tenant_id) AS SELECT NULL WHERE 0;
CREATE TRIGGER bump_integration_removal_revision_apply INSTEAD OF INSERT ON bump_integration_removal_revision
WHEN EXISTS(SELECT 1 FROM tenants WHERE id=NEW.tenant_id)
BEGIN
  INSERT INTO integration_removal_revision(tenant_id) VALUES(NEW.tenant_id)
  ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1;
END;

CREATE VIEW integration_removed(tenant_id,integration_id) AS SELECT NULL,NULL WHERE 0;
CREATE TRIGGER integration_removed_access INSTEAD OF INSERT ON integration_removed
BEGIN
  UPDATE oauth_installations SET
    selected_scopes=(SELECT json_group_array(value) FROM json_each(selected_scopes)
      WHERE value NOT LIKE 'integration:'||NEW.integration_id||':%'),
    active_scopes=(SELECT json_group_array(value) FROM json_each(active_scopes)
      WHERE value NOT LIKE 'integration:'||NEW.integration_id||':%'),
    policy_revision=policy_revision+1
  WHERE tenant_id=NEW.tenant_id AND EXISTS(
    SELECT 1 FROM json_each(selected_scopes) WHERE value LIKE 'integration:'||NEW.integration_id||':%'
    UNION ALL SELECT 1 FROM json_each(active_scopes) WHERE value LIKE 'integration:'||NEW.integration_id||':%');
  DELETE FROM native_oauth_issuances WHERE tenant_id=NEW.tenant_id AND EXISTS(
    SELECT 1 FROM json_each(selected_scopes) WHERE value LIKE 'integration:'||NEW.integration_id||':%'
    UNION ALL SELECT 1 FROM json_each(credential_scopes) WHERE value LIKE 'integration:'||NEW.integration_id||':%');
  UPDATE vm_permission_grants SET
    scopes=(SELECT json_group_array(value) FROM json_each(scopes) WHERE value NOT LIKE 'integration:'||NEW.integration_id||':%'),
    revoked_at=iif(provider_id=NEW.integration_id,coalesce(revoked_at,CAST(unixepoch('subsec')*1000 AS INTEGER)),revoked_at),
    cleaned_at=iif(provider_id=NEW.integration_id AND provider_kind='fly',CAST(unixepoch('subsec')*1000 AS INTEGER),cleaned_at),
    revision=revision+1,updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER),updated_by='system:integration-removed'
  WHERE tenant_id=NEW.tenant_id AND ((provider_id=NEW.integration_id AND revoked_at IS NULL) OR EXISTS(
    SELECT 1 FROM json_each(scopes) WHERE value LIKE 'integration:'||NEW.integration_id||':%'));
  UPDATE portable_grants SET scopes=(SELECT json_group_array(value) FROM json_each(scopes)
    WHERE value NOT LIKE 'integration:'||NEW.integration_id||':%')
  WHERE tenant_id=NEW.tenant_id AND EXISTS(SELECT 1 FROM json_each(scopes) WHERE value LIKE 'integration:'||NEW.integration_id||':%');
  DELETE FROM team_permission_defaults WHERE tenant_id=NEW.tenant_id AND scope='integration:'||NEW.integration_id;
END;

CREATE TRIGGER agent_integration_remove_access AFTER UPDATE OF epoch ON agent_integrations
WHEN NEW.available=0 AND NEW.epoch>OLD.epoch
BEGIN
  INSERT INTO integration_removed VALUES(NEW.tenant_id,NEW.id);
END;

CREATE TRIGGER removal_revision_oauth_installations_insert AFTER INSERT ON oauth_installations
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TRIGGER removal_revision_oauth_installations_update AFTER UPDATE OF selected_scopes,active_scopes,revoked_at,display_name ON oauth_installations
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TRIGGER removal_revision_native_oauth_issuances_insert AFTER INSERT ON native_oauth_issuances
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TRIGGER removal_revision_native_oauth_issuances_delete AFTER DELETE ON native_oauth_issuances
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(OLD.tenant_id);
END;

CREATE TRIGGER removal_revision_event_definitions_insert AFTER INSERT ON event_definitions
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TRIGGER removal_revision_event_definitions_update AFTER UPDATE OF current_revision,name ON event_definitions
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TRIGGER removal_revision_event_definitions_delete AFTER DELETE ON event_definitions
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(OLD.tenant_id);
END;

CREATE TRIGGER removal_revision_triggers_insert AFTER INSERT ON triggers
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TRIGGER removal_revision_triggers_update AFTER UPDATE OF revision,enabled,event_definition_id ON triggers
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TRIGGER removal_revision_triggers_delete AFTER DELETE ON triggers
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(OLD.tenant_id);
END;

CREATE TRIGGER removal_revision_vm_permission_grants_insert AFTER INSERT ON vm_permission_grants
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TRIGGER removal_revision_vm_permission_grants_update AFTER UPDATE OF scopes,revoked_at ON vm_permission_grants
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TRIGGER removal_revision_portable_grants_insert AFTER INSERT ON portable_grants
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TRIGGER removal_revision_portable_grants_update AFTER UPDATE OF scopes,revoked_at ON portable_grants
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TRIGGER removal_revision_agent_integrations_update AFTER UPDATE OF epoch,policy,revision ON agent_integrations
BEGIN
  INSERT INTO bump_integration_removal_revision VALUES(NEW.tenant_id);
END;

CREATE TABLE integration_removal_claims (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  PRIMARY KEY (tenant_id,id)
) STRICT;
