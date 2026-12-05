import { equalHmac } from "../../crypto";
import { githubInstallations, locateGitHubInstallation } from "../../credentials/storage/d1-github-installations";
import type { BrowserRouter } from "../../runtime/browser-router";

export function mountGitHubInstallationWebhook(app: BrowserRouter) {
  app.post("/webhooks/github", async (c) => {
    if (!c.env.GITHUB_WEBHOOK_SECRET) return c.text("Webhook verification is not configured", 503);
    const raw = await c.req.text();
    const signature = c.req.header("X-Hub-Signature-256") ?? "";
    if (!signature.startsWith("sha256=") || !(await equalHmac(raw, signature.slice(7), c.env.GITHUB_WEBHOOK_SECRET))) return c.text("Invalid signature", 401);
    const delivery = c.req.header("X-GitHub-Delivery"), eventName = c.req.header("X-GitHub-Event");
    if (!delivery || !eventName) return c.text("Missing GitHub headers", 400);
    if (eventName !== "installation") return c.notFound();
    let event: { action?: string; installation?: { id?: number } } | null;
    try { event = JSON.parse(raw); } catch { return c.text("Invalid JSON", 400); }
    const installationId = event?.installation?.id;
    const action = event?.action;
    if (typeof installationId !== "number" || !Number.isSafeInteger(installationId)) return c.text("Missing installation ID", 400);
    if (action !== "deleted" && action !== "suspend" && action !== "unsuspend") return c.body(null, 202);
    const registration = await locateGitHubInstallation(c.env, installationId);
    if (!registration) {
      console.info(JSON.stringify({ event: "github_webhook_unrouted", installationId, delivery }));
      return c.body(null, 202);
    }
    const repository = githubInstallations(c.env, registration.tenant_id);
    if (action === "deleted") await repository.delete(installationId);
    else await repository.updateState(installationId, action === "suspend" ? "suspended" : "active");
    return c.body(null, 202);
  });
}
