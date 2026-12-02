CREATE TABLE agent_roles (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  grants TEXT NOT NULL CHECK (json_valid(grants)),
  revision INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE agent_connections (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  encrypted_key TEXT NOT NULL,
  pricing TEXT CHECK (pricing IS NULL OR json_valid(pricing)),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE agent_definitions (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  config TEXT NOT NULL CHECK (json_valid(config)),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE agent_runs (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  parent_run_id TEXT,
  launch_key TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  state TEXT NOT NULL CHECK (json_valid(state)),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  wake_at INTEGER,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, agent_id, launch_key),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agent_definitions(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, parent_run_id) REFERENCES agent_runs(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX agent_runs_children ON agent_runs (tenant_id,parent_run_id) WHERE parent_run_id IS NOT NULL;
CREATE INDEX agent_runs_history ON agent_runs (tenant_id, created_at DESC, id DESC);
CREATE INDEX agent_runs_due ON agent_runs (wake_at) WHERE wake_at IS NOT NULL;

CREATE TABLE agent_event_launches (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (json_valid(actor)),
  PRIMARY KEY (tenant_id, agent_id, event_id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES event_definitions(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agent_definitions(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE agent_event_outbox (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  occurrence_id TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (json_valid(actor)),
  input TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, agent_id, occurrence_id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agent_definitions(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX agent_event_outbox_due ON agent_event_outbox (due_at);

CREATE TRIGGER event_occurrence_enqueue_agent AFTER INSERT ON event_occurrences BEGIN
  INSERT INTO agent_event_outbox (tenant_id,agent_id,occurrence_id,actor,input,due_at)
    SELECT launch.tenant_id,launch.agent_id,NEW.id,launch.actor,
      json_object('occurrenceId',NEW.id,'eventId',NEW.definition_id,'payload',json(NEW.payload)),NEW.created_at
    FROM agent_event_launches launch JOIN agent_definitions def ON (def.tenant_id,def.id)=(launch.tenant_id,launch.agent_id)
    WHERE (launch.tenant_id,launch.event_id)=(NEW.tenant_id,NEW.definition_id) AND def.archived_at IS NULL
    ON CONFLICT(tenant_id,agent_id,occurrence_id) DO NOTHING;
END;

CREATE TABLE agent_trace_destinations (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  space_id TEXT NOT NULL,
  project TEXT NOT NULL,
  encrypted_key TEXT NOT NULL
);
