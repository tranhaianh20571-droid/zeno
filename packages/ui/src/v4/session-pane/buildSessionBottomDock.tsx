import type { ReactNode } from "react";
import type { ZCodeProvider } from "@zcode/shared";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import type { useCodingPlanBillingDiscountFromService } from "@/CodingPlanBillingDiscount.js";
import type { useComposerEditMode } from "@/composer-edit-mode/index.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import type { useOptionalCodingPlanUpgradeDialog } from "@/settings/CodingPlanUpgradeDialogProvider.js";
import { ConversationBottomDockTransition } from "@/v4/ConversationBottomDockTransition.js";
import { ConversationDraftSuggestedPromptsContainer } from "@/v4/ConversationDraftSuggestedPromptsContainer.js";
import { ConversationFileRewindDialog } from "@/v4/ConversationFileRewindDialog.js";
import { ConversationQuotaBanner } from "@/v4/ConversationQuotaBanner.js";
import { ComposerStatusRow } from "@/v4/ConversationStatusPanel.js";
import { PendingCommandRecoveryBanner } from "@/v4/PendingCommandRecoveryBanner.js";
import type { usePendingCommandRecovery } from "@/v4/usePendingCommandRecovery.js";
import type { useV4SessionQuotaBanner } from "@/v4/useV4SessionQuotaBanner.js";
import { V4InteractionDialogs } from "@/v4/V4InteractionDialogs.js";

export interface BuildSessionBottomDockArgs {
  readOnly: boolean;
  isFloatingPresentation: boolean;
  sessionId: string | null;
  statusCapsules: ReactNode;
  readOnlyReason: string | undefined;
  subagentFooter: ReactNode;
  showQuotaBanner: boolean;
  quotaBanner: ReturnType<typeof useV4SessionQuotaBanner>;
  billingDiscount: ReturnType<typeof useCodingPlanBillingDiscountFromService>;
  codingPlanUpgradeDialog: ReturnType<typeof useOptionalCodingPlanUpgradeDialog>;
  handleOpenQuotaUpgrade: () => void;
  runtimeExitBanner: ReactNode;
  recoverableCommand: ReturnType<typeof usePendingCommandRecovery>[number] | null;
  handleResendPendingCommand: () => void;
  handleDismissPendingRecovery: () => void;
  effectiveSessionId: string | null;
  snapshot: ConversationSnapshot | null;
  resolveRecentScope: Parameters<typeof V4InteractionDialogs>[0]["resolveRecentScope"];
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  compactForRemoteControl: boolean;
  provider?: ZCodeProvider;
  ownsComposerKeyboardShortcut: (event: KeyboardEvent) => boolean;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  blockingInteractionId: string | null;
  queueNode: ReactNode;
  composerNode: ReactNode;
  /** 外部 composer（悬浮抽屉）模式：队列非空时直接挂在抽屉底部，不依赖阻塞交互。 */
  hasExternalComposer?: boolean;
  composerEdit: ReturnType<typeof useComposerEditMode>;
  handleComposerEditConflictOpenChange: (open: boolean) => void;
  handleComposerEditConflictConversationOnly: () => void;
  isDraft: boolean;
  isOfficeMode: boolean;
  proactiveSuggestionsEnabled: boolean;
  onOpenAutomationsMain?: OpenAutomationsMain;
  isDesktop: boolean;
}

export function buildSessionBottomDock(args: BuildSessionBottomDockArgs): ReactNode {
  const {
    readOnly,
    isFloatingPresentation,
    sessionId,
    statusCapsules,
    readOnlyReason,
    subagentFooter,
    showQuotaBanner,
    quotaBanner,
    billingDiscount,
    codingPlanUpgradeDialog,
    handleOpenQuotaUpgrade,
    runtimeExitBanner,
    recoverableCommand,
    handleResendPendingCommand,
    handleDismissPendingRecovery,
    effectiveSessionId,
    snapshot,
    resolveRecentScope,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    compactForRemoteControl,
    provider,
    ownsComposerKeyboardShortcut,
    onOpenCodeViewer,
    blockingInteractionId,
    queueNode,
    composerNode,
    hasExternalComposer,
    composerEdit,
    handleComposerEditConflictOpenChange,
    handleComposerEditConflictConversationOnly,
    isDraft,
    isOfficeMode,
    proactiveSuggestionsEnabled,
    onOpenAutomationsMain,
    isDesktop,
  } = args;

  // 目录失效仍禁止输入；将宿主已有原因放回原输入区，不在 pane 内探测或恢复目录。
  if (subagentFooter) {
    return <ConversationBottomDockTransition mode="chat">{subagentFooter}</ConversationBottomDockTransition>;
  }
  const conversationBottomDockContent = readOnly ? (
    <>
      {!isFloatingPresentation ? (
        <ComposerStatusRow key={sessionId}>{statusCapsules}</ComposerStatusRow>
      ) : null}
      {readOnlyReason ? (
        <div
          role="status"
          data-testid="v4-workspace-readonly-notice"
          className="w-full min-w-0 break-words rounded-xl border border-border bg-surface px-4 py-3 text-ui-base text-foreground-subtle"
        >
          {readOnlyReason}
        </div>
      ) : null}
    </>
  ) : (
    <>
      {/* 购买完成刷新会令额度横幅消失；容器需继续挂载，避免连带销毁用户正在查看的支付结果。 */}
      <ConversationQuotaBanner
        visible={showQuotaBanner}
        state={quotaBanner.state}
        onShown={quotaBanner.markShown}
        creditsProviderId={quotaBanner.creditsProviderId}
        creditsScope={quotaBanner.creditsScope}
        creditsRolloutEnabled={quotaBanner.creditsRolloutEnabled}
        canOpenCreditsPurchase={quotaBanner.canOpenCreditsPurchase}
        creditsPurchaseEligibility={quotaBanner.creditsPurchaseEligibility}
        onCreditsRefresh={quotaBanner.refreshCredits}
        billingDiscountActive={billingDiscount.active}
        billingDiscountConfig={billingDiscount.config}
        upgradeActionLabelId={quotaBanner.upgradeActionLabelId}
        onUpgrade={
          quotaBanner.upgradeProviderId && codingPlanUpgradeDialog
            ? handleOpenQuotaUpgrade
            : undefined
        }
        onDismiss={quotaBanner.dismiss}
      />
      {runtimeExitBanner}
      {recoverableCommand ? (
        <PendingCommandRecoveryBanner
          entry={recoverableCommand}
          onResend={
            recoverableCommand.replay.kind === "input" ? handleResendPendingCommand : undefined
          }
          onDismiss={handleDismissPendingRecovery}
        />
      ) : null}
      {/* Bugfix: v4 权限/问答等待态只是 runtime 的阻塞交互，必须和 composer
          共享 timeline bottom dock；渲染在 SessionPane 外层会脱离主列宽度并挤占下半屏。 */}
      {effectiveSessionId && snapshot?.sessionId === effectiveSessionId ? (
        <V4InteractionDialogs
          key="conversation-interactions"
          resolveRecentScope={resolveRecentScope}
          sessionId={effectiveSessionId}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId ?? undefined}
          isWebRemoteControl={compactForRemoteControl}
          provider={provider}
          snapshot={snapshot}
          ownsEscapeEvent={ownsComposerKeyboardShortcut}
          {...(onOpenCodeViewer ? { onOpenCodeViewer } : {})}
        />
      ) : null}
      {/* 挂起交互期间队列独立展示在弹窗与可见输入框之间；队列是已接纳输入，必须仍可管理。
          独立展示时抵消队列衔接输入框的负边距，不改变原命令或数据归属。 */}
      {!hasExternalComposer && blockingInteractionId && queueNode ? (
        <div className="pb-7">{queueNode}</div>
      ) : null}
      {composerNode}
      {/* 外部 composer（悬浮抽屉）没有内部输入框承载 queueContent：队列非空即直接挂在抽屉底部。
          拖拽排序、立即发送、删除、恢复、编辑均由同源 ConversationQueuePanel 原生提供。 */}
      {hasExternalComposer && queueNode ? (
        <div data-testid="screen-ink-drawer-queue" className="min-w-0 px-2 pb-2">
          {queueNode}
        </div>
      ) : null}
      {composerEdit.editSession?.conflictPreview ? (
        <ConversationFileRewindDialog
          variant="editConflict"
          open
          onOpenChange={handleComposerEditConflictOpenChange}
          preview={composerEdit.editSession.conflictPreview}
          previewLoading={false}
          applying={false}
          error={null}
          onApply={() => {}}
          onConversationOnly={handleComposerEditConflictConversationOnly}
        />
      ) : null}
      {/* 办公模式显示主动任务推荐；编程模式保留原有小型场景入口。 */}
      {/* 完整视图浮窗只露出输入框，草稿推荐提示不进入浮窗。 */}
      {isDraft && !isFloatingPresentation && (!isOfficeMode || proactiveSuggestionsEnabled) ? (
        <ConversationDraftSuggestedPromptsContainer
          className={isOfficeMode ? "mt-4" : "mt-6"}
          proactive={isOfficeMode}
          onOpenAutomations={
            onOpenAutomationsMain && !compactForRemoteControl
              ? (automationTab) => onOpenAutomationsMain(undefined, automationTab)
              : undefined
          }
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId ?? undefined}
          isWebRemoteControl={compactForRemoteControl}
          isDesktop={isDesktop}
        />
      ) : null}
    </>
  );

  // 分享浮窗不再替换输入区，保持 Composer 与对话滚动位置稳定。
  return conversationBottomDockContent ? (
    <ConversationBottomDockTransition mode="chat">
      {conversationBottomDockContent}
    </ConversationBottomDockTransition>
  ) : null;
}
