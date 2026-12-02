CREATE TABLE agent_integrations (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('bearer','github','linear','fly','exe','amp','clickup','x','cloudflare','hetzner','model')),
  credential_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  available INTEGER NOT NULL CHECK (available IN (0,1)),
  policy TEXT NOT NULL DEFAULT 'requestable' CHECK (policy IN ('baseline','requestable','disabled')),
  epoch INTEGER NOT NULL DEFAULT 1,
  operation_epoch INTEGER NOT NULL DEFAULT 1 CHECK (operation_epoch>=epoch),
  revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,kind,credential_id)
) STRICT;

CREATE VIEW agent_integration_change
  (tenant_id,kind,credential_id,name,description,available,revoke,fence) AS
  SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL WHERE 0;

CREATE TRIGGER agent_integration_apply INSTEAD OF INSERT ON agent_integration_change
WHEN EXISTS (SELECT 1 FROM tenants WHERE id=NEW.tenant_id)
BEGIN
  INSERT INTO agent_integrations (tenant_id,id,kind,credential_id,name,description,available)
  VALUES (NEW.tenant_id,lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||
    '-8'||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6))),NEW.kind,NEW.credential_id,NEW.name,NEW.description,NEW.available)
  ON CONFLICT (tenant_id,kind,credential_id) DO UPDATE SET
    name=excluded.name,description=excluded.description,available=excluded.available,
    epoch=agent_integrations.epoch+NEW.revoke,revision=agent_integrations.revision+1,
    operation_epoch=agent_integrations.operation_epoch +
      (NEW.fence OR NEW.revoke OR (agent_integrations.available AND NOT excluded.available));
END;

CREATE VIEW agent_provider_credentials AS
SELECT tenant_id,kind AS storage_key,
  CASE WHEN instr(kind,':')=0 THEN kind ELSE substr(kind,1,instr(kind,':')-1) END AS kind,
  CASE WHEN instr(kind,':')=0 THEN kind ELSE substr(kind,instr(kind,':')+1) END AS credential_id,
  CASE
    WHEN kind='linear' THEN 'Linear'
    WHEN kind='clickup' THEN 'ClickUp'
    WHEN kind='fly' THEN 'Fly.io'
    WHEN kind='hetzner' THEN 'Hetzner Cloud'
    WHEN kind LIKE 'exe:%' THEN 'exe.dev · '||substr(kind,5)
    ELSE 'Amp · '||substr(kind,5)
  END AS name,
  CASE
    WHEN kind='linear' THEN 'Linear GraphQL API'
    WHEN kind='clickup' THEN 'ClickUp API'
    WHEN kind='fly' THEN 'Fly Machines API'
    WHEN kind='hetzner' THEN 'Hetzner Cloud API'
    WHEN kind LIKE 'exe:%' THEN 'exe.dev account API'
    ELSE 'Amp project API'
  END AS description
FROM provider_connections
WHERE kind IN ('linear','clickup','fly','hetzner') OR kind LIKE 'exe:%' OR kind LIKE 'amp:%';

CREATE TRIGGER agent_provider_insert AFTER INSERT ON provider_connections
BEGIN
  INSERT INTO agent_integration_change
    SELECT tenant_id,kind,credential_id,name,description,1,0,0 FROM agent_provider_credentials
    WHERE tenant_id=NEW.tenant_id AND storage_key=NEW.kind;
END;

CREATE TRIGGER agent_provider_update AFTER UPDATE OF encrypted_value ON provider_connections
WHEN NEW.encrypted_value<>OLD.encrypted_value AND NEW.kind IN ('hetzner','fly')
BEGIN
  INSERT INTO agent_integration_change
    SELECT tenant_id,kind,credential_id,name,description,1,NEW.kind='hetzner',1 FROM agent_provider_credentials
    WHERE tenant_id=NEW.tenant_id AND storage_key=NEW.kind;
END;

CREATE TRIGGER agent_provider_delete BEFORE DELETE ON provider_connections
BEGIN
  INSERT INTO agent_integration_change
    SELECT tenant_id,kind,credential_id,name,description,0,1,0 FROM agent_provider_credentials
    WHERE tenant_id=OLD.tenant_id AND storage_key=OLD.kind;
END;

CREATE TRIGGER agent_github_insert AFTER INSERT ON github_installations
BEGIN
  INSERT INTO agent_integration_change VALUES
    (NEW.tenant_id,'github',cast(NEW.installation_id AS TEXT),NEW.account_login,'GitHub API',NEW.state='active',0,0);
END;

CREATE TRIGGER agent_github_update AFTER UPDATE OF state,account_login ON github_installations
WHEN NEW.state<>OLD.state OR NEW.account_login<>OLD.account_login
BEGIN
  INSERT INTO agent_integration_change VALUES
    (NEW.tenant_id,'github',cast(NEW.installation_id AS TEXT),NEW.account_login,'GitHub API',NEW.state='active',0,0);
END;

CREATE TRIGGER agent_github_delete AFTER DELETE ON github_installations
BEGIN
  INSERT INTO agent_integration_change VALUES
    (OLD.tenant_id,'github',cast(OLD.installation_id AS TEXT),OLD.account_login,'GitHub API',0,1,0);
END;

CREATE TRIGGER agent_bearer_change AFTER INSERT ON bearer_changes
BEGIN
  INSERT INTO agent_integration_change VALUES
    (NEW.tenant_id,'bearer',NEW.id,NEW.name,NEW.description,NEW.encrypted_payload IS NOT NULL,NEW.encrypted_payload IS NULL,0);
END;

CREATE TRIGGER agent_x_insert AFTER INSERT ON x_connections
BEGIN
  INSERT INTO agent_integration_change VALUES
    (NEW.tenant_id,'x',NEW.id,'X · '||NEW.name,'X API v2',NEW.status='connected',0,0);
END;

CREATE TRIGGER agent_x_update AFTER UPDATE OF status,credential_version ON x_connections
WHEN NEW.status<>OLD.status OR NEW.credential_version<>OLD.credential_version
BEGIN
  INSERT INTO agent_integration_change VALUES
    (NEW.tenant_id,'x',NEW.id,'X · '||NEW.name,'X API v2',NEW.status='connected',NEW.status='revoked',0);
END;

CREATE TRIGGER agent_cloudflare_insert AFTER INSERT ON cloudflare_connections
BEGIN
  INSERT INTO agent_integration_change VALUES
    (NEW.tenant_id,'cloudflare',NEW.id,NEW.name,'Cloudflare REST API',NEW.account_id IS NULL AND NEW.encrypted_credentials IS NOT NULL,0,0);
END;

CREATE TRIGGER agent_cloudflare_update AFTER UPDATE OF encrypted_credentials ON cloudflare_connections
WHEN (NEW.encrypted_credentials IS NULL)<>(OLD.encrypted_credentials IS NULL)
  OR (NEW.refresh_claim IS NULL AND OLD.refresh_claim IS NULL AND NEW.encrypted_credentials<>OLD.encrypted_credentials)
BEGIN
  INSERT INTO agent_integration_change VALUES
    (NEW.tenant_id,'cloudflare',NEW.id,NEW.name,'Cloudflare REST API',NEW.account_id IS NULL AND NEW.encrypted_credentials IS NOT NULL,
      NEW.encrypted_credentials IS NULL,NEW.encrypted_credentials IS NOT NULL);
END;

INSERT INTO agent_integration_change
  SELECT tenant_id,kind,credential_id,name,description,1,0,0 FROM agent_provider_credentials;
INSERT INTO agent_integration_change
  SELECT tenant_id,'github',cast(installation_id AS TEXT),account_login,'GitHub API',state='active',0,0 FROM github_installations;
INSERT INTO agent_integration_change
  SELECT tenant_id,'bearer',id,name,description,encrypted_payload IS NOT NULL,0,0 FROM bearer_connections;
INSERT INTO agent_integration_change
  SELECT tenant_id,'x',id,'X · '||name,'X API v2',status='connected',0,0 FROM x_connections;
INSERT INTO agent_integration_change
  SELECT tenant_id,'cloudflare',id,name,'Cloudflare REST API',account_id IS NULL AND encrypted_credentials IS NOT NULL,0,0 FROM cloudflare_connections;
