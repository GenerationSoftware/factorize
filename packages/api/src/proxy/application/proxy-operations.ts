import { createHash } from "node:crypto";
import { D1ProxyOperations, operationRequestKey, type ProxyOperation } from "../storage/d1-proxy-operations";
import { proxyLimits } from "../../config/limits";
import { appConfig, signingConfig } from "../../config/runtime";
import {proxyRequestBody,cleanupProxyPayloads} from "./proxy-payloads";
import {Buffer} from "node:buffer";
import {z} from "zod";
import {AgentApiService} from "./agent-api";
import {AgentApiError} from "../api/agent-api-error";
import {requestApiInput} from "../api/agent-api-contracts";
import {databaseFor} from "../../postgres/database";
import {encrypt,decrypt} from "../../crypto";
import type {Env,OAuthProps} from "../../types";
export const operationRef=z.object({operationId:z.uuid()}).strict();
export const operationRead=operationRef.extend({offset:z.number().int().nonnegative().default(0),limit:z.number().int().min(1).max(384).default(384)});
export const operationReceipt=z.object({operationId:z.uuid(),state:z.enum(["queued","running","complete","failed","canceled","uncertain"]),status:z.number().int().nullable(),size:z.number().int(),partial:z.boolean(),effectsUncertain:z.boolean(),error:z.object({code:z.string(),message:z.string()}).nullable(),responseHandle:z.uuid().optional(),expiresAt:z.string(),instructions:z.string()});
type Operation = ProxyOperation & { encrypted_request: string };
const blockBytes=proxyLimits.artifactBlockBytes;
const keyFor=(row:Pick<ProxyOperation,"tenant_id"|"identity_id"|"id">)=>`agent-responses/${row.tenant_id}/${row.identity_id}/${row.id}`;
const receipt=(row:ProxyOperation)=>({operationId:row.id,state:row.state,status:row.status,size:row.size,partial:row.state!=="complete"&&row.size>0,effectsUncertain:row.effects_uncertain,error:row.error_code?{code:row.error_code,message:row.error_message!}:null,...(row.state==="complete"?{responseHandle:row.id}:{}),expiresAt:row.expires_at.toISOString(),instructions:row.state==="complete"?"Use query_api_response with responseHandle for selected JSON/text/bytes.":"Use read_api_operation for incremental bytes, get_api_operation to poll, or cancel_api_operation. Do not repeat uncertain writes."});
async function readNext(reader:ReadableStreamDefaultReader<Uint8Array>,signal:AbortSignal){
 if(signal.aborted)throw signal.reason;
 let abort!:()=>void;
 const interrupted=new Promise<never>((_,reject)=>{abort=()=>reject(signal.reason);signal.addEventListener("abort",abort,{once:true});});
 try{return await Promise.race([reader.read(),interrupted]);}finally{signal.removeEventListener("abort",abort);}
}
export class ProxyOperations {
 constructor(private env:Env,private auth:OAuthProps){}
 private get db(){return databaseFor(this.env);}
 private get d1(){return this.env.DB&&new D1ProxyOperations(this.env.DB,this.auth.tenantId);}
 private api(){return new AgentApiService(this.env,this.auth);}
 async start(input:z.infer<typeof requestApiInput>){
  const parsed=requestApiInput.parse(input),api=this.api();
  const {identity,integration}=await api.authorize(parsed.integration);
  if(identity.kind==="oauth"&&!identity.scopes.includes("proxy:use"))throw new AgentApiError(403,"insufficient_scope","Renew consent with proxy:use before requesting integrations.","proxy:use");
  await api.assertRequest(integration, parsed.path);
  if(!this.env.PROXY_ARTIFACTS || !this.env.SCHEDULER)throw new AgentApiError(503,"proxy_unavailable","Durable proxy storage/scheduling is unavailable.");
  const size=parsed.body===undefined?0:Buffer.byteLength(parsed.body,parsed.encoding==="base64"?"base64":"utf8");
  if(size>proxyLimits.requestBytes)throw new AgentApiError(413,"request_too_large","Request exceeds the fixed 32 MiB limit.");
  if(parsed.encoding==="base64"&&parsed.body&&!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(parsed.body))throw new AgentApiError(400,"invalid_request","Invalid base64 request body.");
  const id=crypto.randomUUID(),idempotency=parsed.idempotencyKey??id;
  const serialized=JSON.stringify({...parsed,idempotencyKey:undefined,execution:undefined});
  const d1=this.d1;
  const row=d1?await this.stageD1(d1,id,identity.id,integration.id,integration.operation_epoch,idempotency,serialized)
   :await this.db.transaction(async client=>{
   const saved=(await client.query<Operation>(`INSERT INTO app.proxy_operations(tenant_id,id,identity_id,integration_id,integration_epoch,idempotency_key,encrypted_request,encrypted_auth)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tenant_id,identity_id,idempotency_key) DO UPDATE SET idempotency_key=excluded.idempotency_key RETURNING *`,[this.auth.tenantId,id,identity.id,integration.id,integration.operation_epoch,idempotency,await encrypt(serialized,signingConfig(this.env).credentialKey),await encrypt(JSON.stringify(this.auth),signingConfig(this.env).credentialKey)])).rows[0];
   if(await decrypt(saved.encrypted_request,signingConfig(this.env).credentialKey)!==serialized)throw new AgentApiError(409,"idempotency_conflict","This idempotency key identifies a different request.");
   await client.query(`INSERT INTO app.agent_proxy_responses(tenant_id,id,identity_id,integration_id,integration_epoch,object_key,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,[saved.tenant_id,saved.id,saved.identity_id,saved.integration_id,saved.integration_epoch,keyFor(saved),saved.expires_at]);return saved;
  });
  if(row.state==="queued"||row.state==="running")await dispatchProxyOperation(this.env,row.tenant_id,row.id);
  await this.env.SCHEDULER.get(this.env.SCHEDULER.idFromName("global")).fetch("https://scheduler/wake",{method:"POST"});return receipt(row);
 }
 private async stageD1(repo:D1ProxyOperations,id:string,identity:string,integration:string,epoch:number,idempotency:string,serialized:string){
  const key=signingConfig(this.env).credentialKey;
  const digest=createHash("sha256").update(serialized).digest("hex");
  const row=await repo.reserve(id,identity,integration,epoch,idempotency,digest,await encrypt(JSON.stringify(this.auth),key));
  if(row.request_digest!==digest)throw new AgentApiError(409,"idempotency_conflict","This idempotency key identifies a different request.");
  if(row.request_ready)return row;
  const prefix=operationRequestKey(row);
  let parts=0;
  for(let offset=0;offset<serialized.length;){
   let end=Math.min(serialized.length,offset+blockBytes);
   if(end<serialized.length&&/[\uD800-\uDBFF]/.test(serialized[end-1]!))end--;
   await this.env.PROXY_ARTIFACTS!.put(`${prefix}/${parts++}`,await encrypt(serialized.slice(offset,end),key));
   offset=end;
  }
  if(!await repo.stage(row,keyFor(row),parts)){
   const current=await repo.get(row.id,identity);
   if(!current)throw new AgentApiError(410,"operation_expired","Operation reached its 30 minute expiry.");
   return current;
  }
  return row;
 }
 private async authorized(id:string){
  const identity=await this.api().identity();
  const d1=this.d1;
  const row=d1?await d1.get(id,identity.id):(await this.db.pool.query<Operation>("SELECT * FROM app.proxy_operations WHERE tenant_id=$1 AND id=$2 AND identity_id=$3 AND expires_at>now()",[this.auth.tenantId,id,identity.id])).rows[0];
  if(!row)throw new AgentApiError(404,"not_found","Operation not found or expired.");
  if(identity.kind==="oauth"&&!identity.scopes.includes("proxy:use"))throw new AgentApiError(403,"insufficient_scope","The proxy:use scope is required.","proxy:use");
  const grant=await this.api().authorize(row.integration_id);if(grant.integration.operation_epoch!==row.integration_epoch)throw new AgentApiError(403,"forbidden","Integration access changed.");return row;
 }
 async get(id:string){return receipt(await this.authorized(id));}
 async cancel(id:string){
  await this.authorized(id);
  const d1=this.d1;
  if(d1)await d1.cancel(id);
  else await this.db.pool.query("UPDATE app.proxy_operations SET state='canceled',effects_uncertain=state='running',error_code='canceled',error_message='Operation canceled. An upstream write may already have taken effect.',updated_at=now() WHERE tenant_id=$1 AND id=$2 AND state IN ('queued','running')",[this.auth.tenantId,id]);return this.get(id);
 }
 async read(input:z.infer<typeof operationRead>){
  const value=operationRead.parse(input),row=await this.authorized(value.operationId);
  if(value.offset>row.size)throw new AgentApiError(400,"invalid_request","Offset exceeds the bytes retained so far.");
  const length=Math.min(value.limit,row.size-value.offset),bytes=new Uint8Array(length);let copied=0;
  while(copied<length){const offset=value.offset+copied,part=Math.floor(offset/blockBytes),within=offset%blockBytes,count=Math.min(length-copied,blockBytes-within);const object=await this.env.PROXY_ARTIFACTS!.get(`${keyFor(row)}/${part}`,{range:{offset:within,length:count}});if(!object)throw new AgentApiError(503,"response_unavailable","Retained operation bytes are temporarily unavailable.");const chunk=new Uint8Array(await object.arrayBuffer());if(chunk.length!==count)throw new AgentApiError(503,"response_unavailable","Retained operation bytes are incomplete.");bytes.set(chunk,copied);copied+=count;}
  await this.authorized(value.operationId);return {operationId:row.id,offset:value.offset,nextOffset:value.offset+length,body:Buffer.from(bytes).toString("base64"),encoding:"base64",size:row.size,state:row.state,done:row.state!=="queued"&&row.state!=="running"&&value.offset+length>=row.size};
 }
}
export async function dispatchProxyOperation(env:Env,tenantId:string,operationId:string){
 const response=await env.SCHEDULER!.get(env.SCHEDULER!.idFromName(`proxy:${tenantId}:${operationId}`)).fetch("https://scheduler/operation",{method:"POST",body:JSON.stringify({tenantId,operationId})});if(!response.ok)throw new AgentApiError(503,"proxy_scheduling_failed","Request is retained; retry with the same idempotency key to reschedule safely.");
}
async function readD1Request(env:Env,row:ProxyOperation & {request_parts:number}){
 const prefix=operationRequestKey(row),parts:string[]=[];
 for(let index=0;index<row.request_parts;index++){
  const object=await env.PROXY_ARTIFACTS?.get(`${prefix}/${index}`);
  if(!object)throw new AgentApiError(503,"request_unavailable","Retained request bytes are unavailable.");
  parts.push(await decrypt(await object.text(),signingConfig(env).credentialKey));
 }
 return parts.join("");
}
/** Alarm retries fail closed after uncertain dispatch; no upstream replay. */
export async function processProxyOperation(env:Env,tenantId:string,id:string){
 const d1=env.DB&&new D1ProxyOperations(env.DB,tenantId);
 const pg=()=>databaseFor(env);
 const row=d1?await d1.claim(id):(await pg().pool.query<Operation>("UPDATE app.proxy_operations SET state='running',started_at=now(),updated_at=now() WHERE tenant_id=$1 AND id=$2 AND state='queued' AND expires_at>now() RETURNING *",[tenantId,id])).rows[0];
 if(!row){
  if(d1)await d1.markInterrupted(id);
  else await pg().pool.query("UPDATE app.proxy_operations SET state='uncertain',effects_uncertain=true,error_code='interrupted',error_message='Execution was interrupted; the upstream effect is uncertain. This request will not be replayed.',updated_at=now() WHERE tenant_id=$1 AND id=$2 AND state='running' AND updated_at<now()-interval '30 seconds'",[tenantId,id]);return;}
 const controller=new AbortController(),deadline=AbortSignal.timeout(proxyLimits.timeoutMs),signal=AbortSignal.any([controller.signal,deadline]);
 let fault:string|undefined,checking=false,reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
 const auth=JSON.parse(await decrypt(row.encrypted_auth,signingConfig(env).credentialKey)) as OAuthProps;
 const api=new AgentApiService(env,auth);
 const check=async()=>{
  const current=d1?await d1.status(id):(await pg().pool.query("SELECT state,expires_at FROM app.proxy_operations WHERE tenant_id=$1 AND id=$2",[tenantId,id])).rows[0];
  if(current && Number(current.expires_at)<=Date.now())throw new AgentApiError(410,"operation_expired","Operation reached its 30 minute expiry.");
  if(current?.state!=="running")throw new AgentApiError(409,"canceled","Operation is no longer running.");
  const grant=await api.authorize(row.integration_id);if(grant.integration.operation_epoch!==row.integration_epoch || (grant.identity.kind==="oauth"&&!grant.identity.scopes.includes("proxy:use")))throw new AgentApiError(403,"forbidden","Integration authorization changed.");
  if(d1)await d1.heartbeat(id);
  else await pg().pool.query("UPDATE app.proxy_operations SET updated_at=now() WHERE tenant_id=$1 AND id=$2 AND state='running'",[tenantId,id]);
 };
 const heartbeat=setInterval(()=>{if(checking)return;checking=true;check().catch(error=>{fault=error instanceof AgentApiError?error.code:"authorization_failed";controller.abort();}).finally(()=>{checking=false;});},1000);
 let size=0,status:number|null=null;
 try{
  await check();
  const serialized="request_parts" in row?await readD1Request(env,row):await decrypt(row.encrypted_request,signingConfig(env).credentialKey);
  const request=requestApiInput.parse(JSON.parse(serialized));
  const outbound=await proxyRequestBody(env,auth,request);
  const response=await api.forward(request.integration,request.path,new Request(appConfig(env).origin,{method:request.method,headers:outbound.headers,body:outbound.body,signal,duplex:"half"} as RequestInit),row.integration_epoch);status=response.status;
  const headers:Record<string,string>={};response.headers.forEach((value,name)=>{headers[name]=value;});if(d1)await d1.updateHeaders(id,status,headers);else await pg().pool.query("UPDATE app.proxy_operations SET status=$3,headers=$4 WHERE tenant_id=$1 AND id=$2 AND state='running'",[tenantId,id,status,headers]);
  reader=response.body?.getReader();const pending=new Uint8Array(blockBytes);let pendingSize=0,part=0;
  if(reader)for(;;){const next=await readNext(reader,signal);if(next.done)break;await check();if(size+next.value.length>proxyLimits.responseBytes)throw new AgentApiError(413,"response_too_large","Response exceeds the fixed 64 MiB limit; earlier bytes remain readable.");
   for(let offset=0;offset<next.value.length;){const count=Math.min(blockBytes-pendingSize,next.value.length-offset);pending.set(next.value.subarray(offset,offset+count),pendingSize);pendingSize+=count;offset+=count;
    await env.PROXY_ARTIFACTS!.put(`${keyFor(row)}/${part}`,pending.slice(0,pendingSize).buffer);size+=count;
    const saved=d1?await d1.append(id,size):(await pg().pool.query("UPDATE app.proxy_operations SET size=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2 AND state='running' RETURNING id",[tenantId,id,size])).rows[0];if(!saved)throw new AgentApiError(409,"canceled","Operation canceled.");
    if(pendingSize===blockBytes){part++;pendingSize=0;}
   }
  }
  await check();if(d1)await d1.complete(id,size);else await pg().transaction(async client=>{const completed=await client.query("UPDATE app.proxy_operations SET state='complete',updated_at=now() WHERE tenant_id=$1 AND id=$2 AND state='running' RETURNING id",[tenantId,id]);if(completed.rowCount)await client.query("UPDATE app.agent_proxy_responses SET size=$3 WHERE tenant_id=$1 AND id=$2",[tenantId,id,size]);});
 }catch(error){
  const code=fault??(deadline.aborted?"upstream_timeout":error instanceof AgentApiError?error.code:error instanceof Error && error.message==="Proxy stream limit exceeded"?"response_too_large":"upstream_disconnected");
  const message=code==="upstream_timeout"?"Upstream exceeded the fixed 15 minute limit; partial bytes may remain readable.":error instanceof AgentApiError?error.message:"Upstream request failed or disconnected; partial bytes may remain readable. An upstream write may already have taken effect.";
  if(d1)await d1.fail(id,code,message);
  else await pg().pool.query("UPDATE app.proxy_operations SET state='failed',error_code=$3,error_message=$4,effects_uncertain=true,updated_at=now() WHERE tenant_id=$1 AND id=$2 AND state='running'",[tenantId,id,code,message]);
 }finally{clearInterval(heartbeat);controller.abort();void reader?.cancel().catch(()=>{});}
}
export async function maintainProxyOperations(env:Env){
 await cleanupProxyPayloads(env);
 if(!env.SCHEDULER)return;
 if(env.DB){
  const now=Date.now();
  const {results:rows}=await env.DB.prepare(`SELECT tenant_id,id FROM proxy_operations WHERE expires_at>?1
   AND request_ready=1 AND (state='queued' OR state='running' AND updated_at<?1-30000) ORDER BY created_at LIMIT 50`)
   .bind(now).all<{tenant_id:string;id:string}>();
  for(const row of rows)await dispatchProxyOperation(env,row.tenant_id,row.id);
  const {results:expired}=await env.DB.prepare("SELECT tenant_id,identity_id,id FROM proxy_operations WHERE expires_at<=?1 LIMIT 50")
   .bind(now).all<Pick<ProxyOperation,"tenant_id"|"identity_id"|"id">>();
  for(const row of expired){
   let cursor:string|undefined;
   if(env.PROXY_ARTIFACTS)do{
    const page=await env.PROXY_ARTIFACTS.list({prefix:operationRequestKey(row)+"/",cursor});
    if(page.objects.length)await env.PROXY_ARTIFACTS.delete(page.objects.map(object=>object.key));
    cursor=page.truncated?page.cursor:undefined;
   }while(cursor);
   await env.DB.prepare("DELETE FROM proxy_operations WHERE tenant_id=?1 AND id=?2 AND expires_at<=?3").bind(row.tenant_id,row.id,now).run();
  }
  return;
 }
 const db=databaseFor(env);
 const rows=(await db.pool.query<{tenant_id:string;id:string}>("SELECT tenant_id,id FROM app.proxy_operations WHERE expires_at>now() AND (state='queued' OR state='running' AND updated_at<now()-interval '30 seconds') ORDER BY created_at LIMIT 50")).rows;
 for(const row of rows)await dispatchProxyOperation(env,row.tenant_id,row.id);
 await db.pool.query("DELETE FROM app.proxy_operations WHERE expires_at<now()");
}
