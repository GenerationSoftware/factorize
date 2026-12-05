-- Remove the workspace Event and Trigger pipeline. Keep provider credentials
-- and GitHub installation lifecycle handling.
DROP TRIGGER tenant_delete_triggers;
DROP TRIGGER event_definition_delete_triggers;
DROP TRIGGER event_occurrence_enqueue;
DROP VIEW active_mcp_event_subscriptions;

DROP TABLE mcp_event_deliveries;
DROP TABLE mcp_event_subscriptions;
DROP TABLE github_pending_verifications;
DROP TABLE webhook_delivery_events;
DROP TABLE webhook_deliveries;
DROP TABLE trigger_schedules;
DROP TABLE trigger_matches;
DROP TABLE event_enrichment_runs;
DROP TABLE event_occurrences;
DROP TABLE triggers;
DROP TABLE event_definition_revisions;
DROP TABLE event_definitions;

DELETE FROM provider_connections WHERE kind LIKE 'cloudflare-tail:%';
DELETE FROM team_permission_defaults WHERE scope IN ('triggers:read', 'triggers:write');

UPDATE access_tokens SET
  scopes = (SELECT json_group_array(value) FROM json_each(scopes) WHERE NOT (value IN ('triggers:read', 'triggers:write')))
WHERE EXISTS (SELECT 1 FROM json_each(scopes) WHERE value IN ('triggers:read', 'triggers:write'));

UPDATE oauth_installations SET
  selected_scopes = (SELECT json_group_array(value) FROM json_each(selected_scopes) WHERE NOT (value IN ('triggers:read', 'triggers:write'))),
  active_scopes = (SELECT json_group_array(value) FROM json_each(active_scopes) WHERE NOT (value IN ('triggers:read', 'triggers:write'))),
  live_scopes = (SELECT json_group_array(value) FROM json_each(live_scopes) WHERE NOT (value IN ('triggers:read', 'triggers:write')))
WHERE EXISTS (SELECT 1 FROM json_each(selected_scopes) WHERE value IN ('triggers:read', 'triggers:write')) OR EXISTS (SELECT 1 FROM json_each(active_scopes) WHERE value IN ('triggers:read', 'triggers:write')) OR EXISTS (SELECT 1 FROM json_each(live_scopes) WHERE value IN ('triggers:read', 'triggers:write'));

UPDATE native_oauth_issuances SET
  selected_scopes = (SELECT json_group_array(value) FROM json_each(selected_scopes) WHERE NOT (value IN ('triggers:read', 'triggers:write'))),
  credential_scopes = (SELECT json_group_array(value) FROM json_each(credential_scopes) WHERE NOT (value IN ('triggers:read', 'triggers:write')))
WHERE EXISTS (SELECT 1 FROM json_each(selected_scopes) WHERE value IN ('triggers:read', 'triggers:write')) OR EXISTS (SELECT 1 FROM json_each(credential_scopes) WHERE value IN ('triggers:read', 'triggers:write'));

UPDATE vm_permission_grants SET
  scopes = (SELECT json_group_array(value) FROM json_each(scopes) WHERE NOT (value IN ('triggers:read', 'triggers:write')))
WHERE EXISTS (SELECT 1 FROM json_each(scopes) WHERE value IN ('triggers:read', 'triggers:write'));

UPDATE portable_grants SET
  scopes = (SELECT json_group_array(value) FROM json_each(scopes) WHERE NOT (value IN ('triggers:read', 'triggers:write')))
WHERE EXISTS (SELECT 1 FROM json_each(scopes) WHERE value IN ('triggers:read', 'triggers:write'));

UPDATE oidc_requests SET scopes = (
  SELECT json_group_array(value) FROM json_each(scopes) WHERE value NOT IN ('triggers:read', 'triggers:write')
)
WHERE EXISTS (SELECT 1 FROM json_each(scopes) WHERE value IN ('triggers:read', 'triggers:write'));

UPDATE oauth_app_connections SET scopes = (
  SELECT json_group_array(value) FROM json_each(scopes) WHERE value NOT IN ('triggers:read', 'triggers:write')
)
WHERE EXISTS (SELECT 1 FROM json_each(scopes) WHERE value IN ('triggers:read', 'triggers:write'));

UPDATE oidc_tokens SET scopes = (
  SELECT json_group_array(value) FROM json_each(scopes) WHERE value NOT IN ('triggers:read', 'triggers:write')
)
WHERE EXISTS (SELECT 1 FROM json_each(scopes) WHERE value IN ('triggers:read', 'triggers:write'));
