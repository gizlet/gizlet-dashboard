import * as React from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Copy, ImagePlus, Paperclip, Pin, Plus, Trash2, Upload } from "lucide-react";
import {
  ApiError,
  apiDeletePostAsset,
  apiFetch,
  apiUploadImage,
  apiUploadPostAsset,
  type BlogPostAssetList,
} from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { formatBytes, formatRelative } from "@/lib/utils";
import { BlogEditorCodeMirror } from "@/components/BlogEditorCodeMirror";
import { SandboxedPreview } from "@/components/SandboxedPreview";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, NativeSelect } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";

const LOCALES = ["en", "zh-CN", "zh-TW", "ja"] as const;
type Locale = (typeof LOCALES)[number];
const CATEGORIES = ["news", "users", "developers", "agents"] as const;

function extractLiveBlocks(src: string): string[] {
  const lines = src.split(/\r\n?|\n/);
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.startsWith("```")) continue;
    const live = /^html[ \t]+live$/.test(line.slice(3).trim());
    const code: string[] = [];
    while (++i < lines.length && !lines[i]!.startsWith("```")) code.push(lines[i]!);
    if (live) blocks.push(code.join("\n"));
  }
  return blocks;
}

interface BlogPostSummary {
  id: number;
  slug: string;
  title: string;
  summary: string;
  source_locale: Locale;
  category: string;
  tags: string[];
  format: "markdown" | "html";
  locales?: Locale[];
  revision: number;
  state: "draft" | "published" | "changed";
  url: string | null;
  updated_at: string;
}

interface BlogPostFull extends BlogPostSummary {
  body: string;
  translations: Partial<Record<Locale, { title: string; summary: string; body: string }>>;
}

export function BlogPage({ dark }: { dark: boolean }) {
  const [params] = useSearchParams();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { locale: uiLocale, t, tEnum } = useI18n();

  const { data: listData, isLoading } = useQuery({
    queryKey: ["blog-posts"],
    queryFn: () => apiFetch<{ posts: BlogPostSummary[]; featured: number[] }>("/api/v1/blog/posts"),
  });

  const [selectedId, setSelectedId] = React.useState<number | "new" | null>(() => {
    const p = Number(params.get("post"));
    return Number.isSafeInteger(p) && p > 0 ? p : null;
  });
  const selectedIdRef = React.useRef<number | "new" | null>(selectedId);
  selectedIdRef.current = selectedId;

  React.useEffect(() => {
    if (selectedId === null && listData?.posts.length) {
      setSelectedId(listData.posts[0]!.id);
    }
  }, [listData, selectedId]);

  const { data: fullPost, refetch: refetchPost } = useQuery({
    queryKey: ["blog-post", selectedId],
    queryFn: () => apiFetch<BlogPostFull>(`/api/v1/blog/posts/${selectedId}`),
    enabled: typeof selectedId === "number",
  });

  const { data: assetsData } = useQuery({
    queryKey: ["blog-post-assets", selectedId],
    queryFn: () => apiFetch<BlogPostAssetList>(`/api/v1/blog/posts/${selectedId}/assets`),
    enabled: typeof selectedId === "number",
  });

  const [slug, setSlug] = React.useState("");
  const [category, setCategory] = React.useState("news");
  const [format, setFormat] = React.useState<"markdown" | "html">("markdown");
  const [tagsText, setTagsText] = React.useState("");
  const [sourceLocale, setSourceLocale] = React.useState<Locale>("en");
  const [activeLocale, setActiveLocale] = React.useState<Locale>("en");
  const [copies, setCopies] = React.useState<Record<Locale, { title: string; summary: string; body: string }>>({
    en: { title: "", summary: "", body: "" },
    "zh-CN": { title: "", summary: "", body: "" },
    "zh-TW": { title: "", summary: "", body: "" },
    ja: { title: "", summary: "", body: "" },
  });
  const [revision, setRevision] = React.useState(1);
  const [staleConflict, setStaleConflict] = React.useState(false);
  const [savedSnapshot, setSavedSnapshot] = React.useState("");
  const loadedKeyRef = React.useRef<string | null>(null);
  const [mode, setMode] = React.useState<"write" | "preview">("write");
  const [previewHtml, setPreviewHtml] = React.useState("");
  const previewContainerRef = React.useRef<HTMLDivElement | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const assetInputRef = React.useRef<HTMLInputElement | null>(null);
  const [uploadingAsset, setUploadingAsset] = React.useState(false);

  const snapshotOf = React.useCallback(
    (s: {
      slug: string;
      category: string;
      format: "markdown" | "html";
      tagsText: string;
      sourceLocale: Locale;
      copies: Record<Locale, { title: string; summary: string; body: string }>;
    }) => JSON.stringify(s),
    [],
  );

  const currentSnapshot = React.useMemo(
    () => snapshotOf({ slug, category, format, tagsText, sourceLocale, copies }),
    [snapshotOf, slug, category, format, tagsText, sourceLocale, copies],
  );
  const currentSnapshotRef = React.useRef(currentSnapshot);
  currentSnapshotRef.current = currentSnapshot;
  const isDirty = selectedId !== null && currentSnapshot !== savedSnapshot;

  const hydrateFromPost = React.useCallback(
    (post: BlogPostFull) => {
      const nextTags = post.tags.join(", ");
      const nextCopies: Record<Locale, { title: string; summary: string; body: string }> = {
        en: { title: "", summary: "", body: "" },
        "zh-CN": { title: "", summary: "", body: "" },
        "zh-TW": { title: "", summary: "", body: "" },
        ja: { title: "", summary: "", body: "" },
      };
      nextCopies[post.source_locale] = { title: post.title, summary: post.summary, body: post.body };
      for (const loc of LOCALES) {
        if (loc !== post.source_locale && post.translations[loc]) {
          nextCopies[loc] = post.translations[loc]!;
        }
      }
      setSlug(post.slug);
      setCategory(post.category);
      setFormat(post.format);
      setTagsText(nextTags);
      setSourceLocale(post.source_locale);
      setActiveLocale(post.source_locale);
      setCopies(nextCopies);
      setRevision(post.revision);
      setStaleConflict(false);
      setSavedSnapshot(
        snapshotOf({
          slug: post.slug,
          category: post.category,
          format: post.format,
          tagsText: nextTags,
          sourceLocale: post.source_locale,
          copies: nextCopies,
        }),
      );
      loadedKeyRef.current = `${post.id}:${post.revision}`;
    },
    [snapshotOf],
  );

  React.useEffect(() => {
    if (selectedId === "new") {
      if (loadedKeyRef.current === "new") return;
      const blankCopies: Record<Locale, { title: string; summary: string; body: string }> = {
        en: { title: "", summary: "", body: "" },
        "zh-CN": { title: "", summary: "", body: "" },
        "zh-TW": { title: "", summary: "", body: "" },
        ja: { title: "", summary: "", body: "" },
      };
      setSlug("");
      setCategory("news");
      setFormat("markdown");
      setTagsText("");
      setSourceLocale("en");
      setActiveLocale("en");
      setCopies(blankCopies);
      setRevision(1);
      setStaleConflict(false);
      setMode("write");
      setSavedSnapshot(
        snapshotOf({
          slug: "",
          category: "news",
          format: "markdown",
          tagsText: "",
          sourceLocale: "en",
          copies: blankCopies,
        }),
      );
      loadedKeyRef.current = "new";
      return;
    }
    if (!fullPost || fullPost.id !== selectedId) return;
    const key = `${fullPost.id}:${fullPost.revision}`;
    if (loadedKeyRef.current === key) return;
    if (loadedKeyRef.current?.startsWith(`${fullPost.id}:`) && isDirty) return;
    hydrateFromPost(fullPost);
  }, [fullPost, selectedId, isDirty, hydrateFromPost, snapshotOf]);

  const currentCopy = copies[activeLocale];
  const updateCurrentCopy = (patch: Partial<{ title: string; summary: string; body: string }>) => {
    setCopies((prev) => ({ ...prev, [activeLocale]: { ...prev[activeLocale], ...patch } }));
  };

  React.useEffect(() => {
    if (mode !== "preview" || format !== "markdown") return;
    let cancelled = false;
    void apiFetch<{ html: string }>("/api/v1/blog/preview", {
      method: "POST",
      body: { body: currentCopy.body, locale: activeLocale },
    })
      .then((res) => {
        if (!cancelled) setPreviewHtml(res.html);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [mode, format, currentCopy.body, activeLocale]);

  React.useEffect(() => {
    if (mode !== "preview" || format !== "markdown" || !previewHtml) return;
    const container = previewContainerRef.current;
    if (!container) return;
    const blocks = extractLiveBlocks(currentCopy.body);
    const frames = Array.from(container.querySelectorAll<HTMLIFrameElement>("iframe[data-live]"));
    if (!frames.length) return;

    const cleanups: (() => void)[] = [];
    const frameMap = new Map<Window, HTMLIFrameElement>();

    for (const frame of frames) {
      const idx = Number(frame.dataset.live) - 1;
      const body = blocks[idx];
      if (body === undefined) continue;
      const send = () => {
        if (frame.contentWindow) {
          frameMap.set(frame.contentWindow, frame);
          frame.contentWindow.postMessage({ type: "gizlet:preview", lang: activeLocale, body }, "*");
        }
      };
      frame.addEventListener("load", send);
      cleanups.push(() => frame.removeEventListener("load", send));
      send();
    }

    const onMessage = (event: MessageEvent) => {
      const frame = event.source ? frameMap.get(event.source as Window) : undefined;
      if (!frame) return;
      const d = event.data as { type?: string; height?: number } | null;
      if (d?.type === "gizlet:frame-height" && typeof d.height === "number" && Number.isFinite(d.height)) {
        frame.style.height = `${Math.max(160, Math.min(20_000, Math.ceil(d.height) + 16))}px`;
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      for (const fn of cleanups) fn();
    };
  }, [mode, format, previewHtml, currentCopy.body, activeLocale]);

  const buildPayload = () => {
    const src = copies[sourceLocale];
    const translations: Partial<Record<Locale, { title: string; summary: string; body: string }>> = {};
    for (const loc of LOCALES) {
      if (loc === sourceLocale) continue;
      if (copies[loc].title.trim()) {
        translations[loc] = copies[loc];
      }
    }
    return {
      slug: slug.trim(),
      title: src.title,
      summary: src.summary,
      body: src.body,
      source_locale: sourceLocale,
      translations,
      category,
      format,
      tags: tagsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    };
  };

  const snapshotForPost = React.useCallback(
    (post: BlogPostFull) => {
      const nextTags = post.tags.join(", ");
      const nextCopies: Record<Locale, { title: string; summary: string; body: string }> = {
        en: { title: "", summary: "", body: "" },
        "zh-CN": { title: "", summary: "", body: "" },
        "zh-TW": { title: "", summary: "", body: "" },
        ja: { title: "", summary: "", body: "" },
      };
      nextCopies[post.source_locale] = { title: post.title, summary: post.summary, body: post.body };
      for (const loc of LOCALES) {
        if (loc !== post.source_locale && post.translations[loc]) {
          nextCopies[loc] = post.translations[loc]!;
        }
      }
      return snapshotOf({
        slug: post.slug,
        category: post.category,
        format: post.format,
        tagsText: nextTags,
        sourceLocale: post.source_locale,
        copies: nextCopies,
      });
    },
    [snapshotOf],
  );

  const applyServerResultPreservingPendingEdits = React.useCallback(
    (serverPost: BlogPostFull, submittedSnapshot: string, submittedTargetId: number | "new" | null) => {
      if (selectedIdRef.current !== submittedTargetId) return;
      setSelectedId(serverPost.id);
      if (currentSnapshotRef.current === submittedSnapshot) {
        hydrateFromPost(serverPost);
      } else {
        setRevision(serverPost.revision);
        setStaleConflict(false);
        setSavedSnapshot(snapshotForPost(serverPost));
        loadedKeyRef.current = `${serverPost.id}:${serverPost.revision}`;
      }
    },
    [hydrateFromPost, snapshotForPost],
  );

  const saveMut = useMutation({
    mutationFn: async ({
      submittedSnapshot,
      submittedTargetId,
    }: {
      submittedSnapshot: string;
      submittedTargetId: number | "new" | null;
    }) => {
      const payload = buildPayload();
      const saved =
        submittedTargetId === "new"
          ? await apiFetch<BlogPostFull>("/api/v1/blog/posts", { method: "POST", body: payload })
          : await apiFetch<BlogPostFull>(`/api/v1/blog/posts/${submittedTargetId}`, {
              method: "PUT",
              body: { ...payload, revision },
            });
      return { saved, submittedSnapshot, submittedTargetId };
    },
    onSuccess: ({ saved, submittedSnapshot, submittedTargetId }) => {
      applyServerResultPreservingPendingEdits(saved, submittedSnapshot, submittedTargetId);
      toast(t("blog.toast.saved", { n: saved.revision }));
      void qc.invalidateQueries({ queryKey: ["blog-posts"] });
      void qc.invalidateQueries({ queryKey: ["blog-post", saved.id] });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409 && err.code === "stale") {
        setStaleConflict(true);
      }
      toast(err instanceof Error ? err.message : t("blog.toast.saveFailed"), "error");
    },
  });

  const publishMut = useMutation({
    mutationFn: async ({
      submittedSnapshot,
      submittedTargetId,
    }: {
      submittedSnapshot: string;
      submittedTargetId: number | "new" | null;
    }) => {
      let postId = submittedTargetId;
      let rev = revision;
      if (postId === "new") {
        const created = await apiFetch<BlogPostFull>("/api/v1/blog/posts", {
          method: "POST",
          body: buildPayload(),
        });
        postId = created.id;
        rev = created.revision;
      } else if (isDirty && typeof postId === "number") {
        const saved = await apiFetch<BlogPostFull>(`/api/v1/blog/posts/${postId}`, {
          method: "PUT",
          body: { ...buildPayload(), revision: rev },
        });
        rev = saved.revision;
      }
      if (typeof postId !== "number") throw new Error(t("blog.toast.selectToPublish"));
      const pub = await apiFetch<BlogPostFull>(`/api/v1/blog/posts/${postId}/publish`, {
        method: "POST",
        body: { revision: rev },
      });
      return { pub, submittedSnapshot, submittedTargetId };
    },
    onSuccess: ({ pub, submittedSnapshot, submittedTargetId }) => {
      applyServerResultPreservingPendingEdits(pub, submittedSnapshot, submittedTargetId);
      toast(t("blog.toast.published", { slug: pub.slug }));
      void qc.invalidateQueries({ queryKey: ["blog-posts"] });
      void qc.invalidateQueries({ queryKey: ["blog-post", pub.id] });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409 && err.code === "stale") setStaleConflict(true);
      toast(err instanceof Error ? err.message : t("blog.toast.publishFailed"), "error");
    },
  });

  const withdrawMut = useMutation({
    mutationFn: () => apiFetch<BlogPostFull>(`/api/v1/blog/posts/${selectedId}/withdraw`, { method: "POST" }),
    onSuccess: (res) => {
      toast(t("blog.toast.withdrew", { slug: res.slug }));
      void qc.invalidateQueries({ queryKey: ["blog-posts"] });
      void qc.invalidateQueries({ queryKey: ["blog-post", res.id] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("blog.toast.withdrawFailed"), "error"),
  });

  const deleteMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/blog/posts/${selectedId}`, { method: "DELETE" }),
    onSuccess: () => {
      toast(t("blog.toast.deleted"));
      setSelectedId(null);
      void qc.invalidateQueries({ queryKey: ["blog-posts"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("blog.toast.deleteFailed"), "error"),
  });

  const featuredMut = useMutation({
    mutationFn: (ids: number[]) => apiFetch<{ featured: number[] }>("/api/v1/blog/featured", { method: "PUT", body: { featured: ids } }),
    onSuccess: () => {
      toast(t("blog.toast.pinsUpdated"));
      void qc.invalidateQueries({ queryKey: ["blog-posts"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("blog.toast.pinsFailed"), "error"),
  });

  const featuredIds = listData?.featured ?? [];
  const posts = listData?.posts ?? [];
  const isPinned = typeof selectedId === "number" && featuredIds.includes(selectedId);

  const togglePin = (id: number) => {
    const next = featuredIds.includes(id) ? featuredIds.filter((x) => x !== id) : [...featuredIds, id];
    featuredMut.mutate(next);
  };

  const movePin = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= featuredIds.length) return;
    const next = [...featuredIds];
    [next[idx], next[target]] = [next[target]!, next[idx]!];
    featuredMut.mutate(next);
  };

  const deleteAssetMut = useMutation({
    mutationFn: ({ postId, name }: { postId: number; name: string }) => apiDeletePostAsset(postId, name),
    onSuccess: (res, { postId }) => {
      toast(t("blog.assets.deleted", { name: res.deleted, bytes: formatBytes(res.freed_bytes) }));
      void qc.invalidateQueries({ queryKey: ["blog-post-assets", postId] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("blog.assets.deleteFailed"), "error"),
  });

  const handleAssetFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || typeof selectedId !== "number") return;
    setUploadingAsset(true);
    try {
      const res = await apiUploadPostAsset(selectedId, file.name, file);
      toast(t("blog.assets.uploaded", { path: res.asset.path }));
      void qc.invalidateQueries({ queryKey: ["blog-post-assets", selectedId] });
    } catch (err) {
      toast(err instanceof Error ? err.message : t("blog.assets.uploadFailed"), "error");
    } finally {
      setUploadingAsset(false);
    }
  };

  const handleImageFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const res = await apiUploadImage(file);
      const snippet = format === "html" ? `<img src="${res.path}" alt="" loading="lazy">` : `\n![](${res.path})\n`;
      updateCurrentCopy({ body: currentCopy.body + snippet });
      toast(t("blog.toast.uploaded", { path: res.path }));
    } catch (err) {
      toast(err instanceof Error ? err.message : t("blog.toast.uploadFailed"), "error");
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1 className="text-lg font-bold leading-snug tracking-tight">{t("blog.title")}</h1>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("blog.subtitlePrefix")}
            <code>en / zh-CN / zh-TW / ja</code>
            {t("blog.subtitleSuffix")}
          </p>
        </div>
        <Button variant="default" className="shrink-0" onClick={() => setSelectedId("new")}>
          <Plus className="h-3.5 w-3.5" />
          {t("blog.newPost")}
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[296px_minmax(0,1fr)]">
        {/* Left Sidebar: Pinned + All Posts */}
        <div className="flex flex-col gap-4">
          <Card className="overflow-hidden">
            <CardHeader>
              <CardTitle>{t("blog.pinnedOverview", { n: featuredIds.length })}</CardTitle>
            </CardHeader>
            <div className="divide-y divide-border">
              {featuredIds.length === 0 ? (
                <div className="px-4 py-5 text-center text-xs text-muted-foreground">{t("blog.noPinned")}</div>
              ) : (
                featuredIds.map((pid, idx) => {
                  const p = posts.find((x) => x.id === pid);
                  return (
                    <div key={pid} className="flex items-center justify-between gap-2 px-4 py-2 text-xs">
                      <span className="min-w-0 truncate font-medium">{p?.title ?? `#${pid}`}</span>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7"
                          disabled={idx === 0}
                          onClick={() => movePin(idx, -1)}
                        >
                          <ArrowUp className="h-3 w-3" />
                        </Button>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7"
                          disabled={idx === featuredIds.length - 1}
                          onClick={() => movePin(idx, 1)}
                        >
                          <ArrowDown className="h-3 w-3" />
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => togglePin(pid)}>
                          {t("blog.unpin")}
                        </Button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </Card>

          <Card className="overflow-hidden">
            <CardHeader>
              <CardTitle>{t("blog.allPosts", { n: posts.length })}</CardTitle>
            </CardHeader>
            <div className="max-h-[540px] divide-y divide-border overflow-y-auto">
              {isLoading ? (
                <div className="px-4 py-6 text-center text-xs text-muted-foreground">{t("blog.loadingPosts")}</div>
              ) : (
                posts.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setSelectedId(p.id)}
                    className={`flex w-full cursor-pointer flex-col gap-1 px-4 py-3 text-left text-xs transition-colors hover:bg-muted/60 ${
                      selectedId === p.id ? "bg-accent" : ""
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate font-semibold">{p.title}</span>
                      <Badge
                        variant={p.state === "published" ? "success" : p.state === "changed" ? "warning" : "info"}
                        className="shrink-0"
                      >
                        {tEnum("blogState", p.state)}
                      </Badge>
                    </div>
                    <div className="flex items-center justify-between gap-2 font-mono text-[10.5px] text-muted-foreground">
                      <span className="min-w-0 truncate">
                        {tEnum("blogCat", p.category)} · /blog/{p.slug}
                      </span>
                      <span className="shrink-0">{formatRelative(p.updated_at, uiLocale)}</span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </Card>
        </div>

        {/* Right Workspace: Editor + Static Assets */}
        <div className="flex min-w-0 flex-col gap-4">
        <Card className="min-w-0">
          <CardHeader>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="truncate">
                  {selectedId === "new" ? t("blog.newBlogPost") : fullPost?.title ?? t("blog.selectPost")}
                </CardTitle>
                {typeof selectedId === "number" && (
                  <Badge className="shrink-0 font-mono">{t("blog.revBadge", { n: revision })}</Badge>
                )}
                {isDirty && (
                  <Badge variant="warning" className="shrink-0">
                    {t("blog.unsavedBadge")}
                  </Badge>
                )}
              </div>
              <CardDescription className="truncate font-mono">
                {slug ? `https://gizlet.io/blog/${slug}` : t("blog.unsavedDraft")} · {format}
              </CardDescription>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {typeof selectedId === "number" && (
                <Button size="sm" variant="outline" onClick={() => togglePin(selectedId)}>
                  <Pin className="h-3 w-3" />
                  {isPinned ? t("blog.pinned") : t("blog.pin")}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={saveMut.isPending}
                onClick={() => saveMut.mutate({ submittedSnapshot: currentSnapshot, submittedTargetId: selectedId })}
              >
                {t("blog.saveDraft")}
              </Button>
              {selectedId !== null && (
                <Button
                  size="sm"
                  variant="default"
                  disabled={publishMut.isPending || saveMut.isPending}
                  onClick={() => publishMut.mutate({ submittedSnapshot: currentSnapshot, submittedTargetId: selectedId })}
                >
                  {isDirty || selectedId === "new" ? t("blog.saveAndPublish") : t("blog.publishRev", { n: revision })}
                </Button>
              )}
              {typeof selectedId === "number" && (
                <>
                  {fullPost?.state !== "draft" && (
                    <Button size="sm" variant="outline" disabled={withdrawMut.isPending} onClick={() => withdrawMut.mutate()}>
                      {t("blog.withdraw")}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={deleteMut.isPending}
                    onClick={() => deleteMut.mutate()}
                    aria-label={t("common.delete")}
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </>
              )}
            </div>
          </CardHeader>

          <CardContent className="flex flex-col gap-3.5">
            {staleConflict && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
                <span>{t("blog.staleConflict")}</span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    loadedKeyRef.current = null;
                    void refetchPost().then((res) => {
                      if (res.data) hydrateFromPost(res.data);
                    });
                  }}
                >
                  {t("blog.reloadLatest")}
                </Button>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-4">
              <div className="flex min-w-0 flex-col gap-1.5">
                <label className="text-[11px] font-medium text-muted-foreground">{t("blog.field.slug")}</label>
                <Input value={slug} onChange={(e) => setSlug(e.target.value)} className="font-mono" placeholder="my-post-slug" />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <label className="text-[11px] font-medium text-muted-foreground">{t("blog.field.category")}</label>
                <NativeSelect value={category} onChange={(e) => setCategory(e.target.value)} className="w-full">
                  {CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {tEnum("blogCat", cat)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <label className="text-[11px] font-medium text-muted-foreground">{t("blog.field.format")}</label>
                <NativeSelect
                  value={format}
                  onChange={(e) => setFormat(e.target.value as "markdown" | "html")}
                  className="w-full"
                >
                  <option value="markdown">{t("blog.field.formatMarkdown")}</option>
                  <option value="html">{t("blog.field.formatHtml")}</option>
                </NativeSelect>
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <label className="text-[11px] font-medium text-muted-foreground">{t("blog.field.sourceLocale")}</label>
                <NativeSelect
                  value={sourceLocale}
                  onChange={(e) => setSourceLocale(e.target.value as Locale)}
                  className="w-full"
                >
                  {LOCALES.map((loc) => (
                    <option key={loc} value={loc}>
                      {loc}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[11px] font-medium text-muted-foreground">{t("blog.field.tags")}</label>
              <Input value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="os, release, raylib" />
            </div>

            {/* Locale + Write/Preview switcher */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-border pt-3.5">
              <div className="inline-flex max-w-full overflow-x-auto rounded-md border border-border bg-muted p-0.5">
                {LOCALES.map((loc) => {
                  const filled = Boolean(copies[loc].title.trim());
                  return (
                    <button
                      key={loc}
                      type="button"
                      onClick={() => setActiveLocale(loc)}
                      className={`h-7 cursor-pointer whitespace-nowrap rounded-sm px-2.5 text-xs font-medium transition-colors ${
                        activeLocale === loc
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {loc} {filled ? "✓" : "·"}
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={handleImageFile} />
                <Button variant="outline" onClick={() => fileInputRef.current?.click()}>
                  <ImagePlus className="h-3.5 w-3.5" />
                  {t("blog.uploadImage")}
                </Button>
                <div className="inline-flex h-8 items-center rounded-md border border-border bg-muted p-0.5">
                  <button
                    type="button"
                    onClick={() => setMode("write")}
                    className={`h-full cursor-pointer whitespace-nowrap rounded-sm px-2.5 text-xs font-medium transition-colors ${
                      mode === "write" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {t("blog.mode.write")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode("preview")}
                    className={`h-full cursor-pointer whitespace-nowrap rounded-sm px-2.5 text-xs font-medium transition-colors ${
                      mode === "preview" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {t("blog.mode.preview")}
                  </button>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Input
                value={currentCopy.title}
                onChange={(e) => updateCurrentCopy({ title: e.target.value })}
                placeholder={t("blog.placeholder.title", { locale: activeLocale })}
              />
              <Input
                value={currentCopy.summary}
                onChange={(e) => updateCurrentCopy({ summary: e.target.value })}
                placeholder={t("blog.placeholder.summary", { locale: activeLocale })}
              />
            </div>

            {mode === "write" ? (
              <BlogEditorCodeMirror
                value={currentCopy.body}
                format={format}
                dark={dark}
                onChange={(next) => updateCurrentCopy({ body: next })}
                onImageUploaded={(p) => toast(t("blog.toast.uploaded", { path: p }))}
                onError={(m) => toast(m, "error")}
              />
            ) : format === "html" ? (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <Badge variant="info">{t("blog.previewBadge")}</Badge>
                  <span className="font-mono">/blog-frame/preview</span>
                </div>
                <SandboxedPreview
                  body={currentCopy.body}
                  lang={activeLocale}
                  title={currentCopy.title || t("blog.previewTitle")}
                />
              </div>
            ) : (
              <div
                ref={previewContainerRef}
                className="blog-prose min-h-[260px] rounded-md border border-border bg-sidebar p-5 text-sm"
                dangerouslySetInnerHTML={{ __html: previewHtml }}
              />
            )}
          </CardContent>
        </Card>

        {typeof selectedId === "number" && (
          <Card className="min-w-0">
            <CardHeader>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <CardTitle className="flex items-center gap-1.5">
                    <Paperclip className="h-3.5 w-3.5 text-muted-foreground" />
                    {t("blog.assets.title")}
                  </CardTitle>
                  {assetsData && (
                    <Badge className="font-mono">
                      {t("blog.assets.quota", {
                        used: formatBytes(assetsData.used_bytes),
                        limit: formatBytes(assetsData.limit_bytes),
                        count: assetsData.active_count,
                        max: assetsData.max_active_count,
                      })}
                    </Badge>
                  )}
                </div>
                <CardDescription>{t("blog.assets.desc", { id: selectedId })}</CardDescription>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <input ref={assetInputRef} type="file" className="hidden" onChange={handleAssetFile} />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={uploadingAsset}
                  onClick={() => assetInputRef.current?.click()}
                >
                  <Upload className="h-3.5 w-3.5" />
                  {t("blog.assets.upload")}
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {assetsData && (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full transition-all ${
                      assetsData.used_bytes / assetsData.limit_bytes >= 0.8 ? "bg-amber-500" : "bg-primary"
                    }`}
                    style={{
                      width: `${Math.min(100, Math.round((assetsData.used_bytes / assetsData.limit_bytes) * 100))}%`,
                    }}
                  />
                </div>
              )}
              {!assetsData || assetsData.assets.length === 0 ? (
                <div className="py-2 text-xs text-muted-foreground">{t("blog.assets.empty")}</div>
              ) : (
                <div className="divide-y divide-border rounded-md border border-border">
                  {assetsData.assets.map((asset) => (
                    <div key={asset.name} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono font-medium">{asset.name}</div>
                        <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                          {asset.path} · {formatBytes(asset.size_bytes)} · {asset.content_type}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            void navigator.clipboard.writeText(asset.path).then(() => {
                              toast(t("blog.assets.copied", { path: asset.path }));
                            });
                          }}
                        >
                          <Copy className="h-3 w-3" />
                          {t("blog.assets.copyPath")}
                        </Button>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7 text-destructive hover:text-destructive"
                          disabled={deleteAssetMut.isPending}
                          aria-label={t("common.delete")}
                          onClick={() => deleteAssetMut.mutate({ postId: selectedId, name: asset.name })}
                        >
                          <Trash2 className="h-3 w-3" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        )}
        </div>
      </div>
    </div>
  );
}
