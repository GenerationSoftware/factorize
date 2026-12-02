import { inspectD1IntegrationImpact } from "../storage/d1-integration-impact";
import { hmac } from "../../crypto";
import { ServiceError } from "../../service-contract";
import type { OAuthProps } from "../../types";
import type { IntegrationRemovalTarget } from "../api/integration-removal-contracts";

const tailPrefix = "cloudflare-tail:";
const providerSource = (alias: string) => `(${alias}.value->>'kind'='webhook' AND (
  (?2='linear' AND coalesce(${alias}.value->>'$.config.provider','')='linear') OR
  (typeof(?2) IN ('integer','real') AND coalesce(${alias}.value->>'$.config.provider','')='github'
    AND coalesce(${alias}.value->>'$.config.installationId',0)=?2) OR
  (substr(?2,1,${tailPrefix.length})='${tailPrefix}' AND coalesce(${alias}.value->>'$.config.provider','')='cloudflareTail'
    AND coalesce(${alias}.value->>'$.config.integrationId','')=substr(?2,${tailPrefix.length + 1}))))`;
const targetSource = providerSource("source");
const affected = `EXISTS(SELECT 1 FROM json_each(t.sources) source WHERE ${targetSource})`;
const version = `(SELECT json_group_array(json(data)) FROM (
  SELECT json_array(t.id,t.revision,t.enabled,t.updated_at,d.id,d.current_revision,d.updated_at) AS data
  FROM triggers t JOIN event_definitions d ON (d.tenant_id,d.id)=(t.tenant_id,t.event_definition_id)
  WHERE t.tenant_id=?1 AND EXISTS(SELECT 1 FROM triggers related,json_each(related.sources) source
    WHERE related.tenant_id=t.tenant_id AND related.event_definition_id=d.id AND ${targetSource}) ORDER BY t.id
))`;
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
      case "cloudflareTail":
        identifier = tailPrefix + id;
        break;
      default:
        throw new ServiceError(400,"invalid_request","Unsupported integration removal target.");
    }
    const impact=await inspectD1IntegrationImpact(this.db,this.owner.tenantId,target);
    type Source = {id:string;triggerId:string;triggerName:string;eventId:string;eventName:string;sourceName:string;deleteTrigger:number};
    type Snapshot = {stamp:string;version:string};
    const [credential,sourceRows,paused] = await this.db.batch<Snapshot & Source & {name:string}>([
      this.db.prepare(`SELECT stamp,${version} AS version FROM (
        SELECT encrypted_value AS stamp FROM provider_connections WHERE (tenant_id,kind)=(?1,?2) AND typeof(?2)='text'
        UNION ALL SELECT cast(updated_at AS TEXT) FROM github_installations WHERE (tenant_id,installation_id)=(?1,?2)
      )`).bind(this.owner.tenantId,identifier),
      this.db.prepare(`SELECT source.value->>'id' AS id,t.id AS triggerId,t.name AS triggerName,d.id AS eventId,d.name AS eventName,
        source.value->>'slug' AS sourceName,NOT EXISTS(SELECT 1 FROM json_each(t.sources) other
          WHERE NOT ${providerSource("other")}) AS deleteTrigger
        FROM triggers t JOIN event_definitions d ON (d.tenant_id,d.id)=(t.tenant_id,t.event_definition_id),json_each(t.sources) source
        WHERE t.tenant_id=?1 AND ${targetSource} ORDER BY t.id,id`).bind(this.owner.tenantId,identifier),
      this.db.prepare(`SELECT d.id,d.name FROM event_definitions d WHERE d.tenant_id=?1
        AND EXISTS(SELECT 1 FROM triggers t,json_each(t.sources) source
          WHERE (t.tenant_id,t.event_definition_id)=(d.tenant_id,d.id) AND t.enabled=1 AND source.value->>'enabled'=1
            AND source.value->>'$.config.provider' IS NOT 'cloudflareTail' AND ${targetSource})
        AND NOT EXISTS(SELECT 1 FROM triggers t,json_each(t.sources) source
          WHERE (t.tenant_id,t.event_definition_id)=(d.tenant_id,d.id) AND t.enabled=1 AND source.value->>'enabled'=1
            AND source.value->>'$.config.provider' IS NOT 'cloudflareTail' AND NOT ${targetSource}) ORDER BY d.id`)
        .bind(this.owner.tenantId,identifier),
    ]);
    const snapshot = credential.results[0];
    if (!snapshot) throw new ServiceError(404,"not_found","Integration not found.");
    const sources = sourceRows.results.map(row=>({...row,deleteTrigger:row.deleteTrigger===1}));
    const fingerprint = await hmac(JSON.stringify([this.owner.tenantId,this.owner.userId,this.owner.sessionVersion,
      target.kind,identifier,snapshot.stamp,snapshot.version,impact.evidence]),this.secret);
    const pausedEvents=new Map([...impact.pausedEvents,...paused.results.map(row=>({id:row.id,name:row.name}))].map(row=>[row.id,row]));
    return {identifier,snapshot,change:impact.change,preview:{fingerprint,needsConfirmation:sources.length>0||impact.needsConfirmation,
      sources,lookups:impact.lookups,workloads:impact.workloads,clients:impact.clients,pausedEvents:[...pausedEvents.values()]}};

  }

  async preview(target:IntegrationRemovalTarget) {
    return (await this.inspect(target)).preview;
  }

  async confirm(target:IntegrationRemovalTarget,confirmation?:{fingerprint:string;confirmImpact:boolean}) {
    const {identifier,snapshot,preview,change} = await this.inspect(target);
    if ((confirmation && preview.fingerprint!==confirmation.fingerprint) ||
        (preview.needsConfirmation&&!confirmation?.confirmImpact)) throw conflict();
    const tenant = this.owner.tenantId, claim = crypto.randomUUID(), now = Date.now();
    const key = [tenant,identifier,claim] as const;
    const github = typeof identifier === "number";
    const connection = !github ? "provider_connections" : "github_installations";
    const select = !github ? "(tenant_id,kind)=(?1,?2)" : "(tenant_id,installation_id)=(?1,?2)";
    const stamp = !github ? "encrypted_value" : "CAST(updated_at AS TEXT)";
    const claimed = `EXISTS(SELECT 1 FROM ${connection} WHERE ${select} AND removal_claim=?3)`;
    const cleanup = [
      ...(target.kind === "linear"
        ? [this.db.prepare(`DELETE FROM linear_workspaces WHERE tenant_id=?1 AND ${claimed}`).bind(...key)]
        : []),
      ...(github
        ? [this.db.prepare(`DELETE FROM github_pending_verifications WHERE (tenant_id,installation_id)=(?1,?2) AND ${claimed}`).bind(...key)]
        : []),
    ];
    const idCondition=github?"installation_id=?4":"kind=?4";
    const [,removed] = await this.db.batch([
      change.claim(`EXISTS(SELECT 1 FROM ${connection} WHERE tenant_id=?1 AND ${idCondition} AND ${stamp}=?5)`,identifier,snapshot.stamp),
      this.db.prepare(`UPDATE ${connection} SET removal_claim=?3 WHERE ${select}
        AND ${stamp}=?4 AND ${change.guard("?1","?5")} RETURNING tenant_id`)
        .bind(...key,snapshot.stamp,change.mark),
      this.db.prepare(`DELETE FROM triggers AS t WHERE t.tenant_id=?1 AND ${affected} AND ${claimed}
        AND NOT EXISTS(SELECT 1 FROM json_each(t.sources) source WHERE NOT ${targetSource})`).bind(...key),
      this.db.prepare(`UPDATE triggers AS t SET
        sources=(SELECT json_group_array(json(source.value)) FROM json_each(t.sources) source WHERE NOT ${targetSource}),
        revision=revision+1,updated_at=max(updated_at+1,?4)
        WHERE t.tenant_id=?1 AND ${affected} AND ${claimed}`).bind(...key,now),
      ...cleanup,
      this.db.prepare(`DELETE FROM ${connection} WHERE ${select} AND removal_claim=?3`).bind(...key),
      ...change.finish(),
    ]);
    if (!removed.results.length) throw conflict();
    return {deleted:true as const};
  }
}
