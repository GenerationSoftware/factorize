import { equalHmac } from "../../crypto";
import { providerConnections } from "../../credentials/storage/d1-provider-connections";
import { recordD1MatchedEvent } from "../../events/storage/d1-event-match";
import { clickUpJson,matchingClickUpTask } from "../../integrations/providers/clickup";
import { wakeMcpDeliveries } from "../../subscriptions/application/wake-delivery";
import type { Env } from "../../types";
import { adaptWebhook,type WebhookEventConfig } from "../domain/webhook-trigger";
import { evaluateWebhookConditions } from "../domain/webhook-conditions";

type Candidate = { id:string;revision:number;source_id:string;config:string };

export class D1WebhookService {
  constructor(private db:D1Database,private env:Env,private tenant:string) {}

  async linear(event:Record<string,unknown>,delivery:string) {
    await this.invoke("linear",delivery,event,String(event.type || "unknown"),String(event.action || "unknown"));
  }

  async clickup(raw:string,signature:string) {
    const saved = await providerConnections(this.env,this.tenant).get<{
      webhookId:string;webhookSecret:string;accessToken:string;
    }>("clickup");
    if (!saved || !signature || !await equalHmac(raw,signature,saved.webhookSecret)) return false;
    const incoming = JSON.parse(raw);
    if (!incoming.task_id || String(incoming.webhook_id)!==saved.webhookId) return true;
    const relevant = ["taskCreated","taskStatusUpdated","taskAssigneeUpdated","taskTagUpdated","taskMoved"].includes(String(incoming.event)) ||
      (incoming.event==="taskUpdated" && (incoming.history_items ?? []).some((item: {field:unknown})=>
        ["status","assignee","tags","list_id","creator"].includes(String(item.field))));
    if (!relevant) return true;
    const task = await clickUpJson(saved.accessToken,`/task/${encodeURIComponent(String(incoming.task_id))}`);
    const delivery = `clickup:${incoming.webhook_id}:${incoming.event}:${incoming.history_items?.[0]?.date ?? incoming.task_id}`;
    await this.invoke("clickup",delivery,config=>({...incoming,task,matches:matchingClickUpTask(task,String(config.listId),config.matchRules ?? [])}),
      String(incoming.event),"unknown");
    return true;
  }

  private async invoke(provider:"linear"|"clickup",delivery:string,
    event:Record<string,unknown> | ((config:WebhookEventConfig)=>Record<string,unknown>),type:string,action:string) {
    const saved = await this.db.prepare(`INSERT INTO webhook_deliveries
      (tenant_id,id,provider,delivery_id,event_type,event_action,outcome,detail,received_at)
      VALUES (?1,?2,?3,?4,?5,?6,'received','Delivery received; processing is in progress.',?7)
      ON CONFLICT(tenant_id,provider,delivery_id) DO UPDATE SET delivery_id=excluded.delivery_id RETURNING id`)
      .bind(this.tenant,crypto.randomUUID(),provider,delivery,type.slice(0,160),action.slice(0,160),Date.now()).first<string>("id");
    const {results} = await this.db.prepare(`SELECT t.id,t.revision,source.value->>'id' AS source_id,source.value->'config' AS config
      FROM triggers t,json_each(t.sources) source WHERE t.tenant_id=?1 AND t.enabled=1
      AND source.value->>'enabled'=1 AND source.value->>'kind'='webhook' AND source.value->>'$.config.provider'=?2`)
      .bind(this.tenant,provider).all<Candidate>();
    for (const candidate of results) {
      const config:WebhookEventConfig = JSON.parse(candidate.config);
      const payload = typeof event==="function" ? event(config) : event;
      const match = adaptWebhook(config,provider,delivery,payload,type);
      if (!match) {
        await this.record(saved!,candidate.id,"ignored","Webhook did not match this Trigger.");
        continue;
      }
      const evaluated = await evaluateWebhookConditions(config.conditions,match.payload);
      if (evaluated.decision!=="match") {
        await this.record(saved!,candidate.id,evaluated.decision==="error"?"conditions_error":"excluded",
          evaluated.decision==="error"?"Webhook conditions failed; no occurrence was recorded.":"Webhook conditions did not match; no occurrence was recorded.");
        continue;
      }
      const result = await recordD1MatchedEvent(this.db,{
        tenantId:this.tenant,triggerId:candidate.id,triggerRevision:candidate.revision,
        sourceIdentity:`${provider}:${candidate.source_id}`,deduplicationKey:match.deduplicationKey,evidence:match.payload,
      });
      await this.record(saved!,candidate.id,result.duplicate?"duplicate":"accepted",
        result.duplicate?"Webhook occurrence was already recorded.":"Event occurrence recorded.");
    }
    await this.db.prepare(`UPDATE webhook_deliveries SET outcome='ignored',detail='Delivery did not match an enabled event.'
      WHERE tenant_id=?1 AND id=?2 AND outcome='received'`).bind(this.tenant,saved).run();
    await wakeMcpDeliveries(this.env).catch(()=>{});
  }

  private async record(delivery:string,trigger:string,outcome:string,detail:string) {
    await this.db.batch([
      this.db.prepare(`INSERT INTO webhook_delivery_events(tenant_id,id,delivery_id,trigger_id,outcome,detail,created_at)
        VALUES (?1,?2,?3,?4,?5,?6,?7)`).bind(this.tenant,crypto.randomUUID(),delivery,trigger,outcome,detail,Date.now()),
      this.db.prepare("UPDATE webhook_deliveries SET outcome=?3,detail=?4 WHERE (tenant_id,id)=(?1,?2)")
        .bind(this.tenant,delivery,outcome,detail),
    ]);
  }
}
