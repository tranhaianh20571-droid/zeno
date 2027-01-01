/**
 * 原独立后台小浮窗退役后保留的共享模型选择器与文案类型（`MiniWindowModelPicker` / `modelHelpers` / `labels`）。
 *
 * 当前复用方：统一悬浮窗模型选择器与 `SubagentSidePaneFooter`（子代理侧栏模型切换）。
 */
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

/** 仅针对生图工具保留的结构化载荷。 */
export interface MiniWindowImageGenPayload {
  readonly tool: "generate" | "inspect";
  readonly input?: unknown;
  readonly output?: unknown;
  readonly raw?: unknown;
  readonly error?: string;
}

/** 精简工具卡片状态摘要。 */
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

export type MiniWindowResizeDirection =
  | "n"
  | "s"
  | "e"
  | "w"
  | "ne"
  | "nw"
  | "se"
  | "sw";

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
