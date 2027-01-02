// Sandboxed blog preview frame helper (loaded inside /blog-frame/preview with opaque origin).
(() => {
  const script = document.currentScript?.src ?? "";
  const editor = document.documentElement.dataset.preview;
  const siteOrigin = document.documentElement.dataset.site || "";
  const attr = (s) => String(s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

  if (editor !== undefined) {
    addEventListener("message", (event) => {
      const d = event.data;
      if (event.source !== parent || event.origin !== editor || !d || d.type !== "gizlet:preview" || typeof d.body !== "string") return;
      const lang = typeof d.lang === "string" && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(d.lang) ? d.lang : "en";
      let doc = /^\s*<(?:!doctype|html)(?=[\s>])/i.test(d.body)
        ? d.body
        : `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body { margin: 0; font-family: system-ui, -apple-system, sans-serif; }</style></head><body>${d.body}</body></html>`;
      if (/^https?:\/\/[^/\s]+$/.test(siteOrigin)) {
        // Rewrite root-relative resource element URLs (src/href/poster) to SITE_ORIGIN so
        // <script src>, <link href>, <img src>, <audio/video src> resolve cleanly without
        // emitting ACAO: * from dashboard.gizlet.io.
        doc = doc.replace(/(\b(?:src|href|poster)\s*=\s*)(["'])(\/assets\/blog\/posts\/)/gi, `$1$2${siteOrigin}$3`);
        const originJson = JSON.stringify(siteOrigin).replace(/</g, "\\u003c");
        const editorJson = JSON.stringify(editor).replace(/</g, "\\u003c");
        const shim = `<script>(function(){var s=${originJson},e=${editorJson},p="/assets/blog/posts/",f=window.fetch;if(f){window.fetch=function(i,n){if(typeof i==="string"&&i.indexOf(p)===0)i=s+i;else if(i instanceof URL&&i.origin===e&&i.pathname.indexOf(p)===0)i=s+i.pathname+i.search;else if(typeof Request!=="undefined"&&i instanceof Request){try{var u=new URL(i.url);if(u.origin===e&&u.pathname.indexOf(p)===0)i=new Request(s+u.pathname+u.search,i);}catch(x){}}return f.call(this,i,n);};}var X=window.XMLHttpRequest;if(X&&X.prototype&&X.prototype.open){var o=X.prototype.open;X.prototype.open=function(m,u){if(typeof u==="string"&&u.indexOf(p)===0)u=s+u;else if(u instanceof URL&&u.origin===e&&u.pathname.indexOf(p)===0)u=s+u.pathname+u.search;arguments[1]=u;return o.apply(this,arguments);};}})();<\/script>`;
        const headMatch = /<head\b[^>]*>/i.exec(doc) || /<html\b[^>]*>/i.exec(doc) || /<!doctype[^>]*>/i.exec(doc);
        if (headMatch) {
          const idx = headMatch.index + headMatch[0].length;
          doc = doc.slice(0, idx) + shim + doc.slice(idx);
        } else {
          doc = shim + doc;
        }
      }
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
