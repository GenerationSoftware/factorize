import type { DatabaseClient } from "../../postgres/database";

export async function lockIntegrationTopology(sql: DatabaseClient, tenantId: string) {
  await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`integration-topology:${tenantId}`]);
}
