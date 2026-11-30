import { randomBytes, createHash } from "node:crypto";
import { z } from "zod";
import type { Env, OAuthProps } from "../../types";
import { databaseFor } from "../../postgres/database";
import { ServiceError } from "../../service-contract";
import { vmPermissionSource, writeVmPermissionSnapshot } from "../../vm-grants/application/vm-permissions";

export const grantInput = z.strictObject({
  workload: z.uuid(),
  permissions: vmPermissionSource,
});
export const grantRef = z.strictObject({ grantId: z.uuid() });
export const digest = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("base64url");
export const denied = () =>
  new ServiceError(403, "forbidden", "Workload access denied.");

export class PortableGrants {
  constructor(
    private env: Env,
    private auth: OAuthProps,
    private operator: () => Promise<void>,
    private owner: () => Promise<void>,
  ) {}
  async create(input: z.infer<typeof grantInput>) {
    await this.operator();
    return writeVmPermissionSnapshot(databaseFor(this.env), this.auth, input.permissions, async (db, snapshot) => {
      const { rows } = await db.query<{ id: string }>(
        "INSERT INTO app.portable_grants(tenant_id,workload,scopes) VALUES($1,$2,$3) RETURNING id",
        [this.auth.tenantId, input.workload, snapshot.scopes],
      );
      return { grantId: rows[0]!.id };
    });
  }
  async enroll(grantId: string) {
    await this.owner();
    const secret = randomBytes(32).toString("base64url");
    const { rows } = await databaseFor(this.env).pool.query<{ id: string; workload:string }>(
      `INSERT INTO app.portable_attachments(tenant_id,grant_id,enrollment_hash,expires_at)
       SELECT tenant_id,id,$3,clock_timestamp()+interval '2 minutes' FROM app.portable_grants
       WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING id, (SELECT workload FROM app.portable_grants WHERE tenant_id=$1 AND id=$2) AS workload`,
      [this.auth.tenantId, grantId, digest(secret)],
    );
    if (!rows[0]) throw denied();
    return { tenant: this.auth.tenantId, attachment: rows[0].id, workload: rows[0].workload, secret };
  }
  async revoke(grantId: string) {
    await this.owner();
    const result = await databaseFor(this.env).pool.query(
      "UPDATE app.portable_grants SET revoked_at=COALESCE(revoked_at, now()) WHERE tenant_id=$1 AND id=$2",
      [this.auth.tenantId, grantId],
    );
    if (!result.rowCount) throw new ServiceError(404, "not_found", "Portable workload grant not found.");
    return { revoked: true };
  }
}
