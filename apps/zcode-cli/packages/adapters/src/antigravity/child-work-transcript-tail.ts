import { constants as fsConstants, type Stats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { AntigravityChildTranscriptStep } from "./child-work-watcher-parse.js";
import { parseTranscriptStep } from "./child-work-watcher-parse.js";

export const ANTIGRAVITY_CHILD_TRANSCRIPT_BYTE_BUDGET = 256 * 1024;
// 4 MiB 来自 heap profile（.scratch/antigravity-resource-cache-audit/child-work.heapprofile.json，
// Node 24.19.0 / Windows）：8 个 220 KiB child 单次 poll 解析 scan 的 heap delta 约 1.7–2.0 MB，
// 取 4 MiB 留约 2x 余量，覆盖解析对象与同 poll 投影中的短时双份引用；测试可注入更小预算。
export const ANTIGRAVITY_CHILD_TRANSCRIPT_TURN_BYTE_BUDGET = 4 * 1024 * 1024;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

export type AntigravityChildTranscriptTruncationReason =
  | "child-budget"
  | "turn-budget"
  | "partial-line-release";

export interface AntigravityChildTranscriptWalkResult {
  readonly status: "ok" | "missing" | "rejected";
  readonly path?: string;
  readonly info?: Stats;
}

export interface AntigravityChildTranscriptTailSnapshot {
  readonly released: boolean;
  readonly truncated: boolean;
  readonly truncationReason?: AntigravityChildTranscriptTruncationReason;
}

interface TranscriptTailState {
  offset: number;
  bytesRead: number;
  totalBytes: number;
  truncated: boolean;
  partialLine: string;
  /**
   * child 已进入终态并完成本次投影，不再参与 turn 预算分配；
   * 若之后又被重新指示（状态回到 running）则清除。
   */
  released: boolean;
  truncationReason?: AntigravityChildTranscriptTruncationReason;
}

export interface AntigravityChildTranscriptReadResult {
  steps: AntigravityChildTranscriptStep[];
  truncated: boolean;
  bytesRead: number;
  totalBytes: number;
  rejected: boolean;
  truncationReason?: AntigravityChildTranscriptTruncationReason;
}

/**
 * 单 turn 内所有 Antigravity child transcript 的增量读取状态与聚合预算所有者。
 * 预算按 poll 轮转分配，终态 child 释放半行缓冲后不再占用额度。
 */
export class AntigravityChildTranscriptTailStore {
  readonly #transcriptByteBudget: number;
  readonly #turnTranscriptByteBudget: number;
  readonly #rootConversationId: string;
  readonly #walkFile: (
    segments: readonly string[],
    root: string,
  ) => Promise<AntigravityChildTranscriptWalkResult>;
  readonly #countOperation: () => void;
  readonly #states = new Map<string, TranscriptTailState>();
  #budgetCursor = 0;

  constructor(options: {
    transcriptByteBudget: number;
    turnTranscriptByteBudget: number;
    rootConversationId: string;
    walkFile: (
      segments: readonly string[],
      root: string,
    ) => Promise<AntigravityChildTranscriptWalkResult>;
    countOperation: () => void;
  }) {
    this.#transcriptByteBudget = options.transcriptByteBudget;
    this.#turnTranscriptByteBudget = options.turnTranscriptByteBudget;
    this.#rootConversationId = options.rootConversationId;
    this.#walkFile = options.walkFile;
    this.#countOperation = options.countOperation;
  }

  get transientBytes(): number {
    let total = 0;
    for (const state of this.#states.values()) {
      total += Buffer.byteLength(state.partialLine, "utf8");
    }
    return total;
  }

  getState(childId: string): AntigravityChildTranscriptTailSnapshot | undefined {
    const state = this.#states.get(childId);
    return state
      ? {
          released: state.released,
          truncated: state.truncated,
          ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
        }
      : undefined;
  }

  /**
   * 已收口释放或本 turn 已截断的 child 不再参与额度竞争，
   * 否则它们会分走活跃 child 的份额，导致活跃 child 迟迟达不到截断条件。
   */
  allocateBudgets(
    childIds: readonly string[],
    reservedTransientBytes: number,
  ): Map<string, number> {
    const allocations = new Map<string, number>();
    const eligible = childIds.filter((childId) => {
      const state = this.#states.get(childId);
      return state?.released !== true && state?.truncated !== true;
    });
    if (eligible.length === 0) return allocations;
    const available = Math.max(
      0,
      this.#turnTranscriptByteBudget - reservedTransientBytes - this.transientBytes,
    );
    // 给 projector 为本 poll 解析出的 tool/text step 留同量预算，避免扫描解析对象与投影暂存叠加越界。
    const scanAllowance = Math.ceil(available / 2);
    const base = Math.floor(scanAllowance / eligible.length);
    const remainder = scanAllowance % eligible.length;
    const start = this.#budgetCursor % eligible.length;
    for (let index = 0; index < eligible.length; index += 1) {
      const childId = eligible[(start + index) % eligible.length]!;
      allocations.set(childId, base + (index < remainder ? 1 : 0));
    }
    this.#budgetCursor = (start + 1) % eligible.length;
    return allocations;
  }

  markRunning(childId: string): void {
    const state = this.#states.get(childId);
    if (state) state.released = false;
  }

  release(childId: string): void {
    const state = this.#states.get(childId);
    if (!state) return;
    state.released = true;
    if (!state.partialLine) return;
    // 丢弃半行缓冲意味着这段内容不会再被解析，必须显式标记截断，避免静默丢失。
    state.partialLine = "";
    state.truncated = true;
    state.truncationReason ??= "partial-line-release";
  }

  clear(): void {
    for (const state of this.#states.values()) {
      state.partialLine = "";
      state.released = true;
    }
    this.#states.clear();
    this.#budgetCursor = 0;
  }

  async readSteps(input: {
    childId: string;
    rootReal: string;
    pollBudget: number;
  }): Promise<AntigravityChildTranscriptReadResult> {
    const { childId, rootReal, pollBudget } = input;
    let state = this.#states.get(childId);
    if (!state) {
      state = {
        bytesRead: 0,
        offset: 0,
        partialLine: "",
        released: false,
        totalBytes: 0,
        truncated: false,
      };
      this.#states.set(childId, state);
    }
    if (state.released) {
      // 终态 child 的 transcript 已在收口的那次 poll 读取并投影；不再消耗额度或产生 I/O。
      return {
        bytesRead: state.bytesRead,
        rejected: false,
        steps: [],
        totalBytes: state.totalBytes,
        truncated: state.truncated,
        ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
      };
    }
    if (state.truncated) {
      // 本 turn 内已截断的 child 不再投影 transcript，无需重复 stat/open 其文件。
      return {
        bytesRead: state.bytesRead,
        rejected: false,
        steps: [],
        totalBytes: state.totalBytes,
        truncated: true,
        ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
      };
    }
    const candidatePaths: Array<readonly string[]> = [
      ["antigravity-acp", "brain", childId, ".system_generated", "logs", "transcript.jsonl"],
      [
        "antigravity-acp",
        "brain",
        this.#rootConversationId,
        ".system_generated",
        "brain",
        childId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ],
    ];
    let walked: AntigravityChildTranscriptWalkResult | undefined;
    let anyRejected = false;
    for (const segments of candidatePaths) {
      const result = await this.#walkFile(segments, rootReal);
      if (result.status === "ok") {
        walked = result;
        break;
      }
      if (result.status === "rejected") anyRejected = true;
    }
    if (!walked) {
      return {
        bytesRead: state.bytesRead,
        rejected: anyRejected,
        steps: [],
        totalBytes: state.totalBytes,
        truncated: state.truncated,
        ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
      };
    }
    this.#countOperation();
    const handle: FileHandle | undefined = await open(
      walked.path!,
      fsConstants.O_RDONLY | O_NOFOLLOW,
    ).catch(() => undefined);
    if (!handle) {
      return {
        bytesRead: state.bytesRead,
        rejected: false,
        steps: [],
        totalBytes: state.totalBytes,
        truncated: state.truncated,
        ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
      };
    }
    try {
      this.#countOperation();
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return {
          bytesRead: state.bytesRead,
          rejected: true,
          steps: [],
          totalBytes: state.totalBytes,
          truncated: state.truncated,
          ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
        };
      }
      const totalBytes = stat.size;
      state.totalBytes = totalBytes;
      if (state.truncated || stat.size <= state.offset) {
        return {
          bytesRead: state.bytesRead,
          rejected: false,
          steps: [],
          totalBytes,
          truncated: state.truncated,
          ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
        };
      }
      const remainingBudget = Math.min(
        this.#transcriptByteBudget - state.bytesRead,
        Math.max(0, pollBudget),
      );
      if (remainingBudget <= 0) {
        // 轮转分配可能给某个 child 0 额度。只要仍有未读字节就必须标记截断：
        // 否则该 child 会永久停滞，而且用户看不到任何截断提示。
        if (stat.size > state.offset) {
          state.partialLine = "";
          state.truncated = true;
          state.truncationReason ??=
            state.bytesRead >= this.#transcriptByteBudget ? "child-budget" : "turn-budget";
        }
        return {
          bytesRead: state.bytesRead,
          rejected: false,
          steps: [],
          totalBytes,
          truncated: state.truncated,
          ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
        };
      }
      const toRead = Math.min(stat.size - state.offset, remainingBudget);
      const buffer = Buffer.alloc(toRead);
      this.#countOperation();
      const { bytesRead } = await handle.read(buffer, 0, toRead, state.offset);
      if (bytesRead <= 0) {
        return {
          bytesRead: state.bytesRead,
          rejected: false,
          steps: [],
          totalBytes,
          truncated: state.truncated,
          ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
        };
      }
      state.offset += bytesRead;
      state.bytesRead += bytesRead;
      const textChunk = buffer.subarray(0, bytesRead).toString("utf8");
      const combined = state.partialLine + textChunk;
      const lines = combined.split("\n");
      state.partialLine = lines.pop() ?? "";
      const steps: AntigravityChildTranscriptStep[] = [];
      for (const line of lines) {
        const trimmed = line.replace(/\r$/u, "").trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed) as unknown;
        } catch {
          continue;
        }
        const step = parseTranscriptStep(parsed);
        if (step) steps.push(step);
      }
      if (state.bytesRead >= this.#transcriptByteBudget && state.offset < totalBytes) {
        state.truncated = true;
        state.truncationReason ??= "child-budget";
      }
      return {
        bytesRead: state.bytesRead,
        rejected: false,
        steps,
        totalBytes,
        truncated: state.truncated,
        ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}
