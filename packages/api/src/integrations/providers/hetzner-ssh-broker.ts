import { D1NativeAccounts } from "../../auth/storage/d1-native-accounts";
import { D1SshRecords } from "../../ssh/storage/d1-ssh-records";
import { hetznerConnections } from "../../credentials/storage/d1-hetzner-connection-repository";
import { DurableObject } from "cloudflare:workers";
import { activeD1HetznerScope, activeHetznerScope } from "../application/hetzner-access";
import { IdentityRepository } from "../../auth/storage/identity-repository";
import type { Env } from "../../config/bindings";
import { signingConfig } from "../../config/runtime";
import { HetznerSshRepository } from "../../credentials/storage/hetzner-ssh-repository";
import { databaseFor } from "../../postgres/database";
import { hetznerProbeRequest } from "../application/hetzner-ssh";
import { freshHetznerProbe } from "../application/hetzner-ssh-probe";
import { createHetznerCloudClient } from "./hetzner-cloud";
import { authenticateHetznerSsh } from "./hetzner-ssh-transport";

/** Internal-only binding. Serialize fresh checks on the same enrollment. */
export class HetznerSshBroker extends DurableObject<Env> {
  private busy = false;

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/check") return new Response(null, { status: 404 });
    if (this.busy) return new Response(null, { status: 409 });
    this.busy = true;
    try {
      const { tenantId, ownerId, authority, sessionVersion, serverId, version } = hetznerProbeRequest.parse(await request.json());
      const db = () => databaseFor(this.env);
      const d1 = this.env.DB && new D1SshRecords(this.env.DB,this.env,tenantId,ownerId);
      const projects = hetznerConnections(this.env,tenantId);
      const getHost = () => d1 ? d1.getHost(serverId) : new HetznerSshRepository(db(),tenantId,signingConfig(this.env).credentialKey).get(serverId);
      const ownerIsActive = async () => {
        if(this.env.DB){
          const member=await new D1NativeAccounts(this.env.DB,this.env).identity(ownerId);
          return member?.tenant_id===tenantId&&member.session_version===sessionVersion;
        }
        const member=await new IdentityRepository(db(),tenantId).member(ownerId);
        return member?.role==="owner"&&member.sessionVersion===sessionVersion;
      };
      const [host,project]=await Promise.all([getHost(),projects.get()]);
      if (!host || !project || host.version !== version || host.ownerId !== ownerId || host.connectionRevision !== project.revision) return new Response(null, { status: 404 });
      const valid = await freshHetznerProbe({
        enrolledAddress: host.address,
        lookup: () => createHetznerCloudClient().target(project.token, serverId),
        active: async () => {
          const [current, currentProject, active] = await Promise.all([getHost(), projects.get(), ownerIsActive()]);
          if (current?.version !== version || currentProject?.revision !== project.revision || !active) return false;
          if (authority.type === "owner") return true;
          if (current.clientInstallationId !== authority.installationId) return false;
          const caller={tenantId,userId:ownerId,sessionVersion,installationId:authority.installationId,
            grantId:authority.grantId,expiresAt:authority.expiresAt};
          const scope=this.env.DB?await activeD1HetznerScope(this.env.DB,caller):await activeHetznerScope(db().pool,caller);
          return scope===authority.scope;
        },
        authenticate: signal => authenticateHetznerSsh(host, signal),
      });
      return valid ? Response.json({ serverId, authenticated: true, reusedConnection: false }) : new Response(null, { status: 404 });
    } catch {
      return new Response(null, { status: 502 });
    } finally {
      this.busy = false;
    }
  }
}
