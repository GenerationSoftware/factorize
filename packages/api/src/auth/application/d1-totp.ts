import { digestFor as googleBrowserDigest, googleEnabled } from "./google-sign-in";
import { decrypt, encrypt } from "../../crypto";
import type { Env } from "../../types";
import { verifyPassword } from "./auth";
import {
  binaryBase32, browserDigest, cookie, digestNew, matchingCounter, recoveryDigest, recoveryPattern, token, totpKey, ttlSeconds,
} from "./totp-crypto";

type Identity = { tenantId: string; userId: string; sessionVersion: number; email: string };
type Factor = { generation: string; encrypted_secret: string; last_counter: number };
type Challenge = Factor & { user_id: string; tenant_id: string; session_version: number; email: string; return_to: string };
const fail = (status: number, message: string) => ({ status, message });
const expired = () => fail(400, "This two-factor request expired. Start again.");
const incorrect = () => fail(401, "The code is incorrect or has already been used.");
const throttled = () => fail(429, "Too many attempts. Wait five minutes and try again.");
const duration = ttlSeconds * 1000;
const googleProof = `SELECT 1 FROM native_google_attempts a JOIN native_google_accounts g ON g.subject=a.subject
  WHERE a.browser_digest=`;
const account = "SELECT 1 FROM native_accounts WHERE user_id=?1 AND tenant_id=?2 AND session_version=?3";

export class D1Totp {
  constructor(private db: D1Database, private env: Env) {}

  private factor(userId: string) {
    return this.db.prepare("SELECT generation,encrypted_secret,last_counter FROM native_totp WHERE user_id=?1").bind(userId).first<Factor>();
  }

  private async attempt(userId: string, kind: "code" | "challenge" | "settings") {
    const now = Date.now();
    const limit = kind === "code" ? 10 : kind === "challenge" ? 15 : 5;
    return !!await this.db.prepare(`INSERT INTO native_totp_limits(user_id,kind,attempts,expires_at)
      VALUES(?1,?2,1,?3)
      ON CONFLICT(user_id,kind) DO UPDATE SET
        attempts=CASE WHEN expires_at<=?4 THEN 1 ELSE attempts+1 END,
        expires_at=CASE WHEN expires_at<=?4 THEN excluded.expires_at ELSE expires_at END
      WHERE expires_at<=?4 OR attempts<?5 RETURNING attempts`)
      .bind(userId,kind,now+duration,now,limit).first();
  }

  async status(request: Request, identity: Identity, passwordHash: string, googleLinked: boolean) {
    const method = passwordHash ? "password" : googleLinked && googleEnabled(this.env) ? "google" : "unavailable";
    const digest = method === "google" ? await googleBrowserDigest(request,this.env) : null;
    const proof = digest && await this.db.prepare(`${googleProof}?1 AND g.user_id=?2 AND a.password_user_id=?2
      AND a.totp_settings_version=?3 AND a.expires_at>?4`).bind(digest,identity.userId,identity.sessionVersion,Date.now()).first();
    return { enabled: !!await this.factor(identity.userId), available: !!totpKey(this.env), method, googleVerified: !!proof };
  }

  async beginLogin(identity: Identity, returnTo: string) {
    const factor = await this.factor(identity.userId);
    if (!factor) return null;
    if (!await this.attempt(identity.userId,"challenge")) return false;
    const value = token(), digest = await digestNew(this.env,"login",value);
    const saved = await this.db.prepare(`INSERT INTO native_totp_challenges
      (digest,user_id,generation,session_version,return_to,expires_at)
      SELECT ?4,?1,?5,?3,?6,?7 WHERE EXISTS (${account})
        AND EXISTS(SELECT 1 FROM native_totp WHERE user_id=?1 AND generation=?5) RETURNING digest`)
      .bind(identity.userId,identity.tenantId,identity.sessionVersion,digest,factor.generation,returnTo,Date.now()+duration).first();
    return saved ? cookie(this.env,"login",value,ttlSeconds) : false;
  }

  async finishLogin(request: Request, code: string) {
    const digest = await browserDigest(request,this.env,"login");
    if (!digest) return expired();
    const challenge = await this.db.prepare(`SELECT t.*,c.user_id,c.session_version,c.return_to,a.tenant_id,u.email
      FROM native_totp_challenges c JOIN native_totp t ON (t.user_id,t.generation)=(c.user_id,c.generation)
      JOIN native_accounts a ON (a.user_id,a.session_version)=(c.user_id,c.session_version)
      JOIN auth_users u ON u.id=a.user_id
      WHERE c.digest=?1 AND c.expires_at>?2 AND u.email_verified=1`)
      .bind(digest,Date.now()).first<Challenge>();
    if (!challenge) return expired();
    if (!await this.attempt(challenge.user_id,"code")) return throttled();
    const proof = await this.proof(challenge.user_id,challenge,code);
    if (!proof) return incorrect();
    const now = Date.now();
    const [, , consumed] = await this.db.batch([
      this.markProof(challenge.user_id,challenge,proof,`EXISTS (SELECT 1 FROM native_totp_challenges c
        JOIN native_accounts a ON (a.user_id,a.session_version)=(c.user_id,c.session_version)
        WHERE c.user_id=?1 AND c.generation=?2 AND c.digest=?6 AND c.expires_at>?7)`,[digest,now]),
      this.consumeRecovery(challenge.user_id,proof),
      this.db.prepare(`DELETE FROM native_totp_challenges WHERE digest=?1 AND EXISTS (
        SELECT 1 FROM native_totp WHERE user_id=?2 AND proof_id=?3) RETURNING digest`)
        .bind(digest,challenge.user_id,proof.id),
    ]);
    if (!consumed.meta.changes) return incorrect();
    return {
      identity: { userId: challenge.user_id, tenantId: challenge.tenant_id, sessionVersion: challenge.session_version, email: challenge.email },
      returnTo: challenge.return_to,
    };
  }

  async beginEnrollment(request: Request, identity: Identity, passwordHash: string, password?: string) {
    const key = totpKey(this.env);
    if (!key) return fail(503,"Two-factor enrollment is not configured.");
    if (await this.factor(identity.userId)) return fail(409,"Two-factor authentication is already enabled.");
    if (!await this.attempt(identity.userId,"settings")) return throttled();
    const googleDigest = passwordHash ? null : await googleBrowserDigest(request,this.env);
    if (passwordHash ? !password || !await verifyPassword(password,passwordHash) : !googleDigest) {
      return fail(401,"Confirm your current password or your linked Google account.");
    }
    const secret = binaryBase32(crypto.getRandomValues(new Uint8Array(20)));
    const value = token(), digest = await digestNew(this.env,"enroll",value);
    const now = Date.now();
    const [saved] = await this.db.batch([this.db.prepare(`INSERT INTO native_totp_enrollments(user_id,digest,session_version,encrypted_secret,expires_at)
      SELECT ?1,?4,?3,?5,?6 WHERE EXISTS (${account}) AND NOT EXISTS (SELECT 1 FROM native_totp WHERE user_id=?1)
      AND (?7=1 OR EXISTS(${googleProof}?8 AND g.user_id=?1 AND a.password_user_id=?1
        AND a.totp_settings_version=?3 AND a.expires_at>?9))
      ON CONFLICT(user_id) DO UPDATE SET digest=excluded.digest,session_version=excluded.session_version,
        encrypted_secret=excluded.encrypted_secret,expires_at=excluded.expires_at RETURNING digest`)
      .bind(identity.userId,identity.tenantId,identity.sessionVersion,digest,await encrypt(secret,key),now+duration,Number(!!passwordHash),googleDigest,now),
      this.db.prepare(`DELETE FROM native_google_attempts WHERE browser_digest=?1 AND EXISTS(
        SELECT 1 FROM native_totp_enrollments WHERE user_id=?2 AND digest=?3)`).bind(googleDigest,identity.userId,digest),
    ]);
    if (!saved.results.length) return expired();
    const uri = new URL("otpauth://totp/Factorize:" + encodeURIComponent(identity.email));
    uri.search = new URLSearchParams({ secret, issuer:"Factorize",algorithm:"SHA1",digits:"6",period:"30" }).toString();
    return { secret, uri:uri.href, cookie:cookie(this.env,"enroll",value,ttlSeconds) };
  }

  async enable(request: Request, identity: Identity, code: string) {
    const key = totpKey(this.env), digest = await browserDigest(request,this.env,"enroll");
    if (!key || !digest) return expired();
    const pending = await this.db.prepare(`SELECT encrypted_secret FROM native_totp_enrollments
      WHERE (user_id,digest,session_version)=(?1,?2,?3) AND expires_at>?4`)
      .bind(identity.userId,digest,identity.sessionVersion,Date.now()).first<{encrypted_secret:string}>();
    if (!pending) return expired();
    if (!await this.attempt(identity.userId,"code")) return throttled();
    const counter = await matchingCounter(await decrypt(pending.encrypted_secret,key),code,-1);
    if (counter === null) return incorrect();
    const generation = crypto.randomUUID();
    const codes = Array.from({length:10},()=>binaryBase32(crypto.getRandomValues(new Uint8Array(16))));
    const digests = await Promise.all(codes.map(value=>recoveryDigest(identity.userId,value)));
    const [enabled] = await this.db.batch([
      this.db.prepare(`INSERT INTO native_totp(user_id,generation,encrypted_secret,last_counter)
        SELECT user_id,?5,encrypted_secret,?6 FROM native_totp_enrollments
        WHERE (user_id,digest,session_version)=(?1,?4,?3) AND expires_at>?7 AND EXISTS (${account})
        ON CONFLICT(user_id) DO NOTHING RETURNING user_id`)
        .bind(identity.userId,identity.tenantId,identity.sessionVersion,digest,generation,counter,Date.now()),
      this.db.prepare(`INSERT INTO native_totp_recovery(user_id,digest)
        SELECT ?1,value FROM json_each(?3) WHERE EXISTS(SELECT 1 FROM native_totp WHERE user_id=?1 AND generation=?2)`)
        .bind(identity.userId,generation,JSON.stringify(digests)),
      this.db.prepare(`UPDATE native_accounts SET session_version=session_version+1
        WHERE user_id=?1 AND EXISTS(SELECT 1 FROM native_totp WHERE user_id=?1 AND generation=?2)`)
        .bind(identity.userId,generation),
      this.db.prepare(`DELETE FROM native_totp_enrollments WHERE user_id=?1 AND digest=?2
        AND EXISTS(SELECT 1 FROM native_totp WHERE user_id=?1 AND generation=?3)`)
        .bind(identity.userId,digest,generation),
    ]);
    return enabled.meta.changes ? {
      identity: { ...identity,sessionVersion:identity.sessionVersion+1 },
      recoveryCodes: codes.map(value=>value.match(/.{1,5}/g)!.join("-")),
    } : expired();
  }

  async disable(request: Request, identity: Identity, passwordHash: string, input: {password?:string;code:string}) {
    const factor = await this.factor(identity.userId);
    if (!factor) return fail(409,"Two-factor authentication is not enabled.");
    if (!await this.attempt(identity.userId,"settings")) return throttled();
    const googleDigest = passwordHash ? null : await googleBrowserDigest(request,this.env);
    if (passwordHash ? !input.password || !await verifyPassword(input.password,passwordHash) : !googleDigest) {
      return fail(401,"Confirm your current password or your linked Google account.");
    }
    if (!await this.attempt(identity.userId,"code")) return throttled();
    const proof = await this.proof(identity.userId,factor,input.code);
    if (!proof) return incorrect();
    const [changed] = await this.db.batch([
      this.markProof(identity.userId,factor,proof,
        `EXISTS (SELECT 1 FROM native_accounts WHERE user_id=?1 AND tenant_id=?6 AND session_version=?7)
          AND (?8=1 OR EXISTS(${googleProof}?9 AND g.user_id=?1 AND a.password_user_id=?1
            AND a.totp_settings_version=?7 AND a.expires_at>?10))`,
        [identity.tenantId,identity.sessionVersion,Number(!!passwordHash),googleDigest,Date.now()]),
      this.db.prepare(`DELETE FROM native_google_attempts WHERE browser_digest=?1 AND EXISTS(
        SELECT 1 FROM native_totp WHERE user_id=?2 AND proof_id=?3)`).bind(googleDigest,identity.userId,proof.id),
      this.db.prepare(`UPDATE native_accounts SET session_version=session_version+1
        WHERE user_id=?1 AND EXISTS (SELECT 1 FROM native_totp WHERE user_id=?1 AND proof_id=?2)`)
        .bind(identity.userId,proof.id),
      this.db.prepare("DELETE FROM native_totp WHERE user_id=?1 AND proof_id=?2").bind(identity.userId,proof.id),
    ]);
    return changed.meta.changes ? { identity: { ...identity,sessionVersion:identity.sessionVersion+1 } } : incorrect();
  }

  private async proof(userId: string, factor: Factor, supplied: string) {
    const code = supplied.replace(/[ -]/g,"").toUpperCase(), id = crypto.randomUUID();
    if (recoveryPattern.test(code)) return { id, recovery:await recoveryDigest(userId,code), counter:null };
    const key = totpKey(this.env);
    const counter = key ? await matchingCounter(await decrypt(factor.encrypted_secret,key),code,factor.last_counter) : null;
    return counter === null ? null : { id,recovery:null,counter };
  }

  // All dependent writes are gated by the unique proof ID in the same batch.
  private markProof(userId: string, factor: Factor, proof: Proof, guard: string, args: (string | number | null)[]) {
    return this.db.prepare(`UPDATE native_totp SET last_counter=COALESCE(?4,last_counter),proof_id=?3
      WHERE user_id=?1 AND generation=?2 AND ${guard} AND (
        (?4 IS NOT NULL AND last_counter<?4) OR
        (?5 IS NOT NULL AND EXISTS(SELECT 1 FROM native_totp_recovery WHERE user_id=?1 AND digest=?5))
      )`).bind(userId,factor.generation,proof.id,proof.counter,proof.recovery,...args);
  }

  private consumeRecovery(userId: string, proof: Proof) {
    return this.db.prepare(`DELETE FROM native_totp_recovery WHERE user_id=?1 AND digest=?2 AND
      EXISTS(SELECT 1 FROM native_totp WHERE user_id=?1 AND proof_id=?3)`).bind(userId,proof.recovery,proof.id);
  }
}

type Proof = { id: string; recovery: string | null; counter: number | null };

export async function pruneD1Totp(db: D1Database, now: number) {
  await db.batch([
    db.prepare("DELETE FROM native_totp_challenges WHERE expires_at<=?1").bind(now),
    db.prepare("DELETE FROM native_totp_enrollments WHERE expires_at<=?1").bind(now),
    db.prepare("DELETE FROM native_totp_limits WHERE expires_at<=?1").bind(now),
  ]);
}
