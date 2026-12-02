import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";

export class RunBudgetDenied extends Error {}
export async function agentModels(key: string,_before: unknown,_receipt: unknown,gateway?: { accountId: string; gatewayId: string; modelId: string }) {
  if (gateway && (gateway.accountId !== "a".repeat(32) || gateway.gatewayId !== "agent-test" || key !== "fixture-cloudflare-token")) {
    throw new Error("Unexpected AI Gateway fixture configuration");
  }
  const faux = fauxProvider({ provider: "openai",models: [{ id: gateway?.modelId ?? "agent-fixture" }] });
  const step: FauxResponseFactory = context => {
    const results = context.messages.filter(message => message.role === "toolResult");
    const user = context.messages.find(message => message.role === "user");
    const prompt = typeof user?.content === "string" ? user.content : user?.content.map(item => item.type === "text" ? item.text : "").join("");
    if (prompt?.startsWith("child:") && results.length === 0) {
      return fauxAssistantMessage(fauxToolCall("run_child_agent",{ agentId: prompt.slice(6),input: "Ask a color" },{ id: "child" }),{ stopReason: "toolUse" });
    }
    if (prompt?.startsWith("write:") && results.length < 2) {
      return fauxAssistantMessage(fauxToolCall("request_api",{ connectionId: prompt.slice(6),method: "POST",path: "/record",body: "{}" },{ id: `write-${results.length}` }),{ stopReason: "toolUse" });
    }
    const answer = results.at(-1);
    if (answer) return fauxAssistantMessage(`Received ${JSON.stringify(answer.content)}`);
    return fauxAssistantMessage(fauxToolCall("request_input",{ message: "Which color?" },{ id: "question" }),{ stopReason: "toolUse" });
  };
  faux.setResponses([step,step,step]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}
