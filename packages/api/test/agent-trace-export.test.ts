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
