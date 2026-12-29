import type {
  ImageClearProjectParams,
  ImageDeleteParams,
  ImageDeleteResult,
  ImageExportParams,
  ImageExportResult,
  ImageGalleryItem,
  ImageGalleryListResult,
  ImageGalleryQuery,
  ImageGalleryStats,
  ImageGenerateParams,
  ImageGenerateResult,
  ImageGenerateResultItem,
  ImageGenerationConfigPatch,
  ImageGenerationPublicConfig,
  ImageInspectParams,
  ImageInspectResult,
  ImageReadParams,
  ImageReadResult,
  ImageTestConnectionParams,
  ImageTestConnectionResult,
  ImageTestGenerateParams,
  ImageTestGenerateResult,
} from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * 原生图片生成 Host 服务的唯一接口。
 * 单写进程：只有 Host 侧实现可以读写 {dataBaseDir}/.zcode/v2/generated-images/ 与 index.sqlite。
 * UI 与 CLI 一律经此契约读取/管理，绝不直接访问磁盘或 SQLite。
 */
export interface IImageGenerationService {
  /** 读取公开配置（apiKey 仅返回 hasApiKey / apiKeyMasked）。 */
  getConfig(): Promise<ImageGenerationPublicConfig>;
  /** 保存配置 patch；apiKey 留空保留已存 Key，clearApiKey 显式清空。 */
  updateConfig(patch: ImageGenerationConfigPatch): Promise<ImageGenerationPublicConfig>;
  /** 批量生图：1..4 项，客户端 n=1 有界并发，局部成功保留。 */
  generate(
    input: ImageGenerateParams,
    options?: {
      signal?: AbortSignal;
      /** 每张完成（成功或失败）即回调，供 Host 推送增量工具进度事件。 */
      onItemSettled?: (item: ImageGenerateResultItem, index: number) => void;
    },
  ): Promise<ImageGenerateResult>;
  /** 免费连通检测：GET {baseUrl}/models。 */
  testConnection(input?: ImageTestConnectionParams): Promise<ImageTestConnectionResult>;
  /** 实测生图（static / gif）；结果绝不写入图片库。 */
  testGenerate(input?: ImageTestGenerateParams): Promise<ImageTestGenerateResult>;
  /** 按需验图：1 张压缩图 / 2x2 Contact Sheet / GIF 关键帧条带。 */
  inspectImages(input: ImageInspectParams, options?: { signal?: AbortSignal }): Promise<ImageInspectResult>;
  listGallery(query?: ImageGalleryQuery): Promise<ImageGalleryListResult>;
  getGalleryStats(): Promise<ImageGalleryStats>;
  readImage(input: ImageReadParams): Promise<ImageReadResult>;
  deleteImages(input: ImageDeleteParams): Promise<ImageDeleteResult>;
  clearProjectImages(input: ImageClearProjectParams): Promise<ImageDeleteResult>;
  exportImageToPath(input: ImageExportParams): Promise<ImageExportResult>;
  /** 仅测试/诊断使用：返回某张图片的完整元数据。 */
  getImageMeta?(imageId: string): Promise<ImageGalleryItem | null>;
}

export const IImageGenerationService = createServiceDescriptor<IImageGenerationService>(
  ServiceChannels.ImageGeneration,
);
