import { createAssistantMessageEventStream, createModels, InMemoryCredentialStore, type AssistantMessage,
  type Model, type Provider, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { fetchWithoutRedirects } from "../../transport/http/fetch-without-redirects";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

type BeforeRequest = (minimum: number) => Promise<number>;
type UsageReceipt = (message: AssistantMessage, reserved: number) => Promise<void>;

/** Meter at the provider boundary so denial happens before an upstream request. */
export async function agentModels(key: string, before: BeforeRequest, receipt: UsageReceipt) {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("openai",async () => ({ type: "api_key", key }));
  const models = createModels({ credentials });
  const upstream = openaiProvider();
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
          fetch: (input,init) => fetchWithoutRedirects(input,init), });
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
