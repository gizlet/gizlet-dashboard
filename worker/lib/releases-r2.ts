import type { Env } from "../env.ts";

const OS_TAG = /^v(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}$/;
const OS_DEV_TAG = /^v(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}-dev\.(?:0|[1-9][0-9]{0,8})$/;

function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const clean = v.replace(/^v/, "");
    const [core = "0.0.0", pre = ""] = clean.split("-", 2);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    const dev = /^dev\.(\d+)$/.exec(pre)?.[1];
    return { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, isPre: Boolean(pre), dev: dev ? Number(dev) : -1, pre };
  };
  const x = parse(a);
  const y = parse(b);
  if (x.major !== y.major) return x.major - y.major;
  if (x.minor !== y.minor) return x.minor - y.minor;
  if (x.patch !== y.patch) return x.patch - y.patch;
  if (x.isPre !== y.isPre) return x.isPre ? -1 : 1;
  if (x.dev !== y.dev) return x.dev - y.dev;
  return x.pre.localeCompare(y.pre);
}

export interface PlatformReleaseSummary {
  os: {
    stable: { tag: string; uploaded_at: string | null; signed: boolean } | null;
    dev: { tag: string; uploaded_at: string | null; signed: boolean } | null;
  };
  macos: { tag: string; uploaded_at: string | null; signed: boolean } | null;
  windows: { version: string; uploaded_at: string | null } | null;
}

export async function readPlatformReleases(bucket: Env["BUCKET"]): Promise<PlatformReleaseSummary> {
  const stableTags: string[] = [];
  const devTags: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: "releases/", delimiter: "/", cursor });
    for (const prefix of page.delimitedPrefixes) {
      const tag = prefix.slice("releases/".length, -1);
      if (OS_TAG.test(tag)) stableTags.push(tag);
      else if (OS_DEV_TAG.test(tag)) devTags.push(tag);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  stableTags.sort((a, b) => compareSemver(b, a));
  devTags.sort((a, b) => compareSemver(b, a));

  const findLatestOs = async (tags: string[]) => {
    for (const tag of tags.slice(0, 10)) {
      const head = await bucket.head(`releases/${tag}/manifest.json`);
      if (head) {
        const sig = await bucket.head(`releases/${tag}/manifest.json.sig`);
        return { tag, uploaded_at: head.uploaded?.toISOString() ?? null, signed: Boolean(sig) };
      }
    }
    return null;
  };

  const readMacos = async () => {
    const obj = await bucket.get("macos/latest.json");
    if (!obj) return null;
    try {
      const env = (await obj.json()) as { manifest?: string; signature?: string };
      if (typeof env.manifest !== "string") return null;
      const manifest = JSON.parse(env.manifest) as { tag?: string };
      if (typeof manifest.tag !== "string") return null;
      return { tag: manifest.tag, uploaded_at: obj.uploaded?.toISOString() ?? null, signed: Boolean(env.signature) };
    } catch {
      return null;
    }
  };

  const readWindows = async () => {
    const obj = await bucket.get("windows/update.json");
    if (!obj) return null;
    try {
      const data = (await obj.json()) as { version?: string; tag?: string };
      const version = data.version ?? data.tag;
      if (typeof version !== "string") return null;
      return { version, uploaded_at: obj.uploaded?.toISOString() ?? null };
    } catch {
      return null;
    }
  };

  const [stable, dev, macos, windows] = await Promise.all([
    findLatestOs(stableTags),
    findLatestOs(devTags),
    readMacos(),
    readWindows(),
  ]);
  return { os: { stable, dev }, macos, windows };
}
