import * as React from "react";

const FRAME_SANDBOX =
  "allow-scripts allow-pointer-lock allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation";

interface SandboxedPreviewProps {
  body: string;
  lang: string;
  title?: string;
}

/**
 * Renders untrusted HTML blog drafts or ```html live blocks inside /blog-frame/preview
 * WITHOUT allow-same-origin so scripts run in an opaque origin and cannot access dashboard cookies or APIs.
 */
export function SandboxedPreview({ body, lang, title = "Blog Preview" }: SandboxedPreviewProps) {
  const iframeRef = React.useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = React.useState(320);
  const [nonce, setNonce] = React.useState(0);

  // Fresh frame per body update so scripts from previous drafts do not linger.
  React.useEffect(() => {
    setNonce((n) => n + 1);
  }, [body, lang]);

  React.useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const d = event.data as { type?: string; height?: number } | null;
      if (d?.type === "gizlet:frame-height" && typeof d.height === "number" && Number.isFinite(d.height)) {
        setHeight(Math.max(180, Math.min(20_000, Math.ceil(d.height) + 16)));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const handleLoad = () => {
    iframeRef.current?.contentWindow?.postMessage({ type: "gizlet:preview", lang, body }, "*");
  };

  return (
    <iframe
      key={nonce}
      ref={iframeRef}
      src="/blog-frame/preview"
      title={title}
      sandbox={FRAME_SANDBOX}
      allow="fullscreen; autoplay; gamepad"
      onLoad={handleLoad}
      style={{ height: `${height}px` }}
      className="w-full rounded-md border border-border bg-white"
    />
  );
}
