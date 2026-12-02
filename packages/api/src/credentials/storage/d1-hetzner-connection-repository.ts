import { signingConfig } from "../../config/runtime";
import { encrypt } from "../../crypto";
import { databaseFor } from "../../postgres/database";
import type { Env } from "../../types";
import { providerConnections } from "./d1-provider-connections";
import { HetznerConnectionRepository, type HetznerProject } from "./hetzner-connection-repository";

export function hetznerConnections(env: Env, tenantId: string): Pick<HetznerConnectionRepository, "get" | "save" | "delete"> {
  const key = signingConfig(env).credentialKey;
  if (!env.DB) return new HetznerConnectionRepository(databaseFor(env), tenantId, key);
  const db = env.DB;
  const clearSsh = () => db.prepare(`DELETE FROM provider_connections WHERE tenant_id=?1 AND (
    kind LIKE 'hetzner-ssh:%' OR kind LIKE 'hetzner-client-key:%' OR kind LIKE 'hetzner-command-ssh:%'
  )`).bind(tenantId);
  return {
    get: () => providerConnections(env, tenantId).get<HetznerProject>("hetzner"),
    async save(name, token) {
      const encrypted = await encrypt(JSON.stringify({ name, token, revision: crypto.randomUUID() }), key);
      await db.batch([
        clearSsh(),
        db.prepare(`INSERT INTO provider_connections(tenant_id,kind,encrypted_value,updated_at) VALUES (?1,'hetzner',?2,?3)
          ON CONFLICT(tenant_id,kind) DO UPDATE SET encrypted_value=excluded.encrypted_value,updated_at=excluded.updated_at`)
          .bind(tenantId, encrypted, Date.now()),
      ]);
    },
    async delete() {
      const [, removed] = await db.batch([
        clearSsh(),
        db.prepare("DELETE FROM provider_connections WHERE tenant_id=?1 AND kind='hetzner' RETURNING kind").bind(tenantId),
      ]);
      return removed.results.length > 0;
    },
  };
}
