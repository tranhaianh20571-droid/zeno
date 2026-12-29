import { useCallback, type MutableRefObject } from "react";
import type {
  ConversationRowTarget,
  ConversationSnapshot,
  V4ConversationFileChangesResult,
} from "@zcode/shared/zcode-protocol-v4";
import type { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { reportAppTelemetryEvent } from "@/lib/appTelemetry.js";
import type { ConversationFileChangesRequestOptions } from "@/v4/conversationRowContext.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { shouldResyncForStaleAuthority } from "@/v4/staleAuthorityRecovery.js";
import {
  buildConversationRewindTelemetryEvent,
  resolveConversationRewindTarget,
} from "@/v4/telemetry/conversationTelemetrySupervisor.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";
import {
  MAX_CONVERSATION_FILE_CHANGES_CACHE_ENTRIES,
  type SessionPaneCommandDispatch,
} from "./helpers.js";

export interface UseFileChangesAndRewindOptions {
  sessionId: string | null;
  snapshotRef: MutableRefObject<ConversationSnapshot | null>;
  lease: SessionLease | null;
  fileChanges: ReturnType<typeof useV4Conversation>["fileChanges"];
  fileRewindPreview: ReturnType<typeof useV4Conversation>["fileRewindPreview"];
  fileChangesRequestCache: Map<string, Promise<V4ConversationFileChangesResult>>;
  dispatchCommand: SessionPaneCommandDispatch;
  platform: ReturnType<typeof useOptionalPlatform>;
}

export function useFileChangesAndRewind({
  sessionId,
  snapshotRef,
  lease,
  fileChanges,
  fileRewindPreview,
  fileChangesRequestCache,
  dispatchCommand,
  platform,
}: UseFileChangesAndRewindOptions) {
  const handleFetchFileChanges = useCallback(
    (target: ConversationRowTarget, options: ConversationFileChangesRequestOptions) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        return Promise.resolve({
          files: 0,
          additions: 0,
          deletions: 0,
          items: [],
        });
      }
      const cacheKey = JSON.stringify([
        options.cachePolicy,
        sessionId,
        current.logEpoch,
        // rewind 会在同一 logEpoch、row/entity 下把 active 切为 reverted；
        // 终态缓存必须带上这个语义版本，不能继续复用撤销前的完整 diff。
        options.cachePolicy === "in-flight"
          ? current.revision
          : (options.fileChangesState ?? "unknown"),
        options.fileChangesVersion,
        target.rowId,
        target.entityId,
      ]);
      const cachedRequest = fileChangesRequestCache.get(cacheKey);
      if (cachedRequest) {
        fileChangesRequestCache.delete(cacheKey);
        fileChangesRequestCache.set(cacheKey, cachedRequest);
        return cachedRequest;
      }

      // 虚拟行卸载会丢失行内 state，复挂载后预览卡片会重复拉取包含完整
      // patch 的 fileChanges；缓存必须放在 SessionPane，才能与文件变更面板共享同一请求。
      let request: Promise<V4ConversationFileChangesResult>;
      request = fileChanges({
        sessionId,
        target,
        baseRevision: current.revision,
        baseLogEpoch: current.logEpoch,
      }).then(
        (result) => {
          // 运行中成功结果仍可能只是当前 revision 的局部 diff；只共享
          // in-flight Promise，settled 后删除，避免最终卡片复用早期结果。
          if (
            options.cachePolicy === "in-flight" &&
            fileChangesRequestCache.get(cacheKey) === request
          ) {
            fileChangesRequestCache.delete(cacheKey);
          }
          return result;
        },
        (error: unknown) => {
          // 失败不能污染后续重试；仅删除当前 Promise，避免旧请求误删同 key 的新请求。
          if (fileChangesRequestCache.get(cacheKey) === request) {
            fileChangesRequestCache.delete(cacheKey);
          }
          if (shouldResyncForStaleAuthority(error)) {
            lease?.store?.recoverFromStaleAuthority();
          }
          throw error;
        },
      );
      fileChangesRequestCache.set(cacheKey, request);
      while (fileChangesRequestCache.size > MAX_CONVERSATION_FILE_CHANGES_CACHE_ENTRIES) {
        const oldestKey = fileChangesRequestCache.keys().next().value;
        if (oldestKey === undefined) break;
        fileChangesRequestCache.delete(oldestKey);
      }
      return request;
    },
    [fileChanges, fileChangesRequestCache, lease, sessionId, snapshotRef],
  );

  const handlePreviewFileRewind = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        return Promise.resolve({
          canApply: false,
          safeFiles: [],
          unsafeFiles: [],
          ignoredFiles: [],
        });
      }
      return fileRewindPreview({
        sessionId,
        target,
        baseRevision: current.revision,
        baseLogEpoch: current.logEpoch,
      }).catch((error: unknown) => {
        if (shouldResyncForStaleAuthority(error)) {
          lease?.store?.recoverFromStaleAuthority();
        }
        throw error;
      });
    },
    [fileRewindPreview, lease, sessionId, snapshotRef],
  );

  const handleApplyFileRewind = useCallback(
    async (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        throw new Error("Cannot apply file rewind without an active session revision");
      }
      const rewindTarget = resolveConversationRewindTarget(current.rows.window, target.rowId);
      let commandId: string | null = null;
      const ack = await dispatchCommand(
        "applyFileRewind",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
        undefined,
        undefined,
        (envelope) => {
          commandId = envelope.commandId;
        },
      );
      if (platform && commandId) {
        void reportAppTelemetryEvent(
          platform,
          buildConversationRewindTelemetryEvent({
            action: "file_only",
            sessionId,
            commandId,
            target: rewindTarget,
            ack,
          }),
          "SessionPane",
        );
      }
      return ack;
    },
    [dispatchCommand, platform, sessionId, snapshotRef],
  );

  return {
    handleFetchFileChanges,
    handlePreviewFileRewind,
    handleApplyFileRewind,
  };
}
