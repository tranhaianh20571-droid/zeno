/**
 * 后台小浮窗紧凑视图（`packages/ui/src/mini-window/`）的公开 props 类型。
 *
 * 纯展示 + 回调注入（对齐 Track E `screen-ink` 的模式）：
 * - 不直触 `window.zcode`、不 import Electron、不新建第二套 Zustand 会话 Store；
 * - 会话列表、流式消息、CUA 队列快照、置顶状态全部由调用方（Track H 在 mini renderer 中
 *   通过 `useServices()` / `IPlatformService` / 主窗共享投影）组装后通过 props 传入；
 * - 所有用户操作只通过回调上报（回调内 Track H 调 `services.cuaSteerService` /
 *   `IPlatformService` 小浮窗方法 / 单屏画笔入口）。
 */
import type { ReactNode } from "react";
import type { ExpandMiniWindowToMainOptions, Locale, ModelSelection } from "@zcode/shared";
import type { MiniWindowRect } from "./resizeMath.js";

/** 顶部会话视图模式（对齐主侧栏 4 种视图：按项目 / 按分组 / 最近更新 / 按未读）。 */
export type MiniWindowSessionViewMode = "project" | "group" | "recent" | "unread";

/** 顶部任务分组项（对齐 `TaskGroup` 只读投影）。 */
export interface MiniWindowTaskGroupOption {
  readonly id: string;
  readonly title: string;
  readonly color?: string;
}

/** 顶部项目筛选值：全部项目 / 未归类（projectId 为空）/ 具体项目 ID。 */
export type MiniWindowProjectFilter = "all" | "ungrouped" | (string & {});

/** 顶部项目列表项（对齐 `VirtualProject` 只读投影）。 */
export interface MiniWindowProjectOption {
  readonly id: string;
  readonly name: string;
  readonly primaryRoot?: string;
  readonly pinned?: boolean;
}

/** 移动会话到项目的结果（缺目录时必须显式二次确认才可 addMissingRoot）。 */
export type MiniWindowMoveSessionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly needsRootConfirmation: true; readonly workspacePath: string }
  | { readonly ok: false; readonly error: string };

/** 模型下拉中的单个模型项（附带可选思考强度档位）。 */
export interface MiniWindowModelOption {
  readonly modelId: string;
  readonly displayName: string;
  readonly reasoningLevels: readonly string[];
}

/** 模型下拉按 Provider 分组的投影。 */
export interface MiniWindowModelProviderGroup {
  readonly providerId: string;
  readonly providerName: string;
  readonly models: readonly MiniWindowModelOption[];
}

/** 顶部会话切换下拉项。 */
export interface MiniWindowSessionOption {
  readonly id: string;
  readonly title: string;
  readonly projectId?: string | null;
  readonly groupId?: string | null;
  readonly unreadAt?: number;
  readonly workspacePath?: string;
  readonly workspaceIdentity?: string;
  readonly updatedAt?: number;
}

export interface MiniWindowImageAttachment {
  readonly id: string;
  /** 可直接给 `<img src>` 的地址（data: / https: / blob: / 已解析的本地预览 URL）。 */
  readonly src: string;
  /** `zcode-artifact://` 受控附件引用；存在时由画廊组件通过 `readAttachment` 异步解析为 Blob URL，不直接放入 `<img src>`。 */
  readonly artifactRef?: string;
  readonly alt?: string;
}

/** 对话内联读取 `zcode-artifact://` 附件字节的窄回调。 */
export type MiniWindowAttachmentReader = (params: {
  readonly sessionId: string;
  readonly ref: string;
  readonly signal?: AbortSignal;
}) => Promise<
  | { readonly bytes: Uint8Array; readonly mediaType: string }
  | { readonly url: string; readonly mediaType: string }
>;

/** 仅针对生图工具保留的结构化载荷，供小浮窗内联渲染画廊/GIF/骨架/墓碑。 */
export interface MiniWindowImageGenPayload {
  readonly tool: "generate" | "inspect";
  readonly input?: unknown;
  readonly output?: unknown;
  readonly raw?: unknown;
  readonly error?: string;
}

/**
 * 精简工具卡片（展示在对话流中）。
 * 调用方也可直接预投影为 kind: "tool" 的 MiniWindowMessageItem。
 */
export interface MiniWindowToolCallSummary {
  readonly id: string;
  readonly toolName: string;
  readonly status: "running" | "success" | "error" | "pending" | "cancelled";
  readonly summary?: string;
  /** 工具标签，如 "ComputerUse" / "Bash" / "Read"；可选。 */
  readonly tag?: string;
  readonly detail?: string;
  /** 仅生图工具携带：保留画廊渲染所需的轻量结构化字段，其余工具不携带。 */
  readonly imageGen?: MiniWindowImageGenPayload;
}

export type MiniWindowMessagePart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly image: MiniWindowImageAttachment }
  | { readonly type: "tool"; readonly tool: MiniWindowToolCallSummary };

export interface MiniWindowMessageItem {
  readonly id: string;
  readonly role: "user" | "assistant" | "system" | "tool";
  /** 纯文本/Markdown 快捷字段（与 parts 二选一或 parts 中补充文本）。 */
  readonly content?: string;
  /** 结构化分段（文本/单图/多图/工具调用按顺序内联）。 */
  readonly parts?: readonly MiniWindowMessagePart[];
  /** 是否正在流式输出（流式期间 text 段走 Streamdown streaming 解析）。 */
  readonly streaming?: boolean;
}

/**
 * 活跃 CUA 任务条数据（直接对齐 `@zcode/shared` 的 CuaQueueStatus / CuaQueueActiveTask 投影）。
 * active 与 queuedCount 全空时不渲染任务条。
 */
export interface MiniWindowCuaActiveTaskView {
  readonly taskId: string;
  readonly targetApp?: string;
  readonly step?: number;
  readonly maxSteps?: number;
  readonly summary?: string;
  readonly softPaused?: boolean;
  readonly sessionId?: string;
}

export interface MiniWindowCuaTaskBarState {
  readonly active: MiniWindowCuaActiveTaskView | null;
  readonly queuedCount: number;
}

export type MiniWindowVoiceInputState = "idle" | "requesting" | "recording" | "finishing";

export interface MiniWindowLabels {
  // 顶部栏
  windowTitle: string;
  dragHandleLabel: string;
  sessionSwitcherLabel: string;
  sessionPlaceholder: string;
  sessionSearchPlaceholder: string;
  noSessions: string;
  viewByProjectLabel: string;
  viewByGroupLabel: string;
  viewRecentlyUpdatedLabel: string;
  viewUnreadLabel: string;
  ungroupedGroupLabel: string;
  noUnreadSessions: string;
  projectFilterAllLabel: string;
  projectUngroupedLabel: string;
  projectNewSessionLabel: string;
  projectAddDirectoryLabel: string;
  projectMoveSessionLabel: string;
  projectConfirmAddRootTitle: string;
  projectConfirmLabel: string;
  projectCancelLabel: string;
  pinOnLabel: string;
  pinOffLabel: string;
  expandToMainLabel: string;
  dismissLabel: string;
  resizeHandleLabel: (direction: MiniWindowResizeDirection) => string;

  // CUA 任务条
  cuaTaskBarLabel: string;
  cuaTargetAppFallback: string;
  cuaStepLabel: (step: number, maxSteps?: number) => string;
  cuaQueuedCountLabel: (count: number) => string;
  cuaPauseLabel: string;
  cuaResumeLabel: string;
  cuaSoftPausedBadge: string;
  cuaInkCorrectionLabel: string;
  cuaStopTaskLabel: string;

  // 对话区
  conversationLogLabel: string;
  emptyConversationTitle: string;
  emptyConversationHint: string;
  streamingIndicatorLabel: string;
  workingForLabel: (seconds: number) => string;
  thinkingLabel: string;
  copyImageLabel: string;
  previewImageLabel: (index: number, total: number) => string;
  closePreviewLabel: string;
  previousImageLabel: string;
  nextImageLabel: string;
  toolStatusLabel: (status: MiniWindowToolCallSummary["status"]) => string;
  expandToolLabel: string;
  collapseToolLabel: string;

  // 底部输入区
  composerLabel: string;
  composerPlaceholder: string;
  composerInkButtonLabel: string;
  composerInkShortcutTitle: string;
  modelSelectLabel: string;
  modelPlaceholder: string;
  modelSearchPlaceholder: string;
  noModels: string;
  thoughtLevelLabel: string;
  thoughtLevelAutoLabel: string;
  modelSwitchingLabel: string;
  modelSwitchFailedLabel: string;
  voiceStartLabel: string;
  voiceStopLabel: string;
  voiceConnectingLabel: string;
  voiceRecognizingLabel: string;
  voiceUnavailableHint: string;
  sendLabel: string;
  stopGenerationLabel: string;
  connectionBannerLabel: string;
}

export type MiniWindowResizeDirection =
  | "n"
  | "s"
  | "e"
  | "w"
  | "ne"
  | "nw"
  | "se"
  | "sw";

export interface MiniWindowPlatformActions {
  /** 切换置顶图钉（Main controller.setPinned）。 */
  readonly setPinned?: (pinned: boolean) => void | Promise<void>;
  /** 在主窗口展开（Main controller.expandToMain + 定位主窗到 sessionId）。 */
  readonly expandToMain?: (input?: ExpandMiniWindowToMainOptions) => void | Promise<void>;
  /** 收回小浮窗（Main controller.hide）。 */
  readonly hide?: () => void | Promise<void>;
}

export interface MiniWindowCuaActions {
  readonly pause?: (taskId: string) => void | Promise<void>;
  readonly resume?: (taskId: string) => void | Promise<void>;
  readonly stop?: (taskId: string) => void | Promise<void>;
  /**
   * 画笔纠偏：打开预选为「纠偏任务」的单屏画笔。
   * Track H 负责先 0ms softPause(taskId) 再打开画笔（entrySource="correction-bar"）。
   */
  readonly startInkCorrection?: (input: {
    taskId: string;
    targetApp?: string;
    sessionId?: string;
  }) => void | Promise<void>;
}

export interface MiniWindowSendPayload {
  readonly text: string;
  readonly sessionId?: string;
}

export interface MiniWindowComposerActions {
  readonly send: (payload: MiniWindowSendPayload) => void | Promise<void>;
  readonly stopGeneration?: () => void | Promise<void>;
  /** Alt+D 单屏画笔（默认发给当前对话，除非用户切换目标胶囊）。 */
  readonly openInk?: () => void | Promise<void>;
  readonly toggleVoice?: () => void | Promise<void>;
}

export interface ZCodeMiniWindowViewProps {
  readonly locale?: Locale;
  readonly labels?: Partial<MiniWindowLabels>;
  readonly theme?: "light" | "dark" | "zai-light" | "zai-dark" | "system";

  // 顶部栏数据与回调
  readonly sessions: readonly MiniWindowSessionOption[];
  readonly activeSessionId?: string | null;
  readonly draftProjectName?: string;
  readonly taskUsage?: import("react").ComponentProps<typeof import("../chat-input-toolbar/contextUsage.js").ChatContextUsage>["taskUsage"];
  readonly onSelectSession: (sessionId: string) => void;
  readonly projects?: readonly MiniWindowProjectOption[];
  readonly taskGroups?: readonly MiniWindowTaskGroupOption[];
  readonly sessionViewMode?: MiniWindowSessionViewMode;
  readonly onSessionViewModeChange?: (mode: MiniWindowSessionViewMode) => void;
  readonly projectFilter?: MiniWindowProjectFilter;
  readonly onProjectFilterChange?: (filter: MiniWindowProjectFilter) => void;
  readonly onNewSession?: (projectId?: string | null) => void | Promise<void>;
  readonly onAddProjectDirectory?: () => void | Promise<void>;
  readonly onMoveSessionToProject?: (input: {
    sessionId: string;
    projectId: string;
    addMissingRoot?: boolean;
  }) => Promise<MiniWindowMoveSessionResult>;
  readonly pinned?: boolean;
  readonly onPinnedChange?: (pinned: boolean) => void;
  readonly onExpandToMain?: (input?: ExpandMiniWindowToMainOptions) => void | Promise<void>;
  readonly onDismiss: () => void | Promise<void>;

  // CUA 任务条
  readonly cuaTask?: MiniWindowCuaTaskBarState | null;
  readonly onCuaPause?: (taskId: string) => void | Promise<void>;
  readonly onCuaResume?: (taskId: string) => void | Promise<void>;
  readonly onCuaInkCorrection?: (input: {
    taskId: string;
    targetApp?: string;
    sessionId?: string;
  }) => void | Promise<void>;
  readonly onCuaStop?: (taskId: string) => void | Promise<void>;

  // 对话区
  readonly messages: readonly MiniWindowMessageItem[];
  readonly isStreaming?: boolean;
  readonly workingStartedAt?: number | null;
  readonly isConnected?: boolean;
  readonly emptyStateHint?: string;
  readonly workspacePath?: string;
  readonly workspaceIdentity?: string;
  readonly sessionIdForLinks?: string;
  readonly readAttachment?: MiniWindowAttachmentReader;

  // 模型与思考强度选择
  readonly modelGroups?: readonly MiniWindowModelProviderGroup[];
  readonly selectedModel?: ModelSelection | null;
  readonly modelSwitching?: boolean;
  readonly modelError?: string | null;
  readonly onSelectModel?: (selection: ModelSelection) => void | Promise<void>;

  // 底部输入框（支持受控/非受控草稿）
  readonly draft?: string;
  readonly onDraftChange?: (draft: string) => void;
  readonly stagedInkSlot?: ReactNode;
  readonly hasStagedInk?: boolean;
  /** 当前治理模式（Native / Intent），供小浮屏切换。 */
  readonly governanceMode?: "native" | "intent";
  readonly governanceModeSwitching?: boolean;
  readonly onToggleGovernanceMode?: () => void | Promise<void>;
  readonly onSend: (payload: MiniWindowSendPayload) => void | Promise<void>;
  readonly onStopGeneration?: () => void | Promise<void>;
  readonly onOpenInk?: () => void | Promise<void>;
  readonly voiceState?: MiniWindowVoiceInputState;
  readonly onToggleVoice?: () => void | Promise<void>;
  readonly voiceEnabled?: boolean;
  readonly onOpenExternalUrl?: (url: string) => void;

  /**
   * 可选：8 方向自绘手柄缩放回调（Windows 上 thickFrame:true 原生 8 方向缩放为主，
   * 此处提供 CSS 层手柄作为额外兜底；宿主根据增量计算新 bounds 后调用 window.resizeTo/moveTo）。
   */
  readonly onResizeBounds?: (input: {
    direction: MiniWindowResizeDirection;
    nextBounds: MiniWindowRect;
  }) => void;
  /** 8 方向缩放最小/最大夹紧边界（一般为当前显示器 workArea，缺省不限制）。 */
  readonly resizeBoundsLimit?: MiniWindowRect;
  /** 可选：对话区空白区域（含短文本右侧大片空白）按下拖动窗口回调（排除输入框、滚动条与实际文字）。 */
  readonly onDragWindow?: (payload: {
    phase: "start" | "move" | "end";
    dx?: number;
    dy?: number;
  }) => void;
}
