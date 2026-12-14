import { frameHtml, isLiveFence } from "./frames.ts";

const escape = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

export type CalloutKind = "note" | "tip" | "important" | "warning" | "ai" | "you";

export interface PostCard {
  title: string;
  locale: string;
  category: string;
  section: string;
}

export interface MarkdownOptions {
  blog?: boolean;
  callouts?: Record<CalloutKind, string>;
  cards?: ReadonlyMap<string, PostCard>;
  frames?: { src: (n: number) => string; title: string; preview?: boolean };
}

const CALLOUTS: Record<CalloutKind, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  ai: "Done by AI",
  you: "You say",
};
const CALLOUT = /^\[!(note|tip|important|warning|ai|you)\](-?)(?:\s+(\S[\s\S]*))?$/i;

const KEYS: [RegExp, string][] = [
  [/^[ABXY]$/, "face"],
  [/^[LR][123]$/, "shoulder"],
  [/^(?:START|SELECT|HOME|FN|MENU)$/, "pill"],
  [/^[↑↓←→]$/, "dir"],
  [/^(?:Enter|Return|Esc|Space|Tab|Backspace|Delete|Shift|Ctrl|Alt|Cmd|Option|⌘|⌥|F(?:[1-9]|1[0-2])|[A-Z0-9])$/, "key"],
];
const keyCap = (name: string) => {
  const kind = KEYS.find(([re]) => re.test(name))?.[1];
  return kind ? `<kbd class="key key-${kind}">${name}</kbd>` : null;
};

const CARD = /^\[([^[\]\n]{1,200})\]\((?:https:\/\/gizlet\.io)?\/blog\/([a-z0-9]+(?:-[a-z0-9]+)*)\)$/;

export function linkedPosts(src: string): string[] {
  const slugs = src
    .split(/\r?\n/)
    .map((line) => CARD.exec(line.trim())?.[2])
    .filter((slug): slug is string => !!slug);
  return [...new Set(slugs)].slice(0, 50);
}

const MENU_NAME_MAX = 24;
const TERM = /^\*\*([^*]+)\*\*\s+[—–]\s+(\S.*)$/;
const IMAGE = /!\[([^[\]\n]{0,200})\]\((https:\/\/[^)\s]{1,500}|\/[^/)\s][^)\s]{0,499})(?:\s+&#34;((?:(?!&#34;)[^\n]){0,200})&#34;)?\)/g;
const ONLY_IMAGE = new RegExp(`^${IMAGE.source}$`);
const img = (src: string, alt: string, title?: string) =>
  `<img src="${src}" alt="${alt}" loading="lazy" decoding="async"${title ? ` title="${title}"` : ""}>`;

function inline(text: string, { blog = false }: MarkdownOptions = {}): string {
  const codes: string[] = [];
  const tags: string[] = [];
  const hold = (tag: string) => `\u0001${tags.push(tag) - 1}\u0001`;
  let s = escape(text.replace(/[\u0000\u0001]/g, "")).replace(/`([^`]+)`/g, (_, c: string) => `\u0000${codes.push(c) - 1}\u0000`);
  if (blog) {
    s = s.replace(/\[\[([^[\]\n]{1,12})\]\]/g, (match: string, name: string) => {
      const cap = keyCap(name);
      return cap ? hold(cap) : match;
    });
    s = s.replace(IMAGE, (_, alt: string, src: string, title?: string) => hold(img(src, alt, title)));
  }
  s = s
    .replace(/\[([^[\]\n]{1,200})\]\((https?:\/\/[^)\s]{1,500}|\/(?![\/\\])[^)\s\\]{0,499})\)/g, (match: string, label: string, href: string) =>
      href.startsWith("/") && !blog ? match : `${hold(`<a href="${href}" rel="nofollow noopener">`)}${label}${hold("</a>")}`,
    )
    .replace(/\*\*([^*]+)\*\*/g, (_, bold: string) => {
      const linked = /\u0001(\d+)\u0001/.test(bold) && [...bold.matchAll(/\u0001(\d+)\u0001/g)].some(([, i]) => tags[Number(i)]!.startsWith("<a"));
      const names = blog && !linked && bold.includes("→") ? bold.split("→").map((name) => name.trim()) : [];
      if (names.length < 2 || names.some((name) => !name || name.length > MENU_NAME_MAX || name.includes("\u0000"))) return `<strong>${bold}</strong>`;
      return `${hold('<span class="menu-path">')}${names.map((name) => `<strong>${name.trim()}</strong>`).join(hold('<span class="menu-sep"> → </span>'))}${hold("</span>")}`;
    })
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_([^_\s][^_]*?)_(?!\w)/g, "$1<em>$2</em>");
  return s.replace(/\u0001(\d+)\u0001/g, (_, i: string) => tags[Number(i)]!).replace(/\u0000(\d+)\u0000/g, (_, i: string) => `<code>${codes[Number(i)]}</code>`);
}

function figure(para: string): string | null {
  const m = ONLY_IMAGE.exec(escape(para.replace(/[\u0000\u0001]/g, "")));
  if (!m) return null;
  const [, alt, src, title] = m;
  return `<figure>${img(src!, alt!)}${title ? `<figcaption>${inline(title.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))))}</figcaption>` : ""}</figure>`;
}

function paragraph(lines: string[], options: MarkdownOptions): string | null {
  if (!options.blog) return null;
  if (lines.length === 1) {
    const card = CARD.exec(lines[0]!);
    const post = card && options.cards?.get(card[2]!);
    if (post) {
      return `<p class="post-card"><a href="/blog/${card[2]}"><span class="post-card-section">${escape(post.section)}</span>` +
        `<span class="post-card-title" lang="${escape(post.locale)}">${escape(post.title)}</span></a></p>`;
    }
  }
  if (lines.length >= 2 && lines.length <= 4) {
    const figures = lines.map(figure);
    if (figures.every(Boolean)) return `<div class="gallery">${figures.join("")}</div>`;
  }
  return figure(lines.join(" "));
}

const cells = (line: string) =>
  line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
const isDelimiter = (line: string | undefined) => !!line && line.includes("|") && cells(line).every((cell) => /^:?-{3,}:?$/.test(cell));
const alignOf = (cell: string) => (cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "");
const FENCE_INFO = /^([A-Za-z0-9_+#.-]{1,32})(?:[ \t]+([A-Za-z0-9_./+#@-]{1,80}))?$/;
const fenceInfo = (line: string) => {
  const info = line.slice(3).trim();
  return info.length <= 120 ? FENCE_INFO.exec(info) : null;
};

const QUOTE_DEPTH = 4;

function render(src: string, options: MarkdownOptions, depth = 0): string {
  const span = (text: string) => inline(text, options);
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let list: { tag: "ul" | "ol"; items: string[] } | null = null;
  let live = 0;
  const flush = () => {
    if (para.length) out.push(paragraph(para, options) ?? `<p>${span(para.join(" "))}</p>`);
    para = [];
    if (list) {
      const terms = options.blog && list.tag === "ul" && list.items.length >= 2 ? list.items.map((item) => TERM.exec(item)) : [];
      out.push(
        terms.length && terms.every(Boolean)
          ? `<dl class="terms">${terms.map((m) => `<div><dt>${span(m![1]!)}</dt><dd>${span(m![2]!)}</dd></div>`).join("")}</dl>`
          : `<${list.tag}>${list.items.map((i) => `<li>${span(i)}</li>`).join("")}</${list.tag}>`,
      );
    }
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^```/.test(line)) {
      flush();
      const frames = options.blog && depth === 0 && isLiveFence(line) ? options.frames : undefined;
      if (frames) {
        while (++i < lines.length && !/^```/.test(lines[i]!));
        live++;
        out.push(frameHtml(frames.src(live), frames.title, frames.preview ? live : 0));
        continue;
      }
      const info = options.blog ? fenceInfo(line) : null;
      const label = info?.[2] ?? info?.[1];
      const code: string[] = [];
      while (++i < lines.length && !/^```/.test(lines[i]!)) code.push(lines[i]!);
      out.push(`<pre${label ? ` data-label="${escape(label)}"` : ""}><code>${escape(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (options.blog && line.includes("|") && isDelimiter(lines[i + 1])) {
      flush();
      const head = cells(line);
      const aligns = cells(lines[++i]!).map(alignOf);
      const rows: string[][] = [];
      while (i + 1 < lines.length && lines[i + 1]!.includes("|") && lines[i + 1]!.trim()) rows.push(cells(lines[++i]!));
      const cell = (tag: string, text: string, c: number) => `<${tag}${aligns[c] ? ` class="align-${aligns[c]}"` : ""}>${span(text)}</${tag}>`;
      const row = (r: string[]) => {
        const shown = r.slice(0, head.length);
        const missing = head.length - shown.length;
        return `<tr>${shown.map((text, c) => cell("td", text, c)).join("")}${missing ? `<td colspan="${missing}"></td>` : ""}</tr>`;
      };
      out.push(
        `<div class="table-wrap" tabindex="0"><table><thead><tr>${head.map((h, c) => cell("th", h, c)).join("")}</tr></thead><tbody>${rows.map(row).join("")}</tbody></table></div>`,
      );
      continue;
    }
    if (options.blog && /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      out.push("<hr>");
      continue;
    }
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      const level = Math.min(6, h[1]!.length + 1);
      const label = h[2]!;
      const anchor = options.blog ? / \{#([a-z][a-z0-9-]{0,63})\}$/.exec(label) : null;
      out.push(`<h${level}>${span(anchor ? label.slice(0, anchor.index) : label)}</h${level}>`);
      continue;
    }
    const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      const tag = item[1] ? "ul" : "ol";
      if (para.length || (list && list.tag !== tag)) flush();
      list ??= { tag, items: [] };
      list.items.push(item[3]!);
      continue;
    }
    if (line.startsWith(">")) {
      flush();
      const unquote = (text: string) => text.replace(/^>[^\S\n]?/, "");
      const inner = [unquote(line)];
      while (i + 1 < lines.length && lines[i + 1]!.startsWith(">")) inner.push(unquote(lines[++i]!));
      const callout = options.blog ? CALLOUT.exec(inner[0]!.trim()) : null;
      const quoted = callout ? inner.slice(1) : inner;
      const body = depth < QUOTE_DEPTH ? render(quoted.join("\n"), options, depth + 1) : `<p>${span(quoted.join(" "))}</p>`;
      if (!callout) {
        out.push(`<blockquote>${body}</blockquote>`);
        continue;
      }
      const kind = callout[1]!.toLowerCase() as CalloutKind;
      const [, , folded, own] = callout;
      const title = own ? span(own) : escape((options.callouts ?? CALLOUTS)[kind]);
      out.push(
        folded
          ? `<details class="callout callout-${kind}"><summary class="callout-title">${title}</summary>${body}</details>`
          : `<aside class="callout callout-${kind}"><p class="callout-title">${title}</p>${body}</aside>`,
      );
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (list && /^\s+\S/.test(line)) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    if (list) flush();
    para.push(line.trim());
  }
  flush();
  return out.join("\n");
}

export function renderMarkdown(src: string, options: MarkdownOptions = {}): string {
  return render(src, options);
}
