import type {
  DependencyManagerKind,
  WorkerWorktreeCarriedChanges,
  WorkerWorktreeGitOps,
  WorkerWorktreeSlotMarker,
  WorkerWorktreeSource,
} from "#src/git/managed-worktree/index.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  ensureWorkerSlotDependencies,
  type WorkerWorktreeDependencyInstaller,
} from "./worker-worktree-warm-pool.js";

const log = createServiceLogger("worker-worktree");

/** 调用方持有源仓队列；无法回收的目录交给现有 Settings 残留清理流程。 */
export async function rollbackWorkerWorktree(
  git: WorkerWorktreeGitOps,
  location: { bucketDir: string; worktreeRoot: string },
  marker: Pick<WorkerWorktreeSlotMarker, "workspaceKey" | "sourceRoot" | "lastUsedAt">,
): Promise<void> {
  try {
    await git.rollbackCreate(marker.sourceRoot, location.bucketDir, location.worktreeRoot);
  } catch (error) {
    log.warn(undefined, "Worker worktree 创建回滚失败", {
      worktreeRoot: location.worktreeRoot,
      error: error instanceof Error ? error.message : String(error),
    });
    await git
      .writeSlotMarker(location.worktreeRoot, { ...marker, kind: "leftover" })
      .catch(() => undefined);
  }
}

interface WorkerWorktreePreparation {
  source: WorkerWorktreeSource;
  bucketDir: string;
  worktreeRoot: string;
  changes: WorkerWorktreeCarriedChanges;
  warm?: { dependencyFingerprint: string | null; hasDependencies: boolean };
  marker: Omit<WorkerWorktreeSlotMarker, "kind" | "baselineTreeOid" | "dependencyFingerprint">;
}

/** 此阶段只操作已独占的目录，不取得源仓队列，也不发布活跃 Worker 记录。 */
export async function prepareWorkerWorktree(
  {
    git,
    installDependencies,
    isCrossDrive,
  }: {
    git: WorkerWorktreeGitOps;
    installDependencies: WorkerWorktreeDependencyInstaller;
    isCrossDrive: (worktreeRoot: string, manager: DependencyManagerKind) => boolean;
  },
  { source, bucketDir, worktreeRoot, changes, warm, marker }: WorkerWorktreePreparation,
) {
  const sourceDependencyState = await git.computeDependencyState(source.checkoutRoot);
  await git.applyDirtyChanges(source.checkoutRoot, bucketDir, worktreeRoot, changes);
  await git.copyIncludedFiles(source.sourceRoot, worktreeRoot);
  const depOutcome = await ensureWorkerSlotDependencies({
    git,
    installDependencies,
    isCrossDrive,
    worktreeRoot,
    warmReused: warm !== undefined,
    previousFingerprint: warm?.dependencyFingerprint ?? null,
    previousInstalled: warm?.hasDependencies ?? false,
    sourceFingerprint: sourceDependencyState.fingerprint,
    sourceManager: sourceDependencyState.manager,
    worktreeFingerprint: (await git.computeDependencyState(worktreeRoot)).fingerprint,
  });
  const baselineTreeOid = await git.computeTreeOid(worktreeRoot);
  await git.writeSlotMarker(worktreeRoot, {
    ...marker,
    kind: "active",
    baselineTreeOid,
    dependencyFingerprint: depOutcome.dependencyFingerprint,
  });
  return { baselineTreeOid, depOutcome };
}
