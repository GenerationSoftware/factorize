import protobuf from "protobufjs/minimal.js";
import { decrypt } from "../../crypto";
import { fetchWithoutRedirects } from "../../transport/http/fetch-without-redirects";
import type { Env } from "../../types";
import { sendTraceBatch } from "../application/trace-export";
import type { AgentRun } from "../storage/d1-agents";

type Attributes = Record<string,string | number | boolean>;
function attributes(writer: protobuf.Writer, tag: number, fields: Attributes) {
  for (const [key,value] of Object.entries(fields)) {
    const pair = writer.uint32(tag).fork().uint32(10).string(key).uint32(18).fork();
    if (typeof value === "string") pair.uint32(10).string(value);
    else if (typeof value === "boolean") pair.uint32(16).bool(value);
    else if (Number.isSafeInteger(value)) pair.uint32(24).int64(value);
    else pair.uint32(33).double(value);
    pair.ldelim().ldelim();
  }
}
function nanos(ms: number) { return (BigInt(Math.round(ms))*1_000_000n).toString(); }

export function traceBody(run: AgentRun,project: string) {
  const { state,snapshot } = run;
  const traceId = Uint8Array.from(run.id.replaceAll("-", "").match(/.{2}/g) ?? [],s => parseInt(s,16));
  const spanId = traceId.slice(0,8);
  const resourceSpans = protobuf.Writer.create().uint32(10).fork();
  attributes(resourceSpans.uint32(10).fork(),10,{ "service.name": "factorize", "openinference.project.name": project });
  resourceSpans.ldelim();
  const scope = resourceSpans.uint32(18).fork();
  const start = Date.parse(state.task.createdAt), end = Date.parse(state.task.lastUpdatedAt);
  function span(name: string, kind: "AGENT" | "LLM" | "TOOL", startMs: number, endMs: number, failed: boolean, extra: Attributes = {}) {
    const child = kind !== "AGENT";
    scope.uint32(18).fork().uint32(10).bytes(traceId).uint32(18).bytes(child ? crypto.getRandomValues(new Uint8Array(8)) : spanId);
    if (child) scope.uint32(34).bytes(spanId);
    scope.uint32(42).string(name).uint32(48).int32(1).uint32(57).fixed64(nanos(startMs)).uint32(65).fixed64(nanos(endMs));
    attributes(scope,74,{ "openinference.span.kind": kind,...extra });
    scope.uint32(122).fork().uint32(24).int32(failed ? 2 : 1).ldelim().ldelim();
  }
  const usage = state.usage;
  span("Agent run","AGENT",start,end,state.task.status !== "completed",{
    "factorize.run.id": run.id,"factorize.agent.revision": snapshot.agent.revision,"factorize.run.status": state.task.status,
    "llm.token_count.prompt": usage.inputTokens,"llm.token_count.completion": usage.outputTokens,
    ...(usage.costUsd === null ? {} : { "llm.cost.total": usage.costUsd, "factorize.cost.source": usage.costSource ?? "catalog" }),
  });
  for (const call of state.modelCalls ?? []) span("Model inference","LLM",call.startedAt,call.startedAt+call.durationMs,call.failed,{
    "llm.model_name": snapshot.agent.model,"llm.token_count.prompt": call.inputTokens,"llm.token_count.completion": call.outputTokens,
  });
  for (const tool of state.tools) {
    const duration = tool.durationMs ?? 0, startedAt = tool.startedAt ?? Math.max(start,end-duration);
    span(tool.name,"TOOL",startedAt,startedAt+duration,tool.status !== "completed",{ "tool.name": tool.name,"factorize.tool.status": tool.status });
  }
  return scope.ldelim().ldelim().finish();
}

export async function exportAgentTrace(env: Env,run: AgentRun) {
  const config = await env.DB?.prepare("SELECT space_id,project,encrypted_key FROM agent_trace_destinations WHERE tenant_id=?1")
    .bind(run.tenantId).first<{ space_id: string; project: string; encrypted_key: string }>();
  if (!config) return { state: "disabled" as const };
  const key = await decrypt(config.encrypted_key,env.CREDENTIAL_ENCRYPTION_KEY);
  return sendTraceBatch(() => fetchWithoutRedirects("https://otlp.arize.com/v1/traces",{
    method: "POST",headers: { "Content-Type": "application/x-protobuf",space_id: config.space_id,api_key: key },
    body: traceBody(run,config.project).slice().buffer,signal: AbortSignal.timeout(5000),
  }));
}
