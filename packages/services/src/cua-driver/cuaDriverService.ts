// Host 唯一所有者 ICuaDriverService：desktop-local 守卫、fail-closed disabled、真实 delta 树、ActionResult 消费。
import {
  CUA_BACKGROUND_UNAVAILABLE_ERROR_CODE,
  CUA_DISABLED_ERROR_CODE,
  CUA_DRIVER_CONTROL_PIPE_ENV,
  CUA_FOREGROUND_GRANT_REQUIRED_ERROR_CODE,
  CUA_MCP_TOKEN_ENV,
  CUA_MCP_URL_ENV,
  CUA_WINDOW_MINIMIZED_ERROR_CODE,
  createCuaDisabledActionResult,
  createCuaDisabledError,
  cuaAppsResultSchema,
  cuaBringToFrontResultSchema,
  cuaCaptureWindowResultSchema,
  cuaDriverDoctorResultSchema,
  cuaGetWindowStateResultSchema,
  cuaRunStepsResultSchema,
  cuaValueReadbackResultSchema,
  type CuaActionResult,
  type CuaAppsRequest,
  type CuaAppsResult,
  type CuaBringToFrontRequest,
  type CuaBringToFrontResult,
  type CuaCaptureWindowRequest,
  type CuaCaptureWindowResult,
  type CuaDriverDoctorResult,
  type CuaError,
  type CuaForegroundGrant,
  type CuaForegroundGrantRequest,
  type CuaGetWindowStateRequest,
  type CuaGetWindowStateResult,
  type CuaOcclusionCheckRequest,
  type CuaOcclusionCheckResult,
  type CuaRunStepsRequest,
  type CuaRunStepsResult,
  type CuaValueReadbackRequest,
  type CuaValueReadbackResult,
} from "@zcode/shared";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { consumeActionResult, classifyValueReadback } from "./actionResult.js";
import type { ICuaDriverService, CuaDriverTransport } from "./contracts.js";
import {
  CuaForegroundGrantController,
  type CuaForegroundGrantControllerOptions,
} from "./foregroundController.js";
import {
  CuaOcclusionEvaluator,
  type CuaOcclusionSnapshot,
} from "./occlusion.js";
import { PipeCuaDriverTransport } from "./pipeTransport.js";
import { applyWindowStateQuery, type CuaTreeSnapshot } from "./treeState.js";

export const CUA_DESKTOP_LOCAL_AUTHORITY = "desktop-local";

export interface CuaDriverServiceOptions {
  /** 实时读取设置（cuaEnabled 为唯一总开关）。 */
  getSettings: () => Promise<{ cuaEnabled?: boolean }>;
  /** 仅 `desktop-local` 启用；远端 SSH/WSL/Docker 与 standalone server 恒 fail-closed。 */
  serviceAuthorityMode?: string;
  /** 测试/嵌入宿主注入传输；缺省按环境变量 pipe 路径创建 PipeCuaDriverTransport。 */
  transport?: CuaDriverTransport;
  /** 私有 pipe 路径；缺省读 `ZCODE_CUA_DRIVER_CONTROL_PIPE`。 */
  pipePath?: string;
  now?: () => number;
  foregroundController?: CuaForegroundGrantController;
  foregroundControllerOptions?: CuaForegroundGrantControllerOptions;
  logger?: Pick<ReturnType<typeof createServiceLogger>, "debug" | "info" | "warn" | "error">;
}

function disabledDoctor(
  reason: string,
  authority: CuaDriverDoctorResult["authority"],
  status: CuaDriverDoctorResult["status"],
): CuaDriverDoctorResult {
  return {
    available: false,
    ...(status ? { status } : {}),
    platform: process.platform,
    agplPerceptionLoaded: false,
    authority,
    reason,
    checkedAt: Date.now(),
  };
}

/**
 * 创建 Host `ICuaDriverService`：
 * - 仅当 `serviceAuthorityMode === "desktop-local"` 且 `cuaEnabled === true` 时连接守护进程；
 * - 其余情况（关闭总开关、远端/standalone、无 pipe、驱动不可用）一律 fail-closed 返回结构化 disabled / 不可用结果；
 * - 严禁加载 AGPL cua-perception（doctor 结果强制 `agplPerceptionLoaded: false`，异常声明直接拒绝）。
 */
export function createCuaDriverService(options: CuaDriverServiceOptions): ICuaDriverService {
  const now = options.now ?? Date.now;
  const foregroundController =
    options.foregroundController ?? new CuaForegroundGrantController(options.foregroundControllerOptions);
  const lastSnapshots = new Map<string, CuaTreeSnapshot>();
  let lazyTransport: CuaDriverTransport | undefined;

  const resolveTransport = (): CuaDriverTransport | undefined => {
    if (options.transport) return options.transport;
    if (lazyTransport) return lazyTransport;
    const pipePath = options.pipePath ?? process.env[CUA_DRIVER_CONTROL_PIPE_ENV]?.trim();
    if (!pipePath) return undefined;
    lazyTransport = new PipeCuaDriverTransport({ pipePath });
    return lazyTransport;
  };

  const occlusionEvaluator = new CuaOcclusionEvaluator({
    now,
    loadSnapshot: async () => {
      const transport = resolveTransport();
      if (!transport) return undefined;
      return await transport.getZOrder();
    },
  });

  type Gate =
    | { allowed: true; transport: CuaDriverTransport }
    | { allowed: false; error: CuaError; doctor: CuaDriverDoctorResult };

  const resolveGate = async (): Promise<Gate> => {
    if (options.serviceAuthorityMode !== CUA_DESKTOP_LOCAL_AUTHORITY) {
      const reason = "cua-driver is only available in desktop-local authority (remote/standalone fail-closed)";
      return {
        allowed: false,
        error: createCuaDisabledError(reason),
        doctor: disabledDoctor(reason, "remote-fail-closed", "remote_blocked"),
      };
    }
    let settings: { cuaEnabled?: boolean };
    try {
      settings = await options.getSettings();
    } catch (error) {
      const reason = `failed to read cuaEnabled: ${error instanceof Error ? error.message : String(error)}`;
      return {
        allowed: false,
        error: createCuaDisabledError(reason),
        doctor: disabledDoctor(reason, "disabled", "disabled"),
      };
    }
    if (settings.cuaEnabled !== true) {
      return {
        allowed: false,
        error: createCuaDisabledError(),
        doctor: disabledDoctor(
          "Computer Use is disabled (cuaEnabled=false).",
          "disabled",
          "disabled",
        ),
      };
    }
    const transport = resolveTransport();
    if (!transport) {
      const reason = `cua-driver control pipe unavailable (${CUA_DRIVER_CONTROL_PIPE_ENV} not set)`;
      return {
        allowed: false,
        error: {
          code: "driver_unavailable",
          message: reason,
          retryable: true,
        },
        doctor: disabledDoctor(reason, "desktop-local", "not_installed"),
      };
    }
    return { allowed: true, transport };
  };

  const disabledError = (error: CuaError): CuaError => error;

  const service: ICuaDriverService = {
    async doctor(): Promise<CuaDriverDoctorResult> {
      // 懒启架构下冷启动不再拉起旧命名管道守护进程；优先经 Main 懒启桥 POST /doctor 做一次性无常驻探活，
      // 避免设置页误报 `connect ENOENT \\.\pipe\zcode-cua-driver-*`。
      const mcpUrl = process.env[CUA_MCP_URL_ENV]?.trim();
      const mcpToken = process.env[CUA_MCP_TOKEN_ENV]?.trim();
      if (options.serviceAuthorityMode === CUA_DESKTOP_LOCAL_AUTHORITY && mcpUrl && mcpToken) {
        let allowed = false;
        try {
          allowed = (await options.getSettings()).cuaEnabled === true;
        } catch {
          allowed = false;
        }
        if (!allowed) {
          return disabledDoctor("Computer Use is disabled (cuaEnabled=false).", "disabled", "disabled");
        }
        try {
          const doctorUrl = new URL("/doctor", mcpUrl);
          if (doctorUrl.protocol === "http:" && (doctorUrl.hostname === "127.0.0.1" || doctorUrl.hostname === "::1" || doctorUrl.hostname === "[::1]")) {
            const response = await fetch(doctorUrl, {
              method: "POST",
              headers: { Authorization: `Bearer ${mcpToken}` },
              signal: AbortSignal.timeout(6_000),
            });
            if (response.ok) {
              const parsed = cuaDriverDoctorResultSchema.parse(await response.json());
              return {
                ...parsed,
                status: parsed.status ?? (parsed.available ? "ready" : "pipe_error"),
                agplPerceptionLoaded: false,
                checkedAt: parsed.checkedAt ?? now(),
              };
            }
          }
        } catch (error) {
          return disabledDoctor(
            `doctor failed: ${error instanceof Error ? error.message : String(error)}`,
            "desktop-local",
            "pipe_error",
          );
        }
      }
      const gate = await resolveGate();
      if (!gate.allowed) return gate.doctor;
      try {
        const result = cuaDriverDoctorResultSchema.parse(await gate.transport.doctor());
        if ((result as { agplPerceptionLoaded?: unknown }).agplPerceptionLoaded === true) {
          return {
            ...disabledDoctor("AGPL cua-perception is forbidden", "desktop-local", "agpl_rejected"),
            executablePath: result.executablePath,
          };
        }
        return {
          ...result,
          status: result.status ?? (result.available ? "ready" : "pipe_error"),
          agplPerceptionLoaded: false,
          authority: "desktop-local",
          checkedAt: result.checkedAt ?? now(),
        };
      } catch (error) {
        return disabledDoctor(
          `doctor failed: ${error instanceof Error ? error.message : String(error)}`,
          "desktop-local",
          "pipe_error",
        );
      }
    },

    async getWindowState(request: CuaGetWindowStateRequest): Promise<CuaGetWindowStateResult> {
      const gate = await resolveGate();
      if (!gate.allowed) {
        return { ok: false, error: disabledError(gate.error) };
      }
      try {
        const raw = await gate.transport.getWindowState(request);
        const parsed = cuaGetWindowStateResultSchema.parse(raw);
        if (!parsed.ok) return parsed;
        const key = `${request.pid}:${String(request.windowId)}`;
        const previous = request.since === "latest" ? lastSnapshots.get(key) : undefined;
        const currentNodes = (parsed.treeMarkdown ?? "")
          .split("\n")
          .map((line) => line.trimEnd())
          .filter((line) => line.length > 0);
        const stateId = parsed.stateId ?? `state_${request.pid}_${String(request.windowId)}_${now()}`;
        const current: CuaTreeSnapshot = {
          stateId,
          nodes: currentNodes,
          ...(parsed.minimized === true ? { minimized: true } : {}),
        };
        // 若 daemon 返回的是伪 delta（isDelta 但无真实 added/removed/changed）或未提供 delta，则 Host 补真实 delta。
        const hasRealDelta =
          parsed.delta?.isDelta === true &&
          (parsed.delta.added.length > 0 ||
            parsed.delta.removed.length > 0 ||
            parsed.delta.changed.length > 0 ||
            parsed.delta.unchangedCount > 0);
        const computed =
          request.query || request.since === "latest" || !hasRealDelta
            ? applyWindowStateQuery({
                ...(previous ? { previous } : {}),
                current,
                ...(request.query ? { query: request.query } : {}),
                ...(request.since ? { since: request.since } : {}),
                ...(request.generateStateId !== undefined
                  ? { generateStateId: request.generateStateId }
                  : {}),
              })
            : undefined;
        lastSnapshots.set(key, current);
        const merged: CuaGetWindowStateResult = {
          ...parsed,
          stateId: computed?.stateId ?? parsed.stateId ?? stateId,
          ...(computed
            ? {
                treeMarkdown: computed.treeMarkdown,
                delta: computed.delta,
                queryMatched: computed.queryMatched,
                fallbackFullTree: computed.fallbackFullTree,
                minimized: parsed.minimized ?? computed.minimized,
              }
            : {}),
        };
        return cuaGetWindowStateResultSchema.parse(merged);
      } catch (error) {
        return {
          ok: false,
          error: {
            code: "driver_error",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },

    async bringToFront(request: CuaBringToFrontRequest): Promise<CuaBringToFrontResult> {
      const gate = await resolveGate();
      if (!gate.allowed) return { ok: false, error: disabledError(gate.error) };
      try {
        if (!gate.transport.bringToFront) {
          return {
            ok: false,
            error: { code: "driver_error", message: "bring_to_front is unavailable on this transport" },
          };
        }
        return cuaBringToFrontResultSchema.parse(await gate.transport.bringToFront(request));
      } catch (error) {
        return {
          ok: false,
          error: {
            code: "driver_error",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },

    async captureWindow(request: CuaCaptureWindowRequest): Promise<CuaCaptureWindowResult> {
      const gate = await resolveGate();
      if (!gate.allowed) return { ok: false, error: disabledError(gate.error) };
      try {
        const result = cuaCaptureWindowResultSchema.parse(await gate.transport.captureWindow(request));
        if (result.minimized === true) {
          // 最小化窗口截图显式失败且不自动还原。
          return {
            ...result,
            ok: false,
            minimized: true,
            error: result.error ?? {
              code: CUA_WINDOW_MINIMIZED_ERROR_CODE,
              message: "target window is minimized; capture refused without restoring it",
            },
          };
        }
        return result;
      } catch (error) {
        return {
          ok: false,
          error: {
            code: "driver_error",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },

    async valueReadback(request: CuaValueReadbackRequest): Promise<CuaValueReadbackResult> {
      const gate = await resolveGate();
      if (!gate.allowed) {
        return { ok: false, actionResult: createCuaDisabledActionResult(), error: gate.error };
      }
      try {
        const result = cuaValueReadbackResultSchema.parse(
          await gate.transport.valueReadback(request),
        );
        if (!result.ok) return result;
        // 若 daemon 未回传 valueReadback 且请求声明 Chromium echo，则按降级 + 400ms 延迟发布补齐。
        if (!result.actionResult.valueReadback && request.chromiumEcho === true) {
          const valueReadback = classifyValueReadback({
            action: request.action,
            requested: request.requested,
            ...(request.before !== undefined ? { before: request.before } : {}),
            ...(request.delayedPublishMs !== undefined
              ? { delayedPublishMs: request.delayedPublishMs }
              : {}),
            chromiumEcho: true,
          });
          return cuaValueReadbackResultSchema.parse({
            ...result,
            actionResult: { ...result.actionResult, valueReadback },
          });
        }
        return result;
      } catch (error) {
        return {
          ok: false,
          actionResult: {
            status: "unverifiable",
            deliveryMode: "background",
            path: "none",
            possiblySent: false,
            error: {
              code: "driver_error",
              message: error instanceof Error ? error.message : String(error),
            },
          },
          error: {
            code: "driver_error",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },

    async runSteps(request: CuaRunStepsRequest): Promise<CuaRunStepsResult> {
      const gate = await resolveGate();
      if (!gate.allowed) return { ok: false, results: [], error: disabledError(gate.error) };
      const stepIndexStart = request.stepIndexStart ?? 0;
      // 显式 foreground 步骤必须携带绑定 taskId + 动作/步骤 的 foregroundGrantId；无效则拒绝执行（不激活、不 SendInput）。
      for (let index = 0; index < request.steps.length; index += 1) {
        const step = request.steps[index]!;
        const requestedMode = step.deliveryMode ?? request.deliveryMode ?? "background";
        if (requestedMode !== "foreground") continue;
        const actionKey = step.actionKey ?? `step:${stepIndexStart + index}`;
        const validation = foregroundController.validate({
          grantId: step.foregroundGrantId,
          taskId: request.taskId,
          actionKey,
          stepIndex: stepIndexStart + index,
        });
        if (!validation.ok) {
          const error: CuaError = {
            code: CUA_FOREGROUND_GRANT_REQUIRED_ERROR_CODE,
            message: `foreground step rejected (${validation.reason}): grant must bind taskId, actionKey and stepIndex`,
          };
          const actionResult: CuaActionResult = {
            status: "refused",
            deliveryMode: "foreground",
            path: "none",
            possiblySent: false,
            error,
            escalated: false,
          };
          return {
            ok: false,
            results: [
              {
                index: stepIndexStart + index,
                actionResult,
                skippedRemaining: request.steps.length - index - 1,
              },
            ],
            stoppedEarly: true,
            stopReason: "foreground_grant_invalid",
            error,
          };
        }
        foregroundController.consume(validation.grant.grantId);
      }
      try {
        const raw = await gate.transport.runSteps(request);
        const parsed = cuaRunStepsResultSchema.parse(raw);
        if (!parsed.ok) return parsed;
        // 严格消费 ActionResult：非 confirmed 即停止推进（possiblySent 绝不自动重放）。
        let stoppedEarly = parsed.stoppedEarly === true;
        let stopReason = parsed.stopReason;
        for (const stepResult of parsed.results) {
          const consumption = consumeActionResult(stepResult.actionResult);
          if (!consumption.canContinue) {
            stoppedEarly = true;
            stopReason = stopReason ?? consumption.reason;
            break;
          }
        }
        return { ...parsed, stoppedEarly, ...(stopReason ? { stopReason } : {}) };
      } catch (error) {
        return {
          ok: false,
          results: [],
          error: {
            code: "driver_error",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },

    async checkOcclusion(request: CuaOcclusionCheckRequest): Promise<CuaOcclusionCheckResult> {
      const gate = await resolveGate();
      if (!gate.allowed) {
        return {
          visible: false,
          reason: "uncertain",
          targetHwnd: request.targetHwnd,
          graceUntil: now() + 300,
          checkedAt: now(),
        };
      }
      return await occlusionEvaluator.check(request);
    },

    async listApps(request: CuaAppsRequest): Promise<CuaAppsResult> {
      const gate = await resolveGate();
      if (!gate.allowed) return { ok: false, apps: [], error: gate.error };
      try {
        return cuaAppsResultSchema.parse(await gate.transport.listApps(request));
      } catch (error) {
        return {
          ok: false,
          apps: [],
          error: {
            code: "driver_error",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },

    async endAction(): Promise<void> {
      occlusionEvaluator.endAction();
      lastSnapshots.clear();
    },

    requestForegroundGrant(request: CuaForegroundGrantRequest): CuaForegroundGrant {
      return foregroundController.issue(request);
    },

    revokeForegroundGrants(taskId: string): void {
      foregroundController.revokeTask(taskId);
    },
  };

  return service;
}

/** 供测试/调用方构造结构化 background_unavailable 错误。 */
export function createBackgroundUnavailableError(reason: string, hint: string): CuaError {
  return {
    code: CUA_BACKGROUND_UNAVAILABLE_ERROR_CODE,
    message: `${reason}: ${hint}`,
  };
}

export { CUA_DISABLED_ERROR_CODE };
export type { CuaOcclusionSnapshot };
