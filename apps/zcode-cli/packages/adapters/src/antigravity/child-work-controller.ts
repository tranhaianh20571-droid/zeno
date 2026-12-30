import type { ExternalTurnExecutionRequest } from "@zcode/contracts";
import { performance } from "node:perf_hooks";
import { AntigravityChildWorkProjector } from "./child-work-projector.js";
import { AntigravityChildWorkWatcher } from "./child-work-watcher.js";
import type { AntigravityAcpTurnExecutorOptions } from "./acp-turn-executor-helpers.js";

export interface AntigravityChildWorkPollScheduler {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

export function createAntigravityChildWorkController(input: {
  options: AntigravityAcpTurnExecutorOptions;
  scheduler?: AntigravityChildWorkPollScheduler;
  request: ExternalTurnExecutionRequest;
  profileDir: string;
  acpSessionId: string;
  processStartedAtMs?: number;
}): {
  getPollIntervalMs: () => number;
  projector: AntigravityChildWorkProjector;
  runPoll: () => Promise<void>;
  schedulePoll: () => void;
  pauseScheduledPolling: () => void;
  stopPolling: () => Promise<void>;
} {
  const pollIntervalMs = Math.max(5, input.options.childWorkPollIntervalMs ?? 50);
  const scheduler = input.scheduler ?? {
    setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay),
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  };
  let pollStopped = false;
  let schedulingEnabled = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pollChain: Promise<void> = Promise.resolve();
  let intervalStep = 0;
  let pollCount = 0;
  let totalPollDurationMs = 0;
  let totalFileOperations = 0;
  let maxActiveChildren = 0;
  let maxTruncatedByChildBudget = 0;
  let maxTruncatedByPartialLineRelease = 0;
  let maxTruncatedByTurnBudget = 0;
  let summaryLogged = false;
  // 50/100/200/400 ms 为基准候选。见 .scratch/antigravity-resource-cache-audit/scan-benchmark.json
  // （Node 24.19 / Windows，8 与 32 child，多次运行）：32 child 单次 poll p95 约 52–75 ms；
  // 退避到 200 ms 时可见延迟 p95 约 242–265 ms（贴近或超过 250 ms 门槛、缺少跨平台余量），
  // 400 ms 超过门槛；100 ms 时 p95 约 147–170 ms 且扫描负载下降 50%（≥30%），launch 即时
  // 扫描后的发现延迟仍约为单次 poll 耗时。因此上限取 100 ms。
  const MAX_IDLE_INTERVAL_STEP = 1;
  const getPollIntervalMs = () => pollIntervalMs * 2 ** intervalStep;

  const watcher = new AntigravityChildWorkWatcher({
    profileDir: input.profileDir,
    rootConversationId: input.acpSessionId,
    ...(input.processStartedAtMs !== undefined
      ? { processStartedAtMs: input.processStartedAtMs }
      : {}),
    ...(input.options.childTranscriptByteBudget !== undefined
      ? { transcriptByteBudget: input.options.childTranscriptByteBudget }
      : {}),
    ...(input.options.childTranscriptTurnByteBudget !== undefined
      ? { turnTranscriptByteBudget: input.options.childTranscriptTurnByteBudget }
      : {}),
  });
  const projector = new AntigravityChildWorkProjector({
    host: input.request.host,
    modelId: input.request.selection.modelId,
    providerId: input.request.selection.providerId,
    watcher,
    onLaunch: () => {
      intervalStep = 0;
      if (pollStopped) return;
      if (pollTimer) {
        scheduler.clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      // Agent launch 唤醒的即时扫描仍处于发现期，本次扫描不推进退避阶梯。
      void runPoll({ keepFast: true }).finally(scheduleNextPoll);
    },
    ...(input.options.childWorkDiscoveryGraceMs !== undefined
      ? { discoveryGraceMs: input.options.childWorkDiscoveryGraceMs }
      : {}),
  });
  const scheduleNextPoll = () => {
    if (pollStopped || !schedulingEnabled || pollTimer) return;
    pollTimer = scheduler.setTimeout(() => {
      pollTimer = undefined;
      void runPoll().finally(scheduleNextPoll);
    }, getPollIntervalMs());
    pollTimer.unref?.();
  };
  const runPoll = (options?: { keepFast?: boolean }): Promise<void> => {
    pollChain = pollChain
      .then(async () => {
        const startedAt = performance.now();
        const scan = await projector.poll();
        const metrics = watcher.lastPollMetrics;
        pollCount += 1;
        totalPollDurationMs += metrics.durationMs;
        totalFileOperations += metrics.fileOperations;
        maxActiveChildren = Math.max(maxActiveChildren, scan.activeChildIds.length);
        let truncatedByChildBudget = 0;
        let truncatedByPartialLineRelease = 0;
        let truncatedByTurnBudget = 0;
        for (const child of scan.children) {
          if (!child.transcriptTruncated) continue;
          if (child.transcriptTruncationReason === "turn-budget") truncatedByTurnBudget += 1;
          else if (child.transcriptTruncationReason === "child-budget") truncatedByChildBudget += 1;
          else if (child.transcriptTruncationReason === "partial-line-release") {
            truncatedByPartialLineRelease += 1;
          }
        }
        maxTruncatedByTurnBudget = Math.max(maxTruncatedByTurnBudget, truncatedByTurnBudget);
        maxTruncatedByChildBudget = Math.max(maxTruncatedByChildBudget, truncatedByChildBudget);
        maxTruncatedByPartialLineRelease = Math.max(
          maxTruncatedByPartialLineRelease,
          truncatedByPartialLineRelease,
        );
        if (options?.keepFast || scan.changeKinds?.length || projector.hasUnboundLaunch()) {
          intervalStep = 0;
        } else {
          intervalStep = Math.min(MAX_IDLE_INTERVAL_STEP, intervalStep + 1);
        }
        try {
          await input.options.hooks?.onChildWorkEvent?.({
            acpSessionId: input.acpSessionId,
            event: scan,
            profileDir: input.profileDir,
            sessionId: input.request.sessionId,
          });
        } catch {
          // Hook failures must not interrupt child projection.
        }
        try {
          input.options.childWorkObserver?.({
            activeChildren: scan.activeChildIds.length,
            changeKinds: scan.changeKinds ?? [],
            durationMs: metrics.durationMs,
            fileOperations: metrics.fileOperations,
            pollIndex: pollCount,
            projectionLatencyMs: Math.max(0, performance.now() - startedAt),
            sessionId: String(input.request.sessionId),
            transientBytes: metrics.transientBytes + projector.transientBytes,
          });
        } catch {
          // Observer failures must not interrupt child projection.
        }
      })
      .catch((error: unknown) => {
        input.options.logger?.warn("Antigravity child work poll failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "antigravity.child_work.poll_failed",
          module: "adapters.antigravity",
          sessionId: String(input.request.sessionId),
        });
      });
    return pollChain;
  };
  const schedulePoll = () => {
    if (pollStopped) return;
    schedulingEnabled = true;
    scheduleNextPoll();
  };
  const pauseScheduledPolling = () => {
    schedulingEnabled = false;
    if (pollTimer) {
      scheduler.clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };
  const stopPolling = async () => {
    if (pollStopped) return;
    pollStopped = true;
    pauseScheduledPolling();
    await pollChain.catch(() => undefined);
    // 释放对已收口 poll chain 的引用；controller 之后不再调度新 poll。
    pollChain = Promise.resolve();
    const projectorBytes = projector.transientBytes;
    await projector.close();
    if (!summaryLogged && pollCount > 0) {
      summaryLogged = true;
      input.options.logger?.debug("Antigravity child work poll summary", {
        activeChildrenMax: maxActiveChildren,
        event: "antigravity.child_work.poll_summary",
        fileOperations: totalFileOperations,
        pollCount,
        projectorTransientBytes: projectorBytes,
        sessionId: String(input.request.sessionId),
        totalPollDurationMs,
        truncatedByChildBudget: maxTruncatedByChildBudget,
        truncatedByPartialLineRelease: maxTruncatedByPartialLineRelease,
        truncatedByTurnBudget: maxTruncatedByTurnBudget,
      });
    }
  };
  return {
    getPollIntervalMs,
    pauseScheduledPolling,
    projector,
    runPoll,
    schedulePoll,
    stopPolling,
  };
}
