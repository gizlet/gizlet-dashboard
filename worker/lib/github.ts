import { importPKCS8, SignJWT } from "jose";
import type { Env } from "../env.ts";
import { isHostedKey, type RepoRef } from "./repo.ts";

/** Convert PKCS#1 RSA private key (GitHub App format) to PKCS#8 if needed, normalizing literal `\n`. */
function toPkcs8Pem(raw: string): string {
  const pem = raw.replace(/\\n/g, "\n").trim();
  if (pem.includes("BEGIN PRIVATE KEY")) return pem;
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const pkcs1 = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const len = (n: number): number[] => {
    if (n < 0x80) return [n];
    const bytes: number[] = [];
    for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
    return [0x80 | bytes.length, ...bytes];
  };
  const wrap = (tag: number, body: Uint8Array): Uint8Array => {
    const l = len(body.length);
    const out = new Uint8Array(1 + l.length + body.length);
    out[0] = tag;
    out.set(l, 1);
    out.set(body, 1 + l.length);
    return out;
  };
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const algId = new Uint8Array([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  const octet = wrap(0x04, pkcs1);
  const seqBody = new Uint8Array(version.length + algId.length + octet.length);
  seqBody.set(version, 0);
  seqBody.set(algId, version.length);
  seqBody.set(octet, version.length + algId.length);
  const pkcs8 = wrap(0x30, seqBody);
  const encoded = btoa(String.fromCharCode(...pkcs8)).replace(/.{1,64}/g, "$&\n");
  return `-----BEGIN PRIVATE KEY-----\n${encoded}-----END PRIVATE KEY-----`;
}

async function appJwt(env: Pick<Env, "GITHUB_APP_CLIENT_ID" | "GITHUB_APP_PRIVATE_KEY">): Promise<string | null> {
  if (!env.GITHUB_APP_CLIENT_ID || !env.GITHUB_APP_PRIVATE_KEY) return null;
  try {
    const key = await importPKCS8(toPkcs8Pem(env.GITHUB_APP_PRIVATE_KEY), "RS256");
    const now = Math.floor(Date.now() / 1000);
    return await new SignJWT({})
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(env.GITHUB_APP_CLIENT_ID)
      .setIssuedAt(now - 60)
      .setExpirationTime(now + 540)
      .sign(key);
  } catch {
    return null;
  }
}

async function installationToken(env: Pick<Env, "GITHUB_API" | "GITHUB_APP_CLIENT_ID" | "GITHUB_APP_PRIVATE_KEY">, owner: string, name: string): Promise<string | null> {
  const jwt = await appJwt(env);
  if (!jwt) return null;
  const headers = { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "user-agent": "gizlet-dashboard" };
  const inst = await fetch(`${env.GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`, { headers }).catch(() => null);
  if (!inst?.ok) return null;
  const data = (await inst.json().catch(() => null)) as { id?: number } | null;
  if (!data?.id) return null;
  const tok = await fetch(`${env.GITHUB_API}/app/installations/${data.id}/access_tokens`, { method: "POST", headers }).catch(() => null);
  if (!tok?.ok) return null;
  const body = (await tok.json().catch(() => null)) as { token?: string } | null;
  return body?.token ?? null;
}

/** Query GitHub for a repository's numeric id, using the Gizlet App token when installed, else public API. */
export async function repositoryIdAt(
  env: Pick<Env, "GITHUB_API" | "GITHUB_APP_CLIENT_ID" | "GITHUB_APP_PRIVATE_KEY">,
  ref: RepoRef,
): Promise<number | null | undefined> {
  if (isHostedKey(ref.key)) return null;
  const token = await installationToken(env, ref.owner, ref.name);
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "gizlet-dashboard",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  try {
    const res = await fetch(`${env.GITHUB_API}/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.name)}`, { headers });
    if (res.status === 404) return null;
    if (!res.ok) return undefined;
    const data = (await res.json()) as { id?: unknown };
    return typeof data.id === "number" && Number.isSafeInteger(data.id) ? data.id : undefined;
  } catch {
    return undefined;
  }
}
