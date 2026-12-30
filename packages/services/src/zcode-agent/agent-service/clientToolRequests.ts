import { GEN_UI_INSPECT_DEFAULT_WIDTH } from "@zcode/shared/gen-ui";
import {
  type ImageGenerateResultItem,
  type ZCodeProtocolTrace,
  resolveWorkspaceKey,
  zcodeBrowserListParamsSchema,
  zcodeBrowserExecuteParamsSchema,
  zcodeGenUiInspectParamsSchema,
  zcodeImageGenerateParamsSchema,
  zcodeImageGenerateCancelParamsSchema,
  zcodeImageInspectParamsSchema,
  zcodeWebSearchParamsSchema,
  zcodeWebFetchFallbackParamsSchema,
  zcodeWebFetchSummarizeParamsSchema,
  zcodeWebCrawlParamsSchema,
  zcodeWebCrawlCancelParamsSchema,
  zcodeCuaAppsParamsSchema,
  zcodeCuaOverlayParamsSchema,
  zcodeCuaTaskParamsSchema,
  CUA_DISABLED_ERROR_CODE,
  zcodeProtocolMethods,
  type ZCodeProtocolRequestId,
} from "@zcode/shared";
import type { ZCodeAgentWorkspaceTarget } from "../zcodeAgent.js";
import type { ZCodeProtocolClient } from "../zcodeProtocolClient.js";
import type { ZCodeAgentServiceContext } from "./types.js";

export interface ClientToolRequestContext {
  ctx: ZCodeAgentServiceContext;
  client: ZCodeProtocolClient;
  workspace: ZCodeAgentWorkspaceTarget;
  request: { id: ZCodeProtocolRequestId; method: string; params?: unknown; trace?: ZCodeProtocolTrace };
}

export function handleClientToolRequest({
  ctx,
  client,
  workspace,
  request,
}: ClientToolRequestContext): boolean {
  const { options, state } = ctx;
  const { activeImageGenerations } = state;

  // browser-use discovery：backend 在线状态与 plugin/skill 是否暴露是两层状态。
  // executor 缺省时返回空列表，禁止 facade 伪造 IAB available。
  if (request.method === zcodeProtocolMethods.interactionBrowserList) {
    const parsed = zcodeBrowserListParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/browserList params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const executor = options?.browserControlExecutor;
    if (!executor) {
      void client.respond(request.id, { browsers: [] });
      return true;
    }
    void executor
      .list(parsed.data)
      .then((browsers) => client.respond(request.id, { browsers }))
      .catch((error: unknown) => {
        void client.respondError(request.id, {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    return true;
  }

  // browser-use：agent 的 agent.browsers.* 经 interaction/browserExecute 到达这里。
  // 纯 RPC 中继——转发给 main（WebContentsView+CDP）执行后 respondResult，不 emitSessionEvent、
  // 不进 pending map（区别于 permission 的 UI 阻塞语义）。executor 缺省则 backend_unavailable。
  if (request.method === zcodeProtocolMethods.interactionBrowserExecute) {
    const parsed = zcodeBrowserExecuteParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/browserExecute params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const executor = options?.browserControlExecutor;
    if (!executor) {
      void client.respond(request.id, {
        ...(parsed.data.command.method === "openScope" && parsed.data.controlScopeId
          ? { scope: { id: parsed.data.controlScopeId, state: "rejected" } }
          : {}),
        ok: false,
        error: {
          code: "backend_unavailable",
          message: "browser control not available",
        },
        elapsedMs: 0,
      });
      return true;
    }
    void executor
      .execute({
        requestId: parsed.data.requestId,
        controlScopeId: parsed.data.controlScopeId,
        ...(parsed.data.browserId ? { browserId: parsed.data.browserId } : {}),
        ...(parsed.data.browserGeneration !== undefined
          ? { browserGeneration: parsed.data.browserGeneration }
          : {}),
        sessionId: parsed.data.sessionId,
        ...(parsed.data.turnId ? { turnId: parsed.data.turnId } : {}),
        workspaceKey: parsed.data.workspaceKey ?? resolveWorkspaceKey(workspace),
        workspacePath: parsed.data.workspacePath ?? workspace.workspacePath,
        ...((parsed.data.workspaceIdentity ?? workspace.workspaceIdentity)
          ? {
              workspaceIdentity: parsed.data.workspaceIdentity ?? workspace.workspaceIdentity,
            }
          : {}),
        ...(parsed.data.remoteSessionId
          ? { remoteSessionId: parsed.data.remoteSessionId }
          : {}),
        clientMode: parsed.data.clientMode ?? "desktop-continuous",
        sessionContext: parsed.data.sessionContext ?? "live",
        command: parsed.data.command,
      })
      .then((result) => client.respond(request.id, result))
      .catch((error: unknown) => {
        void client.respond(request.id, {
          ok: false,
          error: {
            code: "execution_error",
            message: error instanceof Error ? error.message : String(error),
          },
          elapsedMs: 0,
        });
      });
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionGenUiInspect) {
    const parsed = zcodeGenUiInspectParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/genUiInspect params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const executor = options?.genUiInspectExecutor;
    if (!executor) {
      void client.respond(request.id, {
        ok: false,
        viewportWidth: parsed.data.width ?? GEN_UI_INSPECT_DEFAULT_WIDTH,
        contentWidth: 0,
        contentHeight: 0,
        horizontalOverflowPx: 0,
        theme: parsed.data.theme ?? "dark",
        runtimeErrors: [],
        layoutIssues: [],
        undefinedCssVars: [],
        invisibleVisualElements: 0,
        zeroSizeMediaCount: 0,
        error: "Gen UI sandbox inspector is not available in this environment",
      });
      return true;
    }
    void executor(parsed.data)
      .then((result) => client.respond(request.id, result))
      .catch((error: unknown) => {
        void client.respond(request.id, {
          ok: false,
          viewportWidth: parsed.data.width ?? GEN_UI_INSPECT_DEFAULT_WIDTH,
          contentWidth: 0,
          contentHeight: 0,
          horizontalOverflowPx: 0,
          theme: parsed.data.theme ?? "dark",
          runtimeErrors: [],
          layoutIssues: [],
          undefinedCssVars: [],
          invisibleVisualElements: 0,
          zeroSizeMediaCount: 0,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return true;
  }

  // 工单 02：CUA 反向请求（CLI → Host）。
  if (request.method === zcodeProtocolMethods.interactionCuaApps) {
    const parsed = zcodeCuaAppsParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/cuaApps params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const driver = options?.resolveCuaDriverService?.();
    if (!driver) {
      void client.respond(request.id, {
        ok: false,
        apps: [],
        error: {
          code: CUA_DISABLED_ERROR_CODE,
          message: "CUA driver service is unavailable on this host",
        },
      });
      return true;
    }
    void driver
      .listApps(parsed.data.request)
      .then((result) => client.respond(request.id, result))
      .catch((error: unknown) => {
        void client.respond(request.id, {
          ok: false,
          apps: [],
          error: {
            code: "driver_error",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      });
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionCuaOverlay) {
    const parsed = zcodeCuaOverlayParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/cuaOverlay params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const executor = options?.cuaOverlayExecutor;
    if (!executor) {
      void client.respond(request.id, {
        ok: false,
        error: {
          code: "overlay_unavailable",
          message: "CUA overlay host bridge is not available",
        },
      });
      return true;
    }
    void executor(parsed.data.command)
      .then((result) => client.respond(request.id, result))
      .catch((error: unknown) => {
        void client.respond(request.id, {
          ok: false,
          error: {
            code: "overlay_error",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      });
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionCuaTask) {
    const parsed = zcodeCuaTaskParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/cuaTask params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    // 旧自研 TS cua-brain 已退役，保留协议方法返回结构化不可用提示。
    void client.respond(request.id, {
      ok: false,
      action: parsed.data.request.action,
      status: "failed",
      error: {
        code: CUA_DISABLED_ERROR_CODE,
        message: "Legacy CUA brain service has been retired; use cua_driver MCP instead",
      },
    });
    return true;
  }

  // 原生图片生成反向请求（CLI → Host）。
  if (request.method === zcodeProtocolMethods.interactionWebSearch) {
    const parsed = zcodeWebSearchParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/webSearch params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const service = options?.webSearchService;
    if (!service) {
      void client.respond(request.id, { handled: false, fallbackToNative: true, results: [] });
      return true;
    }
    void service
      .search(parsed.data)
      .then((result) => void client.respond(request.id, result))
      .catch((error: unknown) => {
        void client.respond(request.id, {
          handled: false,
          fallbackToNative: true,
          results: [],
          error: error instanceof Error ? error.message : String(error),
          errorCode: "web_search_failed",
        });
      });
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionWebFetchFallback) {
    const parsed = zcodeWebFetchFallbackParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/webFetchFallback params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const service = options?.webSearchService;
    if (!service) {
      void client.respond(request.id, { handled: false });
      return true;
    }
    void service
      .fetchFallback(parsed.data)
      .then((result) => void client.respond(request.id, result))
      .catch((error: unknown) => {
        void client.respond(request.id, {
          handled: false,
          error: error instanceof Error ? error.message : String(error),
          errorCode: "web_fetch_fallback_failed",
        });
      });
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionWebFetchSummarize) {
    const parsed = zcodeWebFetchSummarizeParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/webFetchSummarize params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const service = options?.webSearchService;
    if (!service) {
      void client.respond(request.id, { handled: false });
      return true;
    }
    void service
      .summarizeWebFetch(parsed.data)
      .then((result) => void client.respond(request.id, result))
      .catch((error: unknown) => {
        void client.respond(request.id, {
          handled: false,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionWebCrawl) {
    const parsed = zcodeWebCrawlParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/webCrawl params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const service = options?.webSearchService;
    if (!service) {
      void client.respond(request.id, {
        handled: true,
        action: parsed.data.action,
        error: "WebCrawl service is unavailable in this environment",
        errorCode: "web_crawl_unavailable",
      });
      return true;
    }
    void service
      .crawl(parsed.data)
      .then((result) => void client.respond(request.id, result))
      .catch((error: unknown) => {
        void client.respond(request.id, {
          handled: true,
          action: parsed.data.action,
          error: error instanceof Error ? error.message : String(error),
          errorCode: "web_crawl_failed",
        });
      });
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionWebCrawlCancel) {
    const parsed = zcodeWebCrawlCancelParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/webCrawlCancel params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const service = options?.webSearchService;
    if (!service) {
      void client.respond(request.id, { cancelled: false });
      return true;
    }
    void service
      .cancelCrawl(parsed.data)
      .then((result) => void client.respond(request.id, result))
      .catch(() => void client.respond(request.id, { cancelled: false }));
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionImageGenerate) {
    const parsed = zcodeImageGenerateParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/imageGenerate params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const service = options?.imageGenerationService;
    if (!service) {
      void client.respond(request.id, {
        ok: false,
        images: [],
        error: "Image generation service is not available in this environment",
        errorCode: "image_generation_unavailable",
      });
      return true;
    }
    const requestId = parsed.data.requestId;
    const controller = new AbortController();
    if (requestId) activeImageGenerations.set(requestId, controller);
    // 增量进度：每张完成即向 agent 推送通知（fire-and-forget，不阻塞主响应）。
    const notifyItemSettled = (item: ImageGenerateResultItem, index: number) => {
      if (controller.signal.aborted) return;
      void client
        .notify(zcodeProtocolMethods.imageGenerateProgress, {
          requestId: requestId ?? "",
          index,
          result: item,
        })
        .catch(() => undefined);
    };
    void service
      .generate(parsed.data, {
        signal: controller.signal,
        ...(requestId ? { onItemSettled: notifyItemSettled } : {}),
      })
      .then((result) => {
        if (!controller.signal.aborted) void client.respond(request.id, result);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          void client.respond(request.id, {
            ok: false,
            images: [],
            error: error instanceof Error ? error.message : String(error),
            errorCode: "image_generation_failed",
          });
        }
      })
      .finally(() => {
        if (requestId && activeImageGenerations.get(requestId) === controller) {
          activeImageGenerations.delete(requestId);
        }
      });
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionImageGenerateCancel) {
    const parsed = zcodeImageGenerateCancelParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/imageGenerateCancel params",
      });
      return true;
    }
    const controller = activeImageGenerations.get(parsed.data.requestId);
    controller?.abort();
    if (controller) activeImageGenerations.delete(parsed.data.requestId);
    void client.respond(request.id, { cancelled: Boolean(controller) });
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionImageInspect) {
    const parsed = zcodeImageInspectParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/imageInspect params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const service = options?.imageGenerationService;
    if (!service) {
      void client.respond(request.id, {
        ok: false,
        images: [],
        deletedIds: [],
        summary: "Image generation service is not available in this environment",
        error: "Image generation service is not available in this environment",
        errorCode: "image_generation_unavailable",
      });
      return true;
    }
    void service
      .inspectImages(parsed.data)
      .then((result) => client.respond(request.id, result))
      .catch((error: unknown) => {
        void client.respond(request.id, {
          ok: false,
          images: [],
          deletedIds: [],
          summary: "Image inspection failed",
          error: error instanceof Error ? error.message : String(error),
          errorCode: "image_inspect_failed",
        });
      });
    return true;
  }

  return false;
}
