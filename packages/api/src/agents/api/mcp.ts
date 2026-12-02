import { z } from "zod";
import { hasTaskClientCapabilityV2, TASKS_EXTENSION_ID_V2 } from "@modelcontextprotocol/ext-tasks/core/v2";
import { classifyInboundRequest } from "@modelcontextprotocol/server";
import type { ApiService } from "../../api-service";
import { ServiceError } from "../../service-contract";
import { mcpTool } from "../../transport/mcp/tool";
import { agentId, agentInput, agentUpdate, inputUpdate, launchInput, revision, runId, runListInput } from "./contracts";

export const TASKS_EXTENSION = TASKS_EXTENSION_ID_V2;
type AgentIdentity = z.infer<typeof agentId>;
type RunIdentity = z.infer<typeof runId>;
type Revision = z.infer<typeof revision>;
const launch = launchInput.extend(agentId.shape);
export const agentTools = [
  mcpTool("agents:read","list_agents","List saved Agents.",z.object({}),service => () => service.agents.list(),false,true),
  mcpTool("agents:read","get_agent","Inspect a saved Agent and its execution configuration.",agentId,
    service => ({ agentId }: AgentIdentity) => service.agents.get(agentId),false,true),
  mcpTool("agents:manage","create_agent","Create a saved Agent using an assigned workload role.",agentInput,
    service => (input: z.infer<typeof agentInput>) => service.agents.create(input)),
  mcpTool("agents:manage","update_agent","Update a saved Agent for future runs.",agentUpdate.extend(agentId.shape),
    service => ({ agentId, revision, ...input }: z.infer<typeof agentUpdate> & AgentIdentity) => service.agents.update(agentId,input,revision)),
  mcpTool("agents:manage","archive_agent","Archive an Agent and retain its run history.",agentId.extend(revision.shape),
    service => ({ agentId, revision }: AgentIdentity & Revision) => service.agents.archive(agentId,revision)),
  mcpTool("agents:run","run_agent","Launch a saved Agent and return an MCP Task. Requires Tasks extension support.",launch,
    () => async () => { throw new ServiceError(400,"tasks_capability_required","Declare the MCP Tasks extension on the request."); }),
  mcpTool("agents:read","list_agent_runs","List Agent runs and their current task status.",runListInput,
    service => (input: z.infer<typeof runListInput>) => service.agents.runs(input),false,true),
  mcpTool("agents:read","get_agent_run","Inspect pinned configuration, task state, trace summary and outcome.",runId,
    service => ({ runId }: RunIdentity) => service.agents.run(runId),false,true),
];
const taskScopes: Record<string,string> = { "tasks/get": "agents:read", "tasks/update": "agents:respond", "tasks/cancel": "agents:cancel" };
export function agentTaskScope(method: unknown) { return typeof method === "string" && Object.hasOwn(taskScopes,method) ? taskScopes[method] : undefined; }
const taskIdentity = z.object({ taskId: z.uuid() });
const update = inputUpdate.extend(taskIdentity.shape).extend({ _meta: z.unknown().optional() });

/** The SDK validates the common HTTP envelope. The Tasks extension owns the
 * capability negotiation, routing key and its polymorphic result shape. */
export async function agentTaskRequest(request: Request, body: unknown, service: ApiService): Promise<Response | undefined> {
  if (request.method !== "POST" || !body || typeof body !== "object" || Array.isArray(body)) return;
  const { method, params, id } = body as { method?: string; params?: Record<string, unknown>; id?: unknown };
  const launchRequest = method === "tools/call" && params?.name === "run_agent";
  if (!launchRequest && !agentTaskScope(method)) return;
  const error = (code: number, message: string, data?: unknown, status = 200) => Response.json({
    jsonrpc: "2.0", id: typeof id === "number" || typeof id === "string" ? id : null, error: { code, message, data },
  }, { status, headers: { "Cache-Control": "no-store" } });
  const header = (name: string) => request.headers.get(name) ?? undefined;
  const accepted = (header("Accept") ?? "").split(",").map(value => value.split(";",1)[0].trim());
  if (!accepted.includes("application/json") && !accepted.includes("*/*")) return error(-32600,"Accept must allow application/json.",undefined,406);
  const name = header("Mcp-Name");
  const classified = classifyInboundRequest({ httpMethod: request.method, protocolVersionHeader: header("MCP-Protocol-Version"),
    mcpMethodHeader: header("Mcp-Method"), mcpNameHeader: name, body });
  if (classified.kind === "reject") return error(classified.code,classified.message,classified.data,classified.httpStatus);
  if (classified.kind !== "modern" || classified.messageKind !== "request") return error(-32601,"Agent execution uses the 2026-07-28 MCP Tasks extension.");
  if (!hasTaskClientCapabilityV2(params)) return error(-32021,"Missing required client capability",{
    requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
  });
  if (!launchRequest && name !== params?.taskId) return error(-32602,"Mcp-Name must match params.taskId.");
  const ok = (result: object) => Response.json({ jsonrpc: "2.0", id, result },{ headers: { "Cache-Control": "no-store" } });
  try {
    if (launchRequest) {
      const { agentId, input, idempotencyKey } = launch.parse(params?.arguments);
      const { task } = await service.agents.launch(agentId,input ?? "",idempotencyKey);
      return ok({ resultType: "task", ...task });
    }
    const { taskId } = taskIdentity.parse(params);
    if (method === "tasks/get") return ok({ resultType: "complete", ...await service.agents.task(taskId) });
    if (method === "tasks/cancel") await service.agents.cancel(taskId);
    else await service.agents.respond(taskId,update.parse(params).inputResponses);
    return ok({ resultType: "complete" });
  } catch (cause) {
    if (cause instanceof z.ZodError) return error(-32602,"Invalid Agent request parameters.");
    if (cause instanceof ServiceError) {
      const code = cause.status === 404 || cause.status === 400 ? -32602 : cause.status === 401 || cause.status === 403 ? -32024 : -32603;
      return error(code,cause.message);
    }
    return error(-32603,"Factorize could not complete the Agent request.");
  }
}
