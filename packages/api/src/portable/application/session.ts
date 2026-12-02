import { consumeD1Attachment, liveD1Attachment } from "../storage/d1-portable-grants";
import { proxyRequestLimit } from "../../proxy/api/agent-api-contracts";
import { Buffer } from "node:buffer";
import { z } from "zod";
import { databaseFor, type DatabaseClient } from "../../postgres/database";
import { currentD1VmScopes, currentVmScopes } from "../../vm-grants/application/vm-permissions";
import type { Env, OAuthProps } from "../../types";
import { digest, denied } from "./grants";

const base = "/api/v1/workloads/";
export const proxyPath = "/api/v1/agent/requests";
const paths = [
  base + "redeem",
  base + "heartbeat",
  base + "disconnect",
  proxyPath,
  "/api/v1/agent/responses/read",
  "/api/v1/agent/responses/query",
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
  workload: z.uuid(),
  attachment: z.uuid(),
  seq: z.number().int().nonnegative().safe(),
  iat: z.number().int(),
  htu: z.string(),
  htm: z.literal("POST"),
  body: point,
});
export const redemption = z.strictObject({ secret: point, key: publicKey });
type Attachment = {
  sequence: string;
  grant_id: string;
  workload: string;
  scopes: string[];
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
      `SELECT a.sequence,a.public_key,a.enrollment_hash,a.grant_id,g.workload,g.scopes
    FROM app.portable_attachments a JOIN app.portable_grants g ON (g.tenant_id,g.id)=(a.tenant_id,a.grant_id)
    WHERE a.tenant_id=$1 AND a.id=$2 AND a.expires_at>clock_timestamp() AND g.revoked_at IS NULL
    ${lock ? "FOR UPDATE OF a FOR SHARE OF g" : ""}`,
      [tenant, id],
    )
  ).rows[0];
}
export async function portableScopes(env: Env, auth: OAuthProps) {
  const attachment = auth.portableAttachment;
  if (!attachment) return null;
  const row = env.DB ? await liveD1Attachment(env.DB,auth.tenantId,attachment) : await live(databaseFor(env).pool,auth.tenantId,attachment);
  if (!row?.public_key || row.grant_id !== auth.vmGrantId || row.workload !== auth.userId) return null;
  const scopes = row.scopes.filter(scope => auth.scopes.includes(scope));
  return env.DB ? currentD1VmScopes(env.DB,auth.tenantId,scopes) : currentVmScopes(databaseFor(env).pool,auth.tenantId,scopes);
}
async function boundedBody(request: Request, limit:number) {
  const reader = request.body?.getReader();
  if (!reader) throw denied();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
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
    const proxy = url.pathname.startsWith("/api/v1/agent/");
    const now = Date.now() / 1000;
    if (claims.htu !== request.url || claims.iat < now - 15 || claims.iat > now + 5) throw denied();

    const initial = env.DB ? await liveD1Attachment(env.DB,claims.tenant,claims.attachment)
      : await live(databaseFor(env).pool,claims.tenant,claims.attachment);
    if (!initial || initial.workload !== claims.workload) throw denied();

    // Only redemption carries the verification key in its (2 KiB maximum) body.
    const enrolling = url.pathname === base + "redeem";
    if (enrolling ? initial.public_key || claims.seq !== 0 : !initial.public_key || claims.seq <= Number(initial.sequence)) throw denied();
    const enrollmentBytes = enrolling ? await boundedBody(request, 2048) : null;
    const redeem = enrollmentBytes ? redemption.parse(JSON.parse(enrollmentBytes.toString())) : null;
    if (redeem && initial.enrollment_hash !== digest(redeem.secret)) throw denied();
    const key = redeem?.key ?? initial.public_key;
    if (!key) throw denied();
    const imported = await crypto.subtle.importKey(
      "jwk", key, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"],
    );
    if (!(await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, imported, Uint8Array.from(Buffer.from(s, "base64url")),
      new TextEncoder().encode(h + "." + p),
    ))) throw denied();

    const bytes = enrollmentBytes ?? await boundedBody(request, url.pathname === proxyPath ? proxyRequestLimit : 2048);
    if (claims.body !== digest(bytes)) throw denied();
    if (!redeem && !proxy) z.strictObject({}).parse(JSON.parse(bytes.toString()));

    // Keys are immutable after redemption. Recheck liveness under lock before consuming the proof.
    const auth = env.DB ? await (async () => {
      const changed = await consumeD1Attachment(env.DB!,{
        tenant:claims.tenant,id:claims.attachment,sequence:claims.seq,issuedAt:claims.iat,workload:claims.workload,
        key:redeem ? key : null,enrollmentHash:redeem ? initial.enrollment_hash : null,
        disconnect:url.pathname===base+"disconnect",heartbeat:!!redeem||url.pathname===base+"heartbeat",
      });
      if (!changed) throw denied();
      return { tenantId:claims.tenant,userId:claims.workload,vmGrantId:changed.grant_id,
        scopes:JSON.parse(changed.scopes) as string[],authMethod:"vm" as const,portableAttachment:claims.attachment,sessionVersion:0 };
    })() : await databaseFor(env).transaction(async (db) => {
      const row = await live(db, claims.tenant, claims.attachment, true);
      if (!row || row.workload !== claims.workload ||
          (redeem && row.enrollment_hash !== initial.enrollment_hash)) throw denied();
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
        userId: row.workload,
        vmGrantId: row.grant_id,
        scopes: row.scopes,
        authMethod: "vm" as const,
        portableAttachment: claims.attachment,
        sessionVersion: 0,
      };
    });
    if (proxy)
      return dispatch(
        new Request(request.url, {
          method: "POST",
          headers: { "Content-Type": request.headers.get("Content-Type") ?? "" },
          body: Uint8Array.from(bytes),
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
