import { afterEach, expect, it, vi } from "vitest";
import { agentModels } from "../src/agents/runtime/model";

const accountId = "a".repeat(32);
const gateway = { accountId,gatewayId: "agent-test",modelId: "google/gemini-3-flash" };

afterEach(() => vi.unstubAllGlobals());

it("routes a metered Responses request through the selected Cloudflare AI Gateway",async () => {
  const requests: Array<{ url: string; headers: Headers; body: Record<string,unknown> }> = [];
  vi.stubGlobal("fetch",async (input: RequestInfo | URL,init?: RequestInit) => {
    const request = new Request(input,init);
    requests.push({ url: request.url,headers: request.headers,body: await request.json() as Record<string,unknown> });
    expect(request.redirect).toBe("manual");
    const events = [
      { type: "response.output_item.added",item: { type: "message",id: "msg_fixture",role: "assistant",content: [] } },
      { type: "response.content_part.added",part: { type: "output_text",text: "",annotations: [] } },
      { type: "response.output_text.delta",delta: "Gateway fixture answer" },
      { type: "response.output_item.done",item: { type: "message",id: "msg_fixture",role: "assistant",
        content: [{ type: "output_text",text: "Gateway fixture answer",annotations: [] }] } },
      { type: "response.completed",response: { id: "resp_fixture",status: "completed",model: gateway.modelId,output: [],
        usage: { input_tokens: 9,output_tokens: 4,total_tokens: 13 } } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),{
      headers: { "Content-Type": "text/event-stream" }, });
  });
  const before = vi.fn(async () => 128);
  const receipt = vi.fn(async () => {});
  const models = await agentModels("fixture-cloudflare-token",before,receipt,gateway);
  const model = models.getModel("openai",gateway.modelId)!;
  const result = await models.completeSimple(model,{ messages: [{ role: "user",content: "fixture prompt",timestamp: 1 }] });
  expect(result.stopReason).toBe("stop");
  expect(result.content).toEqual([expect.objectContaining({ type: "text",text: "Gateway fixture answer" })]);
  expect(requests).toHaveLength(1);
  const [request] = requests;
  expect(request.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/responses`);
  expect(request.headers.get("Authorization")).toBe("Bearer fixture-cloudflare-token");
  expect(request.headers.get("cf-aig-gateway-id")).toBe("agent-test");
  expect(request.headers.get("cf-aig-collect-log-payload")).toBe("false");
  expect(request.body).toMatchObject({ model: gateway.modelId,max_output_tokens: 128,stream: true });
  expect(before).toHaveBeenCalledTimes(1);
  expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ usage: expect.objectContaining({ input: 9,output: 4 }) }),expect.any(Number));
});
