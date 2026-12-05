import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";

export async function checkOAuth({ read: send, db, tenantId, userId, cookie, appOrigin: origin }) {
  const json = (path, data, headers = {}) => send(path, 'POST', JSON.stringify(data), { 'Content-Type': 'application/json', ...headers });
  const owner = { Cookie: cookie, Origin: origin };
  const form = (path, data) => send(path, 'POST', new URLSearchParams(data).toString(), { 'Content-Type': 'application/x-www-form-urlencoded' });
  const registration = await json('/oauth/register', { client_name: 'Protocol fixture', redirect_uris: ['http://127.0.0.1/callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code','refresh_token'], response_types: ['code'] });
  assert.equal(registration.status, 201, registration.text); const clientId = registration.json.client_id;
  const verifier = randomBytes(32).toString('base64url'), challenge = createHash('sha256').update(verifier).digest('base64url');
  const redirectUri = 'http://127.0.0.1:62311/callback';
  const authorizationQuery = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: "team:read integrations:read", state: 'fixture-state', code_challenge: challenge, code_challenge_method: 'S256', resource: origin+'/mcp' }).toString();
  for (const invalidRedirect of ['http://localhost:62311/callback', redirectUri + '/other']) {
    const query = new URLSearchParams(authorizationQuery);
    query.set('redirect_uri', invalidRedirect);
    assert.equal((await send('/authorize?' + query, 'GET', undefined, owner)).status, 400);
  }
  const screen = await send('/authorize?'+authorizationQuery, 'GET', undefined, owner); assert.equal(screen.status, 302);
  const connectionCookie = screen.headers['set-cookie'][0].split(';')[0];
  const connectedScreen = await send(new URL(screen.headers.location).pathname + new URL(screen.headers.location).search, 'GET', undefined, { ...owner, Cookie: cookie + '; ' + connectionCookie }); assert.equal(connectedScreen.status, 200); assert.match(connectedScreen.text, /\/assets\//);
  const preview = await json('/api/v1/oauth/consent/preview', { authorizationQuery }, owner); assert.equal(preview.status, 200, preview.text);
  const originalScopes = ['team:read', 'integrations:read'];
  const decision = { request: preview.json.request, signature: preview.json.signature, decision: 'allow', scopes: originalScopes };
  assert.equal((await json('/api/v1/oauth/consent/decision', decision, { ...owner, Origin: 'https://evil.test' })).status, 403);
  const consent = await json('/api/v1/oauth/consent/decision', decision, owner); assert.equal(consent.status, 200, consent.text);
  const destination = new URL(consent.json.redirectTo); assert.equal(destination.searchParams.get('state'), 'fixture-state');
  const exchange = await form('/oauth/token', { grant_type: 'authorization_code', client_id: clientId, code: destination.searchParams.get('code'), redirect_uri: redirectUri, code_verifier: verifier, resource: origin+'/mcp' }); assert.equal(exchange.status, 200, exchange.text);
  const bearer = { Authorization: 'Bearer '+exchange.json.access_token };
  // OAuth resource remains /mcp; do not broaden its audience during migration.
  assert.equal((await send('/api/v1/team', 'GET', undefined, bearer)).status, 401);
  const key = await json('/api/v1/access-tokens', { name: 'Protocol fixture', scopes: originalScopes, expiryDays: 7 }, owner); assert.equal(key.status, 201, key.text);
  const restBearer = { Authorization: 'Bearer '+key.json.token };
  assert.equal((await send('/api/v1/team', 'GET', undefined, restBearer)).status, 200);
  assert.equal((await send('/api/v1/access-tokens', 'GET', undefined, restBearer)).status, 403);
  for (const path of ['/api/v1/events', '/api/v1/triggers', '/api/v1/event-subscriptions', '/api/v1/webhooks/deliveries']) {
    assert.equal((await send(path, 'GET', undefined, restBearer)).status, 404);
  }
  const rpc = async (method, params, id, credentials = bearer) => {
    const result = await json('/mcp', { jsonrpc: '2.0', id, method, params }, { ...credentials, Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' });
    assert.equal(result.status, 200, result.text);
    return result.json ?? JSON.parse(result.text.split('\n').find(line => line.startsWith('data: ')).slice(6));
  };
  assert.ok((await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }, 1)).result);
  const tools = (await rpc('tools/list', {}, 2)).result.tools;
  assert.ok(tools.some(tool => tool.name === 'list_exe_connections'));
  assert.ok(!tools.some(tool => /event|trigger|webhook/.test(tool.name)));
  const discovery = await json('/mcp', { jsonrpc: '2.0', id: 4, method: 'server/discover', params: { _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  } } }, {
    ...bearer, Accept: 'application/json, text/event-stream', 'Mcp-Method': 'server/discover', 'MCP-Protocol-Version': '2026-07-28',
  });
  assert.equal(discovery.status, 200, discovery.text);
  const message = discovery.json ?? JSON.parse(discovery.text.split("\n").find(line => line.startsWith("data: ")).slice(6));
  assert.ok(message.result, JSON.stringify(message));
  assert.ok(!Object.hasOwn(message.result.capabilities, 'events'));
  const listConnections = credentials => json('/mcp', {
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_exe_connections', arguments: {} },
  }, { ...credentials, Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' });
  assert.equal((await listConnections(bearer)).status, 200);
  assert.equal((await listConnections(restBearer)).status, 200);
  const clients = await send('/api/v1/access/authorized-clients', 'GET', undefined, owner);
  const connection = clients.json.find(row => row.clientId === clientId);
  assert.ok(connection);
  const edit = (scopes, revision) => send(`/api/v1/access/authorizations/${connection.grantId}/permissions`,
    'PUT', JSON.stringify({ scopes, expectedRevision: revision }), { ...owner, 'Content-Type': 'application/json' });
  assert.equal((await edit(['team:read'], connection.revision)).status, 200);
  const denied = await listConnections(bearer);
  assert.equal(denied.status, 403, denied.text);
  assert.match(denied.headers['www-authenticate'], /insufficient_scope.*integrations:read/);
  assert.equal((await edit(originalScopes, connection.revision + 1)).status, 200);
  assert.equal((await listConnections(bearer)).status, 200);
  const refresh = await form('/oauth/token', {
    grant_type: 'refresh_token', client_id: clientId, refresh_token: exchange.json.refresh_token, resource: origin + '/mcp',
  });
  assert.equal(refresh.status, 200, refresh.text);
  const refreshed = { Authorization: 'Bearer ' + refresh.json.access_token };
  assert.equal((await listConnections(refreshed)).status, 200);
  const deviceClient = await json('/oauth/register', { client_name: 'Device fixture', token_endpoint_auth_method: 'none', grant_types: ['urn:ietf:params:oauth:grant-type:device_code','refresh_token'] }); assert.equal(deviceClient.status, 201, deviceClient.text);
  const device = await form('/oauth/device_authorization', { client_id: deviceClient.json.client_id, scope: "team:read integrations:read", resource: origin+'/mcp' }); assert.equal(device.status, 200, device.text);
  const poll = { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: deviceClient.json.client_id, device_code: device.json.device_code };
  assert.equal((await form('/oauth/token', poll)).json.error, 'authorization_pending');
  const devicePreview = await json('/api/v1/oauth/device/preview', { userCode: device.json.user_code }, owner); assert.equal(devicePreview.status, 200);
  const approval = await json('/api/v1/oauth/device/decision', { userCode: device.json.user_code, signature: devicePreview.json.signature, decision: 'allow' }, owner); assert.equal(approval.status, 200, approval.text);
  assert.equal((await form('/oauth/token', poll)).json.error, 'slow_down');
  await db.query("UPDATE app.oauth_device_authorizations SET record=jsonb_set(record,'{lastPolledAt}',to_jsonb(extract(epoch from now())::bigint-20)) WHERE device_code=$1", [device.json.device_code]);
  const deviceToken = await form('/oauth/token', poll); assert.equal(deviceToken.status, 200, deviceToken.text);
  assert.equal((await listConnections({ Authorization: 'Bearer ' + deviceToken.json.access_token })).status, 200);
  assert.equal((await form('/oauth/token', poll)).json.error, 'expired_token');
  await db.query('UPDATE app.members SET session_version=2 WHERE tenant_id=$1 AND user_id=$2', [tenantId,userId]);
  assert.equal((await send('/api/v1/team', 'GET', undefined, bearer)).status, 401);
  const revoked = await listConnections(refreshed); assert.equal(revoked.status, 401); assert.match(revoked.headers['www-authenticate'], /invalid_token/);
  assert.equal((await send('/api/v1/team', 'GET', undefined, restBearer)).status, 401);
  const revokedDevice = await listConnections({ Authorization: 'Bearer '+deviceToken.json.access_token }); assert.equal(revokedDevice.status, 401);
}
