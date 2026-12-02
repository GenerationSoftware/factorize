import type { D1IntegrationChange } from "../../integrations/storage/d1-integration-impact";
import { decrypt, encrypt } from "../../crypto";
import { ServiceError } from "../../service-contract";
import {
  IntegrationIdempotencyConflictError, MANAGED_BEARER_PREFIX, StaleIntegrationRevisionError,
  validateIntegrationWrite, type IntegrationWrite,
} from "./credential-repository";

const fields = "id,name,origin,description,revision,encrypted_payload";
type RecordRow = { id: string; name: string; origin: string; description: string | null; revision: number; encrypted_payload: string | null };
const live = "tenant_id=?1 AND id=?2 AND encrypted_payload IS NOT NULL";
const collectionRevision = "coalesce((SELECT max(revision) FROM bearer_changes WHERE tenant_id=?1),0)";

export class D1BearerConnections {
  constructor(private db: D1Database, private tenant: string, private key: string) {}

  async list() {
    const [version, records] = await this.db.batch<{ revision: number } & Omit<RecordRow, "encrypted_payload">>([
      this.db.prepare(`SELECT ${collectionRevision} AS revision`).bind(this.tenant),
      this.db.prepare(`SELECT id,name,origin,description,revision FROM bearer_connections
        WHERE tenant_id=?1 AND encrypted_payload IS NOT NULL ORDER BY revision,id`).bind(this.tenant),
    ]);
    return { revision: version.results[0]!.revision, integrations: records.results.map(row => ({ kind: "bearer" as const, ...row })) };
  }

  get(id: string) {
    return this.db.prepare(`SELECT id,name,origin,description,revision FROM bearer_connections WHERE ${live}`)
      .bind(this.tenant,id).first<Omit<RecordRow, "encrypted_payload">>();
  }

  async managedCredential(id: string) {
    const record = await this.db.prepare(`SELECT ${fields} FROM bearer_connections WHERE ${live}`).bind(this.tenant,id).first<RecordRow>();
    if (!record?.encrypted_payload) return null;
    const { encrypted_payload, ...metadata } = record;
    const plain = await decrypt(encrypted_payload, this.key);
    return plain.startsWith(MANAGED_BEARER_PREFIX)
      ? { ...metadata, payload: plain.slice(MANAGED_BEARER_PREFIX.length) } : null;
  }

  private change(key: string) {
    return this.db.prepare(`SELECT ${fields} FROM bearer_changes WHERE tenant_id=?1 AND idempotency_key=?2`)
      .bind(this.tenant,key).first<RecordRow>();
  }

  async replayDelete(id:string,idempotencyKey:string) {
    const previous=await this.change(idempotencyKey);
    if(!previous)return null;
    if(previous.id!==id||previous.encrypted_payload!==null)throw new IntegrationIdempotencyConflictError();
    return {revision:previous.revision,duplicate:true as const};
  }

  async write(input: IntegrationWrite, mode: "create" | "update" | "delete", change?:D1IntegrationChange) {
    validateIntegrationWrite(input);
    const plaintext = mode === "delete" ? null : MANAGED_BEARER_PREFIX + input.managedSecret;
    const encrypted = plaintext === null ? null : await encrypt(plaintext, this.key);
    const exists = `EXISTS(SELECT 1 FROM bearer_connections WHERE ${live})`;
    const append = this.db.prepare(`INSERT INTO bearer_changes
      (tenant_id,revision,idempotency_key,id,name,origin,description,encrypted_payload)
      SELECT ?1,?3+1,?4,?2,?5,?6,?7,?8 WHERE ${collectionRevision}=?3
        AND ${mode === "create" ? "NOT " : ""}${exists} ${change ? "AND "+change.guard("?1","?9") : ""}
      ON CONFLICT(tenant_id,idempotency_key) DO NOTHING RETURNING revision`)
      .bind(this.tenant,input.id,input.expectedRevision,input.idempotencyKey,input.name,input.origin,input.description,encrypted,
        ...(change ? [change.mark] : []));
    const written=change ? (await this.db.batch<{revision:number}>([
      change.claim(`EXISTS(SELECT 1 FROM bearer_connections WHERE tenant_id=?1 AND id=?4 AND encrypted_payload IS NOT NULL)
        AND ${collectionRevision}=?5 AND NOT EXISTS(SELECT 1 FROM bearer_changes WHERE tenant_id=?1 AND idempotency_key=?6)`,
        input.id,input.expectedRevision,input.idempotencyKey),
      append,...change.finish(),
    ]))[1].results[0] : await append.first<{revision:number}>();
    if (written) return { revision: written.revision, duplicate: false };
    const previous = await this.change(input.idempotencyKey);
    if (previous) {
      const stored = previous.encrypted_payload === null ? null : await decrypt(previous.encrypted_payload, this.key);
      if (previous.id !== input.id || stored !== plaintext || (mode !== "delete" &&
        (previous.name !== input.name || previous.origin !== input.origin || previous.description !== input.description))) {
        throw new IntegrationIdempotencyConflictError();
      }
      return { revision: previous.revision, duplicate: true };
    }
    const collection = await this.list();
    const found = collection.integrations.some(connection => connection.id === input.id);
    if (!found && mode !== "create") throw new ServiceError(404, "not_found", "Integration not found.");
    if (collection.revision !== input.expectedRevision) throw new StaleIntegrationRevisionError(collection.revision);
    throw new ServiceError(409,"conflict",change?"Integration impact changed. Review a new preview before removing it.":"Integration already exists.");
  }

  async remove(id: string, expectedRevision: number, idempotencyKey: string, change?:D1IntegrationChange) {
    const current = await this.get(id);
    return this.write({ id, expectedRevision, idempotencyKey, kind: "bearer", operation: "delete",
      name: current?.name ?? "Deleted", origin: current?.origin ?? "https://deleted.invalid", description: current?.description ?? null }, "delete", change);
  }

  async removeAtRevision(record: Omit<RecordRow, "encrypted_payload">, expectedRevision: number, change:D1IntegrationChange) {
    return this.write({ ...record, expectedRevision, idempotencyKey: crypto.randomUUID(), kind: "bearer", operation: "delete" }, "delete", change);
  }
}
