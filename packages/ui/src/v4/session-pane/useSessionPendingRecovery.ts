import { useCallback } from "react";
import type { SessionCreateSource } from "@zcode/shared";
import { logger } from "@/logger.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import type { usePendingCommandRecovery } from "@/v4/usePendingCommandRecovery.js";
import type { SessionPaneCommandDispatch } from "./helpers.js";

export interface UseSessionPendingRecoveryOptions {
  recoverableCommands: ReturnType<typeof usePendingCommandRecovery>;
  dispatchCommand: SessionPaneCommandDispatch;
  handleDraftSessionCreated: (
    createdSessionId: string,
    createSource?: SessionCreateSource,
    messageId?: string,
    taskGroupId?: string | null,
  ) => Promise<void>;
  workspaceKey: string;
}

export function useSessionPendingRecovery({
  recoverableCommands,
  dispatchCommand,
  handleDraftSessionCreated,
  workspaceKey,
}: UseSessionPendingRecoveryOptions) {
  const recoverableCommand = recoverableCommands[0] ?? null;
  const handleDismissPendingRecovery = useCallback(() => {
    if (!recoverableCommand) return;
    pendingCommandRegistry.dismissRecovery(
      recoverableCommand.sessionId,
      recoverableCommand.commandId,
    );
  }, [recoverableCommand]);
  const handleResendPendingCommand = useCallback(() => {
    if (!recoverableCommand) return;
    const replay = pendingCommandRegistry.consumeReplay({
      sessionId: recoverableCommand.sessionId,
      commandId: recoverableCommand.commandId,
    });
    if (!replay) return;
    void dispatchCommand(
      replay.type,
      replay.payload,
      replay.sessionId,
      replay.baseRevision,
      undefined,
      undefined,
      undefined,
      undefined,
      replay.clientContext?.projectId,
      replay.clientContext?.sessionCreateSource,
      undefined,
      replay.clientContext?.taskGroupId,
    )
      .then((ack) => {
        if (
          replay.type === "createSession" &&
          (ack.status === "accepted" || ack.status === "duplicate") &&
          ack.result?.type === "createSession"
        ) {
          const originWorkspace = replay.clientContext?.workspace;
          const originWorkspaceKey =
            originWorkspace?.workspaceIdentity?.trim() || originWorkspace?.workspacePath;
          if (originWorkspaceKey && originWorkspaceKey !== workspaceKey) {
            // 防御 stale UI/旧闭包直接触发跨 workspace replay；正常入口已在 hook 过滤。
            logger.error("[v4-pending-command] 拒绝跨 workspace 提交 createSession 恢复结果", {
              originWorkspaceKey,
              workspaceKey,
            });
            return;
          }
          return handleDraftSessionCreated(
            ack.result.sessionId,
            replay.clientContext?.sessionCreateSource,
            replay.payload.firstInput ? ack.commandId : undefined,
            replay.clientContext?.taskGroupId,
          );
        }
      })
      .catch((error) => {
        // 新 command 已先写入 registry；本次 transport 失败仍可在下次连接继续对账。
        logger.warn("[v4-pending-command] 用户确认重发失败", error);
      });
  }, [dispatchCommand, handleDraftSessionCreated, recoverableCommand, workspaceKey]);

  return {
    recoverableCommand,
    handleDismissPendingRecovery,
    handleResendPendingCommand,
  };
}
