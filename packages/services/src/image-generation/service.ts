import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  DEFAULT_IMAGE_GENERATION_SETTINGS,
  IMAGE_GENERATION_ERROR_CODES,
  IMAGE_DELETED_FROM_GALLERY_ERROR_CODE,
  IMAGE_GENERATION_DEFAULT_INSPECT_MAX_EDGE,
  IMAGE_GENERATION_GALLERY_CHANGED_BROADCAST_CHANNEL,
  IMAGE_GENERATION_MAX_REQUESTS,
  type ImageGenerationGalleryChangedPayload,
  imageClearProjectParamsSchema,
  imageDeleteParamsSchema,
  imageExportParamsSchema,
  imageGalleryQuerySchema,
  imageGenerateParamsSchema,
  imageGenerationConfigPatchSchema,
  imageInspectParamsSchema,
  imageReadParamsSchema,
  imageTestConnectionParamsSchema,
  imageTestGenerateParamsSchema,
  type ImageClearProjectParams,
  type ImageDeleteParams,
  type ImageDeleteResult,
  type ImageExportParams,
  type ImageExportResult,
  type ImageGalleryItem,
  type ImageGalleryListResult,
  type ImageGalleryQuery,
  type ImageGalleryStats,
  type ImageGenerateParams,
  type ImageGenerateResultItem,
  type ImageGenerationConfigPatch,
  imageGenerationSettingsSchema,
  IMAGE_GENERATION_DEFAULT_MODEL,
  normalizeImageGenerationModels,
  resolveImageGenerationDefaultModels,
  resolveImageRequestReferences,
  type ImageGenerationRequestItem,
  type ImageGenerationSettings,
  type ImageInspectParams,
  type ImageInspectResultItem,
  type ImageReadParams,
  type ImageReadResult,
  type ImageTestConnectionParams,
  type ImageTestConnectionResult,
  type ImageTestGenerateParams,
  type ImageTestGenerateResult,
} from "@zcode/shared";
import type { ISettingService } from "../setting/setting.js";
import type { IBroadcastService } from "../broadcast/broadcast.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  runImageConnectionTest,
  runImageGenerateProbe,
  type ImageGenerationProbeDeps,
} from "./probes.js";
import { getDataBaseDir } from "../paths.js";
import type { IImageGenerationService } from "./contract.js";
import { ImageGalleryStore, resolveExportTargetPath } from "./galleryStore.js";
import {
  composeInspectionImage,
  composeKeyframeStrip,
  createStaticThumbnail,
  extractGifFirstFrame,
  extractGifKeyframes,
} from "./imageProcessing.js";
import {
  computeAspectRatio,
  inspectImageBinary,
  sniffImageFormat,
  type ImageBinaryInfo,
} from "./imageFormat.js";
import {
  clampFrameCount,
  clampFrameDurationMs,
  ImageGenerationRequestError,
  isValidImageGenerationBaseUrl,
  normalizeImageGenerationBaseUrl,
  requestGeneratedImage,
  resolveEffectiveImageRequestOptions,
  runWithConcurrencyLimit,
  testImageGenerationConnection,
  type DecodedGeneratedImage,
  type ReferenceImagePayload,
  type ResolvedImageGenerationConfig,
} from "./openaiClient.js";
import {
  buildFailedItem,
  defaultIdGenerator,
  errorCodeOf,
  errorMessageOf,
  formatModelFallbackFailureMessage,
  newImageId,
  runWithImageModelFallback,
  resolveConfig,
  resolveDraftConfig,
  sanitizeErrorMessage,
  toDataUrl,
  toPublicConfig,
} from "./helpers.js";

const log = createServiceLogger("image-generation");

export interface CreateImageGenerationServiceOptions {
  settingService: Pick<ISettingService, "get" | "update">;
  networkFetch?: typeof fetch;
  /** 可选广播：图片库变更后通知其它窗口刷新（Host 经 broadcastService 注入）。 */
  broadcastService?: Pick<IBroadcastService, "send">;
  resolveDataBaseDir?: () => string;
  now?: () => number;
  idGenerator?: () => string;
  timeoutMs?: number;
}

export function createImageGenerationService(
  options: CreateImageGenerationServiceOptions,
): IImageGenerationService & { dispose(): void } {
  const store = new ImageGalleryStore(options.resolveDataBaseDir ?? getDataBaseDir);
  const fetchImpl: typeof fetch = options.networkFetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  const idGenerator = options.idGenerator ?? defaultIdGenerator;
  const probeDeps: ImageGenerationProbeDeps = {
    fetchImpl,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };

  function notifyGalleryChanged(payload: ImageGenerationGalleryChangedPayload): void {
    void options.broadcastService
      ?.send({ channel: IMAGE_GENERATION_GALLERY_CHANGED_BROADCAST_CHANNEL, payload })
      .catch(() => undefined);
  }

  async function readSettings(): Promise<ImageGenerationSettings> {
    const appSettings = await options.settingService.get();
    const raw = (appSettings.imageGeneration ?? {}) as Record<string, unknown>;
    // 统一经 schema 归一化：兼容旧 setting.json 只有字符串 defaultModel 或残留 defaultSize。
    const parsed = imageGenerationSettingsSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    return {
      ...DEFAULT_IMAGE_GENERATION_SETTINGS,
      defaultModels: resolveImageGenerationDefaultModels(raw),
      defaultModel:
        resolveImageGenerationDefaultModels(raw)[0] ?? IMAGE_GENERATION_DEFAULT_MODEL,
    };
  }

  async function resolveReferenceImage(
    reference: string,
    workspacePath: string,
  ): Promise<ReferenceImagePayload> {
    const trimmed = reference.trim();
    if (trimmed.startsWith("img_")) {
      const meta = store.getMeta(trimmed);
      const data = await store.readOriginalBytes(trimmed);
      if (!meta || !data) {
        throw new ImageGenerationRequestError(
          IMAGE_GENERATION_ERROR_CODES.imageDeleted,
          `Reference image ${trimmed} was deleted from the image gallery; ask the user to regenerate it`,
        );
      }
      const info = inspectImageBinary(data);
      return {
        data: new Uint8Array(data),
        mimeType: info?.mimeType ?? meta.mimeType,
      };
    }
    const target = isAbsolute(trimmed) ? trimmed : resolve(workspacePath, trimmed);
    let data: Buffer;
    try {
      data = await readFile(target);
    } catch (error) {
      throw new ImageGenerationRequestError(
        IMAGE_GENERATION_ERROR_CODES.invalidReference,
        `Reference image path is not readable: ${trimmed}`,
        { cause: error },
      );
    }
    const format = sniffImageFormat(data);
    if (!format) {
      throw new ImageGenerationRequestError(
        IMAGE_GENERATION_ERROR_CODES.invalidReference,
        `Reference image is not a supported PNG/JPEG/WebP/GIF file: ${trimmed}`,
      );
    }
    const info = inspectImageBinary(data);
    return {
      data: new Uint8Array(data),
      mimeType: info?.mimeType ?? "image/png",
    };
  }

  async function persistGeneratedImage(input: {
    effectiveModel: string;
    fallbackFrom: string[];
    params: ImageGenerateParams;
    item: ImageGenerationRequestItem;
    decoded: DecodedGeneratedImage;
    config: ResolvedImageGenerationConfig;
    outputFormat: string;
  }): Promise<{ result: ImageGenerateResultItem; meta: ImageGalleryItem }> {
    const { params, item, decoded, config } = input;
    const data = decoded.data;
    const info = inspectImageBinary(data);
    if (!info) {
      throw new ImageGenerationRequestError(
        IMAGE_GENERATION_ERROR_CODES.unsupportedFormat,
        "Generated image bytes are not a supported PNG/JPEG/WebP/GIF format",
      );
    }
    if (input.outputFormat === "gif" && info.format !== "gif") {
      throw new ImageGenerationRequestError(
        "gif_output_unsupported",
        `Upstream returned ${info.format.toUpperCase()} instead of GIF; the current model or proxy may not support GIF output`,
      );
    }
    const id = newImageId(idGenerator);
    // 原字节无损保存：GIF 绝不经 Jimp 重编码，保留全部动画帧。
    const originalRelPath = await store.writeOriginal(id, info.format, data);
    let thumbRelPath: string | null = null;
    let thumbBytes: number | null = null;
    if (!info.isAnimated && info.format !== "gif") {
      const thumb = await createStaticThumbnail(data);
      if (thumb) {
        thumbRelPath = await store.writeThumbnail(id, thumb.data);
        thumbBytes = thumb.data.byteLength;
      }
    }
    const createdAt = now();
    const isGif = info.format === "gif";
    const frameCount = isGif
      ? info.frameCount > 1
        ? info.frameCount
        : clampFrameCount(item.frameCount)
      : null;
    const frameDurationMs = isGif ? clampFrameDurationMs(item.frameDurationMs) : null;
    const meta: ImageGalleryItem = {
      id,
      sessionId: params.sessionId,
      workspaceKey: params.workspaceKey,
      workspacePath: params.workspacePath,
      projectId: params.projectId ?? null,
      toolCallId: params.toolCallId ?? null,
      label: item.label ?? null,
      prompt: item.prompt,
      revisedPrompt: decoded.revisedPrompt ?? null,
      model: input.effectiveModel,
      protocolMode: config.protocolMode,
      format: info.format,
      mimeType: info.mimeType,
      isAnimated: isGif && (info.isAnimated || info.frameCount > 1),
      frameCount,
      frameDurationMs,
      width: info.width,
      height: info.height,
      bytes: data.byteLength,
      thumbBytes,
      originalRelPath,
      thumbRelPath,
      savedWorkspacePath: null,
      createdAt,
    };
    store.insert({
      ...meta,
      projectId: meta.projectId ?? null,
      toolCallId: meta.toolCallId ?? null,
      label: meta.label ?? null,
      revisedPrompt: meta.revisedPrompt ?? null,
      frameCount: meta.frameCount ?? null,
      frameDurationMs: meta.frameDurationMs ?? null,
      thumbBytes: meta.thumbBytes ?? null,
      thumbRelPath: meta.thumbRelPath ?? null,
      savedWorkspacePath: null,
    });

    notifyGalleryChanged({ kind: "generated", count: 1 });
    let savedWorkspacePath: string | null = null;
    let saveError: string | null = null;
    if (item.saveTo) {
      try {
        const target = resolveExportTargetPath(item.saveTo, params.workspacePath);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, data);
        store.updateSavedWorkspacePath(id, target);
        meta.savedWorkspacePath = target;
        savedWorkspacePath = target;
      } catch (error) {
        saveError = `Generated image saved to gallery, but save_to failed: ${errorMessageOf(error)}`;
      }
    }

    const result: ImageGenerateResultItem = {
      id,
      status: "succeeded",
      label: item.label ?? null,
      format: info.format,
      mimeType: info.mimeType,
      isAnimated: meta.isAnimated,
      frameCount: meta.frameCount ?? null,
      frameDurationMs: meta.frameDurationMs ?? null,
      width: info.width,
      height: info.height,
      bytes: data.byteLength,
      aspectRatio:
        info.width > 0 && info.height > 0
          ? computeAspectRatio(info.width, info.height)
          : (item.aspectRatio ?? "1:1"),
      prompt: item.prompt,
      revisedPrompt: decoded.revisedPrompt ?? null,
      model: input.effectiveModel,
      ...(input.fallbackFrom.length > 0 ? { fallbackFrom: input.fallbackFrom } : {}),
      error: saveError,
      errorCode: saveError ? "save_to_failed" : null,
      savedWorkspacePath,
    };
    return { result, meta };
  }

  return {
    async getConfig() {
      return toPublicConfig(await readSettings());
    },

    async updateConfig(patch: ImageGenerationConfigPatch) {
      const parsed = imageGenerationConfigPatchSchema.parse(patch);
      const current = await readSettings();
      const next: ImageGenerationSettings = {
        ...current,
        defaultModels: [...current.defaultModels],
      };
      if (parsed.enabled !== undefined) next.enabled = parsed.enabled;
      if (parsed.baseUrl !== undefined) {
        const normalized = normalizeImageGenerationBaseUrl(parsed.baseUrl);
        if (normalized && !isValidImageGenerationBaseUrl(normalized)) {
          throw new Error("Base URL must start with http:// or https://");
        }
        next.baseUrl = normalized || DEFAULT_IMAGE_GENERATION_SETTINGS.baseUrl;
      }
      // defaultModels 是唯一事实源；defaultModel 仅作首元素镜像，避免两份独立状态漂移。
      if (parsed.defaultModels !== undefined) {
        const list = normalizeImageGenerationModels(parsed.defaultModels);
        if (list.length === 0) throw new Error("At least one image model is required");
        next.defaultModels = list;
      } else if (parsed.defaultModel !== undefined && parsed.defaultModel.trim()) {
        next.defaultModels = [parsed.defaultModel.trim()];
      }
      next.defaultModel = next.defaultModels[0]!;
      if (parsed.protocolMode !== undefined) next.protocolMode = parsed.protocolMode;
      // 默认尺寸已移除：忽略旧客户端/旧 patch 里的 defaultSize，绝不写入持久化配置。
      if (parsed.defaultQuality !== undefined) next.defaultQuality = parsed.defaultQuality;
      if (parsed.defaultOutputFormat !== undefined) {
        next.defaultOutputFormat = parsed.defaultOutputFormat;
      }
      if (parsed.clearApiKey) {
        next.apiKey = "";
      } else if (parsed.apiKey !== undefined) {
        // 对齐模型配置页：用户直接覆盖或清空输入框保存即更新密钥。
        next.apiKey = parsed.apiKey.trim();
      }
      await options.settingService.update({ imageGeneration: next });
      notifyGalleryChanged({ kind: "config-updated" });
      return toPublicConfig(next);
    },

    async generate(
      rawParams: ImageGenerateParams,
      callOptions?: { signal?: AbortSignal; onItemSettled?: (item: ImageGenerateResultItem, index: number) => void },
    ) {
      const parsed = imageGenerateParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        return {
          ok: false,
          images: [],
          error: "Invalid image generation request",
          errorCode: "image_generation_invalid_request",
        };
      }
      const params = parsed.data;
      const settings = await readSettings();
      const config = resolveConfig(settings);
      if (!settings.enabled) {
        return {
          ok: false,
          images: [],
          error:
            "Image generation is not enabled. Open Settings → Image Generation to configure an OpenAI-compatible endpoint and API Key.",
          errorCode: IMAGE_GENERATION_ERROR_CODES.notConfigured,
        };
      }
      if (!config.apiKey.trim()) {
        return {
          ok: false,
          images: [],
          error:
            "Image generation API Key is not configured. Open Settings → Image Generation to add one.",
          errorCode: IMAGE_GENERATION_ERROR_CODES.notConfigured,
        };
      }
      if (!isValidImageGenerationBaseUrl(config.baseUrl)) {
        return {
          ok: false,
          images: [],
          error: "Image generation Base URL must start with http:// or https://",
          errorCode: "image_generation_invalid_base_url",
        };
      }

      const results: Array<ImageGenerateResultItem | undefined> = Array.from(
        { length: params.requests.length },
        () => undefined,
      );
      const runnable: Array<{ item: ImageGenerationRequestItem; index: number }> = [];
      for (let index = 0; index < params.requests.length; index += 1) {
        const item = params.requests[index]!;
        const effective = resolveEffectiveImageRequestOptions(config, item);
        const refSources = resolveImageRequestReferences(item);
        if (
          config.protocolMode === "images-api" &&
          effective.outputFormat === "gif" &&
          refSources.length > 0
        ) {
          // 路由前置保护：GPT-Image-2.6 /images/edits 不支持 GIF，发请求前 fail-fast。
          results[index] = buildFailedItem(
            item,
            item.outputFormat
              ? "GIF animation generation with a reference image is not supported on the Images API (/images/edits does not support output_format=gif). Generate a text-only GIF or use a static format for image editing."
              : "Your default output format is GIF, which does not support reference images on the Images API. Pass output_format explicitly as png/webp/jpeg for image edits, or omit reference_image/reference_images for text-only GIF.",
            IMAGE_GENERATION_ERROR_CODES.gifWithReferenceUnsupported,
            index,
          );
          continue;
        }
        runnable.push({ item, index });
      }

      const settled = await runWithConcurrencyLimit(
        runnable,
        IMAGE_GENERATION_MAX_REQUESTS,
        async ({ item, index }) => {
          try {
            const effective = resolveEffectiveImageRequestOptions(config, item);
            // 参考图在发请求前只解析一次；换模型重试不重复读盘/解码。
            const refSources = resolveImageRequestReferences(item);
            const referenceImages =
              refSources.length > 0
                ? await Promise.all(
                    refSources.map((ref) => resolveReferenceImage(ref, params.workspacePath)),
                  )
                : [];
            const attempt = await runWithImageModelFallback({
              models: config.defaultModels,
              ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
              run: (model) =>
                requestGeneratedImage({
                  config,
                  item,
                  model,
                  ...(referenceImages.length > 0 ? { referenceImages } : {}),
                  fetchImpl,
                  ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
                  ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
                }),
            });
            if (!attempt.ok) {
              const message = sanitizeErrorMessage(
                formatModelFallbackFailureMessage(attempt),
                config.apiKey,
              );
              const failed = buildFailedItem(item, message, errorCodeOf(attempt.error), index);
              callOptions?.onItemSettled?.(failed, index);
              return { result: failed, index };
            }
            const decoded = attempt.value[0];
            if (!decoded) {
              throw new ImageGenerationRequestError(
                "image_response_empty",
                "Upstream returned no image data",
              );
            }
            // 只有确认出图成功并落盘后才结算槽位；落盘/格式校验失败绝不换模型重发（防双倍扣费）。
            const { result } = await persistGeneratedImage({
              params,
              item,
              decoded,
              config,
              effectiveModel: attempt.model,
              fallbackFrom: attempt.fallbackFrom,
              outputFormat: effective.outputFormat,
            });
            callOptions?.onItemSettled?.(result, index);
            return { result, index };
          } catch (error) {
            const message = sanitizeErrorMessage(errorMessageOf(error), config.apiKey);
            const failed = buildFailedItem(item, message, errorCodeOf(error), index);
            callOptions?.onItemSettled?.(failed, index);
            return { result: failed, index };
          }
        },
      );
      for (const entry of settled) {
        if (entry.status === "fulfilled") {
          results[entry.value.index] = entry.value.result;
        }
      }
      const images: ImageGenerateResultItem[] = params.requests.map(
        (item, index) =>
          results[index] ??
          buildFailedItem(item, "Image generation did not complete", "image_generation_failed", index),
      );
      const ok = images.some((image) => image.status === "succeeded");
      if (!ok) {
        const firstFailure = images.find((image) => image.status === "failed");
        return {
          ok: false,
          images,
          error: firstFailure?.error ?? "Image generation failed",
          errorCode: firstFailure?.errorCode ?? "image_generation_failed",
        };
      }
      return { ok: true, images };
    },

    async testConnection(raw?: ImageTestConnectionParams): Promise<ImageTestConnectionResult> {
      return runImageConnectionTest(raw, await readSettings(), probeDeps);
    },

    async testGenerate(raw?: ImageTestGenerateParams): Promise<ImageTestGenerateResult> {
      return runImageGenerateProbe(raw, await readSettings(), probeDeps);
    },

    async inspectImages(rawParams: ImageInspectParams, callOptions?: { signal?: AbortSignal }) {
      const parsed = imageInspectParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        return {
          ok: false,
          images: [],
          deletedIds: [],
          summary: "Invalid inspect request",
          error: "Invalid inspect request",
          errorCode: "image_inspect_invalid_request",
        };
      }
      const params = parsed.data;
      const maxEdge = params.maxEdge ?? IMAGE_GENERATION_DEFAULT_INSPECT_MAX_EDGE;
      const inspectItems: ImageInspectResultItem[] = [];
      const deletedIds: string[] = [];
      const cells: Array<{ data: Uint8Array; label?: string }> = [];
      const summaryParts: string[] = [];

      for (const imageId of params.imageIds) {
        const meta = store.getMeta(imageId);
        const outcome = await store.readImage(imageId, "original");
        if (outcome.status !== "ok" || !outcome.data || !meta) {
          deletedIds.push(imageId);
          inspectItems.push({
            id: imageId,
            status: "deleted",
            label: meta?.label ?? null,
            format: meta?.format ?? null,
            mimeType: meta?.mimeType ?? null,
            width: meta?.width ?? null,
            height: meta?.height ?? null,
            isAnimated: meta?.isAnimated ?? false,
            frameCount: meta?.frameCount ?? null,
            frameDurationMs: meta?.frameDurationMs ?? null,
            prompt: meta?.prompt ?? null,
            revisedPrompt: meta?.revisedPrompt ?? null,
            error: `Image ${imageId} was deleted from the gallery (${IMAGE_DELETED_FROM_GALLERY_ERROR_CODE}); it can no longer be inspected. Ask the user to regenerate it if needed.`,
          });
          continue;
        }
        const isGif = meta.format === "gif" || meta.isAnimated;
        let cellData: Uint8Array | null = null;
        let frameNote = "";
        if (isGif) {
          // GIF 只抽关键帧用于静态条带/Contact Sheet，绝不改写原文件。
          const keyframes = await extractGifKeyframes(outcome.data);
          if (keyframes && keyframes.length > 1) {
            const strip = await composeKeyframeStrip(keyframes, meta.width > meta.height ? 1024 : 512);
            if (strip) cellData = new Uint8Array(strip.data);
          }
          if (!cellData) {
            // 解码器仅支持首帧时退化为首帧。
            const firstFrame = await extractGifFirstFrame(outcome.data);
            if (firstFrame) cellData = new Uint8Array(firstFrame);
          }
          frameNote = `animated GIF (frame_count=${meta.frameCount ?? "?"} × frame_duration_ms=${meta.frameDurationMs ?? "?"})`;
        } else {
          cellData = new Uint8Array(outcome.data);
        }
        if (cellData) {
          cells.push({ data: cellData, label: imageId });
        }
        inspectItems.push({
          id: imageId,
          status: "inspected",
          label: meta.label ?? null,
          format: meta.format,
          mimeType: meta.mimeType,
          width: meta.width,
          height: meta.height,
          isAnimated: meta.isAnimated,
          frameCount: meta.frameCount ?? null,
          frameDurationMs: meta.frameDurationMs ?? null,
          prompt: meta.prompt,
          revisedPrompt: meta.revisedPrompt ?? null,
        });
        summaryParts.push(
          `${imageId}: ${meta.width}x${meta.height} ${meta.format.toUpperCase()}${
            meta.label ? ` "${meta.label}"` : ""
          }${frameNote ? `, ${frameNote}` : ""}, prompt: "${meta.prompt.slice(0, 160)}"`,
        );
      }

      const inspectedCount = inspectItems.filter((item) => item.status === "inspected").length;
      let composite: Awaited<ReturnType<typeof composeInspectionImage>> = null;
      if (cells.length > 0) {
        if (callOptions?.signal?.aborted) {
          return {
            ok: false,
            images: inspectItems,
            deletedIds,
            summary: "Image inspection was cancelled",
            error: "Image inspection was cancelled",
            errorCode: IMAGE_GENERATION_ERROR_CODES.abort,
          };
        }
        composite = await composeInspectionImage(cells, { maxEdge });
        if (!composite && cells.length === 1) {
          // Jimp 不支持 WebP 解码时回退原始字节（仅单张）。
          const singleId = params.imageIds.find((id) => !deletedIds.includes(id));
          if (singleId) {
            const original = await store.readImage(singleId, "original");
            if (original.status === "ok" && original.data && original.mimeType) {
              composite = {
                data: original.data,
                mimeType: original.mimeType as "image/jpeg" | "image/png",
                width: 0,
                height: 0,
              };
            }
          }
        }
      }

      const deletedSuffix =
        deletedIds.length > 0
          ? ` Deleted from gallery: ${deletedIds.join(", ")} (${IMAGE_DELETED_FROM_GALLERY_ERROR_CODE}).`
          : "";
      if (inspectedCount === 0 && deletedIds.length > 0) {
        return {
          ok: false,
          images: inspectItems,
          deletedIds,
          summary: `None of the requested images could be inspected.${deletedSuffix}`.trim(),
          error: `Images were deleted from the gallery: ${deletedIds.join(", ")}`,
          errorCode: IMAGE_DELETED_FROM_GALLERY_ERROR_CODE,
        };
      }
      const summary = `Inspected ${inspectedCount} generated image(s): ${summaryParts.join(" | ")}.${deletedSuffix}`;
      return {
        ok: inspectedCount > 0,
        images: inspectItems,
        deletedIds,
        ...(composite
          ? {
              compositeBase64: composite.data.toString("base64"),
              compositeMimeType: composite.mimeType,
              compositeWidth: composite.width || null,
              compositeHeight: composite.height || null,
              compositeBytes: composite.data.byteLength,
            }
          : {}),
        summary,
      };
    },

    async listGallery(rawQuery?: ImageGalleryQuery): Promise<ImageGalleryListResult> {
      const parsed = imageGalleryQuerySchema.safeParse(rawQuery ?? {});
      if (!parsed.success) return { items: [], total: 0 };
      return store.list(parsed.data);
    },

    async getGalleryStats(): Promise<ImageGalleryStats> {
      return store.stats();
    },

    async readImage(rawParams: ImageReadParams): Promise<ImageReadResult> {
      const parsed = imageReadParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        return {
          status: "not_found",
          imageId: String(rawParams?.imageId ?? ""),
          variant: rawParams?.variant ?? "thumb",
          errorCode: IMAGE_DELETED_FROM_GALLERY_ERROR_CODE,
        };
      }
      const { imageId, variant } = parsed.data;
      const outcome = await store.readImage(imageId, variant);
      if (outcome.status !== "ok" || !outcome.data) {
        return {
          status: outcome.status,
          imageId,
          variant,
          errorCode: IMAGE_DELETED_FROM_GALLERY_ERROR_CODE,
          ...(outcome.meta ? { meta: outcome.meta } : {}),
        };
      }
      return {
        status: "ok",
        imageId,
        variant,
        mimeType: outcome.mimeType,
        dataBase64: outcome.data.toString("base64"),
        bytes: outcome.bytes ?? outcome.data.byteLength,
        meta: outcome.meta,
      };
    },

    async deleteImages(rawParams: ImageDeleteParams): Promise<ImageDeleteResult> {
      const parsed = imageDeleteParamsSchema.safeParse(rawParams);
      if (!parsed.success) return { deletedCount: 0, freedBytes: 0, deletedIds: [] };
      const result = await store.deleteImages(parsed.data.imageIds);
      if (result.deletedCount > 0) notifyGalleryChanged({ kind: "deleted", count: result.deletedCount });
      log.info("deleted generated images", {
        deletedCount: result.deletedCount,
        freedBytes: result.freedBytes,
      });
      return result;
    },

    async clearProjectImages(rawParams: ImageClearProjectParams): Promise<ImageDeleteResult> {
      const parsed = imageClearProjectParamsSchema.safeParse(rawParams);
      if (!parsed.success) return { deletedCount: 0, freedBytes: 0, deletedIds: [] };
      const result = await store.clearProjectImages(parsed.data);
      if (result.deletedCount > 0) notifyGalleryChanged({ kind: "cleared", count: result.deletedCount });
      log.info("cleared project generated images", {
        deletedCount: result.deletedCount,
        freedBytes: result.freedBytes,
      });
      return result;
    },

    async exportImageToPath(rawParams: ImageExportParams): Promise<ImageExportResult> {
      const parsed = imageExportParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        return { ok: false, error: "Invalid export request", errorCode: "image_export_invalid" };
      }
      const { imageId, targetPath, workspacePath } = parsed.data;
      const meta = store.getMeta(imageId);
      const data = await store.readOriginalBytes(imageId);
      if (!meta || !data) {
        return {
          ok: false,
          error: `Image ${imageId} was deleted from the gallery`,
          errorCode: IMAGE_DELETED_FROM_GALLERY_ERROR_CODE,
        };
      }
      try {
        const target = resolveExportTargetPath(targetPath, workspacePath);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, data);
        store.updateSavedWorkspacePath(imageId, target);
        return { ok: true, path: target, bytes: data.byteLength };
      } catch (error) {
        return { ok: false, error: errorMessageOf(error), errorCode: "image_export_failed" };
      }
    },

    async getImageMeta(imageId: string) {
      return store.getMeta(imageId);
    },

    dispose() {
      store.dispose();
    },
  };
}
