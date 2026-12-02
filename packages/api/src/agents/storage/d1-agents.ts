import type { OAuthProps } from "../../types";
import { connectionView } from "../api/contracts";
import type { AgentInput, AgentView, ConnectionInput, InputRequest, InputResponse, RoleInput, RunView, TaskView } from "../api/contracts";
import type { SkillSnapshot } from "../application/skill-snapshot";
import type { RoleSnapshot } from "../application/workload-grants";

export type LaunchSnapshot = {
  agent: AgentView;
  role: RoleSnapshot;
  skills: SkillSnapshot[];
  input: string;
  actor: OAuthProps;
  parentRunId?: string;
  integrationEpochs: Record<string,number>;
};
export type PendingInput = { id: string; signalTask: number; request: InputRequest; response?: InputResponse };
export type RunState = {
  task: TaskView;
  pending: Record<string, PendingInput>;
  cancelRequested: boolean;
  messages: RunView["messages"];
  tools: RunView["tools"];
  usage: RunView["usage"];
  traceExport?: RunView["traceExport"];
  childRunIds?: string[];
  modelCalls?: Array<{ startedAt: number; durationMs: number; inputTokens: number; outputTokens: number; failed: boolean }>;
};
export type AgentRun = { tenantId: string; id: string; revision: number; snapshot: LaunchSnapshot; state: RunState };
type DefinitionRow = { id: string; config: string; revision: number; created_at: string; updated_at: string; archived_at: string | null };
type RoleRow = { id: string; name: string; grants: string; revision: number; archived_at: string | null };
type RunRow = { tenant_id: string; id: string; snapshot: string; state: string; revision: number };

function definition(row: DefinitionRow): AgentView {
  return { ...JSON.parse(row.config), id: row.id, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at, archivedAt: row.archived_at };
}
function role(row: RoleRow) {
  return { id: row.id, name: row.name, grants: JSON.parse(row.grants) as RoleInput["grants"], revision: row.revision, archivedAt: row.archived_at };
}
function run(row: RunRow): AgentRun {
  return { tenantId: row.tenant_id, id: row.id, revision: row.revision, snapshot: JSON.parse(row.snapshot), state: JSON.parse(row.state) };
}

export function taskDetails(state: RunState): TaskView {
  if (state.task.status !== "input_required") return state.task;
  return { ...state.task, inputRequests: Object.fromEntries(Object.values(state.pending).filter(item => !item.response).map(item => [item.id, item.request])) };
}
export function runSummary(record: AgentRun) {
  const { taskId, status, statusMessage, createdAt, lastUpdatedAt } = record.state.task;
  return { taskId, status, statusMessage, createdAt, lastUpdatedAt, agentId: record.snapshot.agent.id, agentName: record.snapshot.agent.name, parentRunId: record.snapshot.parentRunId };
}
export function runDetails(record: AgentRun): RunView {
  return {
    ...runSummary(record), task: taskDetails(record.state), configuration: record.snapshot.agent,
    childRunIds: record.state.childRunIds,
    pinnedSkills: record.snapshot.skills.map(({ uri, digest }) => ({ uri, digest })),
    messages: record.state.messages, tools: record.state.tools, usage: record.state.usage, traceExport: record.state.traceExport,
  };
}
export const concurrentRunsPerTenant = 20;

export function terminal(state: RunState): boolean {
  return state.task.status === "completed" || state.task.status === "failed" || state.task.status === "cancelled";
}

export class D1Agents {
  constructor(private db: D1Database, private tenantId: string) {}

  async listDefinitions() {
    const rows = await this.db.prepare("SELECT * FROM agent_definitions WHERE tenant_id=?1 ORDER BY updated_at DESC,id DESC")
      .bind(this.tenantId).all<DefinitionRow>();
    return rows.results.map(definition);
  }
  async definition(id: string) {
    const row = await this.db.prepare("SELECT * FROM agent_definitions WHERE (tenant_id,id)=(?1,?2)").bind(this.tenantId, id).first<DefinitionRow>();
    return row && definition(row);
  }
  async createDefinition(input: AgentInput) {
    const now = new Date().toISOString();
    const row = await this.db.prepare("INSERT INTO agent_definitions(tenant_id,id,config,created_at,updated_at) VALUES (?1,?2,?3,?4,?4) RETURNING *")
      .bind(this.tenantId, crypto.randomUUID(), JSON.stringify(input), now).first<DefinitionRow>();
    return definition(row!);
  }
  async updateDefinition(id: string, config: AgentInput | undefined, revision: number | undefined) {
    const now = new Date().toISOString();
    const row = await this.db.prepare(`UPDATE agent_definitions SET config=COALESCE(?4,config),
      archived_at=CASE WHEN ?4 IS NULL THEN ?5 ELSE NULL END, updated_at=?5, revision=revision+1
      WHERE (tenant_id,id)=(?1,?2) AND archived_at IS NULL AND (?3 IS NULL OR revision=?3) RETURNING *`)
      .bind(this.tenantId, id, revision ?? null, config === undefined ? null : JSON.stringify(config), now).first<DefinitionRow>();
    return row && definition(row);
  }
  async listRoles() {
    const rows = await this.db.prepare("SELECT * FROM agent_roles WHERE tenant_id=?1 ORDER BY name,id").bind(this.tenantId).all<RoleRow>();
    return rows.results.map(role);
  }
  async role(id: string) {
    const row = await this.db.prepare("SELECT * FROM agent_roles WHERE (tenant_id,id)=(?1,?2)").bind(this.tenantId,id).first<RoleRow>();
    return row && role(row);
  }
  async createRole(input: RoleInput) {
    const stored = await this.db.prepare("INSERT INTO agent_roles(tenant_id,id,name,grants) VALUES (?1,?2,?3,?4) RETURNING *")
      .bind(this.tenantId,crypto.randomUUID(),input.name,JSON.stringify(input.grants)).first<RoleRow>();
    return role(stored!);
  }
  async updateRole(id: string, input: RoleInput | undefined, revision: number | undefined) {
    const stored = await this.db.prepare(`UPDATE agent_roles SET name=COALESCE(?4,name),grants=COALESCE(?5,grants),
      archived_at=CASE WHEN ?4 IS NULL THEN ?6 ELSE NULL END,revision=revision+1 WHERE (tenant_id,id)=(?1,?2)
      AND archived_at IS NULL AND (?3 IS NULL OR revision=?3) RETURNING *`)
      .bind(this.tenantId,id,revision ?? null,input?.name ?? null,input ? JSON.stringify(input.grants) : null,new Date().toISOString()).first<RoleRow>();
    return stored && role(stored);
  }
  async connections() {
    const rows = await this.db.prepare(`SELECT id,name,provider,gateway_account_id AS accountId,gateway_id AS gatewayId
      FROM agent_connections WHERE tenant_id=?1 ORDER BY name,id`).bind(this.tenantId).all();
    return rows.results.map(row => connectionView.parse(row));
  }
  async connection(id: string) {
    const row = await this.db.prepare(`SELECT id,name,provider,gateway_account_id AS accountId,gateway_id AS gatewayId,encrypted_key,pricing
      FROM agent_connections WHERE (tenant_id,id)=(?1,?2)`).bind(this.tenantId,id)
      .first<{ encrypted_key: string; pricing: string | null }>();
    return row && { ...connectionView.parse(row),encrypted_key: row.encrypted_key,pricing: row.pricing };
  }
  async createConnection(input: ConnectionInput, encryptedKey: string) {
    const id = crypto.randomUUID();
    const provider = input.provider ?? "openai";
    const gateway = input.provider === "cloudflare_ai_gateway" ? { accountId: input.accountId,gatewayId: input.gatewayId } : null;
    await this.db.prepare(`INSERT INTO agent_connections(tenant_id,id,name,encrypted_key,pricing,provider,gateway_account_id,gateway_id)
      VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`).bind(this.tenantId,id,input.name,encryptedKey,
        input.pricing === undefined ? null : JSON.stringify(input.pricing),provider,gateway?.accountId ?? null,gateway?.gatewayId ?? null).run();
    return connectionView.parse({ id,name: input.name,provider,...gateway });
  }
  async traceDestination() {
    return await this.db.prepare("SELECT space_id AS spaceId,project FROM agent_trace_destinations WHERE tenant_id=?1")
      .bind(this.tenantId).first<{ spaceId: string; project: string }>();
  }
  async setTraceDestination(spaceId: string,project: string,encryptedKey: string) {
    await this.db.prepare(`INSERT INTO agent_trace_destinations (tenant_id,space_id,project,encrypted_key) VALUES (?1,?2,?3,?4)
      ON CONFLICT(tenant_id) DO UPDATE SET space_id=excluded.space_id,project=excluded.project,encrypted_key=excluded.encrypted_key`)
      .bind(this.tenantId,spaceId,project,encryptedKey).run();
    return { spaceId,project };
  }
  async removeTraceDestination() {
    await this.db.prepare("DELETE FROM agent_trace_destinations WHERE tenant_id=?1").bind(this.tenantId).run();
  }
  async eventBindings(agentId: string) {
    const rows = await this.db.prepare("SELECT event_id FROM agent_event_launches WHERE (tenant_id,agent_id)=(?1,?2) ORDER BY event_id")
      .bind(this.tenantId,agentId).all<{ event_id: string }>();
    return { items: rows.results.map(row => ({ eventId: row.event_id })) };
  }
  async bindEvent(agentId: string,eventId: string,actor: OAuthProps) {
    const stored = await this.db.prepare(`INSERT INTO agent_event_launches (tenant_id,agent_id,event_id,actor)
      SELECT d.tenant_id,d.id,e.id,?4 FROM agent_definitions d JOIN event_definitions e ON e.tenant_id=d.tenant_id
      WHERE (d.tenant_id,d.id,e.id)=(?1,?2,?3) AND d.archived_at IS NULL
      ON CONFLICT (tenant_id,agent_id,event_id) DO UPDATE SET actor=excluded.actor RETURNING event_id`)
      .bind(this.tenantId,agentId,eventId,JSON.stringify(actor)).first();
    return Boolean(stored);
  }
  async unbindEvent(agentId: string,eventId: string) {
    await this.db.prepare("DELETE FROM agent_event_launches WHERE (tenant_id,agent_id,event_id)=(?1,?2,?3)").bind(this.tenantId,agentId,eventId).run();
  }
  async findLaunch(agentId: string, launchKey: string) {
    const row = await this.db.prepare("SELECT * FROM agent_runs WHERE (tenant_id,agent_id,launch_key)=(?1,?2,?3)")
      .bind(this.tenantId,agentId,launchKey).first<RunRow>();
    return row && run(row);
  }
  async createRun(snapshot: LaunchSnapshot, state: RunState, key: string, roleRevision: number) {
    const row = await this.db.prepare(`INSERT INTO agent_runs(tenant_id,id,agent_id,launch_key,snapshot,state,created_at,wake_at,parent_run_id)
      SELECT d.tenant_id,?3,d.id,?4,?5,?6,?7,?8,?12 FROM agent_definitions d JOIN agent_roles r ON (r.tenant_id,r.id)=(d.tenant_id,?9)
      WHERE (d.tenant_id,d.id,d.revision)=(?1,?2,?10) AND d.archived_at IS NULL AND r.archived_at IS NULL AND r.revision=?11
      AND (SELECT count(*) FROM agent_runs live WHERE live.tenant_id=?1 AND json_extract(live.state,'$.task.status') IN ('working','input_required'))<?13
      AND (?12 IS NULL OR (
        EXISTS (SELECT 1 FROM agent_runs p WHERE (p.tenant_id,p.id)=(?1,?12) AND p.parent_run_id IS NULL
          AND json_extract(p.state,'$.task.status')='working' AND json_extract(p.state,'$.cancelRequested')=0)
        AND (SELECT count(*) FROM agent_runs c WHERE (c.tenant_id,c.parent_run_id)=(?1,?12) AND json_extract(c.state,'$.task.status') IN ('working','input_required'))<2
        AND (SELECT count(*) FROM agent_runs c WHERE (c.tenant_id,c.parent_run_id)=(?1,?12))<4))
      ON CONFLICT(tenant_id,agent_id,launch_key) DO NOTHING RETURNING *`)
      .bind(this.tenantId,snapshot.agent.id,state.task.taskId,key,JSON.stringify(snapshot),JSON.stringify(state),state.task.createdAt,Date.now(),
        snapshot.role.roleId,snapshot.agent.revision,roleRevision,snapshot.parentRunId ?? null,concurrentRunsPerTenant).first<RunRow>();
    return row && run(row);
  }
  async activeCount() {
    return (await this.db.prepare(`SELECT count(*) AS count FROM agent_runs WHERE tenant_id=?1
      AND json_extract(state,'$.task.status') IN ('working','input_required')`).bind(this.tenantId).first<number>("count")) ?? 0;
  }
  async children(id: string) {
    const rows = await this.db.prepare("SELECT * FROM agent_runs WHERE (tenant_id,parent_run_id)=(?1,?2) ORDER BY created_at,id")
      .bind(this.tenantId,id).all<RunRow>();
    return rows.results.map(run);
  }
  async run(id: string) {
    const row = await this.db.prepare("SELECT * FROM agent_runs WHERE (tenant_id,id)=(?1,?2)").bind(this.tenantId,id).first<RunRow>();
    return row && run(row);
  }
  async listRuns(agentId: string | undefined, cursor: string | undefined, limit: number) {
    const rows = await this.db.prepare(`SELECT * FROM agent_runs WHERE tenant_id=?1 AND (?2 IS NULL OR agent_id=?2)
      AND (?3 IS NULL OR (created_at,id)<(SELECT created_at,id FROM agent_runs WHERE (tenant_id,id)=(?1,?3)))
      ORDER BY created_at DESC,id DESC LIMIT ?4`).bind(this.tenantId,agentId ?? null,cursor ?? null,limit+1).all<RunRow>();
    const items = rows.results.slice(0,limit).map(row => runSummary(run(row)));
    return { items, nextCursor: rows.results.length > limit ? items[items.length-1].taskId : null };
  }
  async compareAndSet(record: AgentRun, state: RunState, wakeAt = Date.now()) {
    const row = await this.db.prepare(`UPDATE agent_runs SET state=?4,revision=revision+1,wake_at=?5
      WHERE (tenant_id,id,revision)=(?1,?2,?3) RETURNING *`)
      .bind(this.tenantId,record.id,record.revision,JSON.stringify(state),terminal(state) && state.traceExport?.state !== "pending" && state.traceExport?.state !== "sending" ? null : wakeAt).first<RunRow>();
    return row && run(row);
  }
  async changeRun(id: string, update: (record: AgentRun) => RunState | undefined, wakeAt?: number) {
    for (let attempts = 0; attempts < 8; attempts++) {
      const current = await this.run(id);
      if (!current) return null;
      const state = update(current);
      if (!state) return current;
      const changed = await this.compareAndSet(current,state,wakeAt);
      if (changed) return changed;
    }
    throw new Error("Concurrent Agent run updates did not settle");
  }
}
