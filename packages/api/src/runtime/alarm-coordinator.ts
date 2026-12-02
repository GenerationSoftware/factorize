import { processAgentEvents, wakeDueAgentRuns } from "../agents/application/agents-service";
import { nextD1GitHubDelay,processD1GitHubVerifications } from "../triggers/application/d1-webhook-service";
import { d1DeliveryBatchSize,dispatchD1McpEvents } from "../subscriptions/application/d1-subscription-delivery";
import { nextD1DeliveryDelay } from "../subscriptions/storage/d1-delivery-leases";
import { nextD1ScheduleDelay, processD1Schedules } from "../triggers/application/d1-automation-scheduler";
import { processProxyOperation } from "../proxy/application/proxy-operations";
import { DurableObject } from "cloudflare:workers";
import { AutomationScheduler } from "../triggers/application/automation-scheduler";
import { databaseFor } from "../postgres/database";
import { cleanupAgentResponses } from "../proxy/application/agent-api";
import { maintainProxyOperations } from "../proxy/application/proxy-operations";
import type { Env } from "../types";
import { dispatchMcpEvents, mcpEventDispatchBatchSize, nextMcpDeliveryDelay } from "../subscriptions/application/mcp-event-subscriptions";

/** Wakes provider and schedule Triggers and maintains bounded proxy records. */
export class AlarmCoordinator extends DurableObject<Env> {
  protected eventEnv(): Env { return this.env; }
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/operation") {
      let input: any; try { input = await request.json(); } catch { return new Response("Invalid operation", { status: 400 }); }
      const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
      if (!uuid.test(input?.tenantId) || !uuid.test(input?.operationId)) return new Response("Invalid operation", { status: 400 });
      const current = await this.ctx.storage.get<{ tenantId: string; operationId: string }>("operation");
      if (current && (current.tenantId !== input.tenantId || current.operationId !== input.operationId)) return new Response("Operation identity conflict", { status: 409 });
      await this.ctx.storage.put("operation", { tenantId: input.tenantId, operationId: input.operationId });
      if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 100);
      return Response.json({ scheduled: true });
    }
    if (request.method === "POST" && path === "/mcp-events") {
      await this.schedule(100);
      return Response.json({ scheduled: true });
    }
    if (request.method !== "POST" || path !== "/wake") return new Response("Not found", { status: 404 });
    await this.schedule(this.env.DB ? await nextD1ScheduleDelay(this.env.DB) : undefined);
    return Response.json({ scheduled: true });
  }
  async alarm(): Promise<void> {
    const operation = await this.ctx.storage.get<{ tenantId: string; operationId: string }>("operation");
    if (operation) {
      await processProxyOperation(this.eventEnv(), operation.tenantId, operation.operationId);
      return;
    }
    if (this.env.DB) {
      let delay = 60_000;
      try {
        const github = await processD1GitHubVerifications(this.env.DB,this.eventEnv());
        const schedules = await processD1Schedules(this.env.DB,new Date(),this.eventEnv());
        await processAgentEvents(this.eventEnv());
        await wakeDueAgentRuns(this.eventEnv());
        const delivered = await dispatchD1McpEvents(this.env.DB,this.eventEnv());
        await maintainProxyOperations(this.env);
        await cleanupAgentResponses(this.env);
        delay = github || schedules || delivered===d1DeliveryBatchSize ? 100 :
          Math.min(await nextD1ScheduleDelay(this.env.DB),await nextD1DeliveryDelay(this.env.DB),await nextD1GitHubDelay(this.env.DB));
      } finally {
        await this.schedule(delay);
      }
      return;
    }
    let backlog = false;
    try {
      try {
        await new AutomationScheduler(databaseFor(this.env), this.eventEnv()).process();
        await maintainProxyOperations(this.env);
        await cleanupAgentResponses(this.env);
      } finally {
        backlog = await dispatchMcpEvents(this.eventEnv()) === mcpEventDispatchBatchSize;
      }
    } finally {
      const delay = backlog ? 100 : await nextMcpDeliveryDelay(this.eventEnv()).catch(() => 60_000);
      await this.schedule(Math.min(60_000, delay));
    }
  }
  private async schedule(delay = 60_000) {
    const current = await this.ctx.storage.getAlarm(), desired = Date.now() + delay;
    if (current === null || current > desired) await this.ctx.storage.setAlarm(desired);
  }
}
