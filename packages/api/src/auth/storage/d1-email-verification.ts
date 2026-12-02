// The database trigger verifies the email in the same statement that consumes
// the token. A failed user update rolls back token consumption.
export async function consumeD1VerificationToken(db: D1Database, digest: string, now = Date.now()) {
  return db.prepare(`UPDATE auth_verification_tokens SET used_at=?2
    WHERE digest=?1 AND used_at IS NULL AND expires_at>?2 RETURNING user_id`)
    .bind(digest, now).first<{ user_id: string }>();
}
