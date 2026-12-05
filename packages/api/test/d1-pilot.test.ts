import { mountGitHubInstallationWebhook } from "../src/integrations/providers/github-installation-webhook";
import worker from "../src/worker";
import { protectedApiFetch } from "../src/protected-api";
import { attachmentRequest } from "../src/portable/application/session";
import { digest } from "../src/portable/application/grants";
import { processProxyOperation } from "../src/proxy/application/proxy-operations";
import { cloudflareCredential, cloudflareOAuthCallback } from "../src/integrations/providers/cloudflare-oauth";
import { xOAuthCallback } from "../src/integrations/providers/x-oauth-callback";
import { signSession } from "../src/auth/application/session";
import { D1AwsConnections } from "../src/integrations/storage/d1-aws-connections";
import { githubInstallations } from "../src/credentials/storage/d1-github-installations";
import { createHmac,generateKeyPairSync,sign } from "node:crypto";
import { Hono } from "hono";
import type { BrowserRouter } from "../src/runtime/browser-router";
import { providerConnections } from "../src/credentials/storage/d1-provider-connections";
import { DEVICE_GRANT, deviceAuthorization, deviceToken } from "../src/auth/transport/device-oauth";
import { admitD1OAuth } from "../src/transport/mcp/d1-oauth-admission";
import { inspectD1OAuthGrant } from "../src/access-control/storage/d1-oauth-installations";
import { googleSignInCallback } from "../src/auth/api/auth-api";
import { hashPassword } from "../src/auth/application/auth";
import { totpAt } from "../src/auth/application/totp-crypto";
import { fileURLToPath } from "node:url";
import { readD1Migrations } from "@cloudflare/vitest-pool-workers/config";
import { Miniflare } from "miniflare";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oidcApiAuth,oidcRequest } from "../src/auth/transport/oidc-provider";
import { accessTokenDigest,authenticateAccessToken } from "../src/access-control/application/access-tokens";
import type { OAuthProps } from "../src/types";
import { ApiService } from "../src/api-service";
import { dispatchRest } from "../src/transport/rest/dispatch";
import type { Env } from "../src/types";
import { consumeD1VerificationToken } from "../src/auth/storage/d1-email-verification";

vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {}, DurableObject: class {} }));

let runtime: Miniflare;
let db: D1Database;

beforeEach(async () => {
  runtime = new Miniflare({
    workers: [{ config: {
      name: "d1-pilot",
      compatibilityDate: "2026-09-10",
      env: { DB: { type: "d1", id: "factorize-d1-pilot" }, ARTIFACTS: { type: "r2", name: "d1-proxy-test" }, UPGRADE_DB: { type: "d1", id: "factorize-upgrade-test" } },
      manifest: {
        mainModule: "pilot.js",
        modules: { "pilot.js": { type: "esm", contents: "export default {};" } },
      },
    } }],
  });
  db = await runtime.getD1Database("DB") as unknown as D1Database;
  const migrations = await readD1Migrations(fileURLToPath(new URL("../d1-migrations", import.meta.url)));
  for (const migration of migrations) await db.batch(migration.queries.map(query => db.prepare(query)));
});

afterEach(async () => {
  await runtime?.dispose();
});

async function seedOAuthOwner() {
  await db.batch([
    db.prepare("INSERT INTO tenants(id) VALUES ('team')"),
    db.prepare("INSERT INTO auth_users(id,email,email_verified) VALUES ('user','owner@example.test',1)"),
    db.prepare("INSERT INTO native_accounts(user_id,tenant_id,username,password_hash) VALUES ('user','team','owner','unused')"),
    db.prepare(`INSERT INTO oauth_installations(tenant_id,user_id,id,client_id,active_grant_id,active_session_version,selected_scopes,active_scopes)
      VALUES ('team','user','installation','client','grant',0,'["team:read"]','["team:read"]')`),
  ]);
}

it("upgrades a populated D1 database and removes Events, Triggers, and their scopes", async () => {
  const upgrade = await runtime.getD1Database("UPGRADE_DB") as unknown as D1Database;
  const migrations = await readD1Migrations(fileURLToPath(new URL("../d1-migrations", import.meta.url)));
  const removal = migrations.findIndex(migration => migration.name === "0030_remove_events_and_triggers.sql");
  expect(removal).toBeGreaterThan(0);
  for (const migration of migrations.slice(0, removal)) await upgrade.batch(migration.queries.map(query => upgrade.prepare(query)));
  await upgrade.batch([
    upgrade.prepare("INSERT INTO tenants(id) VALUES ('team')"),
    upgrade.prepare("INSERT INTO auth_users(id,email,email_verified) VALUES ('user','retirement@example.test',1)"),
    upgrade.prepare("INSERT INTO native_accounts(user_id,tenant_id,username,password_hash) VALUES ('user','team','owner','unused')"),
    upgrade.prepare("INSERT INTO event_definitions(tenant_id,id,name,current_revision) VALUES ('team','event','retired',1)"),
    upgrade.prepare(`INSERT INTO event_definition_revisions(tenant_id,definition_id,revision,payload_schema)
      VALUES ('team','event',1,'{"type":"object"}')`),
    upgrade.prepare("INSERT INTO triggers(tenant_id,id,event_definition_id,revision,enabled) VALUES ('team','trigger','event',1,1)"),
    upgrade.prepare(`INSERT INTO oauth_installations(tenant_id,user_id,id,client_id,selected_scopes,active_scopes,live_scopes)
      VALUES ('team','user','connection','client','["triggers:read","team:read"]','["triggers:read","team:read"]','["team:read"]')`),
    upgrade.prepare(`INSERT INTO provider_connections(tenant_id,kind,encrypted_value,updated_at)
      VALUES ('team','linear','saved',1), ('team','cloudflare-tail:retired','unused',1)`),
  ]);
  for (const migration of migrations.slice(removal)) await upgrade.batch(migration.queries.map(query => upgrade.prepare(query)));
  expect(await upgrade.prepare(`SELECT name FROM sqlite_schema WHERE type IN ('table','view')
    AND name IN ('events','triggers','event_definitions','trigger_schedules','mcp_event_subscriptions','mcp_event_deliveries',
      'webhook_deliveries','github_pending_verifications','active_mcp_event_subscriptions')`).all()).toMatchObject({ results: [] });
  expect(await upgrade.prepare("SELECT selected_scopes,live_scopes FROM oauth_installations WHERE id='connection'").first())
    .toEqual({ selected_scopes:'["team:read"]', live_scopes:'["team:read"]' });
  expect(await upgrade.prepare("SELECT kind FROM provider_connections").all()).toMatchObject({ results: [{ kind:"linear" }] });
});

describe("D1 email verification pilot", () => {
  it("consumes a token once and rolls back consumption when verification fails", async () => {
    await db.batch([
      db.prepare("INSERT INTO auth_users(id,email) VALUES ('user','user@example.com')"),
      db.prepare("INSERT INTO auth_verification_tokens(digest,user_id,expires_at,used_at) VALUES ('digest','user',1000,NULL)"),
      db.prepare(`CREATE TRIGGER fail_verification BEFORE UPDATE ON auth_users
        BEGIN SELECT RAISE(ABORT, 'test verification failure'); END`),
    ]);
    expect(await consumeD1VerificationToken(db, "digest", 1000)).toBeNull();
    await expect(consumeD1VerificationToken(db, "digest", 1)).rejects.toThrow("test verification failure");
    expect(await db.prepare("SELECT used_at FROM auth_verification_tokens").first("used_at")).toBeNull();

    await db.prepare("DROP TRIGGER fail_verification").run();
    const results = await Promise.all([
      consumeD1VerificationToken(db, "digest", 2),
      consumeD1VerificationToken(db, "digest", 2),
    ]);
    expect(results.filter(Boolean)).toEqual([{ user_id: "user" }]);
    expect(await db.prepare("SELECT email_verified FROM auth_users").first("email_verified")).toBe(1);
  });
});

it("creates, verifies, signs in, resets and signs out a D1 account through REST", async () => {
  const origin = "https://factorize.test";
  const env = {
    DB: db, APP_ORIGIN: origin, SESSION_SIGNING_SECRET: "test-session-secret",
    POSTMARK_SERVER_TOKEN: "test-postmark-token", POSTMARK_FROM_EMAIL: "auth@example.test",
    POSTMARK_MESSAGE_STREAM: "outbound", TOTP_ENCRYPTION_KEY: btoa("t".repeat(32)),
  } as Env;
  const sent: URL[] = [];
  const fetch = globalThis.fetch;
  const mail = vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
    if (args[0] !== "https://api.postmarkapp.com/email") return fetch(...args);
    const body = JSON.parse(String(args[1]?.body));
    sent.push(new URL(body.TextBody.match(/https:\/\/[^\s]+/)[0]));
    return Response.json({ ErrorCode: 0 });
  });
  const call = (path: string, body?: object, cookie?: string) => {
    const url = new URL(path, origin);
    const request = body === undefined
      ? new Request(url, { headers: cookie ? { Cookie: cookie } : {} })
      : new Request(url, { method: "POST", headers: {
        Origin: origin, "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}),
      }, body: JSON.stringify(body) });
    return dispatchRest(request, url, env, null, () => {
      throw new Error("Account operations use the public authentication dispatcher");
    });
  };
  try {
    const details = { email: "user@example.test", username: "test-user", password: "first-password" };
    expect((await call("/api/v1/auth/signup", details)).status).toBe(202);
    expect((await call("/api/v1/auth/signup", details)).status).toBe(202);
    expect((await call("/api/v1/auth/signup", { ...details, email: "other@example.test" })).status).toBe(409);
    expect(await db.prepare("SELECT count(*) AS n FROM tenants").first("n")).toBe(1);
    expect(sent).toHaveLength(1);
    expect((await call("/api/v1/auth/login", { email: details.email, password: details.password })).status).toBe(403);

    const verify = { token: sent[0].searchParams.get("token") };
    const verified = await call("/api/v1/auth/email-verification/complete", verify);
    expect(verified.status).toBe(200);
    const firstCookie = verified.headers.get("set-cookie")!.split(";")[0];
    expect((await call("/api/v1/auth/email-verification/complete", verify)).status).toBe(400);
    expect(await (await call("/api/v1/session", undefined, firstCookie)).json()).toMatchObject({
      authenticated: true, user: { email: details.email },
    });

    expect((await call("/api/v1/auth/password-reset/request", { email: details.email })).status).toBe(200);
    const reset = { token: sent[1].searchParams.get("token"), password: "second-password" };
    const attempts = await Promise.all([call("/api/v1/auth/password-reset/complete", reset), call("/api/v1/auth/password-reset/complete", reset)]);
    expect(attempts.map(response => response.status).sort()).toEqual([200, 400]);
    expect(await (await call("/api/v1/session", undefined, firstCookie)).json()).toEqual({ authenticated: false });

    const loggedIn = await call("/api/v1/auth/login", { email: details.username, password: reset.password });
    expect(loggedIn.status).toBe(200);
    const cookie = loggedIn.headers.get("set-cookie")!.split(";")[0];
    expect((await call("/api/v1/auth/logout", {}, cookie)).status).toBe(200);
    expect(await (await call("/api/v1/session", undefined, cookie)).json()).toEqual({ authenticated: false });

    const newLogin = await call("/api/v1/auth/login", { email: details.email, password: reset.password });
    const sessionCookie = (response: Response) => response.headers.getSetCookie()
      .find(value => value.startsWith("factorize_session="))!.split(";")[0];
    const totpCookie = (response: Response, purpose: string) => response.headers.getSetCookie()
      .find(value => value.startsWith("__Host-factorize_totp_" + purpose + "="))!.split(";")[0];
    const ownerCookie = sessionCookie(newLogin);
    const start = await call("/api/v1/auth/two-factor/enrollment", { password: reset.password }, ownerCookie);
    expect(start.status).toBe(200);
    const { secret } = await start.json() as { secret: string };
    const code = await totpAt(secret, Math.floor(Date.now() / 30000) + 1);
    const enrollmentCookie = ownerCookie + "; " + totpCookie(start,"enroll");
    const enables = await Promise.all([
      call("/api/v1/auth/two-factor/enable", { code }, enrollmentCookie),
      call("/api/v1/auth/two-factor/enable", { code }, enrollmentCookie),
    ]);
    expect(enables.map(response => response.status).sort()).toEqual([200,400]);
    const enabled = enables.find(response => response.ok)!;
    const { recoveryCodes } = await enabled.json() as { recoveryCodes: string[] };
    expect(recoveryCodes).toHaveLength(10);
    expect(await (await call("/api/v1/session", undefined, ownerCookie)).json()).toEqual({ authenticated: false });
    expect(await (await call("/api/v1/auth/two-factor", undefined, sessionCookie(enabled))).json())
      .toMatchObject({ enabled: true, available: true });

    const challenge = await call("/api/v1/auth/login", { email: details.email, password: reset.password });
    expect(await challenge.json()).toMatchObject({ returnTo: "/auth/two-factor" });
    const challengeCookie = totpCookie(challenge,"login");
    expect((await call("/api/v1/auth/two-factor/challenge", { code }, challengeCookie)).status).toBe(401);
    const recovery = {code:recoveryCodes[0]};
    const completions = await Promise.all([
      call("/api/v1/auth/two-factor/challenge",recovery,challengeCookie),
      call("/api/v1/auth/two-factor/challenge",recovery,challengeCookie),
    ]);
    expect(completions.filter(response => response.ok)).toHaveLength(1);
    const completed = sessionCookie(completions.find(response => response.ok)!);
    expect(await db.prepare("SELECT count(*) AS n FROM native_totp_recovery").first("n")).toBe(9);

    await call("/api/v1/auth/password-reset/request", { email: details.email });
    const resetWithFactor = await call("/api/v1/auth/password-reset/complete",
      { token: sent[2].searchParams.get("token"), password: "third-password" });
    expect(await resetWithFactor.json()).toMatchObject({ returnTo: "/auth/two-factor" });
    expect(await (await call("/api/v1/session", undefined, completed)).json()).toEqual({ authenticated: false });
    const rescued = await call("/api/v1/auth/two-factor/challenge",
      { code: recoveryCodes[1] }, totpCookie(resetWithFactor,"login"));
    expect(rescued.status).toBe(200);
    const disabled = await call("/api/v1/auth/two-factor/disable",
      { password: "third-password", code: recoveryCodes[2] }, sessionCookie(rescued));
    expect(disabled.status).toBe(200);
    expect(await (await call("/api/v1/auth/two-factor", undefined, sessionCookie(disabled))).json())
      .toMatchObject({ enabled: false });

  } finally {
    mail.mockRestore();
  }
});

it("authorizes and revokes D1 workspace API keys", async () => {
  const tenantId = crypto.randomUUID(), userId = crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO tenants VALUES (?1)").bind(tenantId),
    db.prepare("INSERT INTO auth_users(id,email,email_verified) VALUES (?1,'owner@example.test',1)").bind(userId),
    db.prepare("INSERT INTO native_accounts(user_id,tenant_id,username,password_hash) VALUES (?1,?2,'owner','unused')")
      .bind(userId,tenantId),
  ]);
  const origin = "https://factorize.test";
  const env = { DB: db, APP_ORIGIN: origin } as Env;
  const owner = { authMethod: "session" as const, scopes: ["team:read","team:write"], tenantId, userId, sessionVersion: 0 };
  const call = (method: string, path: string, body?: object, auth: OAuthProps = owner) => {
    const url = new URL("/api/v1" + path, origin);
    const request = new Request(url, { method, headers: { Origin: origin, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return dispatchRest(request, url, env, auth, principal => new ApiService(env, principal));
  };

  const createKey = await call("POST", "/access-tokens", { name: "team-read", scopes: ["team:read"], expiryDays: 7 });
  expect(createKey.status).toBe(201);
  const key = await createKey.json() as { id: string; token: string };
  const keyRequest = new Request(origin, { headers: { Authorization: "Bearer " + key.token } });
  const caller = await authenticateAccessToken(keyRequest, env);
  expect(caller?.authMethod).toBe("access_token");
  expect((await call("GET", "/team", undefined, caller!)).status).toBe(200);
  expect((await call("DELETE", "/access-tokens/" + key.id)).status).toBe(200);
  expect(await authenticateAccessToken(keyRequest, env)).toBeNull();
  await expect(call("GET", "/team", undefined, caller!)).rejects.toMatchObject({ status: 401 });

});

it("binds Google signup, linking, factor enrollment and password recovery to a verified browser", async () => {
  const origin = "https://factorize.test";
  const env = {
    DB: db, APP_ORIGIN: origin, SESSION_SIGNING_SECRET: "test-google-session-secret",
    GOOGLE_SIGN_IN_CLIENT_ID: "fixture-google-client", GOOGLE_SIGN_IN_CLIENT_SECRET: "fixture-google-secret",
    GOOGLE_SIGN_IN_START_LIMIT: { limit: async () => ({ success: true }) } as RateLimit,
    POSTMARK_SERVER_TOKEN: "test-postmark-token", POSTMARK_FROM_EMAIL: "auth@example.test",
    POSTMARK_MESSAGE_STREAM: "outbound", TOTP_ENCRYPTION_KEY: btoa("t".repeat(32)),
  } as Env;
  const pair = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1,0,1]), hash: "SHA-256",
  },true,["sign","verify"]);
  const publicKey = await crypto.subtle.exportKey("jwk",pair.publicKey);
  const fetch = globalThis.fetch;
  const mail: URL[] = [];
  let signedToken = "", pkce = "", issuedAt = Math.floor(Date.now()/1000)-20;
  const upstream = vi.spyOn(globalThis,"fetch").mockImplementation(async (...args) => {
    const [url,options] = args;
    if (url === "https://oauth2.googleapis.com/token") {
      const verifier = (options!.body as URLSearchParams).get("code_verifier")!;
      expect(Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(verifier))).toString("base64url")).toBe(pkce);
      return Response.json({id_token:signedToken});
    }
    if (url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({keys:[{...publicKey,kid:"fixture",alg:"RS256"}]});
    if (url === "https://api.postmarkapp.com/email") {
      const payload = JSON.parse(String(options?.body));
      mail.push(new URL(payload.TextBody.split(/\s+/).find((part: string) => part.startsWith("https://"))));
      return Response.json({ ErrorCode:0 });
    }
    return fetch(...args);
  });
  const api = (method: string, path: string, body?: object, cookie = "") => {
    const url = new URL("/api/v1/" + path,origin);
    const request = new Request(url,{
      method,headers:{ Cookie:cookie, Origin:origin, "Content-Type":"application/json" },
      ...(body === undefined ? {} : { body:JSON.stringify(body) }),
    });
    return dispatchRest(request,url,env,null,()=>{ throw new Error("Expected account dispatcher"); });
  };
  const cookie = (response: Response, name: string) => response.headers.getSetCookie()
    .find(value => value.startsWith(name + "="))?.split(";")[0] ?? "";
  const session = (response: Response) => cookie(response,"factorize_session");
  async function google(subject: string, email: string, action = "google/start", current = "") {
    const started = await api("POST","auth/"+action,action==="google/start" ? { returnTo:"/settings/profile" } : undefined,current);
    expect(started.status).toBe(200);
    const browser = cookie(started,"__Host-factorize_google_attempt");
    const { authorizationUrl } = await started.json() as { authorizationUrl:string };
    const authorization = new URL(authorizationUrl);
    pkce = authorization.searchParams.get("code_challenge")!;
    const encoded = [{alg:"RS256",kid:"fixture"},{
      iss:"https://accounts.google.com",sub:subject,aud:env.GOOGLE_SIGN_IN_CLIENT_ID,
      exp:Math.floor(Date.now()/1000)+3600,iat:++issuedAt,email,email_verified:true,nonce:authorization.searchParams.get("nonce"),
    }].map(value=>Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
    signedToken = encoded + "." + Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5",pair.privateKey,new TextEncoder().encode(encoded))).toString("base64url");
    const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
    redirect.search = new URLSearchParams({ state:authorization.searchParams.get("state")!,code:"fixture-code" }).toString();
    const callback = await googleSignInCallback(new Request(redirect,{headers:{Cookie:browser}}),env);
    return { browser,callback,redirect };
  }

  try {
    const gmail = await google("managed-subject","first@gmail.com");
    expect(gmail.callback.headers.get("Location")).toBe(origin+"/auth/google");
    expect((await googleSignInCallback(new Request(gmail.redirect,{headers:{Cookie:gmail.browser}}),env))
      .headers.get("Location")).toBe(origin+"/auth/login?google=failed");
    const signed = await api("POST","auth/google/finish",{username:"google-owner"},gmail.browser);
    expect(signed.status).toBe(200);
    const firstSession = session(signed);
    expect(await (await api("GET","session",undefined,firstSession)).json())
      .toMatchObject({ hasPassword:false,googleManagedRecovery:true,user:{email:"first@gmail.com"} });

    const proof = await google("managed-subject","first@gmail.com","two-factor/google",firstSession);
    expect(proof.callback.headers.get("Location")).toBe(origin+"/settings/two-factor");
    const settingsCookie = firstSession + "; " + proof.browser;
    expect(await (await api("GET","auth/two-factor",undefined,settingsCookie)).json())
      .toMatchObject({ method:"google",googleVerified:true });
    const enrollment = await api("POST","auth/two-factor/enrollment",{},settingsCookie);
    expect(enrollment.status).toBe(200);
    expect((await api("POST","auth/two-factor/enrollment",{},settingsCookie)).status).toBe(400);

    const recovery = await google("managed-subject","first@gmail.com","password/set-request",firstSession);
    expect((await api("POST","auth/google/email/request",undefined,recovery.browser)).status).toBe(200);
    const oldLink = mail.at(-1)!.searchParams.get("token")!;
    const drift = await google("managed-subject","second@gmail.com");
    const active = session(drift.callback);
    expect(await (await api("GET","session",undefined,firstSession)).json()).toEqual({authenticated:false});
    expect(await (await api("GET","session",undefined,active)).json()).toMatchObject({user:{email:"second@gmail.com"}});
    expect((await api("POST","auth/google/password/complete",{token:oldLink,password:"stale-password"},recovery.browser)).status).toBe(400);

    const fresh = await google("managed-subject","second@gmail.com","password/set-request",active);
    expect((await api("POST","auth/google/email/request",undefined,fresh.browser)).status).toBe(200);
    const firstPassword = { token:mail.at(-1)!.searchParams.get("token")!,password:"google-owner-password" };
    const redemptions = await Promise.all(Array.from({length:2},()=>api("POST","auth/google/password/complete",firstPassword,fresh.browser)));
    expect(redemptions.map(result=>result.status).sort()).toEqual([200,400]);
    expect((await api("POST","auth/login",{email:"second@gmail.com",password:firstPassword.password})).status).toBe(200);
    const mailCount = mail.length;
    await api("POST","auth/password-reset/request",{email:"second@gmail.com"});
    expect(mail).toHaveLength(mailCount);

    const external = await google("external-subject","owner@example.test");
    expect((await api("POST","auth/google/finish",{username:"external-owner"},external.browser)).status).toBe(400);
    expect((await api("POST","auth/google/email/request",undefined,external.browser)).status).toBe(200);
    const token = mail.at(-1)!.searchParams.get("token")!;
    expect((await api("POST","auth/google/email/verify",{token},gmail.browser)).status).toBe(400);
    expect((await api("POST","auth/google/email/verify",{token},external.browser)).status).toBe(200);
    expect((await api("POST","auth/google/finish",{username:"external-owner"},external.browser)).status).toBe(200);

    const id = crypto.randomUUID(), tenant = crypto.randomUUID(), password = "native-owner-password";
    await db.batch([
      db.prepare("INSERT INTO tenants(id) VALUES (?)").bind(tenant),
      db.prepare("INSERT INTO auth_users(id,email,email_verified) VALUES (?,'native@example.test',1)").bind(id),
      db.prepare("INSERT INTO native_accounts(user_id,tenant_id,username,password_hash) VALUES (?,?,'native-new',?)").bind(id,tenant,await hashPassword(password)),
    ]);
    const linked = await google("linked-subject","native@example.test");
    expect((await api("POST","auth/google/finish",{password:"wrong-native-password"},linked.browser)).status).toBe(401);
    const authorized = await api("POST","auth/google/finish",{password},linked.browser);
    expect(await (await api("GET","session",undefined,session(authorized))).json())
      .toMatchObject({user:{id},team:{id:tenant},googleManagedRecovery:false});
  } finally {
    upstream.mockRestore();
  }
});

it("binds browser consent, token exchange and revocation to an active D1 OAuth installation", async () => {
  const origin = "https://factorize.test", tenantId = crypto.randomUUID(), userId = crypto.randomUUID();
  const clientId = "fixture-client", redirectUri = "http://127.0.0.1:18443/callback", password = "oauth-fixture-password";
  const props: OAuthProps[] = [];
  const callback = vi.fn(async ({ props: auth }: {props:OAuthProps}) => {
    props.push(auth);
    return { redirectTo: redirectUri + "?code=fixture" };
  });
  const revoked = vi.fn(async () => {});
  const env = {
    DB:db,APP_ORIGIN:origin,SESSION_SIGNING_SECRET:"d1-oauth-fixture",
    OAUTH_PROVIDER: {
      parseAuthRequest: async () => ({
        responseType:"code",clientId,redirectUri,scope:["team:read","team:write"],state:"fixture-state",
        codeChallenge:"fixture-challenge",codeChallengeMethod:"S256",
      }),
      lookupClient: async () => ({clientName:"Fixture",redirectUris:[redirectUri]}),
      completeAuthorization:callback,revokeGrant:revoked,
    },
  } as unknown as Env;
  await db.batch([
    db.prepare("INSERT INTO tenants(id) VALUES (?)").bind(tenantId),
    db.prepare("INSERT INTO auth_users(id,email,email_verified) VALUES (?,'fixture@example.test',1)").bind(userId),
    db.prepare("INSERT INTO native_accounts(user_id,tenant_id,username,password_hash) VALUES (?,?,'fixture',?)")
      .bind(userId,tenantId,await hashPassword(password)),
  ]);
  const call = (method: string,path: string,body?: object,cookie = "",auth: OAuthProps | null = null) => {
    const url = new URL("/api/v1"+path,origin);
    const request = new Request(url,{
      method,headers:{Origin:origin,"Content-Type":"application/json",Cookie:cookie},
      ...(body===undefined ? {} : {body:JSON.stringify(body)}),
    });
    return dispatchRest(request,url,env,auth,principal=>new ApiService(env,principal));
  };
  const firstCookie = (response: Response) => response.headers.getSetCookie()[0].split(";")[0];
  const query = "client_id=fixture-client&scope=team%3Aread+team%3Awrite";
  const started = await call("POST","/auth/connections",{returnTo:"/authorize?"+query});
  expect(started.status).toBe(200);
  const connectionCookie = firstCookie(started);
  const { connection } = await started.json() as {connection:string};
  const wrongBrowser = await call("POST","/auth/login",{email:"fixture",password,connection});
  expect(wrongBrowser.status).toBe(400);
  const signed = await call("POST","/auth/login",{email:"fixture",password,connection},connectionCookie);
  expect(signed.status).toBe(200);
  const browser = firstCookie(signed)+"; "+connectionCookie;
  const authorizationQuery = query + "&connection=" + connection;
  const preview = await call("POST","/oauth/consent/preview",{authorizationQuery},browser);
  expect(preview.status).toBe(200);
  const {request,signature} = await preview.json() as {request:string;signature:string};
  const grant = { request,signature,decision:"allow",scopes:["team:read","team:write"] };
  const results = await Promise.all(Array.from({length:2},()=>call("POST","/oauth/consent/decision",grant,browser)));
  expect(results.map(response=>response.status).sort()).toEqual([200,400]);
  expect(callback).toHaveBeenCalledOnce();
  const auth = { ...props[0], oauthClientId:clientId, oauthGrantId:"fixture-grant" };
  expect(await inspectD1OAuthGrant(db,auth,"fixture-grant")).toBeNull();

  const exchange = (grantType: "authorization_code" | "refresh_token", status = 200) =>
    admitD1OAuth(db,redirectUri,async hook=>{
      const grant = { props:props[0], userId, clientId, grantType, grantId:"fixture-grant", requestedScope:props[0].scopes };
      return Response.json(await hook(grant as Parameters<typeof hook>[0]),{status});
    });
  expect((await exchange("authorization_code",400)).status).toBe(400);
  expect(await inspectD1OAuthGrant(db,auth,"fixture-grant")).toBeNull();
  const activation = await exchange("authorization_code");
  expect(await activation.json()).toEqual({accessTokenScope:["team:read","team:write"]});
  await expect(exchange("authorization_code")).rejects.toThrow();
  expect((await call("GET","/team",undefined,"",auth)).status).toBe(200);
  const owner: OAuthProps = { tenantId,userId,authMethod:"session",sessionVersion:0,scopes:["team:read","team:write"] };
  const target = "/access/authorizations/"+auth.oauthInstallationId;
  expect((await call("PUT",target+"/permissions",{scopes:["team:read"],expectedRevision:1},"",owner)).status).toBe(200);
  expect(await (await exchange("refresh_token")).json()).toEqual({accessTokenScope:["team:read"]});
  expect((await call("PUT",target+"/permissions",{scopes:["team:read","team:write"],expectedRevision:2},"",owner)).status).toBe(200);
  expect(await (await exchange("refresh_token")).json()).toEqual({accessTokenScope:["team:read","team:write"]});
  expect((await call("DELETE",target,undefined,"",owner)).status).toBe(200);
  expect(revoked).toHaveBeenCalledWith("fixture-grant",userId);
  await expect(exchange("refresh_token")).rejects.toThrow();
  await expect(call("GET","/team",undefined,"",auth)).rejects.toMatchObject({ status:401 });

  const device = await deviceAuthorization(new Request(origin+"/oauth/device_authorization",{
    method:"POST",body:new URLSearchParams({client_id:clientId,scope:"team:read"}),
  }),env,env.OAUTH_PROVIDER!,["team:read","team:write"]);
  expect(device.status).toBe(200);
  const deviceData = await device.json() as {device_code:string;user_code:string};
  const poll = () => deviceToken(new Request(origin+"/oauth/token",{method:"POST",body:new URLSearchParams({
    grant_type:DEVICE_GRANT,device_code:deviceData.device_code,client_id:clientId,
  })}),env,{fetch:async request=>{
    const form = await request.formData();
    expect(form.get("code")).toBe("fixture");
    expect(form.get("redirect_uri")).toBe(redirectUri);
    return admitD1OAuth(db,redirectUri,async hook => {
      const deviceGrant = {props:props[1],userId,clientId,grantType:"authorization_code",
        grantId:"device-fixture-grant",requestedScope:["team:read"]};
      await hook(deviceGrant as Parameters<typeof hook>[0]);
      return Response.json({access_token:"fixture"});
    });
  }},{} as ExecutionContext);
  expect(await (await poll()).json()).toMatchObject({error:"authorization_pending"});
  expect(await (await poll()).json()).toMatchObject({error:"slow_down"});
  const devicePreview = await call("POST","/oauth/device/preview",{userCode:deviceData.user_code},firstCookie(signed));
  const {signature:deviceSignature} = await devicePreview.json() as {signature:string};
  const decision = {signature:deviceSignature,userCode:deviceData.user_code,decision:"allow"};
  const decisions = await Promise.all(Array.from({length:2},()=>
    call("POST","/oauth/device/decision",decision,firstCookie(signed))));
  expect(decisions.map(result=>result.status).sort()).toEqual([200,400]);
  await db.prepare("UPDATE native_device_authorizations SET record=json_set(record,'$.lastPolledAt',0) WHERE device_code=?1")
    .bind(deviceData.device_code).run();
  expect(await (await poll()).json()).toMatchObject({access_token:"fixture"});
  expect(await (await poll()).json()).toMatchObject({error:"expired_token"});
  const deviceAuth = {...props[1],oauthClientId:clientId,oauthGrantId:"device-fixture-grant"};
  expect(await inspectD1OAuthGrant(db,deviceAuth,"device-fixture-grant")).toEqual(["team:read"]);
});

it("handles signed GitHub installation lifecycle and tenant-scoped removal", async () => {
  const tenantId=crypto.randomUUID(), other=crypto.randomUUID(), userId=crypto.randomUUID(), installationId=98765;
  const origin="https://factorize.test", secret="fixture-github-webhook-secret";
  const pair = generateKeyPairSync("rsa",{modulusLength:2048});
  const env = {
    DB:db,APP_ORIGIN:origin,SESSION_SIGNING_SECRET:"fixture-session-secret",
    GITHUB_WEBHOOK_SECRET:secret,GITHUB_APP_ID:"12345",GITHUB_APP_PRIVATE_KEY:pair.privateKey.export({format:"pem",type:"pkcs8"}),
  } as Env;
  await db.batch([
    db.prepare("INSERT INTO tenants(id) VALUES (?),(?)").bind(tenantId,other),
    db.prepare("INSERT INTO auth_users(id,email,email_verified) VALUES (?,'github@example.test',1)").bind(userId),
    db.prepare("INSERT INTO native_accounts(user_id,tenant_id,username,password_hash) VALUES (?,?,'github-fixture','unused')").bind(userId,tenantId),
  ]);
  const repo=githubInstallations(env,tenantId), account={installationId,accountLogin:"team",accountType:"Organization",state:"active" as const};
  const nonce=crypto.randomUUID();
  await repo.saveSetupState(nonce,Math.floor(Date.now()/1000)+60);
  const setups = await Promise.all([repo.consumeSetupState(nonce),repo.consumeSetupState(nonce)]);
  expect(setups.sort()).toEqual([false,true]);
  await repo.save(account);
  await expect(githubInstallations(env,other).save(account)).rejects.toThrow("installation_conflict");
  const owner = new ApiService(env,{tenantId,userId,sessionVersion:0,authMethod:"session",
    scopes:["team:read","team:write","integrations:read","integrations:write"]});
  expect(await owner.integrations.listGitHubInstallations()).toMatchObject([account]);
  const auth: OAuthProps = {tenantId,userId,sessionVersion:0,authMethod:"session",scopes:["integrations:read"]};
  for (const path of ["/api/v1/github-installations","/api/v1/providers/github/installations"]) {
    const url = new URL(path,origin);
    const response = await dispatchRest(new Request(url),url,env,auth,principal=>new ApiService(env,principal));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject([account]);
  }
  const app:BrowserRouter = new Hono();
  mountGitHubInstallationWebhook(app);
  const webhook = (body:object, event:string, id:string) => {
    const raw=JSON.stringify(body);
    return app.request(origin+"/webhooks/github",{method:"POST",body:raw,headers:{
      "X-GitHub-Event":event,"X-GitHub-Delivery":id,"X-Hub-Signature-256":"sha256="+createHmac("sha256",secret).update(raw).digest("hex"),
    }},env);
  };
  expect((await webhook({installation:{id:installationId}},"pull_request","retired")).status).toBe(404);
  expect((await webhook({installation:{id:installationId},action:"suspend"},"installation","suspend")).status).toBe(202);
  expect(await owner.integrations.listGitHubInstallations()).toMatchObject([{state:"suspended"}]);
  const target={kind:"github",id:String(installationId)};
  const preview=await owner.integrations.previewIntegrationRemoval(target);
  expect(await owner.integrations.confirmIntegrationRemoval({...target,fingerprint:preview.fingerprint,confirmImpact:true}))
    .toEqual({deleted:true});
  expect(await owner.integrations.listGitHubInstallations()).toEqual([]);
});

it("registers D1 apps and issues one-time OIDC codes and refresh tokens", async () => {
  const tenantId=crypto.randomUUID(), userId=crypto.randomUUID(), otherTenant=crypto.randomUUID(), otherUser=crypto.randomUUID();
  const origin="https://factorize.test", redirectUri="https://client.example.test/return";
  const env={DB:db,APP_ORIGIN:origin,CREDENTIAL_ENCRYPTION_KEY:btoa("k".repeat(32))} as Env;
  await db.batch([
    db.prepare("INSERT INTO tenants(id) VALUES (?),(?)").bind(tenantId,otherTenant),
    db.prepare("INSERT INTO auth_users(id,email,email_verified) VALUES (?,'oidc@example.test',1),(?,'other-oidc@example.test',1)").bind(userId,otherUser),
    db.prepare("INSERT INTO native_accounts(user_id,tenant_id,username,password_hash) VALUES (?,?,'oidc-fixture','unused'),(?,?,'other-oidc-fixture','unused')").bind(userId,tenantId,otherUser,otherTenant),
  ]);
  const auth:OAuthProps={tenantId,userId,sessionVersion:0,authMethod:"session",scopes:["apps:manage","team:read","team:write"]};
  const paths=(path:string,init?:RequestInit)=>new Request(origin+path,init);
  const rest=(path:string,body?:object)=>{
    const request=paths(path,body?{method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},body:JSON.stringify(body)}:undefined);
    return dispatchRest(request,new URL(request.url),env,auth,principal=>new ApiService(env,principal));
  };
  const protocol=async (path:string,init?:RequestInit)=>(await oidcRequest(paths("/oauth/apps"+path,init),env))!;
  const id=(await (await rest("/api/v1/apps",{name:"OIDC Fixture",redirectUris:[redirectUri],public:false})).json<{id:string}>()).id;
  const {clientSecret}=await (await rest(`/api/v1/apps/${id}/secret`,{})).json<{clientSecret:string}>();
  const verifier="z".repeat(64);
  const params=new URLSearchParams({client_id:id,redirect_uri:redirectUri,response_type:"code",
    code_challenge:await accessTokenDigest(verifier),code_challenge_method:"S256",scope:"openid email offline_access team:read",nonce:"nonce",state:"state"});
  const started=await protocol("/authorize?"+params);
  expect(started.status).toBe(302);
  const requestId=new URL(started.headers.get("Location")!).searchParams.get("request");
  expect(await (await rest("/api/v1/app-consent/"+requestId)).json()).toMatchObject({appName:"OIDC Fixture"});
  const owner=new ApiService(env,auth);
  const other=new ApiService(env,{...auth,tenantId:otherTenant,userId:otherUser});
  await expect(other.apps.inspectAppConsent(requestId!)).rejects.toMatchObject({status:404});
  const approvals=await Promise.allSettled([0,1].map(()=>owner.apps.decideAppConsent({requestId,decision:"allow"})));
  const approval=approvals.find(result=>result.status==="fulfilled");
  expect(approvals.filter(result=>result.status==="fulfilled")).toHaveLength(1);
  if (approval?.status!=="fulfilled") throw new Error("OIDC approval failed");
  const callback=new URL(approval.value.redirectTo);
  expect(callback.searchParams.get("state")).toBe("state");
  const code=callback.searchParams.get("code")!;
  const token=(data:Record<string,string>)=>protocol("/token",{method:"POST",body:new URLSearchParams({
    client_id:id,client_secret:clientSecret,...data,
  })});
  const input={grant_type:"authorization_code",code,code_verifier:verifier,redirect_uri:redirectUri};
  expect((await token({...input,code_verifier:"x".repeat(64)})).status).toBe(400);
  const exchanges=await Promise.all([token(input),token(input)]);
  expect(exchanges.map(response=>response.status).sort()).toEqual([200,400]);
  const issued=await exchanges.find(response=>response.ok)!.json<{access_token:string;refresh_token:string;id_token:string}>();
  const [header,claims,signature]=issued.id_token.split(".");
  const {keys:[jwk]}=await (await protocol("/jwks")).json<{keys:JsonWebKey[]}>();
  const verifyKey=await crypto.subtle.importKey("jwk",jwk,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["verify"]);
  expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5",verifyKey,Buffer.from(signature,"base64url"),new TextEncoder().encode(header+"."+claims))).toBe(true);
  expect(JSON.parse(Buffer.from(claims,"base64url").toString())).toMatchObject({sub:userId,nonce:"nonce",email:"oidc@example.test"});
  const bearer=(value:string)=>({headers:{Authorization:"Bearer "+value}});
  const apiRequest=paths("/api/v1/team",bearer(issued.access_token));
  const apiAuth=await oidcApiAuth(apiRequest,env);
  expect(apiAuth).toMatchObject({tenantId,scopes:["team:read"]});
  const dispatch=()=>dispatchRest(apiRequest,new URL(apiRequest.url),env,apiAuth,principal=>new ApiService(env,principal));
  expect((await dispatch()).status).toBe(200);
  expect(await (await protocol("/userinfo",bearer(issued.access_token))).json()).toMatchObject({sub:userId,email:"oidc@example.test"});
  const renewal={grant_type:"refresh_token",refresh_token:issued.refresh_token,scope:"openid offline_access"};
  const renewals=await Promise.all([token(renewal),token(renewal)]);
  expect(renewals.map(response=>response.status).sort()).toEqual([200,400]);
  const refreshed=await renewals.find(response=>response.ok)!.json<{access_token:string}>();
  expect(await (await protocol("/userinfo",bearer(refreshed.access_token))).json()).toEqual({sub:userId});
  const [connection]=await owner.apps.listConnectedApps();
  await owner.apps.revokeConnectedApp(connection.id);
  expect((await protocol("/userinfo",bearer(refreshed.access_token))).status).toBe(401);
  expect((await protocol("/userinfo",bearer(issued.access_token))).status).toBe(401);
  await expect(dispatch()).rejects.toMatchObject({status:401});
});

it("stores and removes exe.dev, Amp, and Fly connections in D1 through REST", async () => {
  await seedOAuthOwner();
  const origin = "https://factorize.test";
  const env = { DB: db, APP_ORIGIN: origin, SESSION_SIGNING_SECRET: "fixture-secret", CREDENTIAL_ENCRYPTION_KEY: btoa("k".repeat(32)) } as Env;
  const auth: OAuthProps = {
    tenantId: "team", userId: "user", sessionVersion: 0, authMethod: "session",
    scopes: ["integrations:read", "integrations:write"],
  };
  const rest = async (path: string, method = "GET", body?: object) => {
    const url = new URL("/api/v1" + path, origin);
    const request = new Request(url, { method, headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const response = await dispatchRest(request, url, env, auth, principal => new ApiService(env, principal));
    expect(response.status).toBe(200);
    return response.json();
  };
  const { connectionId: exeId } = await rest("/integrations/exe", "PUT", { apiToken: "private-exe-token" }) as { connectionId: string };
  const { connectionId: ampId } = await rest("/integrations/amp", "PUT", { accessToken: "private-amp-token", project: "old" }) as { connectionId: string };
  await rest("/integrations/amp", "PUT", { connectionId: ampId, project: "updated" });
  expect(await rest("/exe-connections")).toEqual([{ connectionId: exeId, credentialStatus: "connected" }]);
  expect(await rest("/integrations")).toMatchObject({
    ampConnections: [{ connectionId: ampId, project: "updated" }],
    exeConnections: [{ connectionId: exeId, credentialStatus: "connected" }],
  });
  const fly = { organizationSlug: "test", organizationName: "Test Org" };
  await providerConnections(env, "team").put("fly", { ...fly, token: "private-fly-token" });
  expect(await rest("/fly/connection")).toEqual({ connection: fly });
  expect(await rest("/fly/connection", "DELETE")).toEqual({ deleted: true });
  expect(await rest("/fly/connection", "DELETE")).toEqual({ deleted: false });
  expect(await rest("/integrations/exe/" + exeId, "DELETE")).toMatchObject({ deleted: true });
  expect(await rest("/integrations/amp/" + ampId, "DELETE")).toMatchObject({ deleted: true });
  expect(await rest("/integrations")).toMatchObject({ ampConnections: [], exeConnections: [] });
});

function integrationFixtures() {
  const origin = "https://factorize.test";
  const env = {
    DB: db, APP_ORIGIN: origin, SESSION_SIGNING_SECRET: "fixture-secret", CREDENTIAL_ENCRYPTION_KEY: btoa("k".repeat(32)),
  } as Env;
  const auth: OAuthProps = { tenantId: "team", userId: "user", sessionVersion: 0, authMethod: "session",
    scopes: ["integrations:read", "integrations:write"] };
  const rest = (path: string, method = "GET", body?: object) => {
    const url = new URL("/api/v1" + path, origin);
    const request = new Request(url, { method, headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return dispatchRest(request, url, env, auth, principal => new ApiService(env, principal));
  };
  const browserCookie = async () => "factorize_session=" + await signSession({
    ...auth, email: "delivery@example.test", exp: Math.floor(Date.now() / 1000) + 3600,
  }, env.SESSION_SIGNING_SECRET);
  return { env, auth, rest, origin, browserCookie };
}

it("preserves D1 bearer revisions and retries and isolates AWS grants", async () => {
  await seedOAuthOwner();
  const { env, rest } = integrationFixtures();
  const id = crypto.randomUUID();
  const input = { id, name: "Bearer fixture", origin: "https://example.net", description: null,
    expectedRevision: 0, idempotencyKey: crypto.randomUUID(), token: "private-token" };
  const requests = await Promise.all([rest("/integrations/bearer", "POST", input), rest("/integrations/bearer", "POST", input)]);
  expect(requests.map(response => response.status)).toEqual([201, 201]);
  const writes = await Promise.all(requests.map(response => response.json<{ revision: number; duplicate: boolean }>()));
  expect(writes.map(write => write.duplicate).sort()).toEqual([false, true]);
  expect(writes.map(write => write.revision)).toEqual([1, 1]);
  const result = await (await rest("/integrations/bearer")).json();
  expect(result).toMatchObject({ revision: 1, integrations: [{ id, name: input.name }] });
  expect(JSON.stringify(result)).not.toContain(input.token);
  const path = "/integrations/bearer/" + id, removal = { expectedRevision: 1, idempotencyKey: crypto.randomUUID() };
  expect(await (await rest(path, "DELETE", removal)).json()).toEqual({ id, deleted: true, revision: 2, duplicate: false });
  expect(await (await rest(path, "DELETE", removal)).json()).toEqual({ id, deleted: true, revision: 2, duplicate: true });
  expect(await (await rest("/integrations/bearer")).json()).toEqual({ revision: 2, integrations: [] });

  const repository = new D1AwsConnections(env.DB!, "team", "user");
  const aws = await repository.create("AWS fixture", "us-east-1");
  expect(await (await rest("/integrations/aws")).json()).toMatchObject({ connections: [{ id: aws.id }] });
  const arn = "arn:aws:iam::123456789012:role/fixture";
  expect(await repository.activate(aws.id, aws.revision, arn)).toMatchObject({ revision: 1, roleArn: arn });
  expect(await repository.allow(aws.id, 1, "revoked", 0)).toBeNull();
  expect(await repository.allow(aws.id, 1, "installation", 0)).toMatchObject({ revision: 2 });
  expect(await repository.getForGrant(aws.id, "installation", "wrong-grant", 0)).toBeNull();
  expect(await repository.getForGrant(aws.id, "installation", "grant", 0)).toMatchObject({ roleArn: arn });
  await env.DB!.prepare("UPDATE oauth_installations SET revoked_at=1 WHERE id='installation'").run();
  expect(await repository.getForGrant(aws.id, "installation", "grant", 0)).toBeNull();
});

it("completes Cloudflare and X D1 OAuth callbacks once and lists project metadata", async () => {
  await seedOAuthOwner();
  const { env, rest, origin, browserCookie } = integrationFixtures();
  Object.assign(env, { CLOUDFLARE_OAUTH_CLIENT_ID: "fixture", CLOUDFLARE_OAUTH_CLIENT_SECRET: "private-fixture", CLOUDFLARE_OAUTH_DEFAULT_SCOPES: "fixture" });
  const browser = await browserCookie();
  const cfStart = await rest("/integrations/cloudflare/authorize", "POST");
  expect(cfStart.status).toBe(200);
  const { authorizationUrl: cfUrl } = await cfStart.json<{ authorizationUrl: string }>();
  const cfState = new URL(cfUrl).searchParams.get("state");
  const cfCallback = () => cloudflareOAuthCallback(new Request(origin + "/oauth/cloudflare/callback?code=fixture&state=" + cfState, {
    headers: { Cookie: browser + "; " + cfStart.headers.get("Set-Cookie")!.split(";", 1)[0] },
  }), env);
  const id = crypto.randomUUID();
  const scopes = ["tweet.read", "users.read", "offline.access"];
  const xCreate = await rest("/x/connections", "POST", { id, name: "X fixture", clientId: "fixture", clientSecret: "secret", scopes });
  expect(xCreate.status).toBe(201);
  const xStart = await rest("/x/connections/" + id + "/authorize", "POST", {});
  const { authorizationUrl: xUrl } = await xStart.json<{ authorizationUrl: string }>();
  const xState = new URL(xUrl).searchParams.get("state");
  const xCallback = () => xOAuthCallback(new Request(origin + "/oauth/x/callback?" + new URLSearchParams({ code: "fixture", state: xState! }), {
    headers: { Cookie: browser + "; " + xStart.headers.get("Set-Cookie")!.split(";", 1)[0] },
  }), env);
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    const uri = new URL(String(input));
    if (uri.hostname === "dash.cloudflare.com") return Response.json({ access_token: "cf-secret", refresh_token: "cf-refresh", expires_in: 3600, token_type: "Bearer" });
    if (uri.pathname.endsWith("/token")) return Response.json({ access_token: "x-secret", refresh_token: "x-refresh", expires_in: 3600, scope: scopes.join(" ") });
    if (uri.pathname === "/2/users/me") return Response.json({ data: { id: "42", username: "example" } });
    throw new Error("Unexpected fixture request: " + uri);
  });
  try {
    const callbacks = await Promise.all([cfCallback(), cfCallback()]);
    expect(callbacks.map(response => new URL(response.headers.get("Location")!).searchParams.get("cloudflare")).sort()).toEqual(["connected", "expired"]);
    const cf = await (await rest("/integrations/cloudflare")).json<{ connections: { id: string }[] }>();
    const cfId = cf.connections[0]!.id;
    expect(await cloudflareCredential(env, "team", cfId, "/accounts")).toMatchObject({ credential: "cf-secret" });
    expect((await rest("/integrations/cloudflare/" + cfId, "DELETE")).status).toBe(200);
    await expect(cloudflareCredential(env, "team", cfId, "/accounts")).rejects.toMatchObject({ status: 401 });
    expect(new URL((await xCallback()).headers.get("Location")!).searchParams.get("x")).toBe("connected");
    expect(new URL((await xCallback()).headers.get("Location")!).searchParams.get("x")).toBe("expired");
    expect(await (await rest("/x/connections")).json()).toMatchObject({ connections: [{ id, status: "connected", accountHandle: "example" }] });
  } finally { fetchMock.mockRestore(); }
  await providerConnections(env, "team").put("hetzner", { name: "Hetzner fixture", token: "private", revision: crypto.randomUUID() });
  expect(await (await rest("/hetzner/connection")).json()).toEqual({ connection: { name: "Hetzner fixture" } });
});

it("fences D1 proxy requests and retained bytes on integration permission changes", async () => {
  await seedOAuthOwner();
  const { env, auth, rest } = integrationFixtures();
  env.PROXY_ARTIFACTS = await runtime.getR2Bucket("ARTIFACTS") as unknown as R2Bucket;
  env.SCHEDULER = { idFromName: (name: string) => name, get: () => ({
    fetch: async () => Response.json({ scheduled: true }),
  }) } as unknown as Env["SCHEDULER"];
  const id = crypto.randomUUID();
  await rest("/integrations/bearer", "POST", { id, name: "Proxy fixture", origin: "https://api.example.net",
    description: null, expectedRevision: 0, idempotencyKey: crypto.randomUUID(), token: "proxy-fixture-secret" });
  const { integrations: [rule] } = await (await rest("/integration-api-policies")).json<{
    integrations: [{ id: string; requiredScope: string; revision: number }];
  }>();
  const scopes = ["proxy:use", rule.requiredScope];
  await db.prepare("UPDATE oauth_installations SET active_scopes=?1,selected_scopes=?1 WHERE id='installation'")
    .bind(JSON.stringify(scopes)).run();
  const api = new ApiService(env, { ...auth, authMethod: "oauth", scopes, oauthInstallationId: "installation",
    oauthGrantId: "grant", oauthClientId: "client", oauthExpiresAt: Date.now() / 1000 + 300 });
  expect(await api.proxy.getApiReflection()).toMatchObject({ integrations: [{ id: rule.id, access: "granted" }] });

  const payload = await api.proxy.createProxyPayload({ name: "staged.txt", mediaType: "text/plain" });
  const input = { handle: payload.handle, offset: 0, body: "hello", encoding: "utf8" };
  await Promise.all([api.proxy.appendProxyPayload(input), api.proxy.appendProxyPayload(input)]);
  expect(await api.proxy.finalizeProxyPayload({ handle: payload.handle })).toMatchObject({ state: "ready", size: 5 });

  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (!String(input).startsWith("https://api.example.net/")) throw new Error("Unexpected fixture URL");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer proxy-fixture-secret");
    return Response.json({ response: "fixture" });
  });
  try {
    const request = { integration: rule.id, method: "POST", path: "/test", bodySource: { kind: "payload", handle: payload.handle },
      idempotencyKey: crypto.randomUUID() };
    const operation = await api.proxy.startApiOperation(request);
    expect((await api.proxy.startApiOperation(request)).operationId).toBe(operation.operationId);
    await processProxyOperation(env, "team", operation.operationId);
    await processProxyOperation(env, "team", operation.operationId);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const stored = await api.proxy.getApiOperation({ operationId: operation.operationId });
    expect(stored).toMatchObject({ state: "complete", status: 200 });
    const response = await api.proxy.readApiResponse({ handle: stored.responseHandle, offset: 0 });
    expect(Buffer.from(response.body, "base64").toString()).toBe('{"response":"fixture"}');
    expect((await rest("/integration-api-policies/" + rule.id, "PUT", { policy: "disabled", expectedRevision: rule.revision })).status).toBe(200);
    await expect(api.proxy.readApiResponse({ handle: stored.responseHandle, offset: 0 })).rejects.toMatchObject({ status: 403 });
    await expect(api.proxy.requestApi({ ...request, method: "GET", bodySource: undefined })).rejects.toMatchObject({ status: 403 });
  } finally { fetchMock.mockRestore(); }
});

it("redeems a D1 workload proof once and invalidates its live grant on revocation", async () => {
  const { env, origin } = integrationFixtures();
  const tenantId=crypto.randomUUID(),userId=crypto.randomUUID(),workload=crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO tenants(id) VALUES (?1)").bind(tenantId),
    db.prepare("INSERT INTO auth_users(id,email,email_verified) VALUES (?1,'portable@example.test',1)").bind(userId),
    db.prepare("INSERT INTO native_accounts(user_id,tenant_id,username,password_hash) VALUES (?1,?2,'portable-fixture','unused')")
      .bind(userId,tenantId),
  ]);
  const owner=new ApiService(env,{tenantId,userId,authMethod:"session",sessionVersion:0,scopes:["vms:edit","team:read","integrations:read","integrations:write"]});
  const target=await owner.ssh.addTarget({name:"Test",address:"93.184.216.34",username:"factorize",
    hostFingerprint:"SHA256:"+"A".repeat(43)});
  expect(await owner.ssh.listTargets()).toEqual({targets:[target]});
  expect(await owner.ssh.removeTarget(target.id)).toEqual({deleted:true});
  const {grantId}=await owner.portableGrants.create({workload,permissions:{scopes:["team:read"]}});
  const issued=await owner.portableGrants.enroll(grantId);
  const pair=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const {kty,crv,x,y}=pair.publicKey.export({format:"jwk"});
  const part=(value:object)=>Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed=(action:string,seq:number,body:object)=>{
    const url=origin+"/api/v1/workloads/"+action, bytes=JSON.stringify(body);
    const content=part({typ:"factorize-attachment+jwt",alg:"ES256"})+"."+part({
      tenant:tenantId,attachment:issued.attachment,workload,seq,iat:Math.floor(Date.now()/1000),htu:url,htm:"POST",body:digest(bytes),
    });
    return new Request(url,{method:"POST",body:bytes,headers:{
      "X-Factorize-Attachment-Proof":content+"."+sign("sha256",Buffer.from(content),{key:pair.privateKey,dsaEncoding:"ieee-p1363"}).toString("base64url"),
    }});
  };
  const dispatch=async()=>new Response(null,{status:500});
  const redemption={secret:issued.secret,key:{kty,crv,x,y}};
  const attempts=await Promise.all([attachmentRequest(env,signed("redeem",0,redemption),dispatch),
    attachmentRequest(env,signed("redeem",0,redemption),dispatch)]);
  expect(attempts.map(response=>response.status).sort()).toEqual([200,401]);
  expect((await attachmentRequest(env,signed("heartbeat",1,{}),dispatch)).status).toBe(200);
  await owner.portableGrants.revoke(grantId);
  expect((await attachmentRequest(env,signed("heartbeat",2,{}),dispatch)).status).toBe(401);
});

it("applies client permission edits to the existing OAuth bearer and enforces the same integration scopes on API keys", async () => {
  const tenantId = crypto.randomUUID(), userId = crypto.randomUUID();
  const origin = "https://factorize.test";
  const env = { DB: db, APP_ORIGIN: origin, CREDENTIAL_ENCRYPTION_KEY: btoa("k".repeat(32)), OAUTH_PROVIDER: { lookupClient: async () => ({ clientName: "Fixture" }) } } as unknown as Env;
  await db.batch([
    db.prepare("INSERT INTO tenants(id) VALUES (?)").bind(tenantId),
    db.prepare("INSERT INTO auth_users(id,email,email_verified) VALUES (?,'owner@example.test',1)").bind(userId),
    db.prepare("INSERT INTO native_accounts(user_id,tenant_id,username,password_hash) VALUES (?,?,'owner','unused')").bind(userId,tenantId),
    db.prepare(`INSERT INTO oauth_installations(tenant_id,user_id,id,client_id,active_grant_id,active_session_version,selected_scopes,active_scopes)
      VALUES (?,?,'installation','client','grant',0,'["vms:read","integrations:read"]','["vms:read","integrations:read"]')`).bind(tenantId,userId),
  ]);
  const owner: OAuthProps = { tenantId,userId,sessionVersion:0,authMethod:"session",
    scopes:["team:read","team:write","integrations:read","integrations:write"] };
  const oauth: OAuthProps = { ...owner, authMethod:"oauth", scopes:["vms:read"], oauthInstallationId:"installation",
    oauthGrantId:"grant", oauthClientId:"client", oauthExpiresAt:Date.now()/1000+300 };
  const execution = { waitUntil() {} } as unknown as ExecutionContext;
  const send = (method: string, path: string, body?: object, auth = owner) => protectedApiFetch(
    new Request(origin + "/api/v1" + path, { method, headers:{ Origin:origin,"Content-Type":"application/json" },
      ...(body === undefined ? {} : { body:JSON.stringify(body) }) }), env, auth, execution);
  const apiKeyRequest = (path: string, token: string, body?: object) => worker.fetch(
    new Request(origin + "/api/v1" + path, { method:body ? "POST" : "GET",
      headers:{ Authorization:"Bearer "+token,"Content-Type":"application/json" },
      ...(body ? { body:JSON.stringify(body) } : {}) }), env, execution);
  const edit = (scopes: string[], expectedRevision: number) =>
    send("PUT", "/access/authorizations/installation/permissions", { scopes, expectedRevision });
  const list = async () => (await send("GET", "/access/authorized-clients")).json();
  const savedIntegration = await send("POST", "/integrations/bearer", {
    id:crypto.randomUUID(),name:"Fixture API",origin:"https://api.example.net",description:null,
    expectedRevision:0,idempotencyKey:crypto.randomUUID(),token:"dummy-upstream-token",
  });
  expect(savedIntegration.status, await savedIntegration.clone().text()).toBe(201);
  const { integrations: [{ id: integrationId, requiredScope: scope }] } =
    await (await send("GET", "/integration-api-policies")).json() as { integrations: { id: string; requiredScope: string }[] };
  const scopes = ["vms:read","integrations:read","team:read","proxy:use",scope];
  const reflect = (auth = oauth) => send("GET", "/agent/reflection", undefined, auth);

  expect((await send("GET", "/team", undefined, oauth)).status).toBe(403);
  expect((await edit(scopes,0)).status).toBe(200);
  expect((await edit(["team:read"],0)).status).toBe(409);
  expect(await list()).toMatchObject([{ scopes, pendingScopes: [] }]);
  expect((await send("GET", "/team", undefined, oauth)).status).toBe(200);
  expect(await (await reflect()).json()).toMatchObject({ integrations:[{ id:integrationId,access:"granted" }] });
  // The presented token was downscoped from integrations:read. An unrelated
  // edit grants the new permissions while preserving that token restriction.
  expect(await (await reflect()).json()).toMatchObject({ scopes:expect.not.arrayContaining(["integrations:read"]) });

  const create = (scopes: string[]) => send("POST","/access-tokens",{ name:"test",scopes,expiryDays:7 });
  expect((await create(["proxy:use",scope.replace(/:1$/,":2")])).status).toBe(400);
  const created = await create(["proxy:use",scope]);
  expect(created.status, await created.clone().text()).toBe(201);
  const key = await created.json() as { id:string; token:string };
  expect(await (await apiKeyRequest("/agent/reflection",key.token)).json()).toMatchObject({
    identity:{ kind:"access_token" }, scopes:["proxy:use",scope], integrations:[{ id:integrationId,access:"granted" }],
  });
  const unapproved = await (await create(["proxy:use"])).json() as { token:string };
  const request = { integration:integrationId,method:"GET",path:"/fixture" };
  const upstream = vi.spyOn(globalThis,"fetch").mockImplementation(async (url, init) => {
    expect(String(url)).toBe("https://api.example.net/fixture");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer dummy-upstream-token");
    return Response.json({ ok:true });
  });
  try {
    expect((await apiKeyRequest("/agent/requests",unapproved.token,request)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    const allowed = await apiKeyRequest("/agent/requests",key.token,request);
    expect(allowed.status, await allowed.clone().text()).toBe(200);
    expect(await allowed.json()).toMatchObject({ status:200,body:'{"ok":true}' });
    expect(upstream).toHaveBeenCalledOnce();
  } finally { upstream.mockRestore(); }
  expect((await send("DELETE","/access-tokens/"+key.id)).status).toBe(200);
  expect((await apiKeyRequest("/agent/reflection",key.token)).status).toBe(401);

  expect((await edit(["vms:read","proxy:use"],1)).status).toBe(200);
  expect((await send("GET", "/team", undefined, oauth)).status).toBe(403);
  expect(await (await reflect()).json()).toMatchObject({ integrations:[{ id:integrationId,access:"requestable" }] });
  expect((await edit(scopes,2)).status).toBe(200);
  expect((await send("GET", "/team", undefined, oauth)).status).toBe(200);
});
