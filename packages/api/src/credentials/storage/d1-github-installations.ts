import type { Env } from "../../types";
import { databaseFor } from "../../postgres/database";
import { GitHubRepository } from "./github-repository";

type Installation = {tenant_id:string;installation_id:number;account_login:string;account_type:string;state:"active"|"suspended";updated_at:number};
export function githubInstallations(env:Env,tenant:string) {
  return env.DB ? new D1GitHubInstallations(env.DB,tenant) : new GitHubRepository(databaseFor(env),tenant);
}

export function locateGitHubInstallation(env:Env,id:number) {
  return env.DB ? env.DB.prepare("SELECT * FROM github_installations WHERE installation_id=?1").bind(id).first<Installation>()
    : GitHubRepository.locate(databaseFor(env),id);
}

class D1GitHubInstallations {
  constructor(private db:D1Database,private tenant:string) {}

  async installations() {
    const {results} = await this.db.prepare("SELECT * FROM github_installations WHERE tenant_id=?1 ORDER BY account_login,installation_id")
      .bind(this.tenant).all<Installation>();
    return results.map(row=>({installationId:row.installation_id,accountLogin:row.account_login,
      accountType:row.account_type,state:row.state,updatedAt:new Date(row.updated_at).toISOString()}));
  }

  installation(id:number) {
    return this.db.prepare("SELECT * FROM github_installations WHERE (tenant_id,installation_id)=(?1,?2)")
      .bind(this.tenant,id).first<Installation>();
  }

  async save(input:{installationId:number;accountLogin:string;accountType:string;state:"active"|"suspended"}) {
    const saved = await this.db.prepare(`INSERT INTO github_installations(tenant_id,installation_id,account_login,account_type,state,updated_at)
      VALUES (?1,?2,?3,?4,?5,?6)
      ON CONFLICT(installation_id) DO UPDATE SET account_login=excluded.account_login,account_type=excluded.account_type,
        state=excluded.state,updated_at=max(github_installations.updated_at+1,excluded.updated_at)
        WHERE github_installations.tenant_id=excluded.tenant_id RETURNING installation_id`)
      .bind(this.tenant,input.installationId,input.accountLogin,input.accountType,input.state,Date.now()).first();
    if (!saved) throw new Error("installation_conflict");
  }

  async updateState(id:number,state:"active"|"suspended") {
    return !!await this.db.prepare(`UPDATE github_installations SET state=?3,updated_at=max(updated_at+1,?4)
      WHERE (tenant_id,installation_id)=(?1,?2) RETURNING installation_id`).bind(this.tenant,id,state,Date.now()).first();
  }

  async delete(id:number) {
    return !!await this.db.prepare("DELETE FROM github_installations WHERE (tenant_id,installation_id)=(?1,?2) RETURNING installation_id")
      .bind(this.tenant,id).first();
  }

  async saveSetupState(nonce:string,expiresAt:number) {
    await this.db.prepare("INSERT INTO github_setup_states(tenant_id,nonce,expires_at) VALUES (?1,?2,?3)")
      .bind(this.tenant,nonce,expiresAt*1000).run();
  }

  async consumeSetupState(nonce:string) {
    return !!await this.db.prepare(`UPDATE github_setup_states SET used_at=?3 WHERE (tenant_id,nonce)=(?1,?2)
      AND expires_at>?3 AND used_at IS NULL RETURNING nonce`).bind(this.tenant,nonce,Date.now()).first();
  }
}
