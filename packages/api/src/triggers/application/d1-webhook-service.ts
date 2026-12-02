import { EnrichmentBudget } from "../../events/application/event-enrichment";
import { githubInstallations } from "../../credentials/storage/d1-github-installations";
import { githubHeaders, installationToken } from "../../integrations/providers/github";
import { fetchWithoutRedirects } from "../../transport/http/fetch-without-redirects";
import { equalHmac } from "../../crypto";
import { providerConnections } from "../../credentials/storage/d1-provider-connections";
import { recordD1MatchedEvent } from "../../events/storage/d1-event-match";
import { clickUpJson,matchingClickUpTask } from "../../integrations/providers/clickup";
import { wakeMcpDeliveries } from "../../subscriptions/application/wake-delivery";
import type { Env } from "../../types";
import { adaptWebhook,type WebhookEventConfig } from "../domain/webhook-trigger";
import { evaluateWebhookConditions } from "../domain/webhook-conditions";

type Provider = "linear" | "clickup" | "github";
type Candidate = { id:string;revision:number;source_id:string;config:string };

export class D1WebhookService {
  private enrichmentBudget=new EnrichmentBudget();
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

  async github(event:Record<string,unknown>,delivery:string,type:string) {
    await this.invoke("github",delivery,event,type,String(event.action || "unknown"));
  }

  private async invoke(provider:Provider,delivery:string,
    event:Record<string,unknown> | ((config:WebhookEventConfig)=>Record<string,unknown>),type:string,action:string) {
    const saved = await this.db.prepare(`INSERT INTO webhook_deliveries
      (tenant_id,id,provider,delivery_id,event_type,event_action,outcome,detail,received_at)
      VALUES (?1,?2,?3,?4,?5,?6,'received','Delivery received; processing is in progress.',?7)
      ON CONFLICT(tenant_id,provider,delivery_id) DO UPDATE SET delivery_id=excluded.delivery_id RETURNING id`)
      .bind(this.tenant,crypto.randomUUID(),provider,delivery,type.slice(0,160),action.slice(0,160),Date.now()).first<string>("id");
    if (!saved) return;
    const {results} = await this.db.prepare(`SELECT t.id,t.revision,source.value->>'id' AS source_id,source.value->'config' AS config
      FROM triggers t,json_each(t.sources) source WHERE t.tenant_id=?1 AND t.enabled=1
      AND source.value->>'enabled'=1 AND source.value->>'kind'='webhook' AND source.value->>'$.config.provider'=?2`)
      .bind(this.tenant,provider).all<Candidate>();
    for (const candidate of results) {
      const config:WebhookEventConfig = JSON.parse(candidate.config);
      const payload = typeof event==="function" ? event(config) : event;
      const match = adaptWebhook(config,provider,delivery,payload,type);
      if (!match) {
        await this.record(saved,candidate.id,"ignored","Webhook did not match this Trigger.");
        continue;
      }
      if (provider==="github" && type==="pull_request" && action==="dequeued") {
        if (await this.queueGitHubVerification(saved,candidate,payload)) await this.record(saved,candidate.id,"candidate","Candidate received; waiting for GitHub mergeability verification.");
        continue;
      }
      const evaluated = await evaluateWebhookConditions(config.conditions,match.payload);
      if (evaluated.decision!=="match") {
        await this.record(saved,candidate.id,evaluated.decision==="error"?"conditions_error":"excluded",
          evaluated.decision==="error"?"Webhook conditions failed; no occurrence was recorded.":"Webhook conditions did not match; no occurrence was recorded.");
        continue;
      }
      const result = await recordD1MatchedEvent(this.db,{
        tenantId:this.tenant,triggerId:candidate.id,triggerRevision:candidate.revision,
        sourceIdentity:`${provider}:${candidate.source_id}`,deduplicationKey:match.deduplicationKey,evidence:match.payload,
      },this.env,this.enrichmentBudget);
      await this.record(saved,candidate.id,result.duplicate?"duplicate":result.outcome==="matched"?"accepted":result.outcome,
        result.duplicate?"Webhook was already evaluated.":result.outcome==="matched"?"Event occurrence recorded.":"Event enrichment did not produce an occurrence.");
    }
    await this.db.prepare(`UPDATE webhook_deliveries SET outcome='ignored',detail='Delivery did not match an enabled event.'
      WHERE tenant_id=?1 AND id=?2 AND outcome='received'`).bind(this.tenant,saved).run();
    await wakeMcpDeliveries(this.env).catch(()=>{});
  }

  private async queueGitHubVerification(delivery:string,candidate:Candidate,event:Record<string,unknown>) {
    const item = event as {installation?:{id?:number};repository?:{owner?:{login?:string};name?:string};
      pull_request?:{number?:number;state?:string;base?:{ref?:string}}};
    const pull = item.pull_request, installation = item.installation?.id;
    if (!Number.isSafeInteger(installation) || !Number.isSafeInteger(pull?.number) || pull?.state!=="open" ||
        pull?.base?.ref!=="main" || !item.repository?.owner?.login || !item.repository.name) return false;
    const saved = await this.db.prepare(`INSERT INTO github_pending_verifications
      (tenant_id,id,delivery_id,trigger_id,trigger_revision,source_id,installation_id,payload,next_attempt_at)
      VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
      ON CONFLICT(tenant_id,delivery_id,trigger_id,source_id) DO NOTHING RETURNING id`)
      .bind(this.tenant,crypto.randomUUID(),delivery,candidate.id,candidate.revision,candidate.source_id,installation,
        JSON.stringify(event),Date.now()).first();
    return !!saved;
  }

  async verifyGitHub(row: Verification) {
    const finish = async (outcome:string,detail:string) => {
      await this.db.batch([
        this.db.prepare(`INSERT INTO webhook_delivery_events(tenant_id,id,delivery_id,trigger_id,outcome,detail,created_at)
          SELECT tenant_id,?4,delivery_id,trigger_id,?5,?6,?7 FROM github_pending_verifications
          WHERE (tenant_id,id,claim)=(?1,?2,?3)`)
          .bind(this.tenant,row.id,row.claim,crypto.randomUUID(),outcome,detail,Date.now()),
        this.db.prepare(`UPDATE webhook_deliveries SET outcome=?4,detail=?5 WHERE tenant_id=?1 AND id=(
          SELECT delivery_id FROM github_pending_verifications WHERE (tenant_id,id,claim)=(?1,?2,?3))`)
          .bind(this.tenant,row.id,row.claim,outcome,detail),
        this.db.prepare("DELETE FROM github_pending_verifications WHERE (tenant_id,id,claim)=(?1,?2,?3)")
          .bind(this.tenant,row.id,row.claim),
      ]);
    };
    const retry = async () => {
      if (row.attempts>=8) return finish("verification_failed","GitHub mergeability could not be verified.");
      await this.db.prepare(`UPDATE github_pending_verifications SET next_attempt_at=?4,claim=NULL
        WHERE (tenant_id,id,claim)=(?1,?2,?3)`)
        .bind(this.tenant,row.id,row.claim,Date.now()+Math.min(60_000,5000*row.attempts)).run();
    };
    const candidate = await this.db.prepare(`SELECT source.value->'config' AS config,d.delivery_id
      FROM triggers t,json_each(t.sources) source JOIN webhook_deliveries d ON (d.tenant_id,d.id)=(t.tenant_id,?5)
      WHERE (t.tenant_id,t.id,t.revision)=(?1,?2,?3) AND t.enabled=1 AND source.value->>'id'=?4 AND source.value->>'enabled'=1`)
      .bind(this.tenant,row.trigger_id,row.trigger_revision,row.source_id,row.delivery_id)
      .first<{config:string;delivery_id:string}>();
    if (!candidate) return finish("disabled","Event or Trigger changed before verification.");
    if ((await githubInstallations(this.env,this.tenant).installation(row.installation_id))?.state!=="active") {
      return finish("verification_failed","GitHub installation is disconnected.");
    }
    try {
      const original = JSON.parse(row.payload);
      const {owner,name} = original.repository;
      const number = original.pull_request.number;
      const token = await installationToken(this.env,row.installation_id);
      const response = await fetchWithoutRedirects(`https://api.github.com/repos/${encodeURIComponent(owner.login)}/${encodeURIComponent(name)}/pulls/${number}`,
        {headers:githubHeaders(token)});
      if (!response.ok) return retry();
      const pull = await response.json() as {state?:string;base?:{ref?:string};mergeable?:boolean;mergeable_state?:string};
      if (pull.state!=="open" || pull.base?.ref!=="main" || pull.mergeable===true) return finish("ignored","The pull request no longer requires conflict handling.");
      if (pull.mergeable!==false) return retry();
      const config:WebhookEventConfig = JSON.parse(candidate.config);
      const match = adaptWebhook(config,"github",candidate.delivery_id,original,"pull_request");
      if (!match) return finish("ignored","Verified pull request no longer matches the Trigger.");
      const evidence = {...match.payload,pull_request:{...original.pull_request,mergeable:false,mergeable_state:pull.mergeable_state}};
      const condition = await evaluateWebhookConditions(config.conditions,evidence);
      if (condition.decision!=="match") return finish(condition.decision==="error"?"conditions_error":"excluded","Webhook conditions did not permit an occurrence.");
      const result = await recordD1MatchedEvent(this.db,{
        tenantId:this.tenant,triggerId:row.trigger_id,triggerRevision:row.trigger_revision,
        sourceIdentity:`github:${row.source_id}`,deduplicationKey:match.deduplicationKey,evidence,
      },this.env,this.enrichmentBudget);
      await finish(result.duplicate?"duplicate":result.outcome==="matched"?"accepted":result.outcome,
        result.duplicate?"Verified delivery was already evaluated.":result.outcome==="matched"?"Verified Event occurrence recorded.":"Event enrichment did not produce an occurrence.");
    } catch {
      await retry();
    }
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

type Verification = {
  tenant_id:string;id:string;delivery_id:string;trigger_id:string;trigger_revision:number;source_id:string;
  installation_id:number;payload:string;attempts:number;claim:string;
};
export async function processD1GitHubVerifications(db:D1Database,env:Env) {
  let count=0;
  for (;count<10;count++) {
    const now=Date.now();
    const row = await db.prepare(`UPDATE github_pending_verifications SET claim=?2,next_attempt_at=?3,attempts=attempts+1
      WHERE (tenant_id,id)=(SELECT tenant_id,id FROM github_pending_verifications WHERE next_attempt_at<=?1
        ORDER BY next_attempt_at,tenant_id,id LIMIT 1) RETURNING *`)
      .bind(now,crypto.randomUUID(),now+60_000).first<Verification>();
    if (!row) break;
    await new D1WebhookService(db,env,row.tenant_id).verifyGitHub(row);
  }
  return count===10;
}

export async function nextD1GitHubDelay(db:D1Database) {
  const due = await db.prepare("SELECT min(next_attempt_at) AS due FROM github_pending_verifications").first<number>("due");
  return due===null ? 60_000 : Math.max(100,Math.min(60_000,due-Date.now()));
}
