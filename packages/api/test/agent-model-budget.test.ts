import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { agentModels, RunBudgetDenied } from "../src/agents/runtime/model";

const { upstream } = vi.hoisted(() => ({ upstream: vi.fn() }));
vi.mock("@earendil-works/pi-ai/providers/openai",async () => {
  const { fauxProvider } = await import("@earendil-works/pi-ai");
  return { openaiProvider: () => {
    const { provider } = fauxProvider({ provider: "openai",models: [{ id: "budget-fixture" }] });
    return { ...provider,streamSimple: upstream };
  } };
});

it("denies a model request before upstream dispatch when its token budget is exhausted",async () => {
  const receipt = vi.fn();
  const models = await agentModels("local-key",async () => { throw new RunBudgetDenied("Budget exhausted"); },receipt);
  const model = models.getModel("openai","budget-fixture")!;
  const result = await models.completeSimple(model,{ messages: [{ role: "user",content: "fixture prompt",timestamp: 1 }] });
  expect(result).toMatchObject({ stopReason: "error",errorMessage: "Budget exhausted" });
  expect(upstream).not.toHaveBeenCalled();
  expect(receipt).not.toHaveBeenCalled();
});

it("bounds the model output budget and records usage",async () => {
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage("fixture answer")]);
  upstream.mockImplementation(faux.provider.streamSimple);
  const receipt = vi.fn(async () => {});
  const models = await agentModels("local-key",async () => 128,receipt);
  const model = models.getModel("openai","budget-fixture")!;
  const result = await models.completeSimple(model,{ messages: [{ role: "user",content: "fixture prompt",timestamp: 1 }] },{ maxTokens: 1000 });
  expect(result.content).toEqual([{ type: "text",text: "fixture answer" }]);
  expect(upstream.mock.calls[0][2].maxTokens).toBe(128);
  expect(receipt).toHaveBeenCalledTimes(1);
});
