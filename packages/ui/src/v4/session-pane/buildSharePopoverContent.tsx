import type { ReactNode } from "react";
import type { ConversationShareAccessMode, ConversationShareTtlOptions } from "@zcode/shared";
import type { ConversationSharePreflightState } from "@/conversation-share-interaction/ConversationSharePreflightStatus.js";
import {
  DEFAULT_CONVERSATION_SHARE_ACCESS_MODE,
  type ConversationShareDisplayWarnings,
  type getConversationShareDockState,
} from "@/store/conversationShareSelectionStore.js";
import { ConversationShareConfirmationDock } from "@/v4/ConversationShareConfirmationDock.js";
import { ConversationShareSuccessDock } from "@/v4/ConversationShareSuccessDock.js";
import type { SessionPaneIntl } from "./helpers.js";

export interface BuildSharePopoverContentArgs {
  readOnly: boolean;
  sessionId: string | null;
  publishedShareUrl: string | null;
  shareTitle: string;
  shareWarnings: ConversationShareDisplayWarnings | null;
  handleOpenPublishedShare: () => void;
  handleCopyPublishedShare: () => Promise<boolean>;
  handleShareCancel: () => void;
  sharePreflight: ConversationSharePreflightState;
  preflightShareProductTurnIds: string[];
  shareSelectionPanelVisible: boolean;
  sharePreflightContent: ReactNode;
  selectedShareProductTurnIds: string[];
  eligibleShareProductTurnIds: string[];
  accessMode: ConversationShareAccessMode | undefined;
  ttlOptions: ConversationShareTtlOptions | undefined;
  ttlMs: number | null | undefined;
  handleShareTtlChange: (ttlMs: number) => void;
  shareProgress: ReturnType<typeof getConversationShareDockState>["progress"];
  shareCompletedArtifacts: number;
  shareTotalArtifacts: number;
  sharePublishing: boolean;
  shareError: ReturnType<typeof getConversationShareDockState>["error"];
  handleDismissShareError: () => void;
  handleCopyShareRequestId: () => void;
  handleDeselectShareTurn: (productTurnId: string) => void;
  handleShareTitleChange: (value: string) => void;
  handleShareAccessModeChange: (accessMode: ConversationShareAccessMode) => void;
  shareDisclosureAccepted: boolean;
  handleShareDisclosureAcceptedChange: (accepted: boolean) => void;
  handleEditShareSelection: () => void;
  handleShareConfirm: () => void;
  intl: SessionPaneIntl;
}

export function buildSharePopoverContent(args: BuildSharePopoverContentArgs): ReactNode {
  const {
    readOnly,
    sessionId,
    publishedShareUrl,
    shareTitle,
    shareWarnings,
    handleOpenPublishedShare,
    handleCopyPublishedShare,
    handleShareCancel,
    sharePreflight,
    preflightShareProductTurnIds,
    shareSelectionPanelVisible,
    sharePreflightContent,
    selectedShareProductTurnIds,
    eligibleShareProductTurnIds,
    accessMode,
    ttlOptions,
    ttlMs,
    handleShareTtlChange,
    shareProgress,
    shareCompletedArtifacts,
    shareTotalArtifacts,
    sharePublishing,
    shareError,
    handleDismissShareError,
    handleCopyShareRequestId,
    handleDeselectShareTurn,
    handleShareTitleChange,
    handleShareAccessModeChange,
    shareDisclosureAccepted,
    handleShareDisclosureAcceptedChange,
    handleEditShareSelection,
    handleShareConfirm,
    intl,
  } = args;

  return readOnly || !sessionId ? null : publishedShareUrl ? (
    <ConversationShareSuccessDock
      url={publishedShareUrl}
      title={shareTitle}
      warnings={shareWarnings}
      onOpen={handleOpenPublishedShare}
      onCopy={handleCopyPublishedShare}
      onDismiss={handleShareCancel}
    />
  ) : (
    <ConversationShareConfirmationDock
      preflightChecking={
        sharePreflight.status === "checking" ||
        sharePreflight.status === "stale" ||
        (sharePreflight.status === "idle" && preflightShareProductTurnIds.length > 0)
      }
      selectionEditing={shareSelectionPanelVisible}
      publishDisabled={
        sharePreflight.status !== "ready" || sharePreflight.blockingIssues.length > 0
      }
      preflightContent={sharePreflightContent}
      selectedCount={selectedShareProductTurnIds.length}
      totalCount={eligibleShareProductTurnIds.length}
      title={shareTitle}
      accessMode={accessMode ?? DEFAULT_CONVERSATION_SHARE_ACCESS_MODE}
      ttlOptions={ttlOptions}
      ttlMs={ttlMs ?? null}
      onTtlChange={handleShareTtlChange}
      progressLabel={intl.formatMessage({
        id:
          shareProgress === "uploading"
            ? "conversationShare.progress.uploading"
            : shareProgress === "checking"
              ? "conversationShare.progress.checking"
              : "conversationShare.progress.collecting",
      })}
      progressPhase={shareProgress}
      completedArtifacts={shareCompletedArtifacts}
      totalArtifacts={shareTotalArtifacts}
      pending={sharePublishing}
      error={shareError}
      onDismissError={handleDismissShareError}
      onCopyRequestId={handleCopyShareRequestId}
      onDeselectTurn={handleDeselectShareTurn}
      onTitleChange={handleShareTitleChange}
      onAccessModeChange={handleShareAccessModeChange}
      disclosureAccepted={shareDisclosureAccepted}
      onDisclosureAcceptedChange={handleShareDisclosureAcceptedChange}
      onCancel={handleShareCancel}
      onEditSelection={handleEditShareSelection}
      onConfirm={handleShareConfirm}
    />
  );
}
