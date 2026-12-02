import type { Env } from "../../types";
import { EnrichmentBudget } from "../../events/application/event-enrichment";
import { recordD1MatchedEvent } from "../../events/storage/d1-event-match";
import { catchUpOccurrence } from "../domain/schedule";

type DueSchedule = {
  tenant_id: string;
  trigger_id: string;
  source_id: string;
  revision: number;
  cron: string;
  timezone: string;
  next_run_at: number;
};

const batchSize = 50;

export async function processD1Schedules(db: D1Database, now = new Date(), env?:Env) {
  const { results } = await db.prepare(`SELECT s.*,t.revision
    FROM trigger_schedules s JOIN triggers t ON (t.tenant_id,t.id)=(s.tenant_id,s.trigger_id)
    WHERE s.next_run_at<=?1 AND (s.retry_at IS NULL OR s.retry_at<=?1) AND t.enabled=1 ORDER BY s.next_run_at,s.tenant_id,s.trigger_id,s.source_id LIMIT ?2`)
    .bind(now.getTime(),batchSize).all<DueSchedule>();

  let failed = false;
  const enrichmentBudget=new EnrichmentBudget();
  for (const schedule of results) {
    try {
      const occurrence = catchUpOccurrence(schedule,new Date(schedule.next_run_at),now);
      if (!occurrence) continue;
      const occurredAt = occurrence.occurredAt.toISOString();
      // A crash before advancing the cursor retries the same idempotency key.
      await recordD1MatchedEvent(db, {
        tenantId: schedule.tenant_id, triggerId: schedule.trigger_id, triggerRevision: schedule.revision,
        sourceIdentity: `schedule:${schedule.source_id}`, deduplicationKey: occurredAt, occurredAt,
        evidence: { occurredAt, timezone: schedule.timezone },
      },env,enrichmentBudget);
      await db.prepare(`UPDATE trigger_schedules SET next_run_at=?5,retry_at=NULL
        WHERE (tenant_id,trigger_id,source_id,next_run_at)=(?1,?2,?3,?4)
          AND EXISTS (SELECT 1 FROM triggers WHERE tenant_id=?1 AND id=?2 AND revision=?6 AND enabled=1)`)
        .bind(schedule.tenant_id,schedule.trigger_id,schedule.source_id,schedule.next_run_at,occurrence.nextRunAt.getTime(),schedule.revision).run();
    } catch {
      failed = true;
      console.error("factorize.d1_schedule_failed");
      await db.prepare(`UPDATE trigger_schedules SET retry_at=?5
        WHERE (tenant_id,trigger_id,source_id,next_run_at)=(?1,?2,?3,?4)
          AND EXISTS (SELECT 1 FROM triggers WHERE tenant_id=?1 AND id=?2 AND revision=?6)`)
        .bind(schedule.tenant_id,schedule.trigger_id,schedule.source_id,schedule.next_run_at,now.getTime()+60_000,schedule.revision).run();
    }
  }
  return results.length === batchSize && !failed;
}

export async function nextD1ScheduleDelay(db: D1Database, now = Date.now()) {
  const dueAt = await db.prepare(`SELECT min(max(s.next_run_at,COALESCE(s.retry_at,s.next_run_at))) AS due_at FROM trigger_schedules s JOIN triggers t
    ON (t.tenant_id,t.id)=(s.tenant_id,s.trigger_id) WHERE t.enabled=1`).first<number>("due_at");
  return dueAt === null ? 60_000 : Math.min(60_000,Math.max(100,dueAt-now));
}
