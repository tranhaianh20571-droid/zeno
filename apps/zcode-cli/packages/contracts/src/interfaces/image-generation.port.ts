import type {
  ImageGenerateResult,
  ImageGenerateResultItem,
  ImageGenerationRequestItem,
  ImageInspectResult,
} from "@zcode/shared";

/**
 * 原生图片生成/按需验图端口：由 Host 侧 IImageGenerationService 唯一执行。
 * 上下文缺席字段由协议 broker 从会话记录补齐（sessionId/workspacePath/workspaceKey/projectId）。
 */
export interface ImageGenerationPort {
  generate(
    input: {
      sessionId: string;
      workspaceKey?: string;
      workspacePath?: string;
      projectId?: string;
      toolCallId?: string;
      requestId?: string;
      requests: ImageGenerationRequestItem[];
    },
    options?: {
      signal?: AbortSignal;
      /** 增量进度：每张完成（成功或失败）即回调（经 interaction/imageGenerateProgress 通知转发）。 */
      onItemSettled?: (item: ImageGenerateResultItem, index: number) => void;
    },
  ): Promise<ImageGenerateResult>;
  inspect(
    input: {
      sessionId: string;
      workspaceKey?: string;
      workspacePath?: string;
      requestId?: string;
      imageIds: string[];
      maxEdge?: number;
    },
    options?: { signal?: AbortSignal },
  ): Promise<ImageInspectResult>;
}
