import { binaryBase32, browserDigest, codePattern, cookie, digestNew, matchingCounter, recoveryDigest, recoveryPattern, token, totpKey, ttlSeconds } from "./totp-crypto";
export { clearTotpEnrollCookie, clearTotpLoginCookie, totpAt, totpKey } from "./totp-crypto";
import { verifyPassword } from "./auth";
import { decrypt, encrypt } from "../../crypto";
import type { Session } from "./session";
import { databaseFor, type DatabaseClient } from "../../postgres/database";
import { googleEnabled, googleTotpProof } from "./google-sign-in";
import type { Env } from "../../types";

const fail = (status: number, message: string) => ({ status, message } as const);
const expired = () => fail(400, "This two-factor request expired. Start again.");
const incorrect = () => fail(401, "The code is incorrect or has already been used.");
const throttled = () => fail(429, "Too many attempts. Wait five minutes and try again.");

type Identity = { userId: string; tenantId: string; sessionVersion: number; email: string };
type Totp = { encrypted_secret: string; last_counter: string };
type Challenge = { user_id: string; tenant_id: string; session_version: number; return_to: string };
const lockUser = (sql: DatabaseClient, userId: string) => sql.query("SELECT id FROM app.auth_users WHERE id=$1 FOR UPDATE", [userId]);
async function member(sql: DatabaseClient, identity: Omit<Identity, "email">) {
  return (await sql.query<{ email: string }>(`SELECT u.email FROM app.members m JOIN app.auth_users u ON u.id=m.user_id
    WHERE m.tenant_id=$1 AND m.user_id=$2 AND m.session_version=$3 AND m.role='owner' AND u.email_verified`,
    [identity.tenantId, identity.userId, identity.sessionVersion])).rows[0];
}
async function active(sql: DatabaseClient, id: string) {
  return (await sql.query<Totp>("SELECT encrypted_secret,last_counter FROM app.auth_totp WHERE user_id=$1", [id])).rows[0];
}
async function takeAttempt(sql: DatabaseClient, userId: string, kind: "code" | "settings" | "challenge") {
  const limit = kind === "code" ? 10 : kind === "challenge" ? 15 : 5;
  return !!(await sql.query(`INSERT INTO app.auth_totp_limits AS l(user_id,kind,attempts,expires_at)
      VALUES($1,$2,1,clock_timestamp()+interval '5 minutes')
      ON CONFLICT(user_id,kind) DO UPDATE SET attempts=CASE WHEN l.expires_at<=clock_timestamp() THEN 1 ELSE l.attempts+1 END,
        expires_at=CASE WHEN l.expires_at<=clock_timestamp() THEN excluded.expires_at ELSE l.expires_at END
      WHERE l.expires_at<=clock_timestamp() OR l.attempts<$3 RETURNING attempts`, [userId, kind, limit])).rowCount;
}

async function useCode(sql: DatabaseClient, env: Env, userId: string, config: Totp, supplied: string) {
  const code = supplied.replace(/[ -]/g, "").toUpperCase();
  if (recoveryPattern.test(code)) {
    const result = await sql.query("DELETE FROM app.auth_totp_recovery_codes WHERE user_id=$1 AND digest=$2 RETURNING digest", [userId, await recoveryDigest(userId, code)]);
    return result.rowCount === 1;
  }
  const key = totpKey(env);
  if (!key || !codePattern.test(code)) return false;
  const match = await matchingCounter(await decrypt(config.encrypted_secret, key), code, Number(config.last_counter));
  if (match === null) return false;
  return (await sql.query("UPDATE app.auth_totp SET last_counter=$2 WHERE user_id=$1 AND last_counter<$2 RETURNING user_id", [userId, match])).rowCount === 1;
}

export async function beginTotpLogin(env: Env, identity: Identity, returnTo: string) {
  const db = databaseFor(env);
  if (!await active(db.pool, identity.userId)) return null;
  if (!await takeAttempt(db.pool, identity.userId, "challenge")) return false;
  const value = token();
  await db.pool.query(`INSERT INTO app.auth_totp_challenges(digest,tenant_id,user_id,session_version,return_to,expires_at)
    VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '5 minutes')`, [
    await digestNew(env, "login", value), identity.tenantId, identity.userId, identity.sessionVersion, returnTo,
  ]);
  return cookie(env, "login", value, ttlSeconds);
}
export async function finishTotpLogin(request: Request, env: Env, code: string) {
  const digest = await browserDigest(request, env, "login");
  if (!digest) return expired();
  return databaseFor(env).transaction(async sql => {
    const attempt = (await sql.query<Challenge>(`SELECT tenant_id,user_id,session_version,return_to FROM app.auth_totp_challenges
      WHERE digest=$1 AND expires_at>clock_timestamp() FOR UPDATE`, [digest])).rows[0];
    if (!attempt) return expired();
    const partial = { userId: attempt.user_id, tenantId: attempt.tenant_id, sessionVersion: attempt.session_version };
    await lockUser(sql, partial.userId);
    const owner = await member(sql, partial);
    const config = await active(sql, partial.userId);
    if (!owner || !config) return expired();
    if (!await takeAttempt(sql, partial.userId, "code")) return throttled();
    if (!await useCode(sql, env, partial.userId, config, code)) return incorrect();
    await sql.query("DELETE FROM app.auth_totp_challenges WHERE digest=$1", [digest]);
    return { identity: { ...partial, email: owner.email }, returnTo: attempt.return_to };
  });
}

export async function totpStatus(request: Request, env: Env, session: Session) {
  const db = databaseFor(env);
  const row = (await db.pool.query<{ has_password: boolean; has_google: boolean }>(`SELECT
    EXISTS(SELECT 1 FROM app.auth_accounts WHERE user_id=$1 AND provider='credential' AND password_hash IS NOT NULL) has_password,
    EXISTS(SELECT 1 FROM app.auth_accounts WHERE user_id=$1 AND provider='google') has_google`, [session.userId])).rows[0]!;
  const config = await active(db.pool, session.userId);
  const method = row.has_password ? "password" : row.has_google && googleEnabled(env) ? "google" : "unavailable";
  return { enabled: !!config, available: !!totpKey(env), method, googleVerified: method === "google" && await googleTotpProof(db.pool, request, env, session) };
}

async function confirmPrimary(sql: DatabaseClient, request: Request, env: Env, session: Session, password?: string) {
  const row = (await sql.query<{ password_hash: string }>("SELECT password_hash FROM app.auth_accounts WHERE user_id=$1 AND provider='credential' AND password_hash IS NOT NULL", [session.userId])).rows[0];
  if (row) return !!password && await verifyPassword(password, row.password_hash);
  return !password && googleEnabled(env) && await googleTotpProof(sql, request, env, session);
}

async function advanceSessions(sql: DatabaseClient, session: Session) {
  const updated = (await sql.query<{ tenant_id: string; session_version: number }>("UPDATE app.members SET session_version=session_version+1 WHERE user_id=$1 RETURNING tenant_id,session_version", [session.userId])).rows;
  await sql.query("UPDATE app.auth_sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL", [session.userId]);
  const next = updated.find(row => row.tenant_id === session.tenantId)!;
  return { userId: session.userId, tenantId: session.tenantId, email: session.email, sessionVersion: next.session_version };
}

export async function beginTotpEnrollment(request: Request, env: Env, session: Session, password?: string) {
  const key = totpKey(env);
  if (!key) return fail(503, "Two-factor enrollment is not configured.");
  return databaseFor(env).transaction(async sql => {
    await lockUser(sql, session.userId);
    if (!await member(sql, session)) return expired();
    if (await active(sql, session.userId)) return fail(409, "Two-factor authentication is already enabled.");
    if (!await takeAttempt(sql, session.userId, "settings")) return throttled();
    if (!await confirmPrimary(sql, request, env, session, password)) return fail(401, "Confirm your current password or your linked Google account.");
    if (!password && !await googleTotpProof(sql, request, env, session, true)) return expired();
    const secret = binaryBase32(crypto.getRandomValues(new Uint8Array(20)));
    const value = token();
    await sql.query(`INSERT INTO app.auth_totp_enrollments(user_id,browser_digest,session_version,encrypted_secret,expires_at)
      VALUES($1,$2,$3,$4,clock_timestamp()+interval '5 minutes')
      ON CONFLICT(user_id) DO UPDATE SET browser_digest=excluded.browser_digest,session_version=excluded.session_version,
        encrypted_secret=excluded.encrypted_secret,expires_at=excluded.expires_at`, [
      session.userId, await digestNew(env, "enroll", value), session.sessionVersion, await encrypt(secret, key),
    ]);
    const uri = new URL("otpauth://totp/Factorize:" + encodeURIComponent(session.email));
    uri.search = new URLSearchParams({ secret, issuer: "Factorize", algorithm: "SHA1", digits: "6", period: "30" }).toString();
    return { secret, uri: uri.href, cookie: cookie(env, "enroll", value, ttlSeconds) };
  });
}

export async function enableTotp(request: Request, env: Env, session: Session, code: string) {
  const key = totpKey(env);
  const digest = await browserDigest(request, env, "enroll");
  if (!key || !digest) return expired();
  return databaseFor(env).transaction(async sql => {
    await lockUser(sql, session.userId);
    if (!await member(sql, session)) return expired();
    const pending = (await sql.query<{ encrypted_secret: string }>(`SELECT encrypted_secret FROM app.auth_totp_enrollments
      WHERE user_id=$1 AND browser_digest=$2 AND session_version=$3 AND expires_at>clock_timestamp() FOR UPDATE`,
      [session.userId, digest, session.sessionVersion])).rows[0];
    if (!pending || await active(sql, session.userId)) return expired();
    if (!await takeAttempt(sql, session.userId, "code")) return throttled();
    const counter = await matchingCounter(await decrypt(pending.encrypted_secret, key), code, -1);
    if (counter === null) return incorrect();
    await sql.query("INSERT INTO app.auth_totp(user_id,encrypted_secret,last_counter) VALUES($1,$2,$3)", [session.userId, pending.encrypted_secret, counter]);
    const codes = Array.from({ length: 10 }, () => binaryBase32(crypto.getRandomValues(new Uint8Array(16))));
    const digests = await Promise.all(codes.map(code => recoveryDigest(session.userId, code)));
    await sql.query("INSERT INTO app.auth_totp_recovery_codes(user_id,digest) SELECT $1,unnest($2::text[])", [session.userId, digests]);
    await sql.query("DELETE FROM app.auth_totp_enrollments WHERE user_id=$1", [session.userId]);
    const identity = await advanceSessions(sql, session);
    return { identity, recoveryCodes: codes.map(code => code.match(/.{1,5}/g)!.join("-")) };
  });
}

export async function disableTotp(request: Request, env: Env, session: Session, input: { password?: string; code: string }) {
  return databaseFor(env).transaction(async sql => {
    await lockUser(sql, session.userId);
    if (!await member(sql, session)) return expired();
    const config = await active(sql, session.userId);
    if (!config) return fail(409, "Two-factor authentication is not enabled.");
    if (!await takeAttempt(sql, session.userId, "settings")) return throttled();
    if (!await confirmPrimary(sql, request, env, session, input.password)) return fail(401, "Confirm your current password or your linked Google account.");
    if (!await takeAttempt(sql, session.userId, "code")) return throttled();
    if (!await useCode(sql, env, session.userId, config, input.code)) return incorrect();
    if (!input.password && !await googleTotpProof(sql, request, env, session, true)) throw new Error("Google verification expired during two-factor change.");
    await sql.query("DELETE FROM app.auth_totp WHERE user_id=$1", [session.userId]);
    return { identity: await advanceSessions(sql, session) };
  });
}

export async function pruneTotp(sql: DatabaseClient) {
  await sql.query(`DELETE FROM app.auth_totp_challenges WHERE digest IN
    (SELECT digest FROM app.auth_totp_challenges WHERE expires_at<now() ORDER BY expires_at LIMIT 500)`);
  await sql.query(`DELETE FROM app.auth_totp_enrollments WHERE user_id IN
    (SELECT user_id FROM app.auth_totp_enrollments WHERE expires_at<now() ORDER BY expires_at LIMIT 500)`);
  await sql.query(`DELETE FROM app.auth_totp_limits WHERE (user_id,kind) IN
    (SELECT user_id,kind FROM app.auth_totp_limits WHERE expires_at<now() ORDER BY expires_at LIMIT 500)
    AND expires_at<now()`);
}
