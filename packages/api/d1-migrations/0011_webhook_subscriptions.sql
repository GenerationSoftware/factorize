ALTER TABLE mcp_event_subscriptions ADD COLUMN arguments TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(arguments));
ALTER TABLE mcp_event_subscriptions ADD COLUMN callback_url TEXT;
ALTER TABLE mcp_event_subscriptions ADD COLUMN encrypted_secret TEXT;
ALTER TABLE mcp_event_subscriptions ADD COLUMN secret_fingerprint TEXT;
ALTER TABLE mcp_event_subscriptions ADD COLUMN verified_at INTEGER;
ALTER TABLE mcp_event_subscriptions ADD COLUMN previous_encrypted_secret TEXT;
ALTER TABLE mcp_event_subscriptions ADD COLUMN rotated_at INTEGER;
ALTER TABLE mcp_event_subscriptions ADD COLUMN ack_epoch TEXT;
ALTER TABLE mcp_event_subscriptions ADD COLUMN ack_timeout_seconds INTEGER NOT NULL DEFAULT 300;
ALTER TABLE mcp_event_subscriptions ADD COLUMN last_cooldown_started_at INTEGER;
ALTER TABLE mcp_event_subscriptions ADD COLUMN last_cooldown_ends_at INTEGER;

ALTER TABLE mcp_event_deliveries ADD COLUMN ack_epoch TEXT;
ALTER TABLE mcp_event_deliveries ADD COLUMN ack_state TEXT CHECK(ack_state IN ('pending','awaiting_ack','processed','waived','exhausted'));
ALTER TABLE mcp_event_deliveries ADD COLUMN ack_due_at INTEGER;
ALTER TABLE mcp_event_deliveries ADD COLUMN ack_updated_at INTEGER;
ALTER TABLE mcp_event_deliveries ADD COLUMN recovery_event_id TEXT;
ALTER TABLE mcp_event_deliveries ADD COLUMN recovery_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mcp_event_deliveries ADD COLUMN ack_operation TEXT;

CREATE INDEX mcp_event_subscriptions_verify
  ON mcp_event_subscriptions(tenant_id,user_id,grant_id,callback_url,secret_fingerprint,verified_at DESC);
CREATE INDEX mcp_event_deliveries_ack_due ON mcp_event_deliveries(ack_due_at,tenant_id,subscription_id,occurrence_id)
  WHERE status='accepted' AND ack_state='awaiting_ack';

DROP VIEW active_mcp_event_subscriptions;
CREATE VIEW active_mcp_event_subscriptions AS
SELECT s.*,i.active_grant_id,i.active_session_version
FROM mcp_event_subscriptions s
JOIN oauth_installations i ON (i.tenant_id,i.user_id,i.id)=(s.tenant_id,s.user_id,s.grant_id)
JOIN native_accounts a ON (a.tenant_id,a.user_id,a.session_version)=(i.tenant_id,i.user_id,i.active_session_version)
JOIN auth_users u ON u.id=a.user_id AND u.email_verified=1
WHERE s.status='active' AND i.revoked_at IS NULL AND i.active_grant_id IS NOT NULL AND i.client_id=s.client_id
  AND EXISTS(SELECT 1 FROM json_each(i.selected_scopes) WHERE value='triggers:read')
  AND EXISTS(SELECT 1 FROM json_each(i.active_scopes) WHERE value='triggers:read');

DROP TRIGGER event_occurrence_enqueue;
CREATE TRIGGER event_occurrence_enqueue AFTER INSERT ON event_occurrences
BEGIN
  INSERT INTO mcp_event_deliveries(tenant_id,subscription_id,occurrence_id,generation,next_attempt_at,updated_at,ack_epoch,ack_state,ack_updated_at)
  SELECT tenant_id,id,NEW.id,generation,NEW.created_at,NEW.created_at,ack_epoch,
    CASE WHEN ack_epoch IS NOT NULL THEN 'pending' END,CASE WHEN ack_epoch IS NOT NULL THEN NEW.created_at END
  FROM active_mcp_event_subscriptions
  WHERE tenant_id=NEW.tenant_id AND definition_id=NEW.definition_id AND expires_at>NEW.created_at;
END;
