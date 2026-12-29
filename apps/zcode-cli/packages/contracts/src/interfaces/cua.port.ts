// ============================================================
// CUA Ports - Host/CLI 之间的 CUA 端口契约
// ============================================================
// - CuaPort：Core 原生 3 工具（CuaApps/CuaOverlay/CuaTask）调用 Host CUA 服务的端口；
//   由 bootstrap 反向 RPC broker 实现（interaction/cuaApps|cuaOverlay|cuaTask → Host）。
// - CuaModelPort：Host TS 快慢脑调用模型的端口；CLI 侧实现复用现有模型适配器与凭据。
// - CuaSteerPort：统一纠偏端口（steerTask/softPause/resume/abortTask/getQueueStatus），
//   供 V4 steerWorker(cuaTaskId) 与桌面浮条/小浮窗/画笔（Track F/H）共用。
import type {
  CuaAppsRequest,
  CuaAppsResult,
  CuaModelRequest,
  CuaModelResult,
  CuaOverlayCommand,
  CuaOverlayResult,
  CuaQueueStatus,
  CuaTaskRequest,
  CuaTaskResult,
  CuaTaskSteerInput,
} from "@zcode/shared";

export type {
  CuaAppsRequest,
  CuaAppsResult,
  CuaModelContentPart,
  CuaModelMessage,
  CuaModelPurpose,
  CuaModelRequest,
  CuaModelResult,
  CuaOverlayCommand,
  CuaOverlayResult,
  CuaQueueStatus,
  CuaTaskProgress,
  CuaTaskRequest,
  CuaTaskResult,
  CuaTaskStatus,
  CuaTaskSteerInput,
  CuaTaskUserCorrection,
} from "@zcode/shared";

/** Host CUA 能力门面：供 Antigravity zcode-host MCP 3 工具与原生 Core 3 工具共用。 */
export interface CuaHost {
  /** 当前是否启用 CUA（cuaEnabled）；关闭时各调用返回结构化 CUA_DISABLED。 */
  isEnabled?(): boolean;
  apps(request: CuaAppsRequest): Promise<CuaAppsResult>;
  overlay(command: CuaOverlayCommand): Promise<CuaOverlayResult>;
  task(request: CuaTaskRequest): Promise<CuaTaskResult>;
}

/** 原生 Core 3 工具调用 Host CUA 驱动/大脑服务的端口。 */
export interface CuaPort extends CuaHost {}

export interface CuaModelGenerateOptions {
  signal?: AbortSignal;
  traceId?: string;
}

/** Host TS 快慢脑的模型端口（CLI 侧实现复用 adapters/src/model）。 */
export interface CuaModelPort {
  generate(request: CuaModelRequest, options?: CuaModelGenerateOptions): Promise<CuaModelResult>;
}

export interface CuaSteerTarget {
  taskId: string;
  input: CuaTaskSteerInput;
  sessionId?: string;
  turnId?: string;
  workspaceKey?: string;
  /** 纠偏发起方（ui/miniWindow/screenInk/v4）。 */
  initiator?: "ui" | "miniWindow" | "screenInk" | "v4" | "tool";
}

export interface CuaSteerResult {
  ok: boolean;
  status: "accepted" | "staleTask" | "noReceiver" | "duplicate" | "failed";
  taskId?: string;
  message?: string;
}

/** 统一 CUA 纠偏端口：V4 steerWorker(cuaTaskId) 与桌面浮条/小浮窗/画笔共用同一 Host 实现。 */
export interface CuaSteerPort {
  steer(target: CuaSteerTarget): Promise<CuaSteerResult>;
  softPause(taskId: string): Promise<CuaSteerResult>;
  resume(taskId: string): Promise<CuaSteerResult>;
  abortTask(taskId: string): Promise<CuaSteerResult>;
  getQueueStatus(): Promise<CuaQueueStatus>;
}
