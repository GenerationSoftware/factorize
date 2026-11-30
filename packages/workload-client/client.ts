import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";

import type { paths } from "factorize-api-client";
type ProxyInput = paths["/api/v1/agent/requests"]["post"]["requestBody"]["content"]["application/json"];
type Enrollment = { workload:string; tenant: string; attachment: string; secret: string };
const encoded = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const header = encoded({ alg: "ES256", typ: "factorize-attachment+jwt" });

export async function attach(
  origin: string,
  { tenant, workload, attachment, secret }: Enrollment,
) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin)
    throw new Error("An HTTPS origin is required");
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign", "verify"],
  );
  const { kty, crv, x, y } = await crypto.subtle.exportKey(
    "jwk",
    pair.publicKey,
  );
  let seq = 0,
    closed = false;
  let pending = Promise.resolve();
  function send(path: string, input: unknown) {
    const operation = pending.then(async () => {
      const htu = origin + path,
        body = JSON.stringify(input);
      const payload = encoded({
        tenant,
        workload,
        attachment,
        seq: seq++,
        iat: Math.floor(Date.now() / 1000),
        htu,
        htm: "POST",
        body: createHash("sha256").update(body).digest("base64url"),
      });
      const signed = header + "." + payload;
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        new TextEncoder().encode(signed),
      );
      const response = await fetch(htu, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
          "Content-Type": "application/json",
          "X-Factorize-Attachment-Proof":
            signed + "." + Buffer.from(signature).toString("base64url"),
        },
        body,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Workload request denied (" + response.status + ")");
      }
      return response.json();
    });
    pending = operation.then(
      () => {},
      () => {},
    );
    return operation;
  }
  await send("/api/v1/workloads/redeem", { key: { kty, crv, x, y }, secret });
  secret = "";
  const timer = setInterval(() => {
    if (!closed)
      void send("/api/v1/workloads/heartbeat", {}).catch(() => {
        closed = true;
        clearInterval(timer);
      });
  }, 10000);
  timer.unref();
  return {
    request(input: ProxyInput) {
      if (closed) throw new Error("Workload session closed");
      return send("/api/v1/agent/requests", input);
    },
    async close() {
      clearInterval(timer);
      if (closed) return;
      closed = true;
      await send("/api/v1/workloads/disconnect", {});
    },
  };
}
