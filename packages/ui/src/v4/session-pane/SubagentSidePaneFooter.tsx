import { ArrowUpIcon, SquareIcon } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ModelSelection } from "@zcode/shared";
import type { ModelSelectionView } from "@zcode/services";
import { isAntigravityAcpProvider } from "@zcode/shared/model-selection";
import type { ConversationSnapshot, RunningSubagentSummary } from "@zcode/shared/zcode-protocol-v4";
import { MiniWindowModelPicker } from "@/mini-window/MiniWindowModelPicker.js";
import { buildMiniWindowModelGroups } from "@/mini-window/modelHelpers.js";
import { resolveMiniWindowLabels } from "@/mini-window/labels.js";
import { ChatContextUsage } from "@/chat-input-toolbar/contextUsage.js";
import { useSessionOutputSpeed } from "@/chat-input-toolbar/sessionOutputSpeed.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { formatProviderModelLabel } from "@/v4/composer/modelTriggerDisplay.js";
import {
  directWorkerSteerLedger,
  isDirectWorkerSteerBlocking,
  type DirectWorkerSteerEntry,
  type DirectWorkerSteerScope,
  type DirectWorkerSteerTarget,
} from "@/v4/directWorkerSteerLedger.js";
import type { SessionDataLayer, SessionLease } from "@/v4/sessionDataLayer.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";

interface WorkerObservation {
  running: RunningSubagentSummary | undefined;
  ended: boolean;
  live: boolean;
  pendingInteraction: boolean;
  readOnly: boolean;
}

const NO_WORKER: WorkerObservation = {
  running: undefined,
  ended: false,
  live: false,
  pendingInteraction: false,
  readOnly: true,
};

function readWorker(lease: SessionLease, childSessionId: string): WorkerObservation {
  const { status, snapshot } = lease.store.getState();
  if (snapshot?.sessionId !== lease.sessionId) return NO_WORKER;
  const subagents = snapshot.subagents;
  const running = subagents?.running.find((row) => row.childSessionId === childSessionId);
  const readOnly = snapshot.backgroundWorks.some(
    (work) =>
      work.kind === "subagent" &&
      work.childSessionId === childSessionId &&
      work.status === "running" &&
      work.cancellable === false,
  );
  return {
    running,
    ended: !running && Boolean(subagents?.childSessionIds.includes(childSessionId)),
    live: status === "live",
    pendingInteraction: Boolean(snapshot.pendingInteractions?.length),
    readOnly,
  };
}

function useParentWorker(
  layer: SessionDataLayer,
  rootSessionId: string | undefined,
  childSessionId: string,
) {
  const [binding, setBinding] = useState<{ layer: SessionDataLayer; lease: SessionLease } | null>(
    null,
  );
  useEffect(() => {
    if (!rootSessionId || rootSessionId === childSessionId) {
      setBinding(null);
      return;
    }
    const lease = layer.acquire(rootSessionId);
    setBinding({ layer, lease });
    return () => lease.release();
  }, [layer, rootSessionId, childSessionId]);

  const lease =
    binding?.layer === layer &&
    binding.lease.sessionId === rootSessionId &&
    rootSessionId !== childSessionId
      ? binding.lease
      : null;
  const store = lease?.store;
  const readObservation = useMemo(() => {
    let previous = NO_WORKER;
    return () => {
      if (!lease) return NO_WORKER;
      const next = readWorker(lease, childSessionId);
      if (
        next.live !== previous.live ||
        next.running !== previous.running ||
        next.ended !== previous.ended ||
        next.pendingInteraction !== previous.pendingInteraction ||
        next.readOnly !== previous.readOnly
      ) {
        previous = next;
      }
      return previous;
    };
  }, [childSessionId, lease]);
  const observation = useSyncExternalStore(
    (listener) => store?.subscribe(listener) ?? (() => {}),
    readObservation,
    () => NO_WORKER,
  );
  return { lease, observation };
}

function getSteerStatusMessage(entry: DirectWorkerSteerEntry | undefined) {
  switch (entry?.status) {
    case "pending":
      return "chat.directWorkerSteer.sending";
    case "accepted":
      return entry.delivery === "queued"
        ? "chat.directWorkerSteer.acceptedQueued"
        : "chat.directWorkerSteer.acceptedSteered";
    case "unknown":
      return "chat.directWorkerSteer.resultUnknown";
    case "completed":
      return "chat.directWorkerSteer.completed";
    case "staleGeneration":
      return "chat.directWorkerSteer.staleGeneration";
    case "staleTask":
      return "chat.directWorkerSteer.staleTask";
    case "noReceiver":
      return "chat.directWorkerSteer.noReceiver";
    case "cancellationUnconfirmed":
      return "chat.directWorkerSteer.cancellationUnconfirmed";
    case "rejected":
      return "chat.directWorkerSteer.rejected";
  }
}

function WorkerControls({
  lease,
  target,
  scope,
  canSteer,
  canStop,
}: {
  lease: SessionLease;
  target: DirectWorkerSteerTarget;
  scope: DirectWorkerSteerScope;
  canSteer: boolean;
  canStop: boolean;
}) {
  const { intl } = useZCodeIntl();
  const { sendCommand, layer } = useV4Conversation();
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState<"stopping" | "stopFailed" | "unavailable" | null>(null);
  const stopping = useRef(false);
  const submitted = useRef<{ commandId: string; draft: string } | null>(null);
  const readLatestSteer = () => directWorkerSteerLedger.latestForTarget(scope, target);
  const entry = useSyncExternalStore(
    (listener) => directWorkerSteerLedger.subscribe(listener),
    readLatestSteer,
    () => undefined,
  );
  const steerBusy = isDirectWorkerSteerBlocking(entry);

  function currentTargetAvailable(action: "steer" | "stop") {
    // 事件到达时重新读父投影；落后的 UI 不得把命令发给下一代执行。
    const { running, live, pendingInteraction, readOnly } = readWorker(
      lease,
      target.childSessionId,
    );
    return (
      canStop &&
      !readOnly &&
      live &&
      running?.status === "running" &&
      running.agentId === target.agentId &&
      running.stopControl?.taskId === target.taskId &&
      running.stopControl.executionId === target.executionId &&
      (action === "stop" || (!pendingInteraction && canSteer))
    );
  }

  async function querySteer(commandId: string) {
    if (directWorkerSteerLedger.get(scope, commandId)?.querying) return;
    directWorkerSteerLedger.markQuerying(scope, commandId, true);
    try {
      const { results } = await layer.queryCommands({
        commands: [{ sessionId: target.sessionId, commandId }],
      });
      const outcome = results.find(
        (item) => item.key.sessionId === target.sessionId && item.key.commandId === commandId,
      );
      directWorkerSteerLedger.applyQueryResult(scope, commandId, outcome?.result ?? "unknown");
    } catch (error) {
      logger.warn("[subagent-side-pane] 查询直达命令回执失败", { commandId, error });
      directWorkerSteerLedger.applyQueryResult(scope, commandId, "unknown");
    }
    clearAcceptedDraft(commandId);
  }

  function clearAcceptedDraft(commandId: string) {
    const submission = submitted.current;
    if (
      submission?.commandId !== commandId ||
      directWorkerSteerLedger.get(scope, commandId)?.status !== "accepted"
    )
      return;
    submitted.current = null;
    setDraft((current) => (current === submission.draft ? "" : current));
  }

  async function steer() {
    const message = draft.trim();
    if (!message || stopping.current || isDirectWorkerSteerBlocking(readLatestSteer())) return;
    if (!currentTargetAvailable("steer")) {
      setStatus("unavailable");
      return;
    }
    setStatus(null);
    const envelope = createCommandEnvelope({
      type: "steerWorker",
      sessionId: target.sessionId,
      // 信封工厂回填 commandId；既有协议正文名是 message。
      payload: {
        sessionId: target.sessionId,
        commandId: "",
        agentId: target.agentId,
        executionId: target.executionId,
        message,
      },
    });
    submitted.current = { commandId: envelope.commandId, draft };
    directWorkerSteerLedger.recordPending(scope, envelope.commandId, target);
    try {
      directWorkerSteerLedger.applyAck(scope, envelope.commandId, await sendCommand(envelope));
    } catch (error) {
      logger.warn("[subagent-side-pane] 直达命令回执失败", {
        commandId: envelope.commandId,
        error,
      });
      directWorkerSteerLedger.markTransportUnknown(scope, envelope.commandId);
    }
    // ACK 不确定时按同一命令查询，绝不自动重发或回落到父模型。
    if (directWorkerSteerLedger.get(scope, envelope.commandId)?.status === "unknown") {
      await querySteer(envelope.commandId);
    }
    clearAcceptedDraft(envelope.commandId);
  }

  async function stop() {
    if (stopping.current || !currentTargetAvailable("stop")) return;
    stopping.current = true;
    setStatus("stopping");
    const envelope = createCommandEnvelope({
      type: "stopSubagent",
      sessionId: target.sessionId,
      payload: { taskId: target.taskId, executionId: target.executionId },
    });
    try {
      const ack = await sendCommand(envelope);
      if (ack.status === "accepted" || ack.status === "duplicate") return;
    } catch (error) {
      logger.warn("[subagent-side-pane] Worker 停止命令失败", {
        commandId: envelope.commandId,
        error,
      });
    }
    stopping.current = false;
    setStatus("stopFailed");
  }

  const messageId =
    status === "stopping"
      ? "chat.directWorkerSteer.stoppingWhole"
      : status === "stopFailed"
        ? "chat.summaryPanel.stopSubagentFailed"
        : status === "unavailable"
          ? "chat.directWorkerSteer.targetUnavailable"
          : getSteerStatusMessage(entry);
  const disabled = !canSteer || steerBusy || status === "stopping";
  return (
    <div className="space-y-1">
      <form
        className="flex min-w-0 items-end gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          void steer();
        }}
      >
        <textarea
          aria-label={intl.formatMessage({ id: "chat.directWorkerSteer.select" })}
          placeholder={intl.formatMessage(
            { id: "chat.directWorkerSteer.placeholder" },
            { title: target.title },
          )}
          className="min-w-0 flex-1 resize-none rounded-lg border border-input-border bg-input px-2 py-1.5 text-ui-sm text-foreground placeholder:text-foreground-subtlest hover:border-input-border-hover focus:border-input-border-focused focus:bg-input-focused compact-web:text-mobile-input-safe"
          rows={2}
          maxLength={20_000}
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.shiftKey ||
              event.nativeEvent.isComposing ||
              event.keyCode === 229
            )
              return;
            event.preventDefault();
            void steer();
          }}
        />
        <Button
          type="submit"
          size="icon-md"
          disabled={disabled || !draft.trim()}
          aria-label={intl.formatMessage({ id: "chat.send" })}
        >
          <ArrowUpIcon className="size-4" aria-hidden />
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon-md"
          data-action="stop-worker"
          disabled={!canStop || status === "stopping"}
          aria-label={intl.formatMessage({ id: "chat.directWorkerSteer.stopWholeWorker" })}
          title={intl.formatMessage({ id: "chat.directWorkerSteer.stopWholeWorker" })}
          onClick={() => void stop()}
        >
          <SquareIcon className="size-3.5" aria-hidden />
        </Button>
      </form>
      {messageId ? (
        <div className="flex flex-wrap items-center gap-x-2 text-ui-xs text-foreground-subtle">
          <span role="status">{intl.formatMessage({ id: messageId })}</span>
          {entry?.status === "unknown" ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={!canStop || entry.querying}
              onClick={() => void querySteer(entry.commandId)}
            >
              {intl.formatMessage({
                id: entry.querying
                  ? "chat.directWorkerSteer.querying"
                  : "chat.directWorkerSteer.queryResult",
              })}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface SubagentSidePaneFooterProps {
  rootSessionId?: string;
  childSessionId: string;
  workspaceKey: string;
  remoteSessionId?: string | null;
  controlsAvailable: boolean;
  config: ConversationSnapshot["config"] | undefined;
  contextWindow: ConversationSnapshot["usage"]["contextWindow"] | undefined;
  snapshot: ConversationSnapshot | null | undefined;
  modelSelectionDisplayView: ModelSelectionView | null | undefined;
}

export const SubagentSidePaneFooter = memo(function SubagentSidePaneFooter({
  rootSessionId,
  childSessionId,
  workspaceKey,
  remoteSessionId,
  controlsAvailable,
  config,
  contextWindow,
  snapshot,
  modelSelectionDisplayView,
}: SubagentSidePaneFooterProps) {
  const { intl, locale } = useZCodeIntl();
  const { layer, sendCommand } = useV4Conversation();
  const { lease, observation } = useParentWorker(layer, rootSessionId, childSessionId);
  const { running, ended, live, pendingInteraction, readOnly } = observation;
  const recentAssistant = snapshot?.rows.window?.findLast((row) => row.kind === "assistantText");
  const model = config?.model || recentAssistant?.model;
  const provider = modelSelectionDisplayView?.providers.find(
    (entry) => entry.providerId === config?.provider,
  );
  // 旧父投影可能为 ACP 合成了 stopControl，而不可取消的 backgroundWork 比 Spawned 晚到。
  // 识别这类历史投影使用既有 ACP 子会话命名空间，避免在两帧之间短暂授权。
  const external =
    readOnly ||
    childSessionId.startsWith("sess_subagent_antigravity_") ||
    isAntigravityAcpProvider(config?.provider ?? "", provider?.config.api?.type);
  const control = external ? undefined : running?.stopControl;
  const status = running && control ? "running" : ended && !external ? "ended" : "readonly";
  const modelLabel = model
    ? formatProviderModelLabel(config?.provider, provider?.providerName ?? undefined, model)
    : intl.formatMessage({ id: "settings.usage.unknownModel" });
  const [modelSwitching, setModelSwitching] = useState(false);
  const modelSwitchInFlight = useRef(false);
  const [modelSwitchError, setModelSwitchError] = useState(false);
  const [modelSwitchResult, setModelSwitchResult] = useState<"nextStep" | "nextResume" | null>(
    null,
  );
  const modelGroups = useMemo(
    () =>
      buildMiniWindowModelGroups(
        (modelSelectionDisplayView?.providers ?? [])
          .filter(
            (item) =>
              item.config.visibility !== "hidden" &&
              !isAntigravityAcpProvider(item.providerId, item.config.api?.type),
          )
          .map((item) => ({
            ...item,
            models: item.models.filter((model) => model.config.enabled),
          })),
      ),
    [modelSelectionDisplayView],
  );
  const selectedModel =
    model && config?.provider
      ? {
          providerId: config.provider,
          modelId: model,
          ...(config.thought ? { options: { reasoningLevel: config.thought } } : {}),
        }
      : undefined;
  const pickerLabels = useMemo(() => resolveMiniWindowLabels(locale), [locale]);
  const canSwitchModel =
    controlsAvailable &&
    !external &&
    Boolean(rootSessionId) &&
    (status === "running" || status === "ended");
  const switchModel = async (selection: ModelSelection) => {
    if (modelSwitchInFlight.current || !canSwitchModel || !rootSessionId || !lease) return;
    if (
      selectedModel?.providerId === selection.providerId &&
      selectedModel.modelId === selection.modelId &&
      selectedModel.options?.reasoningLevel === selection.options?.reasoningLevel
    )
      return;
    const current = readWorker(lease, childSessionId);
    if (!current.live || current.readOnly || (!current.running && !current.ended)) return;
    modelSwitchInFlight.current = true;
    setModelSwitching(true);
    setModelSwitchError(false);
    setModelSwitchResult(null);
    try {
      const envelope = createCommandEnvelope({
        type: "switchSubagentModelConfig",
        sessionId: rootSessionId,
        payload: {
          childSessionId,
          provider: selection.providerId,
          model: selection.modelId,
          thought: selection.options?.reasoningLevel ?? "",
        },
      });
      const ack = await sendCommand(envelope);
      if (ack.status === "noop") return;
      if (ack.status !== "accepted" && ack.status !== "duplicate") {
        throw new Error(ack.reasonCode ?? ack.status);
      }
      setModelSwitchResult(ended ? "nextResume" : "nextStep");
    } catch (error) {
      logger.warn("[subagent-side-pane] 子会话模型切换失败", { childSessionId, error });
      setModelSwitchError(true);
      setModelSwitchResult(null);
    } finally {
      modelSwitchInFlight.current = false;
      setModelSwitching(false);
    }
  };
  const speed = useSessionOutputSpeed(snapshot);
  const taskUsage = useMemo(
    () => ({
      used: contextWindow?.usedTokens ?? 0,
      size: contextWindow?.maxTokens ?? 0,
      cache: contextWindow?.cache,
      breakdown: contextWindow?.breakdown,
      speed,
    }),
    [contextWindow, speed],
  );

  return (
    <div
      className="space-y-1 border-t border-border px-2 py-1.5"
      data-testid="v4-subagent-side-pane-footer"
      data-worker-status={status}
    >
      {lease && running?.status === "running" && running.agentId?.trim() && control ? (
        <WorkerControls
          key={JSON.stringify([
            workspaceKey,
            remoteSessionId,
            lease.sessionId,
            running.agentId,
            control.executionId,
          ])}
          lease={lease}
          scope={{
            workspaceKey,
            remoteSessionId: remoteSessionId ?? "",
            sessionId: lease.sessionId,
          }}
          target={{
            sessionId: lease.sessionId,
            childSessionId,
            title: running.title,
            agentId: running.agentId,
            ...control,
          }}
          canSteer={live && controlsAvailable && !pendingInteraction}
          canStop={live && controlsAvailable}
        />
      ) : null}
      {modelSwitchResult ? (
        <div role="status" className="text-ui-xs text-foreground-subtle">
          {intl.formatMessage({
            id:
              modelSwitchResult === "nextStep"
                ? "chat.subagentSidePane.modelNextStep"
                : "chat.subagentSidePane.modelNextResume",
          })}
        </div>
      ) : null}
      <div className="flex min-w-0 items-center gap-2">
        <span
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 text-ui-xs",
            status === "running"
              ? "bg-progress-surface text-progress-surface-foreground"
              : "bg-tag text-foreground-subtle",
          )}
        >
          {intl.formatMessage({
            id:
              status === "running"
                ? "chat.subagentSidePane.running"
                : status === "ended"
                  ? "chat.subagentSidePane.ended"
                  : "git.readonly",
          })}
        </span>
        {canSwitchModel && modelGroups.length > 0 ? (
          <div className="min-w-0 flex-1">
            <MiniWindowModelPicker
              modelGroups={modelGroups}
              selectedModel={selectedModel}
              modelSwitching={modelSwitching}
              modelError={modelSwitchError ? pickerLabels.modelSwitchFailedLabel : null}
              labels={pickerLabels}
              onSelectModel={switchModel}
            />
          </div>
        ) : (
          <span
            title={modelLabel}
            className="min-w-0 flex-1 truncate font-mono text-ui-sm text-foreground-subtle"
          >
            {modelLabel}
          </span>
        )}
        <ChatContextUsage taskUsage={taskUsage} showUnavailableUsage intl={intl} locale={locale} />
      </div>
    </div>
  );
});
