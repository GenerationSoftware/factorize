import { test, expect } from "./fixtures.mjs";

const agentId = "f1c23000-7cd0-472c-b1f8-16ae05a50c18";
const runId = "aa4ca5a1-f464-4386-8a7f-19a0893cb393";
const inputId = "1ed3c71f-9bc3-49d4-9f2d-c074abe6b388";
const time = "2026-12-02T20:00:00.000Z";
const agent = { id: agentId, name: "Color check", prompt: "Ask for a color", model: "fixture", revision: 1,
  roleId: agentId, connectionId: agentId, skills: [], maxTokens: 1000, maxDurationMs: 60000, createdAt: time, updatedAt: time, archivedAt: null };

function run(status) {
  const fields = { taskId: runId, status, createdAt: time, lastUpdatedAt: time };
  return { ...fields, agentId, agentName: agent.name, configuration: agent, pinnedSkills: [], messages: [], tools: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: null }, task: { ...fields, ttlMs: null, pollIntervalMs: 1000,
      ...(status === "input_required" ? { inputRequests: { [inputId]: { method: "elicitation/create", params: { mode: "form",
        message: "Which color?", requestedSchema: { type: "object", properties: { answer: { type: "string", title: "Color" } } } } } } } : {}),
      ...(status === "completed" ? { result: { resultType: "complete", content: [{ type: "text", text: "Recorded Green" }] } } : {}), } };
}

test("launches and answers an Agent run through the common API", async ({ page, origin }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/v1/session", route => route.fulfill({ json: { authenticated: true, user: { id: "owner" },
    team: { id: "team", name: "Team", role: "owner" }, capabilities: ["agents:read","agents:run","agents:respond"] } }));
  await page.route("**/api/v1/agents", route => route.fulfill({ json: { items: [agent] } }));
  for (const path of ["agent-roles", "agent-connections", "agent-runs*"]) {
    await page.route(`**/api/v1/${path}`, route => route.fulfill({ json: { items: [], nextCursor: null } }));
  }
  await page.route("**/api/v1/agent-trace-destination", route => route.fulfill({ json: { destination: null } }));
  let launched = 0, answered = 0;
  let status = "input_required";
  await page.route(`**/api/v1/agents/${agentId}/runs`, route => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON().idempotencyKey).toEqual(expect.any(String));
    launched++;
    return route.fulfill({ status: 202, json: run("working") });
  });
  await page.route(`**/api/v1/agent-runs/${runId}`, route => route.fulfill({ json: run(status) }));
  await page.route(`**/api/v1/agent-runs/${runId}/input`, route => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({ inputResponses: { [inputId]: { action: "accept", content: { answer: "Green" } } } });
    answered++;
    status = "completed";
    return route.fulfill({ json: run(status).task });
  });
  await page.goto(origin + "/agents");
  await page.getByRole("button", { name: "Run Agent", exact: true }).click();
  await expect(page).toHaveURL(origin + `/agents/runs/${runId}`);
  await expect(page.getByText("Which color?", { exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Color" }).fill("Green");
  await page.getByRole("button", { name: "Send answer" }).click();
  await expect(page.getByText("Recorded Green", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Input required" })).toHaveCount(0);
  expect({ launched, answered }).toEqual({ launched: 1, answered: 1 });
});

test("configures Cloudflare AI Gateway with its own credential fields", async ({ page, origin }) => {
  await page.route("**/api/v1/session", route => route.fulfill({ json: { authenticated: true,user: { id: "owner" },
    team: { id: "team",name: "Team",role: "owner" },capabilities: ["agents:read","agents:assign"] } }));
  for (const path of ["agents","agent-roles","agent-runs*"]) {
    await page.route(`**/api/v1/${path}`,route => route.fulfill({ json: { items: [],nextCursor: null } }));
  }
  await page.route("**/api/v1/agent-trace-destination",route => route.fulfill({ json: { destination: null } }));
  const accountId = "a".repeat(32), gatewayId = "agent-test";
  await page.route("**/api/v1/agent-connections",route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { items: [] } });
    expect(route.request().postDataJSON()).toEqual({ name: "Gateway fixture",provider: "cloudflare_ai_gateway",accountId,gatewayId,apiToken: "fixture-token" });
    return route.fulfill({ status: 201,json: { id: agentId,name: "Gateway fixture",provider: "cloudflare_ai_gateway",accountId,gatewayId } });
  });
  await page.goto(origin + "/agents");
  await page.getByText("Configure model connections and workload roles",{ exact: true }).click();
  await page.getByRole("combobox",{ name: "Provider",exact: true }).selectOption("cloudflare_ai_gateway");
  await page.getByLabel("Connection name",{ exact: true }).fill("Gateway fixture");
  await page.getByLabel("Cloudflare account ID",{ exact: true }).fill(accountId);
  await page.getByLabel("Gateway ID",{ exact: true }).fill(gatewayId);
  await page.getByLabel("Cloudflare API token",{ exact: true }).fill("fixture-token");
  await page.getByRole("button",{ name: "Add connection",exact: true }).click();
  await expect(page.getByText("Connection saved.",{ exact: true })).toBeVisible();
});
