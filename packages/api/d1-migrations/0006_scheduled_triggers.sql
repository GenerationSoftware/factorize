CREATE TABLE trigger_schedules (
  tenant_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  next_run_at INTEGER NOT NULL,
  retry_at INTEGER,
  PRIMARY KEY (tenant_id, trigger_id, source_id),
  FOREIGN KEY (tenant_id, trigger_id) REFERENCES triggers(tenant_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX trigger_schedules_due ON trigger_schedules(next_run_at,tenant_id,trigger_id,source_id);

CREATE TRIGGER trigger_insert_schedules AFTER INSERT ON triggers
BEGIN
  INSERT INTO trigger_schedules(tenant_id,trigger_id,source_id,cron,timezone,next_run_at)
  SELECT NEW.tenant_id,NEW.id,source.value->>'id',source.value->>'$.config.cron',
    source.value->>'$.config.timezone',source.value->>'nextRunAt'
  FROM json_each(NEW.sources) source
  WHERE source.value->>'kind'='schedule' AND source.value->>'enabled'=1;
END;

CREATE TRIGGER trigger_update_schedules AFTER UPDATE OF sources ON triggers
BEGIN
  DELETE FROM trigger_schedules WHERE tenant_id=NEW.tenant_id AND trigger_id=NEW.id AND NOT EXISTS (
    SELECT 1 FROM json_each(NEW.sources) source WHERE source.value->>'kind'='schedule'
      AND source.value->>'enabled'=1 AND source.value->>'id'=trigger_schedules.source_id
  );
  INSERT INTO trigger_schedules(tenant_id,trigger_id,source_id,cron,timezone,next_run_at)
  SELECT NEW.tenant_id,NEW.id,source.value->>'id',source.value->>'$.config.cron',
    source.value->>'$.config.timezone',source.value->>'nextRunAt'
  FROM json_each(NEW.sources) source
  WHERE source.value->>'kind'='schedule' AND source.value->>'enabled'=1
  ON CONFLICT(tenant_id,trigger_id,source_id) DO UPDATE
    SET cron=excluded.cron,timezone=excluded.timezone,next_run_at=excluded.next_run_at,retry_at=NULL
    WHERE (trigger_schedules.cron,trigger_schedules.timezone)<>(excluded.cron,excluded.timezone);
END;
