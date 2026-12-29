import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Switch,
  Table,
  Td,
  Th,
} from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";

export interface PlatformItem {
  id: string;
  name: string;
  names: Record<string, string>;
  color: string;
  aliases: string[];
  folder_hints: string[];
  sort_order: number;
  enabled: boolean;
  system: boolean;
  gizlet_count: number;
  created_at: string;
  updated_at: string;
}

interface PlatformFormState {
  id: string;
  name: string;
  nameZhCn: string;
  nameZhTw: string;
  nameJa: string;
  color: string;
  aliases: string;
  folderHints: string;
  sortOrder: string;
  enabled: boolean;
}

const EMPTY_FORM: PlatformFormState = {
  id: "",
  name: "",
  nameZhCn: "",
  nameZhTw: "",
  nameJa: "",
  color: "#4b6cb7",
  aliases: "",
  folderHints: "",
  sortOrder: "500",
  enabled: true,
};

function parseCsvList(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function buildNames(form: PlatformFormState, existing?: Record<string, string>): Record<string, string> {
  const names: Record<string, string> = { ...(existing ?? {}) };
  if (form.nameZhCn.trim()) names["zh-CN"] = form.nameZhCn.trim();
  else delete names["zh-CN"];
  if (form.nameZhTw.trim()) names["zh-TW"] = form.nameZhTw.trim();
  else delete names["zh-TW"];
  if (form.nameJa.trim()) names.ja = form.nameJa.trim();
  else delete names.ja;
  return names;
}

export function PlatformsPage({ session }: { session: SessionInfo }) {
  const [q, setQ] = React.useState("");
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<PlatformItem | null>(null);
  const [form, setForm] = React.useState<PlatformFormState>(EMPTY_FORM);

  const qc = useQueryClient();
  const { toast } = useToast();
  const { locale, t, localizedName } = useI18n();
  const canWrite = session.abilities.platforms_write;

  const { data, isLoading } = useQuery({
    queryKey: ["platforms"],
    queryFn: () => apiFetch<{ platforms: PlatformItem[] }>("/api/v1/platforms"),
  });

  const platforms = React.useMemo(() => {
    const list = data?.platforms ?? [];
    const needle = q.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((p) => {
      const hay = `${p.id} ${p.name} ${Object.values(p.names).join(" ")} ${p.aliases.join(" ")} ${p.folder_hints.join(" ")}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [data?.platforms, q]);

  const createMut = useMutation({
    mutationFn: (payload: Record<string, unknown>) =>
      apiFetch<{ platform: PlatformItem }>("/api/v1/platforms", { method: "POST", body: payload }),
    onSuccess: (res) => {
      toast(t("platforms.toast.created", { id: res.platform.id }));
      setDialogOpen(false);
      setEditing(null);
      setForm(EMPTY_FORM);
      void qc.invalidateQueries({ queryKey: ["platforms"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("platforms.toast.saveFailed"), "error"),
  });

  const updateMut = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: Record<string, unknown> }) =>
      apiFetch<{ platform: PlatformItem }>(`/api/v1/platforms/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: payload,
      }),
    onSuccess: (res) => {
      toast(t("platforms.toast.updated", { id: res.platform.id }));
      setDialogOpen(false);
      setEditing(null);
      void qc.invalidateQueries({ queryKey: ["platforms"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("platforms.toast.saveFailed"), "error"),
  });

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setDialogOpen(true);
  };

  const openEdit = (p: PlatformItem) => {
    setEditing(p);
    setForm({
      id: p.id,
      name: p.name,
      nameZhCn: p.names["zh-CN"] ?? "",
      nameZhTw: p.names["zh-TW"] ?? "",
      nameJa: p.names.ja ?? "",
      color: p.color,
      aliases: p.aliases.join(", "),
      folderHints: p.folder_hints.join(", "),
      sortOrder: String(p.sort_order),
      enabled: p.enabled,
    });
    setDialogOpen(true);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const sortOrder = Number.parseInt(form.sortOrder.trim(), 10);
    const payload: Record<string, unknown> = {
      name: form.name.trim(),
      names: buildNames(form, editing?.names),
      color: form.color.trim().toLowerCase(),
      aliases: parseCsvList(form.aliases),
      folder_hints: parseCsvList(form.folderHints),
      sort_order: Number.isNaN(sortOrder) ? 500 : sortOrder,
      enabled: form.enabled,
    };
    if (editing) {
      updateMut.mutate({ id: editing.id, payload });
    } else {
      createMut.mutate({ id: form.id.trim().toLowerCase(), ...payload });
    }
  };

  const saving = createMut.isPending || updateMut.isPending;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <h1 className="text-lg font-bold leading-snug tracking-tight">{t("platforms.title")}</h1>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("platforms.subtitle")}</p>
        </div>
        {canWrite && (
          <Button onClick={openCreate} size="sm">
            <Plus className="h-3.5 w-3.5" />
            {t("platforms.add")}
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("platforms.filterPlaceholder")}
          className="w-full sm:w-72"
        />
        <span className="text-xs text-muted-foreground">
          {t("platforms.count", { n: platforms.length })}
        </span>
      </div>

      <Table>
        <thead>
          <tr>
            <Th>{t("platforms.col.platform")}</Th>
            <Th>{t("platforms.col.aliases")}</Th>
            <Th>{t("platforms.col.folderHints")}</Th>
            <Th className="text-right">{t("platforms.col.order")}</Th>
            <Th className="text-right">{t("platforms.col.gizlets")}</Th>
            <Th className="text-center">{t("platforms.col.enabled")}</Th>
            <Th>{t("common.updated")}</Th>
            {canWrite && <Th className="text-right">{t("common.actions")}</Th>}
          </tr>
        </thead>
        <tbody>
          {isLoading ? (
            <tr>
              <Td colSpan={canWrite ? 8 : 7} className="py-8 text-center text-muted-foreground">
                {t("platforms.loading")}
              </Td>
            </tr>
          ) : platforms.length === 0 ? (
            <tr>
              <Td colSpan={canWrite ? 8 : 7} className="py-8 text-center text-muted-foreground">
                {t("platforms.empty")}
              </Td>
            </tr>
          ) : (
            platforms.map((p) => (
              <tr key={p.id} className="hover:bg-muted/60">
                <Td>
                  <div className="flex items-center gap-2.5">
                    <span
                      className="h-3.5 w-3.5 shrink-0 rounded-full border border-black/15"
                      style={{ backgroundColor: p.color }}
                      title={p.color}
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 font-medium text-foreground">
                        <span>{localizedName(p.names, p.name)}</span>
                        {p.system && <Badge variant="info">{t("platforms.system")}</Badge>}
                      </div>
                      <div className="font-mono text-[11px] text-muted-foreground">{p.id}</div>
                    </div>
                  </div>
                </Td>
                <Td>
                  <div className="flex max-w-xs flex-wrap gap-1">
                    {p.aliases.length ? (
                      p.aliases.map((a) => (
                        <Badge key={a} variant="outline" className="font-mono text-[10.5px]">
                          {a}
                        </Badge>
                      ))
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </div>
                </Td>
                <Td>
                  <div className="flex max-w-xs flex-wrap gap-1">
                    {p.folder_hints.length ? (
                      p.folder_hints.map((h) => (
                        <Badge key={h} variant="outline" className="font-mono text-[10.5px]">
                          {h}
                        </Badge>
                      ))
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </div>
                </Td>
                <Td className="tnum text-right font-mono">{p.sort_order}</Td>
                <Td className="tnum text-right font-mono">{p.gizlet_count}</Td>
                <Td>
                  <div className="flex justify-center">
                    {canWrite ? (
                      <Switch
                        checked={p.enabled}
                        disabled={p.system || updateMut.isPending}
                        aria-label={t("platforms.toggleAria", { id: p.id })}
                        onCheckedChange={(checked) =>
                          updateMut.mutate({ id: p.id, payload: { enabled: checked } })
                        }
                      />
                    ) : (
                      <Badge variant={p.enabled ? "success" : "outline"}>
                        {p.enabled ? t("platforms.enabledYes") : t("platforms.enabledNo")}
                      </Badge>
                    )}
                  </div>
                </Td>
                <Td className="whitespace-nowrap text-muted-foreground">
                  {formatRelative(p.updated_at, locale)}
                </Td>
                {canWrite && (
                  <Td className="text-right">
                    <Button variant="ghost" size="sm" onClick={() => openEdit(p)}>
                      <Pencil className="h-3.5 w-3.5" />
                      {t("platforms.edit")}
                    </Button>
                  </Td>
                )}
              </tr>
            ))
          )}
        </tbody>
      </Table>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogTitle>{editing ? t("platforms.dialog.editTitle", { id: editing.id }) : t("platforms.dialog.addTitle")}</DialogTitle>
          <DialogDescription>{t("platforms.dialog.desc")}</DialogDescription>
          <form onSubmit={handleSubmit} className="mt-3 flex flex-col gap-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">{t("platforms.field.id")}</label>
                <Input
                  value={form.id}
                  disabled={Boolean(editing)}
                  onChange={(e) => setForm((f) => ({ ...f, id: e.target.value }))}
                  placeholder="c64"
                  className="font-mono"
                  required
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">{t("platforms.field.name")}</label>
                <Input
                  value={form.name}
                  onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                  placeholder="C64"
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">zh-CN</label>
                <Input
                  value={form.nameZhCn}
                  onChange={(e) => setForm((f) => ({ ...f, nameZhCn: e.target.value }))}
                  placeholder={t("platforms.field.optional")}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">zh-TW</label>
                <Input
                  value={form.nameZhTw}
                  onChange={(e) => setForm((f) => ({ ...f, nameZhTw: e.target.value }))}
                  placeholder={t("platforms.field.optional")}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">ja</label>
                <Input
                  value={form.nameJa}
                  onChange={(e) => setForm((f) => ({ ...f, nameJa: e.target.value }))}
                  placeholder={t("platforms.field.optional")}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">{t("platforms.field.color")}</label>
                <div className="flex items-center gap-2">
                  <input
                    type="color"
                    value={/^#[0-9a-fA-F]{6}$/.test(form.color) ? form.color : "#4b6cb7"}
                    onChange={(e) => setForm((f) => ({ ...f, color: e.target.value }))}
                    className="h-8 w-10 cursor-pointer rounded border border-border bg-transparent p-0.5"
                  />
                  <Input
                    value={form.color}
                    onChange={(e) => setForm((f) => ({ ...f, color: e.target.value }))}
                    placeholder="#4b6cb7"
                    className="font-mono"
                    required
                  />
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium">{t("platforms.field.sortOrder")}</label>
                <Input
                  type="number"
                  value={form.sortOrder}
                  onChange={(e) => setForm((f) => ({ ...f, sortOrder: e.target.value }))}
                  className="font-mono"
                />
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">{t("platforms.field.aliases")}</label>
              <Input
                value={form.aliases}
                onChange={(e) => setForm((f) => ({ ...f, aliases: e.target.value }))}
                placeholder="commodore64, c-64"
                className="font-mono"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium">{t("platforms.field.folderHints")}</label>
              <Input
                value={form.folderHints}
                onChange={(e) => setForm((f) => ({ ...f, folderHints: e.target.value }))}
                placeholder="c64, commodore64"
                className="font-mono"
              />
            </div>

            <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
              <span className="text-xs font-medium">{t("platforms.field.enabled")}</span>
              <Switch
                checked={form.enabled}
                disabled={Boolean(editing?.system)}
                onCheckedChange={(checked) => setForm((f) => ({ ...f, enabled: checked }))}
              />
            </div>

            <div className="mt-2 flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" disabled={saving}>
                {t("common.save")}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
