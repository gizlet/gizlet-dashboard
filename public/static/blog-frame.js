// Sandboxed blog preview frame helper (loaded inside /blog-frame/preview with opaque origin).
(() => {
  const script = document.currentScript?.src ?? "";
  const editor = document.documentElement.dataset.preview;
  const attr = (s) => String(s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

  if (editor !== undefined) {
    addEventListener("message", (event) => {
      const d = event.data;
      if (event.source !== parent || event.origin !== editor || !d || d.type !== "gizlet:preview" || typeof d.body !== "string") return;
      const lang = typeof d.lang === "string" && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(d.lang) ? d.lang : "en";
      const doc = /^\s*<(?:!doctype|html)(?=[\s>])/i.test(d.body)
        ? d.body
        : `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body { margin: 0; font-family: system-ui, -apple-system, sans-serif; }</style></head><body>${d.body}</body></html>`;
      const tag = `<script src="${attr(script)}"><\/script>`;
      let at = -1;
      for (const m of doc.matchAll(/<\/body\s*>/gi)) at = m.index;
      document.open();
      document.write(at < 0 ? doc + tag : doc.slice(0, at) + tag + doc.slice(at));
      document.close();
    });
    return;
  }

  const height = () => {
    const root = document.documentElement;
    return Math.ceil(Math.max(root.getBoundingClientRect().height, document.body?.scrollHeight ?? 0));
  };
  let last = -1;
  const send = (again) => {
    const h = height();
    if (h === last && !again) return;
    last = h;
    parent.postMessage({ type: "gizlet:frame-height", height: h }, "*");
  };
  const observer = new ResizeObserver(() => send(false));
  observer.observe(document.documentElement);
  const watchBody = () => document.body && observer.observe(document.body);
  watchBody();
  addEventListener("DOMContentLoaded", watchBody);
  addEventListener("load", () => send(false));
  addEventListener("message", (event) => {
    if (event.source === parent && event.data?.type === "gizlet:frame-height?") send(true);
  });
  send(true);
})();
