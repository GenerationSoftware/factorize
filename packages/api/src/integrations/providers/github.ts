import { fetchWithoutRedirects } from "../../transport/http/fetch-without-redirects";
import { githubConfig } from "../../config/runtime";
import { hmac } from "../../crypto";

const encoder = new TextEncoder();
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const json64 = (value: unknown) => b64url(encoder.encode(JSON.stringify(value)));

export interface GitHubRepository { id: number; name: string; fullName: string; owner: string; private: boolean; defaultBranch: string }

export async function createAppJwt(appId: string, privateKeyPem: string, epochSeconds = Math.floor(Date.now() / 1000)): Promise<string> {
  const header = json64({ alg: "RS256", typ: "JWT" });
  const payload = json64({ iat: epochSeconds - 60, exp: epochSeconds + 540, iss: appId });
  let der: Uint8Array<ArrayBufferLike> = Uint8Array.from(atob(privateKeyPem.replace(/-----[^-]+-----|\s/g, "")), c => c.charCodeAt(0));
  if (privateKeyPem.includes("BEGIN RSA PRIVATE KEY")) der = wrapPkcs1AsPkcs8(der);
  const key = await crypto.subtle.importKey("pkcs8", der.buffer as ArrayBuffer, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(`${header}.${payload}`)));
  return `${header}.${payload}.${b64url(signature)}`;
}

function derLength(length: number): number[] { if (length < 128) return [length]; const bytes: number[] = []; while (length) { bytes.unshift(length & 255); length >>>= 8; } return [0x80 | bytes.length, ...bytes]; }
function wrapPkcs1AsPkcs8(pkcs1: Uint8Array): Uint8Array {
  const rsaAlgorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...derLength(pkcs1.length), ...pkcs1];
  const body = [0x02, 0x01, 0x00, ...rsaAlgorithm, ...octet];
  return Uint8Array.from([0x30, ...derLength(body.length), ...body]);
}

export async function installationToken(env: { GITHUB_APP_ID?: string; GITHUB_APP_PRIVATE_KEY?: string }, installationId: number, repositoryId?: number): Promise<string> {
  const { appId, privateKey } = githubConfig(env);
  if (!appId || !privateKey) throw new Error("GitHub App credentials are not configured");
  const jwt = await createAppJwt(appId, privateKey.replaceAll("\\n", "\n"));
  const response = await fetchWithoutRedirects(`https://api.github.com/app/installations/${installationId}/access_tokens`, { method: "POST", headers: githubHeaders(jwt), ...(repositoryId ? { body: JSON.stringify({repository_ids:[repositoryId]}) } : {}) });
  const body = await response.json() as { token?: string; message?: string };
  if (!response.ok || !body.token) throw new Error(body.message ?? `GitHub token request failed (${response.status})`);
  return body.token;
}

export const githubHeaders = (token: string): HeadersInit => ({ Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "User-Agent": "Factorize", "X-GitHub-Api-Version": "2022-11-28" });

/** Load every available page of a GitHub collection used by configuration UIs. */
export async function githubCollection<T>(url: string, token: string, fetcher: typeof fetch = fetch): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const separator = url.includes("?") ? "&" : "?";
    const response = await fetcher(`${url}${separator}per_page=100&page=${page}`, { headers: githubHeaders(token) });
    if (!response.ok) throw new Error(`GitHub collection could not be loaded (${response.status})`);
    const batch = await response.json() as T[];
    if (!Array.isArray(batch)) throw new Error("GitHub returned an invalid collection");
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

export async function signSetupState(value: { tenantId: string; userId: string; nonce: string; exp: number }, secret: string): Promise<string> {
  const body = json64(value);
  return `${body}.${(await hmac(body, secret)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
}

export async function readSetupState(state: string, secret: string): Promise<{ tenantId: string; userId: string; nonce: string; exp: number } | null> {
  const [body, signature] = state.split(".");
  if (!body || !signature) return null;
  const expected = (await hmac(body, secret)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  if (!constantTimeText(expected, signature)) return null;
  try {
    const padded = body.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((body.length + 3) % 4);
    const value = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), c => c.charCodeAt(0))));
    return value.exp > Math.floor(Date.now() / 1000) && value.tenantId && value.userId && value.nonce ? value : null;
  } catch { return null; }
}

export function constantTimeText(a: string, b: string): boolean {
  const left = encoder.encode(a), right = encoder.encode(b); let difference = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) difference |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return difference === 0;
}

export function normalizeRepository(repo: any): GitHubRepository {
  if (!Number.isSafeInteger(repo?.id) || !repo?.name || !repo?.full_name || !repo?.owner?.login) throw new Error("GitHub returned an invalid repository");
  return { id: repo.id, name: repo.name, fullName: repo.full_name, owner: repo.owner.login, private: Boolean(repo.private), defaultBranch: repo.default_branch };
}
