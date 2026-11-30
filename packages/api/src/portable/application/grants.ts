import { randomBytes, createHash } from "node:crypto";
import { z } from "zod";
import type { Env, OAuthProps } from "../../types";
import { databaseFor } from "../../postgres/database";
import { ServiceError } from "../../service-contract";
import {
  requiredIntegrationScope,
  type AgentIntegration,
} from "../../proxy/application/agent-integration-access";

export const grantInput = z.strictObject({
  workload: z.uuid(),
  integration: z.uuid(),
  path: z.enum(["/2/users/me", "/zones"]),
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
    private owner: () => Promise<void>,
  ) {}
  async create(input: z.infer<typeof grantInput>) {
    await this.owner();
    return databaseFor(this.env).transaction(async (db) => {
      const integration = (
        await db.query<AgentIntegration>(
          "SELECT * FROM app.agent_integrations WHERE tenant_id=$1 AND id=$2 AND available AND policy <> 'disabled' FOR SHARE",
          [this.auth.tenantId, input.integration],
        )
      ).rows[0];
      if (
        !integration ||
        !(
          (integration.kind === "x" && input.path === "/2/users/me") ||
          (integration.kind === "cloudflare" && input.path === "/zones")
        )
      )
        throw denied();
      const { rows } = await db.query<{ id: string }>(
        "INSERT INTO app.portable_grants(tenant_id,workload,integration_scope,path) VALUES($1,$2,$3,$4) RETURNING id",
        [
          this.auth.tenantId,
          input.workload,
          requiredIntegrationScope(integration),
          input.path,
        ],
      );
      return { grantId: rows[0]!.id };
    });
  }
  async enroll(grantId: string) {
    await this.owner();
    const secret = randomBytes(32).toString("base64url");
    const { rows } = await databaseFor(this.env).pool.query<{ id: string }>(
      `INSERT INTO app.portable_attachments(tenant_id,grant_id,enrollment_hash,expires_at)
       SELECT tenant_id,id,$3,clock_timestamp()+interval '2 minutes' FROM app.portable_grants
       WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING id`,
      [this.auth.tenantId, grantId, digest(secret)],
    );
    if (!rows[0]) throw denied();
    return { tenant: this.auth.tenantId, attachment: rows[0].id, secret };
  }
  async revoke(grantId: string) {
    await this.owner();
    await databaseFor(this.env).pool.query(
      "UPDATE app.portable_grants SET revoked_at=now() WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL",
      [this.auth.tenantId, grantId],
    );
    return { revoked: true };
  }
}
