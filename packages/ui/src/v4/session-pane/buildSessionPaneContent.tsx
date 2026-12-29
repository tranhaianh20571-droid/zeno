import type { MutableRefObject, ReactNode } from "react";
import { Hand } from "lucide-react";
import type { ConversationSnapshot, SessionErrorInfo } from "@zcode/shared/zcode-protocol-v4";
import { TID_V4_SESSION_PANE, testId } from "@zcode/shared/test-ids";
import { cn } from "@/components/lib/utils.js";
import { ConversationSharePopover } from "@/conversation-share-interaction/ConversationSharePopover.js";
import type { ConversationSharePreflightState } from "@/conversation-share-interaction/ConversationSharePreflightStatus.js";
import { PluginUiSessionProvider } from "@/plugin-ui/index.js";
import { ToolPresentationCapabilitiesProvider } from "@/ToolCallBlocks/presentationCapabilities.js";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";
import { ConversationHeader, type PaneWorkspaceBadge } from "@/v4/ConversationHeader.js";
import { formatConversationSubscriptionError } from "@/v4/conversationProjectionStore.js";
import { ConversationShareSelectionPanel } from "@/v4/ConversationShareSelectionPanel.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { SessionSubscriptionErrorPanel } from "@/v4/SessionSubscriptionErrorPanel.js";
import type { useConversationProjection } from "@/v4/useConversationProjection.js";
import type { createAgentPresentationCapabilities, SessionPaneIntl } from "./helpers.js";
import {
  buildSessionTimeline,
  type BuildSessionTimelineArgs,
} from "./buildSessionTimeline.js";

export interface BuildSessionPaneContentArgs extends BuildSessionTimelineArgs {
  paneId: string;
  paneRef: MutableRefObject<HTMLDivElement | null>;
  agentPresentationCapabilities: ReturnType<typeof createAgentPresentationCapabilities>;
  pluginUiRuntimeReady: boolean;
  effectiveSessionId: string | null;
  dispatchSendText: Parameters<typeof PluginUiSessionProvider>[0]["sendText"];
  pluginUiUploadAttachment: Parameters<typeof PluginUiSessionProvider>[0]["uploadAttachment"];
  lease: SessionLease | null;
  state: ReturnType<typeof useConversationProjection>;
  initialDraftConfigForDiagnostics: { provider?: string; model?: string } | undefined;
  subagents: NonNullable<ConversationSnapshot["subagents"]>;
  effectiveDropTargetController: ConversationDropTargetController | null;
  onClosePane?: () => void;
  workspaceBadge?: PaneWorkspaceBadge;
  sharePublishing: boolean;
  sharePopoverContent: ReactNode;
  shareItems: Parameters<typeof ConversationShareSelectionPanel>[0]["items"];
  pendingShareRowIds: Set<number>;
  pendingShareTurnCount: number;
  sharePreflight: ConversationSharePreflightState;
  handleShareCancel: () => void;
  dismissShareSelectionPanel: () => void;
  handleSelectAllShareRows: (selected: boolean) => void;
  handleShareSelectionToggle: (rowId: number) => void;
  handleShareSelectionInspect: (target: { unitIndex: number; rowId: number }) => void;
  handleConfirmShareSelection: () => void;
  controlLastError: SessionErrorInfo | null;
  errored: boolean;
  handleRetrySubscribe: () => void;
  runtimeExitBanner: ReactNode;
  intl: SessionPaneIntl;
}

export function buildSessionPaneContent(args: BuildSessionPaneContentArgs): ReactNode {
  const {
    paneId,
    paneRef,
    agentPresentationCapabilities,
    pluginUiRuntimeReady,
    effectiveSessionId,
    dispatchSendText,
    pluginUiUploadAttachment,
    lease,
    state,
    initialDraftConfigForDiagnostics,
    subagents,
    effectiveDropTargetController,
    onClosePane,
    workspaceBadge,
    sharePublishing,
    sharePopoverContent,
    shareItems,
    pendingShareRowIds,
    pendingShareTurnCount,
    sharePreflight,
    handleShareCancel,
    dismissShareSelectionPanel,
    handleSelectAllShareRows,
    handleShareSelectionToggle,
    handleShareSelectionInspect,
    handleConfirmShareSelection,
    controlLastError,
    errored,
    handleRetrySubscribe,
    runtimeExitBanner,
    intl,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    readOnly,
    sessionId,
    focused,
    snapshot,
    compactForRemoteControl,
    conversationLayoutContainerRef,
    shareActive,
    shareSelectionPanelVisible,
    remoteAvailable,
  } = args;

  const paneContent = (
    <PluginUiSessionProvider
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      remoteSessionId={remoteSessionId}
      sessionId={pluginUiRuntimeReady ? effectiveSessionId : null}
      readOnly={readOnly || !pluginUiRuntimeReady || (sessionId === null && !focused)}
      sendText={dispatchSendText}
      uploadAttachment={pluginUiUploadAttachment}
      projectionStore={pluginUiRuntimeReady ? lease?.store : null}
    >
      <div
        ref={paneRef}
        data-session-pane-root=""
        data-testid={testId(TID_V4_SESSION_PANE, paneId)}
        data-session-id={sessionId ?? "draft"}
        data-session-lifecycle={state.lifecycle?.state}
        data-session-generation={state.lifecycle?.generation}
        data-initial-draft-provider={initialDraftConfigForDiagnostics?.provider ?? ""}
        data-initial-draft-model={initialDraftConfigForDiagnostics?.model ?? ""}
        data-projection-seq={snapshot?.seq ?? ""}
        data-goal-status={snapshot?.goal?.status}
        data-goal-objective={snapshot?.goal?.objective}
        data-running-subagent-ids={subagents.running.map((item) => item.childSessionId).join(",")}
        data-running-subagent-work-ids={(snapshot?.backgroundWorks ?? [])
          .filter((work) => work.kind === "subagent" && work.status === "running")
          .map((work) => work.childSessionId ?? work.workId)
          .join(",")}
        data-v4-conversation-drop-target="true"
        onDragOver={effectiveDropTargetController?.onDragOver}
        onDragLeave={effectiveDropTargetController?.onDragLeave}
        onDrop={effectiveDropTargetController?.onDrop}
        className={cn(
          "relative flex h-full min-h-0 flex-col",
          compactForRemoteControl && "min-w-0",
        )}
      >
        {effectiveDropTargetController?.active ? (
          <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-accent/55 backdrop-blur-sm">
            <div className="flex items-center gap-2 rounded-full border border-border bg-accent px-4 py-2 text-ui-base text-foreground shadow-sm">
              <Hand className="size-4 text-foreground" />
              <span>
                {intl.formatMessage({
                  id:
                    effectiveDropTargetController.kind === "workspace"
                      ? "chat.composer.workspaceFileDragHint"
                      : "chat.attachments.dragHint",
                })}
              </span>
            </div>
          </div>
        ) : null}
        <ConversationHeader
          title={snapshot?.meta.title ?? ""}
          onClosePane={onClosePane}
          workspaceBadge={workspaceBadge}
        />
        <div
          ref={conversationLayoutContainerRef}
          className={cn(
            "@container/conversation relative flex min-h-0 flex-1 flex-col",
            compactForRemoteControl && "min-w-0",
          )}
        >
          {sessionId && !compactForRemoteControl ? (
            <ConversationSharePopover
              key={sessionId}
              sessionId={sessionId}
              open={shareActive}
              publishing={sharePublishing}
              selecting={shareSelectionPanelVisible}
              onClose={handleShareCancel}
              onCancelSelection={dismissShareSelectionPanel}
            >
              {sharePopoverContent}
            </ConversationSharePopover>
          ) : null}
          <ConversationShareSelectionPanel
            visible={shareSelectionPanelVisible}
            items={shareItems}
            selectedRowIds={pendingShareRowIds}
            selectedCount={pendingShareTurnCount}
            preflight={sharePreflight}
            onSelectAllChange={handleSelectAllShareRows}
            onToggle={handleShareSelectionToggle}
            onInspect={handleShareSelectionInspect}
            onConfirm={handleConfirmShareSelection}
            onCancel={dismissShareSelectionPanel}
          />
          {readOnly && controlLastError ? (
            <div
              role="alert"
              data-testid="v4-subagent-readonly-error"
              className="mx-4 mt-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-hover)] px-3 py-2 text-ui-base text-[var(--color-danger)]"
            >
              {controlLastError.message}
            </div>
          ) : null}
          {errored && remoteAvailable && sessionId !== null ? (
            <>
              <SessionSubscriptionErrorPanel
                error={
                  state.lastError
                    ? formatConversationSubscriptionError(intl, state.lastError)
                    : intl.formatMessage({ id: "chat.error.connectionLost" })
                }
                sessionId={sessionId}
                workspacePath={workspacePath}
                onReconnect={handleRetrySubscribe}
                reconnectLabel={
                  state.lifecycle?.state === "faulted"
                    ? intl.formatMessage({ id: "taskList.recoverWorkspace" })
                    : undefined
                }
              />
              {runtimeExitBanner ? (
                <div className="mx-auto w-full max-w-2xl shrink-0 px-4">{runtimeExitBanner}</div>
              ) : null}
            </>
          ) : (
            buildSessionTimeline(args)
          )}
        </div>
      </div>
    </PluginUiSessionProvider>
  );

  return (
    <ToolPresentationCapabilitiesProvider value={agentPresentationCapabilities}>
      {paneContent}
    </ToolPresentationCapabilitiesProvider>
  );
}
