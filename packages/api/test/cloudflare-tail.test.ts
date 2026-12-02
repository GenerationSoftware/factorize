import relay from "../../tail-relay/src/index";
import { describe, expect, it, vi } from "vitest";
import { generateTailSecret, sanitizeTailEvent, signTailDelivery, suppressTailEvent, tailFingerprint, verifyTailDelivery } from "../src/integrations/application/cloudflare-tail";

describe("Cloudflare Tail ingestion", () => {
  it("generates independent strong URL-safe installation secrets", () => {
    const first = generateTailSecret(), second = generateTailSecret();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).not.toBe(first);
  });
  it("signs the timestamp, delivery ID, and exact body and rejects tampering or stale requests", async () => {
    const body = JSON.stringify({ outcome: "exception" }), timestamp = String(Date.now()), delivery = "delivery-1", secret = "s".repeat(43);
    const signature = await signTailDelivery(secret, timestamp, delivery, body);
    await expect(verifyTailDelivery(secret, timestamp, delivery, body, `sha256=${signature}`)).resolves.toBe("valid");
    await expect(verifyTailDelivery(secret, timestamp, delivery, `${body} `, signature)).resolves.toBe("invalid");
    await expect(verifyTailDelivery(secret, String(Date.now() - 61_000), delivery, body, signature)).resolves.toBe("stale");
  });

  it("removes sensitive data recursively before conditions, activity, or prompts", () => {
    const event = sanitizeTailEvent({ scriptName: "producer", event: { request: { headers: { authorization: "Bearer x", cookie: "x=y", accept: "json" }, body: "raw" } }, token: "secret", logs: [{ level: "error", message: "safe" }] });
    expect(JSON.stringify(event)).not.toContain("Bearer x");
    expect(JSON.stringify(event)).not.toContain("x=y");
    expect(JSON.stringify(event)).not.toContain("raw");
    expect(event.event.request.headers.accept).toBe("json");
  });

  it("redacts both workload proofs before relay delivery and independently on ingestion", async () => {
    const headers = { "X-Factorize-Attachment-Proof": "portable-marker", "x-FaCtOrIzE-vM-pRoOf": "fly-marker", accept: "application/json" };
    const event = { event: { request: { headers } } };
    const expected = { "X-Factorize-Attachment-Proof": "[redacted]", "x-FaCtOrIzE-vM-pRoOf": "[redacted]", accept: "application/json" };
    expect(sanitizeTailEvent(event).event.request.headers).toEqual(expected);
    let sent = "";
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent = String(init.body);
      return new Response();
    });
    try {
      const pending: Promise<unknown>[] = [];
      await relay.tail([event as unknown as TraceItem], {
        FACTORIZE_TAIL_DESTINATION: "https://fixture.test", FACTORIZE_TAIL_SECRET: "fixture",
      }, { waitUntil: (work: Promise<unknown>) => pending.push(work) } as unknown as ExecutionContext);
      await Promise.all(pending);
      expect(JSON.parse(sent).event.request.headers).toEqual(expected);
    } finally { vi.unstubAllGlobals(); }
  });

  it("suppresses relay and ingestion failures and fingerprints repeats", async () => {
    expect(suppressTailEvent({ scriptName: "factorize-tail-relay" })).toBe(true);
    expect(suppressTailEvent({ logs: [{ message: "factorize_tail_ingestion failed" }] })).toBe(true);
    expect(await tailFingerprint({ scriptName: "a", outcome: "exception" })).toBe(await tailFingerprint({ scriptName: "a", outcome: "exception" }));
    expect(await tailFingerprint({ scriptName: "a" })).not.toBe(await tailFingerprint({ scriptName: "b" }));
  });
});
