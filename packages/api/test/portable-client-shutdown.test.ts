import { expect, it, vi } from "vitest";
import { attach } from "../../workload-client/client";

it("aborts in-flight work and disconnects once ahead of a queued write and heartbeat", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let started!: () => void;
  const inFlight = new Promise<void>(resolve => { started = resolve; });
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path.endsWith("/requests")) {
      started();
      return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(Error("aborted")), {once:true}));
    }
    return Response.json({ active: true });
  });
  try {
    const session = await attach("https://fixture.test", {
      tenant: crypto.randomUUID(), workload: crypto.randomUUID(), attachment: crypto.randomUUID(), secret: "fixture",
    });
    const request = { integration: crypto.randomUUID(), method: "POST" as const, path: "/fixture" };
    const first = session.request(request);
    await inFlight;
    const queued = session.request(request);
    const outcomes = Promise.allSettled([first, queued]);
    vi.advanceTimersByTime(10000);
    await Promise.all([session.close(), session.close()]);
    expect((await outcomes).map(outcome => outcome.status)).toEqual(["rejected", "rejected"]);
    expect(paths).toEqual(["/api/v1/workloads/redeem", "/api/v1/agent/requests", "/api/v1/workloads/disconnect"]);
    expect(() => session.request(request)).toThrow("closed");
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
