/* eslint-disable max-lines -- CUA 共享协议 Schema（覆盖层/光标/任务/模型端口/设置迁移）作为 Host/Main/CLI/UI 的唯一契约集中导出，拆分会让跨包类型边界分散。 */
import { z } from "zod";
import { zcodeWorkspaceRefSchema } from "./zcode-protocol-legacy-types.js";

/**
 * 新版 CUA（嵌入式 MIT trycua/cua-driver + TS MiniSkydive 快慢脑）共享协议。
 *
 * 本文件只定义 Host / Desktop Main / CLI / UI 之间共享的数据形状与严格 Zod Schema：
 * - `CuaDriverProcessManager`（Desktop Main）与 `ICuaDriverService` / `CuaDesktopScheduler`（Host）共用；
 * - `interaction/cuaApps`、`interaction/cuaOverlay`、`interaction/cuaTask`、`interaction/cuaModel`
 *   四条反向 RPC 通道的 params/result 契约；
 * - 旧 `computer-use` 插件开关迁移到 `cuaEnabled` 的纯迁移辅助。
 */

// ============================================================================
// 基础常量
// ============================================================================

/** Host 环境变量：Desktop Main 持有唯一 MiniSkydive 控制桥地址与一次性随机 Token。 */
export const MINI_SKYDIVE_CONTROL_URL_ENV = "ZCODE_MINISKYDIVE_CONTROL_URL";
export const MINI_SKYDIVE_CONTROL_TOKEN_ENV = "ZCODE_MINISKYDIVE_CONTROL_TOKEN";

/** Host 环境变量：Desktop Main 持有唯一 cua-driver 守护进程的控制管道地址（历史兼容常量）。 */
export const CUA_DRIVER_CONTROL_PIPE_ENV = "ZCODE_CUA_DRIVER_CONTROL_PIPE";
/** 严禁加载 AGPL cua-perception；Main/Manager 启动驱动时显式禁用。 */
export const CUA_DRIVER_DISABLE_PERCEPTION_ENV = "ZCODE_CUA_DRIVER_DISABLE_PERCEPTION";

/** 旧官方 computer-use 插件 ID（仅用于一次性迁移到 cuaEnabled）。 */
export const CUA_LEGACY_OFFICIAL_PLUGIN_ID = "computer-use@zcode-plugins-official";

export const CUA_KEEP_ALIVE_DEFAULT_MINUTES = 3;
export const CUA_KEEP_ALIVE_MIN_MINUTES = 0;
export const CUA_KEEP_ALIVE_MAX_MINUTES = 10;

/** 错误码：总开关关闭或环境不支持时返回的结构化 disabled。 */
export const CUA_DISABLED_ERROR_CODE = "CUA_DISABLED";
/** 错误码：后台派发不可用（已诚实回报，不自动升级前台）。 */
export const CUA_BACKGROUND_UNAVAILABLE_ERROR_CODE = "background_unavailable";
/** 错误码：目标窗口已最小化，截图请求显式失败且不自动还原。 */
export const CUA_WINDOW_MINIMIZED_ERROR_CODE = "minimized";
/** 错误码：需要显式前台授权（foregroundGrantId）。 */
export const CUA_FOREGROUND_GRANT_REQUIRED_ERROR_CODE = "foreground_grant_required";
/** 错误码：任务被调用方取消或急停。 */
export const CUA_TASK_ABORTED_ERROR_CODE = "CUA_TASK_ABORTED";
/** 错误码：调度器执行预算（步数 / 时长）耗尽。 */
export const CUA_TASK_BUDGET_EXCEEDED_ERROR_CODE = "CUA_TASK_BUDGET_EXCEEDED";

export const CUA_DEFAULT_MAX_STEPS_PER_TASK = 36;

// ============================================================================
// 基础枚举与通用结构
// ============================================================================

export const cuaDeliveryModeSchema = z.enum(["background", "foreground"]);
export type CuaDeliveryMode = z.infer<typeof cuaDeliveryModeSchema>;

export const cuaDeliveryPathSchema = z.enum([
  "uia",
  "post_message",
  "foreground_send_input",
  "none",
]);
export type CuaDeliveryPath = z.infer<typeof cuaDeliveryPathSchema>;

export const cuaIntegrityLevelSchema = z.enum([
  "untrusted",
  "low",
  "medium",
  "high",
  "system",
  "unknown",
]);
export type CuaIntegrityLevel = z.infer<typeof cuaIntegrityLevelSchema>;

export const cuaPointSchema = z.object({ x: z.number().finite(), y: z.number().finite() }).strict();
export type CuaPoint = z.infer<typeof cuaPointSchema>;

export const cuaPhysicalRectSchema = z
  .object({
    left: z.number().finite(),
    top: z.number().finite(),
    right: z.number().finite(),
    bottom: z.number().finite(),
  })
  .strict();
export type CuaPhysicalRect = z.infer<typeof cuaPhysicalRectSchema>;

// ============================================================================
// ActionResult / value_readback
// ============================================================================

export const cuaActionResultStatusSchema = z.enum([
  "confirmed",
  "pending",
  "unverifiable",
  "suspected_noop",
  "refused",
]);
export type CuaActionResultStatus = z.infer<typeof cuaActionResultStatusSchema>;

export const cuaValueReadbackSourceSchema = z.enum([
  "value_pattern",
  "text_pattern",
  "uia_property",
  "chromium_echo",
  "unknown",
]);
export type CuaValueReadbackSource = z.infer<typeof cuaValueReadbackSourceSchema>;

export const cuaValueReadbackMatchSchema = z.enum([
  "replaced",
  "inserted",
  "contains",
  "mismatch",
  "unchanged",
  "none",
]);
export type CuaValueReadbackMatch = z.infer<typeof cuaValueReadbackMatchSchema>;

export const cuaValueReadbackSchema = z
  .object({
    verified: z.boolean(),
    source: cuaValueReadbackSourceSchema,
    match: cuaValueReadbackMatchSchema,
    /** 写前值（截断后的有界摘要，避免整段文档进入事件）。 */
    before: z.string().max(4096).optional(),
    /** 写后读回值（有界摘要）。 */
    after: z.string().max(4096).optional(),
    requested: z.string().max(4096).optional(),
    /** Chromium echo 降级或异步发布等待时长（默认 400ms 后发布读回真相）。 */
    delayedPublishMs: z.number().int().nonnegative().max(5000).optional(),
    degraded: z.boolean().optional(),
  })
  .strict();
export type CuaValueReadback = z.infer<typeof cuaValueReadbackSchema>;

export const cuaBackgroundUnavailableSchema = z
  .object({
    reason: z.string().min(1).max(256),
    hint: z.string().min(1).max(512),
    nextCall: z.string().min(1).max(512).optional(),
    canRequestForeground: z.boolean(),
  })
  .strict();
export type CuaBackgroundUnavailable = z.infer<typeof cuaBackgroundUnavailableSchema>;

export const cuaErrorSchema = z
  .object({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(2048),
    retryable: z.boolean().optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type CuaError = z.infer<typeof cuaErrorSchema>;

export const cuaActionResultSchema = z
  .object({
    status: cuaActionResultStatusSchema,
    deliveryMode: cuaDeliveryModeSchema.default("background"),
    path: cuaDeliveryPathSchema.default("none"),
    /** 已发送但未确认生效：调用方绝不可自动重放。 */
    possiblySent: z.boolean().default(false),
    valueReadback: cuaValueReadbackSchema.optional(),
    backgroundUnavailable: cuaBackgroundUnavailableSchema.optional(),
    error: cuaErrorSchema.optional(),
    escalated: z.boolean().optional(),
    attempts: z
      .array(
        z
          .object({
            path: cuaDeliveryPathSchema,
            effect: cuaActionResultStatusSchema,
            note: z.string().max(256).optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();
export type CuaActionResult = z.infer<typeof cuaActionResultSchema>;

// ============================================================================
// Foreground Grant
// ============================================================================

export const cuaForegroundGrantReasonSchema = z.enum([
  "user_confirmed",
  "execution_policy",
  "worker_dispatch",
  "action_confirm",
]);
export type CuaForegroundGrantReason = z.infer<typeof cuaForegroundGrantReasonSchema>;

/** 前台输入授权：绑定 taskId + 动作/步骤，不可复用给其他任务。 */
export const cuaForegroundGrantSchema = z
  .object({
    grantId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    actionKey: z.string().min(1).max(256),
    stepIndex: z.number().int().nonnegative(),
    reason: cuaForegroundGrantReasonSchema,
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative().optional(),
    consumedAt: z.number().int().nonnegative().optional(),
    revokedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CuaForegroundGrant = z.infer<typeof cuaForegroundGrantSchema>;

export const cuaForegroundGrantRequestSchema = z
  .object({
    taskId: z.string().min(1).max(128),
    actionKey: z.string().min(1).max(256),
    stepIndex: z.number().int().nonnegative(),
    reason: cuaForegroundGrantReasonSchema.default("action_confirm"),
    ttlMs: z
      .number()
      .int()
      .positive()
      .max(30 * 60_000)
      .optional(),
  })
  .strict();
export type CuaForegroundGrantRequest = z.infer<typeof cuaForegroundGrantRequestSchema>;

// ============================================================================
// 按需工具安装（cua-driver / sensevoice 共享契约）
// ============================================================================

export const cuaToolIdSchema = z.enum(["cua-driver", "sensevoice"]);
export type CuaToolId = z.infer<typeof cuaToolIdSchema>;

export const cuaToolInstallPhaseSchema = z.enum([
  "idle",
  "downloading",
  "verifying",
  "extracting",
  "ready",
  "cancelled",
  "error",
]);
export type CuaToolInstallPhase = z.infer<typeof cuaToolInstallPhaseSchema>;

export const cuaToolInstallProgressSchema = z
  .object({
    toolId: cuaToolIdSchema,
    phase: cuaToolInstallPhaseSchema,
    downloadedBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    percent: z.number().min(0).max(100),
    message: z.string().max(1024).optional(),
  })
  .strict();
export type CuaToolInstallProgress = z.infer<typeof cuaToolInstallProgressSchema>;

export const cuaToolInstallStatusSchema = z
  .object({
    toolId: cuaToolIdSchema,
    installed: z.boolean(),
    version: z.string().min(1).max(128).optional(),
    installDir: z.string().min(1).max(4096).optional(),
    executablePath: z.string().min(1).max(4096).optional(),
    sizeBytes: z.number().int().nonnegative().optional(),
    noticePath: z.string().min(1).max(4096).optional(),
    license: z.string().max(128).optional(),
    phase: cuaToolInstallPhaseSchema.default("idle"),
    progress: cuaToolInstallProgressSchema.optional(),
    authority: z.enum(["desktop-local", "remote-fail-closed"]).optional(),
    error: z.string().max(1024).optional(),
    installedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CuaToolInstallStatus = z.infer<typeof cuaToolInstallStatusSchema>;

// ============================================================================
// Doctor / Apps
// ============================================================================

export const cuaDriverDoctorStatusSchema = z.enum([
  "ready",
  "not_installed",
  "disabled",
  "remote_blocked",
  "pipe_error",
  "agpl_rejected",
]);
export type CuaDriverDoctorStatus = z.infer<typeof cuaDriverDoctorStatusSchema>;

export const cuaDriverDoctorResultSchema = z
  .object({
    available: z.boolean(),
    /** 结构化诊断细分状态（缺省时调用方可按 available/authority 兼容推断）。 */
    status: cuaDriverDoctorStatusSchema.optional(),
    executablePath: z.string().min(1).max(4096).optional(),
    version: z.string().max(128).optional(),
    platform: z.string().min(1).max(32),
    /** 探活检查项；缺失表示未知。 */
    checks: z
      .object({
        com: z.boolean().optional(),
        uia: z.boolean().optional(),
        wgc: z.boolean().optional(),
        postMessage: z.boolean().optional(),
        dpiAwareness: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /** 严禁加载 AGPL cua-perception。 */
    agplPerceptionLoaded: z.literal(false).default(false),
    /** 仅本地 desktop-local 且 cuaEnabled 时可启动。 */
    authority: z.enum(["desktop-local", "remote-fail-closed", "disabled"]),
    reason: z.string().max(512).optional(),
    installHint: z.string().max(1024).optional(),
    checkedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CuaDriverDoctorResult = z.infer<typeof cuaDriverDoctorResultSchema>;

export const cuaAppWindowInfoSchema = z
  .object({
    windowId: z.union([z.number().int(), z.string().min(1).max(128)]),
    title: z.string().max(1024).optional(),
    className: z.string().max(256).optional(),
    bounds: cuaPhysicalRectSchema.optional(),
    minimized: z.boolean().optional(),
    visible: z.boolean().optional(),
    focused: z.boolean().optional(),
    zIndex: z.number().int().optional(),
  })
  .strict();
export type CuaAppWindowInfo = z.infer<typeof cuaAppWindowInfoSchema>;

export const cuaAppInfoSchema = z
  .object({
    appId: z.string().min(1).max(256).optional(),
    pid: z.number().int().positive(),
    name: z.string().max(512).optional(),
    executable: z.string().max(4096).optional(),
    windows: z.array(cuaAppWindowInfoSchema).default([]),
  })
  .strict();
export type CuaAppInfo = z.infer<typeof cuaAppInfoSchema>;

export const cuaAppsRequestSchema = z
  .object({
    query: z.string().max(256).optional(),
    includeWindows: z.boolean().default(true),
    includeDoctor: z.boolean().default(false),
  })
  .strict();
export type CuaAppsRequest = z.infer<typeof cuaAppsRequestSchema>;

export const cuaAppsResultSchema = z
  .object({
    ok: z.boolean(),
    apps: z.array(cuaAppInfoSchema).default([]),
    doctor: cuaDriverDoctorResultSchema.optional(),
    truncated: z.boolean().optional(),
    error: cuaErrorSchema.optional(),
  })
  .strict();
export type CuaAppsResult = z.infer<typeof cuaAppsResultSchema>;

// ============================================================================
// Task / Progress / Steer
// ============================================================================

export const cuaTaskStatusSchema = z.enum([
  "queued",
  "running",
  "soft_paused",
  "completed",
  "failed",
  "aborted",
]);
export type CuaTaskStatus = z.infer<typeof cuaTaskStatusSchema>;

export const cuaTaskOriginSchema = z
  .object({
    sessionId: z.string().min(1).max(128),
    turnId: z.string().max(128).optional(),
    workspaceKey: z.string().min(1).max(4096).optional(),
    workerAgentId: z.string().max(128).optional(),
    workerExecutionId: z.string().max(128).optional(),
    /** Antigravity 原生子代理归因（与权限请求同一来源）。 */
    childSessionId: z.string().max(128).optional(),
    subagentRole: z.string().max(128).optional(),
  })
  .strict();
export type CuaTaskOrigin = z.infer<typeof cuaTaskOriginSchema>;

/**
 * CUA 任务生命周期事件（供 Host 会话追踪器 / UI 卡片使用）。
 * 与旧 `computer-use/operation-event` 并存；新事件按 taskId 跨 turn 引用计数。
 */
export const cuaTaskLifecycleEventKindSchema = z.enum([
  "cuaTaskQueued",
  "cuaTaskStarted",
  "cuaTaskStep",
  "cuaTaskSoftPaused",
  "cuaTaskEnded",
]);
export type CuaTaskLifecycleEventKind = z.infer<typeof cuaTaskLifecycleEventKindSchema>;

export const cuaTaskLifecycleEventSchema = z
  .object({
    kind: cuaTaskLifecycleEventKindSchema,
    taskId: z.string().min(1).max(128),
    sessionId: z.string().max(128).optional(),
    turnId: z.string().max(128).optional(),
    workspaceKey: z.string().max(4096).optional(),
    targetApp: z.string().max(512).optional(),
    owner: z.string().max(128).optional(),
    step: z.number().int().nonnegative().optional(),
    maxSteps: z.number().int().positive().optional(),
    summary: z.string().max(1024).optional(),
    outcome: z.enum(["completed", "failed", "aborted"]).optional(),
    at: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CuaTaskLifecycleEvent = z.infer<typeof cuaTaskLifecycleEventSchema>;

export const cuaScreenAnnotationLabelSchema = z
  .object({
    index: z.number().int().positive(),
    color: z.string().max(64),
    region: z.string().max(128),
    text: z.string().max(2000),
  })
  .strict();
export type CuaScreenAnnotationLabel = z.infer<typeof cuaScreenAnnotationLabelSchema>;

export const cuaScreenAnnotationStrokeSchema = z
  .object({
    kind: z.enum(["freehand", "circle"]),
    color: z.string().max(64),
    region: z.string().max(128).optional(),
  })
  .strict();
export type CuaScreenAnnotationStroke = z.infer<typeof cuaScreenAnnotationStrokeSchema>;

/** 单屏画笔载荷：1 张高清合图 artifact 引用 + 结构化旁注文本锚点（零 OCR 错字）。 */
export const cuaScreenAnnotationPayloadSchema = z
  .object({
    imageArtifactId: z.string().max(2048).optional(),
    imagePath: z.string().max(4096).optional(),
    screenWidth: z.number().int().positive(),
    screenHeight: z.number().int().positive(),
    labels: z.array(cuaScreenAnnotationLabelSchema).default([]),
    strokes: z.array(cuaScreenAnnotationStrokeSchema).default([]),
    /** 设置页可选画笔图例约定（≤500 字）；空时不输出。 */
    legend: z.string().max(500).optional(),
    userInstruction: z.string().max(8000).optional(),
    transcript: z.string().max(8000).optional(),
  })
  .strict();
export type CuaScreenAnnotationPayload = z.infer<typeof cuaScreenAnnotationPayloadSchema>;

export const cuaTaskSteerInputSchema = z
  .object({
    commandId: z.string().max(128).optional(),
    source: z.enum(["text", "voice", "ink", "annotation"]).default("text"),
    text: z.string().max(8000).optional(),
    annotation: cuaScreenAnnotationPayloadSchema.optional(),
  })
  .strict();
export type CuaTaskSteerInput = z.infer<typeof cuaTaskSteerInputSchema>;

export const cuaTaskRequestSchema = z
  .object({
    action: z.enum(["run", "status", "stop", "steer"]),
    taskId: z.string().max(128).optional(),
    goal: z.string().max(8000).optional(),
    /** true 时立即返回 taskId，后台继续执行。 */
    background: z.boolean().optional(),
    origin: cuaTaskOriginSchema.optional(),
    steer: cuaTaskSteerInputSchema.optional(),
    maxSteps: z.number().int().positive().max(512).optional(),
    maxDurationMs: z
      .number()
      .int()
      .positive()
      .max(24 * 60 * 60_000)
      .optional(),
  })
  .strict();
export type CuaTaskRequest = z.infer<typeof cuaTaskRequestSchema>;

export const cuaTaskUserCorrectionSchema = z
  .object({
    source: z.enum(["text", "voice", "ink", "annotation"]),
    text: z.string().max(8000).optional(),
    commandId: z.string().max(128).optional(),
    at: z.number().int().nonnegative(),
  })
  .strict();
export type CuaTaskUserCorrection = z.infer<typeof cuaTaskUserCorrectionSchema>;

export const cuaTaskResultSchema = z
  .object({
    ok: z.boolean(),
    action: z.enum(["run", "status", "stop", "steer"]).optional(),
    taskId: z.string().max(128).optional(),
    status: cuaTaskStatusSchema.optional(),
    summary: z.string().max(8000).optional(),
    finalImageArtifactId: z.string().max(2048).optional(),
    finalImagePath: z.string().max(4096).optional(),
    userCorrections: z.array(cuaTaskUserCorrectionSchema).optional(),
    error: cuaErrorSchema.optional(),
    queue: z.lazy(() => cuaQueueStatusSchema).optional(),
  })
  .strict();
export type CuaTaskResult = z.infer<typeof cuaTaskResultSchema>;

export const cuaTaskProgressSchema = z
  .object({
    taskId: z.string().min(1).max(128),
    phase: z.enum([
      "queued",
      "started",
      "step",
      "soft_paused",
      "resumed",
      "completed",
      "failed",
      "aborted",
    ]),
    targetApp: z.string().max(512).optional(),
    step: z.number().int().nonnegative().optional(),
    maxSteps: z.number().int().positive().optional(),
    summary: z.string().max(1024).optional(),
    queuedCount: z.number().int().nonnegative().optional(),
    softPaused: z.boolean().optional(),
    sessionId: z.string().max(128).optional(),
    turnId: z.string().max(128).optional(),
    workspaceKey: z.string().max(4096).optional(),
  })
  .strict();
export type CuaTaskProgress = z.infer<typeof cuaTaskProgressSchema>;

// ============================================================================
// Queue status
// ============================================================================

export const cuaQueueActiveTaskSchema = z
  .object({
    taskId: z.string().min(1).max(128),
    targetApp: z.string().max(512).optional(),
    step: z.number().int().nonnegative().optional(),
    maxSteps: z.number().int().positive().optional(),
    summary: z.string().max(1024).optional(),
    softPaused: z.boolean().optional(),
    sessionId: z.string().max(128).optional(),
  })
  .strict();
export type CuaQueueActiveTask = z.infer<typeof cuaQueueActiveTaskSchema>;

export const cuaQueueStatusSchema = z
  .object({
    active: cuaQueueActiveTaskSchema.nullable(),
    queued: z
      .array(
        z
          .object({
            taskId: z.string().min(1).max(128),
            position: z.number().int().positive(),
            targetApp: z.string().max(512).optional(),
            summary: z.string().max(1024).optional(),
            sessionId: z.string().max(128).optional(),
          })
          .strict(),
      )
      .default([]),
    queuedCount: z.number().int().nonnegative(),
    /** 队列为空进入轻态热保活的截止时间（epoch ms）。 */
    keepAliveUntil: z.number().int().nonnegative().nullable().optional(),
    /** 最近一次任务终态（仅 Host 运行态广播携带，供画笔/桌面语音指挥状态胶囊展示结果）。 */
    lastEnded: z
      .object({
        taskId: z.string().min(1).max(128),
        targetApp: z.string().max(512).optional(),
        outcome: z.enum(["completed", "failed", "aborted"]),
        summary: z.string().max(1024).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type CuaQueueStatus = z.infer<typeof cuaQueueStatusSchema>;

// ============================================================================
// Overlay / Cursor / Occlusion
// ============================================================================

export const cuaOverlayPointSchema = z
  .object({ x: z.number().finite(), y: z.number().finite() })
  .strict();

export const cuaOverlayCommandSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("circle"),
      x: z.number().finite(),
      y: z.number().finite(),
      radius: z.number().positive(),
      color: z.string().max(64).optional(),
      label: z.string().max(512).optional(),
      ttlMs: z.number().int().positive().max(60_000).default(8000),
    })
    .strict(),
  z
    .object({
      type: z.literal("pen"),
      points: z.array(cuaOverlayPointSchema).min(2).max(2048),
      color: z.string().max(64).optional(),
      width: z.number().positive().max(64).optional(),
      ttlMs: z.number().int().positive().max(60_000).default(8000),
    })
    .strict(),
  z
    .object({
      type: z.literal("label"),
      x: z.number().finite(),
      y: z.number().finite(),
      text: z.string().min(1).max(512),
      color: z.string().max(64).optional(),
      ttlMs: z.number().int().positive().max(60_000).default(8000),
    })
    .strict(),
  z
    .object({
      type: z.literal("caption"),
      text: z.string().min(1).max(512),
      ttlMs: z.number().int().positive().max(60_000).default(8000),
    })
    .strict(),
  z
    .object({
      type: z.literal("clear"),
    })
    .strict(),
]);
export type CuaOverlayCommand = z.infer<typeof cuaOverlayCommandSchema>;

export const cuaOverlayResultSchema = z
  .object({
    ok: z.boolean(),
    error: cuaErrorSchema.optional(),
  })
  .strict();
export type CuaOverlayResult = z.infer<typeof cuaOverlayResultSchema>;

export const cuaCursorEventSchema = z
  .object({
    type: z.enum(["move", "click", "ripple", "hide", "suppress"]),
    visible: z.boolean(),
    /** 物理像素坐标（Host → Main 同源坐标）。 */
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    targetHwnd: z.number().int().optional(),
    deliveryMode: cuaDeliveryModeSchema.optional(),
    /** 向后兼容增量字段（缺省视为 interaction）：read_only / thinking / queued 期间 Main 绝不显示虚拟光标（红线 2）。 */
    activity: z.enum(["interaction", "read_only", "thinking", "queued"]).optional(),
    actionLabel: z.string().max(128).optional(),
    reason: z.string().max(256).optional(),
    taskId: z.string().max(128).optional(),
    at: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CuaCursorEvent = z.infer<typeof cuaCursorEventSchema>;

export const cuaOcclusionCheckResultSchema = z
  .object({
    visible: z.boolean(),
    reason: z.enum([
      "visible",
      "occluded",
      "uncertain",
      "excluded_self_overlay",
      "excluded_mini_window",
      "excluded_ink_window",
      "no_target",
    ]),
    targetHwnd: z.number().int().optional(),
    occludingHwnd: z.number().int().optional(),
    /** 不确定态宽限截止（默认 300ms 后按隐藏处理）。 */
    graceUntil: z.number().int().nonnegative().optional(),
    checkedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CuaOcclusionCheckResult = z.infer<typeof cuaOcclusionCheckResultSchema>;

export const cuaOcclusionCheckRequestSchema = z
  .object({
    targetHwnd: z.number().int(),
    screenX: z.number().finite(),
    screenY: z.number().finite(),
    excludeHwnds: z.array(z.number().int()).max(32).optional(),
    excludeRoles: z
      .array(z.enum(["overlay", "miniWindow", "inkWindow"]))
      .max(8)
      .optional(),
  })
  .strict();
export type CuaOcclusionCheckRequest = z.infer<typeof cuaOcclusionCheckRequestSchema>;

// ============================================================================
// Driver window state / run_steps / capture / readback（ICuaDriverService 低层接口）
// ============================================================================

export const cuaGetWindowStateRequestSchema = z
  .object({
    pid: z.number().int().positive(),
    windowId: z.union([z.number().int(), z.string().min(1).max(128)]),
    query: z.string().max(512).optional(),
    since: z.enum(["latest", "none"]).optional(),
    includeScreenshot: z.boolean().optional(),
    generateStateId: z.boolean().optional(),
    frameId: z.string().max(128).optional(),
  })
  .strict();
export type CuaGetWindowStateRequest = z.infer<typeof cuaGetWindowStateRequestSchema>;

export const cuaTreeDeltaSchema = z
  .object({
    stateId: z.string().min(1).max(128),
    isDelta: z.boolean(),
    added: z.array(z.string().max(4096)).default([]),
    removed: z.array(z.string().max(4096)).default([]),
    changed: z.array(z.string().max(4096)).default([]),
    unchangedCount: z.number().int().nonnegative().default(0),
    staticGuidance: z.string().max(8192).optional(),
  })
  .strict();
export type CuaTreeDelta = z.infer<typeof cuaTreeDeltaSchema>;

export const cuaGetWindowStateResultSchema = z
  .object({
    ok: z.boolean(),
    pid: z.number().int().positive().optional(),
    windowId: z.union([z.number().int(), z.string().min(1).max(128)]).optional(),
    treeMarkdown: z.string().optional(),
    stateId: z.string().max(128).optional(),
    delta: cuaTreeDeltaSchema.optional(),
    queryMatched: z.boolean().optional(),
    fallbackFullTree: z.boolean().optional(),
    minimized: z.boolean().optional(),
    screenshotBase64: z.string().optional(),
    screenshotMediaType: z.string().max(64).optional(),
    frameId: z.string().max(128).optional(),
    captureSurfaces: z.array(z.record(z.string(), z.unknown())).optional(),
    error: cuaErrorSchema.optional(),
  })
  .strict();
export type CuaGetWindowStateResult = z.infer<typeof cuaGetWindowStateResultSchema>;

export const cuaWindowStepSchema = z
  .object({
    kind: z.enum([
      "invoke",
      "toggle",
      "select",
      "expand",
      "set_value",
      "type",
      "click",
      "right_click",
      "middle_click",
      "double_click",
      "hover",
      "scroll",
      "drag",
      "press",
      "hotkey",
      "key",
      "launch_app",
      "open_url",
      "wait",
      "say",
      "noop",
    ]),
    elementToken: z.string().max(256).optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    text: z.string().max(16_000).optional(),
    keys: z.array(z.string().max(64)).max(8).optional(),
    deltaX: z.number().finite().optional(),
    deltaY: z.number().finite().optional(),
    toX: z.number().finite().optional(),
    toY: z.number().finite().optional(),
    app: z.string().max(512).optional(),
    url: z.string().max(4096).optional(),
    deliveryMode: cuaDeliveryModeSchema.optional(),
    foregroundGrantId: z.string().max(128).optional(),
    frameId: z.string().max(128).optional(),
    observe: z.boolean().optional(),
    actionKey: z.string().max(256).optional(),
  })
  .strict();
export type CuaWindowStep = z.infer<typeof cuaWindowStepSchema>;

export const cuaRunStepsRequestSchema = z
  .object({
    pid: z.number().int().positive(),
    windowId: z.union([z.number().int(), z.string().min(1).max(128)]),
    taskId: z.string().max(128).optional(),
    stepIndexStart: z.number().int().nonnegative().optional(),
    steps: z.array(cuaWindowStepSchema).min(1).max(12),
    observe: z.boolean().optional(),
    deliveryMode: cuaDeliveryModeSchema.optional(),
  })
  .strict();
export type CuaRunStepsRequest = z.infer<typeof cuaRunStepsRequestSchema>;

export const cuaStepResultSchema = z
  .object({
    index: z.number().int().nonnegative(),
    actionResult: cuaActionResultSchema,
    observation: cuaGetWindowStateResultSchema.optional(),
    /** 剩余未执行步骤（批内遇到不可继续状态时立即停止）。 */
    skippedRemaining: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CuaStepResult = z.infer<typeof cuaStepResultSchema>;

export const cuaRunStepsResultSchema = z
  .object({
    ok: z.boolean(),
    results: z.array(cuaStepResultSchema).default([]),
    stoppedEarly: z.boolean().optional(),
    stopReason: z.string().max(256).optional(),
    observation: cuaGetWindowStateResultSchema.optional(),
    error: cuaErrorSchema.optional(),
  })
  .strict();
export type CuaRunStepsResult = z.infer<typeof cuaRunStepsResultSchema>;

// 多窗口切换：把指定目标窗口恢复并置前（上游 raw tool bring_to_front）。
export const cuaBringToFrontRequestSchema = z
  .object({
    pid: z.number().int().positive(),
    windowId: z.union([z.number().int(), z.string().min(1).max(128)]).optional(),
  })
  .strict();
export type CuaBringToFrontRequest = z.infer<typeof cuaBringToFrontRequestSchema>;

export const cuaBringToFrontResultSchema = z
  .object({
    ok: z.boolean(),
    error: cuaErrorSchema.optional(),
  })
  .strict();
export type CuaBringToFrontResult = z.infer<typeof cuaBringToFrontResultSchema>;

export const cuaCaptureWindowRequestSchema = z
  .object({
    pid: z.number().int().positive(),
    windowId: z.union([z.number().int(), z.string().min(1).max(128)]),
    frameId: z.string().max(128).optional(),
  })
  .strict();
export type CuaCaptureWindowRequest = z.infer<typeof cuaCaptureWindowRequestSchema>;

export const cuaCaptureWindowResultSchema = z
  .object({
    ok: z.boolean(),
    minimized: z.boolean().optional(),
    imageBase64: z.string().optional(),
    mediaType: z.string().max(64).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    frameId: z.string().max(128).optional(),
    captureSurfaces: z.array(z.record(z.string(), z.unknown())).optional(),
    error: cuaErrorSchema.optional(),
  })
  .strict();
export type CuaCaptureWindowResult = z.infer<typeof cuaCaptureWindowResultSchema>;

export const cuaValueReadbackRequestSchema = z
  .object({
    pid: z.number().int().positive(),
    windowId: z.union([z.number().int(), z.string().min(1).max(128)]),
    elementToken: z.string().max(256).optional(),
    action: z.enum(["type", "set_value"]),
    requested: z.string().max(16_000),
    insertionMode: z.enum(["replace", "insert"]).optional(),
    before: z.string().max(16_000).optional(),
    chromiumEcho: z.boolean().optional(),
    delayedPublishMs: z.number().int().nonnegative().max(5000).optional(),
  })
  .strict();
export type CuaValueReadbackRequest = z.infer<typeof cuaValueReadbackRequestSchema>;

export const cuaValueReadbackResultSchema = z
  .object({
    ok: z.boolean(),
    actionResult: cuaActionResultSchema,
    error: cuaErrorSchema.optional(),
  })
  .strict();
export type CuaValueReadbackResult = z.infer<typeof cuaValueReadbackResultSchema>;

// ============================================================================
// CuaModelPort（Ticket 02 TS 快慢脑经 CLI 反向 RPC 调用模型）
// ============================================================================

export const cuaModelPurposeSchema = z.enum(["fast", "reflect"]);
export type CuaModelPurpose = z.infer<typeof cuaModelPurposeSchema>;

export const cuaModelContentPartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string().max(200_000) }).strict(),
  z
    .object({
      type: z.literal("image"),
      mediaType: z.string().min(1).max(64),
      dataBase64: z.string().max(20_000_000).optional(),
      artifactId: z.string().max(2048).optional(),
      path: z.string().max(4096).optional(),
    })
    .strict(),
]);
export type CuaModelContentPart = z.infer<typeof cuaModelContentPartSchema>;

export const cuaModelMessageSchema = z
  .object({
    role: z.enum(["user", "assistant", "system"]),
    content: z.array(cuaModelContentPartSchema).min(1).max(64),
  })
  .strict();
export type CuaModelMessage = z.infer<typeof cuaModelMessageSchema>;

export const cuaModelToolDefinitionSchema = z
  .object({
    name: z.string().min(1).max(128),
    description: z.string().max(4000).optional(),
    inputSchema: z.record(z.string(), z.unknown()),
  })
  .strict();
export type CuaModelToolDefinition = z.infer<typeof cuaModelToolDefinitionSchema>;

export const cuaModelToolCallSchema = z
  .object({
    id: z.string().min(1).max(256),
    name: z.string().min(1).max(128),
    input: z.unknown(),
  })
  .strict();
export type CuaModelToolCall = z.infer<typeof cuaModelToolCallSchema>;

export const cuaModelToolChoiceSchema = z.enum(["auto", "none", "required"]);
export type CuaModelToolChoice = z.infer<typeof cuaModelToolChoiceSchema>;

/**
 * `interaction/cuaModel` 反向请求参数：Host brain 只依赖端口接口；
 * CLI 侧复用现有 AI SDK 适配器/凭据/缓存断点/思考映射，API Key 绝不传入 Host 或落日志。
 */
export const cuaModelRequestSchema = z
  .object({
    sessionId: z.string().min(1).max(128),
    purpose: cuaModelPurposeSchema,
    model: z
      .object({
        providerId: z.string().min(1).max(256),
        modelId: z.string().min(1).max(256),
      })
      .strict()
      .optional(),
    system: z.string().max(200_000).optional(),
    messages: z.array(cuaModelMessageSchema).min(1).max(256),
    /** 原生 function calling 工具定义（fast/reflect 共享固定列表以保护前缀缓存）。 */
    tools: z.array(cuaModelToolDefinitionSchema).max(32).optional(),
    toolChoice: cuaModelToolChoiceSchema.optional(),
    /** fast 阶段默认 true：CLI 走 streamText 降低首字节与超时风险并收集完整 toolCalls/text。 */
    stream: z.boolean().optional(),
    maxOutputTokens: z.number().int().positive().max(200_000),
    temperature: z.number().min(0).max(2).optional(),
    responseFormat: z.enum(["text", "json_object"]).optional(),
  })
  .strict();
export type CuaModelRequest = z.infer<typeof cuaModelRequestSchema>;

export const cuaModelResultSchema = z
  .object({
    ok: z.boolean(),
    text: z.string().optional(),
    toolCalls: z.array(cuaModelToolCallSchema).max(32).optional(),
    usage: z
      .object({
        promptTokens: z.number().int().nonnegative(),
        cachedTokens: z.number().int().nonnegative().optional(),
        completionTokens: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    finishReason: z.string().max(64).optional(),
    /** provider 拒绝 temperature 时可标记，调用方记忆并重试省略。 */
    temperatureRejected: z.boolean().optional(),
    error: cuaErrorSchema.optional(),
  })
  .strict();
export type CuaModelResult = z.infer<typeof cuaModelResultSchema>;

// ============================================================================
// 反向 RPC 通道 params 包装
// interaction/cuaApps, interaction/cuaOverlay, interaction/cuaTask, interaction/cuaModel
// ============================================================================

// 多 workspace 共享同一 CLI 连接时，Host routeClientMessage 只能按 params 顶层 workspace 归属路由；
// 可选字段保持旧 Host/旧 CLI 的严格 schema 兼容（CLI 仅在 Host 声明 sessionWorkspaceRouting 时附带）。
export const zcodeCuaAppsParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    workspace: zcodeWorkspaceRefSchema.optional(),
    request: cuaAppsRequestSchema.default({ includeWindows: true, includeDoctor: false }),
  })
  .strict();
export const zcodeCuaAppsResultSchema = cuaAppsResultSchema;

export const zcodeCuaOverlayParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    workspace: zcodeWorkspaceRefSchema.optional(),
    command: cuaOverlayCommandSchema,
  })
  .strict();
export const zcodeCuaOverlayResultSchema = cuaOverlayResultSchema;

export const zcodeCuaTaskParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    workspace: zcodeWorkspaceRefSchema.optional(),
    request: cuaTaskRequestSchema,
  })
  .strict();
export const zcodeCuaTaskResultSchema = cuaTaskResultSchema;

export const zcodeCuaModelParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    request: cuaModelRequestSchema,
  })
  .strict();
export const zcodeCuaModelResultSchema = cuaModelResultSchema;

// ============================================================================
// 设置相关共享 Schema / 默认值
// ============================================================================

export const cuaVisualModelSelectionSchema = z
  .object({
    providerId: z.string().trim().min(1).max(256),
    model: z.string().trim().min(1).max(256),
  })
  .strict();
export type CuaVisualModelSelection = z.infer<typeof cuaVisualModelSelectionSchema>;

export const voiceInputProviderSchema = z.enum([
  "official",
  "openai-compatible",
  "local-sensevoice",
]);
export type VoiceInputProvider = z.infer<typeof voiceInputProviderSchema>;

export const VOICE_INPUT_PROVIDER_DEFAULT: VoiceInputProvider = "official";
export const VOICE_INPUT_LANGUAGE_DEFAULT = "zh-CN";

/** OpenAI 兼容 ASR 传输方式（http 非流式 / sse 流式 / 两种 WebSocket 流式）。 */
export const voiceInputTransportSchema = z.enum(["http", "sse", "realtime-ws", "sensevoice-ws"]);
export type VoiceInputTransportSetting = z.infer<typeof voiceInputTransportSchema>;
export const VOICE_INPUT_TRANSPORT_DEFAULT: VoiceInputTransportSetting = "http";

/** voiceInputApiKey 加密凭据库键名；明文绝不落 setting.json 或日志。 */
export const VOICE_INPUT_API_KEY_CREDENTIAL_KEY = "voice-input:openai-compatible-api-key";
/** setting.json 中 voiceInputApiKey 的「已存加密凭据」占位标记；绝不可当作真实 Key 发送。 */
export const VOICE_INPUT_API_KEY_STORED_SENTINEL = "__credential_stored__";

/** CUA 运行态轻量跨窗口投影广播频道（IBroadcastService channel）。 */
export const CUA_RUNTIME_STATE_BROADCAST_CHANNEL = "cua:runtime-state";
/** 桌面语音态轻量跨窗口信号频道（IBroadcastService channel）。 */
export const DESKTOP_VOICE_STATE_BROADCAST_CHANNEL = "cua:desktop-voice-state";
/** 画笔/浮条向本机 Host 报告「桌面语音输入态开始/结束」的广播频道（payload: { active: boolean }）。 */
export const DESKTOP_VOICE_INPUT_SIGNAL_CHANNEL = "cua:desktop-voice-input";

/** 从结构化 screen_annotation 文本解析标签/笔迹为共享协议 CuaScreenAnnotationPayload（不含 imagePath 时）。 */
export function buildCuaScreenAnnotationPayloadFromInk(input: {
  screen: { width: number; height: number };
  labels: ReadonlyArray<{ index: number; color: string; region: string; text: string }>;
  strokes: ReadonlyArray<{ kind: "freehand" | "circle"; color: string; region?: string }>;
  legend?: string | null;
  userInstruction?: string | null;
  imagePath?: string;
  imageArtifactId?: string;
}): CuaScreenAnnotationPayload {
  const legend = input.legend?.trim();
  return cuaScreenAnnotationPayloadSchema.parse({
    ...(input.imageArtifactId ? { imageArtifactId: input.imageArtifactId } : {}),
    ...(input.imagePath ? { imagePath: input.imagePath } : {}),
    screenWidth: Math.max(1, Math.round(input.screen.width)),
    screenHeight: Math.max(1, Math.round(input.screen.height)),
    labels: input.labels.map((label) => ({
      index: label.index,
      color: label.color.slice(0, 64),
      region: label.region.slice(0, 128),
      text: label.text.slice(0, 2000),
    })),
    strokes: input.strokes.map((stroke) => ({
      kind: stroke.kind,
      color: stroke.color.slice(0, 64),
      ...(stroke.region ? { region: stroke.region.slice(0, 128) } : {}),
    })),
    ...(legend ? { legend: legend.slice(0, 500) } : {}),
    ...(input.userInstruction ? { userInstruction: input.userInstruction.slice(0, 8000) } : {}),
  });
}

export const CUA_INK_LEGEND_MAX_LENGTH = 500;
export const CUA_INK_BRUSH_COLOR_DEFAULT = "#ff3b30";
export const CUA_INK_QUICK_COLORS_DEFAULT = ["#ff3b30", "#ffd60a", "#0a84ff", "#30d158"] as const;
export const CUA_INK_BRUSH_WIDTH_DEFAULT = 4;
export const CUA_INK_BRUSH_WIDTH_MIN = 1;
export const CUA_INK_BRUSH_WIDTH_MAX = 32;

/** 统一悬浮画笔与对话条快捷键默认值：唤出/展开悬浮对话 Alt+Space、静默定格并显隐悬浮画笔 Alt+X、精细调色面板 B、清空画布 F7、桌面语音指挥 Alt+Shift+Space。 */
export const CUA_SHORTCUT_DEFAULTS = {
  miniWindow: "Alt+Space",
  screenInk: "Alt+X",
  inkPalette: "B",
  inkClear: "F7",
  voiceCommand: "Alt+Shift+Space",
  feedbackBar: "Alt+Shift+H",
} as const;
/** 双击 Esc 隐藏悬浮画笔与对话条的时间窗口（ms）。 */
export const SCREEN_INK_DOUBLE_ESC_MS = 450;
export type CuaShortcuts = {
  /** 唤出 / 展开统一悬浮对话条（历史字段名沿用 miniWindow 保持设置兼容）。 */
  miniWindow: string;
  /** 静默定格并显隐悬浮画笔。 */
  screenInk: string;
  /** 画笔内精细调色面板开关。 */
  inkPalette: string;
  /** 画布内清空全部笔迹的快捷键（默认 F7，支持键盘捕获改绑）。 */
  inkClear?: string;
  /** 唤出并显示 MiniSkydive 反馈指挥横栏的全局快捷键。 */
  voiceCommand?: string;
  /** 历史兼容字段（已停止注册全局快捷键与设置页展示）。 */
  feedbackBar?: string;
};

/** 反馈横栏拖拽后记住的左上角屏幕坐标（DIP）。 */
export const miniSkydiveBarGeometrySchema = z
  .object({
    x: z.number().int(),
    y: z.number().int(),
  })
  .strict();
export type MiniSkydiveBarGeometry = z.infer<typeof miniSkydiveBarGeometrySchema>;

export interface CuaMiniWindowGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  pinned: boolean;
}

export const CUA_MINI_WINDOW_MIN_WIDTH = 240;
export const CUA_MINI_WINDOW_MIN_HEIGHT = 240;

export const cuaMiniWindowGeometrySchema = z
  .object({
    x: z.number().int(),
    y: z.number().int(),
    width: z.number().int().min(CUA_MINI_WINDOW_MIN_WIDTH),
    height: z.number().int().min(CUA_MINI_WINDOW_MIN_HEIGHT),
    pinned: z.boolean().catch(true).default(true),
  })
  .strict();

// ============================================================================
// cuaEnabled 旧插件开关一次性迁移（纯函数）
// ============================================================================

export const CUA_ENABLED_MIGRATION_VERSION = 1;

export interface LegacyCuaEnabledMigrationInput {
  /** 已解析或被 schema 标记的设置事实。 */
  cuaEnabledMigrationInitialized?: boolean;
  /** 旧 `~/.zcode/cli/config.json` 的 `plugins.enabledPlugins["computer-use@zcode-plugins-official"]`。 */
  legacyComputerUsePluginEnabled: boolean;
}

/**
 * 首次升级把旧官方 computer-use 插件开关迁移为唯一总开关 `cuaEnabled`。
 *
 * 迁移只做一次（写入 `cuaEnabledMigrationInitialized = true`）；schema preprocess 在读到显式
 * `cuaEnabled` 时已把标记视为 true，因此不会覆盖用户显式值。
 */
export function resolveLegacyCuaEnabledMigration(
  input: LegacyCuaEnabledMigrationInput,
): { cuaEnabled: boolean; cuaEnabledMigrationInitialized: true } | null {
  if (input.cuaEnabledMigrationInitialized === true) return null;
  return {
    cuaEnabled: input.legacyComputerUsePluginEnabled === true,
    cuaEnabledMigrationInitialized: true,
  };
}

/** 关闭总开关时的结构化 disabled 结果（fail-closed）。 */
export function createCuaDisabledError(
  reason = "Computer Use is disabled (cuaEnabled=false).",
): CuaError {
  return { code: CUA_DISABLED_ERROR_CODE, message: reason };
}

export function createCuaDisabledActionResult(reason?: string): CuaActionResult {
  return {
    status: "refused",
    deliveryMode: "background",
    path: "none",
    possiblySent: false,
    error: createCuaDisabledError(reason),
  };
}

const CUA_NAMED_SINGLE_KEYS = new Set([
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
  "Space",
  "Tab",
]);

/**
 * 规范化 CUA 快捷键串（支持规范格式 "Ctrl+Shift+B" 与 Electron 风格 "Alt+Space"、"B"）。
 * - 修饰键仅认 Ctrl/CmdOrCtrl/Alt/Shift（大小写不敏感）；
 * - 末位主键接受单字母/数字、F1–F12、Space/Tab 或 Electron 命名键；
 * - 拒绝空格分隔多键和弦（如 "ctrl z x" 或 "ctrl+z+x"），返回 null 由调用方回退默认。
 */
export function normalizeCuaShortcutAccelerator(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const tokens = trimmed.split("+");
  const keyToken = tokens.at(-1) ?? "";
  if (!keyToken) return null;
  const mods: string[] = [];
  for (const token of tokens.slice(0, -1)) {
    const lower = token.toLowerCase();
    const canonical =
      lower === "ctrl" || lower === "control"
        ? "Ctrl"
        : lower === "cmdorctrl" || lower === "commandorcontrol"
          ? "CmdOrCtrl"
          : lower === "alt"
            ? "Alt"
            : lower === "shift"
              ? "Shift"
              : null;
    if (!canonical || mods.includes(canonical)) return null;
    mods.push(canonical);
  }
  let key: string | null = null;
  if (/^[a-zA-Z0-9]$/.test(keyToken)) {
    key = keyToken.toUpperCase();
  } else if (/^F(?:[1-9]|1[0-2])$/i.test(keyToken)) {
    key = keyToken.toUpperCase();
  } else {
    const namedMap: Record<string, string> = {
      space: "Space",
      tab: "Tab",
      enter: "Enter",
      escape: "Escape",
      esc: "Escape",
      backspace: "Backspace",
      delete: "Delete",
      insert: "Insert",
      home: "Home",
      end: "End",
      pageup: "PageUp",
      pagedown: "PageDown",
      up: "Up",
      down: "Down",
      left: "Left",
      right: "Right",
      plus: "Plus",
    };
    key = namedMap[keyToken.toLowerCase()] ?? null;
  }
  if (!key) return null;
  return [...mods, key].join("+");
}

/**
 * CUA 全局快捷键合法性：必须带修饰键，或本身是 F1–F12 功能键；
 * 拒绝裸字母/数字（避免 Electron globalShortcut 吞掉用户日常打字或注册失败）。
 */
export function isValidCuaGlobalShortcut(raw: string | null | undefined): boolean {
  const acc = normalizeCuaShortcutAccelerator(raw);
  if (!acc) return false;
  if (acc.includes("+")) return true;
  return CUA_NAMED_SINGLE_KEYS.has(acc) && !acc.startsWith("F") ? false : /^F\d+$/.test(acc);
}

/**
 * 精细调色面板快捷键规范化：允许裸单字母（如 B/V）或带修饰键组合（如 Ctrl+Shift+B / CmdOrCtrl+P）；
 * 非法值（如历史遗留的 "ctrl z x"）一律回退默认 "B"，保证画布内快捷键始终可用。
 */
export function resolveCuaPaletteShortcut(raw: string | null | undefined): string {
  const acc = normalizeCuaShortcutAccelerator(raw);
  if (!acc) return CUA_SHORTCUT_DEFAULTS.inkPalette;
  if (acc.includes("+")) return acc;
  return /^[A-Z]$/.test(acc) ? acc : CUA_SHORTCUT_DEFAULTS.inkPalette;
}

/** 把调色快捷键 accelerator（如 "B"、"Ctrl+Shift+B"）解析为画布 KeyboardEvent 匹配条件；非法值回退 B。 */
export function resolveCuaPaletteKeyMatch(binding: string | null | undefined): {
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
} {
  const canonical = resolveCuaPaletteShortcut(binding);
  const parts = canonical.split("+");
  const rawKey = parts.at(-1) ?? "B";
  let ctrl = false;
  let alt = false;
  let shift = false;
  for (const mod of parts.slice(0, -1)) {
    if (mod === "Ctrl" || mod === "CmdOrCtrl") ctrl = true;
    else if (mod === "Alt") alt = true;
    else if (mod === "Shift") shift = true;
  }
  const key = rawKey === "Space" ? " " : rawKey.toLowerCase();
  return { key, ctrl, alt, shift };
}

/**
 * 画布清空快捷键规范化：默认 F7；接受 F1-F12 或带修饰键组合，避免裸单字母与输入冲突。
 */
export function resolveCuaClearShortcut(raw: string | null | undefined): string {
  const acc = normalizeCuaShortcutAccelerator(raw);
  if (!acc || !isValidCuaGlobalShortcut(acc)) return CUA_SHORTCUT_DEFAULTS.inkClear;
  return acc;
}

/** 把清空画布快捷键（如 "F7"、"Ctrl+Shift+X"）解析为画布 KeyboardEvent 匹配条件。 */
export function resolveCuaClearKeyMatch(binding: string | null | undefined): {
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
} {
  const canonical = resolveCuaClearShortcut(binding);
  const parts = canonical.split("+");
  const rawKey = parts.at(-1) ?? CUA_SHORTCUT_DEFAULTS.inkClear;
  let ctrl = false;
  let alt = false;
  let shift = false;
  for (const mod of parts.slice(0, -1)) {
    if (mod === "Ctrl" || mod === "CmdOrCtrl") ctrl = true;
    else if (mod === "Alt") alt = true;
    else if (mod === "Shift") shift = true;
  }
  const key = rawKey === "Space" ? " " : rawKey.toLowerCase();
  return { key, ctrl, alt, shift };
}

// ============================================================================
// 原版 trycua/cua-driver 懒启 MCP 桥共享常量（desktop Main 与 UI 共用）
// ============================================================================

/** Main → Host → CLI/Antigravity 下发的懒启 CUA MCP loopback HTTP 地址与一次性随机 Bearer Token。 */
export const CUA_MCP_URL_ENV = "ZCODE_CUA_MCP_URL";
export const CUA_MCP_TOKEN_ENV = "ZCODE_CUA_MCP_TOKEN";

/** 对外暴露的 MCP Server 名称（模型可见工具名为 mcp__cua_driver__*）。 */
export const CUA_MCP_SERVER_NAME = "cua_driver";

/**
 * 从上游 cua-driver 全量工具中精选的 19 个核心桌面工具 + 2 个光标状态工具 + 1 个内部断连清理工具（共 22 项，写入 policy.yaml）：
 * - 网页/浏览器相关（browser_* / get_browser_state 等）、高危 kill_app、AGPL parse_visual_regions、录制与诊断等一律排除；
 * - 内部 end_session 仅供 v0.88.0 断连释放会话与残留 click.hold 按住态，绝不对外暴露给模型。
 */
export const CUA_DRIVER_READONLY_TOOL_NAMES = [
  "list_apps",
  "list_windows",
  "get_window_state",
  "get_desktop_state",
  "check_permissions",
  "clipboard_read",
  "get_agent_cursor_state",
] as const;

export const CUA_DRIVER_MUTATION_TOOL_NAMES = [
  "launch_app",
  "bring_to_front",
  "set_window_frame",
  "invoke_menu",
  "click",
  "hover",
  "drag",
  "type_text",
  "press_key",
  "set_value",
  "scroll",
  "run_steps",
  "clipboard_write",
  "set_agent_cursor",
] as const;

/** 仅允许桥接/驱动内部断连清理调用的会话生命周期工具（写入 policy.yaml，绝不暴露给模型）。 */
export const CUA_DRIVER_INTERNAL_LIFECYCLE_TOOL_NAMES = ["end_session"] as const;

export const CUA_DRIVER_ALLOWED_TOOL_NAMES: readonly string[] = [
  ...CUA_DRIVER_READONLY_TOOL_NAMES,
  ...CUA_DRIVER_MUTATION_TOOL_NAMES,
  ...CUA_DRIVER_INTERNAL_LIFECYCLE_TOOL_NAMES,
];

/**
 * 2b 紧凑结构化门面（Main CuaMcpBridge 对外唯一暴露的 2 个扁平 JSON Schema 工具，≤ 5.8 KB）：
 * - `apps`：列窗/可选合并已装应用、后台启动、置前、摆窗、查权限、剪贴板读写；
 * - `computer`：观察（窗口/桌面/region 裁剪/capture_id）、单步与最多 64 步批处理（含 invoke_menu 自动分段与 scroll_until 翻页）。
 */
export const CUA_COMPACT_MCP_TOOL_NAMES = ["apps", "computer"] as const;
export type CuaCompactMcpToolName = (typeof CUA_COMPACT_MCP_TOOL_NAMES)[number];

/** 向后兼容别名（与 CUA_COMPACT_MCP_TOOL_NAMES 同源）。 */
export const CUA_PACKED_MCP_TOOL_NAMES = CUA_COMPACT_MCP_TOOL_NAMES;
export type CuaPackedMcpToolName = CuaCompactMcpToolName;

/**
 * Option C（`serve --socket` 虚拟光标浮层 + `mcp --embedded --socket` 单步 `delivery_mode`）底层 19 个核心业务工具：
 * - 观察/查询 6 个：`list_apps`、`list_windows`、`get_window_state`、`get_desktop_state`、`check_permissions`、`clipboard_read`；
 * - 交互/变更 13 个：`launch_app`、`bring_to_front`、`set_window_frame`、`invoke_menu`、`click`、`hover`、`drag`、`type_text`、`press_key`、`set_value`、`scroll`、`run_steps`、`clipboard_write`；
 * 对外不再裸露这 19 个 schema（避免 77 KB 上下文膨胀），统一由 `CuaMcpBridge` 经 `apps` + `computer` 2 工具门面无损映射。
 */
export const CUA_EMBEDDED_READONLY_TOOL_NAMES = [
  "list_apps",
  "list_windows",
  "get_window_state",
  "get_desktop_state",
  "check_permissions",
  "clipboard_read",
] as const;
export const CUA_EMBEDDED_MUTATION_TOOL_NAMES = [
  "launch_app",
  "bring_to_front",
  "set_window_frame",
  "invoke_menu",
  "click",
  "hover",
  "drag",
  "type_text",
  "press_key",
  "set_value",
  "scroll",
  "run_steps",
  "clipboard_write",
] as const;
export const CUA_EMBEDDED_MCP_TOOL_NAMES: readonly string[] = [
  ...CUA_EMBEDDED_READONLY_TOOL_NAMES,
  ...CUA_EMBEDDED_MUTATION_TOOL_NAMES,
];

// ============================================================================
// Screen-Ink Staged Draft Helpers (pure, zero IO; shared by Main / Main UI / Mini)
// ============================================================================

export interface ScreenInkStagedTextEntry {
  readonly kind?: "annotation" | "text";
  readonly index: number;
  readonly annotationBlock?: string;
  readonly instruction: string;
}

/** 原文保留：把换行折叠为空格并转义双引号，与 packages/ui/src/screen-ink/annotation.ts 保持一致。 */
export function quoteScreenInkInstruction(text: string): string {
  return `"${text.replace(/\r\n?|\n/g, " ").replace(/"/g, '\\"')}"`;
}

export function formatScreenInkAnnotationSection(entry: ScreenInkStagedTextEntry): string {
  return [
    `--- 截图标注 #${entry.index} ---`,
    entry.annotationBlock ?? "",
    `用户指令（打字或语音转写）：${quoteScreenInkInstruction(entry.instruction)}`,
  ].join("\n");
}

/**
 * 拼接暂存草稿文本：图片数量与 `#1..#N` 编号只统计带图标注条目；
 * 纯文字条目只以简洁 `---` 隔断直接附原文，不套 `[Image: ...]` 或 `<screen_annotation>`。
 */
export function buildStagedScreenInkText(entries: readonly ScreenInkStagedTextEntry[]): string {
  if (entries.length === 0) return "";
  const annotationCount = entries.filter((entry) => entry.kind !== "text").length;
  const blocks: Array<{ text: string; textEntry: boolean }> = [];
  if (annotationCount > 0) {
    const header =
      annotationCount === 1
        ? "[Image: 1 张全屏合成标注图（按顺序对应下方截图标注 #1）]"
        : `[Image: ${annotationCount} 张全屏合成标注图（按顺序对应下方截图标注 #1–#${annotationCount}）]`;
    blocks.push({ text: header, textEntry: false });
  }
  let annotationIndex = 0;
  for (const entry of entries) {
    if (entry.kind === "text") {
      const raw = (entry.instruction ?? "").trim();
      if (raw) blocks.push({ text: raw, textEntry: true });
      continue;
    }
    annotationIndex += 1;
    blocks.push({
      text: formatScreenInkAnnotationSection({ ...entry, index: annotationIndex }),
      textEntry: false,
    });
  }
  if (blocks.length === 0) return "";
  let result = blocks[0]!.text;
  for (let index = 1; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    const separator = block.textEntry ? "\n\n---\n\n" : "\n\n";
    result += separator + block.text;
  }
  return result;
}

function collapseRemovedScreenInkSegment(text: string): string {
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * 把最新暂存分段文本同步进输入框正文，尽量保留用户手动补充或修改的文本。
 */
export function mergeComposerTextWithScreenInkSegment(input: {
  readonly currentText: string;
  readonly previousSegment: string;
  readonly nextSegment: string;
  readonly appendedEntrySection?: string;
}): string {
  const { currentText, previousSegment, nextSegment, appendedEntrySection } = input;
  if (nextSegment === previousSegment) return currentText;
  if (!nextSegment) {
    if (previousSegment && currentText.includes(previousSegment)) {
      return collapseRemovedScreenInkSegment(currentText.replace(previousSegment, ""));
    }
    return currentText;
  }
  if (!previousSegment) {
    if (!currentText.trim()) return nextSegment;
    return `${currentText.trimEnd()}\n\n${nextSegment}`;
  }
  if (currentText.includes(previousSegment)) {
    return currentText.replace(previousSegment, nextSegment);
  }
  if (!currentText.trim()) return nextSegment;
  if (appendedEntrySection) {
    return `${currentText.trimEnd()}\n\n${appendedEntrySection}`;
  }
  return currentText;
}

export function isMainWindowInBackgroundState(
  state:
    | { visible: boolean; minimized?: boolean; focused?: boolean; fullyOccluded?: boolean }
    | null
    | undefined,
): boolean {
  if (!state) return true;
  if (!state.visible || state.minimized === true) return true;
  if (typeof state.fullyOccluded === "boolean") return state.fullyOccluded;
  return state.focused === false;
}
