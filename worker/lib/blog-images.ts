import type { Env } from "../env.ts";

export const BLOG_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const BLOG_IMAGE_MAX_SIDE = 2400;
const QUALITY = 85;

export const BLOG_IMAGE_NAME = /^[a-f0-9]{32}\.(?:webp|gif)$/;
export const blogImageKey = (name: string) => `blog/images/${name}`;
export const blogImagePath = (name: string) => `/assets/blog/images/${name}`;

const isGif = (b: Uint8Array) => b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38;
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function storeBlogImage(
  env: Pick<Env, "BUCKET" | "IMAGES">,
  bytes: Uint8Array,
): Promise<{ name: string; path: string; type: string } | null> {
  let out: ArrayBuffer;
  let type: string;
  let ext: string;
  if (isGif(bytes)) {
    out = bytes.slice().buffer as ArrayBuffer;
    type = "image/gif";
    ext = "gif";
  } else {
    try {
      const result = await env.IMAGES.input(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream())
        .transform({ width: BLOG_IMAGE_MAX_SIDE, height: BLOG_IMAGE_MAX_SIDE, fit: "scale-down" })
        .output({ format: "image/webp", quality: QUALITY });
      out = await result.response().arrayBuffer();
    } catch (e) {
      console.warn("blog image rejected", e);
      return null;
    }
    type = "image/webp";
    ext = "webp";
  }
  const name = `${hex(await crypto.subtle.digest("SHA-256", out)).slice(0, 32)}.${ext}`;
  const key = blogImageKey(name);
  if (!(await env.BUCKET.head(key))) {
    await env.BUCKET.put(key, out, { httpMetadata: { contentType: type } });
  }
  return { name, path: blogImagePath(name), type };
}
