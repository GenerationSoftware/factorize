import { inspectD1IntegrationImpact } from "../storage/d1-integration-impact";
import { hmac } from "../../crypto";
import { ServiceError } from "../../service-contract";
import type { OAuthProps } from "../../types";
import type { IntegrationRemovalTarget } from "../api/integration-removal-contracts";

const conflict = () => new ServiceError(409,"conflict","Integration impact changed. Review a new preview before removing it.");

export class D1ProviderRemoval {
  constructor(private db:D1Database,private owner:OAuthProps,private secret:string) {}

  private async inspect(target:IntegrationRemovalTarget) {
    const { kind, id } = target;
    const notFound = () => new ServiceError(404,"not_found","Integration not found.");
    let identifier: string | number;
    switch (kind) {
      case "linear":
      case "fly":
        if (id !== kind) throw notFound();
        identifier = kind;
        break;
      case "github":
        identifier = Number(id);
        if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(identifier)) throw notFound();
        break;
      case "exe":
      case "amp":
        identifier = `${kind}:${id}`;
        break;
      default:
        throw new ServiceError(400,"invalid_request","Unsupported integration removal target.");
    }
    const impact=await inspectD1IntegrationImpact(this.db,this.owner.tenantId,target);
    const snapshot = await this.db.prepare(`SELECT encrypted_value AS stamp FROM provider_connections
      WHERE (tenant_id,kind)=(?1,?2) AND typeof(?2)='text'
      UNION ALL SELECT cast(updated_at AS TEXT) FROM github_installations WHERE (tenant_id,installation_id)=(?1,?2)`)
      .bind(this.owner.tenantId,identifier).first<{stamp:string}>();
    if (!snapshot) throw notFound();
    const { evidence, change, ...impactPreview } = impact;
    const fingerprint = await hmac(JSON.stringify([this.owner.tenantId,this.owner.userId,this.owner.sessionVersion,
      target.kind,identifier,snapshot.stamp,evidence]),this.secret);
    return { identifier,snapshot,change,preview:{ fingerprint,...impactPreview } };

  }

  async preview(target:IntegrationRemovalTarget) {
    return (await this.inspect(target)).preview;
  }

  async confirm(target:IntegrationRemovalTarget,confirmation?:{fingerprint:string;confirmImpact:boolean}) {
    const {identifier,snapshot,preview,change} = await this.inspect(target);
    if ((confirmation && preview.fingerprint!==confirmation.fingerprint) ||
        (preview.needsConfirmation&&!confirmation?.confirmImpact)) throw conflict();
    const tenant = this.owner.tenantId, claim = crypto.randomUUID();
    const key = [tenant,identifier,claim] as const;
    const github = typeof identifier === "number";
    const connection = !github ? "provider_connections" : "github_installations";
    const select = !github ? "(tenant_id,kind)=(?1,?2)" : "(tenant_id,installation_id)=(?1,?2)";
    const stamp = !github ? "encrypted_value" : "CAST(updated_at AS TEXT)";
    const idCondition=github?"installation_id=?4":"kind=?4";
    const [,removed] = await this.db.batch([
      change.claim(`EXISTS(SELECT 1 FROM ${connection} WHERE tenant_id=?1 AND ${idCondition} AND ${stamp}=?5)`,identifier,snapshot.stamp),
      this.db.prepare(`UPDATE ${connection} SET removal_claim=?3 WHERE ${select}
        AND ${stamp}=?4 AND ${change.guard("?1","?5")} RETURNING tenant_id`)
        .bind(...key,snapshot.stamp,change.mark),
      ...(target.kind === "linear" ? [this.db.prepare(`DELETE FROM linear_workspaces WHERE tenant_id=?1
        AND EXISTS(SELECT 1 FROM provider_connections WHERE (tenant_id,kind,removal_claim)=(?1,?2,?3))`).bind(...key)] : []),
      this.db.prepare(`DELETE FROM ${connection} WHERE ${select} AND removal_claim=?3`).bind(...key),
      ...change.finish(),
    ]);
    if (!removed.results.length) throw conflict();
    return {deleted:true as const};
  }
}
