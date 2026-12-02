import { hmac } from "../../crypto";
import { ServiceError } from "../../service-contract";
import type { OAuthProps } from "../../types";
import type { IntegrationRemovalTarget } from "../api/integration-removal-contracts";

const linearSource = "(source.value->>'kind'='webhook' AND source.value->>'$.config.provider'='linear')";
const affected = `EXISTS(SELECT 1 FROM json_each(t.sources) source WHERE ${linearSource})`;
const version = `(SELECT json_group_array(json(data)) FROM (
  SELECT json_array(t.id,t.revision,t.enabled,t.updated_at,d.id,d.current_revision,d.updated_at) AS data
  FROM triggers t JOIN event_definitions d ON (d.tenant_id,d.id)=(t.tenant_id,t.event_definition_id)
  WHERE t.tenant_id=?1 AND EXISTS(SELECT 1 FROM triggers related,json_each(related.sources) source
    WHERE related.tenant_id=t.tenant_id AND related.event_definition_id=d.id AND ${linearSource}) ORDER BY t.id
))`;
const conflict = () => new ServiceError(409,"conflict","Integration impact changed. Review a new preview before removing it.");

export class D1LinearRemoval {
  constructor(private db:D1Database,private owner:OAuthProps,private secret:string) {}

  private async inspect(target:IntegrationRemovalTarget) {
    if (target.kind!=="linear" || target.id!=="linear") throw new ServiceError(503,"unavailable","This integration cannot be removed during the database migration.");
    type Source = {id:string;triggerId:string;triggerName:string;eventId:string;eventName:string;sourceName:string;deleteTrigger:number};
    type Snapshot = {encrypted_value:string;version:string};
    const [credential,sourceRows,paused] = await this.db.batch<Snapshot & Source & {name:string}>([
      this.db.prepare(`SELECT encrypted_value,${version} AS version FROM provider_connections WHERE tenant_id=?1 AND kind='linear'`)
        .bind(this.owner.tenantId),
      this.db.prepare(`SELECT source.value->>'id' AS id,t.id AS triggerId,t.name AS triggerName,d.id AS eventId,d.name AS eventName,
        source.value->>'slug' AS sourceName,NOT EXISTS(SELECT 1 FROM json_each(t.sources) other
          WHERE NOT (other.value->>'kind'='webhook' AND coalesce(other.value->>'$.config.provider','')='linear')) AS deleteTrigger
        FROM triggers t JOIN event_definitions d ON (d.tenant_id,d.id)=(t.tenant_id,t.event_definition_id),json_each(t.sources) source
        WHERE t.tenant_id=?1 AND ${linearSource} ORDER BY t.id,id`).bind(this.owner.tenantId),
      this.db.prepare(`SELECT d.id,d.name FROM event_definitions d WHERE d.tenant_id=?1
        AND EXISTS(SELECT 1 FROM triggers t,json_each(t.sources) source
          WHERE (t.tenant_id,t.event_definition_id)=(d.tenant_id,d.id) AND t.enabled=1 AND source.value->>'enabled'=1 AND ${linearSource})
        AND NOT EXISTS(SELECT 1 FROM triggers t,json_each(t.sources) source
          WHERE (t.tenant_id,t.event_definition_id)=(d.tenant_id,d.id) AND t.enabled=1 AND source.value->>'enabled'=1
            AND NOT (source.value->>'kind'='webhook' AND coalesce(source.value->>'$.config.provider','')='linear')) ORDER BY d.id`)
        .bind(this.owner.tenantId),
    ]);
    const snapshot = credential.results[0];
    if (!snapshot) throw new ServiceError(404,"not_found","Integration not found.");
    const sources = sourceRows.results.map(row=>({...row,deleteTrigger:row.deleteTrigger===1}));
    const fingerprint = await hmac(JSON.stringify([this.owner.tenantId,this.owner.userId,this.owner.sessionVersion,
      snapshot.encrypted_value,snapshot.version]),this.secret);
    return {snapshot,preview:{fingerprint,needsConfirmation:sources.length>0,sources,lookups:[],workloads:[],clients:[],
      pausedEvents:paused.results.map(row=>({id:row.id,name:row.name}))}};
  }

  async preview(target:IntegrationRemovalTarget) {
    return (await this.inspect(target)).preview;
  }

  async confirm(target:IntegrationRemovalTarget,confirmation:{fingerprint:string;confirmImpact:boolean}) {
    const {snapshot,preview} = await this.inspect(target);
    if (preview.fingerprint!==confirmation.fingerprint || (preview.needsConfirmation&&!confirmation.confirmImpact)) throw conflict();
    const tenant = this.owner.tenantId, claim = crypto.randomUUID(), now = Date.now();
    const claimed = "EXISTS(SELECT 1 FROM provider_connections WHERE tenant_id=?1 AND kind='linear' AND removal_claim=?2)";
    const [removed] = await this.db.batch([
      this.db.prepare(`UPDATE provider_connections SET removal_claim=?2 WHERE tenant_id=?1 AND kind='linear'
        AND encrypted_value=?3 AND ${version}=?4 RETURNING kind`).bind(tenant,claim,snapshot.encrypted_value,snapshot.version),
      this.db.prepare(`DELETE FROM triggers AS t WHERE t.tenant_id=?1 AND ${affected} AND ${claimed}
        AND NOT EXISTS(SELECT 1 FROM json_each(t.sources) source WHERE NOT
          (source.value->>'kind'='webhook' AND coalesce(source.value->>'$.config.provider','')='linear'))`).bind(tenant,claim),
      this.db.prepare(`UPDATE triggers AS t SET
        sources=(SELECT json_group_array(json(source.value)) FROM json_each(t.sources) source WHERE NOT
          (source.value->>'kind'='webhook' AND coalesce(source.value->>'$.config.provider','')='linear')),
        revision=revision+1,updated_at=max(updated_at+1,?3)
        WHERE t.tenant_id=?1 AND ${affected} AND ${claimed}`).bind(tenant,claim,now),
      this.db.prepare(`DELETE FROM linear_workspaces WHERE tenant_id=?1 AND ${claimed}`).bind(tenant,claim),
      this.db.prepare("DELETE FROM provider_connections WHERE tenant_id=?1 AND kind='linear' AND removal_claim=?2").bind(tenant,claim),
    ]);
    if (!removed.results.length) throw conflict();
    return {deleted:true as const};
  }
}
