-- Remove the workspace Event and Trigger pipeline without changing deployment history.
DROP TABLE app.mcp_event_deliveries, app.mcp_event_subscriptions,
  app.pending_verifications, app.webhook_delivery_events, app.webhook_deliveries,
  app.webhook_conditions_cutover, app.schedule_state, app.trigger_events,
  app.trigger_matches, app.event_enrichment_runs, app.event_occurrences,
  app.events, app.triggers, app.event_definition_revisions, app.event_definitions,
  app.automatic_wakes, app.wake_hints, app.tail_fingerprints, app.legacy_trigger_skill_links;

DELETE FROM app.resource_names WHERE kind = 'trigger';
DELETE FROM app.connections WHERE kind LIKE 'cloudflare-tail:%';
DELETE FROM app.team_permission_defaults WHERE permission IN ('triggers:read', 'triggers:write');

UPDATE app.access_tokens SET scopes = scopes - 'triggers:read' - 'triggers:write'
WHERE scopes ?| ARRAY['triggers:read', 'triggers:write'];

UPDATE app.oauth_installations SET
  selected_scopes = array_remove(array_remove(selected_scopes, 'triggers:read'), 'triggers:write'),
  active_scopes = array_remove(array_remove(active_scopes, 'triggers:read'), 'triggers:write'),
  live_scopes = array_remove(array_remove(live_scopes, 'triggers:read'), 'triggers:write'),
  legacy_implicit_scopes = array_remove(array_remove(legacy_implicit_scopes, 'triggers:read'), 'triggers:write')
WHERE selected_scopes && ARRAY['triggers:read', 'triggers:write'] OR active_scopes && ARRAY['triggers:read', 'triggers:write'] OR live_scopes && ARRAY['triggers:read', 'triggers:write'] OR legacy_implicit_scopes && ARRAY['triggers:read', 'triggers:write'];

UPDATE app.oauth_installation_issuances SET
  selected_scopes = array_remove(array_remove(selected_scopes, 'triggers:read'), 'triggers:write'),
  credential_scopes = array_remove(array_remove(credential_scopes, 'triggers:read'), 'triggers:write')
WHERE selected_scopes && ARRAY['triggers:read', 'triggers:write'] OR credential_scopes && ARRAY['triggers:read', 'triggers:write'];

UPDATE app.agent_identities SET
  disabled_scopes = array_remove(array_remove(disabled_scopes, 'triggers:read'), 'triggers:write'),
  scope_overrides = array_remove(array_remove(scope_overrides, 'triggers:read'), 'triggers:write')
WHERE disabled_scopes && ARRAY['triggers:read', 'triggers:write'] OR scope_overrides && ARRAY['triggers:read', 'triggers:write'];

UPDATE app.vm_permission_grants SET
  scopes = array_remove(array_remove(scopes, 'triggers:read'), 'triggers:write')
WHERE scopes && ARRAY['triggers:read', 'triggers:write'];

UPDATE app.portable_grants SET
  scopes = array_remove(array_remove(scopes, 'triggers:read'), 'triggers:write')
WHERE scopes && ARRAY['triggers:read', 'triggers:write'];

UPDATE app.permission_presets SET
  scopes = array_remove(array_remove(scopes, 'triggers:read'), 'triggers:write')
WHERE scopes && ARRAY['triggers:read', 'triggers:write'];

UPDATE app.oidc_requests SET scopes = array_remove(array_remove(scopes, 'triggers:read'), 'triggers:write')
WHERE scopes && ARRAY['triggers:read', 'triggers:write'];

UPDATE app.oauth_app_connections SET scopes = array_remove(array_remove(scopes, 'triggers:read'), 'triggers:write')
WHERE scopes && ARRAY['triggers:read', 'triggers:write'];

UPDATE app.oidc_tokens SET scopes = array_remove(array_remove(scopes, 'triggers:read'), 'triggers:write')
WHERE scopes && ARRAY['triggers:read', 'triggers:write'];
