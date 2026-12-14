export interface RepoRef {
  owner: string;
  name: string;
  key: string;
}

export const HOSTED_HOST = "gizlet.io";

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const HANDLE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export function repoRef(owner: string, name: string): RepoRef | null {
  const n = name.replace(/\.git$/i, "");
  if (!OWNER.test(owner) || !NAME.test(n) || n === "." || n === "..") return null;
  return { owner, name: n, key: `github.com/${owner}/${n}`.toLowerCase() };
}

export function slugOk(slug: string): boolean {
  return NAME.test(slug) && slug !== "." && slug !== "..";
}

export function hostedRef(owner: string, slug: string): RepoRef | null {
  if (!HANDLE.test(owner) || !slugOk(slug)) return null;
  const o = owner.toLowerCase();
  const s = slug.toLowerCase();
  return { owner: o, name: s, key: `${HOSTED_HOST}/${o}/${s}` };
}

export const isHostedKey = (key: string): boolean => key.startsWith(`${HOSTED_HOST}/`);

export function refOfKey(key: string): RepoRef | null {
  const [host, owner, name, ...rest] = key.split("/");
  if (rest.length || !owner || !name) return null;
  if (host === "github.com") return repoRef(owner, name);
  if (host === HOSTED_HOST) return hostedRef(owner, name);
  return null;
}

export function pagePath(key: string): string {
  return isHostedKey(key) ? `/${key.slice(HOSTED_HOST.length + 1)}` : `/${key}`;
}

export function parseRepoAddress(input: string, siteHosts: readonly string[] = []): RepoRef | null {
  let s = input.trim();
  if (!s) return null;
  s = s.replace(/^git\+/, "");
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/]([^/]+)\/([^/#?]+)/i.exec(s);
  if (ssh) return repoRef(ssh[1]!, ssh[2]!);
  s = s.replace(/^[a-z]+:\/\//i, "");
  const parts = s.split(/[?#]/)[0]!.split("/").filter(Boolean);
  const at = parts.findIndex((p) => /^(?:www\.)?github\.com$/i.test(p));
  if (at >= 0) {
    parts.splice(0, at + 1);
    if (parts.length < 2) return null;
    return repoRef(parts[0]!, parts[1]!);
  }
  const hosts = new Set([HOSTED_HOST, `www.${HOSTED_HOST}`, ...siteHosts.map((h) => h.toLowerCase())]);
  for (let i = parts.length - 3; i >= 0; i--) {
    if (!hosts.has(parts[i]!.toLowerCase())) continue;
    const r = hostedRef(parts[i + 1]!, parts[i + 2]!);
    if (r) return r;
  }
  if (parts.length !== 2 || parts[0]!.includes(".")) return null;
  return repoRef(parts[0]!, parts[1]!);
}
