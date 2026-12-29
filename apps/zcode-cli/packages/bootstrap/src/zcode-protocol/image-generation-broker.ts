import { randomUUID } from "node:crypto";
import type { ImageGenerationPort } from "@zcode/contracts";
import {
  zcodeImageGenerateCancelResultSchema,
  zcodeImageGenerateResultSchema,
  zcodeImageInspectResultSchema,
  zcodeProtocolMethods,
  type ImageGenerateParams,
  type ImageGenerateResultItem,
  type ImageInspectParams,
} from "@zcode/shared";
import { projectIdFromDirectory } from "../app/paths.js";
import type { ZCodeProtocolAgentServerContext } from "./server-types.js";

const IMAGE_GENERATE_TIMEOUT_MS = 300_000;
const IMAGE_INSPECT_TIMEOUT_MS = 60_000;
const IMAGE_GENERATE_CANCEL_TIMEOUT_MS = 5_000;

interface ResolvedImageTarget {
  sessionId: string;
  workspaceKey: string;
  workspacePath: string;
  projectId?: string;
}

/**
 * 从会话记录补齐 workspace 上下文：原生工具与 Antigravity zcode-host 只携带 sessionId，
 * 目标工作区仍由 CLI 会话记录（与其它协议反向请求同一真相源）决定。
 */
function resolveImageTarget(
  context: ZCodeProtocolAgentServerContext,
  input: { sessionId: string; workspaceKey?: string; workspacePath?: string; projectId?: string },
): ResolvedImageTarget {
  const sessionId = input.sessionId?.trim();
  if (!sessionId) throw new Error("Image generation requires a sessionId");
  const record = context.sessions.get(sessionId);
  const workspacePath =
    input.workspacePath?.trim() || record?.workspace?.workspacePath?.trim() || "";
  if (!workspacePath) {
    throw new Error("Session workspace is unavailable for image generation");
  }
  const workspaceKey =
    input.workspaceKey?.trim() ||
    record?.workspace?.workspaceIdentity?.trim() ||
    workspacePath;
  const projectId = input.projectId?.trim() || projectIdFromDirectory(workspacePath) || undefined;
  return { sessionId, workspaceKey, workspacePath, projectId };
}

/**
 * 图片生成反向 RPC broker：把 GenerateImage / zcode_generate_image 转为
 * `interaction/imageGenerate`，把 InspectGeneratedImage / zcode_inspect_generated_image 转为
 * `interaction/imageInspect`，由 Host IImageGenerationService 唯一执行。
 */
export function createProtocolImageGenerationBroker(
  context: ZCodeProtocolAgentServerContext,
): ImageGenerationPort {
  return {
    async generate(input, options) {
      const target = resolveImageTarget(context, input);
      const requestId = input.requestId ?? randomUUID();
      const requests = input.requests;
      // 增量进度监听：Host 每张完成即发 notification，按 requestId 隔离派发，并发批次互不覆盖。
      const progressListeners = context.imageGenerateProgressListeners ?? (context.imageGenerateProgressListeners = new Map());
      let onProgress: ((index: number, item: unknown) => void) | undefined;
      if (options?.onItemSettled) {
        onProgress = (index, item) => options.onItemSettled?.(item as ImageGenerateResultItem, index);
        const bucket = progressListeners.get(requestId) ?? new Set<(index: number, item: unknown) => void>();
        bucket.add(onProgress);
        progressListeners.set(requestId, bucket);
      }
      // Intent 模式硬拒绝 save_to 写工作区：即使 ACP 直通跳过外部仲裁，也在 broker 层 fail-closed。
      const governanceMode =
        context.sessions.get(target.sessionId)?.app.runtime.getGovernanceMode?.() ??
        context.sessions.get(target.sessionId)?.defaultGovernanceMode ??
        "native";
      if (governanceMode === "intent" && requests.some((item) => Boolean(item.saveTo))) {
        return {
          ok: false,
          images: [],
          error:
            'Intent mode does not allow writing generated images into project workspace files via save_to. Ask the user to click "Save to project" on the image card, or delegate the write to an execution Worker.',
          errorCode: "intent_workspace_binary_write_disallowed",
        };
      }
      const params: ImageGenerateParams = {
        requestId,
        ...target,
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
        requests,
      };
      const signal = options?.signal;
      const cancel = () => {
        // 只取消 agent 侧 requestClient 会让 Host 的在途 HTTP 继续执行；显式发取消请求中止它。
        void context
          .requestClient(
            zcodeProtocolMethods.interactionImageGenerateCancel,
            { requestId },
            zcodeImageGenerateCancelResultSchema,
            { timeoutMs: IMAGE_GENERATE_CANCEL_TIMEOUT_MS },
          )
          .catch(() => undefined);
      };
      if (signal?.aborted) cancel();
      else signal?.addEventListener("abort", cancel, { once: true });
      try {
        return await context.requestClient(
          zcodeProtocolMethods.interactionImageGenerate,
          params,
          zcodeImageGenerateResultSchema,
          {
            ...(signal ? { signal } : {}),
            timeoutMs: IMAGE_GENERATE_TIMEOUT_MS,
          },
        );
      } finally {
        signal?.removeEventListener("abort", cancel);
        if (onProgress) {
          const bucket = progressListeners.get(requestId);
          bucket?.delete(onProgress);
          if (bucket && bucket.size === 0) progressListeners.delete(requestId);
        }
      }
    },
    async inspect(input, options) {
      const target = resolveImageTarget(context, input);
      const requestId = input.requestId ?? randomUUID();
      const params: ImageInspectParams = {
        requestId,
        sessionId: target.sessionId,
        workspaceKey: target.workspaceKey,
        workspacePath: target.workspacePath,
        imageIds: input.imageIds,
        ...(input.maxEdge !== undefined ? { maxEdge: input.maxEdge } : {}),
      };
      return await context.requestClient(
        zcodeProtocolMethods.interactionImageInspect,
        params,
        zcodeImageInspectResultSchema,
        {
          ...(options?.signal ? { signal: options.signal } : {}),
          timeoutMs: IMAGE_INSPECT_TIMEOUT_MS,
        },
      );
    },
  };
}
