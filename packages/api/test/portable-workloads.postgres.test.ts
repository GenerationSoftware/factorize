import {createHash, generateKeyPairSync, sign} from "node:crypto";
import { protectedApiFetch } from "../src/protected-api";
import { expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdtemp, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import worker from "../src/worker";
import { encrypt } from "../src/crypto";
import { XConnectionRepository } from "../src/credentials/storage/x-connection-repository";
import { loadingFixture } from "./helpers/loading-fixture";

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  DurableObject: class {},
  WorkflowEntrypoint: class {},
}));
vi.mock("@cloudflare/workers-oauth-provider", () => ({
  OAuthProvider: class {},
  AuthorizationError: class extends Error {},
  getOAuthApi: vi.fn(),
}));
const database = process.env.AUTH_TEST_DATABASE_URL;
const clientDir = fileURLToPath(
  new URL("../../workload-client/", import.meta.url),
);
const run = promisify(execFile);

it.skipIf(!database)(
  "binds two HTTPS client processes to separate live grants and single-use sessions",
  async () => {
    const f = await loadingFixture(database!);
    const dir = await mkdtemp(join(tmpdir(), "portable-test-"));
    const calls: string[] = [];
    let heartbeats = 0;
    const captured: Request[] = [];
    let beforeProxy: (() => Promise<void>) | undefined;
    const dispatch = (request: Request) =>
      worker.fetch(request, f.env, {} as ExecutionContext);
    const server = createServer();
    try {
      const cert = join(dir, "cert.pem"),
        key = join(dir, "key.pem");
      await run("openssl", [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        cert,
      ]);
      server.setSecureContext({
        cert: await readFile(cert),
        key: await readFile(key),
      });
      server.on("request", async (req, res) => {
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const request = new Request(f.env.APP_ORIGIN + req.url, {
            method: req.method,
            headers: req.headers as Record<string, string>,
            body: Buffer.concat(chunks),
          });
          if (request.url.endsWith("/agent/requests")) {
            const header = "X-Factorize-Attachment-Proof";
            const proof = request.headers.get(header)!;
            const invalid = new Request(request.url, {method:"POST",headers:request.headers,body:"{}"});
            invalid.headers.set(header, proof.slice(0, proof.lastIndexOf(".") + 1) + Buffer.alloc(64).toString("base64url"));
            expect((await dispatch(invalid)).status).toBe(401);
            expect(invalid.bodyUsed).toBe(false);
            captured.push(request.clone() as Request);
            const changed = new Request(request.url,{method:"POST",headers:request.headers,body:JSON.stringify({integration:crypto.randomUUID(),method:"GET",path:"/2/users/me"})});
            expect((await dispatch(changed)).status).toBe(401);
            const hook = beforeProxy;
            beforeProxy = undefined;
            await hook?.();
          }
          const response = await dispatch(request);
          if(request.url.endsWith("/heartbeat") && response.ok) heartbeats++;
          response.headers.forEach((value, name) => res.setHeader(name, value));
          res.writeHead(response.status);
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch {
          res.writeHead(500);
          res.end();
        }
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      f.env.APP_ORIGIN =
        "https://127.0.0.1:" + (server.address() as AddressInfo).port;
      const origin = f.env.APP_ORIGIN;
      const upstreams = [
        "https://api.x.com/2/users/me",
        "https://api.cloudflare.com/client/v4/zones",
      ];
      vi.stubGlobal("fetch", async (target: URL, init: RequestInit) => {
        if(init.method === "POST") {
          expect(String(target)).toBe("https://api.cloudflare.com/client/v4/zones/fixture/dns_records");
          expect(await new Response(init.body).text()).toBe(JSON.stringify({type:"TXT",content:"fixture"}));
        } else expect(upstreams).toContain(String(target));
        expect(new Headers(init.headers).get("Authorization")).toBe(
          "Bearer fixture-only",
        );
        calls.push(String(target));
        return Response.json({ ok: true });
      });
      const xId = crypto.randomUUID(),
        cfId = crypto.randomUUID();
      const repo = new XConnectionRepository(
        f.db,
        f.tenantId,
        f.env.CREDENTIAL_ENCRYPTION_KEY,
      );
      await repo.create({
        id: xId,
        name: "Fixture",
        clientId: "fixture",
        clientSecret: "fixture",
        scopes: ["users.read"],
      });
      await repo.completeOAuth(xId, {
        accessToken: "fixture-only",
        refreshToken: "fixture",
        expiresAt: new Date(Date.now() + 300000).toISOString(),
        accountId: "123",
        accountHandle: "fixture",
        grantedScopes: ["users.read"],
      });
      await f.db.pool.query(
        "INSERT INTO app.cloudflare_connections(tenant_id,id,account_name,encrypted_credentials) VALUES($1,$2,'Fixture',$3)",
        [
          f.tenantId,
          cfId,
          await encrypt(
            JSON.stringify({
              access: "fixture-only",
              expiration: Date.now() + 300000,
            }),
            f.env.CREDENTIAL_ENCRYPTION_KEY,
          ),
        ],
      );
      const cf = (
        await f.db.pool.query(
          "INSERT INTO app.agent_integrations(tenant_id,kind,credential_id,name,available) VALUES($1,'cloudflare',$2,'Fixture',true) RETURNING id",
          [f.tenantId, cfId],
        )
      ).rows[0].id;
      const x = (
        await f.db.pool.query(
          "SELECT id FROM app.agent_integrations WHERE tenant_id=$1 AND kind='x' AND credential_id=$2",
          [f.tenantId, xId],
        )
      ).rows[0].id;
      const owner = (path: string, method = "POST", body?: unknown) =>
        dispatch(
          new Request(origin + "/api/v1/workloads/grants" + path, {
            method,
            headers: {
              Cookie: f.cookie,
              Origin: origin,
              "Content-Type": "application/json",
            },
            body: body ? JSON.stringify(body) : undefined,
          }),
        );
      async function grant(integration: string) {
        const row=(await f.db.pool.query("SELECT epoch FROM app.agent_integrations WHERE tenant_id=$1 AND id=$2",[f.tenantId,integration])).rows[0];
        const scopes=["proxy:use", "integration:"+integration+":"+row.epoch];
        const body={workload:crypto.randomUUID(),permissions:{scopes}};
        expect((await owner("", "POST", body)).status).toBe(403);
        const response = await protectedApiFetch(new Request(origin+"/api/v1/workloads/grants",{
          method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)
        }), f.env, {...f.auth, authMethod:"oauth", oauthGrantId:"fixture-operator",oauthClientId:"fixture",
          oauthExpiresAt:Date.now()/1000+300,scopes:["vms:edit",...scopes]}, {} as ExecutionContext);
        expect(response.status).toBe(200);
        return (await response.json<{grantId:string}>()).grantId;
      }
      async function enroll(id: string) {
        const response = await owner("/" + id + "/enrollments");
        expect(response.status).toBe(200);
        return response.json<{tenant:string;workload:string;attachment:string;secret:string}>();
      }
      async function signedSession(grantId: string) {
        const {tenant, workload, attachment, secret} = await enroll(grantId);
        const {publicKey, privateKey} = generateKeyPairSync("ec", {namedCurve:"P-256"});
        let seq = 0;
        async function post(path: string, input: unknown) {
          const body = JSON.stringify(input);
          const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
          const claims = {tenant, workload, attachment, seq:seq++, iat:Math.floor(Date.now()/1000),
            htu:origin+path, htm:"POST", body:createHash("sha256").update(body).digest("base64url")};
          const message = encode({alg:"ES256", typ:"factorize-attachment+jwt"})+"."+encode(claims);
          const signature = sign("sha256", Buffer.from(message), {key:privateKey,dsaEncoding:"ieee-p1363"}).toString("base64url");
          return dispatch(new Request(origin+path,{method:"POST",headers:{"Content-Type":"application/json",
            "X-Factorize-Attachment-Proof":message+"."+signature},body}));
        }
        expect((await post("/api/v1/workloads/redeem",{secret,key:publicKey.export({format:"jwk"})})).status).toBe(200);
        return post;
      }
      const first = await grant(x),
        second = await grant(cf);
      const a = await enroll(first),
        b = await enroll(second);
      const cwd = join(dir, "original"),
        copy = join(dir, "copy");
      await mkdir(cwd);
      await cp(clientDir, cwd, { recursive: true });
      // The process accepts enrollment only on stdin. Tests return status codes only.
      const script = `import {attach} from "./client.ts";import {text} from "node:stream/consumers";
      const [origin,integration,path,wrong,wrongPath,mode]=process.argv.slice(1);
      try {const s=await attach(origin,JSON.parse(await text(process.stdin)));
        for(const [id,p] of [[integration,path],[wrong,wrongPath]]) {
          try {console.log((await s.request({integration:id,method:"GET",path:p})).status)} catch {console.log("denied")}
        }
        if(mode==="heartbeat"){
          console.log((await s.request({integration,method:"POST",path:"/zones/fixture/dns_records",body:JSON.stringify({type:"TXT",content:"fixture"})})).status);
          await new Promise(resolve=>setTimeout(resolve,11500));
        }
        if(mode==="exit"){
          try {await s.request({integration,method:"POST",path:"/2/tweets",body:"{}"});console.log("unexpected");} catch {console.log("scope denied");}
        }
        if(mode!=="exit")await s.close();
      }catch{console.log("denied")}`;
      function client(
        ticket: unknown,
        id: string,
        path: string,
        wrong: string,
        wrongPath: string,
        folder = cwd,
        mode = "close",
      ) {
        const child = execFile(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            script,
            origin,
            id,
            path,
            wrong,
            wrongPath,
            mode,
          ],
          { cwd: folder, env: { ...process.env, NODE_EXTRA_CA_CERTS: cert } },
        );
        child.stdin!.end(JSON.stringify(ticket));
        return new Promise<string>((resolve, reject) => {
          let out = "";
          child.stdout!.on("data", (s) => (out += s));
          child.once("error", reject);
          child.once("exit", (code) =>
            code === 0
              ? resolve(out.trim())
              : reject(Error("Fixture process failed")),
          );
        });
      }
      const A = (ticket: unknown, folder = cwd, mode = "close") =>
        client(ticket, x, "/2/users/me", cf, "/zones", folder, mode);
      const B = (ticket: unknown) =>
        client(ticket, cf, "/zones", x, "/2/users/me");
      expect(await A({...a,workload:b.workload})).toBe("denied");
      expect(await A({ ...a, tenant: f.otherTenant })).toBe("denied");
      expect(
        (
          await Promise.all([A(a, cwd, "exit"), A(a, cwd, "exit"), client(b,cf,"/zones",x,"/2/users/me",cwd,"heartbeat")])
        ).sort(),
      ).toEqual(["200\ndenied\n200", "200\ndenied\nscope denied", "denied"]);
      expect(heartbeats).toBeGreaterThan(0);
      const disconnected=await f.db.pool.query("SELECT expires_at <= clock_timestamp() AS closed FROM app.portable_attachments WHERE tenant_id=$1 AND id=$2",[f.tenantId,b.attachment]);
      expect(disconnected.rows[0].closed).toBe(true);
      expect(calls.sort()).toEqual([...upstreams,"https://api.cloudflare.com/client/v4/zones/fixture/dns_records"].sort());
      for (const request of captured)
        expect((await dispatch(request.clone() as Request)).status).toBe(401);
      await cp(cwd, copy, { recursive: true });
      expect((await readdir(copy)).sort()).toEqual(
        (await readdir(clientDir)).sort(),
      );
      expect(await A(a, copy)).toBe("denied");
      const pending = await enroll(first);
      await f.db.pool.query(
        "UPDATE app.portable_attachments SET expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND id=ANY($2::uuid[])",
        [f.tenantId, [a.attachment, pending.attachment]],
      );
      expect(await A(pending)).toBe("denied");
      const stale = await enroll(second);
      beforeProxy = async () => {
        await f.db.pool.query(
          "UPDATE app.portable_attachments SET expires_at=now() WHERE tenant_id=$1 AND id=$2",
          [f.tenantId, stale.attachment],
        );
      };
      expect(await B(stale)).toBe("denied\ndenied\ndenied");
      const live = await enroll(first);
      beforeProxy = async () => {
        expect((await owner("/" + first, "DELETE")).status).toBe(200);
      };
      expect(await A(live)).toBe("denied\ndenied\ndenied");
      expect((await owner("/" + first, "DELETE")).status).toBe(200);
      const foreign = crypto.randomUUID();
      await f.db.pool.query("INSERT INTO app.portable_grants(tenant_id,id,workload,scopes) VALUES($1,$2,$3,'{}')",
        [f.otherTenant, foreign, crypto.randomUUID()]);
      // Give two live principals the same integration permissions; the handle belongs to only one.
      const originator = await signedSession(second);
      const peer = await signedSession(await grant(cf));
      const handle = crypto.randomUUID();
      const content = Buffer.from("fixture");
      await f.db.pool.query(`INSERT INTO app.agent_proxy_responses
        (tenant_id,id,identity_id,integration_id,integration_epoch,object_key,size,expires_at)
        SELECT tenant_id,$2,$3,id,operation_epoch,'fixture-response',$5,now()+interval '1 minute'
        FROM app.agent_integrations WHERE tenant_id=$1 AND id=$4`,[f.tenantId,handle,second,cf,content.length]);
      const get = vi.fn(async () => ({arrayBuffer: async () => Uint8Array.from(content).buffer}));
      f.env.PROXY_ARTIFACTS = {get} as unknown as R2Bucket;
      for (const action of ["read","query"]) {
        const path = "/api/v1/agent/responses/"+action;
        const input = action === "read" ? {handle,offset:0} : {handle,mode:"bytes"};
        const allowed = await originator(path,input);
        expect(allowed.status).toBe(200);
        expect(await allowed.text()).toContain(content.toString("base64"));
        get.mockClear();
        expect((await peer(path,input)).status).toBe(404);
        expect(get).not.toHaveBeenCalled();
      }
      expect((await owner("/"+second,"DELETE")).status).toBe(200);
      for (const action of ["read","query"]) {
        expect((await originator("/api/v1/agent/responses/"+action,{handle,offset:0})).status).toBe(401);
        expect(get).not.toHaveBeenCalled();
      }
      const missing = await owner("/" + crypto.randomUUID(), "DELETE");
      const hidden = await owner("/" + foreign, "DELETE");
      expect([missing.status,hidden.status]).toEqual([404,404]);
      expect(await hidden.json()).toEqual(await missing.json());
      expect((await f.db.pool.query("SELECT revoked_at FROM app.portable_grants WHERE tenant_id=$1 AND id=$2",[f.otherTenant,foreign])).rows[0].revoked_at).toBeNull();
      expect(calls).toHaveLength(3);
      expect((await owner("/" + first + "/enrollments")).status).toBe(403);
    } finally {
      server.closeAllConnections();
      server.close();
      vi.unstubAllGlobals();
      await f.cleanup();
      await rm(dir, { recursive: true, force: true });
    }
  },
  60000,
);
