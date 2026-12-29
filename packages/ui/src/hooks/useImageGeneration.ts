import { useCallback, useEffect, useState } from "react";
import type {
  ImageClearProjectParams,
  ImageDeleteResult,
  ImageGalleryFormatFilter,
  ImageGalleryItem,
  ImageGalleryStats,
  ImageGenerateResultItem,
  ImageGenerationConfigPatch,
  ImageGenerationPublicConfig,
  ImageTestConnectionResult,
  ImageTestGenerateResult,
} from "@zcode/shared";
import { IMAGE_GENERATION_GALLERY_CHANGED_BROADCAST_CHANNEL } from "@zcode/shared";
import { useOptionalServices, useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

export interface ImageGalleryFilterState {
  projectId?: string;
  uncategorized?: boolean;
  formatFilter: ImageGalleryFormatFilter;
  search: string;
}

export interface LoadedGalleryImage {
  src: string | null;
  mimeType?: string;
  deleted: boolean;
  meta?: ImageGalleryItem;
}

/** 订阅 Host 图片库广播（跨窗口变更刷新），组件挂载期内生效。 */
export function useImageGalleryBroadcast(onChanged: () => void): void {
  const services = useOptionalServices();
  const broadcastService = services?.broadcastService;
  useEffect(() => {
    if (!broadcastService) return;
    const disposable = broadcastService.onMessage((message) => {
      if (message.channel === IMAGE_GENERATION_GALLERY_CHANGED_BROADCAST_CHANNEL) onChanged();
    });
    return () => disposable.dispose();
  }, [broadcastService, onChanged]);
}

/** 图片库列表、统计与读取数据的唯一 UI 查询 hook。 */
export function useImageGalleryManager() {
  const services = useServices();
  const imageService = services.imageGenerationService;
  const projectService = services.projectService;
  const [items, setItems] = useState<ImageGalleryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState<ImageGalleryStats>({
    totalCount: 0,
    staticCount: 0,
    gifCount: 0,
    totalBytes: 0,
    thumbBytes: 0,
  });
  const [sources, setSources] = useState<Record<string, LoadedGalleryImage>>({});
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [loading, setLoading] = useState(Boolean(imageService));
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    async (filter: ImageGalleryFilterState, offset = 0, limit = 120, append = false) => {
      if (!imageService) return;
      setLoading(true);
      setError(null);
      try {
        const query = {
          ...(filter.projectId ? { projectId: filter.projectId } : {}),
          ...(filter.uncategorized ? { uncategorized: true } : {}),
          formatFilter: filter.formatFilter,
          ...(filter.search.trim() ? { search: filter.search.trim() } : {}),
          offset,
          limit,
        };
        const [list, nextStats] = await Promise.all([
          imageService.listGallery(query),
          imageService.getGalleryStats(),
        ]);
        setItems((current) => (append ? [...current, ...list.items] : list.items));
        setTotal(list.total);
        setStats(nextStats);
        const loadedEntries = await Promise.all(
          list.items.map(async (item) => {
            const read = await imageService.readImage({
              imageId: item.id,
              variant: item.isAnimated ? "original" : "thumb",
            });
            const loaded: LoadedGalleryImage =
              read.status === "ok" && read.dataBase64
                ? {
                    src: `data:${read.mimeType};base64,${read.dataBase64}`,
                    ...(read.mimeType ? { mimeType: read.mimeType } : {}),
                    deleted: false,
                    meta: read.meta ?? item,
                  }
                : { src: null, deleted: true, meta: item };
            return [item.id, loaded] as const;
          }),
        );
        const nextSources = Object.fromEntries(loadedEntries);
        setSources((current) => (append ? { ...current, ...nextSources } : nextSources));
      } catch (reason) {
        logger.warn("[image-generation] 加载图片库失败", {
          error: reason instanceof Error ? reason.message : String(reason),
        });
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        setLoading(false);
      }
    },
    [imageService],
  );

  const refreshProjects = useCallback(async () => {
    if (!projectService) {
      setProjects([]);
      return;
    }
    try {
      const list = await projectService.readProjects();
      setProjects(list.map((project) => ({ id: project.id, name: project.name || project.id })));
    } catch {
      setProjects([]);
    }
  }, [projectService]);

  const readOriginal = useCallback(
    async (imageId: string): Promise<LoadedGalleryImage> => {
      if (!imageService) return { src: null, deleted: true };
      const read = await imageService.readImage({ imageId, variant: "original" });
      if (read.status === "ok" && read.dataBase64) {
        return {
          src: `data:${read.mimeType};base64,${read.dataBase64}`,
          ...(read.mimeType ? { mimeType: read.mimeType } : {}),
          deleted: false,
          ...(read.meta ? { meta: read.meta } : {}),
        };
      }
      return { src: null, deleted: true, ...(read.meta ? { meta: read.meta } : {}) };
    },
    [imageService],
  );

  const deleteItems = useCallback(
    async (imageIds: string[]): Promise<ImageDeleteResult> => {
      if (!imageService) return { deletedCount: 0, freedBytes: 0, deletedIds: [] };
      const result = await imageService.deleteImages({ imageIds });
      if (imageService && result.deletedCount > 0) {
        const broadcastService = services.broadcastService;
        if (broadcastService) {
          void broadcastService
            .send({
              channel: IMAGE_GENERATION_GALLERY_CHANGED_BROADCAST_CHANNEL,
              payload: { kind: "deleted", count: result.deletedCount },
            })
            .catch(() => undefined);
        }
      }
      return result;
    },
    [imageService, services.broadcastService],
  );

  const clearProject = useCallback(
    async (params: ImageClearProjectParams): Promise<ImageDeleteResult> => {
      if (!imageService) return { deletedCount: 0, freedBytes: 0, deletedIds: [] };
      const result = await imageService.clearProjectImages(params);
      if (result.deletedCount > 0 && services.broadcastService) {
        void services.broadcastService
          .send({
            channel: IMAGE_GENERATION_GALLERY_CHANGED_BROADCAST_CHANNEL,
            payload: { kind: "cleared", count: result.deletedCount },
          })
          .catch(() => undefined);
      }
      return result;
    },
    [imageService, services.broadcastService],
  );

  return {
    imageService,
    items,
    total,
    stats,
    sources,
    projects,
    loading,
    error,
    refresh,
    refreshProjects,
    readOriginal,
    deleteItems,
    clearProject,
  };
}

/** 对话内联画廊读取单张图片字节的 hook。 */
export function useGeneratedImageReader() {
  const services = useOptionalServices();
  const imageService = services?.imageGenerationService;
  const readImage = useCallback(
    async (imageId: string, variant: "thumb" | "original"): Promise<LoadedGalleryImage> => {
      if (!imageService) return { src: null, deleted: false };
      try {
        const result = await imageService.readImage({ imageId, variant });
        if (result.status === "ok" && result.dataBase64) {
          return {
            src: `data:${result.mimeType};base64,${result.dataBase64}`,
            ...(result.mimeType ? { mimeType: result.mimeType } : {}),
            deleted: false,
            ...(result.meta ? { meta: result.meta } : {}),
          };
        }
        return { src: null, deleted: true };
      } catch {
        return { src: null, deleted: false };
      }
    },
    [imageService],
  );
  const exportImage = useCallback(
    async (imageId: string, targetPath: string, workspacePath?: string) => {
      if (!imageService) return { ok: false, error: "Image generation service unavailable" };
      return imageService.exportImageToPath({
        imageId,
        targetPath,
        ...(workspacePath ? { workspacePath } : {}),
      });
    },
    [imageService],
  );
  return { imageServiceAvailable: Boolean(imageService), readImage, exportImage };
}

/** 设置页「服务配置」与两级可用性检测 hook。 */
export function useImageGenerationConfig() {
  const services = useServices();
  const imageService = services.imageGenerationService;
  const [config, setConfig] = useState<ImageGenerationPublicConfig | null>(null);
  const [loading, setLoading] = useState(Boolean(imageService));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!imageService) return null;
    setLoading(true);
    try {
      const next = await imageService.getConfig();
      setConfig(next);
      setError(null);
      return next;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return null;
    } finally {
      setLoading(false);
    }
  }, [imageService]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const saveConfig = useCallback(
    async (patch: ImageGenerationConfigPatch) => {
      if (!imageService) return null;
      setSaving(true);
      setError(null);
      try {
        const next = await imageService.updateConfig(patch);
        setConfig(next);
        return next;
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
        return null;
      } finally {
        setSaving(false);
      }
    },
    [imageService],
  );

  const testConnection = useCallback(
    async (draftConfig?: ImageGenerationConfigPatch): Promise<ImageTestConnectionResult | null> => {
      if (!imageService) return null;
      return imageService.testConnection(draftConfig ? { draftConfig } : {});
    },
    [imageService],
  );

  const testGenerate = useCallback(
    async (mode: "static" | "gif", draftConfig?: ImageGenerationConfigPatch): Promise<ImageTestGenerateResult | null> => {
      if (!imageService) return null;
      return imageService.testGenerate({ mode, ...(draftConfig ? { draftConfig } : {}) });
    },
    [imageService],
  );

  return { imageService, config, loading, saving, error, reload, saveConfig, testConnection, testGenerate };
}

export type { ImageGenerateResultItem };
