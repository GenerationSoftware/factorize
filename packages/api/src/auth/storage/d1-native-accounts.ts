import { hashPassword, tokenDigest, verifyPassword } from "../application/auth";
import { sendAuthEmail, validateAuthEmailConfig } from "../application/auth-email";
import { signingConfig } from "../../config/runtime";
import type { Env } from "../../types";

type NativeAccount = {
  user_id: string;
  tenant_id: string;
  email: string;
  username: string;
  email_verified: number;
  password_hash: string;
  session_version: number;
  google_linked: number;
  google_managed: number;
};

const accountSelect = `SELECT a.*, u.email, u.email_verified,
    g.subject IS NOT NULL AS google_linked, coalesce(g.managed,0) AS google_managed
  FROM native_accounts a JOIN auth_users u ON u.id=a.user_id
  LEFT JOIN native_google_accounts g ON g.user_id=a.user_id`;

export class D1NativeAccounts {
  constructor(private db: D1Database, private env: Env) {}

  async signup(email: string, username: string, password: string, connection?: string) {
    validateAuthEmailConfig(this.env);
    const userId = crypto.randomUUID(), tenantId = crypto.randomUUID();
    const passwordHash = await hashPassword(password);
    const [user, , account] = await this.db.batch([
      this.db.prepare("INSERT INTO auth_users(id,email) VALUES (?1,?2) ON CONFLICT(email) DO NOTHING")
        .bind(userId, email),
      this.db.prepare("INSERT INTO tenants(id) SELECT ?1 FROM auth_users WHERE id=?2").bind(tenantId, userId),
      this.db.prepare(`INSERT INTO native_accounts(user_id,tenant_id,username,password_hash)
        SELECT id,?2,?3,?4 FROM auth_users WHERE id=?1 ON CONFLICT(username) DO NOTHING`)
        .bind(userId, tenantId, username, passwordHash),
      this.db.prepare(`DELETE FROM tenants WHERE id=?1
        AND NOT EXISTS (SELECT 1 FROM native_accounts WHERE tenant_id=?1)`).bind(tenantId),
      this.db.prepare(`DELETE FROM auth_users WHERE id=?1
        AND NOT EXISTS (SELECT 1 FROM native_accounts WHERE user_id=?1)`).bind(userId),
    ]);
    if (!user.meta.changes) return "accepted";
    if (!account.meta.changes) return "username_taken";
    await this.issueEmail(userId, email, "verify", connection);
    return "accepted";
  }

  async account(input: string) {
    return this.db.prepare(accountSelect + " WHERE u.email=?1 OR a.username=?1").bind(input).first<NativeAccount>();
  }

  async identity(userId: string) {
    return this.db.prepare(accountSelect + " WHERE a.user_id=?1 AND u.email_verified=1").bind(userId).first<NativeAccount>();
  }

  async login(input: string, password: string) {
    const user = await this.account(input);
    if (!user || !await verifyPassword(password, user.password_hash)) return null;
    return user;
  }

  async requestEmail(email: string, purpose: "verify" | "reset", connection?: string) {
    validateAuthEmailConfig(this.env);
    const user = await this.db.prepare(accountSelect + " WHERE u.email=?1").bind(email).first<NativeAccount>();
    if (user && (purpose === "verify" ? !user.email_verified : user.email_verified && user.password_hash && !user.google_managed)) {
      await this.issueEmail(user.user_id, user.email, purpose, connection);
    }
  }

  async verify(token: string) {
    const row = await this.db.prepare(`UPDATE auth_verification_tokens SET used_at=?2
      WHERE digest=?1 AND used_at IS NULL AND expires_at>?2 RETURNING user_id,connection_id`)
      .bind(await this.digest(token),Date.now()).first<{user_id:string;connection_id:string|null}>();
    const user = row && await this.identity(row.user_id);
    return user ? { ...user, connection_id:row.connection_id } : null;
  }

  async reset(token: string, password: string) {
    const digest = await this.digest(token), claim = crypto.randomUUID();
    const passwordHash = await hashPassword(password);
    const [, changed] = await this.db.batch<NativeAccount & {connection_id:string|null}>([
      this.db.prepare(`UPDATE auth_password_reset_tokens SET consumed_by=?2
        WHERE digest=?1 AND expires_at>?3 AND consumed_by IS NULL
          AND NOT EXISTS (SELECT 1 FROM native_google_accounts WHERE user_id=auth_password_reset_tokens.user_id AND managed=1)
          RETURNING user_id`)
        .bind(digest, claim, Date.now()),
      this.db.prepare(`UPDATE native_accounts SET password_hash=?3,session_version=session_version+1
        WHERE user_id=(SELECT user_id FROM auth_password_reset_tokens WHERE digest=?1 AND consumed_by=?2)
        RETURNING user_id,tenant_id,session_version,(SELECT email FROM auth_users WHERE id=user_id) AS email,
          (SELECT connection_id FROM auth_password_reset_tokens WHERE digest=?1 AND consumed_by=?2) AS connection_id`)
        .bind(digest, claim, passwordHash),
      this.db.prepare(`DELETE FROM auth_password_reset_tokens
        WHERE user_id=(SELECT user_id FROM auth_password_reset_tokens WHERE digest=?1 AND consumed_by=?2)`)
        .bind(digest, claim),
    ]);
    return changed.results[0] ?? null;
  }

  async changePassword(user: NativeAccount, currentPassword: string, password: string) {
    if (!await verifyPassword(currentPassword, user.password_hash)) return false;
    const passwordHash = await hashPassword(password);
    const [changed] = await this.db.batch([
      this.db.prepare(`UPDATE native_accounts SET password_hash=?3,session_version=session_version+1
        WHERE user_id=?1 AND session_version=?2`).bind(user.user_id, user.session_version, passwordHash),
      this.db.prepare(`DELETE FROM auth_password_reset_tokens WHERE user_id=?1
        AND EXISTS (SELECT 1 FROM native_accounts WHERE user_id=?1 AND password_hash=?2)`)
        .bind(user.user_id, passwordHash),
    ]);
    return changed.meta.changes === 1;
  }

  async updateUsername(userId: string, username: string) {
    const result = await this.db.prepare(`UPDATE native_accounts SET username=?2 WHERE user_id=?1
      AND NOT EXISTS (SELECT 1 FROM native_accounts WHERE username=?2 AND user_id<>?1)`)
      .bind(userId, username).run();
    return result.meta.changes === 1;
  }

  private async issueEmail(userId: string, email: string, purpose: "verify" | "reset", connection?: string) {
    if (connection) {
      const bound = await this.db.prepare(`UPDATE native_oauth_connections SET user_id=?2
        WHERE id=?1 AND expires_at>?3 AND used_at IS NULL AND (user_id IS NULL OR user_id=?2) RETURNING id`)
        .bind(connection,userId,Date.now()).first();
      if (!bound) throw new Error("MCP connection is unavailable.");
    }
    const token = crypto.randomUUID() + crypto.randomUUID();
    const digest = await this.digest(token);
    const table = purpose === "verify" ? "auth_verification_tokens" : "auth_password_reset_tokens";
    await this.db.prepare(`INSERT INTO ${table}(digest,user_id,expires_at,connection_id) VALUES (?1,?2,?3,?4)`)
      .bind(digest, userId, Date.now() + 3_600_000, connection ?? null).run();
    try {
      await sendAuthEmail(this.env, email, token, purpose, connection);
    } catch (error) {
      await this.db.prepare(`DELETE FROM ${table} WHERE digest=?1`).bind(digest).run();
      throw error;
    }
  }

  private digest(token: string) {
    return tokenDigest(token, signingConfig(this.env).sessionSecret);
  }
}
