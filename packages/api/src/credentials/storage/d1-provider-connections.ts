import { signingConfig } from "../../config/runtime";
import { decrypt, encrypt } from "../../crypto";
import { databaseFor } from "../../postgres/database";
import type { Env } from "../../types";
import { ConnectionRepository } from "./connection-repository";

export function providerConnections(env: Env,tenant: string) {
  const key = signingConfig(env).credentialKey;
  return env.DB ? new D1ProviderConnections(env.DB,tenant,key) : new ConnectionRepository(databaseFor(env),tenant,key);
}

class D1ProviderConnections {
  constructor(private db:D1Database,private tenant:string,private key:string) {}

  async get<T>(kind:string): Promise<T|null> {
    const value = await this.db.prepare("SELECT encrypted_value FROM provider_connections WHERE (tenant_id,kind)=(?1,?2)")
      .bind(this.tenant,kind).first<string>("encrypted_value");
    return value===null ? null : JSON.parse(await decrypt(value,this.key)) as T;
  }

  async all(kinds: readonly string[] = []): Promise<Map<string, any>> {
    const { results } = await this.db.prepare(`SELECT kind, encrypted_value FROM provider_connections
      WHERE tenant_id=?1 AND (?2='[]' OR EXISTS (SELECT 1 FROM json_each(?2) filter WHERE
        kind=filter.value OR (substr(filter.value,-1)=':' AND substr(kind,1,length(filter.value))=filter.value)))
      ORDER BY kind`).bind(this.tenant, JSON.stringify(kinds)).all<{ kind: string; encrypted_value: string }>();
    return new Map(await Promise.all(results.map(async row =>
      [row.kind, JSON.parse(await decrypt(row.encrypted_value, this.key))] as const)));
  }

  async kinds() {
    const {results} = await this.db.prepare("SELECT kind FROM provider_connections WHERE tenant_id=?1 ORDER BY kind")
      .bind(this.tenant).all<{kind:string}>();
    return results.map(row=>row.kind);
  }

  async put(kind:string,value:unknown) {
    const encrypted = await encrypt(JSON.stringify(value),this.key);
    await this.db.prepare(`INSERT INTO provider_connections(tenant_id,kind,encrypted_value,updated_at) VALUES (?1,?2,?3,?4)
      ON CONFLICT(tenant_id,kind) DO UPDATE SET encrypted_value=excluded.encrypted_value,updated_at=excluded.updated_at`)
      .bind(this.tenant,kind,encrypted,Date.now()).run();
  }

  async putLinear(organizationId:string,value:unknown) {
    const encrypted = await encrypt(JSON.stringify(value),this.key);
    const [, , saved] = await this.db.batch([
      this.db.prepare(`INSERT INTO linear_workspaces(organization_id,tenant_id) VALUES (?1,?2)
        ON CONFLICT(organization_id) DO NOTHING`).bind(organizationId,this.tenant),
      this.db.prepare(`DELETE FROM linear_workspaces WHERE tenant_id=?2 AND organization_id<>?1
        AND EXISTS(SELECT 1 FROM linear_workspaces WHERE (organization_id,tenant_id)=(?1,?2))`).bind(organizationId,this.tenant),
      this.db.prepare(`INSERT INTO provider_connections(tenant_id,kind,encrypted_value,updated_at)
        SELECT ?2,'linear',?3,?4 FROM linear_workspaces WHERE (organization_id,tenant_id)=(?1,?2)
        ON CONFLICT(tenant_id,kind) DO UPDATE SET encrypted_value=excluded.encrypted_value,updated_at=excluded.updated_at
        RETURNING kind`).bind(organizationId,this.tenant,encrypted,Date.now()),
    ]);
    return !!saved.results.length;
  }

  async rotateLinearTokens(expected:string, update: Record<string,unknown>) {
    for (let attempt=0;attempt<4;attempt++) {
      const current = await this.db.prepare("SELECT encrypted_value FROM provider_connections WHERE tenant_id=?1 AND kind='linear'")
        .bind(this.tenant).first<string>("encrypted_value");
      if (!current) return null;
      const value = JSON.parse(await decrypt(current,this.key));
      if (value.refreshToken!==expected) return value;
      const next = {...value,...update}, encrypted = await encrypt(JSON.stringify(next),this.key);
      const saved = await this.db.prepare(`UPDATE provider_connections SET encrypted_value=?3,updated_at=?4
        WHERE tenant_id=?1 AND kind='linear' AND encrypted_value=?2 RETURNING kind`)
        .bind(this.tenant,current,encrypted,Date.now()).first();
      if (saved) return next;
    }
    return this.get<Record<string,unknown>>("linear");
  }
}
