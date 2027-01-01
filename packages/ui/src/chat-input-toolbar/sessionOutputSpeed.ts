import { useEffect, useMemo, useState } from "react";
import type {
  ConversationRow,
  ConversationSnapshot,
  TurnHeaderRow,
} from "@zcode/shared/zcode-protocol-v4";

export interface SessionOutputSpeed {
  modelDurationMs: number;
  modelDurationEstimated: boolean;
  toolDurationMs: number;
  avgTtftMs: number | null;
  turnCount: number;
  stepCount: number;
  /** 最近可测速轮（或当前正在生成轮）的输出速度，单位 tokens/s。 */
  tps: number | null;
  estimated: boolean;
  streaming: boolean;
  /** 当前会话窗口内已完成轮的加权平均速度（tokens/s）。 */
  avgTps: number | null;
  avgTpsEstimated: boolean;
  outputTokens: number;
  durationMs: number;
}

const MIN_DURATION_MS = 250;
const BURST_WINDOW_PER_STEP_MS = 500;
const MAX_PLAUSIBLE_TPS = 1000;
const CJK_CHAR_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/gu;
type Interval = [start: number, end: number];

function estimateTokensFromText(text: string): number {
  const cjkCount = text.match(CJK_CHAR_PATTERN)?.length ?? 0;
  return cjkCount / 1.5 + Math.max(0, text.length - cjkCount) / 4;
}

function toolInputText(row: Extract<ConversationRow, { kind: "toolCall" }>): string {
  if (row.inputText) return row.inputText;
  if (typeof row.input === "string") return row.input;
  if (row.input == null) return "";
  try {
    return JSON.stringify(row.input) ?? "";
  } catch {
    return "";
  }
}

function sumIntervals(intervals: Interval[], from: number): number {
  // 并行工具共享同一段墙钟时间，扣总工时时只扣并集，否则会重复扣除模型时间。
  intervals.sort(([left], [right]) => left - right);
  let cursor = from;
  let total = 0;
  for (const [start, end] of intervals) {
    if (end <= start) continue;
    total += Math.max(0, end - Math.max(cursor, start));
    cursor = Math.max(cursor, end);
  }
  return total;
}

function measureTurn(
  header: TurnHeaderRow,
  rows: readonly ConversationRow[],
  fromIndex: number,
  endIndex: number,
  nowMs: number,
  interactionWaits: readonly Interval[],
) {
  const running = header.state === "running";
  const end = header.endedAt ?? (running ? nowMs : Number.POSITIVE_INFINITY);
  const tools: Interval[] = [];
  const pendingApprovals: Interval[] = running
    ? interactionWaits.map(([start, stop]) => [start, Math.min(stop, end)])
    : [];
  const steps = new Map<string, { firstOutputAt: number; toolEndedAt: number | null }>();
  let estimatedTokens = 0;
  let toolCount = 0;
  let legacyStep = 0;
  let legacyHasTool = false;
  for (let i = fromIndex; i < endIndex; i += 1) {
    const row = rows[i]!;
    if (row.kind !== "assistantText" && row.kind !== "reasoning" && row.kind !== "toolCall")
      continue;
    if (row.kind !== "toolCall" && !row.text) continue;
    if (row.createdAt < header.startedAt || row.createdAt > end) continue;
    if (row.kind !== "toolCall" && legacyHasTool) {
      legacyStep += 1;
      legacyHasTool = false;
    }
    const key = row.assistantResponseId ?? `legacy:${legacyStep}`;
    const step = steps.get(key) ?? { firstOutputAt: row.createdAt, toolEndedAt: null };
    step.firstOutputAt = Math.min(step.firstOutputAt, row.createdAt);
    steps.set(key, step);
    if (row.kind !== "toolCall") {
      if (running) estimatedTokens += estimateTokensFromText(row.text);
      continue;
    }
    if (running) estimatedTokens += estimateTokensFromText(toolInputText(row));
    toolCount += 1;
    legacyHasTool = true;
    if (row.status === "pendingApproval" && running && !interactionWaits.length) {
      pendingApprovals.push([row.createdAt, end]);
    }
    if (row.endedAt !== undefined && row.endedAt <= end) {
      step.toolEndedAt = Math.max(step.toolEndedAt ?? 0, row.endedAt);
    }
    const toolEnd = row.endedAt ?? (running && row.status === "running" ? end : undefined);
    // 不用 createdAt 兜底工具开始：那一刻可能仍在生成工具参数、或还没通过审批。
    if (row.startedAt !== undefined && toolEnd !== undefined && toolEnd > row.startedAt) {
      tools.push([Math.max(header.startedAt, row.startedAt), Math.min(end, toolEnd)]);
    }
  }
  const toolDurationMs = Math.max(
    header.toolDurationMs ?? 0,
    sumIntervals(tools, header.startedAt),
  );
  const wallMs = Number.isFinite(end) ? end - header.startedAt : 0;
  const activeMs = running ? undefined : header.activeMs;
  const nonModelMs =
    activeMs === undefined
      ? Math.max(toolDurationMs, sumIntervals([...tools, ...pendingApprovals], header.startedAt))
      : toolDurationMs;
  // 旧工具轮曾写入 0 而不是缺省；只有正值才是模型计时事实，回退时也不能把工具算进模型。
  const exactModelMs = (header.modelDurationMs ?? 0) > 0 ? header.modelDurationMs : undefined;
  const modelDurationMs = exactModelMs ?? Math.max(0, (activeMs ?? wallMs) - nonModelMs);
  const ttftSamples: number[] = [];
  let waitingSince: number | null = header.startedAt;
  for (const step of [...steps.values()].sort((a, b) => a.firstOutputAt - b.firstOutputAt)) {
    if (waitingSince !== null) {
      const approvalMs = sumIntervals(
        pendingApprovals.map(([start, stop]) => [start, Math.min(stop, step.firstOutputAt)]),
        waitingSince,
      );
      const ttftMs = step.firstOutputAt - waitingSince - approvalMs;
      if (ttftMs > 0 && ttftMs <= modelDurationMs) ttftSamples.push(ttftMs);
    }
    waitingSince = step.toolEndedAt;
  }
  const authoritativeTtft = header.ttftSamplesMs?.filter(
    (sample) => Number.isFinite(sample) && sample >= 0,
  );
  return {
    modelDurationMs,
    exact: exactModelMs !== undefined,
    toolDurationMs,
    ttftSamples: authoritativeTtft?.length
      ? authoritativeTtft
      : header.ttftMs !== undefined && Number.isFinite(header.ttftMs) && header.ttftMs >= 0
        ? [header.ttftMs]
        : ttftSamples,
    estimatedTokens,
    modelSteps: header.modelStepCount ?? steps.size,
    stepCount: (header.modelStepCount ?? steps.size) + toolCount,
  };
}

/** 基于同一 V4 会话窗口计算四项统计；生成中只需在本地推进时钟，不增加请求。 */
export function computeSessionOutputSpeed(
  rows: readonly ConversationRow[] | undefined,
  nowMs = Date.now(),
  interactionWaits: readonly Interval[] = [],
  lastOutputAt?: number,
): SessionOutputSpeed | null {
  if (!rows?.length) return null;
  let modelDurationMs = 0;
  let modelDurationEstimated = false;
  let toolDurationMs = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let turnCount = 0;
  let stepCount = 0;
  let completedTokens = 0;
  let completedDecodeMs = 0;
  let avgTpsEstimated = false;
  let latest: Pick<
    SessionOutputSpeed,
    "tps" | "estimated" | "streaming" | "outputTokens" | "durationMs"
  > = {
    tps: null,
    estimated: false,
    streaming: false,
    outputTokens: 0,
    durationMs: 0,
  };

  for (let i = 0; i < rows.length; i += 1) {
    const header = rows[i]!;
    if (header.kind !== "turnHeader") continue;
    let endIndex = i + 1;
    while (endIndex < rows.length && rows[endIndex]?.kind !== "turnHeader") endIndex += 1;
    const running = header.state === "running";
    if (header.executionKind !== "controlOnly" && (!running || endIndex === rows.length)) {
      const stats = measureTurn(header, rows, i + 1, endIndex, nowMs, interactionWaits);
      const ttftMs = stats.ttftSamples.reduce((sum, sample) => sum + sample, 0);
      turnCount += 1;
      stepCount += stats.stepCount;
      // 只用最新有效任务轮的耗时；控制轮不覆盖结果，新任务即使刚开始为 0 也要替换旧值。
      modelDurationMs = stats.modelDurationMs;
      modelDurationEstimated = !stats.exact && stats.modelDurationMs > 0;
      toolDurationMs = stats.toolDurationMs;
      ttftSum += ttftMs;
      ttftCount += stats.ttftSamples.length;

      // 只有收到新正文、思考或工具参数才推进实时速度的时钟；工具之后仍照常累计工具工时。
      const outputStats =
        running && lastOutputAt !== undefined && lastOutputAt < nowMs
          ? measureTurn(
              header,
              rows,
              i + 1,
              endIndex,
              Math.max(lastOutputAt, header.startedAt),
              interactionWaits,
            )
          : stats;
      const decodeMs =
        outputStats.modelDurationMs -
        outputStats.ttftSamples.reduce((sum, sample) => sum + sample, 0);
      const decodeTokens = header.decodeOutputTokens;
      const decodeDuration = header.decodeDurationMs;
      const hasDecodeSample = decodeTokens !== undefined && decodeDuration !== undefined;
      const tokens = running
        ? outputStats.estimatedTokens
        : hasDecodeSample
          ? decodeTokens
          : (header.outputTokens ?? 0);
      const durationMs = running
        ? Math.max(MIN_DURATION_MS, decodeMs)
        : hasDecodeSample
          ? decodeDuration
          : decodeMs;
      // 旧快照按模型步约束窗口；无首字或短时突吐不能回退为总模型时间。
      // 突吐窗口与 CLI 的 resolveDecodeSpeedSample 同口径按步数缩放，避免旧多步快照爆表。
      const modelSteps = Math.max(1, stats.modelSteps);
      const valid = running
        ? tokens >= 4
        : tokens > 0 &&
          (hasDecodeSample
            ? durationMs > 0
            : stats.ttftSamples.length > 0 &&
              durationMs >= MIN_DURATION_MS * modelSteps &&
              !(
                durationMs < BURST_WINDOW_PER_STEP_MS * modelSteps &&
                (tokens * 1000) / durationMs > MAX_PLAUSIBLE_TPS
              ));
      if (valid) {
        const estimated = running || (!hasDecodeSample && !stats.exact);
        latest = {
          tps: tokens / (durationMs / 1000),
          estimated,
          streaming: running,
          outputTokens: Math.round(tokens),
          durationMs,
        };
        if (!running) {
          completedTokens += tokens;
          completedDecodeMs += durationMs;
          avgTpsEstimated ||= estimated;
        }
      }
    }
    i = endIndex - 1;
  }

  return turnCount > 0
    ? {
        modelDurationMs,
        modelDurationEstimated,
        toolDurationMs,
        avgTtftMs: ttftCount > 0 ? ttftSum / ttftCount : null,
        turnCount,
        stepCount,
        ...latest,
        avgTps: completedDecodeMs > 0 ? completedTokens / (completedDecodeMs / 1000) : null,
        avgTpsEstimated,
      }
    : null;
}

export function isSessionTurnRunning(rows: readonly ConversationRow[] | undefined): boolean {
  if (!rows) return false;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.kind === "turnHeader") return row.state === "running";
  }
  return false;
}

/** 三个界面共享同一个 500ms 运行时钟；审批期间不刷新，也不把已结束的等待补回分母。 */
export function useSessionOutputSpeed(snapshot: ConversationSnapshot | null | undefined) {
  const rows = snapshot?.rows.window;
  const latestHeader = rows?.findLast((row) => row.kind === "turnHeader");
  const running = latestHeader?.state === "running";
  const turnKey = running ? `${snapshot?.sessionId}:${latestHeader.turnId}` : null;
  const startedAt = running ? latestHeader.startedAt : 0;
  // 正文、思考或工具参数增长时才推进实时解码时钟。
  const outputLength = running
    ? (rows?.reduce((length, row) => {
        if (row.turnId !== latestHeader.turnId) return length;
        if (row.kind === "toolCall") return length + toolInputText(row).length;
        if (row.kind === "assistantText" || row.kind === "reasoning")
          return length + row.text.length;
        return length;
      }, 0) ?? 0)
    : 0;
  const interactionStart =
    snapshot?.pendingInteractions.reduce<number | null>(
      (start, interaction) =>
        start === null ? interaction.createdAt : Math.min(start, interaction.createdAt),
      null,
    ) ?? null;
  const [outputClock, setOutputClock] = useState<{ turnKey: string; at: number } | null>(null);
  useEffect(() => {
    if (turnKey && outputLength > 0) {
      setOutputClock({ turnKey, at: Date.now() });
    } else {
      setOutputClock(null);
    }
  }, [outputLength, turnKey]);
  const [clock, setClock] = useState<{
    now: number;
    turnKey: string | null;
    pausedAt: number | null;
    waits: readonly Interval[];
  }>(() => ({ now: Date.now(), turnKey: null, pausedAt: null, waits: [] }));
  const pausedAt =
    running && interactionStart !== null ? Math.max(startedAt, interactionStart) : null;

  useEffect(() => {
    const update = () => {
      const now = Date.now();
      setClock((previous) => {
        const sameTurn = previous.turnKey === turnKey;
        let waits = sameTurn ? previous.waits : [];
        // pendingInteractions 被权威投影移除后保留本轮已发生的等待，避免批准瞬间速率跳低。
        if (sameTurn && previous.pausedAt !== null && pausedAt === null) {
          waits = [...waits, [previous.pausedAt, now]];
        }
        return { now, turnKey, pausedAt, waits };
      });
    };
    update();
    if (!turnKey || pausedAt !== null) return;
    const timer = setInterval(update, 500);
    return () => clearInterval(timer);
  }, [pausedAt, turnKey]);

  return useMemo(() => {
    const lastOutputAt = outputClock?.turnKey === turnKey ? outputClock.at : undefined;
    const now = Math.max(clock.now, startedAt, lastOutputAt ?? 0);
    let waits = clock.turnKey === turnKey ? clock.waits : [];
    const openWait = pausedAt ?? (clock.turnKey === turnKey ? clock.pausedAt : null);
    if (openWait !== null) waits = [...waits, [openWait, now]];
    return computeSessionOutputSpeed(rows, now, waits, lastOutputAt);
  }, [clock, outputClock, pausedAt, rows, startedAt, turnKey]);
}
