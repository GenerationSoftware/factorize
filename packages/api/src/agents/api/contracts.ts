import { z } from "zod";

const name = z.string().trim().min(1).max(100);
const timestamp = z.iso.datetime();
export const agentId = z.object({ agentId: z.uuid() });
export const runId = z.object({ runId: z.uuid() });
export const roleId = z.object({ roleId: z.uuid() });
export const connectionId = z.object({ connectionId: z.uuid() });
export const revision = z.object({ revision: z.number().int().positive().optional() });
export const agentGrant = z.object({
  connectionId: z.uuid(),
  tool: z.literal("request_api"),
  operation: z.string().regex(/^(GET|POST|PUT|PATCH|DELETE) \/[^?#]*$/).max(500),
}).strict();
export const roleInput = z.object({ name, grants: z.array(agentGrant).max(100) }).strict();
export const roleUpdate = roleInput.extend(revision.shape);
export const roleView = roleInput.extend({ id: z.uuid(), revision: z.number().int(), archivedAt: timestamp.nullable() });
const price = z.number().finite().nonnegative().max(10000);
const pricing = z.object({ inputUsdPerMillion: price,outputUsdPerMillion: price }).optional();
const gatewayFields = {
  accountId: z.string().trim().regex(/^[a-f0-9]{32}$/i),
  gatewayId: z.string().trim().regex(/^[a-zA-Z0-9_-]+$/).max(100),
};
export const connectionInput = z.union([
  z.object({ provider: z.literal("openai").optional(),name,apiKey: z.string().trim().min(8).max(1024),pricing }).strict(),
  z.object({ provider: z.literal("cloudflare_ai_gateway"),name,...gatewayFields,
    apiToken: z.string().trim().min(8).max(1024).regex(/^\S+$/),pricing }).strict(),
]);
export const connectionView = z.discriminatedUnion("provider",[
  z.object({ id: z.uuid(),name,provider: z.literal("openai") }),
  z.object({ id: z.uuid(),name,provider: z.literal("cloudflare_ai_gateway"),...gatewayFields }),
]);
export const directModelId = /^[a-zA-Z0-9._-]+$/;
export const gatewayModelId = /^(?:@cf\/)?[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
export const traceDestinationInput = z.object({ spaceId: z.string().trim().min(1).max(256).regex(/^[a-zA-Z0-9_+=/-]+$/),
  project: name,apiKey: z.string().trim().min(8).max(1024) }).strict();
export const traceDestinationView = traceDestinationInput.omit({ apiKey: true });
export const traceExportView = z.object({ state: z.enum(["pending","sending","accepted","partial","failed","disabled"]),
  rejectedSpans: z.string().optional(),httpStatus: z.number().int().optional(), });

export const agentInput = z.object({
  name,
  prompt: z.string().trim().min(1).max(16_000),
  connectionId: z.uuid(),
  model: z.string().trim().max(200).refine(id => directModelId.test(id) || gatewayModelId.test(id),"Invalid model ID"),
  roleId: z.uuid(),
  skills: z.array(z.string().max(250)).max(20),
  exportTrace: z.boolean().optional(),
  childAgents: z.array(z.uuid()).max(4).optional(),
  maxTokens: z.number().int().min(128).max(128_000),
  maxDurationMs: z.number().int().min(1000).max(3_600_000),
}).strict();
export const agentUpdate = agentInput.extend(revision.shape);
export const agentView = agentInput.extend({
  id: z.uuid(), revision: z.number().int(), createdAt: timestamp, updatedAt: timestamp, archivedAt: timestamp.nullable(),
});
export const launchInput = z.object({ input: z.string().max(16_000).optional(), idempotencyKey: z.string().trim().min(1).max(150).optional() }).strict();
export const eventLaunchInput = z.object({ eventId: z.uuid() }).strict();
export const pageInput = z.object({ limit: z.coerce.number().int().min(1).max(100).optional(), cursor: z.string().max(150).optional() });
export const runListInput = pageInput.extend({ agentId: z.uuid().optional() });
export const taskStatus = z.enum(["working", "input_required", "completed", "failed", "cancelled"]);
export const inputRequest = z.object({
  method: z.literal("elicitation/create"),
  params: z.object({
    mode: z.literal("form"),
    message: z.string(),
    requestedSchema: z.object({ type: z.literal("object"), properties: z.record(z.string(), z.object({ type: z.literal("string"), title: z.string().optional() })),
      required: z.array(z.string()).optional(), }),
  }),
});
export const inputResponse = z.discriminatedUnion("action", [
  z.object({ action: z.literal("accept"), content: z.record(z.string().max(100), z.string().max(4000)).refine(value => Object.keys(value).length <= 10).optional() }).strict(),
  z.object({ action: z.literal("decline") }).strict(),
  z.object({ action: z.literal("cancel") }).strict(),
]);
export const inputUpdate = z.object({ inputResponses: z.record(z.uuid(), inputResponse).refine(value => Object.keys(value).length <= 20) }).strict();
export const taskView = z.object({
  taskId: z.uuid(), status: taskStatus, statusMessage: z.string().optional(),
  createdAt: timestamp, lastUpdatedAt: timestamp, ttlMs: z.null(), pollIntervalMs: z.number().int(),
  inputRequests: z.record(z.string(), inputRequest).optional(),
  result: z.object({ resultType: z.literal("complete"), content: z.array(z.object({ type: z.literal("text"), text: z.string() })), isError: z.boolean().optional() }).optional(),
  error: z.object({ code: z.number().int(), message: z.string() }).optional(),
});
export const runSummary = taskView.pick({ taskId: true, status: true, statusMessage: true, createdAt: true, lastUpdatedAt: true }).extend({
  agentId: z.uuid(), agentName: z.string(), parentRunId: z.uuid().optional(),
});
export const runPage = z.object({ items: z.array(runSummary), nextCursor: z.string().nullable() });
export const runView = runSummary.extend({
  task: taskView,
  configuration: agentView,
  childRunIds: z.array(z.uuid()).optional(),
  pinnedSkills: z.array(z.object({ uri: z.string(), digest: z.string() })),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string(), truncated: z.boolean() })),
  tools: z.array(z.object({ name: z.string(), status: z.enum(["working", "completed", "failed", "uncertain"]), durationMs: z.number().optional(), startedAt: z.number().optional() })),
  usage: z.object({ inputTokens: z.number(), outputTokens: z.number(), costUsd: z.number().nullable(), costSource: z.enum(["configured","catalog","provider"]).optional() }),
  traceExport: traceExportView.optional(),
});
export type AgentInput = z.infer<typeof agentInput>;
export type AgentView = z.infer<typeof agentView>;
export type RoleInput = z.infer<typeof roleInput>;
export type TaskView = z.infer<typeof taskView>;
export type InputRequest = z.infer<typeof inputRequest>;
export type InputResponse = z.infer<typeof inputResponse>;
export type RunView = z.infer<typeof runView>;

export type ConnectionInput = z.infer<typeof connectionInput>;
export type TraceDestinationInput = z.infer<typeof traceDestinationInput>;
