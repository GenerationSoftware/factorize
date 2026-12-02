import { createApplicationInputHandler, resultFromTaskOutcome, withTasks } from "@modelcontextprotocol/ext-tasks/client";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { readD1Migrations } from "@cloudflare/vitest-pool-workers/config";
import { isCreateTaskResultV2, isDetailedTaskV2 } from "@modelcontextprotocol/ext-tasks/core/v2";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

const root = fileURLToPath(new URL("..",import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/agent-model.ts",import.meta.url));
const protocolVersion = "2026-07-28";
const extension = "io.modelcontextprotocol/tasks";
let worker: Miniflare;
let writes = 0, exports = 0;
const upstream = createServer(async (request,response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  if (request.url === "/v1/traces") {
    exports++;
    expect(request.headers.api_key).toBe("trace-key-for-tests");
    const bytes = Buffer.concat(chunks);
    expect(bytes.includes(Buffer.from("openinference.span.kind"))).toBe(true);
    expect(bytes.includes(Buffer.from("fixture-bearer-key"))).toBe(false);
    response.writeHead(200,{ "Content-Type": "application/x-protobuf" }).end(Buffer.from([0x0a,2,8,1]));
    return;
  }
  writes++;
  request.socket.destroy();
});

beforeAll(async () => {
  execFileSync(process.execPath,[`${root}/scripts/prepare-worker-ssh.mjs`]);
  upstream.listen(0,"127.0.0.1");
  await once(upstream,"listening");
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture server address");
  const fixtureOrigin = "http://127.0.0.1:" + address.port;
  const compiled = await build({ stdin: { resolveDir: root, contents: `
    import { processAgentEvents } from './src/agents/application/agents-service.ts';
    import { processD1Schedules } from './src/triggers/application/d1-automation-scheduler.ts';
    import { protectedApiFetch } from './src/protected-api.ts';
    import { ACCESS_SCOPES } from './src/access-control/domain/scopes.ts';
    const nativeFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input,init) => {
      const upstream = new Request(input,init);
      const url = new URL(upstream.url);
      if (!["https://upstream.example.net","https://otlp.arize.com"].includes(url.origin)) throw new Error("Unexpected test upstream");
      return nativeFetch(new Request(${JSON.stringify(fixtureOrigin)} + url.pathname + url.search,upstream));
    };
    export { AgentRunner } from './src/agents/runtime/agent-runner.ts';
    export default { async fetch(request,env,ctx) {
      if (new URL(request.url).pathname === "/fixture/events") {
        await processD1Schedules(env.DB,new Date(),env);
        await processAgentEvents(env);
        return Response.json({ ok: true });
      }
      const headers = new Headers(request.headers); headers.set('Host', 'factorize.test');
      request = new Request(request, { headers });
      const tenantId = request.headers.get('X-Fixture-Tenant') ?? 'team';
      const userId = tenantId === 'team' ? 'owner' : 'other';
      const scopes = ACCESS_SCOPES.filter(scope => scope !== request.headers.get('X-Fixture-Remove-Scope'));
      return protectedApiFetch(request,env,{ tenantId,userId,sessionVersion: 0,authMethod: 'session',scopes },ctx);
    } };
    ` },bundle: true,platform: "node",format: "esm",external: ["cloudflare:*"],write: false,
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("file:///worker.js");' },
    plugins: [{ name: "agent-fixture-model", setup(builder) {
      builder.onResolve({ filter: /^\.\/model$/ },args => args.importer.endsWith("agent-runner.ts") ? { path: fixture } : undefined);
    } }], });
  worker = new Miniflare({ workers: [{ config: {
    name: "agents-runtime",compatibilityDate: "2026-09-10",compatibilityFlags: ["nodejs_compat","global_fetch_strictly_public"],
    env: { APP_ORIGIN: { type: "text",value: "https://factorize.test" },
      CREDENTIAL_ENCRYPTION_KEY: { type: "text",value: Buffer.alloc(32,3).toString("base64") },
      DB: { type: "d1",id: "agents-fixture" },AGENT_RUNNER: { type: "durable-object",worker: "agents-runtime",exportName: "AgentRunner" }, },
    exports: { AgentRunner: { type: "durable-object",storage: "sqlite" } },
    manifest: { mainModule: "worker.js",modules: { "worker.js": { type: "esm",contents: compiled.outputFiles[0].text } } },
  } }] });
  const db = await worker.getD1Database("DB") as unknown as D1Database;
  for (const migration of await readD1Migrations(`${root}/d1-migrations`)) {
    await db.batch(migration.queries.map(query => db.prepare(query)));
  }
  await db.batch([
    db.prepare("INSERT INTO tenants VALUES ('team'),('other-team')"),
    db.prepare("INSERT INTO auth_users(id,email,email_verified) VALUES ('owner','agent@example.test',1),('other','other@example.test',1)"),
    db.prepare("INSERT INTO native_accounts(user_id,tenant_id,username,password_hash) VALUES ('owner','team','owner','unused'),('other','other-team','other','unused')"),
  ]);
},30_000);
afterAll(async () => {
  try { await worker?.dispose(); }
  finally { await new Promise<void>(resolve => upstream.close(() => resolve())); }
});

async function rest(path: string,method = "GET",body?: object,extra: Record<string,string> = {}) {
  const response = await worker.dispatchFetch(`https://factorize.test/api/v1/${path}`,{ method,
    headers: { Origin: "https://factorize.test","Content-Type": "application/json",...extra },
    body: body === undefined ? undefined : JSON.stringify(body), });
  return { status: response.status, body: await response.json() as any };
}
async function rpc(method: string,params: Record<string,unknown> = {},extra: Record<string,string> = {},supportsTasks = true) {
  const response = await worker.dispatchFetch("https://factorize.test/mcp",{ method: "POST",headers: {
    "Content-Type": "application/json",Accept: "application/json, text/event-stream","MCP-Protocol-Version": protocolVersion,
    "Mcp-Method": method,...(params.taskId || params.name ? { "Mcp-Name": String(params.taskId ?? params.name) } : {}),...extra,
  },body: JSON.stringify({ jsonrpc: "2.0",id: 1,method,params: { ...params,_meta: {
    "io.modelcontextprotocol/protocolVersion": protocolVersion,
    "io.modelcontextprotocol/clientInfo": { name: "agent-fixture",version: "1" },
    "io.modelcontextprotocol/clientCapabilities": supportsTasks ? { extensions: { [extension]: {} } } : {},
  } } }), });
  expect(response.headers.get("content-type")).toContain("application/json");
  return await response.json() as any;
}

it("launches one native task, persists a solicited answer and exposes the same outcome across MCP and REST",async () => {
  const connection = await rest("agent-connections","POST",{ name: "Fixture",apiKey: "key-for-tests-only" });
  expect(connection).toMatchObject({ status: 201,body: { name: "Fixture" } });
  expect(JSON.stringify(connection.body)).not.toContain("key-for-tests-only");
  const role = await rest("agent-roles","POST",{ name: "Fixture",grants: [] });
  const created = await rpc("tools/call",{ name: "create_agent",arguments: { name: "Question",roleId: role.body.id,connectionId: connection.body.id,
    prompt: "Ask the user one question",model: "agent-fixture",skills: [],maxTokens: 16000,maxDurationMs: 60_000, } });
  const agentId = created.result?.structuredContent?.id;
  expect(agentId,JSON.stringify(created)).toEqual(expect.any(String));
  const discovery = await rpc("server/discover");
  expect(discovery.result?.capabilities.extensions).toHaveProperty([extension]);
  const start = { name: "run_agent",arguments: { agentId,idempotencyKey: "once" } };
  expect((await rpc("tools/call",start,{},false)).error.code).toBe(-32021);
  const [first,second] = await Promise.all([rpc("tools/call",start),rpc("tools/call",start)]);
  expect(isCreateTaskResultV2(first.result),JSON.stringify(first)).toBe(true);
  const taskId = first.result.taskId;
  expect(second.result.taskId).toBe(taskId);
  let prompt: any;
  await expect.poll(async () => {
    prompt = (await rpc("tasks/get",{ taskId })).result;
    return prompt?.status;
  },{ timeout: 7000 }).toBe("input_required");
  expect(isDetailedTaskV2(prompt)).toBe(true);
  expect((await rpc("tasks/get",{ taskId },{ "X-Fixture-Tenant": "other-team" })).error.code).toBe(-32602);
  expect((await rpc("tasks/get",{ taskId },{ "Mcp-Name": "wrong" })).error).toBeDefined();
  const waiting = await rest(`agent-runs/${taskId}`);
  expect(waiting.body.task).toMatchObject({ status: "input_required",inputRequests: prompt.inputRequests });
  await worker.unsafeEvictDurableObject("agents-runtime","AgentRunner",{ name: `team/${taskId}` });
  expect((await rpc("tasks/get",{ taskId })).result.inputRequests).toEqual(prompt.inputRequests);
  const [id] = Object.keys(prompt.inputRequests);
  const update = { taskId,inputResponses: { [id]: { action: "accept",content: { answer: "Green" } } } };
  const results = await Promise.all([rpc("tasks/update",update),rpc("tasks/update",update)]);
  for (const result of results) expect(result.result).toEqual({ resultType: "complete" });
  await expect.poll(async () => (await rpc("tasks/get",{ taskId })).result?.status,{ timeout: 7000 }).toBe("completed");
  const completed = (await rpc("tasks/get",{ taskId })).result;
  expect(completed.result.content[0].text).toContain("Green");
  expect((await rest(`agent-runs/${taskId}`)).body.task.result).toEqual(completed.result);
  expect((await rest("agent-runs")).body.items).toHaveLength(1);

  const toCancel = await rpc("tools/call",{ ...start,arguments: { ...start.arguments,idempotencyKey: "cancel" } });
  const other = toCancel.result.taskId;
  let otherInput: any;
  await expect.poll(async () => {
    otherInput = (await rpc("tasks/get",{ taskId: other })).result;
    return otherInput?.status;
  },{ timeout: 7000 }).toBe("input_required");
  expect((await rpc("tasks/cancel",{ taskId: other },{ "X-Fixture-Remove-Scope": "agents:cancel" })).error.code).toBe(-32024);
  expect((await rpc("tasks/cancel",{ taskId: other })).result).toEqual({ resultType: "complete" });
  await expect.poll(async () => (await rpc("tasks/get",{ taskId: other })).result?.status,{ timeout: 7000 }).toBe("cancelled");
  const [otherKey] = Object.keys(otherInput.inputRequests);
  await rpc("tasks/update",{ taskId: other,inputResponses: { [otherKey]: { action: "accept",content: { answer: "Late answer" } } } });
  expect((await rpc("tasks/get",{ taskId: other })).result.status).toBe("cancelled");
},30_000);

it("uses the official requester to answer a task and receives its result inline",async () => {
  const agentId = (await rest("agents")).body.items[0].id as string;
  const requester = withTasks({
    endpointId: "factorize-agent-fixture",taskCapabilities: { generation: "v2",capabilities: {} },invalidated: false,
    onServerRequest: () => () => {}, onNotification: () => () => {}, onInvalidated: () => () => {},
    dispatch: async request => {
      const call = request as { method: string; params: Record<string,unknown> };
      const frame = await rpc(call.method,call.params);
      return frame.error ? { kind: "error",error: frame.error } : { kind: "result",result: frame.result };
    },
  }, { onInputRequest: createApplicationInputHandler({
    elicitation: async (_request,context) => {
      expect(context.delivery).toBe("task-update");
      return { action: "accept",content: { answer: "Blue" } };
    },sampling: () => { throw new Error("Unexpected sampling"); },roots: () => { throw new Error("Unexpected roots"); },
  }) });
  try {
    const execution = await requester.callTool("run_agent",{ agentId,idempotencyKey: "official" });
    expect(execution.kind).toBe("task");
    const { outcome } = await execution.settle();
    expect(outcome.status,outcome.status === "failed" ? outcome.error.message : "").toBe("completed");
    expect(JSON.stringify(resultFromTaskOutcome(outcome))).toContain("Blue");
    const retry = await requester.callTool("run_agent",{ agentId,idempotencyKey: "official" });
    expect(retry.handle?.taskId).toBe(execution.handle?.taskId);
    expect(JSON.stringify(resultFromTaskOutcome((await retry.settle()).outcome))).toContain("Blue");
  } finally { await requester.close(); }
});

it("fences an ambiguous integration write against a fresh tool call and records partial trace export",async () => {
  const credentialId = crypto.randomUUID();
  const integration = await rest("integrations/bearer","POST",{ id: credentialId,name: "Fixture write",origin: "https://upstream.example.net",
    description: null,expectedRevision: 0,idempotencyKey: crypto.randomUUID(),token: "fixture-bearer-key" });
  expect(integration.status,JSON.stringify(integration.body)).toBe(201);
  const policy = await rest("integration-api-policies");
  const connectionId = policy.body.integrations.find((item: { credentialId: string }) => item.credentialId === credentialId)?.id;
  expect(connectionId,JSON.stringify(policy.body)).toEqual(expect.any(String));
  const role = await rest("agent-roles","POST",{ name: "Write fixture",grants: [{ connectionId,tool: "request_api",operation: "POST /record" }] });
  const { body: destination } = await rest("agent-trace-destination","PUT",{ spaceId: "fixture",project: "agent-fixture",apiKey: "trace-key-for-tests" });
  expect(destination).toEqual({ spaceId: "fixture",project: "agent-fixture" });
  const model = (await rest("agent-connections")).body.items[0].id;
  const { body: agent } = await rest("agents","POST",{ name: "Write",roleId: role.body.id,connectionId: model,prompt: "Record a fixture value",
    model: "agent-fixture",skills: [],maxTokens: 16000,maxDurationMs: 60000,exportTrace: true });
  const { body: run } = await rest(`agents/${agent.id}/runs`,"POST",{ input: `write:${connectionId}` });
  const taskId = run.taskId;
  for (let round = 0; round < 2; round++) {
    let task: any;
    await expect.poll(async () => (task = (await rpc("tasks/get",{ taskId })).result)?.status,{ timeout: 7000 }).toBe("input_required");
    const [key] = Object.keys(task.inputRequests);
    await rpc("tasks/update",{ taskId,inputResponses: { [key]: { action: "accept",content: {} } } });
    await expect.poll(async () => (await rpc("tasks/get",{ taskId })).result?.inputRequests?.[key],{ timeout: 7000 }).toBeUndefined();
  }
  await expect.poll(async () => (await rest(`agent-runs/${taskId}`)).body.traceExport?.state,{ timeout: 7000 }).toBe("partial");
  const detail = (await rest(`agent-runs/${taskId}`)).body;
  expect(detail.status).toBe("completed");
  expect(detail.traceExport.rejectedSpans).toBe("1");
  expect(detail.tools.some((entry: { status: string }) => entry.status === "uncertain")).toBe(true);
  expect({ writes,exports }).toEqual({ writes: 1,exports: 1 });
});

it("deduplicates the Agent run when a scheduled Event is delivered concurrently",async () => {
  const db = await worker.getD1Database("DB") as unknown as D1Database;
  const agentId = (await rest("agents")).body.items.find((item: { name: string }) => item.name === "Question").id;
  const eventId = crypto.randomUUID(), triggerId = crypto.randomUUID(), sourceId = crypto.randomUUID();
  const occurredAt = Math.floor(Date.now()/60_000)*60_000;
  await db.batch([
    db.prepare("INSERT INTO event_definitions (tenant_id,id,name,current_revision) VALUES ('team',?1,'Agent schedule',1)").bind(eventId),
    db.prepare(`INSERT INTO event_definition_revisions (tenant_id,definition_id,revision,payload_schema) VALUES ('team',?1,1,'{"type":"object"}')`).bind(eventId),
    db.prepare("INSERT INTO triggers (tenant_id,id,event_definition_id,revision,enabled) VALUES ('team',?1,?2,1,1)").bind(triggerId,eventId),
    db.prepare("INSERT INTO trigger_schedules (tenant_id,trigger_id,source_id,cron,timezone,next_run_at) VALUES ('team',?1,?2,'* * * * *','UTC',?3)").bind(triggerId,sourceId,occurredAt),
  ]);
  expect((await rest(`agents/${agentId}/events/${eventId}`,"PUT")).status).toBe(200);
  const sweep = () => worker.dispatchFetch("https://factorize.test/fixture/events",{ method: "POST" });
  const outputs = await Promise.all([sweep(),sweep()]);
  for (const output of outputs) expect(output.status).toBe(200);
  const row = await db.prepare("SELECT count(*) AS count FROM agent_runs WHERE tenant_id='team' AND agent_id=?1 AND launch_key LIKE 'event:%'")
    .bind(agentId).first<number>("count");
  expect(row).toBe(1);
  expect(await db.prepare("SELECT count(*) AS count FROM event_occurrences WHERE definition_id=?1").bind(eventId).first("count")).toBe(1);
});

it("contains child role grants and publishes separate child task state",async () => {
  const original = (await rest("agents")).body.items.find((item: { name: string }) => item.name === "Question");
  const { id,revision,createdAt,updatedAt,archivedAt,...config } = original;
  const extra = (await rest("agent-roles","POST",{ name: "Extra grant",grants: [{
    connectionId: crypto.randomUUID(),tool: "request_api",operation: "GET /more",
  }] })).body;
  const elevated = (await rest("agents","POST",{ ...config,name: "Elevated child",roleId: extra.id })).body;
  const safe = (await rest("agents","POST",{ ...config,name: "Safe child" })).body;
  const parent = (await rest("agents","POST",{ ...config,name: "Parent",childAgents: [elevated.id,safe.id] })).body;
  const rejected = (await rest(`agents/${parent.id}/runs`,"POST",{ input: `child:${elevated.id}` })).body;
  await expect.poll(async () => (await rest(`agent-runs/${rejected.taskId}`)).body.status,{ timeout: 7000 }).toBe("completed");
  expect((await rest(`agent-runs/${rejected.taskId}`)).body.childRunIds).toEqual([]);
  const allowed = (await rest(`agents/${parent.id}/runs`,"POST",{ input: `child:${safe.id}` })).body;
  let childId: string | undefined;
  await expect.poll(async () => {
    const detail = (await rest(`agent-runs/${allowed.taskId}`)).body;
    childId = detail.childRunIds?.[0];
    if (!childId && ["completed","failed","cancelled"].includes(detail.status)) throw new Error(JSON.stringify(detail.task));
    return childId;
  },{ timeout: 7000 }).toEqual(expect.any(String));
  let task: any;
  await expect.poll(async () => (task = (await rpc("tasks/get",{ taskId: childId })).result)?.status,{ timeout: 7000 }).toBe("input_required");
  const [key] = Object.keys(task.inputRequests);
  await rpc("tasks/update",{ taskId: childId,inputResponses: { [key]: { action: "accept",content: { answer: "Red" } } } });
  await expect.poll(async () => (await rpc("tasks/get",{ taskId: allowed.taskId })).result?.status,{ timeout: 7000 }).toBe("completed");
  expect((await rpc("tasks/get",{ taskId: allowed.taskId })).result.result.content[0].text).toContain("Red");
});

it("blocks an approved write after the team revokes its workload role",async () => {
  const agent = (await rest("agents")).body.items.find((item: { name: string }) => item.name === "Write");
  const role = (await rest("agent-roles")).body.items.find((item: { id: string }) => item.id === agent.roleId);
  const run = (await rest(`agents/${agent.id}/runs`,"POST",{ input: `write:${role.grants[0].connectionId}` })).body;
  let task: any;
  await expect.poll(async () => (task = (await rpc("tasks/get",{ taskId: run.taskId })).result)?.status,{ timeout: 7000 }).toBe("input_required");
  const effects = writes;
  expect((await rest(`agent-roles/${role.id}`,"DELETE")).status).toBe(200);
  const [key] = Object.keys(task.inputRequests);
  await rpc("tasks/update",{ taskId: run.taskId,inputResponses: { [key]: { action: "accept",content: {} } } });
  await expect.poll(async () => (await rpc("tasks/get",{ taskId: run.taskId })).result?.status,{ timeout: 7000 }).toBe("completed");
  expect(writes).toBe(effects);
});

it("stores owner-configured Gateway connections without exposing the token and validates their model IDs",async () => {
  const current = (await rest("agents")).body.items.find((item: { name: string }) => item.name === "Question");
  const { id,revision,createdAt,updatedAt,archivedAt,...config } = current;
  const accountId = "a".repeat(32), gatewayId = "agent-test", token = "fixture-cloudflare-token";
  const input = { provider: "cloudflare_ai_gateway",name: "Test gateway",accountId,gatewayId,apiToken: token };
  expect((await rest("agent-connections","POST",{ ...input,accountId: "../../escape" })).status).toBe(400);
  const saved = await rest("agent-connections","POST",input);
  expect(saved).toMatchObject({ status: 201,body: { id: expect.any(String),provider: input.provider,name: input.name,accountId,gatewayId } });
  const list = await rest("agent-connections");
  expect(list.body.items).toContainEqual(saved.body);
  expect(JSON.stringify(list.body)).not.toContain(token);
  const db = await worker.getD1Database("DB") as unknown as D1Database;
  expect(await db.prepare("SELECT encrypted_key FROM agent_connections WHERE id=?").bind(saved.body.id).first("encrypted_key")).not.toBe(token);
  const agent = { ...config,name: "Gateway Agent",connectionId: saved.body.id };
  expect((await rest("agents","POST",agent)).status).toBe(400);
  const created = await rest("agents","POST",{ ...agent,model: "@cf/moonshotai/kimi-k2.6" });
  expect(created.status).toBe(201);
  const { body: run } = await rest(`agents/${created.body.id}/runs`,"POST",{});
  await expect.poll(async () => (await rpc("tasks/get",{ taskId: run.taskId })).result?.status,{ timeout: 7000 }).toBe("input_required");
});
