import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CLAUDE_MEM_LEAN_DEFAULTS,
  CLAUDE_MEM_UPDATE_CHECK_TTL_MS,
  evaluateClaudeMemPluginUpdate,
  type ClaudeMemPluginUpdateCheckResult,
  type ClaudeMemStatus,
  type ClaudeMemStorageMaintenanceResult,
} from "@zcode/shared";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import {
  ClaudeMemServiceError,
  asRecord,
  cleanupStaleClaudeMemPluginDirs,
  executePluginUpgradeFlow,
  extractErrorMessage,
  fetchLatestClaudeMemVersion,
  readInstalledClaudeMemVersion,
  runBunInstallCommand,
  waitForProcessExit,
  type ClaudeMemCommandRunner,
} from "./claudeMemCommandRuntime.js";
import { extractClaudeMemRawSettingsSummary, parseBooleanSetting } from "./claudeMemConfig.js";
import { pruneClaudeMemDatabase } from "./claudeMemSqlite.js";

const DEFAULT_UPDATE_CHECK_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS = 30_000;
const UPDATE_STATE_FILENAME = "update-state.json";

export interface ClaudeMemCachedPluginUpdate {
  readonly checkedAtMs: number;
  readonly checkedAt: string;
  readonly latestVersion?: string;
  readonly error?: string;
}

export interface ClaudeMemPluginUpdateControllerDeps {
  readonly managedPluginDir: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly resolveCommandEnv: () => Promise<NodeJS.ProcessEnv>;
  readonly fetchImpl: typeof fetch | undefined;
  readonly runner: ClaudeMemCommandRunner;
  readonly now: () => number;
  readonly timeoutMs: number;
  readonly npmRegistryUrl?: string;
  readonly resolveLatestPluginVersion?: () => Promise<string>;
  readonly updateCheckCacheTtlMs?: number;
  readonly autoUpdateIntervalMs?: number;
  readonly autoUpdateInitialDelayMs?: number;
  readonly setTimer?: (run: () => void, ms: number) => () => void;
  readonly pluginInstaller?: (input: {
    readonly bunPath: string;
    readonly managedPluginDir: string;
    readonly runner: ClaudeMemCommandRunner;
  }) => Promise<void> | void;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly detectPlugin: () => Promise<{ readonly installed: boolean; readonly path?: string }>;
  readonly readSettingsRaw: () => Promise<Record<string, unknown> | null>;
  readonly resolveWorkerState: (rawSettings: Record<string, unknown> | null) => Promise<{
    readonly pid: number | null;
    readonly healthy: boolean;
    readonly version?: string;
  }>;
  readonly ensureBunPath: () => Promise<string>;
  readonly stopWorker: () => Promise<void>;
  readonly startWorker: () => Promise<void>;
  readonly cleanLegacySettingsIfNeeded: (
    rawSettings: Record<string, unknown> | null,
  ) => Promise<void>;
  readonly getStatus: () => Promise<ClaudeMemStatus>;
  readonly onWarn: (message: string, meta?: Record<string, unknown>) => void;
  readonly onInfo: (message: string, meta?: Record<string, unknown>) => void;
}

/** 托管 `claude-mem` 插件版本检查、单飞原子升级与受控后台自动更新调度器。 */
export class ClaudeMemPluginUpdateController {
  readonly #deps: ClaudeMemPluginUpdateControllerDeps;
  #pluginUpgradeFlight: Promise<ClaudeMemStatus> | undefined;
  #maintenanceFlight: Promise<ClaudeMemStorageMaintenanceResult> | undefined;
  #cachedUpdateCheck: ClaudeMemCachedPluginUpdate | undefined;
  #cancelAutoUpdateTimer: (() => void) | undefined;
  #disposed = false;

  constructor(deps: ClaudeMemPluginUpdateControllerDeps) {
    this.#deps = deps;
  }

  getCachedUpdate(): ClaudeMemCachedPluginUpdate | undefined {
    return this.#cachedUpdateCheck;
  }

  async checkPluginUpdate(options?: {
    readonly force?: boolean;
  }): Promise<ClaudeMemPluginUpdateCheckResult> {
    const [plugin, rawSettings] = await Promise.all([
      this.#deps.detectPlugin(),
      this.#deps.readSettingsRaw(),
    ]);
    const workerState = await this.#deps.resolveWorkerState(rawSettings);
    const currentVersion =
      (await readInstalledClaudeMemVersion(plugin.path)) ?? workerState.version;
    const cacheTtlMs = this.#deps.updateCheckCacheTtlMs ?? DEFAULT_UPDATE_CHECK_CACHE_TTL_MS;
    const nowMs = this.#deps.now();
    const cached = this.#cachedUpdateCheck;
    if (!options?.force && cached && nowMs - cached.checkedAtMs < cacheTtlMs) {
      const evalResult = evaluateClaudeMemPluginUpdate(currentVersion, cached.latestVersion);
      return {
        ...(currentVersion ? { currentVersion } : {}),
        ...(cached.latestVersion ? { latestVersion: cached.latestVersion } : {}),
        ...evalResult,
        checkedAt: cached.checkedAt,
        ...(cached.error ? { error: cached.error } : {}),
      };
    }
    const checkedAt = new Date(nowMs).toISOString();
    try {
      const latestVersion = this.#deps.resolveLatestPluginVersion
        ? await this.#deps.resolveLatestPluginVersion()
        : await fetchLatestClaudeMemVersion({
            fetchImpl: this.#deps.fetchImpl,
            registryUrl: this.#deps.npmRegistryUrl,
          });
      this.#cachedUpdateCheck = { checkedAtMs: nowMs, checkedAt, latestVersion };
      const evalResult = evaluateClaudeMemPluginUpdate(currentVersion, latestVersion);
      return {
        ...(currentVersion ? { currentVersion } : {}),
        latestVersion,
        ...evalResult,
        checkedAt,
      };
    } catch (error) {
      const message = extractErrorMessage(error);
      this.#cachedUpdateCheck = { checkedAtMs: nowMs, checkedAt, error: message };
      return {
        ...(currentVersion ? { currentVersion } : {}),
        updateAvailable: false,
        isMajorUpgrade: false,
        canAutoUpdate: false,
        checkedAt,
        error: message,
      };
    }
  }

  async upgradePlugin(): Promise<ClaudeMemStatus> {
    if (this.#pluginUpgradeFlight) return await this.#pluginUpgradeFlight;
    const flight = this.#performPluginUpgrade().finally(() => {
      if (this.#pluginUpgradeFlight === flight) this.#pluginUpgradeFlight = undefined;
    });
    this.#pluginUpgradeFlight = flight;
    return await flight;
  }

  async #performPluginUpgrade(): Promise<ClaudeMemStatus> {
    const bunPath = await this.#deps.ensureBunPath();
    const rawSettings = await this.#deps.readSettingsRaw();
    const workerState = await this.#deps.resolveWorkerState(rawSettings);
    const workerWasRunning =
      workerState.healthy ||
      (workerState.pid !== null && this.#deps.isProcessAlive(workerState.pid));
    const shouldRestoreWorker = Boolean(
      rawSettings && rawSettings.enabled !== false && workerWasRunning,
    );
    const upgraded = await executePluginUpgradeFlow({
      bunPath,
      managedPluginDir: this.#deps.managedPluginDir,
      dbPath: this.#deps.dbPath,
      dataDir: this.#deps.dataDir,
      env: await this.#deps.resolveCommandEnv(),
      timeoutMs: this.#deps.timeoutMs,
      workerWasRunning,
      workerPid: workerState.pid,
      shouldRestoreWorker,
      runner: this.#deps.runner,
      pluginInstaller: this.#deps.pluginInstaller,
      isProcessAlive: this.#deps.isProcessAlive,
      sleep: this.#deps.sleep,
      now: this.#deps.now,
      stopWorker: this.#deps.stopWorker,
      startWorker: this.#deps.startWorker,
      onBackupFailed: (error) => {
        this.#deps.onWarn("failed to backup claude-mem database before plugin upgrade", {
          errorMessage: extractErrorMessage(error),
        });
      },
      onRestoreFailed: (error) => {
        this.#deps.onWarn("failed to restore claude-mem worker after plugin upgrade error", {
          errorMessage: extractErrorMessage(error),
        });
      },
    });
    await this.#deps.cleanLegacySettingsIfNeeded(rawSettings);
    if (shouldRestoreWorker || (rawSettings && rawSettings.enabled !== false)) {
      await this.#deps.startWorker();
    }
    const nowMs = this.#deps.now();
    this.#cachedUpdateCheck = upgraded.pluginVersion
      ? {
          checkedAtMs: nowMs,
          checkedAt: new Date(nowMs).toISOString(),
          latestVersion: upgraded.pluginVersion,
        }
      : undefined;
    this.#deps.onInfo("claude-mem plugin upgraded", {
      pluginVersion: upgraded.pluginVersion,
      pluginPath: upgraded.pluginPath,
    });
    return await this.#deps.getStatus();
  }

  async runAutoUpdateCheckIfDue(): Promise<boolean> {
    if (this.#disposed) return false;
    const rawSettings = await this.#deps.readSettingsRaw();
    if (!rawSettings || rawSettings.enabled === false) return false;
    const autoUpdateEnabled =
      parseBooleanSetting(rawSettings.autoUpdateEnabled) ??
      CLAUDE_MEM_LEAN_DEFAULTS.autoUpdateEnabled;
    if (!autoUpdateEnabled) return false;
    const intervalMs = this.#deps.autoUpdateIntervalMs ?? CLAUDE_MEM_UPDATE_CHECK_TTL_MS;
    const nowMs = this.#deps.now();
    const statePath = join(this.#deps.dataDir, UPDATE_STATE_FILENAME);
    const state = await this.#readUpdateState(statePath);
    if (state?.lastAutoCheckAt !== undefined && nowMs - state.lastAutoCheckAt < intervalMs) {
      return false;
    }
    await this.#writeUpdateState(statePath, { ...state, lastAutoCheckAt: nowMs });
    const check = await this.checkPluginUpdate({ force: true });
    if (!check.updateAvailable || !check.canAutoUpdate) return false;
    try {
      await this.upgradePlugin();
      return true;
    } catch (error) {
      this.#deps.onWarn("claude-mem background auto-update failed", {
        errorMessage: extractErrorMessage(error),
      });
      return false;
    }
  }

  /**
   * 独占安全执行空间裁剪（保留天数 + 单项目上限 + 过期 tool_uses）或按项目清空，
   * 有实际删除、空闲页达标或 `forceVacuum` 时自动执行 `VACUUM` 真实缩小磁盘文件。
   */
  async pruneStorage(options?: {
    readonly forceVacuum?: boolean;
    readonly project?: string;
  }): Promise<ClaudeMemStorageMaintenanceResult> {
    if (this.#maintenanceFlight) return await this.#maintenanceFlight;
    const flight = this.#performPruneStorage(options).finally(() => {
      if (this.#maintenanceFlight === flight) this.#maintenanceFlight = undefined;
    });
    this.#maintenanceFlight = flight;
    return await flight;
  }

  async #performPruneStorage(options?: {
    readonly forceVacuum?: boolean;
    readonly project?: string;
  }): Promise<ClaudeMemStorageMaintenanceResult> {
    const rawSettings = await this.#deps.readSettingsRaw();
    const summary = extractClaudeMemRawSettingsSummary(rawSettings);
    const workerState = await this.#deps.resolveWorkerState(rawSettings);
    const workerWasRunning =
      workerState.healthy ||
      (workerState.pid !== null && this.#deps.isProcessAlive(workerState.pid));
    const shouldRestoreWorker = Boolean(
      rawSettings && rawSettings.enabled !== false && workerWasRunning,
    );
    if (workerWasRunning) {
      await this.#deps.stopWorker();
      if (workerState.pid !== null) {
        await waitForProcessExit(workerState.pid, {
          isProcessAlive: this.#deps.isProcessAlive,
          sleep: this.#deps.sleep,
          now: this.#deps.now,
        });
      }
    }
    try {
      const result = await pruneClaudeMemDatabase(this.#deps.dbPath, {
        observationRetentionDays: summary.observationRetentionDays,
        maxObservationsPerProject: summary.maxObservationsPerProject,
        toolUsesRetentionDays: summary.toolUsesRetentionDays,
        ...(options?.project ? { project: options.project } : {}),
        forceVacuum: options?.forceVacuum === true,
        nowMs: this.#deps.now(),
      });
      this.#deps.onInfo("claude-mem storage maintenance completed", { ...result });
      return result;
    } finally {
      if (shouldRestoreWorker) {
        try {
          await this.#deps.startWorker();
        } catch (error) {
          this.#deps.onWarn("failed to restore claude-mem worker after storage maintenance", {
            errorMessage: extractErrorMessage(error),
          });
        }
      }
    }
  }

  async runStorageMaintenanceIfDue(): Promise<boolean> {
    if (this.#disposed) return false;
    const rawSettings = await this.#deps.readSettingsRaw();
    if (!rawSettings || rawSettings.enabled === false) return false;
    const intervalMs = this.#deps.autoUpdateIntervalMs ?? CLAUDE_MEM_UPDATE_CHECK_TTL_MS;
    const nowMs = this.#deps.now();
    const statePath = join(this.#deps.dataDir, UPDATE_STATE_FILENAME);
    const state = await this.#readUpdateState(statePath);
    if (state?.lastPruneAt !== undefined && nowMs - state.lastPruneAt < intervalMs) {
      return false;
    }
    await this.#writeUpdateState(statePath, { ...state, lastPruneAt: nowMs });
    try {
      const result = await this.pruneStorage({ forceVacuum: false });
      return result.deletedObservations > 0 || result.deletedToolUses > 0 || result.vacuumed;
    } catch (error) {
      this.#deps.onWarn("claude-mem background storage maintenance failed", {
        errorMessage: extractErrorMessage(error),
      });
      return false;
    }
  }

  startAutoUpdateScheduler(): () => void {
    if (this.#disposed) return () => undefined;
    void cleanupStaleClaudeMemPluginDirs(this.#deps.managedPluginDir).catch(() => undefined);
    const schedule =
      this.#deps.setTimer ??
      ((run: () => void, ms: number) => {
        const timer = setTimeout(run, ms);
        timer.unref?.();
        return () => clearTimeout(timer);
      });
    const intervalMs = this.#deps.autoUpdateIntervalMs ?? CLAUDE_MEM_UPDATE_CHECK_TTL_MS;
    const initialDelayMs =
      this.#deps.autoUpdateInitialDelayMs ?? DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS;
    const scheduleNext = (delayMs: number) => {
      if (this.#disposed) return;
      this.#cancelAutoUpdateTimer?.();
      this.#cancelAutoUpdateTimer = schedule(() => {
        this.#cancelAutoUpdateTimer = undefined;
        if (this.#disposed) return;
        void this.runAutoUpdateCheckIfDue()
          .catch(() => undefined)
          .then(() => this.runStorageMaintenanceIfDue().catch(() => undefined))
          .finally(() => {
            if (!this.#disposed) scheduleNext(intervalMs);
          });
      }, delayMs);
    };
    scheduleNext(initialDelayMs);
    return () => this.dispose();
  }

  dispose(): void {
    this.#disposed = true;
    this.#cancelAutoUpdateTimer?.();
    this.#cancelAutoUpdateTimer = undefined;
  }

  async #readUpdateState(
    path: string,
  ): Promise<{ readonly lastAutoCheckAt?: number; readonly lastPruneAt?: number } | null> {
    try {
      const parsed = asRecord(JSON.parse(await readFile(path, "utf8")));
      const lastAutoCheckAt =
        typeof parsed?.lastAutoCheckAt === "number" && Number.isFinite(parsed.lastAutoCheckAt)
          ? parsed.lastAutoCheckAt
          : undefined;
      const lastPruneAt =
        typeof parsed?.lastPruneAt === "number" && Number.isFinite(parsed.lastPruneAt)
          ? parsed.lastPruneAt
          : undefined;
      return lastAutoCheckAt !== undefined || lastPruneAt !== undefined
        ? {
            ...(lastAutoCheckAt !== undefined ? { lastAutoCheckAt } : {}),
            ...(lastPruneAt !== undefined ? { lastPruneAt } : {}),
          }
        : null;
    } catch {
      return null;
    }
  }

  async #writeUpdateState(
    path: string,
    state: { readonly lastAutoCheckAt?: number; readonly lastPruneAt?: number },
  ): Promise<void> {
    try {
      await mkdir(dirname(path), { recursive: true });
      await atomicWritePrivateTextFile(path, `${JSON.stringify(state)}\n`);
    } catch {
      // ignore non-fatal throttle persistence error
    }
  }
}

export async function ensureClaudeMemBunInstalled(input: {
  readonly detectBun: () => Promise<{ readonly installed: boolean; readonly path?: string }>;
  readonly bunInstaller?: () => Promise<void> | void;
  readonly runner: ClaudeMemCommandRunner;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}): Promise<void> {
  if ((await input.detectBun()).installed) return;
  if (input.bunInstaller) {
    await input.bunInstaller();
  } else {
    await runBunInstallCommand(input.runner, {
      platform: process.platform,
      env: input.env,
      timeoutMs: input.timeoutMs,
    });
  }
  if (!(await input.detectBun()).installed) {
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_BUN_INSTALL_FAILED",
      "bun installation completed but the bun binary could not be located.",
    );
  }
}

export async function installManagedClaudeMemPlugin(input: {
  readonly detectPlugin: () => Promise<{ readonly installed: boolean; readonly path?: string }>;
  readonly detectBun: () => Promise<{ readonly installed: boolean; readonly path?: string }>;
  readonly managedPluginDir: string;
  readonly pluginInstaller?: (params: {
    readonly bunPath: string;
    readonly managedPluginDir: string;
    readonly runner: ClaudeMemCommandRunner;
  }) => Promise<void> | void;
  readonly runner: ClaudeMemCommandRunner;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}): Promise<void> {
  if ((await input.detectPlugin()).installed) return;
  const bun = await input.detectBun();
  if (!bun.installed || !bun.path) {
    throw new ClaudeMemServiceError("CLAUDE_MEM_BUN_MISSING", "bun is not installed.");
  }
  await mkdir(input.managedPluginDir, { recursive: true });
  if (input.pluginInstaller) {
    await input.pluginInstaller({
      bunPath: bun.path,
      managedPluginDir: input.managedPluginDir,
      runner: input.runner,
    });
  } else {
    const result = await input.runner.run(bun.path, ["add", "claude-mem@latest", "--production"], {
      cwd: input.managedPluginDir,
      env: input.env,
      timeoutMs: input.timeoutMs,
    });
    if (result.exitCode !== 0) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_PLUGIN_INSTALL_FAILED",
        `claude-mem plugin installation failed with exit code ${result.exitCode}.`,
      );
    }
  }
  if (!(await input.detectPlugin()).installed) {
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_PLUGIN_INSTALL_FAILED",
      "claude-mem installation completed but the plugin could not be located.",
    );
  }
}
