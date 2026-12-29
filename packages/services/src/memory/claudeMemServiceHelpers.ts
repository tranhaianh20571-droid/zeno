import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  CLAUDE_MEM_LEAN_DEFAULTS,
  type ClaudeMemDiagnosticCheck,
  type ClaudeMemDiagnosticsResult,
  type ClaudeMemMeaningSearchStatus,
  type ClaudeMemStatus,
} from "@zcode/shared";
import {
  ClaudeMemServiceError,
  asRecord,
  executeBunUpgradeFlow,
  extractErrorMessage,
  isProcessAlive,
  sleepMs,
  type ClaudeMemCommandRunner,
} from "./claudeMemCommandRuntime.js";
import { runClaudeMemDiagnostics, type ClaudeMemDiagnosticsDeps } from "./claudeMemWorkerData.js";
import { buildClaudeMemSettings, hasLegacyChromaKeys } from "./claudeMemConfig.js";
import type {
  ClaudeMemPluginUpdateControllerDeps,
  ClaudeMemWorkerClient,
} from "./claudeMemWorkerClient.js";
import type { ClaudeMemServiceOptions } from "./memory.js";

export const DEFAULT_CLAUDE_MEM_INSTALL_TIMEOUT_MS = 120_000;

export function buildClaudeMemUpdateControllerDeps(input: {
  readonly managedPluginDir: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly defaultWorkerPort: number;
  readonly options: ClaudeMemServiceOptions;
  readonly networkFetch: typeof fetch | undefined;
  readonly runner: ClaudeMemCommandRunner;
  readonly now: () => number;
  readonly workerClient: ClaudeMemWorkerClient;
  readonly resolveCommandEnv: () => Promise<NodeJS.ProcessEnv>;
  readonly detectPlugin: () => Promise<{ readonly installed: boolean; readonly path?: string }>;
  readonly detectBun: () => Promise<{ readonly installed: boolean; readonly path?: string }>;
  readonly ensureBunInstalled: () => Promise<void>;
  readonly readSettingsRaw: () => Promise<Record<string, unknown> | null>;
  readonly writeSettings: (settings: Record<string, unknown>) => Promise<void>;
  readonly stopWorker: () => Promise<void>;
  readonly startWorker: () => Promise<void>;
  readonly getStatus: () => Promise<ClaudeMemStatus>;
  readonly onWarn: (message: string, meta?: Record<string, unknown>) => void;
  readonly onInfo: (message: string, meta?: Record<string, unknown>) => void;
}): ClaudeMemPluginUpdateControllerDeps {
  return {
    managedPluginDir: input.managedPluginDir,
    dataDir: input.dataDir,
    dbPath: input.dbPath,
    resolveCommandEnv: input.resolveCommandEnv,
    fetchImpl: input.networkFetch,
    runner: input.runner,
    now: input.now,
    timeoutMs: input.options.installTimeoutMs ?? DEFAULT_CLAUDE_MEM_INSTALL_TIMEOUT_MS,
    npmRegistryUrl: input.options.npmRegistryUrl,
    resolveLatestPluginVersion: input.options.resolveLatestPluginVersion,
    updateCheckCacheTtlMs: input.options.updateCheckCacheTtlMs,
    autoUpdateIntervalMs: input.options.autoUpdateIntervalMs,
    autoUpdateInitialDelayMs: input.options.autoUpdateInitialDelayMs,
    setTimer: input.options.setTimer,
    pluginInstaller: input.options.pluginInstaller,
    isProcessAlive: input.options.isProcessAlive ?? isProcessAlive,
    sleep: input.options.sleep ?? sleepMs,
    detectPlugin: input.detectPlugin,
    readSettingsRaw: input.readSettingsRaw,
    resolveWorkerState: async (rawSettings) => {
      const endpoint = await input.workerClient.resolveEndpoint(rawSettings, false);
      const health = await input.workerClient.probeHealth(endpoint);
      return {
        pid: endpoint.pid,
        healthy: health.healthy,
        ...(health.version ? { version: health.version } : {}),
      };
    },
    ensureBunPath: async () => {
      await input.ensureBunInstalled();
      const bun = await input.detectBun();
      if (!bun.installed || !bun.path) {
        throw new ClaudeMemServiceError("CLAUDE_MEM_BUN_MISSING", "bun is not installed.");
      }
      return bun.path;
    },
    stopWorker: input.stopWorker,
    startWorker: input.startWorker,
    cleanLegacySettingsIfNeeded: async (rawSettings) => {
      if (!hasLegacyChromaKeys(rawSettings) || !rawSettings) return;
      try {
        const cleaned = buildClaudeMemSettings({
          defaultWorkerPort: input.defaultWorkerPort,
          dataDir: input.dataDir,
          existing: rawSettings,
          resolved: undefined,
          settingsInput: { enabled: rawSettings.enabled !== false },
        });
        await input.writeSettings(cleaned);
      } catch (error) {
        input.onWarn("failed to strip legacy chroma keys after plugin upgrade", {
          errorMessage: extractErrorMessage(error),
        });
      }
    },
    getStatus: input.getStatus,
    onWarn: input.onWarn,
    onInfo: input.onInfo,
  };
}

export async function performClaudeMemBunUpgrade(input: {
  readonly options: ClaudeMemServiceOptions;
  readonly managedBunDir: string;
  readonly networkFetch: typeof fetch | undefined;
  readonly platform: NodeJS.Platform;
  readonly runner: ClaudeMemCommandRunner;
  readonly now: () => number;
  readonly workerClient: ClaudeMemWorkerClient;
  readonly resolveCommandEnv: () => Promise<NodeJS.ProcessEnv>;
  readonly detectBun: () => Promise<{ readonly installed: boolean; readonly path?: string }>;
  readonly detectBunVersion: (bunPath: string | undefined) => Promise<string | undefined>;
  readonly ensureBunInstalled: () => Promise<void>;
  readonly readSettingsRaw: () => Promise<Record<string, unknown> | null>;
  readonly stopWorker: () => Promise<void>;
  readonly startWorker: () => Promise<void>;
  readonly getStatus: () => Promise<ClaudeMemStatus>;
  readonly onWarn: (message: string, meta?: Record<string, unknown>) => void;
  readonly onInfo: (message: string, meta?: Record<string, unknown>) => void;
}): Promise<ClaudeMemStatus> {
  const detected = await input.detectBun();
  const useManagedDownload =
    Boolean(input.options.bunReleaseBaseUrl) || !input.options.bunBinary?.trim();
  if (!useManagedDownload && (!detected.installed || !detected.path)) {
    await input.ensureBunInstalled();
    return await input.getStatus();
  }
  const previousVersion = detected.path ? await input.detectBunVersion(detected.path) : undefined;
  const rawSettings = await input.readSettingsRaw();
  const endpoint = await input.workerClient.resolveEndpoint(rawSettings, false);
  const health = await input.workerClient.probeHealth(endpoint);
  const isAlive = input.options.isProcessAlive ?? isProcessAlive;
  const workerWasRunning = health.healthy || (endpoint.pid !== null && isAlive(endpoint.pid));
  const upgraded = await executeBunUpgradeFlow({
    bunPath: detected.path,
    managedBunDir: input.managedBunDir,
    useManagedDownload,
    bunReleaseBaseUrl: input.options.bunReleaseBaseUrl,
    fetchImpl: input.networkFetch,
    platform: input.platform,
    env: await input.resolveCommandEnv(),
    timeoutMs: input.options.installTimeoutMs ?? DEFAULT_CLAUDE_MEM_INSTALL_TIMEOUT_MS,
    workerWasRunning,
    workerPid: endpoint.pid,
    shouldRestoreWorker: Boolean(
      rawSettings && rawSettings.enabled !== false && workerWasRunning,
    ),
    runner: input.runner,
    bunUpgrader: input.options.bunUpgrader,
    isProcessAlive: isAlive,
    sleep: input.options.sleep ?? sleepMs,
    now: input.now,
    stopWorker: input.stopWorker,
    startWorker: input.startWorker,
    detectBun: input.detectBun,
    detectBunVersion: (path) => input.detectBunVersion(path),
    onRestoreFailed: (error) => {
      input.onWarn("failed to restore claude-mem worker after bun upgrade error", {
        errorMessage: extractErrorMessage(error),
      });
    },
  });
  input.onInfo("claude-mem bun upgraded", {
    previousVersion,
    bunVersion: upgraded.bunVersion,
    bunPath: upgraded.bunPath,
  });
  return await input.getStatus();
}

/** 一次性平滑迁移：早期默认生成的 idleSleepEnabled=true / idleExitSec=900 自动切为方案 2 常驻。 */
export async function migrateLegacyIdleSleepSettings(input: {
  readonly rawSettings: Record<string, unknown>;
  readonly defaultWorkerPort: number;
  readonly dataDir: string;
  readonly writeSettings: (settings: Record<string, unknown>) => Promise<void>;
}): Promise<Record<string, unknown>> {
  const { rawSettings } = input;
  if (
    rawSettings.idleSleepPolicyVersion !== undefined ||
    rawSettings.idleSleepEnabled !== true ||
    (rawSettings.idleExitSec !== 900 && rawSettings.CLAUDE_MEM_IDLE_EXIT_SEC !== "900")
  ) {
    return rawSettings;
  }
  try {
    const migrated = buildClaudeMemSettings({
      defaultWorkerPort: input.defaultWorkerPort,
      dataDir: input.dataDir,
      existing: rawSettings,
      resolved: undefined,
      settingsInput: {
        idleSleepEnabled: false,
        idleExitSec: 0,
        enabled: rawSettings.enabled !== false,
      },
    });
    await input.writeSettings(migrated);
    return migrated;
  } catch {
    // 凭据不全等非关键迁移失败不阻断启动
    return rawSettings;
  }
}

const LOOPBACK_NO_PROXY_HOSTS = ["127.0.0.1", "localhost", "::1"] as const;
const PROXY_URL_ENV_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]);

function mergeLoopbackNoProxy(existing: string | undefined): string {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tokens.push(trimmed);
  };
  if (existing) {
    for (const part of existing.split(",")) add(part);
  }
  for (const host of LOOPBACK_NO_PROXY_HOSTS) add(host);
  return tokens.join(",");
}

/**
 * 大小写不敏感合并代理环境补丁，并在存在任意代理 URL 时强制将 127.0.0.1/localhost/::1 并入
 * NO_PROXY/no_proxy，防止 Worker 下载向量模型走不到代理或把本机摘要模型/回环请求拐进代理。
 */
export function mergeClaudeMemProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  proxyPatch?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const overriddenUpper = new Set(
    Object.entries(proxyPatch ?? {})
      .filter(([, value]) => typeof value === "string" && value.trim().length > 0)
      .map(([key]) => key.toUpperCase()),
  );
  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (overriddenUpper.has(key.toUpperCase())) continue;
    merged[key] = value;
  }
  for (const [key, value] of Object.entries(proxyPatch ?? {})) {
    if (typeof value === "string" && value.trim().length > 0) {
      merged[key] = value;
    }
  }
  const hasProxyUrl = Object.entries(merged).some(
    ([key, value]) =>
      PROXY_URL_ENV_KEYS.has(key.toUpperCase()) && typeof value === "string" && value.trim().length > 0,
  );
  if (!hasProxyUrl) return merged;
  const existingNoProxy = Object.entries(merged)
    .filter(([key, value]) => key.toUpperCase() === "NO_PROXY" && typeof value === "string")
    .map(([, value]) => value as string)
    .join(",");
  const safeNoProxy = mergeLoopbackNoProxy(existingNoProxy);
  for (const key of Object.keys(merged)) {
    if (key.toUpperCase() === "NO_PROXY") delete merged[key];
  }
  merged.NO_PROXY = safeNoProxy;
  merged.no_proxy = safeNoProxy;
  return merged;
}

/** 统一解析命令与 Worker 代理环境：保留大小写安全覆盖与本地回环 NO_PROXY 豁免。 */
export async function resolveClaudeMemProxyCommandEnv(
  baseEnv: NodeJS.ProcessEnv,
  resolveProxyEnv?: () => Promise<Record<string, string>>,
): Promise<NodeJS.ProcessEnv> {
  if (!resolveProxyEnv) return mergeClaudeMemProxyEnv(baseEnv);
  try {
    return mergeClaudeMemProxyEnv(baseEnv, await resolveProxyEnv());
  } catch {
    return mergeClaudeMemProxyEnv(baseEnv);
  }
}

/** 启动新 Worker 前清扫历史异常中断遗留的 `<dataDir>/runtime/vector-v1.install-*` 残缺目录。 */
export async function cleanupStaleClaudeMemVectorRuntimeDirs(dataDir: string): Promise<void> {
  const runtimeDir = join(dataDir, "runtime");
  const entries = await readdir(runtimeDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("vector-v1.install-")) continue;
    await rm(join(runtimeDir, entry.name), {
      recursive: true,
      force: true,
      maxRetries: 2,
      retryDelay: 50,
    }).catch(() => undefined);
  }
}

/** 端到端诊断第 5 项：本地语义索引（runtime/vector-v1 与向量进度）状态评估。 */
export async function evaluateSemanticIndexDiagnosticCheck(input: {
  readonly searchByMeaning: boolean;
  readonly workerHealthy: boolean;
  readonly getMeaningSearchStatus?: () => Promise<ClaudeMemMeaningSearchStatus | undefined>;
  readonly now: () => number;
}): Promise<ClaudeMemDiagnosticCheck> {
  const t0 = input.now();
  const elapsed = () => Math.max(0, input.now() - t0);
  if (!input.searchByMeaning) {
    return {
      id: "semantic_index",
      status: "pass",
      durationMs: elapsed(),
      detail: "off (keyword search)",
    };
  }
  if (!input.workerHealthy) {
    return {
      id: "semantic_index",
      status: "warn",
      durationMs: elapsed(),
      error: "worker_unreachable",
    };
  }
  const status = await input.getMeaningSearchStatus?.().catch(() => undefined);
  if (!status) {
    return {
      id: "semantic_index",
      status: "warn",
      durationMs: elapsed(),
      error: "semantic_status_unavailable",
    };
  }
  const progress = `${status.indexed}/${status.total}`;
  if (status.state === "off") {
    return { id: "semantic_index", status: "pass", durationMs: elapsed(), detail: "off" };
  }
  if (status.state === "ready") {
    return {
      id: "semantic_index",
      status: "pass",
      durationMs: elapsed(),
      detail: status.model ? `${progress} · ${status.model}` : progress,
    };
  }
  if (status.state === "unavailable") {
    return {
      id: "semantic_index",
      status: "fail",
      durationMs: elapsed(),
      detail: progress,
      error: status.reason ?? "meaning_search_unavailable",
    };
  }
  if (status.state === "standby") {
    // 原因：standby 是 claude-mem 空闲卸载 ONNX 省内存的正常按需态；
    // 全量已建索引（indexed >= total）不应亮橙色警告，仅存在未建缺口时才提示 warn。
    const fullyIndexed = status.total === 0 || status.indexed >= status.total;
    return {
      id: "semantic_index",
      status: fullyIndexed ? "pass" : "warn",
      durationMs: elapsed(),
      detail: `standby (${progress})`,
      ...(status.reason ? { error: status.reason } : {}),
    };
  }
  return {
    id: "semantic_index",
    status: "warn",
    durationMs: elapsed(),
    detail: `${status.state} (${progress})`,
    ...(status.reason ? { error: status.reason } : {}),
  };
}

/** 运行全部 5 项无痕自检（既有 4 项 + 第 5 项本地语义索引状态）。 */
export async function runClaudeMemFullDiagnostics(
  deps: ClaudeMemDiagnosticsDeps & {
    readonly getMeaningSearchStatus?: () => Promise<ClaudeMemMeaningSearchStatus | undefined>;
  },
): Promise<ClaudeMemDiagnosticsResult> {
  const startedAt = deps.now();
  const base = await runClaudeMemDiagnostics(deps);
  const rawSettings = await deps.readSettingsRaw().catch(() => null);
  const rawEnv = asRecord(rawSettings?.env);
  const rawSearchByMeaning = rawSettings?.searchByMeaning ?? rawEnv?.CLAUDE_MEM_SEARCH_BY_MEANING;
  const searchByMeaning =
    typeof rawSearchByMeaning === "boolean"
      ? rawSearchByMeaning
      : typeof rawSearchByMeaning === "string"
        ? rawSearchByMeaning.trim().toLowerCase() !== "false"
        : CLAUDE_MEM_LEAN_DEFAULTS.searchByMeaning;
  const workerCheck = base.checks.find((check) => check.id === "worker");
  const workerHealthy = workerCheck !== undefined && workerCheck.status !== "fail";
  const semanticCheck = await evaluateSemanticIndexDiagnosticCheck({
    searchByMeaning,
    workerHealthy,
    getMeaningSearchStatus: deps.getMeaningSearchStatus,
    now: deps.now,
  });
  const checks = [...base.checks, semanticCheck];
  return {
    ok: checks.every((check) => check.status !== "fail"),
    checkedAt: base.checkedAt,
    durationMs: Math.max(base.durationMs, deps.now() - startedAt),
    checks,
  };
}
