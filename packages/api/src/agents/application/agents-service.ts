import { D1AgentIntegrations } from "../../proxy/storage/d1-agent-integrations";
import { D1NativeAccounts } from "../../auth/storage/d1-native-accounts";
import { encrypt } from "../../crypto";
import { ServiceError } from "../../service-contract";
import type { Env, OAuthProps } from "../../types";
import { directModelId, gatewayModelId } from "../api/contracts";
import type { AgentInput, ConnectionInput, InputResponse, RoleInput, TraceDestinationInput } from "../api/contracts";
import { concurrentRunsPerTenant, D1Agents, runDetails, taskDetails, terminal, type AgentRun, type RunState } from "../storage/d1-agents";
import { snapshotBuiltinSkill } from "./skill-snapshot";
import { childFitsParent, type RoleSnapshot } from "./workload-grants";

const agentScopes = ["agents:read", "agents:manage", "agents:run", "agents:respond", "agents:cancel", "agents:assign"] as const;
type AgentScope = typeof agentScopes[number];

export function agentRunStub(env: Env, tenantId: string, id: string) {
  const namespace = env.AGENT_RUNNER;
  return namespace?.get(namespace.idFromName(`${tenantId}/${id}`));
}
export async function wakeAgentRun(env: Env, tenantId: string, id: string) {
  const stub = agentRunStub(env,tenantId,id);
  if (!stub) throw new Error("Agent execution is unavailable");
  const response = await stub.fetch("https://agent-runner/wake", {
    method: "POST", body: JSON.stringify({ tenantId, id }), headers: { "Content-Type": "application/json" },
  });
  if (!response.ok) throw new Error("Agent execution could not be scheduled");
}
export function agentStorage(env: Env, tenantId: string) {
  if (!env.DB || !env.AGENT_RUNNER) throw new ServiceError(503,"agents_unavailable","Agent execution is unavailable.");
  return new D1Agents(env.DB,tenantId);
}
function missing() { return new ServiceError(404,"not_found","Agent resource not found."); }
function conflict() { return new ServiceError(409,"agent_conflict","The Agent resource changed or is archived."); }

export function toRoleSnapshot(tenantId: string, role: { id: string; grants: RoleInput["grants"] }): RoleSnapshot {
  return { tenantId, roleId: role.id, grants: role.grants.map(grant => ({ tenantId, ...grant })) };
}

export class AgentsService {
  constructor(private env: Env, private auth: OAuthProps, private authorize: (scope: AgentScope) => Promise<void>,
    private authorizeOwner: (scope: AgentScope) => Promise<void>, private context?: ExecutionContext) {}

  private get store() { return agentStorage(this.env,this.auth.tenantId); }
  private async configuration(input: AgentInput) {
    const [role, connection] = await Promise.all([this.store.role(input.roleId),this.store.connection(input.connectionId)]);
    if (!role || role.archivedAt || !connection) throw missing();
    if (connection.provider === "cloudflare_ai_gateway" ? !gatewayModelId.test(input.model) : !directModelId.test(input.model)) {
      throw new ServiceError(400,"invalid_model","Enter a model ID for the selected connection. AI Gateway requires a provider-qualified model ID.");
    }
    const skills = new Set(input.skills);
    try { for (const uri of skills) snapshotBuiltinSkill(uri); }
    catch { throw new ServiceError(400,"invalid_skill","Select published built-in skill URIs."); }
    if (skills.size !== input.skills.length) throw new ServiceError(400,"duplicate_skill","Each skill may be selected once.");
    const children = new Set(input.childAgents ?? []);
    if (children.size !== (input.childAgents?.length ?? 0)) throw new ServiceError(400,"duplicate_child","Each Agent may be selected once.");
    for (const child of children) if (!await this.store.definition(child)) throw missing();
    return role;
  }
  async list() { await this.authorize("agents:read"); return { items: await this.store.listDefinitions() }; }
  async get(id: string) {
    await this.authorize("agents:read");
    const agent = await this.store.definition(id);
    if (!agent) throw missing();
    return agent;
  }
  async create(input: AgentInput) {
    await this.authorize("agents:manage");
    await this.authorize("agents:assign");
    await this.configuration(input);
    return this.store.createDefinition(input);
  }
  async update(id: string, input: AgentInput, revision?: number) {
    await this.authorize("agents:manage");
    const previous = await this.store.definition(id);
    if (!previous) throw missing();
    if (previous.roleId !== input.roleId || previous.connectionId !== input.connectionId || JSON.stringify(previous.childAgents ?? []) !== JSON.stringify(input.childAgents ?? [])) await this.authorize("agents:assign");
    if (input.childAgents?.includes(id)) throw new ServiceError(400,"invalid_child","An Agent cannot delegate to itself.");
    await this.configuration(input);
    const changed = await this.store.updateDefinition(id,input,revision ?? previous.revision);
    if (!changed) throw conflict();
    return changed;
  }
  async archive(id: string, revision?: number) {
    await this.authorize("agents:manage");
    const record = await this.store.definition(id);
    if (!record) throw missing();
    if (record.archivedAt && (revision === undefined || revision === record.revision)) return record;
    const archived = await this.store.updateDefinition(id,undefined,revision);
    if (!archived) throw conflict();
    return archived;
  }
  async eventBindings(id: string) {
    await this.get(id);
    return this.store.eventBindings(id);
  }
  async bindEvent(id: string,eventId: string) {
    await this.authorizeOwner("agents:assign");
    if (!await this.store.bindEvent(id,eventId,this.auth)) throw missing();
    return { eventId };
  }
  async unbindEvent(id: string,eventId: string) {
    await this.authorizeOwner("agents:assign");
    if (!await this.store.definition(id)) throw missing();
    await this.store.unbindEvent(id,eventId);
    return { eventId };
  }
  async roles() { await this.authorize("agents:read"); return { items: await this.store.listRoles() }; }
  async createRole(input: RoleInput) {
    await this.authorizeOwner("agents:assign");
    return this.store.createRole(input);
  }
  async updateRole(id: string, input: RoleInput | undefined, revision?: number) {
    await this.authorizeOwner("agents:assign");
    const previous = await this.store.role(id);
    if (!previous) throw missing();
    if (!input && previous.archivedAt && (revision === undefined || revision === previous.revision)) return previous;
    const changed = await this.store.updateRole(id,input,revision);
    if (!changed) throw conflict();
    return changed;
  }
  async connections() { await this.authorize("agents:read"); return { items: await this.store.connections() }; }
  async createConnection(input: ConnectionInput) {
    await this.authorizeOwner("agents:assign");
    const secret = input.provider === "cloudflare_ai_gateway" ? input.apiToken : input.apiKey;
    return this.store.createConnection(input,await encrypt(secret,this.env.CREDENTIAL_ENCRYPTION_KEY));
  }
  async traceDestination() { await this.authorizeOwner("agents:assign"); return { destination: await this.store.traceDestination() }; }
  async setTraceDestination(input: TraceDestinationInput) {
    await this.authorizeOwner("agents:assign");
    return this.store.setTraceDestination(input.spaceId,input.project,await encrypt(input.apiKey,this.env.CREDENTIAL_ENCRYPTION_KEY));
  }
  async removeTraceDestination() { await this.authorizeOwner("agents:assign"); await this.store.removeTraceDestination(); return { ok: true }; }
  private async wake(run: AgentRun) {
    if (terminal(run.state)) return;
    // The D1 wake marker remains due if the request loses the wake. The
    // scheduler converges on the same object and submission ID.
    const task = wakeAgentRun(this.env,run.tenantId,run.id).catch(() => console.error("factorize.agent_wake_failed"));
    if (this.context) this.context.waitUntil(task);
    else await task;
  }
  async launch(id: string, input: string, key?: string) {
    await this.authorize("agents:run");
    if (this.auth.authMethod === "vm") throw new ServiceError(403,"user_identity_required","Agent launches require a user credential.");
    const launchKey = key ? `manual:${this.auth.userId}:${key}` : `manual:${crypto.randomUUID()}`;
    return this.launchOnce(id,input,launchKey);
  }
  async launchChild(id: string,input: string,parent: AgentRun,key: string) {
    if (parent.tenantId !== this.auth.tenantId || parent.snapshot.parentRunId || terminal(parent.state) ||
      parent.state.cancelRequested || !parent.snapshot.agent.childAgents?.includes(id)) throw conflict();
    return this.launchOnce(id,input,`child:${parent.id}:${key}`,parent);
  }
  async launchOnce(id: string, input: string, launchKey: string, parent?: AgentRun) {
    let run = await this.store.findLaunch(id,launchKey);
    if (!run) {
      let agent = await this.store.definition(id);
      if (!agent) throw missing();
      if (agent.archivedAt) throw conflict();
      const role = await this.configuration(agent);
      const roleSnapshot = toRoleSnapshot(this.auth.tenantId,role);
      if (parent) {
        const current = await this.store.role(parent.snapshot.role.roleId);
        const remaining = Date.parse(parent.state.task.createdAt)+parent.snapshot.agent.maxDurationMs-Date.now();
        if (remaining < 1000 || !childFitsParent(parent.snapshot.role,current && !current.archivedAt ? toRoleSnapshot(parent.tenantId,current) : undefined,roleSnapshot)) throw conflict();
        agent = { ...agent,maxDurationMs: Math.min(agent.maxDurationMs,remaining),maxTokens: Math.min(agent.maxTokens,parent.snapshot.agent.maxTokens) };
      }
      const now = new Date().toISOString();
      const state: RunState = {
        task: { taskId: crypto.randomUUID(), status: "working", statusMessage: "Queued", createdAt: now, lastUpdatedAt: now, ttlMs: null, pollIntervalMs: 1000 },
        pending: {}, cancelRequested: false, messages: [], tools: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: null },
      };
      const integrations = new D1AgentIntegrations(this.env.DB!,this.auth.tenantId);
      const integrationEpochs: Record<string,number> = {};
      await Promise.all([...new Set(role.grants.map(grant => grant.connectionId))].map(async id => {
        const integration = await integrations.get(id);
        if (integration?.available && integration.policy !== "disabled") integrationEpochs[id] = integration.operation_epoch;
      }));
      const snapshot = { agent, role: roleSnapshot, skills: agent.skills.map(snapshotBuiltinSkill), input, actor: this.auth,
        parentRunId: parent?.id, integrationEpochs };
      run = await this.store.createRun(snapshot,state,launchKey,role.revision) ?? await this.store.findLaunch(id,launchKey);
      if (!run) {
        if (await this.store.activeCount() >= concurrentRunsPerTenant) throw new ServiceError(429,"agent_run_limit","The team has reached its concurrent Agent run limit.");
        throw conflict();
      }
    }
    if (run.snapshot.input !== input) throw new ServiceError(409,"idempotency_conflict","The launch key was used with different input.");
    await this.wake(run);
    return runDetails(run);
  }
  async runs(query: { agentId?: string; cursor?: string; limit?: number }) {
    await this.authorize("agents:read");
    return this.store.listRuns(query.agentId,query.cursor,query.limit ?? 50);
  }
  async run(id: string) {
    await this.authorize("agents:read");
    const run = await this.store.run(id);
    if (!run) throw missing();
    return { ...runDetails(run),childRunIds: (await this.store.children(id)).map(child => child.id) };
  }
  async task(id: string) { return (await this.run(id)).task; }
  async respond(id: string, answers: Record<string, InputResponse>) {
    await this.authorize("agents:respond");
    const record = await this.store.changeRun(id,({ state }) => {
      if (terminal(state) || state.cancelRequested || state.task.status !== "input_required") return;
      let changed = false;
      const pending = { ...state.pending };
      for (const [key, answer] of Object.entries(answers)) {
        const match = Object.entries(pending).find(([, request]) => request.id === key);
        if (!match || match[1].response) continue;
        const [call,request] = match;
        if (answer.action === "accept") {
          const allowed = Object.keys(request.request.params.requestedSchema.properties);
          const content = Object.keys(answer.content ?? {});
          const required = request.request.params.requestedSchema.required ?? [];
          if (content.some(field => !allowed.includes(field)) || required.some(field => !content.includes(field))) {
            throw new ServiceError(400,"invalid_input_response","The answer does not match the requested fields.");
          }
        }
        pending[call] = { ...request, response: answer };
        changed = true;
      }
      if (!changed) return;
      const stillPending = Object.values(pending).some(item => !item.response);
      return { ...state, pending, task: { ...state.task, status: stillPending ? "input_required" : "working",
        statusMessage: stillPending ? "Waiting for input" : "Input received", lastUpdatedAt: new Date().toISOString() } };
    });
    if (!record) throw missing();
    await this.wake(record);
    return taskDetails(record.state);
  }
  async cancel(id: string) {
    await this.authorize("agents:cancel");
    const record = await this.store.changeRun(id,({ state }) => {
      if (terminal(state) || state.cancelRequested) return;
      return { ...state, cancelRequested: true, task: { ...state.task, status: "working", statusMessage: "Cancelling", lastUpdatedAt: new Date().toISOString() } };
    });
    if (!record) throw missing();
    await this.wake(record);
    return taskDetails(record.state);
  }
}

export async function wakeDueAgentRuns(env: Env, now = Date.now()) {
  if (!env.DB || !env.AGENT_RUNNER) return;
  const due = await env.DB.prepare("SELECT tenant_id,id FROM agent_runs WHERE wake_at<=?1 ORDER BY wake_at LIMIT 50")
    .bind(now).all<{ tenant_id: string; id: string }>();
  for (const row of due.results) {
    await wakeAgentRun(env,row.tenant_id,row.id).catch(() => console.error("factorize.agent_wake_failed"));
  }
}

export async function processAgentEvents(env: Env, now = Date.now()) {
  if (!env.DB || !env.AGENT_RUNNER) return;
  const db = env.DB;
  const due = await db.prepare("SELECT * FROM agent_event_outbox WHERE due_at<=?1 ORDER BY due_at LIMIT 30")
    .bind(now).all<{ tenant_id: string; agent_id: string; occurrence_id: string; actor: string; input: string }>();
  for (const row of due.results) {
    const bindings = [row.tenant_id,row.agent_id,row.occurrence_id] as const;
    try {
      const actor = JSON.parse(row.actor) as OAuthProps;
      const account = await new D1NativeAccounts(db,env).identity(actor.userId);
      if (account && account.tenant_id === row.tenant_id && account.session_version === actor.sessionVersion) {
        const deny = async () => { throw new Error("Internal Event launches cannot authorize a public operation"); };
        await new AgentsService(env,actor,deny,deny).launchOnce(row.agent_id,row.input.slice(0,16000),`event:${row.occurrence_id}`);
      }
    } catch (error) {
      if (!(error instanceof ServiceError) || ![400,404,409].includes(error.status)) {
        await db.prepare("UPDATE agent_event_outbox SET due_at=?4 WHERE (tenant_id,agent_id,occurrence_id)=(?1,?2,?3)")
          .bind(...bindings,now+60_000).run();
        continue;
      }
    }
    await db.prepare("DELETE FROM agent_event_outbox WHERE (tenant_id,agent_id,occurrence_id)=(?1,?2,?3)").bind(...bindings).run();
  }
}
