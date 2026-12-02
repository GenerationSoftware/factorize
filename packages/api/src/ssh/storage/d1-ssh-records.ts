import { signingConfig } from "../../config/runtime";
import { decrypt, encrypt } from "../../crypto";
import type { HetznerProject } from "../../credentials/storage/hetzner-connection-repository";
import { sshClientKeyPair, type KeyPair } from "../../credentials/storage/ssh-client-key-repository";
import { storedHetznerSshHost, type StoredHetznerSshHost } from "../../credentials/storage/hetzner-ssh-repository";
import { ServiceError } from "../../service-contract";
import type { Env } from "../../types";
import { hetznerSshPin, sshTarget, type SshTarget } from "../api/contracts";
import type { z } from "zod";

type Pin = z.infer<typeof hetznerSshPin>;

export class D1SshRecords {
  private key: string;
  constructor(private db:D1Database, env:Env, private tenant:string, private owner:string) {
    this.key = signingConfig(env).credentialKey;
  }

  private prepare(query:string,...values:(string|number|null)[]) { return this.db.prepare(query).bind(this.tenant,...values); }
  private value(kind:string) {
    return this.prepare("SELECT encrypted_value FROM provider_connections WHERE tenant_id=?1 AND kind=?2",kind)
      .first<string>("encrypted_value");
  }
  private async decode(value:string) { return JSON.parse(await decrypt(value,this.key)); }
  private async get<T>(kind:string, validator:z.ZodType<T>) {
    const value=await this.value(kind);
    return value===null ? null : validator.parse(await this.decode(value));
  }
  private async list<T>(prefix:string, validator:z.ZodType<T>, limit:number) {
    const { results }=await this.prepare(`SELECT encrypted_value FROM provider_connections
      WHERE tenant_id=?1 AND substr(kind,1,length(?2))=?2 ORDER BY kind LIMIT ?3`,prefix,limit).all<{encrypted_value:string}>();
    return Promise.all(results.map(async row=>validator.parse(await this.decode(row.encrypted_value))));
  }
  private async remove(kind:string, expected?:string) {
    return !!(await this.prepare(`DELETE FROM provider_connections WHERE tenant_id=?1 AND kind=?2
      AND (?3 IS NULL OR encrypted_value=?3) RETURNING kind`,kind,expected??null).first());
  }

  async projectStamp(revision:string) {
    const stamp=await this.value("hetzner");
    return stamp && ((await this.decode(stamp)) as HetznerProject).revision===revision ? stamp : null;
  }

  private async writeProjectRecord(kind:string,value:unknown, projectStamp:string, replace:boolean, expected?:string) {
    const sealed=await encrypt(JSON.stringify(value),this.key);
    return !!(await this.prepare(`INSERT INTO provider_connections(tenant_id,kind,encrypted_value,updated_at)
      SELECT ?1,?2,?3,?4 WHERE EXISTS(SELECT 1 FROM provider_connections
        WHERE tenant_id=?1 AND kind='hetzner' AND encrypted_value=?5)
        AND (?6 IS NULL OR EXISTS(SELECT 1 FROM provider_connections WHERE tenant_id=?1 AND kind=?2 AND encrypted_value=?6))
      ON CONFLICT(tenant_id,kind) DO ${replace ? "UPDATE SET encrypted_value=excluded.encrypted_value,updated_at=excluded.updated_at" : "NOTHING"}
      RETURNING kind`,kind,sealed,Date.now(),projectStamp,expected??null).first());
  }

  keyForClient(installation:string) { return this.get("ssh-client-key:"+installation,sshClientKeyPair); }

  async createClientKey(installation:string, create:()=>KeyPair) {
    const existing=await this.keyForClient(installation);
    if(existing)return existing;
    const pair=sshClientKeyPair.parse(create());
    const kind="ssh-client-key:"+installation;
    const inserted=await this.prepare(`INSERT INTO provider_connections(tenant_id,kind,encrypted_value,updated_at)
      VALUES(?1,?2,?3,?4) ON CONFLICT(tenant_id,kind) DO NOTHING RETURNING kind`,
      kind,await encrypt(JSON.stringify(pair),this.key),Date.now()).first();
    if(inserted)return pair;
    const raced=await this.keyForClient(installation);
    if(!raced)throw new ServiceError(409,"ssh_client_changed","The SSH client changed. Try again.");
    return raced;
  }

  listHosts() {
    return this.list("hetzner-ssh:",storedHetznerSshHost,-1).then(hosts=>hosts.filter(h=>h.ownerId===this.owner));
  }
  getHost(server:number) { return this.get("hetzner-ssh:"+server,storedHetznerSshHost); }
  addHost(host:StoredHetznerSshHost,stamp:string) {
    return this.writeProjectRecord("hetzner-ssh:"+host.serverId,host,stamp,false);
  }
  async removeHost(server:number) {
    const kind="hetzner-ssh:"+server,stamp=await this.value(kind);
    return !!(stamp && storedHetznerSshHost.parse(await this.decode(stamp)).ownerId===this.owner && await this.remove(kind,stamp));
  }

  private get targetPrefix(){ return "ssh-target:"+this.owner+":"; }
  listTargets() { return this.list(this.targetPrefix,sshTarget,100); }
  getTarget(id:string) { return this.get(this.targetPrefix+id,sshTarget); }
  removeTarget(id:string) { return this.remove(this.targetPrefix+id); }

  async addTarget(value:SshTarget) {
    const sealed=await encrypt(JSON.stringify(value),this.key);
    const added=await this.prepare(`INSERT INTO provider_connections(tenant_id,kind,encrypted_value,updated_at)
      SELECT ?1,?2,?3,?4 WHERE (SELECT count(*) FROM provider_connections
        WHERE tenant_id=?1 AND substr(kind,1,length(?5))=?5)<100 RETURNING kind`,
      this.targetPrefix+value.id,sealed,Date.now(),this.targetPrefix).first();
    if(!added)throw new ServiceError(409,"ssh_target_limit","Remove a saved SSH target before adding another.");
    return value;
  }

  private get pinPrefix(){ return "hetzner-command-ssh:"+this.owner+":"; }
  getPin(server:number) { return this.get(this.pinPrefix+server,hetznerSshPin); }
  listPins(revision:string) {
    return this.list(this.pinPrefix,hetznerSshPin,100).then(pins=>pins.filter(p=>p.projectRevision===revision));
  }
  savePin(pin:Pin,stamp:string,replace:boolean) {
    return this.writeProjectRecord(this.pinPrefix+pin.serverId,pin,stamp,replace);
  }
  removePin(id:number) { return this.remove(this.pinPrefix+id); }
  async markPinMismatch(pin:Pin,projectStamp:string) {
    const kind=this.pinPrefix+pin.serverId,stamp=await this.value(kind);
    const current=stamp && hetznerSshPin.parse(await this.decode(stamp));
    if(current && current.revision===pin.revision && !current.needsVerification) {
      await this.writeProjectRecord(kind,{...current,needsVerification:true},projectStamp,true,stamp);
    }
  }
}
