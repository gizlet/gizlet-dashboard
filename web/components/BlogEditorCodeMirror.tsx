import * as React from "react";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { html } from "@codemirror/lang-html";
import { oneDark } from "@codemirror/theme-one-dark";
import { apiUploadImage } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

interface BlogEditorCodeMirrorProps {
  value: string;
  format: "markdown" | "html";
  dark: boolean;
  onChange: (next: string) => void;
  onImageUploaded?: (path: string) => void;
  onError?: (msg: string) => void;
}

export function BlogEditorCodeMirror({
  value,
  format,
  dark,
  onChange,
  onImageUploaded,
  onError,
}: BlogEditorCodeMirrorProps) {
  const { t } = useI18n();
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const viewRef = React.useRef<EditorView | null>(null);
  const placeholderCompRef = React.useRef(new Compartment());
  const onChangeRef = React.useRef(onChange);
  const formatRef = React.useRef(format);
  const uploadErrRef = React.useRef(t("blog.toast.uploadFailed"));
  onChangeRef.current = onChange;
  formatRef.current = format;
  uploadErrRef.current = t("blog.toast.uploadFailed");

  const placeholderText = format === "html" ? t("blog.editor.placeholderHtml") : t("blog.editor.placeholderMd");

  const uploadAndInsert = React.useCallback(
    async (file: File, view: EditorView) => {
      if (!file.type.startsWith("image/")) return;
      try {
        const res = await apiUploadImage(file);
        const snippet =
          formatRef.current === "html"
            ? `<img src="${res.path}" alt="" loading="lazy">`
            : `![](${res.path})`;
        const { from, to } = view.state.selection.main;
        view.dispatch({
          changes: { from, to, insert: snippet },
          selection: { anchor: from + snippet.length },
        });
        onImageUploaded?.(res.path);
      } catch (err) {
        onError?.(err instanceof Error ? err.message : uploadErrRef.current);
      }
    },
    [onError, onImageUploaded],
  );

  React.useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const langExt = format === "html" ? html() : markdown();
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        langExt,
        ...(dark ? [oneDark] : []),
        placeholderCompRef.current.of(placeholder(placeholderText)),
        EditorView.lineWrapping,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
        EditorView.domEventHandlers({
          paste(event, view) {
            const files = Array.from(event.clipboardData?.files ?? []).filter((f) => f.type.startsWith("image/"));
            if (!files.length) return false;
            event.preventDefault();
            for (const f of files) void uploadAndInsert(f, view);
            return true;
          },
          drop(event, view) {
            const files = Array.from(event.dataTransfer?.files ?? []).filter((f) => f.type.startsWith("image/"));
            if (!files.length) return false;
            event.preventDefault();
            for (const f of files) void uploadAndInsert(f, view);
            return true;
          },
        }),
        EditorView.theme({
          "&": {
            minHeight: "340px",
            maxHeight: "560px",
            fontSize: "12.5px",
            fontFamily: "var(--font-mono)",
            backgroundColor: "var(--sidebar)",
            color: "var(--foreground)",
          },
          ".cm-scroller": { overflow: "auto", lineHeight: "1.65" },
          ".cm-content": { padding: "10px 6px" },
          ".cm-gutters": {
            backgroundColor: "var(--sidebar)",
            borderRight: "1px solid var(--border)",
            color: "var(--muted-foreground)",
            paddingRight: "4px",
          },
        }),
      ],
    });

    const view = new EditorView({ state, parent: el });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Rebuild editor when format or dark mode changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [format, dark]);

  // Dynamically reconfigure placeholder on UI locale change without resetting undo history
  React.useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: placeholderCompRef.current.reconfigure(placeholder(placeholderText)),
    });
  }, [placeholderText]);

  // Sync external value changes (switching post or locale)
  React.useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
    }
  }, [value]);

  return <div ref={hostRef} className="overflow-hidden rounded-md border border-input" />;
}
