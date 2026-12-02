import type { ExeConnection } from "../providers/exe";
import type { AmpConnectionInput, Env, ExeConnectionInput, TailIntegrationInput } from "../../types";
import { signTailDelivery, verifyTailDelivery } from "./cloudflare-tail";
import { databaseFor } from "../../postgres/database";
import { providerConnections } from "../../credentials/storage/d1-provider-connections";

const timestamp = () => new Date().toISOString();
const tailSecret = () => `fztail_${Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, "0")).join("")}`;
const text = (value: unknown) => typeof value === "string" ? value : undefined;
type AmpConnection = { accessToken: string; project: string; apiBaseUrl?: string };

export class IntegrationService {
  readonly connections;
  constructor(private env: Env, private tenantId: string) {
    this.connections = providerConnections(env, tenantId);
  }

  async saveExe(value: ExeConnectionInput) {
    const existing = value.connectionId ? await this.connections.get<ExeConnection>(`exe:${value.connectionId}`) : null;
    const apiToken = value.apiToken || existing?.apiToken;
    if (!apiToken) throw new Error("An exe.dev HTTPS token is required");
    const candidate: ExeConnection = {...existing,apiToken};
    const connectionId=value.connectionId || crypto.randomUUID();
    await this.connections.put(`exe:${connectionId}`,candidate);
    return {ok:true,connectionId};
  }
  async saveAmp(value: AmpConnectionInput) { const existing = value.connectionId ? await this.connections.get<AmpConnection>(`amp:${value.connectionId}`) : null, accessToken = value.accessToken || existing?.accessToken, project = value.project || existing?.project; if (!accessToken || !project) throw new Error("Amp access token and project are required"); const connectionId = value.connectionId || crypto.randomUUID(); await this.connections.put(`amp:${connectionId}`, { ...existing, ...value, accessToken, project }); return { ok: true, connectionId }; }

  async saveTail(value: TailIntegrationInput) {
    const name = String(value.name ?? "").trim(); if (!name || name.length > 120) throw new Error("A Tail installation name is required");
    const existing = value.integrationId ? await this.connections.get<any>(`cloudflare-tail:${value.integrationId}`) : null, supplied = String(value.signingSecret ?? "");
    if (supplied && supplied.length < 16) throw new Error("Tail signing secrets must be at least 16 characters");
    const signingSecret = supplied || (value.generateSecret ? tailSecret() : existing?.signingSecret); if (!signingSecret) throw new Error("Paste or generate a signing secret");
    const integrationId = value.integrationId || crypto.randomUUID(), now = timestamp();
    await this.connections.put(`cloudflare-tail:${integrationId}`, { name, signingSecret, createdAt: existing?.createdAt ?? now, updatedAt: now });
    return { integrationId, name, status: "connected", secretConfigured: true, ...(value.generateSecret ? { generatedSecret: signingSecret } : {}) };
  }
  private async tailReferenceCounts() {
    if (this.env.DB) {
      const { results } = await this.env.DB.prepare(`SELECT source.value->>'$.config.integrationId' AS integration_id,
        count(DISTINCT t.id) AS count FROM triggers t, json_each(t.sources) source WHERE t.tenant_id=?1
        AND source.value->>'kind'='webhook' AND source.value->>'$.config.provider'='cloudflareTail'
        GROUP BY integration_id`).bind(this.tenantId).all<{ integration_id: string; count: number }>();
      return results;
    }
    const { rows } = await databaseFor(this.env).pool.query<{ integration_id: string; count: string }>(
      "SELECT config->>'integrationId' integration_id,count(DISTINCT trigger_id)::text count FROM app.events WHERE tenant_id=$1 AND removed_at IS NULL AND kind='webhook' AND config->>'provider'='cloudflareTail' GROUP BY config->>'integrationId'", [this.tenantId]);
    return rows;
  }

  async tails(loaded?: Map<string, any> | Promise<Map<string, any>>) {
    const [connections, counts] = await Promise.all([
      loaded ?? this.connections.all(["cloudflare-tail:"]),
      this.tailReferenceCounts(),
    ]);
    const byId = new Map(counts.map(row => [row.integration_id, Number(row.count)]));
    return [...connections].filter(([kind]) => kind.startsWith("cloudflare-tail:")).map(([kind, value]) => {
      const integrationId = kind.slice(16);
      return { integrationId, name: text(value?.name) ?? "Unnamed Tail integration", status: "connected" as const, secretConfigured: true as const, ...(text(value?.createdAt) ? { createdAt: text(value.createdAt) } : {}), ...(text(value?.updatedAt) ? { updatedAt: text(value.updatedAt) } : {}), referencedTriggerCount: byId.get(integrationId) ?? 0 };
    });
  }
  async testTail(id: string) { const value = await this.connections.get<any>(`cloudflare-tail:${id}`); if (!value) return null; const now = String(Date.now()), delivery = `test-${crypto.randomUUID()}`, body = "{}", signature = await signTailDelivery(value.signingSecret, now, delivery, body); return { ok: await verifyTailDelivery(value.signingSecret, now, delivery, body, signature) === "valid" }; }
  async status() {
    const connectionsPromise = this.connections.all(["linear", "clickup", "exe:", "amp:", "cloudflare-tail:"]);
    const [connections, tails] = await Promise.all([connectionsPromise, this.tails(connectionsPromise)]);
    const linear = connections.get("linear"), clickup = connections.get("clickup");
    const exeConnections=[...connections].filter(([kind])=>kind.startsWith("exe:")).map(([kind])=>({connectionId:kind.slice(4),credentialStatus:"connected" as const}));
    const ampConnections = [...connections].filter(([kind]) => kind.startsWith("amp:")).map(([kind, value]) => ({ connectionId: kind.slice(4), project: text(value?.project) ?? "Unnamed Amp project", ...(text(value?.apiBaseUrl) ? { apiBaseUrl: text(value.apiBaseUrl) } : {}) }));
    return { linear: linear ? { organizationName: text(linear.organizationName) ?? null, viewerEmail: text(linear.viewerEmail) ?? null } : null, clickup: clickup ? { teamName: text(clickup.teamName) ?? null } : null, exe: exeConnections[0] ?? null, exeConnections, ampConnections, cloudflareTail: { count: tails.length, installations: tails } };
  }
}
