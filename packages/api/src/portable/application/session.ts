import { Buffer } from "node:buffer";
import { z } from "zod";
import { databaseFor, type DatabaseClient } from "../../postgres/database";
import { currentVmScopes } from "../../vm-grants/application/vm-permissions";
import type { Env, OAuthProps } from "../../types";
import { digest, denied } from "./grants";

const base = "/api/v1/workloads/";
export const proxyPath = "/api/v1/agent/requests";
const paths = [
  base + "redeem",
  base + "heartbeat",
  base + "disconnect",
  proxyPath,
];
const part = z.string().regex(/^[A-Za-z0-9_-]+$/);
const point = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const publicKey = z.strictObject({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: point,
  y: point,
});
const header = z.strictObject({
  typ: z.literal("factorize-attachment+jwt"),
  alg: z.literal("ES256"),
});
const claimsSchema = z.strictObject({
  tenant: z.uuid(),
  attachment: z.uuid(),
  seq: z.number().int().nonnegative().safe(),
  iat: z.number().int(),
  htu: z.string(),
  htm: z.literal("POST"),
  body: point,
});
export const redemption = z.strictObject({ secret: point, key: publicKey });
const proxyBody = z.strictObject({
  integration: z.uuid(),
  method: z.literal("GET"),
  path: z.enum(["/2/users/me", "/zones"]),
});
type Attachment = {
  grant_id: string;
  integration_scope: string;
  path: string;
  public_key: JsonWebKey | null;
  enrollment_hash: string | null;
};
async function live(
  db: DatabaseClient,
  tenant: string,
  id: string,
  lock = false,
) {
  return (
    await db.query<Attachment>(
      `SELECT a.public_key,a.enrollment_hash,a.grant_id,g.integration_scope,g.path
    FROM app.portable_attachments a JOIN app.portable_grants g ON (g.tenant_id,g.id)=(a.tenant_id,a.grant_id)
    WHERE a.tenant_id=$1 AND a.id=$2 AND a.expires_at>clock_timestamp() AND g.revoked_at IS NULL
    ${lock ? "FOR UPDATE OF a FOR SHARE OF g" : ""}`,
      [tenant, id],
    )
  ).rows[0];
}
export async function portableScopes(env: Env, auth: OAuthProps) {
  const db = databaseFor(env).pool;
  const row = await live(db, auth.tenantId, auth.portableAttachment!);
  if (!row?.public_key || row.grant_id !== auth.vmGrantId) return null;
  return currentVmScopes(db, auth.tenantId, [
    "proxy:use",
    row.integration_scope,
  ]);
}
async function smallBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw denied();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 2048) {
      await reader.cancel();
      throw denied();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
export async function attachmentRequest(
  env: Env,
  request: Request,
  dispatch: (request: Request, auth: OAuthProps) => Promise<Response>,
) {
  const url = new URL(request.url);
  try {
    if (
      url.protocol !== "https:" ||
      request.method !== "POST" ||
      url.search ||
      !paths.includes(url.pathname)
    )
      throw denied();
    const proof = request.headers.get("X-Factorize-Attachment-Proof") ?? "";
    if (proof.length > 2048) throw denied();
    const [h, p, s] = z.tuple([part, part, part]).parse(proof.split("."));
    header.parse(JSON.parse(Buffer.from(h, "base64url").toString()));
    const claims = claimsSchema.parse(
      JSON.parse(Buffer.from(p, "base64url").toString()),
    );
    const bytes = await smallBody(request);
    if (claims.htu !== request.url || claims.body !== digest(bytes))
      throw denied();
    const body = JSON.parse(bytes.toString());
    const redeem =
      url.pathname === base + "redeem" ? redemption.parse(body) : null;
    const query = url.pathname === proxyPath ? proxyBody.parse(body) : null;
    if (!redeem && !query) z.strictObject({}).parse(body);
    const auth = await databaseFor(env).transaction(async (db) => {
      const row = await live(db, claims.tenant, claims.attachment, true);
      if (!row) throw denied();
      const key = redeem?.key ?? row.public_key;
      if (
        !key ||
        (redeem &&
          (row.public_key ||
            row.enrollment_hash !== digest(redeem.secret) ||
            claims.seq !== 0))
      )
        throw denied();
      const imported = await crypto.subtle.importKey(
        "jwk",
        key,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
      if (
        !(await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          imported,
          Uint8Array.from(Buffer.from(s, "base64url")),
          new TextEncoder().encode(h + "." + p),
        ))
      )
        throw denied();
      if (
        query &&
        (row.path !== query.path ||
          row.integration_scope.split(":")[1] !== query.integration)
      )
        throw denied();
      const scopes = await currentVmScopes(db, claims.tenant, [
        "proxy:use",
        row.integration_scope,
      ]);
      if (!scopes.includes(row.integration_scope)) throw denied();
      const changed = await db.query(
        `UPDATE app.portable_attachments SET sequence=$3, enrollment_hash=NULL,
        public_key=coalesce(public_key,$4::jsonb),expires_at=CASE WHEN $5 THEN clock_timestamp() WHEN $6 THEN clock_timestamp()+interval '30 seconds' ELSE expires_at END
        WHERE tenant_id=$1 AND id=$2 AND expires_at>clock_timestamp()
        AND ($7 AND public_key IS NULL OR NOT $7 AND public_key IS NOT NULL AND sequence<$3)
        AND to_timestamp($8) BETWEEN clock_timestamp()-interval '15 seconds' AND clock_timestamp()+interval '5 seconds'`,
        [
          claims.tenant,
          claims.attachment,
          claims.seq,
          redeem ? JSON.stringify(key) : null,
          url.pathname === base + "disconnect",
          !!redeem || url.pathname === base + "heartbeat",
          !!redeem,
          claims.iat,
        ],
      );
      if (changed.rowCount !== 1) throw denied();
      return {
        tenantId: claims.tenant,
        userId: row.grant_id,
        vmGrantId: row.grant_id,
        scopes,
        authMethod: "vm" as const,
        portableAttachment: claims.attachment,
        sessionVersion: 0,
      };
    });
    if (query)
      return dispatch(
        new Request(request.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(query),
          signal: request.signal,
        }),
        auth,
      );
    return Response.json(
      { active: url.pathname !== base + "disconnect" },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return Response.json(
      { error: { code: "invalid_attachment" } },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }
}
