export function liveD1Attachment(db: D1Database, tenant: string, id: string) {
  return db.prepare(`SELECT a.sequence,a.public_key,a.enrollment_hash,a.grant_id,g.workload,g.scopes
    FROM portable_attachments a JOIN portable_grants g ON (g.tenant_id,g.id)=(a.tenant_id,a.grant_id)
    WHERE a.tenant_id=?1 AND a.id=?2 AND a.expires_at>?3 AND g.revoked_at IS NULL`)
    .bind(tenant,id,Date.now()).first<{
      sequence: number; public_key: string | null; enrollment_hash: string | null;
      grant_id: string; workload: string; scopes: string;
    }>().then(row => row && ({
      ...row, public_key: row.public_key ? JSON.parse(row.public_key) as JsonWebKey : null, scopes: JSON.parse(row.scopes) as string[],
    }));
}

export function consumeD1Attachment(db: D1Database, input: {
  tenant: string; id: string; sequence: number; issuedAt: number; workload: string;
  key: JsonWebKey | null; enrollmentHash: string | null; disconnect: boolean; heartbeat: boolean;
}) {
  const now = Date.now(), expiresAt = input.disconnect ? now : input.heartbeat ? now + 30_000 : null;
  return db.prepare(`UPDATE portable_attachments SET sequence=?3,enrollment_hash=NULL,
    public_key=coalesce(public_key,?4),expires_at=coalesce(?5,expires_at)
    WHERE (tenant_id,id)=(?1,?2) AND expires_at>?6
      AND ((?4 IS NOT NULL AND public_key IS NULL AND enrollment_hash=?7)
        OR (?4 IS NULL AND public_key IS NOT NULL AND sequence<?3))
      AND ?8 BETWEEN ?6-15000 AND ?6+5000
      AND EXISTS (SELECT 1 FROM portable_grants g
        WHERE g.tenant_id=?1 AND g.id=portable_attachments.grant_id AND g.workload=?9 AND g.revoked_at IS NULL)
    RETURNING grant_id,(SELECT scopes FROM portable_grants WHERE tenant_id=?1 AND id=grant_id) AS scopes`)
    .bind(input.tenant,input.id,input.sequence,input.key ? JSON.stringify(input.key) : null,expiresAt,now,
      input.enrollmentHash,input.issuedAt*1000,input.workload).first<{ grant_id: string; scopes: string }>();
}
