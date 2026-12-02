import { appConfig, signingConfig } from "../../config/runtime";
import { serialize } from "hono/utils/cookie";
import type { Env } from "../../types";
import { tokenDigest } from "./auth";
import { requestCookie } from "./session";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const encoder = new TextEncoder();
export const ttlSeconds = 300;
export const token = () => binaryBase32(crypto.getRandomValues(new Uint8Array(32)));
export const codePattern = /^\d{6}$/;
export const recoveryPattern = /^[A-Z2-7]{26}$/;
export function binaryBase32(bytes: Uint8Array) {
  let value = 0, bits = 0, output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) output += alphabet[(value >> (bits -= 5)) & 31];
  }
  if (bits) output += alphabet[(value << (5 - bits)) & 31];
  return output;
}

function bytesFromBase32(value: string) {
  let buffer = 0, bits = 0;
  const bytes = new Uint8Array(Math.floor(value.length * 5 / 8));
  let i = 0;
  for (const character of value) {
    const digit = alphabet.indexOf(character);
    if (digit === -1) throw new Error("Invalid TOTP secret");
    buffer = (buffer << 5) | digit;
    bits += 5;
    if (bits >= 8) bytes[i++] = (buffer >> (bits -= 8)) & 255;
  }
  return bytes;
}

export async function totpAt(secret: string, counter: number) {
  const key = await crypto.subtle.importKey("raw", bytesFromBase32(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(counter));
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
  const offset = digest[digest.length - 1] & 15;
  const truncated = new DataView(digest.buffer).getUint32(offset) & 0x7fffffff;
  return (truncated % 1_000_000).toString().padStart(6, "0");
}

const counterNow = () => Math.floor(Date.now() / 30_000);
export async function matchingCounter(secret: string, code: string, lastCounter: number) {
  if (!codePattern.test(code)) return null;
  const now = counterNow();
  // Prefer the newest match if two adjacent windows happen to share digits.
  const counters = [now + 1, now, now - 1];
  const candidates = await Promise.all(counters.map(counter => totpAt(secret, counter)));
  return counters.find((counter, index) => counter > lastCounter && candidates[index] === code) ?? null;
}

export function totpKey(env: Env) {
  const value = signingConfig(env).totpKey?.trim();
  try {
    if (!value || atob(value).length !== 32 || (signingConfig(env).credentialKey && atob(signingConfig(env).credentialKey) === atob(value))) return null;
    return value;
  } catch { return null; }
}

const isHttps = (env: Env) => new URL(appConfig(env).origin).protocol === "https:";
const cookieName = (env: Env, purpose: string) => (isHttps(env) ? "__Host-" : "") + "factorize_totp_" + purpose;
export const cookie = (env: Env, purpose: string, value: string, maxAge: number) => serialize(cookieName(env, purpose), value, {
  httpOnly: true, secure: isHttps(env), sameSite: "Lax", path: "/", maxAge,
});
export const clearTotpLoginCookie = (env: Env) => cookie(env, "login", "", 0);
export const clearTotpEnrollCookie = (env: Env) => cookie(env, "enroll", "", 0);
export async function browserDigest(request: Request, env: Env, purpose: string) {
  const value = requestCookie(request, cookieName(env, purpose));
  return value && /^[A-Z2-7]{52}$/.test(value) ? tokenDigest("totp:" + purpose + ":" + value, signingConfig(env).sessionSecret) : null;
}
export const digestNew = (env: Env, purpose: string, value: string) => tokenDigest("totp:" + purpose + ":" + value, signingConfig(env).sessionSecret);
export async function recoveryDigest(userId: string, code: string) {
  // 128 random bits per code make an offline dictionary impractical without
  // tying recovery to the deployment encryption key or its rotation.
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode("totp-recovery:" + userId + ":" + code));
  return binaryBase32(new Uint8Array(bytes));
}
