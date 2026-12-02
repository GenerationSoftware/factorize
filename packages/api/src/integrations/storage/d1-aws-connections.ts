import type { AwsRegion } from "../providers/aws/policy";
import type { AwsConnection } from "./aws-connections";

const fields = 'id,name,region,role_arn AS "roleArn",oauth_installation_id AS "oauthInstallationId",revision';
const owner = "tenant_id=?1 AND user_id=?2";
const activeInstallation = `i.tenant_id=?1 AND i.user_id=?2 AND i.revoked_at IS NULL
  AND i.active_grant_id IS NOT NULL AND i.active_session_version=?6`;

export class D1AwsConnections {
  constructor(private db: D1Database, private tenantId: string, private userId: string) {}

  private prepare(query: string, ...params: (number | string | null)[]) {
    return this.db.prepare(query).bind(this.tenantId, this.userId, ...params);
  }

  async list() {
    const { results } = await this.prepare(`SELECT ${fields} FROM aws_connections
      WHERE ${owner} ORDER BY created_at DESC, id`).all<AwsConnection>();
    return results;
  }

  get(id: string) {
    return this.prepare(`SELECT ${fields} FROM aws_connections WHERE ${owner} AND id=?3`, id).first<AwsConnection>();
  }

  getForGrant(id: string, installation: string, grant: string, sessionVersion: number) {
    return this.prepare(`SELECT ${fields} FROM aws_connections WHERE ${owner} AND id=?3
      AND oauth_installation_id=?4 AND role_arn IS NOT NULL AND EXISTS (
        SELECT 1 FROM oauth_installations i WHERE ${activeInstallation} AND i.id=?4 AND i.active_grant_id=?5
      )`, id, installation, grant, sessionVersion).first<AwsConnection>();
  }

  async create(name: string, region: AwsRegion) {
    const connection = await this.prepare(`INSERT INTO aws_connections(tenant_id,user_id,id,name,region,created_at)
      VALUES(?1,?2,?3,?4,?5,?6) RETURNING ${fields}`, crypto.randomUUID(), name, region, Date.now()).first<AwsConnection>();
    if (!connection) throw new Error("AWS connection creation returned no record");
    return connection;
  }

  activate(id: string, revision: number, arn: string) {
    return this.prepare(`UPDATE aws_connections SET role_arn=?5,revision=revision+1
      WHERE ${owner} AND id=?3 AND revision=?4 AND (role_arn IS NULL OR role_arn=?5)
      RETURNING ${fields}`, id, revision, arn).first<AwsConnection>();
  }

  allow(id: string, revision: number, installation: string | null, sessionVersion: number) {
    return this.prepare(`UPDATE aws_connections SET oauth_installation_id=?5,revision=revision+1
      WHERE ${owner} AND id=?3 AND revision=?4 AND role_arn IS NOT NULL AND (
        ?5 IS NULL OR EXISTS (SELECT 1 FROM oauth_installations i WHERE ${activeInstallation} AND i.id=?5)
      ) RETURNING ${fields}`, id, revision, installation, sessionVersion).first<AwsConnection>();
  }

  async remove(id: string) {
    return !!(await this.prepare(`DELETE FROM aws_connections WHERE ${owner} AND id=?3 RETURNING id`, id).first());
  }
}
