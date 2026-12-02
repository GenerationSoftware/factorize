import type { Context } from "hono";
import type { Env } from "../../config/bindings";
import { readBrowserOwner } from "../application/browser-session";
import type { Session } from "../application/session";

export async function browserOwner(c: Context<{ Bindings: Env; Variables: { authorizationDuration: number } }>): Promise<Session | null> {
  const started = performance.now();
  try {
    return await readBrowserOwner(c.req.raw, c.env);
  } finally { c.set("authorizationDuration", (c.get("authorizationDuration") ?? 0) + performance.now() - started); }
}
