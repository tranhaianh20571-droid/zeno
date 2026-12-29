// 工单 02：CLI 侧 CUA 反向 RPC broker。
// - CLI → Host：interaction/cuaApps | cuaOverlay | cuaTask（实现 CuaPort，供原生 Core 3 工具调用）；
// - Host → CLI：interaction/cuaModel（由 CLI server dispatchRequest 调用 handleProtocolCuaModelRequest，
//   复用 adapters/src/model 的适配器/凭据/OAuth/cacheControl/thinking/媒体预算/重试/代理）。
import { randomUUID } from "node:crypto";
import type {
  CuaModelPort,
  CuaPort,
  CuaSteerPort,
  CuaSteerResult,
  CuaSteerTarget,
  ModelSelection,
} from "@zcode/contracts";
import {
  CUA_DISABLED_ERROR_CODE,
  cuaModelResultSchema,
  zcodeCuaAppsParamsSchema,
  zcodeCuaAppsResultSchema,
  zcodeCuaModelParamsSchema,
  zcodeCuaOverlayParamsSchema,
  zcodeCuaOverlayResultSchema,
  zcodeCuaTaskParamsSchema,
  zcodeCuaTaskResultSchema,
  type CuaModelRequest,
  type CuaModelResult,
  type CuaQueueStatus,
  type CuaTaskResult,
  zcodeProtocolMethods,
} from "@zcode/shared";
import type {
  ZCodeProtocolAgentServerContext,
  ZCodeProtocolSessionRecord,
} from "./server-types.js";

function unavailableError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: "cua_unavailable",
    message: `CUA Host service is unavailable: ${message}`,
  };
}

/** CLI → Host 的 CUA 端口（原生 Core 3 工具与 Antigravity zcode-host 共用）。 */
export function createProtocolCuaBroker(
  context: ZCodeProtocolAgentServerContext,
  // 归属会话解析器（与 automation-port/offpeak-port 同规则）：单 CLI 连接承载多个本地 workspace 时，
  // Host routeClientMessage 只认 params 顶层 workspace；不传则多 workspace 共享连接下必被拒。
  resolveOwnSession?: () => ZCodeProtocolSessionRecord | undefined,
): CuaPort {
  // 根因（2026-12-28）：CUA 反向请求此前不带 workspace，多 workspace 共享 CLI 时 Host 返回
  // -32602 "Request workspace is not owned by this CLI"。仅在 Host 握手声明 sessionWorkspaceRouting
  // 后附带（旧 Host 严格 schema 不认新字段）；缺归属 fail-closed，由各方法 catch 转成 cua_unavailable。
  const requestClient: typeof context.requestClient = (...args) => {
    if (!context.sessionWorkspaceRoutingEnabled) return context.requestClient(...args);
    const workspace = resolveOwnSession?.()?.workspace;
    if (!workspace) throw new Error("Session workspace is unavailable");
    const [method, params, schema, ...options] = args;
    return context.requestClient(method, { ...(params as object), workspace }, schema, ...options);
  };
  return {
    async apps(request) {
      const params = zcodeCuaAppsParamsSchema.parse({
        requestId: randomUUID(),
        request: {
          ...request,
          includeWindows: request.includeWindows ?? true,
          includeDoctor: request.includeDoctor ?? false,
        },
      });
      try {
        return await requestClient(
          zcodeProtocolMethods.interactionCuaApps,
          params,
          zcodeCuaAppsResultSchema,
          { timeoutMs: 10_000 },
        );
      } catch (error) {
        return { ok: false, apps: [], error: unavailableError(error) };
      }
    },
    async overlay(command) {
      const params = zcodeCuaOverlayParamsSchema.parse({
        requestId: randomUUID(),
        command,
      });
      try {
        return await requestClient(
          zcodeProtocolMethods.interactionCuaOverlay,
          params,
          zcodeCuaOverlayResultSchema,
          { timeoutMs: 10_000 },
        );
      } catch (error) {
        return { ok: false, error: unavailableError(error) };
      }
    },
    async task(request) {
      const params = zcodeCuaTaskParamsSchema.parse({
        requestId: randomUUID(),
        request,
      });
      try {
        // CuaTask 不设墙钟超时：调度器 FIFO 等待不扣预算，取消由调用方 AbortSignal 驱动。
        return await requestClient(
          zcodeProtocolMethods.interactionCuaTask,
          params,
          zcodeCuaTaskResultSchema,
        );
      } catch (error) {
        return { ok: false, action: request.action, error: unavailableError(error) };
      }
    },
  };
}

/**
 * 根因（2026-12-28）：设置页显式 cuaVisualModel 只给 { providerId, modelId }，缺少
 * ModelSelection.options.reasoningLevel；模型工厂严格校验直接抛
 * "Reasoning level is required for <provider>/<model>"，此前被快慢脑折叠为
 * "fast model returned empty response"。这里按进程 provider registry 取该模型最低公开档位补齐
 * （与 generateCuaModel 绑定最低档位的策略一致）；模型不存在时不补，让模型目录校验错误原样透出。
 */
function completeCuaModelSelection(
  context: ZCodeProtocolAgentServerContext,
  selection: ModelSelection,
): ModelSelection {
  if (selection.options?.reasoningLevel) return selection;
  const model = context.deps?.providerRegistry?.getModel(selection.providerId, selection.modelId);
  const reasoningLevel = model?.config.optionSpecs.reasoningLevel.values[0];
  if (!reasoningLevel) return selection;
  return { ...selection, options: { ...selection.options, reasoningLevel } };
}

/** 启动竞态等待：主窗恢复的会话物化前，显式 cuaVisualModel 请求最多等待此时长。 */
const CUA_MODEL_SESSION_WAIT_MS = 3_000;
const CUA_MODEL_SESSION_POLL_MS = 100;

/**
 * 解析 interaction/cuaModel 使用的会话 runtime。
 * 根因（2026-12-28）：桌面语音指挥（origin.sessionId="desktop-voice-command"）与画笔桌面执行
 * （"screen-ink"）创建的 CuaTask 不是 ZCode 会话，context.sessions 查不到对应 record，导致
 * interaction/cuaModel 返回 session_not_found、快慢脑每个任务都以空响应失败。显式 cuaVisualModel
 * 时模型选择不依赖该会话（provider registry 为 CLI 进程级），借用任一活跃会话的 runtime 生成模型；
 * 若 CLI 刚启动、主窗恢复的会话尚未物化（实测有 0.3s 级竞态），短等会话出现再继续。
 * 未显式指定模型时必须命中真实会话（需要读取该会话的模型选择），不做借用。
 */
async function resolveCuaModelRecord(
  context: ZCodeProtocolAgentServerContext,
  request: CuaModelRequest,
): Promise<ZCodeProtocolSessionRecord | undefined> {
  const direct = context.sessions.get(request.sessionId);
  if (direct) return direct;
  if (request.model === undefined) return undefined;
  const deadline = Date.now() + CUA_MODEL_SESSION_WAIT_MS;
  for (;;) {
    const borrowed = [...context.sessions.values()].at(-1);
    if (borrowed) return borrowed;
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, CUA_MODEL_SESSION_POLL_MS));
  }
}

/**
 * Host → CLI 的模型端口调用处理（interaction/cuaModel）。
 * 返回结构化结果；API Key 绝不返回 Host 或落日志。
 */
export async function handleProtocolCuaModelRequest(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<CuaModelResult> {
  const parsed = zcodeCuaModelParamsSchema.safeParse(rawParams);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: "invalid_params",
        message: parsed.error.issues[0]?.message ?? "Invalid interaction/cuaModel params",
      },
    };
  }
  const request: CuaModelRequest = parsed.data.request;
  const record = await resolveCuaModelRecord(context, request);
  if (!record) {
    return {
      ok: false,
      error: {
        code: "session_not_found",
        message: `No active CLI session ${request.sessionId} for CUA model request`,
      },
    };
  }
  const rawSelection: ModelSelection | undefined =
    request.model !== undefined
      ? { providerId: request.model.providerId, modelId: request.model.modelId }
      : (record.app.runtime.getSessionModelSelection() ?? record.restoredModelSelection);
  if (!rawSelection) {
    return {
      ok: false,
      error: {
        code: "no_model_selected",
        message: "No model selected for CUA brain request; select cuaVisualModel or a session model",
      },
    };
  }
  const selection = completeCuaModelSelection(context, rawSelection);
  try {
    const result = await record.app.runtime.generateCuaModel(
      {
        selection,
        ...(request.system !== undefined ? { system: request.system } : {}),
        messages: request.messages.map((message) => ({
          role: message.role,
          content: message.content.map((part) =>
            part.type === "text"
              ? { type: "text" as const, text: part.text }
              : {
                  type: "image" as const,
                  mediaType: part.mediaType,
                  ...(part.dataBase64 ? { dataBase64: part.dataBase64 } : {}),
                  ...(part.artifactId ? { artifactId: part.artifactId } : {}),
                  ...(part.path ? { path: part.path } : {}),
                },
          ),
        })),
        ...(request.tools?.length ? { tools: request.tools } : {}),
        ...(request.toolChoice ? { toolChoice: request.toolChoice } : {}),
        ...(request.stream !== undefined ? { stream: request.stream } : {}),
        maxOutputTokens: request.maxOutputTokens,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.responseFormat ? { responseFormat: request.responseFormat } : {}),
        purpose: request.purpose,
      },
      { traceContext: record.traceContext },
    );
    return cuaModelResultSchema.parse({
      ok: true,
      text: result.text,
      ...(result.toolCalls?.length ? { toolCalls: result.toolCalls } : {}),
      usage: result.usage,
      finishReason: result.finishReason,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && error.name === "CuaModelTemperatureRejectedError") {
      return {
        ok: false,
        temperatureRejected: true,
        error: { code: "temperature_rejected", message },
      };
    }
    return {
      ok: false,
      error: { code: "model_error", message },
    };
  }
}


/** CLI → Host 的统一 CUA 纠偏端口（V4 steerWorker(cuaTaskId) 路由到 Host CuaSteerService）。 */
export function createProtocolCuaSteerBroker(
  context: ZCodeProtocolAgentServerContext,
): CuaSteerPort {
  // 根因（2026-12-28）：V4 steerWorker(cuaTaskId) 走 interaction/cuaTask 时同样不带 workspace，
  // 多 workspace 共享 CLI 连接下会被 Host 拒为 -32602；按 target.sessionId 在 context.sessions
  // 解析归属 workspace（V4 handler 已用同一 map 校验 record 存在），仅在 Host 声明能力时附带。
  const requestTask = async (
    request: Record<string, unknown>,
    target?: CuaSteerTarget,
  ): Promise<CuaTaskResult> => {
    let workspace: ZCodeProtocolSessionRecord["workspace"] | undefined;
    if (context.sessionWorkspaceRoutingEnabled) {
      workspace = target?.sessionId ? context.sessions.get(target.sessionId)?.workspace : undefined;
      if (!workspace) throw new Error("Session workspace is unavailable");
    }
    const params = zcodeCuaTaskParamsSchema.parse({
      requestId: randomUUID(),
      ...(workspace ? { workspace } : {}),
      request,
    });
    return await context.requestClient(
      zcodeProtocolMethods.interactionCuaTask,
      params,
      zcodeCuaTaskResultSchema,
    );
  };
  const mapResult = (taskId: string, result: CuaTaskResult): CuaSteerResult => {
    if (result.ok) {
      return { ok: true, status: result.summary === "duplicate" ? "duplicate" : "accepted", taskId };
    }
    const code = result.error?.code;
    if (code === "stale_task" || code === "task_not_found") {
      return {
        ok: false,
        status: "staleTask",
        taskId,
        ...(result.error?.message ? { message: result.error.message } : {}),
      };
    }
    return {
      ok: false,
      status: "failed",
      taskId,
      ...(result.error?.message ? { message: result.error.message } : {}),
    };
  };
  return {
    async steer(target: CuaSteerTarget) {
      try {
        const result = await requestTask({
          action: "steer",
          taskId: target.taskId,
          steer: target.input,
          ...(target.sessionId || target.workspaceKey
            ? {
                origin: {
                  sessionId: target.sessionId ?? "cua-steer",
                  ...(target.workspaceKey ? { workspaceKey: target.workspaceKey } : {}),
                },
              }
            : {}),
        }, target);
        return mapResult(target.taskId, result);
      } catch (error) {
        return { ok: false, status: "failed", taskId: target.taskId, message: unavailableError(error).message };
      }
    },
    async softPause(taskId) {
      return {
        ok: false,
        status: "failed",
        taskId,
        message: "softPause is only available through the Host CuaSteerService",
      };
    },
    async resume(taskId) {
      return {
        ok: false,
        status: "failed",
        taskId,
        message: "resume is only available through the Host CuaSteerService",
      };
    },
    async abortTask(taskId) {
      try {
        const result = await requestTask({ action: "stop", taskId });
        return mapResult(taskId, result);
      } catch (error) {
        return { ok: false, status: "failed", taskId, message: unavailableError(error).message };
      }
    },
    async getQueueStatus(): Promise<CuaQueueStatus> {
      try {
        const result = await requestTask({ action: "status" });
        if (result.queue) return result.queue;
      } catch {
        // fall through
      }
      return { active: null, queued: [], queuedCount: 0 };
    },
  };
}

export const CUA_MODEL_DISABLED_RESULT: CuaModelResult = {
  ok: false,
  error: {
    code: CUA_DISABLED_ERROR_CODE,
    message: "CUA model port is unavailable on this host",
  },
};

export type { CuaModelPort };
