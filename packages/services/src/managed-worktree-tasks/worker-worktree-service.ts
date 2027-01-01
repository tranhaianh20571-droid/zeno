// Host 侧 Worker 受管 worktree 编排服务（docs/specs/worker-optional-worktree-isolation.md §2.5–§2.7、§4.1）。
// 唯一所有者：设备侧 Host 内存持有活跃/近期关闭的 Worker 记录（records）与 operationId 幂等结果；
// Warm 空闲池、LRU/TTL 与依赖准备委托给 worker-worktree-warm-pool.ts（无重叠的第二份活跃状态表）。
// 重启后以受管目录 git admin 目录内的 zcode-worker-warm 标记重建：warm 标记进热池，active 标记直接恢复 WorkerRecord，
// leftover 标记不进入热池也不视为活跃（留给 Settings 的 git scan 作为残留目录展示与清理）。
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { isSamePath } from "@zcode/shared/managed-worktree";
import type {
  ManagedWorktreeWorkerSlot,
  WorkerWorktreeAcquireResult,
  WorkerWorktreeConflict,
  WorkerWorktreeDiscardResult,
  WorkerWorktreeInspectResult,
  WorkerWorktreeMergeResult,
} from "@zcode/shared";
import {
  isCrossDriveDependencyStore,
  runOfflineDependencyInstall,
  type DependencyManagerKind,
  type WorkerWorktreeCarriedChanges,
  type WorkerWorktreeGitOps,
} from "#src/git/managed-worktree/index.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { WorktreeRemovalGate } from "./removal-gate.js";
import { prepareWorkerWorktree, rollbackWorkerWorktree } from "./worker-worktree-preparation.js";
import {
  buildWorkerBatchBaselineKey,
  computeNextWorkerConflictBudget,
  createWorkerWarmPool,
  isSameWorkerTarget,
  normalizeWorkerKeyPath,
  releaseWorkerSessionsUnder,
  resolveValidatedAcquireSource,
  sampleWorkerDirtyBaseline,
  summarizeWorkerFiles,
  type WorkerConflictBudget,
  type WorkerWorktreeDependencyInstaller,
} from "./worker-worktree-warm-pool.js";

export type { WorkerWorktreeDependencyInstaller } from "./worker-worktree-warm-pool.js";

const log = createServiceLogger("worker-worktree");

export const WORKER_WORKTREE_MAX_PER_REPO_DEFAULT = 2;
export const WORKER_WORKTREE_MAX_GLOBAL_DEFAULT = 4;
export const WORKER_WORKTREE_IDLE_TTL_MS_DEFAULT = 7 * 24 * 60 * 60 * 1000;
const BATCH_BASELINE_TTL_MS = 10 * 60 * 1000;
const MAX_OPERATION_RESULTS_PER_RECORD = 32;

export interface WorkerWorktreeServiceOptions {
  git: WorkerWorktreeGitOps;
  /** 数据根目录（<dataBaseDir>/.zcode/worktrees）；缺省时仅当 git.managedRoot() 符合标准布局时反推。 */
  dataBaseDir?: () => string;
  maxPerRepo?: number;
  maxGlobal?: number;
  idleTtlMs?: number;
  now?: () => number;
  removalGate?: WorktreeRemovalGate;
  hasTerminalsUnder?: (path: string) => Promise<boolean>;
  /**
   * 复用受管 worktree 删除的 session/releaseUnderDirectory 通道：卸载 cwd 位于该 worktree 内的驻留会话
   * 与子代理运行时（含后台 Bash 进程树收尾）；忙时返回 busy，绝不强杀、绝不触及其它目录。
   */
  releaseSessionsUnder?: (directory: string) => Promise<{ released: string[]; busy: string[] }>;
  removeWarmSlot?: (sourceRoot: string, worktreeRoot: string) => Promise<void>;
  installDependencies?: WorkerWorktreeDependencyInstaller;
  isCrossDrive?: (worktreeRoot: string, manager: DependencyManagerKind) => boolean;
  /** 槽位集合变化（创建 / 回收 / 丢弃 / 淘汰 / removal-leftover）时通知 Settings inventory 刷新。 */
  onWorktreesChanged?: () => void;
}

interface WorkerRecord {
  sessionId: string;
  agentId: string;
  /** 首次 acquire 的代次（Host 槽位绑定键），SendMessage 续接不改变它。 */
  executionId: string;
  workspaceKey: string;
  workspacePath: string;
  sourceRoot: string;
  checkoutRoot: string;
  relativeCwd: string;
  worktreeRoot: string;
  bucketDir: string;
  baselineHead: string;
  baselineTreeOid: string;
  dependencyFingerprint: string | null;
  status: "active" | "merged" | "discarded";
  operationResults: Map<string, WorkerWorktreeMergeResult>;
  /**
   * 冲突自动返工额度记账：键为 (冲突时主工作区 mainTreeOid + 冲突路径集合)。
   * 同一事件默认预算 1 轮；主工作区发生新合入（mainTreeOid 改变）自动重置预算；
   * userAuthorizedRework=true 每次为当前事件追加 1 轮已被用户授权的额度（当次立即消费）。
   */
  conflictBudget?: WorkerConflictBudget;
  warmReused: boolean;
  lastUsedAt: number;
}

interface BatchBaseline {
  head: string;
  changes: WorkerWorktreeCarriedChanges;
  createdAt: number;
}

export interface WorkerWorktreeHostService {
  acquire(input: {
    workspaceKey: string;
    workspacePath: string;
    /** 发起会话真实 cwd（任务级 worktree 会话即其 root_path）；缺省时使用 workspacePath。 */
    cwd?: string;
    sessionId: string;
    agentId: string;
    executionId: string;
    batchId?: string;
  }): Promise<WorkerWorktreeAcquireResult>;
  inspect(input: {
    sessionId: string;
    agentId: string;
    executionId: string;
    workspaceKey?: string;
    includePatch?: boolean;
    maxBytes?: number;
  }): Promise<WorkerWorktreeInspectResult>;
  merge(input: {
    sessionId: string;
    agentId: string;
    executionId: string;
    operationId: string;
    workspaceKey?: string;
    commitMode?: "patch" | "commit";
    commitMessage?: string;
    userAuthorizedRework?: boolean;
  }): Promise<WorkerWorktreeMergeResult>;
  discard(input: {
    sessionId: string;
    agentId: string;
    executionId: string;
    operationId?: string;
    workspaceKey?: string;
  }): Promise<WorkerWorktreeDiscardResult>;
  /** 从受管目录与 git worktree admin 标记重建内存槽位索引（幂等）。 */
  hydrate(): Promise<void>;
  listWarmSlots(): Array<{
    key: string;
    sourceRoot: string;
    worktreeRoot: string;
    lastUsedAt: number;
    pinned: boolean;
  }>;
  /** 供 ManagedWorktreeInventoryService 附加只读 workerSlot 元数据（键为 worktreeRoot）。 */
  listSlotMetadata(): Promise<Map<string, ManagedWorktreeWorkerSlot>>;
  /** 判断某个受管 worktree 是否被活跃/未合并 Worker 占用（防自动回收与误删）。 */
  isWorktreePinned(worktreeRoot: string): boolean;
  /** 设置页手动删除某个受管目录成功后同步丢弃内存记录。 */
  forgetWorktree(worktreeRoot: string): void;
}

export function createWorkerWorktreeHostService(
  options: WorkerWorktreeServiceOptions,
): WorkerWorktreeHostService {
  const git = options.git;
  const now = options.now ?? Date.now;
  const removalGate = options.removalGate;
  const hasTerminalsUnder = options.hasTerminalsUnder;
  const releaseSessionsUnder = options.releaseSessionsUnder;
  const installDependencies = options.installDependencies ?? runOfflineDependencyInstall;
  const isCrossDrive = options.isCrossDrive ?? isCrossDriveDependencyStore;
  const removeWarmSlot =
    options.removeWarmSlot ??
    ((sourceRoot: string, worktreeRoot: string) =>
      git.removeWorktreeDirectory(sourceRoot, worktreeRoot));

  const records = new Map<string, WorkerRecord>();
  const batchBaselines = new Map<string, BatchBaseline>();
  const sourceQueues = new Map<string, Promise<unknown>>();
  const inFlightAcquires = new Map<
    string,
    {
      executionId: string;
      workspaceKey: string;
      work: Promise<WorkerWorktreeAcquireResult>;
    }
  >();
  const inFlightWorktrees = new Map<string, { checkoutRoot: string; worktreeRoot?: string }>();
  const isPreparing = (path: string) =>
    [...inFlightWorktrees.values()].some(
      ({ checkoutRoot, worktreeRoot }) =>
        isSamePath(path, checkoutRoot) ||
        (worktreeRoot !== undefined && isSamePath(path, worktreeRoot)),
    );
  let hydrated = false;
  let hydrating: Promise<void> | null = null;

  function notifyChanged(): void {
    try {
      options.onWorktreesChanged?.();
    } catch (error) {
      log.warn(undefined, "通知 Worker worktree 变更失败", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function recordKey(sessionId: string, agentId: string): string {
    return `${sessionId}\u0000${agentId}`;
  }

  function enqueueBySource<T>(sourceRoot: string, task: () => Promise<T>): Promise<T> {
    const queueKey = normalizeWorkerKeyPath(sourceRoot);
    const previous = sourceQueues.get(queueKey) ?? Promise.resolve();
    const next = previous.then(task, task);
    sourceQueues.set(queueKey, next);
    return next.finally(() => {
      if (sourceQueues.get(queueKey) === next) sourceQueues.delete(queueKey);
    });
  }

  const warmPool = createWorkerWarmPool({
    git,
    now,
    maxPerRepo: options.maxPerRepo ?? WORKER_WORKTREE_MAX_PER_REPO_DEFAULT,
    maxGlobal: options.maxGlobal ?? WORKER_WORKTREE_MAX_GLOBAL_DEFAULT,
    idleTtlMs: options.idleTtlMs ?? WORKER_WORKTREE_IDLE_TTL_MS_DEFAULT,
    ...(removalGate ? { removalGate } : {}),
    ...(hasTerminalsUnder ? { hasTerminalsUnder } : {}),
    ...(releaseSessionsUnder ? { releaseSessionsUnder } : {}),
    removeWarmSlot,
    isPreparing,
    onChanged: notifyChanged,
  });

  async function hydrate(): Promise<void> {
    if (hydrated) return;
    if (hydrating) return await hydrating;
    hydrating = (async () => {
      const discovered = await git.listWorkerSlotDirectories().catch((error: unknown) => {
        log.warn(undefined, "扫描受管目录重建 Warm 槽位失败", {
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      });
      warmPool.hydrateFromEntries(discovered);
      for (const entry of discovered) {
        if (entry.marker.kind !== "active" || removalGate?.isRemoving(entry.worktreeRoot)) continue;
        const { sessionId, agentId, executionId, baselineTreeOid, baselineHead } = entry.marker;
        if (!sessionId || !agentId || !executionId || !baselineTreeOid || !baselineHead) continue;
        if (records.has(recordKey(sessionId, agentId))) continue;
        if ([...records.values()].some((rec) => isSamePath(rec.worktreeRoot, entry.worktreeRoot))) {
          continue;
        }
        const workspacePath = entry.marker.workspacePath ?? entry.sourceRoot;
        const resolvedMain = await git.resolveSource(workspacePath).catch(() => null);
        const checkoutRoot = resolvedMain?.checkoutRoot ?? entry.sourceRoot;
        const relativeCwd =
          entry.marker.relativeCwd !== undefined
            ? entry.marker.relativeCwd
            : relative(checkoutRoot, workspacePath);
        records.set(recordKey(sessionId, agentId), {
          sessionId,
          agentId,
          executionId,
          workspaceKey: entry.marker.workspaceKey,
          workspacePath,
          sourceRoot: entry.sourceRoot,
          checkoutRoot,
          relativeCwd: isAbsolute(relativeCwd) || relativeCwd.startsWith("..") ? "" : relativeCwd,
          worktreeRoot: entry.worktreeRoot,
          bucketDir: entry.bucketDir,
          baselineHead,
          baselineTreeOid,
          dependencyFingerprint: entry.marker.dependencyFingerprint ?? null,
          status: "active",
          operationResults: new Map(),
          warmReused: false,
          lastUsedAt: entry.marker.lastUsedAt,
        });
      }
      hydrated = true;
    })().finally(() => {
      hydrating = null;
    });
    await hydrating;
  }

  function findActiveRecord(input: {
    sessionId: string;
    agentId: string;
    executionId: string;
    workspaceKey?: string;
  }): WorkerRecord | null {
    const record = records.get(recordKey(input.sessionId, input.agentId));
    if (!record || record.status !== "active") return null;
    return isSameWorkerTarget(record, input) ? record : null;
  }

  function cacheOperationResult(record: WorkerRecord, result: WorkerWorktreeMergeResult): void {
    record.operationResults.set(result.operationId, result);
    while (record.operationResults.size > MAX_OPERATION_RESULTS_PER_RECORD) {
      const oldest = record.operationResults.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      record.operationResults.delete(oldest);
    }
  }

  async function releaseWorkerSessions(record: WorkerRecord): Promise<{ busy: string[]; error?: string }> {
    return await releaseWorkerSessionsUnder(
      record.worktreeRoot,
      hasTerminalsUnder,
      releaseSessionsUnder,
    );
  }

  /** 回收为热槽位失败时，把磁盘标记改为 leftover，避免重启把未清理目录复活为活跃 Worker 或热槽位。 */
  async function writeLeftoverMarker(record: WorkerRecord): Promise<void> {
    await git
      .writeSlotMarker(record.worktreeRoot, {
        kind: "leftover",
        workspaceKey: record.workspaceKey,
        sourceRoot: record.sourceRoot,
        lastUsedAt: now(),
      })
      .catch(() => undefined);
  }

  function cleanupBatchBaselines(): void {
    const cutoff = now() - BATCH_BASELINE_TTL_MS;
    for (const [batchId, baseline] of batchBaselines) {
      if (baseline.createdAt < cutoff) batchBaselines.delete(batchId);
    }
  }

  return {
    hydrate,

    async acquire(input) {
      await hydrate();
      cleanupBatchBaselines();
      await warmPool.evict();
      const projectSource = await git.resolveSource(input.workspacePath);
      if (!projectSource) return { ok: false, code: "not-repository" };
      const validated = await resolveValidatedAcquireSource(
        git,
        input.workspacePath,
        projectSource,
        input.cwd,
        options.dataBaseDir,
      );
      if (!validated.ok) return validated;
      const { targetPath, source } = validated;
      const acquireKey = recordKey(input.sessionId, input.agentId);
      const pinned: { checkoutRoot: string; worktreeRoot?: string } = {
        checkoutRoot: source.checkoutRoot,
      };
      let location: { bucketDir: string; worktreeRoot: string } | undefined;
      const slotOwner = { workspaceKey: input.workspaceKey, sourceRoot: source.sourceRoot };
      const rollback = (location: { bucketDir: string; worktreeRoot: string }) =>
        rollbackWorkerWorktree(git, location, { ...slotOwner, lastUsedAt: now() });
      const rejectAcquire = (code: string, detail?: string) =>
        ({ kind: "failure", result: { ok: false, code, ...(detail ? { detail } : {}) } }) as const;
      const admission = enqueueBySource(source.sourceRoot, async () => {
        // 同一执行的 RPC 重试复用在途结果，但不能在源仓队列内等待它完成目录准备。
        const duplicate = inFlightAcquires.get(acquireKey);
        if (
          duplicate?.executionId === input.executionId &&
          duplicate.workspaceKey === input.workspaceKey
        ) {
          return { kind: "duplicate", work: duplicate.work } as const;
        }
        const existing = findActiveRecord(input);
        if (existing) return { kind: "existing", record: existing } as const;
        if (duplicate || records.get(acquireKey)?.status === "active") {
          return rejectAcquire("worker-worktree-in-use");
        }
        if (removalGate?.isRemoving(source.checkoutRoot)) {
          return rejectAcquire("invalid-cwd", "Source checkout is being removed.");
        }
        inFlightAcquires.set(acquireKey, {
          work,
          executionId: input.executionId,
          workspaceKey: input.workspaceKey,
        });
        inFlightWorktrees.set(acquireKey, pinned);

        // 先取样并缓存再分配，让同批后续 Worker 不必等待第一个目录准备完才拿到一致基线。
        const batchKey =
          input.batchId &&
          buildWorkerBatchBaselineKey(
            input.workspaceKey,
            source.sourceRoot,
            source.checkoutRoot,
            input.batchId,
          );
        let baseline = batchKey ? batchBaselines.get(batchKey) : undefined;
        if (!baseline) {
          const sampled = await sampleWorkerDirtyBaseline(git, source.checkoutRoot);
          if (!sampled) return rejectAcquire("head-unavailable");
          baseline = { ...sampled, createdAt: now() };
          if (batchKey) batchBaselines.set(batchKey, baseline);
        }

        let warm = await warmPool.take(input.workspaceKey, source.sourceRoot);
        if (warm) {
          location = warm;
          pinned.worktreeRoot = warm.worktreeRoot;
          try {
            await git.resetWorktreeToWarm(warm.worktreeRoot, source.sourceRoot, baseline.head);
          } catch (error) {
            log.warn(undefined, "Warm 槽位刷新失败，删除该槽位后退回新建受管 worktree", {
              worktreeRoot: warm.worktreeRoot,
              error: error instanceof Error ? error.message : String(error),
            });
            await removeWarmSlot(source.sourceRoot, warm.worktreeRoot);
            warm = undefined;
            location = undefined;
          }
        }
        if (!location) {
          location = await git.allocateLocation(source.sourceRoot);
          pinned.worktreeRoot = location.worktreeRoot;
          const created = await git.createDetachedWorktree(
            source,
            location.worktreeRoot,
            baseline.head,
          );
          if (!created.ok) {
            await rollback(location);
            return rejectAcquire("worktree-create-failed", created.detail);
          }
        }
        return { kind: "allocated", location, baseline, warm } as const;
      });
      const work: Promise<WorkerWorktreeAcquireResult> = admission
        .then(async (allocated): Promise<WorkerWorktreeAcquireResult> => {
          if (allocated.kind === "duplicate") return await allocated.work;
          if (allocated.kind === "failure") return allocated.result;
          if (allocated.kind === "existing") {
            const { record } = allocated;
            return {
              ok: true,
              worktreeRoot: record.worktreeRoot,
              cwd: join(record.worktreeRoot, record.relativeCwd),
              baselineHead: record.baselineHead,
              baselineTreeOid: record.baselineTreeOid,
              carriedCount: 0,
              hasDependencies: await git.hasDependencies(record.worktreeRoot),
              warmReused: record.warmReused,
            };
          }

          // 脏文件带入与离线安装只修改各自目录，继续持有源仓串行锁会把同批 Worker 的耗时相加。
          const {
            location: { worktreeRoot, bucketDir },
            baseline: { head, changes },
            warm,
          } = allocated;
          // 磁盘标记记录真实发起目录，供重启后还原父 checkoutRoot；不持有源仓队列。
          const identity = {
            ...slotOwner,
            sessionId: input.sessionId,
            agentId: input.agentId,
            executionId: input.executionId,
            workspacePath: targetPath,
            baselineHead: head,
            relativeCwd: source.relativeCwd,
            lastUsedAt: now(),
          };
          const { baselineTreeOid, depOutcome } = await prepareWorkerWorktree(
            { git, installDependencies, isCrossDrive },
            { source, bucketDir, worktreeRoot, changes, warm, marker: identity },
          );
          const warmReused = warm !== undefined;
          const record: WorkerRecord = {
            ...identity,
            checkoutRoot: source.checkoutRoot,
            worktreeRoot,
            bucketDir,
            baselineTreeOid,
            dependencyFingerprint: depOutcome.dependencyFingerprint,
            status: "active",
            operationResults: new Map(),
            warmReused,
          };
          records.set(acquireKey, record);
          notifyChanged();
          return {
            ok: true,
            worktreeRoot: record.worktreeRoot,
            cwd: record.relativeCwd
              ? join(record.worktreeRoot, record.relativeCwd)
              : record.worktreeRoot,
            baselineHead: record.baselineHead,
            baselineTreeOid,
            carriedCount: changes.count,
            hasDependencies: depOutcome.hasDependencies,
            dependencyStatus: depOutcome.dependencyStatus,
            ...(depOutcome.dependencyNote ? { dependencyNote: depOutcome.dependencyNote } : {}),
            ...(warmReused ? { warmReused: true } : {}),
          };
        })
        .catch(async (error: unknown): Promise<WorkerWorktreeAcquireResult> => {
          // 目录准备失败仍须排队回滚 Git 元数据；在清理完成前保持父子目录钉住。
          const failed = location;
          if (failed) {
            await enqueueBySource(source.sourceRoot, () => rollback(failed));
            notifyChanged();
          }
          return {
            ok: false,
            code: "carry-failed",
            detail: error instanceof Error ? error.message : String(error),
          };
        })
        .finally(() => {
          if (inFlightAcquires.get(acquireKey)?.work === work) {
            inFlightWorktrees.delete(acquireKey);
            inFlightAcquires.delete(acquireKey);
          }
        });
      return await work;
    },

    async inspect(input) {
      await hydrate();
      const record = findActiveRecord(input);
      if (!record) {
        const prior = records.get(recordKey(input.sessionId, input.agentId));
        if (prior && prior.executionId === input.executionId && prior.status !== "active") {
          return {
            status: prior.status,
            files: [],
            summary: `Worker worktree already ${prior.status}.`,
          };
        }
        return { status: "missing", files: [], summary: "Worker worktree record not found." };
      }
      if (await git.isRemovalLeftover(record.worktreeRoot)) {
        record.status = "discarded";
        warmPool.forget(record.worktreeRoot);
        return { status: "missing", files: [], summary: "Worker worktree directory is missing." };
      }
      try {
        const currentTreeOid = await git.computeTreeOid(record.worktreeRoot);
        if (currentTreeOid === record.baselineTreeOid) {
          return { status: "clean", files: [], summary: "No net changes." };
        }
        const { files, patch } = await git.listNetChanges(
          record.worktreeRoot,
          record.baselineTreeOid,
          currentTreeOid,
          {
            ...(input.includePatch ? { includePatch: true } : {}),
            ...(input.maxBytes ? { maxBytes: input.maxBytes } : {}),
          },
        );
        return {
          status: "has_changes",
          files,
          summary: summarizeWorkerFiles(files),
          ...(patch !== undefined ? { patch } : {}),
        };
      } catch (error) {
        return {
          status: "missing",
          files: [],
          summary: `Worker worktree could not be read: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },

    async merge(input) {
      await hydrate();
      const record = records.get(recordKey(input.sessionId, input.agentId));
      if (!record || !isSameWorkerTarget(record, input)) {
        return {
          status: "failed",
          operationId: input.operationId,
          code: "worker-worktree-missing",
        };
      }
      return await enqueueBySource(record.sourceRoot, async () => {
        // 幂等缓存只存已确定生效的 merged / conflict 结果；busy / 环境瞬时失败不缓存，允许同 operationId 重试。
        const cached = record.operationResults.get(input.operationId);
        if (cached) return cached;
        if (record.status !== "active") {
          return {
            status: "failed",
            operationId: input.operationId,
            code: "worker-worktree-closed",
            detail: `Worker worktree is already ${record.status}.`,
          };
        }
        const leasedHere = !removalGate || removalGate.acquire(record.worktreeRoot);
        if (!leasedHere) {
          return {
            status: "failed",
            operationId: input.operationId,
            code: "worktree-removing",
            detail: "Worktree is being removed or leased by another operation.",
          };
        }
        try {
          // 合入成功后槽位会立即重置复用；先卸载并等待本 Worker 驻留会话/子进程退出，避免重置时仍有进程写盘。
          const released = await releaseWorkerSessions(record);
          if (released.busy.length > 0) {
            return {
              status: "failed",
              operationId: input.operationId,
              code: "worker-busy",
              detail: released.error ?? "Worker processes are still running in the worktree.",
            };
          }
          const currentTreeOid = await git.computeTreeOid(record.worktreeRoot);
          if (currentTreeOid === record.baselineTreeOid) {
            const cleaned = await warmPool.putFromActive(record, record.worktreeRoot);
            if (!cleaned) await writeLeftoverMarker(record);
            record.status = "merged";
            const zero: WorkerWorktreeMergeResult = {
              status: "merged",
              operationId: input.operationId,
              appliedFiles: [],
              cleaned,
            };
            cacheOperationResult(record, zero);
            return zero;
          }
          const outcome = await git.mergeIntoMain(
            {
              checkoutRoot: record.checkoutRoot,
              sourceRoot: record.sourceRoot,
              relativeCwd: record.relativeCwd,
            },
            {
              baselineTreeOid: record.baselineTreeOid,
              workerTreeOid: currentTreeOid,
              ...(input.commitMode ? { commitMode: input.commitMode } : {}),
              ...(input.commitMessage ? { commitMessage: input.commitMessage } : {}),
            },
          );
          if (outcome.status === "merged") {
            const cleaned = await warmPool.putFromActive(record, record.worktreeRoot);
            if (!cleaned) await writeLeftoverMarker(record);
            record.status = "merged";
            const merged: WorkerWorktreeMergeResult = {
              status: "merged",
              operationId: input.operationId,
              appliedFiles: outcome.appliedFiles,
              ...(outcome.commitSha ? { commitSha: outcome.commitSha } : {}),
              cleaned,
            };
            cacheOperationResult(record, merged);
            return merged;
          }
          if (outcome.status === "conflict") {
            record.lastUsedAt = now();
            const { nextBudget, reworkRoundsUsed, autoReworkAvailable } =
              computeNextWorkerConflictBudget(
                record.conflictBudget,
                outcome.mainTreeOid,
                outcome.conflicts.map((item) => item.path),
                input.userAuthorizedRework,
              );
            record.conflictBudget = nextBudget;
            const conflict: WorkerWorktreeMergeResult = {
              status: "conflict",
              operationId: input.operationId,
              conflicts: outcome.conflicts satisfies WorkerWorktreeConflict[],
              autoReworkAvailable,
              requiresUserDecision: !autoReworkAvailable,
              reworkRoundsUsed,
            };
            cacheOperationResult(record, conflict);
            return conflict;
          }
          return {
            status: "failed",
            operationId: input.operationId,
            code: outcome.code,
            ...(outcome.detail ? { detail: outcome.detail } : {}),
            ...(outcome.unrecoveredPaths ? { unrecoveredPaths: outcome.unrecoveredPaths } : {}),
          };
        } finally {
          if (removalGate) removalGate.release(record.worktreeRoot);
        }
      });
    },

    async discard(input) {
      await hydrate();
      const record = records.get(recordKey(input.sessionId, input.agentId));
      if (!record || !isSameWorkerTarget(record, input) || record.status !== "active") {
        return { status: "already_absent" as const };
      }
      return await enqueueBySource(record.sourceRoot, async () => {
        if (record.status !== "active") {
          return { status: "already_absent" as const };
        }
        if (removalGate && !removalGate.acquire(record.worktreeRoot)) {
          return { status: "busy" as const, detail: "removing" };
        }
        try {
          const released = await releaseWorkerSessions(record);
          if (released.busy.length > 0) {
            return {
              status: "busy" as const,
              ...(released.error ? { detail: released.error } : {}),
            };
          }
          const cleaned = await warmPool.putFromActive(record, record.worktreeRoot);
          if (cleaned) {
            record.status = "discarded";
            return { status: "discarded" as const };
          }
          // 重置失败（多为 Windows 文件锁）：尝试直接移除受管目录；仍失败则退出热池并标 leftover，交延迟/手动清理。
          try {
            await removeWarmSlot(record.sourceRoot, record.worktreeRoot);
            warmPool.forget(record.worktreeRoot);
            record.status = "discarded";
            notifyChanged();
            return { status: "discarded" as const };
          } catch (error) {
            warmPool.forget(record.worktreeRoot);
            record.status = "discarded";
            await writeLeftoverMarker(record);
            notifyChanged();
            return {
              status: "removal_leftover" as const,
              detail: error instanceof Error ? error.message : String(error),
            };
          }
        } finally {
          removalGate?.release(record.worktreeRoot);
        }
      });
    },

    listWarmSlots() {
      return warmPool.list();
    },

    async listSlotMetadata() {
      await hydrate();
      const map = new Map<string, ManagedWorktreeWorkerSlot>();
      warmPool.appendMetadata(map);
      for (const record of records.values()) {
        if (record.status !== "active") continue;
        map.set(record.worktreeRoot, {
          kind: "active",
          workspaceKey: record.workspaceKey,
          pinned: true,
          lastUsedAt: record.lastUsedAt,
          hasDependencies: await git.hasDependencies(record.worktreeRoot).catch(() => false),
        });
      }
      return map;
    },

    isWorktreePinned(worktreeRoot) {
      if (isPreparing(worktreeRoot)) return true;
      for (const record of records.values()) {
        // 除保护子 Worker 自身的 worktreeRoot 外，还必须保护其绑定的父任务级 checkoutRoot，
        // 防止子 Worker 尚未合入/丢弃前父任务级 worktree 被设置页误删。
        if (
          record.status === "active" &&
          (isSamePath(record.worktreeRoot, worktreeRoot) ||
            isSamePath(record.checkoutRoot, worktreeRoot))
        ) {
          return true;
        }
      }
      return warmPool.isPinned(worktreeRoot);
    },

    forgetWorktree(worktreeRoot) {
      let changed = warmPool.forget(worktreeRoot);
      for (const record of records.values()) {
        if (record.status === "active" && isSamePath(record.worktreeRoot, worktreeRoot)) {
          record.status = "discarded";
          changed = true;
        }
      }
      if (changed) notifyChanged();
    },
  };
}

/** 供测试与启动前校验：确认目录真实存在（不跟随已删除槽位）。 */
export async function isExistingManagedDirectory(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null);
  const real = await realpath(path).catch(() => null);
  return Boolean(info?.isDirectory() && real);
}
