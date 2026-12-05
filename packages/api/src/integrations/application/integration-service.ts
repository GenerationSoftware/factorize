import type { ExeConnection } from "../providers/exe";
import type { AmpConnectionInput, Env, ExeConnectionInput } from "../../types";
import { providerConnections } from "../../credentials/storage/d1-provider-connections";

const text = (value: unknown) => typeof value === "string" ? value : undefined;
type AmpConnection = { accessToken: string; project: string; apiBaseUrl?: string };

export class IntegrationService {
  readonly connections;
  constructor(env: Env, tenantId: string) {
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

  async status() {
    const connections = await this.connections.all(["linear", "clickup", "exe:", "amp:"]);
    const linear = connections.get("linear"), clickup = connections.get("clickup");
    const exeConnections=[...connections].filter(([kind])=>kind.startsWith("exe:")).map(([kind])=>({connectionId:kind.slice(4),credentialStatus:"connected" as const}));
    const ampConnections = [...connections].filter(([kind]) => kind.startsWith("amp:")).map(([kind, value]) => ({ connectionId: kind.slice(4), project: text(value?.project) ?? "Unnamed Amp project", ...(text(value?.apiBaseUrl) ? { apiBaseUrl: text(value.apiBaseUrl) } : {}) }));
    return { linear: linear ? { organizationName: text(linear.organizationName) ?? null, viewerEmail: text(linear.viewerEmail) ?? null } : null, clickup: clickup ? { teamName: text(clickup.teamName) ?? null } : null, exe: exeConnections[0] ?? null, exeConnections, ampConnections };
  }
}
