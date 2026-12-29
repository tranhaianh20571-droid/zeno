import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import type { SyncSubagentSessionTabsRequest } from "@/lib/workspaceSidePane.js";
import { logger } from "@/logger.js";
import type { SessionPaneCommandDispatch, SessionPaneIntl } from "./helpers.js";

export interface PendingSubagentStopEntry {
  sessionId: string;
  childSessionId: string;
  executionId: string;
  revision: number;
}

export interface UsePendingSubagentStopsOptions {
  sessionId: string | null;
  readOnly: boolean;
  snapshotRef: MutableRefObject<ConversationSnapshot | null>;
  sessionIdRef: MutableRefObject<string | null>;
  dispatchCommand: SessionPaneCommandDispatch;
  intl: SessionPaneIntl;
}

export function usePendingSubagentStops({
  sessionId,
  readOnly,
  snapshotRef,
  sessionIdRef,
  dispatchCommand,
  intl,
}: UsePendingSubagentStopsOptions) {
  const pendingSubagentStopsRef = useRef(new Map<string, PendingSubagentStopEntry>());
  const [pendingSubagentStops, setPendingSubagentStops] = useState<
    ReadonlyMap<string, PendingSubagentStopEntry>
  >(pendingSubagentStopsRef.current);
  const handleStopSubagent = useCallback(
    (control: { taskId: string; executionId: string }) => {
      const current = snapshotRef.current;
      const row = current?.subagents?.running.find(
        (candidate) =>
          candidate.stopControl?.taskId === control.taskId &&
          candidate.stopControl.executionId === control.executionId,
      );
      if (!sessionId || readOnly || current?.sessionId !== sessionId || !row) return;
      const key = JSON.stringify([
        sessionId,
        row.childSessionId,
        control.taskId,
        control.executionId,
      ]);
      if (pendingSubagentStopsRef.current.has(key)) return;
      // ACK 接纳不等于执行已结束；直到权威投影移除该执行才解锁，防止连点重复停止。
      const next = new Map(pendingSubagentStopsRef.current);
      next.set(key, {
        sessionId,
        childSessionId: row.childSessionId,
        executionId: control.executionId,
        revision: current.subagents?.revision ?? 0,
      });
      pendingSubagentStopsRef.current = next;
      setPendingSubagentStops(next);
      const reportFailure = (reason: unknown) => {
        if (pendingSubagentStopsRef.current.has(key)) {
          const next = new Map(pendingSubagentStopsRef.current);
          next.delete(key);
          pendingSubagentStopsRef.current = next;
          setPendingSubagentStops(next);
        }
        logger.warn("[v4-pane] stopSubagent 失败", { ...control, sessionId, reason });
        if (sessionIdRef.current === sessionId) {
          toast(intl.formatMessage({ id: "chat.summaryPanel.stopSubagentFailed" }));
        }
      };
      void dispatchCommand("stopSubagent", control, sessionId)
        .then((ack) => {
          if (ack.status !== "accepted") {
            reportFailure(`${ack.status} ${ack.reasonCode ?? ""}`);
          }
        })
        .catch(reportFailure);
    },
    [dispatchCommand, intl, readOnly, sessionId, sessionIdRef, snapshotRef],
  );

  return {
    pendingSubagentStopsRef,
    pendingSubagentStops,
    setPendingSubagentStops,
    handleStopSubagent,
  };
}

export interface UseSubagentStopReconcileOptions {
  sessionId: string | null;
  rootSessionId?: string;
  subagents: NonNullable<ConversationSnapshot["subagents"]>;
  pendingSubagentStopsRef: MutableRefObject<Map<string, PendingSubagentStopEntry>>;
  pendingSubagentStops: ReadonlyMap<string, PendingSubagentStopEntry>;
  setPendingSubagentStops: Dispatch<SetStateAction<ReadonlyMap<string, PendingSubagentStopEntry>>>;
  onSyncSubagentSessionTabs?: (request: SyncSubagentSessionTabsRequest) => void;
}

export function useSubagentStopReconcile({
  sessionId,
  rootSessionId,
  subagents,
  pendingSubagentStopsRef,
  pendingSubagentStops,
  setPendingSubagentStops,
  onSyncSubagentSessionTabs,
}: UseSubagentStopReconcileOptions) {
  useEffect(() => {
    const pendingStops = pendingSubagentStopsRef.current;
    const next = new Map(
      [...pendingStops].filter(([, pending]) => {
        if (pending.sessionId !== sessionId) return false;
        if (subagents.revision <= pending.revision) return true;
        const row = subagents.running.find(
          (candidate) => candidate.childSessionId === pending.childSessionId,
        );
        return row && (!row.stopControl || row.stopControl.executionId === pending.executionId);
      }),
    );
    if (next.size === pendingStops.size) return;
    pendingSubagentStopsRef.current = next;
    setPendingSubagentStops(next);
  }, [pendingSubagentStopsRef, sessionId, setPendingSubagentStops, subagents.running]);
  const panelPendingSubagentStops = useMemo(
    () =>
      new Set(
        subagents.running.flatMap((row) => {
          const control = row.stopControl;
          return control &&
            sessionId &&
            pendingSubagentStops.has(
              JSON.stringify([sessionId, row.childSessionId, control.taskId, control.executionId]),
            )
            ? [JSON.stringify([control.taskId, control.executionId])]
            : [];
        }),
      ),
    [pendingSubagentStops, sessionId, subagents.running],
  );
  useEffect(() => {
    if (!sessionId || subagents.revision === 0 || !onSyncSubagentSessionTabs) return;
    onSyncSubagentSessionTabs({
      rootSessionId: rootSessionId ?? sessionId,
      parentSessionId: sessionId,
      validChildSessionIds: subagents.childSessionIds,
    });
  }, [
    onSyncSubagentSessionTabs,
    rootSessionId,
    sessionId,
    subagents.childSessionIds,
    subagents.revision,
  ]);
  return panelPendingSubagentStops;
}
