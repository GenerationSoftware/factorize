import { createAssistantMessageEventStream, createModels, InMemoryCredentialStore, type AssistantMessage,
  type Model, type Provider, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { fetchWithoutRedirects } from "../../transport/http/fetch-without-redirects";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

type BeforeRequest = (minimum: number) => Promise<number>;
type UsageReceipt = (message: AssistantMessage, reserved: number) => Promise<void>;
type Gateway = { accountId: string; gatewayId: string; modelId: string };

function gatewayProvider(upstream: Provider<"openai-responses">, gateway: Gateway): Provider<"openai-responses"> {
  const baseUrl = `https://api.cloudflare.com/client/v4/accounts/${gateway.accountId}/ai/v1`;
  const catalog = gateway.modelId.startsWith("openai/")
    ? upstream.getModels().find(item => item.id === gateway.modelId.slice("openai/".length)) : undefined;
  const model: Model<"openai-responses"> = {
    ...catalog,id: gateway.modelId,name: gateway.modelId,provider: upstream.id,api: "openai-responses",baseUrl,
    reasoning: catalog?.reasoning ?? false,input: ["text"],contextWindow: catalog?.contextWindow ?? 128_000,
    maxTokens: catalog?.maxTokens ?? 4096,cost: emptyUsage.cost,
    compat: { promptCacheKeyMode: "disabled" },
  };
  return { ...upstream,baseUrl,getModels: () => [model],getAllModels: () => [model] };
}

/** Meter at the provider boundary so denial happens before an upstream request. */
export async function agentModels(key: string, before: BeforeRequest, receipt: UsageReceipt, gateway?: Gateway) {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("openai",async () => ({ type: "api_key", key }));
  const models = createModels({ credentials });
  const openai = openaiProvider();
  const upstream = gateway ? gatewayProvider(openai,gateway) : openai;
  const stream = (model: Model<"openai-responses">, context: TranscriptContext, options?: SimpleStreamOptions) => {
    const result = createAssistantMessageEventStream();
    void (async () => {
      try {
        const inputReservation = new TextEncoder().encode(JSON.stringify(context)).length + 256;
        const outputReservation = await before(inputReservation);
        const signal = options?.signal;
        signal?.throwIfAborted();
        const request = upstream.streamSimple(model,context,{ ...options,
          maxTokens: Math.min(options?.maxTokens ?? outputReservation,outputReservation),maxRetries: 0,timeoutMs: 30_000,
          fetch: (input,init) => fetchWithoutRedirects(input,init),
          ...(gateway ? { headers: { ...options?.headers,"cf-aig-gateway-id": gateway.gatewayId,
            "cf-aig-skip-cache": "true","cf-aig-collect-log-payload": "false" } } : {}),
        });
        for await (const event of request) {
          if (event.type === "done" || event.type === "error") {
            const message = event.type === "done" ? event.message : event.error;
            await receipt(message,inputReservation + outputReservation);
          }
          if (event.type === "error") result.push({ ...event, error: { ...event.error, errorMessage: "The model request failed." } });
          else result.push(event);
        }
      } catch (error) {
        const message = error instanceof RunBudgetDenied ? error.message : "The model request failed.";
        result.push({ type: "error", reason: "error", error: { role: "assistant", content: [], api: model.api,
          provider: model.provider, model: model.id, timestamp: Date.now(), usage: emptyUsage, stopReason: "error", errorMessage: message } });
      }
    })();
    return result;
  };
  const provider: Provider<"openai-responses"> = { ...upstream, streamSimple: stream };
  models.setProvider(provider);
  return models;
}
export class RunBudgetDenied extends Error {}
