import { z } from "zod";
import { signingConfig } from "../../config/runtime";
import type { Env } from "../../types";
import { GoogleCallbackFailure, googleCallbackStage } from "../transport/google-callback-diagnostics";
import { hashPassword, tokenDigest, verifyPassword } from "./auth";
import { sendAuthEmail } from "./auth-email";
import { D1NativeAccounts } from "../storage/d1-native-accounts";
import { digestFor, exchangeGoogleCode, googleAttemptSecrets, googleAuthorization, googleEnabled } from "./google-sign-in";

const fail = (status: number, message: string) => ({ status, message });
const expired = () => fail(400, "This Google sign-in expired. Start again from Factorize.");
const collision = () => fail(409, "Account details changed. Start Google sign-in again.");
const identity = (row: {user_id:string;tenant_id:string;email:string;session_version:number}) => ({
  userId:row.user_id,tenantId:row.tenant_id,email:row.email,sessionVersion:row.session_version,
});
type Attempt = {
  id: string; verifier: string | null; nonce: string; return_to: string; subject: string | null;
  email: string | null; existing_user_id: string | null; email_confirmed: number; managed: number; observed_at: number;
  totp_settings_version: number | null;
  password_attempts: number; password_user_id: string | null; recovery_revision: number | null;
};
type Linked = {
  user_id: string; subject: string; managed: number; observed_at: number; candidate: string | null;
  confirmed: number; recovery_revision: number;
};

export class D1GoogleSignIn {
  constructor(private db: D1Database, private env: Env) {}

  async start(returnTo: string, passwordUserId?: string, totpSettingsVersion?: number) {
    const { id,browser,verifier,nonce } = googleAttemptSecrets();
    await this.db.prepare(`INSERT INTO native_google_attempts
      (id,browser_digest,verifier,nonce,return_to,expires_at,password_user_id,totp_settings_version) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)`)
      .bind(id,await this.digest(browser),verifier,nonce,returnTo,Date.now()+600_000,passwordUserId ?? null,totpSettingsVersion ?? null).run();
    return googleAuthorization(this.env,id,browser,verifier,nonce);
  }

  async callback(request: Request) {
    const url = new URL(request.url), state = z.uuid().safeParse(url.searchParams.get("state"));
    const code = url.searchParams.get("code"), browser = await digestFor(request,this.env);
    if (url.searchParams.has("error")) throw new GoogleCallbackFailure("provider_denied");
    if (!googleEnabled(this.env) || !state.success || !code || code.length>4096 || !browser) throw new GoogleCallbackFailure("callback_input");
    const claim = crypto.randomUUID();
    const attempt = await googleCallbackStage("attempt_store",()=>this.db.prepare(`UPDATE native_google_attempts SET exchange_id=?3
      WHERE id=?1 AND browser_digest=?2 AND exchange_id IS NULL AND expires_at>?4 RETURNING *`)
      .bind(state.data,browser,claim,Date.now()).first<Attempt>());
    if (!attempt) throw new GoogleCallbackFailure("attempt_unavailable");
    const google = await exchangeGoogleCode(this.env,attempt,code);
    return googleCallbackStage("account_store",async () => {
      const link = await this.db.prepare("SELECT * FROM native_google_accounts WHERE subject=?1").bind(google.subject).first<Linked>();
      if (attempt.password_user_id && link?.user_id !== attempt.password_user_id) {
        return fail(403,"Use the Google account linked to your Factorize account.");
      }
      if (link) {
        await this.observe(link,google);
        if (attempt.totp_settings_version !== null) {
          const saved = await this.db.prepare(`UPDATE native_google_attempts SET subject=?3,verifier=NULL
            WHERE id=?1 AND exchange_id=?2 AND expires_at>?4 AND EXISTS (
              SELECT 1 FROM native_accounts WHERE user_id=?5 AND session_version=?6)
            RETURNING id`).bind(attempt.id,claim,google.subject,Date.now(),link.user_id,attempt.totp_settings_version).first();
          return saved ? { totpSettings: true as const } : expired();
        }
        if (attempt.password_user_id) {
          const saved = await this.db.prepare(`UPDATE native_google_attempts SET subject=?3,verifier=NULL,
            email=(SELECT coalesce(g.candidate,u.email) FROM native_google_accounts g JOIN auth_users u ON u.id=g.user_id WHERE g.subject=?3),
            recovery_revision=(SELECT recovery_revision FROM native_google_accounts WHERE subject=?3)
            WHERE id=?1 AND exchange_id=?2 AND expires_at>?4 AND NOT EXISTS (
              SELECT 1 FROM native_google_accounts g JOIN auth_users current ON current.id=g.user_id
              JOIN auth_users other ON other.email=coalesce(g.candidate,current.email) AND other.id<>g.user_id
              WHERE g.subject=?3) RETURNING email`)
            .bind(attempt.id,claim,google.subject,Date.now()).first<{email:string}>();
          if (!saved?.email) return collision();
          return { pending: true as const };
        }
        const consumed = await this.db.prepare(`DELETE FROM native_google_attempts WHERE id=?1 AND exchange_id=?2 AND expires_at>?3 RETURNING id`)
          .bind(attempt.id,claim,Date.now()).first();
        if (!consumed) return expired();
        const user = await new D1NativeAccounts(this.db,this.env).identity(link.user_id);
        return user ? { identity:identity(user),returnTo:attempt.return_to } : fail(403,"This account cannot access the workspace.");
      }
      const saved = await this.db.prepare(`UPDATE native_google_attempts SET verifier=NULL,subject=?3,email=?4,
        existing_user_id=(SELECT id FROM auth_users WHERE email=?4),email_confirmed=?5,managed=?5,observed_at=?6
        WHERE id=?1 AND exchange_id=?2 AND expires_at>?7 RETURNING id`)
        .bind(attempt.id,claim,google.subject,google.email,Number(google.authoritativeEmail),google.issuedAt,Date.now()).first();
      return saved ? { pending: true as const } : expired();
    });
  }

  private async observe(link: Linked, google: Awaited<ReturnType<typeof exchangeGoogleCode>>) {
    if (!link.managed) return;
    const change = crypto.randomUUID();
    // Reset authority only changes on a newer signed observation. A competing
    // account's email is never transferred to this Google subject.
    await this.db.batch([
      this.db.prepare(`UPDATE native_google_accounts SET observed_at=?2,
        candidate=CASE WHEN (SELECT email FROM auth_users WHERE id=user_id)=?3 AND (?4=1 OR confirmed=1) THEN NULL
          WHEN ?4=1 AND NOT EXISTS(SELECT 1 FROM auth_users WHERE email=?3 AND id<>user_id) THEN NULL ELSE ?3 END,
        confirmed=CASE WHEN (SELECT email FROM auth_users WHERE id=user_id)=?3 THEN confirmed ELSE 0 END,
        recovery_revision=recovery_revision+1,change_id=?5
        WHERE subject=?1 AND observed_at<?2 AND (
          candidate IS NOT NULL OR (SELECT email FROM auth_users WHERE id=user_id)<>?3 OR (?4=0 AND confirmed=0)
        )`).bind(link.subject,google.issuedAt,google.email,Number(google.authoritativeEmail),change),
      this.db.prepare(`UPDATE auth_users SET email=?2 WHERE id=?1 AND EXISTS (
        SELECT 1 FROM native_google_accounts WHERE user_id=?1 AND change_id=?3 AND candidate IS NULL)
        AND NOT EXISTS (SELECT 1 FROM auth_users WHERE email=?2 AND id<>?1)`).bind(link.user_id,google.email,change),
      this.db.prepare(`UPDATE native_accounts SET session_version=session_version+1 WHERE user_id=?1
        AND EXISTS(SELECT 1 FROM native_google_accounts WHERE user_id=?1 AND change_id=?2)`).bind(link.user_id,change),
      this.db.prepare(`DELETE FROM auth_password_reset_tokens WHERE user_id=?1
        AND EXISTS(SELECT 1 FROM native_google_accounts WHERE user_id=?1 AND change_id=?2)`).bind(link.user_id,change),
      this.db.prepare("UPDATE native_google_accounts SET observed_at=max(observed_at,?2) WHERE subject=?1").bind(link.subject,google.issuedAt),
    ]);
  }

  private async pendingAttempt(request: Request) {
    const browser = await digestFor(request,this.env);
    return browser ? this.db.prepare(`SELECT * FROM native_google_attempts WHERE browser_digest=?1 AND expires_at>?2
      AND subject IS NOT NULL AND totp_settings_version IS NULL AND (password_user_id IS NULL OR EXISTS (
        SELECT 1 FROM native_google_accounts g WHERE g.subject=native_google_attempts.subject
          AND g.user_id=password_user_id AND g.recovery_revision=native_google_attempts.recovery_revision
      ))`).bind(browser,Date.now()).first<Attempt>() : null;
  }

  async pending(request: Request) {
    const attempt = await this.pendingAttempt(request);
    return attempt?.email ? {
      email:attempt.email,mode:attempt.password_user_id ? "set-password" : attempt.existing_user_id ? "link" :
        attempt.email_confirmed ? "signup" : "verify-email",
    } : null;
  }

  async requestEmail(request: Request) {
    const attempt = await this.pendingAttempt(request);
    if (!attempt?.email || attempt.existing_user_id || attempt.email_confirmed) return false;
    const token = googleAttemptSecrets().browser, digest = await this.digest(token), now = Date.now();
    const saved = await this.db.prepare(`UPDATE native_google_attempts SET email_token_digest=?2,email_sent_at=?3
      WHERE id=?1 AND expires_at>?3 AND (email_sent_at IS NULL OR email_sent_at<?4)
        AND NOT EXISTS(SELECT 1 FROM auth_users u WHERE u.email=native_google_attempts.email
          AND (password_user_id IS NULL OR u.id<>password_user_id))
        AND (password_user_id IS NULL OR EXISTS(SELECT 1 FROM native_google_accounts g
          WHERE g.subject=native_google_attempts.subject AND g.user_id=password_user_id
            AND g.recovery_revision=native_google_attempts.recovery_revision))
      RETURNING id`)
      .bind(attempt.id,digest,now,now-60_000).first();
    if (!saved) return true;
    try {
      await sendAuthEmail(this.env,attempt.email,token,attempt.password_user_id ? "google-password" : "google-verify");
      return true;
    } catch (error) {
      await this.db.prepare("UPDATE native_google_attempts SET email_token_digest=NULL,email_sent_at=NULL WHERE id=?1 AND email_token_digest=?2")
        .bind(attempt.id,digest).run();
      throw error;
    }
  }

  async verifyEmail(request: Request, token: string) {
    const attempt = await this.pendingAttempt(request);
    if (!attempt || attempt.password_user_id || attempt.existing_user_id) return false;
    return !!await this.db.prepare(`UPDATE native_google_attempts SET email_confirmed=1,email_token_digest=NULL
      WHERE id=?1 AND email_token_digest=?2 AND expires_at>?3 AND email_confirmed=0 RETURNING id`)
      .bind(attempt.id,await this.digest(token),Date.now()).first();
  }

  async usernameAvailable(request: Request, username: string) {
    if ((await this.pending(request))?.mode !== "signup") return null;
    return !await this.db.prepare("SELECT 1 FROM native_accounts WHERE username=?1").bind(username).first();
  }

  async finish(request: Request, input: {username:string} | {password:string}) {
    const attempt = await this.pendingAttempt(request);
    if (!attempt?.email || !attempt.subject || attempt.password_user_id) return expired();
    const now = Date.now();
    let userId = attempt.existing_user_id;
    try {
      if (userId) {
        if (!("password" in input)) return fail(400,"Confirm your existing Factorize password.");
        const allowed = await this.db.prepare(`UPDATE native_google_attempts SET password_attempts=password_attempts+1
          WHERE id=?1 AND password_attempts<5 AND expires_at>?2 RETURNING id`).bind(attempt.id,now).first();
        if (!allowed) return fail(429,"Too many attempts. Start Google sign-in again or reset your password.");
        const user = await new D1NativeAccounts(this.db,this.env).identity(userId);
        if (!user || user.email!==attempt.email || !await verifyPassword(input.password,user.password_hash)) {
          return fail(401,"Could not confirm your Factorize password.");
        }
        const [linked] = await this.db.batch([
          this.db.prepare(`INSERT INTO native_google_accounts(subject,user_id,managed,observed_at)
            SELECT ?2,a.user_id,0,?6 FROM native_accounts a JOIN auth_users u ON u.id=a.user_id
            WHERE a.user_id=?3 AND a.session_version=?4 AND u.email_verified=1 AND u.email=?5 AND EXISTS(
              SELECT 1 FROM native_google_attempts WHERE id=?1 AND subject=?2 AND expires_at>?7
            ) RETURNING subject`).bind(attempt.id,attempt.subject,userId,user.session_version,attempt.email,attempt.observed_at,Date.now()),
          this.db.prepare(`DELETE FROM native_google_attempts WHERE id=?1 AND
            EXISTS (SELECT 1 FROM native_google_accounts WHERE subject=?2 AND user_id=?3)`).bind(attempt.id,attempt.subject,userId),
        ]);
        if (!linked.results.length) return expired();
        return { identity: identity(user), returnTo: attempt.return_to };
      } else {
        if (!("username" in input) || !attempt.email_confirmed) return fail(400,"Choose a username to finish signing up.");
        userId = crypto.randomUUID();
        const tenant = crypto.randomUUID();
        const [created] = await this.db.batch([
          this.db.prepare(`INSERT INTO auth_users(id,email,email_verified)
            SELECT ?2,email,1 FROM native_google_attempts WHERE id=?1 AND expires_at>?3 AND email_confirmed=1
            AND existing_user_id IS NULL RETURNING id`).bind(attempt.id,userId,now),
          this.db.prepare("INSERT INTO tenants(id) SELECT ?1 FROM auth_users WHERE id=?2").bind(tenant,userId),
          this.db.prepare(`INSERT INTO native_accounts(user_id,tenant_id,username,password_hash)
            SELECT id,?2,?3,'' FROM auth_users WHERE id=?1`).bind(userId,tenant,input.username),
          this.db.prepare(`INSERT INTO native_google_accounts(subject,user_id,managed,observed_at)
            SELECT g.subject,a.user_id,g.managed,g.observed_at FROM native_google_attempts g
            JOIN native_accounts a ON a.user_id=?2 WHERE g.id=?1`).bind(attempt.id,userId),
          this.db.prepare("DELETE FROM native_google_attempts WHERE id=?1 AND EXISTS(SELECT 1 FROM auth_users WHERE id=?2)").bind(attempt.id,userId),
        ]);
        if (!created.results.length) return expired();
      }
    } catch (error) {
      if (String(error).includes("UNIQUE constraint failed: native_accounts.username")) return fail(409,"That username is already taken.");
      if (String(error).includes("UNIQUE constraint failed")) return collision();
      throw error;
    }
    const user = await new D1NativeAccounts(this.db,this.env).identity(userId);
    return user ? { identity:identity(user),returnTo:attempt.return_to } : expired();
  }

  async finishPassword(request: Request, input: {token:string;password:string}) {
    const attempt = await this.pendingAttempt(request);
    if (!attempt?.password_user_id || !attempt.email || !attempt.subject) return expired();
    const claim = crypto.randomUUID(), digest = await this.digest(input.token), passwordHash = await hashPassword(input.password);
    const userId = attempt.password_user_id, now = Date.now();
    try {
      const [,changed] = await this.db.batch<{email:string;user_id:string;tenant_id:string;session_version:number}>([
        this.db.prepare(`UPDATE native_google_attempts SET proof_id=?3 WHERE id=?1 AND email_token_digest=?2
          AND expires_at>?4 AND EXISTS (SELECT 1 FROM native_google_accounts g JOIN native_accounts a ON a.user_id=g.user_id
            JOIN auth_users u ON u.id=a.user_id WHERE g.subject=native_google_attempts.subject
              AND g.recovery_revision=native_google_attempts.recovery_revision AND g.user_id=password_user_id
              AND coalesce(g.candidate,u.email)=native_google_attempts.email AND (g.managed=1 OR a.password_hash=''))
          RETURNING id`).bind(attempt.id,digest,claim,now),
        this.db.prepare(`UPDATE native_accounts SET password_hash=?3,session_version=session_version+1
          WHERE user_id=?1 AND EXISTS(SELECT 1 FROM native_google_attempts WHERE id=?2 AND proof_id=?4)
          RETURNING user_id,tenant_id,session_version,?5 AS email`).bind(userId,attempt.id,passwordHash,claim,attempt.email),
        this.db.prepare(`UPDATE auth_users SET email=?3 WHERE id=?1
          AND EXISTS(SELECT 1 FROM native_google_attempts WHERE id=?2 AND proof_id=?4)`).bind(userId,attempt.id,attempt.email,claim),
        this.db.prepare(`UPDATE native_google_accounts SET candidate=NULL,confirmed=1,recovery_revision=recovery_revision+1 WHERE user_id=?1
          AND EXISTS(SELECT 1 FROM native_google_attempts WHERE id=?2 AND proof_id=?3)`).bind(userId,attempt.id,claim),
        this.db.prepare(`DELETE FROM auth_password_reset_tokens WHERE user_id=?1
          AND EXISTS(SELECT 1 FROM native_google_attempts WHERE id=?2 AND proof_id=?3)`).bind(userId,attempt.id,claim),
        this.db.prepare("DELETE FROM native_google_attempts WHERE id=?1 AND proof_id=?2").bind(attempt.id,claim),
      ]);
      const row = changed.results[0];
      return row ? { identity:identity(row) } : expired();
    } catch (error) {
      if (String(error).includes("UNIQUE constraint failed")) return collision();
      throw error;
    }
  }

  private digest(value: string) {
    return tokenDigest(value,signingConfig(this.env).sessionSecret);
  }
}
