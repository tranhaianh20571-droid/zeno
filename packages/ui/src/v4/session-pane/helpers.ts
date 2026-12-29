import type { useSubagents } from "@/hooks/useSubagents.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { WORKSPACE_FILE_DRAG_MIME } from "@/lib/workspaceFileDrag.js";
import type { ZCodeUiError } from "@/lib/zcodeUiError.js";
import type { ComposerEditSession } from "@/composer-edit-mode/index.js";
import {
  createComposerSubmissionConfig,
  type ComposerSubmissionConfig,
} from "@/v4/composer/composerSubmissionConfig.js";
import type { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import { parseV4VisibleSlashCommand } from "@/v4/slashCommands.js";
import type { ConversationPromptTelemetrySeed } from "@/v4/telemetry/conversationTelemetrySupervisor.js";
import type { HighspeedCardSnapshot, SessionCreateSource } from "@zcode/shared";
import type {
  CommandAck,
  CommandEnvelope,
  CommandType,
  ConversationSnapshot,
  SessionErrorInfo,
} from "@zcode/shared/zcode-protocol-v4";
import { submissionModeSchema } from "@zcode/shared/zcode-protocol-v4";

export type SessionPaneIntl = ReturnType<typeof useZCodeIntl>["intl"];

export type SessionPaneCommandDispatch = (
  type: CommandType,
  payload: Record<string, unknown>,
  targetSessionId: string | null,
  baseRevision?: number,
  baseLogEpoch?: string,
  telemetrySeed?: ConversationPromptTelemetrySeed,
  highspeedCard?: HighspeedCardSnapshot,
  onEnvelopeCreated?: (envelope: CommandEnvelope) => void,
  creationProjectId?: string | null,
  sessionCreateSource?: SessionCreateSource,
  recentSubmissionOverride?: ComposerSubmissionConfig | null,
  creationTaskGroupId?: string | null,
  submittedDraftText?: string,
) => Promise<CommandAck>;

export function createSessionErrorKey(
  sessionId: string | null | undefined,
  error: SessionErrorInfo,
): string {
  return [
    sessionId?.trim() || "draft",
    error.code,
    error.at,
    error.message,
    error.traceId ?? "",
    error.detail ?? "",
  ].join(":");
}

export const EMPTY_SUBAGENT_PROJECTION: NonNullable<ConversationSnapshot["subagents"]> = {
  revision: 0,
  childSessionIds: [],
  running: [],
  endedTotal: 0,
};

export const MAX_CONVERSATION_FILE_CHANGES_CACHE_ENTRIES = 20;

export function toComposerUiError(
  sessionId: string | null | undefined,
  error: SessionErrorInfo,
): ZCodeUiError {
  return {
    code: error.code,
    message: error.message,
    ...(error.traceId ? { traceId: error.traceId } : {}),
    ...(error.detail ? { detail: error.detail } : {}),
    ...(error.underlyingErrorMessage
      ? { underlyingErrorMessage: error.underlyingErrorMessage }
      : {}),
    ...(error.underlyingErrorDetail ? { underlyingErrorDetail: error.underlyingErrorDetail } : {}),
    // V4 snapshot 已携带安全归因；此处透传归因字段，保证错误按安全归因聚类。
    ...(error.attribution ? { attribution: error.attribution } : {}),
    ...(sessionId ? { taskId: sessionId } : {}),
  };
}

export function submissionConfigFromCommand(
  type: CommandType,
  payload: Record<string, unknown>,
): ComposerSubmissionConfig | null {
  const candidate =
    type === "createSession"
      ? (payload.firstInput as Record<string, unknown> | undefined)
      : type === "sendText" || type === "sendGoalCommand"
        ? payload
        : undefined;
  if (!candidate?.modelSelection || !candidate.mode) return null;
  return {
    modelSelection: candidate.modelSelection as ComposerSubmissionConfig["modelSelection"],
    mode: candidate.mode as ComposerSubmissionConfig["mode"],
    planEnabled:
      typeof candidate.planEnabled === "boolean"
        ? candidate.planEnabled
        : candidate.mode === "plan",
  };
}

export function isConversationFileDrag(dataTransfer: DataTransfer): boolean {
  const types = Array.from(dataTransfer.types);
  return (
    types.includes("Files") ||
    types.includes(WORKSPACE_FILE_DRAG_MIME) ||
    Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file")
  );
}

/**
 * 编辑排队消息时 kind 不变（docs/ui/composer-edit-mode.md）：goal 项必须保留 /goal，
 * 普通项不能改成 /goal 命令，否则 CLI 原地替换后消费语义与用户看到的文字不一致。
 */
export function composerEditQueueKindMismatch(
  inputKind: ComposerEditSession["inputKind"],
  text: string,
): "goal" | "text" | null {
  const isGoal = parseV4VisibleSlashCommand(text.trim())?.kind === "sendGoalCommand";
  if (inputKind === "sendGoalCommand" && !isGoal) return "goal";
  if (inputKind === "sendText" && isGoal) return "text";
  return null;
}

/**
 * Highspeed 发送起点的 pane 绑定（spec §9.2）：在触发发送的同步阶段冻结，prepare 返回时据此
 * 判断 pane 是否仍停在本轮发送所属的 Task / 草稿，决定是否在本 pane 呈现卡并登记激活。
 */
export interface HighspeedPaneOrigin {
  sessionId: string | null;
  /** 发送起点时的 pane 绑定代次；草稿首发据此判断 pane 是否离开过该草稿。 */
  paneBinding: number;
  draftId: string | null;
}

// 配置 reader 只捕获配置 ref/模型投影；不能因复用回调而带住 SessionPane 的旧 lease。
export function createSubmissionConfigReader(
  draftConfigRef: ReturnType<typeof useDraftConfigControl>["draftConfigRef"],
  modelSelectionView: Parameters<typeof createComposerSubmissionConfig>[1],
) {
  return () => createComposerSubmissionConfig(draftConfigRef.current, modelSelectionView);
}

export function createDraftConfigReader(
  draftConfigRef: ReturnType<typeof useDraftConfigControl>["draftConfigRef"],
) {
  return () => {
    const config = draftConfigRef.current;
    const mode = submissionModeSchema.safeParse(config.mode);
    return {
      ...(mode.success ? { mode: mode.data } : {}),
      planEnabled: config.planEnabled ?? false,
      ...(config.modelSelection ? { modelSelection: config.modelSelection } : {}),
    };
  };
}

// Bug 原因：缓存的 agentColor 曾连带持有 SessionPane 的旧 lease；工厂只捕获展示数据。
export function createAgentPresentationCapabilities(agents: ReturnType<typeof useSubagents>["agents"]) {
  return {
    agentColor: (name: string) => {
      const key = name.trim().toLowerCase();
      return agents.find(
        (agent) => agent.name.trim().toLowerCase() === key || agent.id.trim().toLowerCase() === key,
      )?.color;
    },
  };
}

export const EMPTY_COLLAPSED_INTERACTION_IDS: Record<string, true> = {};
export const EMPTY_AWAITING_CONFIRMATION_REASONING_ROW_IDS: ReadonlySet<number> = new Set();

/** SessionPane 根节点选择器，对应根节点上的 data-session-pane-root。 */
const SESSION_PANE_ROOT_SELECTOR = "[data-session-pane-root]";
// TaskFindDialog 的行内查找条是 aria-modal="false" 的非模态 dialog，不拦截。
const MODAL_DIALOG_SELECTOR = '[role="dialog"]:not([aria-modal="false"]), [role="alertdialog"]';

/**
 * 窗口级快捷键的对话区域路由（docs/chat/composer-voice-input.md「快捷键」）。
 * 一个窗口可能同时挂着多个 SessionPane（分屏、侧栏辅助对话、未显示的 workspace），各自在 window 上监听，
 * 按事件目标所在的对话区域决定归属，保证只有一个 pane 响应：
 * - 目标在某个 SessionPane 根节点内：只归该 pane；
 * - 目标不在任何 SessionPane 内：在模态对话框里不处理，否则只归可接收区域外按键的 pane。
 */
export function isKeyboardEventForPane(
  event: KeyboardEvent,
  pane: HTMLElement | null,
  acceptOutsidePane: boolean,
): boolean {
  if (!pane) return false;
  const target = event.target instanceof Element ? event.target : null;
  const targetPane = target?.closest(SESSION_PANE_ROOT_SELECTOR) ?? null;
  if (targetPane) return targetPane === pane;
  if (target?.closest(MODAL_DIALOG_SELECTOR)) return false;
  return acceptOutsidePane;
}
