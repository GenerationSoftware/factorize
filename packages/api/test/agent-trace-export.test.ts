import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {expect, it} from "vitest";
import {sendTraceBatch} from "../src/agents/application/trace-export";

it("reports OTLP partial success after one POST without retaining collector text", async () => {
  let calls = 0;
  const receiver = createServer((request, response) => {
    calls++;
    request.resume();
    response.writeHead(200, {"content-type": "application/json"});
    response.end(JSON.stringify({partialSuccess: {rejectedSpans: "2", errorMessage: "private collector detail"}}));
  });
  await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
  try {
    const {port} = receiver.address() as AddressInfo;
    const result = await sendTraceBatch(() => fetch(`http://127.0.0.1:${port}/v1/traces`, {
      method: "POST", headers: {"content-type": "application/json"}, body: '{"resourceSpans":[]}',
    }));
    expect(result).toEqual({state: "partial", rejectedSpans: "2"});
    expect(calls).toBe(1);
  } finally {
    await new Promise<void>((resolve, reject) => receiver.close(error => error ? reject(error) : resolve()));
  }
});

it("contains transport failure without retaining the exception", async () => {
  await expect(sendTraceBatch(async () => { throw new Error("private transport detail"); }))
    .resolves.toEqual({state: "failed"});
});

const protobufHeaders = {"content-type": "application/x-protobuf"};

it("accepts a zero-length protobuf success response", async () => {
  await expect(sendTraceBatch(async () => new Response(null, {headers: protobufHeaders})))
    .resolves.toEqual({state: "accepted"});
});

it("preserves the exact int64 rejection count without retaining collector text", async () => {
  // partial_success contains INT64_MAX and the message "private".
  const bytes = Uint8Array.of(0x0a, 19, 0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f,
    0x12, 7, ...new TextEncoder().encode("private"));
  await expect(sendTraceBatch(async () => new Response(bytes, {headers: protobufHeaders})))
    .resolves.toEqual({state: "partial", rejectedSpans: "9223372036854775807"});
});

it("reports a warning even if the protobuf response rejected no spans", async () => {
  const bytes = Uint8Array.of(0x0a, 3, 0x12, 1, 0x61);
  await expect(sendTraceBatch(async () => new Response(bytes, {headers: protobufHeaders})))
    .resolves.toEqual({state: "partial", rejectedSpans: "0"});
});

it("fails when a protobuf partial-success message is truncated", async () => {
  const bytes = Uint8Array.of(0x0a, 1, 0x08);
  await expect(sendTraceBatch(async () => new Response(bytes, {headers: protobufHeaders})))
    .resolves.toEqual({state: "failed"});
});

it("cancels a collector response that exceeds the byte limit", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)); },
    cancel() { cancelled = true; },
  });
  await expect(sendTraceBatch(async () => new Response(body, {headers: protobufHeaders})))
    .resolves.toEqual({state: "failed"});
  expect(cancelled).toBe(true);
});
