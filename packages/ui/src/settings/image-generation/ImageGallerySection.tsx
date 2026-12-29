import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckSquare,
  Download,
  ExternalLink,
  ImageOff,
  LoaderCircle,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import type {
  ImageClearProjectParams,
  ImageGalleryFormatFilter,
  ImageGalleryItem,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { downloadImagePreview } from "@/lib/imagePreviewDownload.js";
import { copyPreviewImage } from "@/lib/copyPreviewImage.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import {
  useImageGalleryBroadcast,
  useImageGalleryManager,
} from "@/hooks/useImageGeneration.js";
import { requestTaskNavigation } from "@/store/zcodeSessionStoreNavigation.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

type PendingDelete =
  | { kind: "ids"; ids: string[]; count: number; bytes: number }
  | { kind: "project"; params: ImageClearProjectParams; count: number; bytes: number };

export function ImageGallerySection() {
  const { intl } = useZCodeIntl();
  const platform = usePlatform();
  const {
    imageService,
    items,
    total,
    stats,
    sources,
    projects,
    loading,
    refresh,
    refreshProjects,
    readOriginal,
    deleteItems,
    clearProject,
  } = useImageGalleryManager();

  const [filter, setFilter] = useState<ImageGalleryFormatFilter>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [previewItem, setPreviewItem] = useState<ImageGalleryItem | null>(null);
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const previewImgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const queryFilter = useMemo(() => {
    const base: Parameters<typeof refresh>[0] = { formatFilter: filter, search: debouncedSearch };
    if (projectFilter === "uncategorized") base.uncategorized = true;
    else if (projectFilter !== "all") base.projectId = projectFilter;
    return base;
  }, [debouncedSearch, filter, projectFilter]);

  const reloadFirstPage = useCallback(() => {
    void refresh(queryFilter, 0, 120, false);
  }, [queryFilter, refresh]);

  useEffect(() => {
    reloadFirstPage();
    void refreshProjects();
  }, [refreshProjects, reloadFirstPage]);

  const refreshFromBroadcast = useCallback(() => {
    void refresh(queryFilter, 0, 120, false);
  }, [queryFilter, refresh]);

  useImageGalleryBroadcast(refreshFromBroadcast);

  const selectedItems = useMemo(
    () => items.filter((item) => selected.has(item.id)),
    [items, selected],
  );
  const selectedBytes = useMemo(
    () => selectedItems.reduce((sum, item) => sum + item.bytes, 0),
    [selectedItems],
  );
  const allSelected = items.length > 0 && selectedItems.length === items.length;

  const toggleSelected = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const requestDeleteSingle = (item: ImageGalleryItem) => {
    setPendingDelete({ kind: "ids", ids: [item.id], count: 1, bytes: item.bytes });
  };

  const requestDeleteSelected = () => {
    const ids = [...selected];
    setPendingDelete({ kind: "ids", ids, count: ids.length, bytes: selectedBytes });
  };

  const requestClearProject = async () => {
    if (!imageService) return;
    const scope: { projectId?: string; uncategorized?: boolean } =
      projectFilter === "uncategorized"
        ? { uncategorized: true }
        : projectFilter !== "all"
          ? { projectId: projectFilter }
          : {};
    const matched = await imageService.listGallery({ ...scope, limit: 500 });
    const exactBytes = matched.items.reduce((sum, item) => sum + item.bytes, 0);
    setPendingDelete({
      kind: "project",
      params: scope,
      count: matched.total,
      bytes: exactBytes,
    });
  };

  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    try {
      const result =
        pendingDelete.kind === "project"
          ? await clearProject(pendingDelete.params)
          : await deleteItems(pendingDelete.ids);
      setPendingDelete(null);
      setSelected(new Set());
      setPreviewItem(null);
      toast(
        intl.formatMessage(
          { id: "settings.imageGeneration.deleted" },
          { count: result.deletedCount, bytes: formatBytes(result.freedBytes) },
        ),
      );
      await refresh(queryFilter, 0, 120, false);
    } catch (reason) {
      logger.warn("[image-generation] 删除图片失败", {
        error: reason instanceof Error ? reason.message : String(reason),
      });
      toast(intl.formatMessage({ id: "settings.imageGeneration.deleteFailed" }));
    } finally {
      setDeleting(false);
    }
  };

  const openPreview = async (item: ImageGalleryItem) => {
    setPreviewItem(item);
    setPreviewSrc(sources[item.id]?.src ?? null);
    const original = await readOriginal(item.id);
    if (original.src) setPreviewSrc(original.src);
  };

  const handlePreviewDownload = useCallback(async (): Promise<string | null> => {
    if (!previewItem || !previewSrc) return null;
    const ext = previewItem.format === "jpeg" ? "jpg" : previewItem.format;
    const filename = `${(previewItem.label || previewItem.id).replace(/[<>:"/\\|?*]/gu, "-")}.${ext}`;
    const result = await downloadImagePreview(
      {
        src: previewSrc,
        alt: previewItem.label || previewItem.prompt,
        filename,
        mediaType: previewItem.mimeType,
      },
      platform.saveFile,
    );
    if (result.kind === "saved") return result.path;
    return null;
  }, [platform.saveFile, previewItem, previewSrc]);

  const handleCopyOriginal = async () => {
    if (!previewItem) return;
    try {
      const original = await readOriginal(previewItem.id);
      if (!original.src) return;
      const image = new Image();
      image.src = original.src;
      await image.decode();
      await copyPreviewImage(image);
      toast(intl.formatMessage({ id: "chat.imageGeneration.copied" }));
    } catch {
      toast(intl.formatMessage({ id: "chat.imageGeneration.copyFailed" }));
    }
  };

  const handleOpenSession = (item: ImageGalleryItem) => {
    setPreviewItem(null);
    requestTaskNavigation({
      workspacePath: item.workspacePath,
      taskId: item.sessionId,
    });
  };


  if (!imageService) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{intl.formatMessage({ id: "settings.imageGeneration.galleryTitle" })}</CardTitle>
          <CardDescription>{intl.formatMessage({ id: "settings.imageGeneration.unavailable" })}</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const canClearScope = projectFilter !== "all";

  return (
    <Card data-testid="image-gallery-section">
      <CardHeader className="grid gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle>{intl.formatMessage({ id: "settings.imageGeneration.galleryTitle" })}</CardTitle>
            <CardDescription>{intl.formatMessage({ id: "settings.imageGeneration.galleryDescription" })}</CardDescription>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={reloadFirstPage} disabled={loading}>
            <RefreshCw className={loading ? "animate-spin" : ""} />
            {intl.formatMessage({ id: "settings.imageGeneration.refresh" })}
          </Button>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-ui-sm text-foreground-subtle">
          <span>
            {stats.totalCount} {intl.formatMessage({ id: "settings.imageGeneration.images" })}
          </span>
          <span>
            {stats.staticCount} {intl.formatMessage({ id: "settings.imageGeneration.staticImages" })}
          </span>
          <span>{stats.gifCount} GIF</span>
          <span className="font-medium text-foreground">{formatBytes(stats.totalBytes + stats.thumbBytes)}</span>
        </div>
      </CardHeader>

      <CardContent className="grid gap-4">
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid min-w-52 flex-1 gap-1">
            <span className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "settings.imageGeneration.search" })}</span>
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={intl.formatMessage({ id: "settings.imageGeneration.searchPlaceholder" })}
            />
          </label>
          <label className="grid gap-1">
            <span className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "settings.imageGeneration.project" })}</span>
            <Select value={projectFilter} onValueChange={setProjectFilter}>
              <SelectTrigger className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{intl.formatMessage({ id: "settings.imageGeneration.allProjects" })}</SelectItem>
                <SelectItem value="uncategorized">{intl.formatMessage({ id: "settings.imageGeneration.uncategorizedProject" })}</SelectItem>
                {projects.map((project) => (
                  <SelectItem key={project.id} value={project.id}>
                    {project.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="grid gap-1">
            <span className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "settings.imageGeneration.format" })}</span>
            <Select value={filter} onValueChange={(value) => setFilter(value as ImageGalleryFormatFilter)}>
              <SelectTrigger className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{intl.formatMessage({ id: "settings.imageGeneration.all" })}</SelectItem>
                <SelectItem value="static">{intl.formatMessage({ id: "settings.imageGeneration.staticImages" })}</SelectItem>
                <SelectItem value="gif">GIF</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <Button
            type="button"
            variant={selectMode ? "secondary" : "outline"}
            onClick={() => {
              setSelectMode((value) => !value);
              setSelected(new Set());
            }}
          >
            {selectMode
              ? intl.formatMessage({ id: "settings.imageGeneration.exitBatch" })
              : intl.formatMessage({ id: "settings.imageGeneration.batch" })}
          </Button>
          {canClearScope ? (
            <Button
              type="button"
              variant="destructive"
              onClick={() => void requestClearProject()}
            >
              <Trash2 />
              {intl.formatMessage({ id: "settings.imageGeneration.clearProject" })}
            </Button>
          ) : null}
        </div>

        {selectMode ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface p-2 text-ui-sm">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setSelected(allSelected ? new Set() : new Set(items.map((item) => item.id)))}
            >
              {allSelected
                ? intl.formatMessage({ id: "settings.imageGeneration.clearSelection" })
                : intl.formatMessage({ id: "settings.imageGeneration.selectAll" })}
            </Button>
            <span className="text-foreground-subtle">
              {intl.formatMessage(
                { id: "settings.imageGeneration.selected" },
                { count: selected.size, bytes: formatBytes(selectedBytes) },
              )}
            </span>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={selected.size === 0}
              onClick={requestDeleteSelected}
            >
              <Trash2 />
              {intl.formatMessage({ id: "settings.imageGeneration.deleteSelected" })}
            </Button>
          </div>
        ) : null}

        {items.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-8 text-center text-ui-sm text-foreground-subtle">
            {loading
              ? intl.formatMessage({ id: "settings.imageGeneration.loading" })
              : intl.formatMessage({ id: "settings.imageGeneration.empty" })}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {items.map((item) => {
              const source = sources[item.id];
              const isSelected = selected.has(item.id);
              return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  className={`group relative overflow-hidden rounded-xl border text-left outline-none focus-visible:ring-2 focus-visible:ring-ring ${isSelected ? "border-primary ring-2 ring-primary/30" : "border-border hover:border-border-hover"}`}
                  onClick={() => (selectMode ? toggleSelected(item.id) : void openPreview(item))}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      if (selectMode) toggleSelected(item.id);
                      else void openPreview(item);
                    }
                  }}
                >
                  {selectMode ? (
                    <span className="absolute left-2 top-2 z-10 rounded-md bg-background/90 p-1 shadow-sm">
                      <Checkbox checked={isSelected} onCheckedChange={() => toggleSelected(item.id)} aria-label={item.label || item.id} />
                    </span>
                  ) : null}
                  {!selectMode ? (
                    <Button
                      type="button"
                      variant="destructive"
                      size="icon-sm"
                      className="absolute right-2 top-2 z-10 opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                      aria-label={intl.formatMessage({ id: "settings.imageGeneration.delete" })}
                      onClick={(event) => {
                        event.stopPropagation();
                        requestDeleteSingle(item);
                      }}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  ) : null}
                  {source?.src ? (
                    <img
                      src={source.src}
                      alt={item.label || item.prompt}
                      className="aspect-square w-full bg-surface object-contain"
                    />
                  ) : (
                    <div className="flex aspect-square flex-col items-center justify-center gap-1 bg-surface text-ui-xs text-foreground-subtle">
                      <ImageOff className="size-5" />
                      {item.isAnimated && source?.src === null
                        ? item.label || item.id
                        : null}
                    </div>
                  )}
                  {item.isAnimated ? (
                    <span className="pointer-events-none absolute left-2 bottom-16 rounded bg-black/70 px-1.5 py-0.5 text-ui-xs font-semibold text-white">
                      GIF
                    </span>
                  ) : null}
                  <div className="grid gap-1 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-ui-sm font-medium">{item.label || item.prompt}</span>
                      <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
                        {item.isAnimated ? "GIF" : item.format.toUpperCase()}
                      </span>
                    </div>
                    <div className="text-ui-xs text-foreground-subtle">
                      {item.width}×{item.height} · {formatBytes(item.bytes)}
                    </div>
                    <div className="truncate text-ui-xs text-foreground-subtlest">
                      {item.projectId
                        ? projects.find((p) => p.id === item.projectId)?.name || item.projectId
                        : intl.formatMessage({ id: "settings.imageGeneration.uncategorizedProject" })}
                    </div>
                    {!selectMode ? (
                      <div className="mt-1 flex items-center gap-3 text-ui-xs">
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 text-destructive hover:underline"
                          onClick={(event) => {
                            event.stopPropagation();
                            requestDeleteSingle(item);
                          }}
                        >
                          <Trash2 className="size-3" />
                          {intl.formatMessage({ id: "settings.imageGeneration.delete" })}
                        </button>
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 text-foreground-subtle hover:text-foreground"
                          onClick={(event) => {
                            event.stopPropagation();
                            handleOpenSession(item);
                          }}
                        >
                          <ExternalLink className="size-3" />
                          {intl.formatMessage({ id: "settings.imageGeneration.openSession" })}
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {items.length < total ? (
          <div className="flex justify-center">
            <Button
              type="button"
              variant="outline"
              disabled={loading}
              onClick={() => void refresh(queryFilter, items.length, 120, true)}
            >
              {intl.formatMessage({ id: "settings.imageGeneration.loadMore" }, { shown: items.length, total })}
            </Button>
          </div>
        ) : null}
      </CardContent>

      {/* 二次确认弹框：单删 / 批量删 / 按项目清理三条路径全部经过这里 */}
      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {intl.formatMessage({ id: "settings.imageGeneration.deleteConfirmTitle" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {intl.formatMessage(
                { id: "settings.imageGeneration.deleteConfirmDescription" },
                {
                  count: pendingDelete?.count ?? 0,
                  bytes: formatBytes(pendingDelete?.bytes ?? 0),
                },
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex items-start gap-2 rounded-lg bg-warning-surface p-3 text-ui-sm text-warning-surface-foreground">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <span>{intl.formatMessage({ id: "settings.imageGeneration.deleteConfirmHistory" })}</span>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>
              {intl.formatMessage({ id: "settings.imageGeneration.cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault();
                void confirmDelete();
              }}
            >
              {deleting ? <LoaderCircle className="animate-spin" /> : <Trash2 />}
              {intl.formatMessage({ id: "settings.imageGeneration.confirmDelete" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 详情灯箱：左图右参数（桌面）/ 上下布局（移动），支持复制、另存为、跳原会话、删除 */}
      {previewItem ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-background/95 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
          onClick={() => setPreviewItem(null)}
        >
          <div
            className="flex max-h-[92dvh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-border bg-popover shadow-lg md:flex-row"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="relative flex min-h-56 flex-1 items-center justify-center bg-surface p-4">
              {previewSrc ? (
                <img
                  ref={previewImgRef}
                  src={previewSrc}
                  alt={previewItem.label || previewItem.prompt}
                  className="max-h-[70dvh] max-w-full rounded-lg object-contain"
                />
              ) : (
                <LoaderCircle className="size-6 animate-spin text-foreground-subtle" />
              )}
              {previewItem.isAnimated ? (
                <span className="absolute right-4 bottom-4 rounded bg-black/70 px-2 py-0.5 text-ui-xs font-semibold text-white">
                  GIF · {previewItem.frameCount ?? "?"}f × {previewItem.frameDurationMs ?? "?"}ms
                </span>
              ) : null}
            </div>
            <div className="flex w-full flex-col gap-3 overflow-y-auto border-t border-border p-4 text-ui-sm md:w-80 md:border-l md:border-t-0">
              <div className="flex items-center justify-between">
                <h3 className="font-medium text-foreground">
                  {previewItem.label || intl.formatMessage({ id: "settings.imageGeneration.imageDetails" })}
                </h3>
                <Button type="button" variant="ghost" size="icon-sm" onClick={() => setPreviewItem(null)} aria-label={intl.formatMessage({ id: "settings.imageGeneration.cancel" })}>
                  <X />
                </Button>
              </div>
              <dl className="grid gap-2 text-ui-xs text-foreground-subtle">
                <div>
                  <dt className="font-medium text-foreground-subtlest">Prompt</dt>
                  <dd className="mt-0.5 whitespace-pre-wrap text-foreground">{previewItem.prompt}</dd>
                </div>
                {previewItem.revisedPrompt ? (
                  <div>
                    <dt className="font-medium text-foreground-subtlest">{intl.formatMessage({ id: "chat.imageGeneration.revisedPrompt" })}</dt>
                    <dd className="mt-0.5 whitespace-pre-wrap">{previewItem.revisedPrompt}</dd>
                  </div>
                ) : null}
                <div className="grid grid-cols-2 gap-2">
                  <div><dt>Model</dt><dd className="text-foreground">{previewItem.model}</dd></div>
                  <div><dt>Size</dt><dd className="text-foreground">{previewItem.width}×{previewItem.height}</dd></div>
                  <div><dt>Format</dt><dd className="text-foreground">{previewItem.format.toUpperCase()}</dd></div>
                  <div><dt>Bytes</dt><dd className="text-foreground">{formatBytes(previewItem.bytes)}</dd></div>
                  <div><dt>Created</dt><dd className="text-foreground">{new Date(previewItem.createdAt).toLocaleString()}</dd></div>
                  <div><dt>Protocol</dt><dd className="text-foreground">{previewItem.protocolMode}</dd></div>
                </div>
              </dl>
              <div className="mt-auto grid gap-2 border-t border-border pt-3">
                <Button type="button" variant="outline" size="sm" onClick={() => handleOpenSession(previewItem)}>
                  <ExternalLink /> {intl.formatMessage({ id: "settings.imageGeneration.openSession" })}
                </Button>
                <div className="grid grid-cols-2 gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => void handleCopyOriginal()}>
                    <CheckSquare /> {intl.formatMessage({ id: "chat.imageGeneration.copy" })}
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => void handlePreviewDownload()}>
                    <Download /> {intl.formatMessage({ id: "chat.imageGeneration.save" })}
                  </Button>
                </div>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => requestDeleteSingle(previewItem)}
                >
                  <Trash2 /> {intl.formatMessage({ id: "settings.imageGeneration.delete" })}
                </Button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </Card>
  );
}
