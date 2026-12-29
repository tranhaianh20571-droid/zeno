import type { ReactNode } from "react";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import type {
  OpenBackgroundBashSideTabRequest,
  OpenScopedSubagentDirectorySideTabRequest,
  OpenScopedSubagentSideTabRequest,
  OpenScopedWorkflowRunDirectorySideTabRequest,
  OpenSubagentDirectorySideTabRequest,
  OpenSubagentSideTabRequest,
  OpenWorkflowRunDirectorySideTabRequest,
} from "@/lib/workspaceSidePane.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import { ConversationStatusPanel } from "@/v4/ConversationStatusPanel.js";
import type { ConversationStatusPanelWorkflowRunTarget } from "@/v4/conversationStatusPanelModel.js";
import type { DirectWorkerSteerTarget } from "@/v4/directWorkerSteerLedger.js";
import type { DirectWorkerSteerRowState } from "@/v4/directWorkerSteerView.js";

export interface BuildSessionStatusPanelArgs {
  isDraft: boolean;
  snapshot: ConversationSnapshot | null;
  latestFileChangesAssistantText: string | undefined;
  rowContext: ConversationRowRenderContext;
  sessionWorktreeRoot: string | null | undefined;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  selectionSideChat: boolean;
  subagents: NonNullable<ConversationSnapshot["subagents"]>;
  rootSessionId?: string;
  sessionId: string | null;
  readOnly: boolean;
  runtimeOffline: boolean;
  remoteAvailable: boolean;
  compactForRemoteControl: boolean;
  handlePauseGoal: () => void;
  handleResumeGoal: () => void;
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  handleCancelBackgroundWork: (workId: string) => void;
  handleStopSubagent: (control: { taskId: string; executionId: string }) => void;
  directSteerTarget: DirectWorkerSteerTarget | null;
  handleSelectSubagentSteer: (request: {
    taskId: string;
    executionId: string;
    agentId: string;
    childSessionId: string;
    title: string;
  }) => void;
  getSubagentSteerState: (subagent: {
    childSessionId: string;
    agentId?: string;
    stopControl?: { taskId: string; executionId: string };
  }) => DirectWorkerSteerRowState | undefined;
  handleQueryDirectSteer: (commandId: string) => void;
  panelPendingSubagentStops: Set<string>;
  onOpenSubagentSession?: (request: OpenScopedSubagentSideTabRequest) => void;
  handleOpenSubagentSession: (request: OpenSubagentSideTabRequest) => void;
  onOpenSubagentDirectory?: (request: OpenScopedSubagentDirectorySideTabRequest) => void;
  handleOpenSubagentDirectory: (request: OpenSubagentDirectorySideTabRequest) => void;
  onOpenWorkflowRun?: unknown;
  handleOpenWorkflowRunFromPanel: (target: ConversationStatusPanelWorkflowRunTarget) => void;
  endedWorkflowRunCount: number;
  onOpenWorkflowRunDirectory?: (request: OpenScopedWorkflowRunDirectorySideTabRequest) => void;
  handleOpenWorkflowRunDirectoryFromPanel: (
    request: OpenWorkflowRunDirectorySideTabRequest,
  ) => void;
}

export function buildSessionStatusPanel(args: BuildSessionStatusPanelArgs): ReactNode {
  const {
    isDraft,
    snapshot,
    latestFileChangesAssistantText,
    rowContext,
    sessionWorktreeRoot,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    selectionSideChat,
    subagents,
    rootSessionId,
    sessionId,
    readOnly,
    runtimeOffline,
    remoteAvailable,
    compactForRemoteControl,
    handlePauseGoal,
    handleResumeGoal,
    onOpenBackgroundBash,
    handleCancelBackgroundWork,
    handleStopSubagent,
    directSteerTarget,
    handleSelectSubagentSteer,
    getSubagentSteerState,
    handleQueryDirectSteer,
    panelPendingSubagentStops,
    onOpenSubagentSession,
    handleOpenSubagentSession,
    onOpenSubagentDirectory,
    handleOpenSubagentDirectory,
    onOpenWorkflowRun,
    handleOpenWorkflowRunFromPanel,
    endedWorkflowRunCount,
    onOpenWorkflowRunDirectory,
    handleOpenWorkflowRunDirectoryFromPanel,
  } = args;

  return !isDraft ? (
    <ConversationStatusPanel
      latestFileChanges={snapshot?.latestFileChanges}
      latestFileChangesAssistantText={latestFileChangesAssistantText}
      fileChangesContext={rowContext}
      worktreeRoot={sessionWorktreeRoot ?? undefined}
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      goal={selectionSideChat ? null : (snapshot?.goal ?? null)}
      plan={snapshot?.plan ?? null}
      backgroundWorks={snapshot?.backgroundWorks ?? []}
      runningSubagents={subagents.running}
      endedSubagents={subagents.ended}
      completedActivityCount={snapshot?.completedActivityCount}
      activitySummaryDismissed={snapshot?.activitySummaryDismissed}
      activityAvatarDismissed={snapshot?.activityAvatarDismissed}
      workflowRuns={snapshot?.workflowRuns?.runs ?? []}
      endedSubagentCount={subagents.endedTotal}
      rootSessionId={rootSessionId ?? sessionId ?? undefined}
      parentSessionId={sessionId ?? undefined}
      onPauseGoal={
        !readOnly && !selectionSideChat && snapshot?.availability.pauseGoal.allowed
          ? handlePauseGoal
          : undefined
      }
      onResumeGoal={
        !readOnly && !selectionSideChat && snapshot?.availability.resumeGoal.allowed
          ? handleResumeGoal
          : undefined
      }
      onOpenBackgroundBash={
        onOpenBackgroundBash && sessionId
          ? (work) =>
              onOpenBackgroundBash({
                workspacePath,
                workspaceIdentity: workspaceIdentity ?? undefined,
                remoteSessionId: remoteSessionId ?? undefined,
                rootSessionId: rootSessionId ?? sessionId,
                sessionId,
                workId: work.workId,
                title: work.title,
              })
          : undefined
      }
      onCancelBackgroundWork={readOnly || runtimeOffline ? undefined : handleCancelBackgroundWork}
      onStopSubagent={readOnly || runtimeOffline ? undefined : handleStopSubagent}
      selectedSubagentSteer={
        directSteerTarget
          ? { taskId: directSteerTarget.taskId, executionId: directSteerTarget.executionId }
          : null
      }
      onSelectSubagentSteer={
        readOnly ||
        runtimeOffline ||
        !remoteAvailable ||
        (snapshot?.pendingInteractions.length ?? 0) > 0
          ? undefined
          : handleSelectSubagentSteer
      }
      getSubagentSteerState={getSubagentSteerState}
      onQuerySubagentSteer={handleQueryDirectSteer}
      timersPaused={runtimeOffline}
      pendingSubagentStops={panelPendingSubagentStops}
      onOpenSubagentSession={onOpenSubagentSession ? handleOpenSubagentSession : undefined}
      onOpenSubagentDirectory={
        onOpenSubagentDirectory && !compactForRemoteControl
          ? handleOpenSubagentDirectory
          : undefined
      }
      onOpenWorkflowRun={
        onOpenWorkflowRun && sessionId ? handleOpenWorkflowRunFromPanel : undefined
      }
      endedWorkflowRunCount={endedWorkflowRunCount}
      onOpenWorkflowRunDirectory={
        onOpenWorkflowRunDirectory && !compactForRemoteControl
          ? handleOpenWorkflowRunDirectoryFromPanel
          : undefined
      }
    />
  ) : null;
}
