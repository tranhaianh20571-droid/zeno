import { useCallback, useEffect, useMemo, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { ConversationSelectionText } from "@zcode/shared";
import { BUILTIN_MODEL_PROVIDER_IDS, isRemoteWorkspaceIdentity } from "@zcode/shared";
import type {
  AttachmentRef,
  CommandAck,
  ConversationRowTarget,
  ConversationSnapshot,
} from "@zcode/shared/zcode-protocol-v4";
import {
  isModelNotInRegistryError,
  type ChatErrorBannerModelConfigTarget,
} from "@/ChatErrorBanner.js";
import type { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import {
  createCodingPlanFunnelContext,
  resolveCodingPlanEntryPlanState,
} from "@/lib/codingPlanFunnelTelemetry.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import type { ZCodeUiError } from "@/lib/zcodeUiError.js";
import { logger } from "@/logger.js";
import { isRequestVerificationConfigNetworkError } from "@/request-security-edition/errors.js";
import type { useOptionalCodingPlanUpgradeDialog } from "@/settings/CodingPlanUpgradeDialogProvider.js";
import type { resolveSessionModelUnavailable } from "@/v4/composer/composerSubmissionConfig.js";
import type { getConversationRowsPartition } from "@/v4/conversationProjectionStore.js";
import { resolveMcpUnavailableNoticeInPartition } from "@/v4/mcpUnavailableBannerNotice.js";
import { useV4SessionQuotaBanner } from "@/v4/useV4SessionQuotaBanner.js";
import { createSessionErrorKey, toComposerUiError, type SessionPaneIntl } from "./helpers.js";

export interface UseComposerErrorBannerOptions {
  sessionId: string | null;
  isDraft: boolean;
  isRunning: boolean;
  retryActionsEnabled: boolean;
  snapshot: ConversationSnapshot | null;
  snapshotRef: MutableRefObject<ConversationSnapshot | null>;
  rowsPartition: ReturnType<typeof getConversationRowsPartition> | null;
  draftModelProviderId: string | null;
  draftModelId: string | null;
  workspaceIdentity?: string;
  usageStatsService: ReturnType<typeof useBaseWorkspaceServices>["usageStatsService"];
  dismissedErrorKeys: readonly string[];
  setDismissedErrorKeys: Dispatch<SetStateAction<readonly string[]>>;
  draftModelReadinessError: ZCodeUiError | null;
  dismissDraftModelReadinessError: () => void;
  sendSubmissionError: ZCodeUiError | null;
  setSendSubmissionError: Dispatch<SetStateAction<ZCodeUiError | null>>;
  sessionModelUnavailable: ReturnType<typeof resolveSessionModelUnavailable>;
  dismissedModelUnavailableKey: string | null;
  setDismissedModelUnavailableKey: Dispatch<SetStateAction<string | null>>;
  handleEdit: (
    target: ConversationRowTarget,
    newText: string,
    attachments?: readonly AttachmentRef[],
    workspaceMode?: "preserve" | "rewind",
    conversationQuotes?: ConversationSelectionText[],
  ) => Promise<false | "blocked" | CommandAck>;
  openSettingsTab: () => void;
  codingPlanUpgradeDialog: ReturnType<typeof useOptionalCodingPlanUpgradeDialog>;
  providerFamilyDomain: string | undefined;
  intl: SessionPaneIntl;
}

export function useComposerErrorBanner({
  sessionId,
  isDraft,
  isRunning,
  retryActionsEnabled,
  snapshot,
  snapshotRef,
  rowsPartition,
  draftModelProviderId,
  draftModelId,
  workspaceIdentity,
  usageStatsService,
  dismissedErrorKeys,
  setDismissedErrorKeys,
  draftModelReadinessError,
  dismissDraftModelReadinessError,
  sendSubmissionError,
  setSendSubmissionError,
  sessionModelUnavailable,
  dismissedModelUnavailableKey,
  setDismissedModelUnavailableKey,
  handleEdit,
  openSettingsTab,
  codingPlanUpgradeDialog,
  providerFamilyDomain,
  intl,
}: UseComposerErrorBannerOptions) {
  const controlLastError = snapshot?.control.lastError ?? null;
  const controlLastErrorKey = controlLastError
    ? createSessionErrorKey(snapshot?.sessionId ?? sessionId, controlLastError)
    : null;
  const projectedComposerError =
    controlLastError && controlLastErrorKey && !dismissedErrorKeys.includes(controlLastErrorKey)
      ? toComposerUiError(snapshot?.sessionId ?? sessionId, controlLastError)
      : null;
  // 官方 Server MCP 不可用（额度耗尽 / 无 Coding Plan）：事实来自 tool row 上的结构化标识，
  // 与模型额度是两条独立信息通道，这里只做投影。
  const mcpUnavailableNotice = useMemo(
    () => resolveMcpUnavailableNoticeInPartition(rowsPartition),
    [rowsPartition],
  );
  const quotaBanner = useV4SessionQuotaBanner({
    sessionId: snapshot?.sessionId ?? sessionId,
    error: controlLastError,
    errorKey: controlLastErrorKey,
    phase: snapshot?.control.phase ?? null,
    // 草稿的模型选择尚未提交到会话快照；旧初始快照不能覆盖当前输入框所选供应商。
    providerId: isDraft ? draftModelProviderId : (snapshot?.config.provider ?? null),
    modelId: isDraft ? draftModelId : (snapshot?.config.model ?? null),
    usageStatsService,
    mcpUnavailableNotice,
  });
  // Bug 根因：当前显示哪条错误与「关闭」归谁曾在两处分别判断——渲染按「未关闭」状态取横幅，关闭处理却按
  // 原始状态分支；用户关掉模型失效横幅后，后续投影错误横幅的关闭按钮会一直落到已关闭的那条上而失效。
  // 这里把显示与关闭动作在同一处派生，两者不可能再分叉。
  const composerBanner = useMemo<{ error: ZCodeUiError; dismiss: () => void } | null>(() => {
    if (draftModelReadinessError) {
      return { error: draftModelReadinessError, dismiss: dismissDraftModelReadinessError };
    }
    if (sendSubmissionError) {
      return { error: sendSubmissionError, dismiss: () => setSendSubmissionError(null) };
    }
    // 会话模型已失效是当前最可操作的事实（解释了发送为何被禁用），先于历史投影错误显示。
    if (sessionModelUnavailable && sessionModelUnavailable.key !== dismissedModelUnavailableKey) {
      const { error, key } = sessionModelUnavailable;
      return { error, dismiss: () => setDismissedModelUnavailableKey(key) };
    }
    // Core 残余路径（子代理、目标续跑）产生的 provider_not_found / model_not_found 与上面的横幅是同一
    // 事实、同一文案；模型仍失效时不再重复显示，避免关掉一条又弹出一条相同提示。
    const projected =
      quotaBanner.takesOverError ||
      (sessionModelUnavailable &&
        projectedComposerError &&
        isModelNotInRegistryError(projectedComposerError))
        ? null
        : projectedComposerError;
    if (!projected || !controlLastErrorKey) return null;
    const key = controlLastErrorKey;
    return {
      error: projected,
      // v4 control.lastError 是投影事实，单纯关闭 banner 不会改投影。
      // 这里只记录当前错误指纹，避免下一次 render 把同一条错误立刻重新顶回来；新错误 at/message 变化仍会显示。
      dismiss: () =>
        setDismissedErrorKeys((keys) => (keys.includes(key) ? keys : [...keys.slice(-19), key])),
    };
  }, [
    controlLastErrorKey,
    dismissDraftModelReadinessError,
    dismissedModelUnavailableKey,
    draftModelReadinessError,
    projectedComposerError,
    quotaBanner.takesOverError,
    sendSubmissionError,
    sessionModelUnavailable,
    setDismissedErrorKeys,
    setDismissedModelUnavailableKey,
    setSendSubmissionError,
  ]);
  const composerError = composerBanner?.error ?? null;
  const retryConfigReadRow = snapshot?.rows.window.findLast(
    (row) => row.kind === "userInput" && row.origin === "realUser",
  );
  const retryConfigReadEnabled =
    retryActionsEnabled &&
    !isRunning &&
    isRequestVerificationConfigNetworkError(composerError) &&
    retryConfigReadRow?.actions?.canEdit === true &&
    Boolean(retryConfigReadRow.entityId);
  const handleRetryConfigRead = useCallback(() => {
    const current = snapshotRef.current;
    if (
      !retryActionsEnabled ||
      !current ||
      current.control.canStop ||
      !isRequestVerificationConfigNetworkError(current.control.lastError)
    )
      return;
    const row = current.rows.window.findLast(
      (item) => item.kind === "userInput" && item.origin === "realUser",
    );
    if (!row || row.kind !== "userInput" || !row.actions?.canEdit || !row.entityId) return;
    // 配置失败时没有 assistant 行；复用权威 edit 命令重跑原输入，保留附件且不追加第二条消息。
    const text = row.epilogueStart === undefined ? row.text : row.text.slice(0, row.epilogueStart);
    void handleEdit(
      { rowId: row.rowId, entityId: row.entityId },
      text,
      row.attachments,
      "preserve",
      row.conversationQuotes,
    ).catch((error: unknown) => {
      logger.warn("[v4-pane] 配置读取失败后重试原消息失败", { error });
    });
  }, [handleEdit, retryActionsEnabled, snapshotRef]);
  useEffect(() => {
    setSendSubmissionError(null);
    setDismissedModelUnavailableKey(null);
  }, [sessionId, setDismissedModelUnavailableKey, setSendSubmissionError]);
  const handleDismissComposerError = useCallback(() => composerBanner?.dismiss(), [composerBanner]);
  // 远端 workspace 的模型目录来自远端 Registry；本机配置保存后由 Provisioning 自动下发，
  // 因此缺模型横幅只切换措辞，配置/升级动作仍统一指向本机。
  const modelConfigTarget: ChatErrorBannerModelConfigTarget = isRemoteWorkspaceIdentity(
    workspaceIdentity ?? "",
  )
    ? "remote"
    : "local";
  const handleOpenModelSettings = useCallback(() => {
    setPendingSettingsSectionIntent("modelProvider");
    openSettingsTab();
  }, [openSettingsTab]);
  const handleOpenModelUpgrade = useCallback(() => {
    if (!codingPlanUpgradeDialog) return;
    const providerId =
      providerFamilyDomain === "bigmodel"
        ? BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan
        : BUILTIN_MODEL_PROVIDER_IDS.zaiIndividualCodingPlan;
    codingPlanUpgradeDialog.openCodingPlanUpgrade({ providerId });
  }, [codingPlanUpgradeDialog, providerFamilyDomain]);
  const handleOpenQuotaUpgrade = useCallback(() => {
    const providerId = quotaBanner.upgradeProviderId;
    if (!providerId || !codingPlanUpgradeDialog) return;
    const eventText = intl.formatMessage({
      id: quotaBanner.upgradeActionLabelId,
    });
    // 横幅只建立漏斗上下文；coding_plan_upgrade_ck 仍由真实购买面板打开后统一上报。
    codingPlanUpgradeDialog.openCodingPlanUpgrade({
      providerId,
      funnelContext: createCodingPlanFunnelContext({
        providerId,
        upgradeSource: "session_quota_alert",
        eventRegion: "app.session",
        eventText,
        entryPlanState: resolveCodingPlanEntryPlanState({
          providerId,
          displayStatus: "purchased",
          planLevel: "start",
        }),
      }),
    });
  }, [
    codingPlanUpgradeDialog,
    intl,
    quotaBanner.upgradeActionLabelId,
    quotaBanner.upgradeProviderId,
  ]);

  return {
    controlLastError,
    projectedComposerError,
    quotaBanner,
    composerError,
    retryConfigReadEnabled,
    handleRetryConfigRead,
    handleDismissComposerError,
    modelConfigTarget,
    handleOpenModelSettings,
    handleOpenModelUpgrade,
    handleOpenQuotaUpgrade,
  };
}
