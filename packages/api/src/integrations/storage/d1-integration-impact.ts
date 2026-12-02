import type { EventEnrichment } from "../../events/api/event-enrichment-contracts";
import type { IntegrationRemovalTarget } from "../api/integration-removal-contracts";
import { removedLookupSteps } from "./integration-removal-topology";

type Plan = { id:string; revision:number; enrichment:EventEnrichment };
type Registration = { id:string; revision:number; epoch:number };
type Lookup = { eventId:string; eventName:string; name:string; cascaded:boolean };
type Row = Registration & { name:string; enrichment:string; revoked:number; installationId:string };

export async function inspectD1IntegrationImpact(db:D1Database,tenant:string,target:IntegrationRemovalTarget){
  const registration=db.prepare(`SELECT id,revision,epoch FROM agent_integrations
    WHERE (tenant_id,kind,credential_id)=(?1,?2,?3)`).bind(tenant,target.kind,target.id);
  const integration=`(${registrationSQL()})`;
  const prefix=`'integration:'||${integration}||':%'`;
  const clauses=(...columns:string[])=>columns.map(column=>`EXISTS(SELECT 1 FROM json_each(${column}) WHERE value LIKE ${prefix})`).join(" OR ");
  const key=[tenant,target.kind,target.id] as const;
  const [registry,revision,events,installations,issuances,vms,portable]=await db.batch<Row>([
    registration,
    db.prepare("SELECT coalesce((SELECT revision FROM integration_removal_revision WHERE tenant_id=?1),0) AS revision").bind(tenant),
    db.prepare(`SELECT d.id,d.name,d.current_revision AS revision,r.enrichment FROM event_definitions d
      JOIN event_definition_revisions r ON (r.tenant_id,r.definition_id,r.revision)=(d.tenant_id,d.id,d.current_revision)
      WHERE d.tenant_id=?1 AND EXISTS(SELECT 1 FROM json_each(r.enrichment,'$.extraDataUrls')
        WHERE value->>'integration'=${integration}) ORDER BY d.id`).bind(...key),
    db.prepare(`SELECT id,coalesce(display_name,client_id) AS name FROM oauth_installations
      WHERE tenant_id=?1 AND revoked_at IS NULL AND (${clauses("selected_scopes","active_scopes")}) ORDER BY id`).bind(...key),
    db.prepare(`SELECT i.id,coalesce(i.display_name,i.client_id) AS name FROM native_oauth_issuances p
      JOIN oauth_installations i ON (i.tenant_id,i.user_id,i.id)=(p.tenant_id,p.user_id,p.installation_id)
      WHERE p.tenant_id=?1 AND p.expires_at>?4 AND i.revoked_at IS NULL AND (${clauses("p.selected_scopes","p.credential_scopes")})
      ORDER BY i.id`).bind(...key,Date.now()),
    db.prepare(`SELECT id,iif(vm_app='',vm,vm_app||' / '||vm) AS name,provider_id=${integration} AS revoked
      FROM vm_permission_grants WHERE tenant_id=?1 AND revoked_at IS NULL
        AND (provider_id=${integration} OR ${clauses("scopes")}) ORDER BY id`).bind(...key),
    db.prepare(`SELECT id,workload AS name FROM portable_grants WHERE tenant_id=?1 AND revoked_at IS NULL
      AND (${clauses("scopes")}) ORDER BY id`).bind(...key),
  ]);
  const entry=registry.results[0];
  const definitions:Plan[]=[],lookups:Lookup[]=[];
  if(entry)for(const event of events.results){
    const enrichment=JSON.parse(event.enrichment) as EventEnrichment;
    const removed=removedLookupSteps(enrichment,entry.id);
    if(!removed.length)continue;
    definitions.push({id:event.id,revision:event.revision,
      enrichment:{...enrichment,extraDataUrls:enrichment.extraDataUrls.filter(step=>!removed.some(item=>item.name===step.name))}});
    lookups.push(...removed.map(step=>({...step,eventId:event.id,eventName:event.name})));
  }
  const clients=[...new Map([...installations.results,...issuances.results].map(({id,name})=>[id,{id,name}])).values()]
    .sort((a,b)=>a.id.localeCompare(b.id));
  const workloads=[...vms.results.map(({id,name,revoked})=>({id,name,revoked:!!revoked})),
    ...portable.results.map(({id,name})=>({id,name,revoked:false}))];
  const pausedEvents=events.results.filter(event=>definitions.some(plan=>plan.id===event.id)).map(({id,name})=>({id,name}));
  return {
    evidence:{revision:revision.results[0]!.revision,registration:entry??null},
    lookups,clients,workloads,pausedEvents,needsConfirmation:!!(lookups.length||clients.length||workloads.length),
    change:new D1IntegrationChange(db,tenant,revision.results[0]!.revision,definitions),
  };
}

function registrationSQL(){ return "SELECT id FROM agent_integrations WHERE (tenant_id,kind,credential_id)=(?1,?2,?3)"; }

export class D1IntegrationChange {
  readonly mark=crypto.randomUUID();
  constructor(private db:D1Database,private tenant:string,private revision:number,private definitions:Plan[]){}
  guard(tenant:string,parameter:string){
    return `EXISTS(SELECT 1 FROM integration_removal_claims WHERE tenant_id=${tenant} AND id=${parameter})`;
  }
  claim(credentialStillCurrent:string, ...params:(number|string|null)[]){
    return this.db.prepare(`INSERT INTO integration_removal_claims(tenant_id,id) SELECT ?1,?2
      WHERE coalesce((SELECT revision FROM integration_removal_revision WHERE tenant_id=?1),0)=?3
        AND (${credentialStillCurrent}) RETURNING id`).bind(this.tenant,this.mark,this.revision,...params);
  }
  finish(){
    const guard=this.guard("?1","?2");
    const changes=this.definitions.length?[
      this.db.prepare(`INSERT INTO event_definition_revisions(tenant_id,definition_id,revision,payload_schema,enrichment,evaluator_authority,enrichment_pause_reason)
        SELECT d.tenant_id,d.id,d.current_revision+1,r.payload_schema,plan.value->'enrichment',r.evaluator_authority,'integration_removed'
        FROM json_each(?3) plan JOIN event_definitions d ON (d.tenant_id,d.id,d.current_revision)=(?1,plan.value->>'id',plan.value->>'revision')
        JOIN event_definition_revisions r ON (r.tenant_id,r.definition_id,r.revision)=(d.tenant_id,d.id,d.current_revision)
        WHERE ${guard}`).bind(this.tenant,this.mark,JSON.stringify(this.definitions)),
      this.db.prepare(`UPDATE event_definitions SET current_revision=current_revision+1,updated_at=max(updated_at+1,?4)
        WHERE tenant_id=?1 AND ${guard} AND EXISTS(SELECT 1 FROM json_each(?3) plan
          WHERE (event_definitions.id,event_definitions.current_revision)=(plan.value->>'id',plan.value->>'revision'))`)
        .bind(this.tenant,this.mark,JSON.stringify(this.definitions),Date.now()),
    ]:[];
    return [...changes,this.db.prepare("DELETE FROM integration_removal_claims WHERE tenant_id=?1 AND id=?2").bind(this.tenant,this.mark)];
  }
}
