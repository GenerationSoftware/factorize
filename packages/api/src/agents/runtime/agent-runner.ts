import { DurableObject } from "cloudflare:workers";
import { createRegistry, defineSignal, Harness, hook, ToolTask, type TaskId } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { PiHarness, skills } from "agents/harness/pi";
import { Lifecycle, type LifecycleJobContext } from "agents/lifecycle";
import { z } from "zod";
import { decrypt } from "../../crypto";
import { inspectD1OAuthGrant } from "../../access-control/storage/d1-oauth-installations";
import { D1OidcRepository } from "../../auth/storage/d1-oidc";
import { accessTokensFor } from "../../access-control/application/access-tokens";
import { D1NativeAccounts } from "../../auth/storage/d1-native-accounts";
import { D1AgentIntegrations } from "../../proxy/storage/d1-agent-integrations";
import { forwardWorkloadRequest } from "../../proxy/application/agent-api";
import type { Env } from "../../types";
import type { InputRequest, RunView } from "../api/contracts";
import { AgentsService, toRoleSnapshot, wakeAgentRun } from "../application/agents-service";
import { snapshotManifest } from "../application/skill-snapshot";
import { grantsDispatch } from "../application/workload-grants";
import { D1Agents, terminal, type AgentRun, type RunState } from "../storage/d1-agents";
import { exportAgentTrace } from "./arize";
import { agentModels, RunBudgetDenied } from "./model";

const identity = z.object({ tenantId: z.string().min(1).max(200), id: z.uuid() });
type Identity = z.infer<typeof identity>;
const inputSignal = defineSignal({ name: "factorize.input", version: 1, schema: obj({ action: str(), value: opt(str()) }) });
const actionInput = z.object({ connectionId: z.uuid(), method: z.enum(["GET","POST","PUT","PATCH","DELETE"]),
  path: z.string().regex(/^\/[a-zA-Z0-9/._~:@-]*(?:\?[^\r\n\\#]*)?$/).max(500).refine(path => !path.startsWith("//") && !path.split(/[/?]/).some(p => p === "." || p === "..")),
  body: z.string().max(16_000).optional() });
type Action = z.infer<typeof actionInput>;
const clock = () => new Date().toISOString();
const toolText = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], isError });
function preview(text: string) {
  const redacted = text.replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/-]{8,}|fzt_[A-Za-z0-9_-]{8,})\b/gi,"[redacted]");
  return { text: redacted.slice(0,4000), truncated: redacted.length > 4000 };
}
function deadline(run: AgentRun) {
  return Date.parse(run.state.task.createdAt) + run.snapshot.agent.maxDurationMs;
}
function status(state: RunState, next: RunState["task"]["status"], statusMessage: string) {
  return { ...state, task: { ...state.task, status: next, statusMessage, lastUpdatedAt: clock() } };
}
function approval(message: string, field?: string): InputRequest {
  return { method: "elicitation/create", params: { mode: "form", message,
    requestedSchema: { type: "object", properties: field ? { [field]: { type: "string", title: "Answer" } } : {}, ...(field ? { required: [field] } : {}) } } };
}

export class AgentRunner extends DurableObject<Env> {
  private readonly locator: Identity | undefined = (() => {
    const [tenantId,id] = this.ctx.id.name?.split("/") ?? [];
    const parsed = identity.safeParse({ tenantId,id });
    return parsed.success ? parsed.data : undefined;
  })();
  private exporting?: Promise<void>;
  private readonly harness = new PiHarness({ harness: async ({ storage, context, onWake }) => {
    const run = await this.record();
    if (!run) throw new Error("Agent run is unavailable");
    const connection = await this.store.connection(run.snapshot.agent.connectionId);
    if (!connection) throw new Error("Model connection is unavailable");
    const secret = await decrypt(connection.encrypted_key,this.env.CREDENTIAL_ENCRYPTION_KEY);
    const prices = connection.pricing ? JSON.parse(connection.pricing) as { inputUsdPerMillion: number; outputUsdPerMillion: number } : undefined;
    const gateway = connection.provider === "cloudflare_ai_gateway" ? {
      accountId: connection.accountId,gatewayId: connection.gatewayId,modelId: run.snapshot.agent.model,
    } : undefined;
    const models = await agentModels(secret,minimum => this.reserveTokens(minimum),async (message,reserved) => {
      // Prefer measured usage. Keep the reservation on a call with unknown usage.
      if (message.usage.totalTokens > 0) {
        this.ctx.storage.sql.exec("UPDATE agent_budget SET reserved=max(0,reserved-?1)+?2",reserved,message.usage.totalTokens);
      }
      await this.store.changeRun(this.locator!.id,({ state }) => {
        if (terminal(state)) return;
        const { usage } = state;
        const inputTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
        const outputTokens = message.usage.output;
        const costSource = prices ? "configured" : message.usage.cost.totalFromProvider ? "provider" : gateway ? undefined : "catalog";
        const cost = prices ? (inputTokens*prices.inputUsdPerMillion + outputTokens*prices.outputUsdPerMillion)/1_000_000 : message.usage.cost.total;
        const modelCalls = [...(state.modelCalls ?? []), { startedAt: message.timestamp,durationMs: message.durationMs ?? 0,
          inputTokens,outputTokens,failed: message.stopReason === "error" || message.stopReason === "aborted" }].slice(-50);
        return { ...state,modelCalls,usage: { inputTokens: usage.inputTokens + inputTokens,outputTokens: usage.outputTokens + outputTokens,
          costUsd: message.usage.totalTokens > 0 && costSource ? (usage.costUsd ?? 0) + cost : usage.costUsd,costSource } };
      });
    },gateway);
    const registry = createRegistry();
    registry.install(await skills([await snapshotManifest(run.snapshot.skills)]));
    registry.install({ name: "factorize", tools: [
      { name: "request_input", description: "Pause and ask the user one question. Use for clarification or confirmation.",
        replay: "safe", executionMode: "sequential", parameters: obj({ message: str() }),
        execute: async ({ message },api,ctx) => {
          const active = await this.active();
          const pending = await this.ask(String(api.taskId), api.taskId,approval(preview(message).text,"answer"));
          const answer = await api.readSignal(inputSignal,pending,ctx);
          if (!answer) return { kind: "sleep", signals: [inputSignal.key(pending)], until: deadline(active) };
          if (answer.kind === "expired") return toolText("The input request expired.",true);
          return toolText(answer.value.action === "accept" ? (answer.value.value ?? "Accepted") : "The user declined or cancelled the input.");
        } },
      { name: "request_api", description: "Call the exact method and path allowed for a configured integration. Writes require confirmation.",
        replay: "unsafe", executionMode: "sequential", parameters: obj({ connectionId: str(),method: str(),path: str(),body: opt(str()) }),
        execute: async (args) => {
          const action = actionInput.parse(args);
          return this.dispatch(action);
        } },
      ...(run.snapshot.agent.childAgents?.length && !run.snapshot.parentRunId ? [{
        name: "run_child_agent",description: `Run an allowed child Agent. Allowed IDs: ${run.snapshot.agent.childAgents.join(", ")}`,
        replay: "safe" as const,executionMode: "sequential" as const,parameters: obj({ agentId: str(),input: str() }),
        execute: async (args: unknown,api: { taskId: TaskId }) => {
          const input = z.object({ agentId: z.uuid(),input: z.string().max(16000) }).parse(args);
          const parent = await this.active();
          const deny = async () => { throw new Error("Child Agent launch uses the parent workload authority"); };
          const child = await new AgentsService(this.env,parent.snapshot.actor,deny,deny).launchChild(input.agentId,input.input,parent,String(api.taskId));
          if (child.status === "completed") return toolText(child.task.result?.content.map(item => item.text).join("\n") ?? "Child run completed.");
          if (child.status === "failed" || child.status === "cancelled") return toolText("The child Agent did not complete.",true);
          return { kind: "sleep" as const,until: Date.now()+2000 };
        },
      }] : []),
    ], hooks: [hook(ToolTask, { beforeTool: async (call,api,ctx) => {
      if (call.name !== "request_api") return;
      const parsed = actionInput.safeParse(call.arguments);
      if (!parsed.success) return { block: "Invalid integration request." };
      const action = parsed.data;
      const active = await this.active();
      await this.integration(action);
      if (action.method === "GET") return;
      const path = preview(action.path.split("?",1)[0]).text;
      const body = action.body === undefined ? undefined : preview(action.body);
      const description = `Allow ${action.method} ${path} on integration ${action.connectionId}?` +
        (body ? `\n\nRequest body preview:\n${body.text}${body.truncated ? "\n[Preview truncated]" : ""}` : "");
      const pending = await this.ask(String(api.taskId),api.taskId,approval(description));
      const answer = await api.readSignal(inputSignal,pending,ctx);
      if (!answer) return { sleep: { signals: [inputSignal.key(pending)], until: deadline(active) } };
      if (answer.kind !== "value" || answer.value.action !== "accept") return { block: "The request was not approved." };
    } })] });
    return Harness.open(storage,{ models,registry,onWake },context);
  } });
  readonly lifecycle = Lifecycle.install(this).use(this.harness);

  private get store() { return new D1Agents(this.env.DB!,this.locator!.tenantId); }
  async onStart() {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS agent_budget (reserved INTEGER NOT NULL)");
    this.ctx.storage.sql.exec("INSERT INTO agent_budget SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM agent_budget)");
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS agent_writes (intent TEXT PRIMARY KEY, outcome TEXT)");
  }
  async onRequest(request: Request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/wake" || !this.env.DB) return new Response(null,{ status: 404 });
    const parsed = identity.safeParse(await request.json());
    if (!parsed.success) return new Response(null,{ status: 400 });
    const { tenantId, id } = parsed.data;
    if (!this.locator || this.locator.tenantId !== tenantId || this.locator.id !== id) return new Response(null,{ status: 409 });
    await this.lifecycle.jobs.push({ id: "agent-state",fn: "refresh",time: Date.now() });
    return new Response(null,{ status: 202 });
  }
  async onJob({ job }: LifecycleJobContext) {
    if (job.fn !== "refresh") return;
    await this.reconcile();
    const run = await this.record();
    if (!run || terminal(run.state)) return;
    const next = run.state.task.status === "input_required" && !run.state.cancelRequested ? deadline(run) : Date.now()+500;
    return { rescheduleAt: next };
  }
  private record() { return this.locator && this.env.DB ? this.store.run(this.locator.id) : Promise.resolve(null); }
  private async active() {
    const run = await this.record();
    if (!run || terminal(run.state) || run.state.cancelRequested || deadline(run) <= Date.now()) throw new RunBudgetDenied("The run is no longer active.");
    const role = await this.store.role(run.snapshot.role.roleId);
    if (!role || role.archivedAt) throw new RunBudgetDenied("The workload role was revoked.");
    const actor = run.snapshot.actor;
    const owner = await new D1NativeAccounts(this.env.DB!,this.env).identity(actor.userId);
    if (!owner || owner.tenant_id !== run.tenantId || owner.session_version !== run.snapshot.actor.sessionVersion) throw new RunBudgetDenied("The launch principal is no longer active.");
    if (actor.authMethod === "oauth") {
      const allowed = actor.oauthGrantId ? await inspectD1OAuthGrant(this.env.DB!,actor,actor.oauthGrantId) : null;
      if (!allowed?.includes("agents:run")) throw new RunBudgetDenied("The launch authorization was revoked.");
    }
    if (actor.authMethod === "access_token") {
      const oidc = actor.oidcAccessDigest ? await new D1OidcRepository(this.env.DB!).access(actor.oidcAccessDigest) : null;
      const active = actor.oidcAccessDigest ? oidc?.tenant_id === run.tenantId && oidc.user_id === actor.userId && oidc.scopes.includes("agents:run")
        : actor.accessTokenId && await accessTokensFor(this.env,run.tenantId).active(actor.accessTokenId);
      if (!active) throw new RunBudgetDenied("The launch authorization was revoked.");
    }
    if (run.snapshot.parentRunId) {
      const parent = await this.store.run(run.snapshot.parentRunId);
      if (!parent || terminal(parent.state) || parent.state.cancelRequested || deadline(parent) <= Date.now()) {
        throw new RunBudgetDenied("The parent run is no longer active.");
      }
    }
    return run;
  }
  private async reserveTokens(minimum: number) {
    const run = await this.active();
    const reserved = this.ctx.storage.sql.exec<{ reserved: number }>("SELECT reserved FROM agent_budget").one().reserved;
    const remaining = run.snapshot.agent.maxTokens - reserved - minimum;
    if (remaining < 32) throw new RunBudgetDenied("The run token budget is exhausted.");
    const output = Math.min(4096,remaining);
    this.ctx.storage.sql.exec("UPDATE agent_budget SET reserved=reserved+?1",minimum+output);
    return output;
  }
  private async ask(call: string, signalTask: TaskId, request: InputRequest) {
    const run = await this.store.changeRun(this.locator!.id,record => {
      const { state } = record;
      if (terminal(state) || state.cancelRequested || deadline(record) <= Date.now()) throw new RunBudgetDenied("The run is no longer active.");
      if (state.pending[call]) return;
      if (Object.keys(state.pending).length >= 20) throw new RunBudgetDenied("The run input limit was reached.");
      return { ...status(state,"input_required","Waiting for input"), pending: { ...state.pending,
        [call]: { id: crypto.randomUUID(), signalTask: Number(signalTask), request } } };
    });
    return run!.state.pending[call].id;
  }
  private async integration(action: Action) {
    const run = await this.active();
    const [role, integration] = await Promise.all([
      this.store.role(run.snapshot.role.roleId),new D1AgentIntegrations(this.env.DB!,run.tenantId).get(action.connectionId),
    ]);
    const current = role && !role.archivedAt ? toRoleSnapshot(run.tenantId,role) : undefined;
    const grant = { tenantId: run.tenantId,connectionId: action.connectionId,
      tool: "request_api",operation: `${action.method} ${action.path.split("?",1)[0]}` };
    if (!grantsDispatch(run.snapshot.role,current,grant) ||
      !integration || !integration.available || run.snapshot.integrationEpochs[action.connectionId] !== integration.operation_epoch || integration.policy === "disabled" || integration.kind === "hetzner" || integration.kind === "model") {
      throw new Error("The workload role does not authorize this operation.");
    }
    if (run.snapshot.parentRunId) {
      const parent = await this.store.run(run.snapshot.parentRunId);
      const role = parent && await this.store.role(parent.snapshot.role.roleId);
      if (!parent || terminal(parent.state) || parent.state.cancelRequested || parent.snapshot.integrationEpochs[action.connectionId] !== integration.operation_epoch || !grantsDispatch(parent.snapshot.role,
        role && !role.archivedAt ? toRoleSnapshot(run.tenantId,role) : undefined,grant)) throw new Error("The parent workload role does not authorize this operation.");
    }
    return { integration };
  }
  private async dispatch(action: Action) {
    const run = await this.active();
    const started = performance.now();
    const startedAt = Date.now();
    const write = action.method !== "GET";
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(action))));
    const intent = Array.from(hash,byte => byte.toString(16).padStart(2,"0")).join("");
    if (write) {
      const existing = this.ctx.storage.sql.exec<{ outcome: string | null }>("SELECT outcome FROM agent_writes WHERE intent=?1",intent).toArray()[0];
      if (existing) {
        if (existing.outcome) {
          const receipt = JSON.parse(existing.outcome) as { status: number };
          return toolText(existing.outcome,receipt.status < 200 || receipt.status >= 300);
        }
        await this.toolReceipt(run.id,{ name: "request_api",status: "uncertain" });
        return toolText("The outcome of this previous write is uncertain. It cannot be retried in this run.",true);
      }
      this.ctx.storage.sql.exec("INSERT INTO agent_writes(intent) VALUES (?1)",intent);
    }
    try {
      const request = new Request("https://agent-runner.invalid",{ method: action.method, body: action.body,
        headers: action.body === undefined ? {} : { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(Math.max(1,Math.min(30_000,deadline(run)-Date.now()))), });
      const response = await forwardWorkloadRequest(this.env,run.tenantId,action.connectionId,action.path,request,
        () => this.integration(action),() => this.active());
      const reader = response.body?.getReader();
      let body = "";
      if (reader) {
        const decoder = new TextDecoder();
        try {
          while (body.length < 4000) {
            const { done,value } = await reader.read();
            if (done) break;
            body += decoder.decode(value.subarray(0,16_000),{ stream: true });
          }
          body += decoder.decode();
        } finally { void reader.cancel().catch(() => {}); }
      }
      const visible = preview(body);
      const result = JSON.stringify({ status: response.status,preview: visible.text,truncated: visible.truncated || body.length >= 4000 });
      if (write) this.ctx.storage.sql.exec("UPDATE agent_writes SET outcome=?2 WHERE intent=?1",intent,result);
      await this.toolReceipt(run.id,{ name: "request_api",status: response.ok ? "completed" : "failed",durationMs: Math.round(performance.now()-started),startedAt });
      return toolText(result,!response.ok);
    } catch {
      await this.toolReceipt(run.id,{ name: "request_api",status: write ? "uncertain" : "failed",durationMs: Math.round(performance.now()-started),startedAt });
      return toolText(write ? "The write may have reached the integration. Its outcome is uncertain." : "The integration read failed.",true);
    }
  }
  private async toolReceipt(id: string, tool: RunView["tools"][number]) {
    await this.store.changeRun(id,({ state }) => terminal(state) ? undefined : { ...state, tools: [...state.tools,tool].slice(-50) });
  }
  private async reconcile() {
    const run = await this.record();
    if (!run) return;
    if (terminal(run.state)) { await this.exportTrace(run.id); return; }
    const parent = run.snapshot.parentRunId ? await this.store.run(run.snapshot.parentRunId) : null;
    const parentStopped = run.snapshot.parentRunId && (!parent || terminal(parent.state) || parent.state.cancelRequested);
    if (run.state.cancelRequested || parentStopped || deadline(run) <= Date.now()) {
      for (const child of await this.store.children(run.id)) {
        if (!terminal(child.state)) await wakeAgentRun(this.env,run.tenantId,child.id).catch(() => {});
      }
      if (await this.ctx.storage.get("submitted")) {
        const aborted = await this.harness.abort({ operationId: run.id });
        if (aborted && (await this.harness.pending()).some(operation => operation.operationId === run.id)) return;
      }
      await this.finish(run.id,run.state.cancelRequested || parentStopped ? "cancelled" : "failed",run.state.cancelRequested || parentStopped ? "Cancelled" : "The run exceeded its time limit.");
      return;
    }
    try {
      const { agent,input } = run.snapshot;
      await this.harness.root({ agent: { model: { provider: "openai",modelId: agent.model }, instructions: agent.prompt,maxTurns: 24 } });
      const prior = await this.ctx.storage.get<boolean>("submitted");
      if (!prior) {
        // Persist intent before calling the harness. Its operation ID also covers
        // an eviction after submission but before this object sees the receipt.
        await this.ctx.storage.put("submitted",true);
      }
      await this.harness.submit(input || "Run the saved Agent according to its instructions.",{ operationId: run.id });
      if (run.state.task.statusMessage === "Queued") await this.store.changeRun(run.id,({ state }) =>
        state.task.statusMessage === "Queued" && !state.cancelRequested ? status(state,"working","Running") : undefined);
      for (const pending of Object.values(run.state.pending)) {
        if (!pending.response) continue;
        const value = pending.response.action === "accept" ? pending.response.content?.answer : undefined;
        await this.harness.signal(pending.signalTask as TaskId,inputSignal,pending.id,{ action: pending.response.action,...(value === undefined ? {} : { value }) });
      }
      if (!(await this.harness.pending()).some(operation => operation.operationId === run.id)) await this.observe(run);
    } catch {
      await this.finish(run.id,"failed","The Agent executor could not start or resume the run.");
    }
  }
  private async observe(run: AgentRun) {
    try {
      const result = await this.harness.wait(run.id,{ signal: AbortSignal.timeout(250) });
      const messages = (await this.harness.messages()).flatMap(entry => (entry.model ?? []).flatMap(message => {
        if (message.role !== "user" && message.role !== "assistant") return [];
        const visible = typeof message.content === "string" ? message.content : message.content.flatMap(content => content.type === "text" ? [content.text] : []).join("\n");
        if (!visible) return [];
        return [{ role: message.role,...preview(visible) }];
      })).slice(-50);
      await this.finish(run.id,result.status === "done" ? "completed" : "failed",result.status === "done" ? "Completed" : "The Agent execution ended without a result.",
        result.text,messages);
    } catch { /* The durable refresh job can retry a settlement read. */ }
  }
  private async finish(id: string, outcome: "completed" | "failed" | "cancelled", message: string,text?: string,messages?: RunView["messages"]) {
    const finished = await this.store.changeRun(id,({ state,snapshot }) => {
      if (terminal(state)) return;
      const next = state.cancelRequested ? "cancelled" : outcome;
      const final = status(state,next,next === "cancelled" ? "Cancelled" : message);
      if (next === "completed") {
        const result = preview(text ?? "");
        final.task.result = { resultType: "complete",content: [{ type: "text",text: result.text + (result.truncated ? "\n[Output truncated]" : "") }] };
      }
      if (next === "failed") final.task.error = { code: -32603,message };
      return { ...final,pending: {},messages: messages ?? state.messages,
        traceExport: snapshot.agent.exportTrace ? { state: "pending" } : undefined, };
    });
    if (finished?.state.traceExport) await this.exportTrace(id);
  }
  private exportTrace(id: string) {
    if (!this.exporting) this.exporting = this.sendTrace(id).catch(() => console.error("factorize.agent_trace_export_failed"))
      .finally(() => { this.exporting = undefined; });
    return this.exporting;
  }
  private async sendTrace(id: string) {
    const run = await this.store.run(id);
    if (!run || !terminal(run.state)) return;
    if (run.state.traceExport?.state === "sending") {
      await this.store.changeRun(id,({ state }) => ({ ...state,traceExport: { state: "failed" } }));
      return;
    }
    if (run.state.traceExport?.state !== "pending") return;
    const claimed = await this.store.compareAndSet(run,{ ...run.state,traceExport: { state: "sending" } });
    if (!claimed) return;
    const result = await exportAgentTrace(this.env,claimed).catch(() => ({ state: "failed" as const }));
    await this.store.changeRun(id,({ state }) => ({ ...state,traceExport: result }));
  }
}
