import type { IntegrationRemovalTarget } from "../api/integration-removal-contracts";

type Registration = { id:string; revision:number; epoch:number };
type Row = Registration & { name:string; revoked:number };

export async function inspectD1IntegrationImpact(db:D1Database,tenant:string,target:IntegrationRemovalTarget){
  const registration=db.prepare(`SELECT id,revision,epoch FROM agent_integrations
    WHERE (tenant_id,kind,credential_id)=(?1,?2,?3)`).bind(tenant,target.kind,target.id);
  const integration=`(${registrationSQL()})`;
  const prefix=`'integration:'||${integration}||':%'`;
  const clauses=(...columns:string[])=>columns.map(column=>`EXISTS(SELECT 1 FROM json_each(${column}) WHERE value LIKE ${prefix})`).join(" OR ");
  const key=[tenant,target.kind,target.id] as const;
  const [registry,revision,installations,issuances,vms,portable]=await db.batch<Row>([
    registration,
    db.prepare("SELECT coalesce((SELECT revision FROM integration_removal_revision WHERE tenant_id=?1),0) AS revision").bind(tenant),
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
  const clients=[...new Map([...installations.results,...issuances.results].map(({id,name})=>[id,{id,name}])).values()]
    .sort((a,b)=>a.id.localeCompare(b.id));
  const workloads=[...vms.results.map(({id,name,revoked})=>({id,name,revoked:!!revoked})),
    ...portable.results.map(({id,name})=>({id,name,revoked:false}))];
  return {
    evidence:{revision:revision.results[0]!.revision,registration:entry??null},
    clients,workloads,needsConfirmation:!!(clients.length||workloads.length),
    change:new D1IntegrationChange(db,tenant,revision.results[0]!.revision),
  };
}

function registrationSQL(){ return "SELECT id FROM agent_integrations WHERE (tenant_id,kind,credential_id)=(?1,?2,?3)"; }

export class D1IntegrationChange {
  readonly mark=crypto.randomUUID();
  constructor(private db:D1Database,private tenant:string,private revision:number){}
  guard(tenant:string,parameter:string){
    return `EXISTS(SELECT 1 FROM integration_removal_claims WHERE tenant_id=${tenant} AND id=${parameter})`;
  }
  claim(credentialStillCurrent:string, ...params:(number|string|null)[]){
    return this.db.prepare(`INSERT INTO integration_removal_claims(tenant_id,id) SELECT ?1,?2
      WHERE coalesce((SELECT revision FROM integration_removal_revision WHERE tenant_id=?1),0)=?3
        AND (${credentialStillCurrent}) RETURNING id`).bind(this.tenant,this.mark,this.revision,...params);
  }
  finish(){
    return [this.db.prepare("DELETE FROM integration_removal_claims WHERE tenant_id=?1 AND id=?2").bind(this.tenant,this.mark)];
  }
}
