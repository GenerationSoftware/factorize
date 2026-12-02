import { wakeDueAgentRuns } from "../agents/application/agents-service";
import { pruneD1Totp } from "../auth/application/d1-totp";
import { pruneCloudflareOAuth } from "../integrations/providers/cloudflare-oauth";

import { pruneTotp } from "../auth/application/totp";

import { clearExpiredGoogleSignIns } from "../auth/application/google-sign-in";

import { pruneRevokedMcpSubscriptions } from "../subscriptions/storage/mcp-event-outbox";
import { wakeMcpDeliveries } from "../subscriptions/application/wake-delivery";

import type { Env } from "../types";

import { databaseFor } from "../postgres/database";

import { pruneAccessControl, pruneBrowserSessions } from "../access-control/storage/maintenance";
import { pruneVmGrants } from "../vm-grants/storage/maintenance";

export async function runScheduledMaintenance(env: Env) {
    if (env.DB) {
      const now = Date.now();
      await env.DB.batch([
        env.DB.prepare("DELETE FROM revoked_browser_sessions WHERE expires_at<=?1").bind(now),
        env.DB.prepare("DELETE FROM auth_verification_tokens WHERE expires_at<=?1").bind(now),
        env.DB.prepare("DELETE FROM auth_password_reset_tokens WHERE expires_at<=?1").bind(now),
        env.DB.prepare("DELETE FROM native_google_attempts WHERE expires_at<=?1").bind(now),
        env.DB.prepare("DELETE FROM native_oauth_connections WHERE expires_at<=?1").bind(now),
        env.DB.prepare("DELETE FROM native_oauth_previews WHERE expires_at<=?1").bind(now),
        env.DB.prepare("DELETE FROM native_oauth_issuances WHERE expires_at<=?1").bind(now),
        env.DB.prepare("DELETE FROM native_device_authorizations WHERE expires_at<=?1").bind(now),
        env.DB.prepare("DELETE FROM vm_permission_proofs WHERE expires_at<=?1").bind(now),
        env.DB.prepare(`UPDATE vm_permission_grants SET revoked_at=?1,updated_at=?1,updated_by='system:enrollment-timeout',
          cleaned_at=iif(provider_kind='fly',?1,NULL) WHERE activated_at IS NULL AND revoked_at IS NULL AND created_at<?1-3600000`).bind(now),
        env.DB.prepare("DELETE FROM portable_attachments WHERE expires_at<=?1").bind(now),
        env.DB.prepare("DELETE FROM cloudflare_oauth_attempts WHERE expires_at<=?1").bind(now),
        env.DB.prepare("DELETE FROM x_oauth_attempts WHERE expires_at<=?1").bind(now),
        env.DB.prepare("DELETE FROM github_setup_states WHERE expires_at<=?1").bind(now),
      ]);
      await pruneD1Totp(env.DB,now);
      await wakeDueAgentRuns(env,now);
      if (env.SCHEDULER) await env.SCHEDULER.get(env.SCHEDULER.idFromName("global")).fetch("https://scheduler/wake", { method: "POST" });
      return;
    }
    // Ensure the alarm sweep starts even if a producer's immediate wake was missed.
    await wakeMcpDeliveries(env).catch(() => {});
    const db = databaseFor(env);
    await pruneRevokedMcpSubscriptions(db);
    await pruneAccessControl(db);
    // Retire expired VM proofs and incomplete enrollments.
    await clearExpiredGoogleSignIns(db.pool);
    await pruneCloudflareOAuth(db.pool);
    await pruneTotp(db.pool);
    await pruneBrowserSessions(db);
    await pruneVmGrants(db);
    await db.pool.query("DELETE FROM app.portable_attachments WHERE expires_at <= now()");
}
