export const FRAME_SANDBOX =
  "allow-scripts allow-pointer-lock allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation";

export const FRAME_ALLOW = "fullscreen; autoplay; gamepad";
export const PREVIEW_FRAME = "/blog-frame/preview";

const attr = (s: string) => String(s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

export function frameHtml(src: string, title: string, live = 0): string {
  return `<iframe class="blog-frame" src="${attr(src)}" title="${attr(title)}" sandbox="${FRAME_SANDBOX}" allow="${FRAME_ALLOW}"${live ? ` data-live="${live}"` : ""}></iframe>`;
}

/** Strict sandboxed CSP without allow-same-origin, framed only by dashboardOrigin. */
export const frameCsp = (dashboardOrigin: string, siteOrigin?: string): string => {
  const extra = siteOrigin && siteOrigin !== dashboardOrigin ? ` ${siteOrigin}` : "";
  return (
    `sandbox ${FRAME_SANDBOX}; default-src ${dashboardOrigin}${extra} https: data: blob:; script-src ${dashboardOrigin}${extra} https: blob: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; ` +
    `style-src ${dashboardOrigin}${extra} https: 'unsafe-inline'; connect-src ${dashboardOrigin}${extra} https: wss: data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors ${dashboardOrigin}`
  );
};

export const isLiveFence = (line: string): boolean => /^html[ \t]+live$/.test(line.slice(3).trim());

export function liveBlocks(src: string): string[] {
  const lines = src.split(/\r\n?|\n/);
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.startsWith("```")) continue;
    const live = isLiveFence(lines[i]!);
    const code: string[] = [];
    while (++i < lines.length && !lines[i]!.startsWith("```")) code.push(lines[i]!);
    if (live) blocks.push(code.join("\n"));
  }
  return blocks;
}

export function previewPageHtml(dashboardOrigin: string, siteOrigin?: string): string {
  const script = `${dashboardOrigin}/static/blog-frame.js`;
  const siteAttr = siteOrigin ? ` data-site="${attr(siteOrigin)}"` : "";
  return `<!doctype html><html lang="en" data-preview="${attr(dashboardOrigin)}"${siteAttr}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Preview</title><style>body { margin: 0 }</style></head><body><script src="${attr(script)}"></script></body></html>`;
}
