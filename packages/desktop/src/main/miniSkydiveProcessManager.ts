/**
 * MiniSkydive 本机 Python 运行时单例进程管理器（仅 desktop-local）。
 *
 * 唯一所有者：Desktop Main 持有唯一子进程、随机 loopback 端口、一次性 Bearer Token 与空闲回收定时器。
 * - 冷启动 0 进程、0 MB 内存；首次任务或快捷键唤出浮条时懒启动；
 * - 强制 --lazy-audio（纯视觉 CuaTask 不预热 ONNX ASR/VAD，按需开启原生音频栈）；
 * - 完整启用原版非 UI 优化（prefill_on_rollover、persistent_desktop_memory、allow_slow_bash、
 *   early_action_on_partial、virtual_cursor、EnergyVAD/SileroVAD、ASR ws/local/http、原生 TTS 默认关）；
 * - 磁盘保留上限：runs 限 300 张/128 MiB/2h、context 64K、watch_max_edge 1280、jpeg_quality 60；
 * - 空闲（无活跃任务 + 浮条隐藏）达到 cuaKeepAliveMinutes 后优雅 POST /v1/shutdown，
 *   超时 2s 用 taskkill /T /F（POSIX 杀进程组）彻底清理进程树，零孤儿进程。
 * - 启动仅绑定 127.0.0.1 + 一次性 Token 的极简控制桥供 Host 调用 ensureStarted/syncConfig。
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  MiniSkydiveDisplayInfo,
  MiniSkydiveInstallProgress,
  MiniSkydiveRuntimeStatus,
} from "@zcode/shared";

const execFileAsync = promisify(execFile);

export interface MiniSkydiveProcessLogger {
  info?(message: string, ...args: unknown[]): void;
  warn?(message: string, ...args: unknown[]): void;
  debug?(message: string, ...args: unknown[]): void;
}

export interface MiniSkydiveEndpoint {
  url: string;
  token: string;
  pid: number;
  port: number;
}

export interface MiniSkydiveRuntimeConfigSnapshot {
  proactiveScreenWatch: boolean;
  earlyActionOnPartial: boolean;
  slowBashEnabled: boolean;
  persistentDesktopMemory: boolean;
  virtualCursor: boolean;
  displayTarget: string;
  vadBackend: "energy" | "silero";
  vadHangoverMs: number;
  asrMode: "ws" | "local" | "http";
  asrLocalProfile: "sensevoice-small" | "paraformer-zh" | "whisper-small";
  ttsEnabled: boolean;
  ttsMode: "native" | "http";
}

export type MiniSkydiveInstallStatus = MiniSkydiveRuntimeStatus & {
  url?: string;
  pythonPath?: string;
};

export interface MiniSkydiveProcessManagerOptions {
  dataBaseDir: string;
  /** 仓库内或打包后的 apps/miniskydive-runtime 目录 */
  runtimeSourceDir: string;
  tempDir: string;
  /** 仅 desktop-local 允许启动/安装 */
  isDesktopLocal: () => boolean;
  /** 总开关 miniSkydiveEnabled：未开启时即使已安装也禁止拉起 Python */
  isEnabled?: () => boolean;
  getKeepAliveMinutes: () => number;
  getProactiveScreenWatch: () => boolean;
  /** 读取完整非 UI 优化设置快照（用于生成 config.toml 与热更新） */
  getRuntimeConfig?: () => MiniSkydiveRuntimeConfigSnapshot;
  /** 反馈浮条当前是否可见（可见时不触发空闲回收） */
  isFeedbackBarVisible?: () => boolean;
  /** 当前是否有活跃语音流/LIVE 会话（活跃语音期间不做空闲回收） */
  isVoiceActive?: () => boolean;
  /** 活跃任务数变化回调（Main 仅在需要兜底时注册 Esc） */
  onActiveTasksChanged?: (count: number) => void;
  /** 空闲回收回调（Main 同时 destroy 隐藏的反馈浮条窗口并释放 ASR 引用） */
  onIdleShutdown?: () => void;
  /** 安装/卸载流式进度推送 */
  onInstallProgress?: (progress: MiniSkydiveInstallProgress) => void;
  logger?: MiniSkydiveProcessLogger;
}

const TOOL_SUBDIR = [".zcode", "tools", "miniskydive"] as const;
const STALE_RUN_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const HEALTH_POLL_INTERVAL_MS = 250;
const STARTUP_TIMEOUT_MS = 25_000;
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 2_000;

function getVenvPythonPath(installDir: string): string {
  return process.platform === "win32"
    ? join(installDir, ".venv", "Scripts", "python.exe")
    : join(installDir, ".venv", "bin", "python");
}

function resolveVenvSitePackages(installDir: string): string {
  if (process.platform === "win32") return join(installDir, ".venv", "Lib", "site-packages");
  for (const minor of ["python3.12", "python3.11", "python3.13"]) {
    const candidate = join(installDir, ".venv", "lib", minor, "site-packages");
    if (existsSync(candidate)) return candidate;
  }
  return join(installDir, ".venv", "lib");
}

function detectAudioCapabilitiesFromDisk(installDir: string, runtimeSourceDir: string) {
  const sitePackages = resolveVenvSitePackages(installDir);
  // 对齐 vad.py _locate_silero_onnx 检索顺序并标注来源，防止卸载误删外部共享目录模型。
  const userDataDir =
    process.platform === "darwin" ? join(homedir(), "Library", "Application Support", "Skydive-Agent")
    : process.platform === "win32" ? join(process.env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local"), "MiniSkydive")
    : join(homedir(), ".local", "share", "skydive-agent");
  const sileroCandidates: Array<{ source: "venv" | "managed-models" | "shared-userdata" | "runtime"; path: string }> = [
    { source: "managed-models", path: join(installDir, "models", "silero_vad.onnx") },
    { source: "shared-userdata", path: join(userDataDir, "models", "silero_vad.onnx") },
    { source: "runtime", path: join(runtimeSourceDir, "models", "silero_vad.onnx") },
    { source: "venv", path: join(sitePackages, "silero_vad", "data", "silero_vad.onnx") },
    { source: "venv", path: join(sitePackages, "silero_vad", "files", "silero_vad.onnx") },
  ];
  const sileroHit = sileroCandidates.find((entry) => existsSync(entry.path));
  const hasSite = existsSync(sitePackages);
  return {
    onnxruntime: hasSite && existsSync(join(sitePackages, "onnxruntime")),
    sherpa_onnx: hasSite && existsSync(join(sitePackages, "sherpa_onnx")),
    sounddevice: hasSite && (existsSync(join(sitePackages, "sounddevice.py")) || existsSync(join(sitePackages, "sounddevice"))),
    websockets: hasSite && existsSync(join(sitePackages, "websockets")),
    silero_vad: Boolean(sileroHit),
    silero_vad_source: sileroHit?.source ?? null,
    ...(sileroHit ? { silero_vad_path: sileroHit.path } : {}),
  };
}

function getFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("failed to allocate free loopback port"));
      });
    });
  });
}

async function killProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    } catch {
      // 进程可能已退出
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 进程可能已退出
    }
  }
}

function safeTokenEqual(header: string | undefined, expected: string): boolean {
  if (!header || !header.toLowerCase().startsWith("bearer ")) return false;
  const actual = Buffer.from(header.slice(7).trim(), "utf8");
  const target = Buffer.from(expected, "utf8");
  if (actual.length !== target.length) return false;
  return timingSafeEqual(actual, target);
}

function defaultRuntimeConfig(proactiveWatch: boolean): MiniSkydiveRuntimeConfigSnapshot {
  return {
    proactiveScreenWatch: proactiveWatch,
    earlyActionOnPartial: true,
    slowBashEnabled: true,
    persistentDesktopMemory: true,
    virtualCursor: true,
    displayTarget: "auto",
    vadBackend: "energy",
    vadHangoverMs: 450,
    asrMode: "ws",
    asrLocalProfile: "sensevoice-small",
    ttsEnabled: false,
    ttsMode: "native",
  };
}

function buildCompactConfigToml(runsDir: string, cfg: MiniSkydiveRuntimeConfigSnapshot): string {
  const escapedRunsDir = runsDir.replace(/\\/g, "\\\\");
  const escapedDisplay = (cfg.displayTarget || "auto").replace(/"/g, "");
  return [
    "[server]",
    'host = "127.0.0.1"',
    "port = 0",
    "allowed_origins = []",
    "allowed_hosts = []",
    "",
    "[context]",
    "max_tokens = 65536",
    "reserve_output_tokens = 4096",
    "evict_high_ratio = 0.85",
    "rollover_idle_ratio = 0.80",
    "evict_target_ratio = 0.50",
    "keep_initial_frame = false",
    "compact_evicted_summary = true",
    "prefill_on_rollover = true",
    `persistent_desktop_memory = ${cfg.persistentDesktopMemory ? "true" : "false"}`,
    `restore_recent_memory = ${cfg.persistentDesktopMemory ? "true" : "false"}`,
    `runs_dir = "${escapedRunsDir}"`,
    "frame_retention_max_files = 300",
    "frame_retention_max_bytes = 134217728",
    "frame_retention_max_age_hours = 2.0",
    "frame_retention_min_keep = 24",
    "",
    "[vad]",
    `backend = "${cfg.vadBackend}"`,
    `hangover_ms = ${Math.max(150, Math.min(2500, Math.round(cfg.vadHangoverMs)))}`,
    "streaming_partial = true",
    "",
    "[asr]",
    `mode = "${cfg.asrMode}"`,
    `local_profile = "${cfg.asrLocalProfile}"`,
    "",
    "[tts]",
    `enabled = ${cfg.ttsEnabled ? "true" : "false"}`,
    `mode = "${cfg.ttsMode}"`,
    "",
    "[agent]",
    "max_steps_per_task = 36",
    "fast_burst_max_steps = 12",
    'reflect_mode = "smart"',
    'coord_space = "pixel"',
    `display_target = "${escapedDisplay}"`,
    "dry_run = false",
    `virtual_cursor = ${cfg.virtualCursor ? "true" : "false"}`,
    "auto_capture_screen = true",
    `proactive_screen_watch = ${cfg.proactiveScreenWatch ? "true" : "false"}`,
    "watch_max_edge = 1280",
    "jpeg_quality = 60",
    `early_action_on_partial = ${cfg.earlyActionOnPartial ? "true" : "false"}`,
    `allow_slow_bash = ${cfg.slowBashEnabled ? "true" : "false"}`,
    "slow_bash_timeout_s = 30.0",
    "slow_max_tool_rounds = 12",
    "",
  ].join("\n");
}

async function cleanupStaleRuns(runsDir: string): Promise<void> {
  if (!existsSync(runsDir)) return;
  const cutoff = Date.now() - STALE_RUN_MAX_AGE_MS;
  try {
    const entries = await readdir(runsDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(runsDir, entry.name);
      try {
        const info = await stat(fullPath);
        if (info.mtimeMs < cutoff) {
          await rm(fullPath, { recursive: true, force: true });
        }
      } catch {
        // 忽略单个文件占用
      }
    }
  } catch {
    // 忽略扫描错误
  }
}

export function createMiniSkydiveProcessManager(options: MiniSkydiveProcessManagerOptions) {
  const installDir = join(options.dataBaseDir, ...TOOL_SUBDIR);
  const runsDir = join(options.tempDir, "zcode-miniskydive-runs");
  const configPath = join(options.tempDir, "zcode-miniskydive-config.toml");
  const controlToken = randomBytes(32).toString("base64url");

  let child: ChildProcess | null = null;
  let activePort = 0;
  let activeToken = "";
  let startPromise: Promise<MiniSkydiveEndpoint> | null = null;
  let installing = false;
  let audioInstalling = false;
  let activeTasks = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastError: string | undefined;
  let disposed = false;
  let controlServer: HttpServer | null = null;
  let controlUrl = "";
  let pythonMicActive = false;
  let realtimeProvider: string | null = null;
  const installProcesses = new Set<ChildProcess>();
  let installCancelled = false;
  let lastInstallProgress: MiniSkydiveInstallProgress | undefined;

  const emitInstallProgress = (progress: MiniSkydiveInstallProgress): void => {
    lastInstallProgress = progress;
    try {
      options.onInstallProgress?.(progress);
    } catch {
      // 进度推送失败不影响安装结果
    }
  };

  const getEffectiveConfig = (): MiniSkydiveRuntimeConfigSnapshot =>
    options.getRuntimeConfig?.() ?? defaultRuntimeConfig(options.getProactiveScreenWatch());

  const clearIdleTimer = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const isRunning = (): boolean =>
    Boolean(child && child.exitCode === null && !child.killed && activePort > 0);
  const isInstalled = (): boolean => existsSync(getVenvPythonPath(installDir));
  const isEnabled = (): boolean => options.isEnabled?.() !== false;

  const hasBlockingActivity = (): boolean =>
    activeTasks > 0 || Boolean(options.isFeedbackBarVisible?.()) || Boolean(options.isVoiceActive?.());

  const scheduleIdleCheck = (): void => {
    clearIdleTimer();
    if (disposed) return;
    if (hasBlockingActivity()) return;
    if (!isRunning()) return;
    const minutes = Math.max(0, Math.min(10, Math.floor(options.getKeepAliveMinutes())));
    const delayMs = minutes === 0 ? 0 : minutes * 60_000;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (hasBlockingActivity()) return;
      options.logger?.info?.("[miniskydive] idle timeout reached; reclaiming process and bar");
      options.onIdleShutdown?.();
      void stop("idle_timeout");
    }, delayMs);
    idleTimer.unref?.();
  };

  const waitUntilHealthy = async (url: string, token: string): Promise<void> => {
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!child || child.exitCode !== null) {
        throw new Error(lastError || "MiniSkydive process exited during startup");
      }
      try {
        const res = await fetch(`${url}/health`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) return;
      } catch {
        // 等待监听就绪
      }
      await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
    }
    throw new Error("MiniSkydive startup timed out");
  };

  const stop = async (reason = "stop"): Promise<void> => {
    clearIdleTimer();
    const proc = child;
    const port = activePort;
    const token = activeToken;
    child = null;
    activePort = 0;
    activeToken = "";
    pythonMicActive = false;
    realtimeProvider = null;
    if (activeTasks !== 0) {
      activeTasks = 0;
      options.onActiveTasksChanged?.(0);
    }
    if (!proc) return;
    const pid = proc.pid ?? 0;
    options.logger?.info?.(`[miniskydive] stopping (${reason}) pid=${pid}`);
    if (port > 0 && token) {
      await fetch(`http://127.0.0.1:${port}/v1/shutdown`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(1500),
      }).catch(() => undefined);
    }
    const exited = await new Promise<boolean>((resolve) => {
      if (proc.exitCode !== null) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => resolve(false), GRACEFUL_SHUTDOWN_TIMEOUT_MS);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!exited && pid > 0) {
      await killProcessTree(pid);
    }
    void cleanupStaleRuns(runsDir);
  };

  const ensureStarted = async (): Promise<MiniSkydiveEndpoint> => {
    if (disposed) throw new Error("MiniSkydive process manager disposed");
    if (!options.isDesktopLocal()) {
      throw new Error("MiniSkydive is only available on desktop-local authority");
    }
    // 硬门控：未启用 miniSkydiveEnabled 时即使已安装也绝不拉起 Python（与 CUA 开关彻底独立）。
    if (!isEnabled()) {
      throw new Error("MiniSkydive is disabled (miniSkydiveEnabled=false)");
    }
    clearIdleTimer();
    if (isRunning() && child?.pid) {
      return {
        url: `http://127.0.0.1:${activePort}`,
        token: activeToken,
        pid: child.pid,
        port: activePort,
      };
    }
    if (startPromise) return startPromise;
    const pythonPath = getVenvPythonPath(installDir);
    if (!existsSync(pythonPath)) {
      throw new Error("MiniSkydive runtime is not installed. Install it in Settings -> MiniSkydive.");
    }
    startPromise = (async () => {
      lastError = undefined;
      await mkdir(runsDir, { recursive: true });
      void cleanupStaleRuns(runsDir);
      await writeFile(configPath, buildCompactConfigToml(runsDir, getEffectiveConfig()), "utf8");
      const port = await getFreeLoopbackPort();
      const token = randomBytes(32).toString("base64url");
      const proc = spawn(
        pythonPath,
        [
          "-m",
          "skydive_agent.cli",
          "serve",
          "--config",
          configPath,
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--live",
          "--target",
          "windows",
          "--lazy-audio",
        ],
        {
          cwd: options.tempDir,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32",
          env: {
            ...process.env,
            PYTHONUTF8: "1",
            SKYDIVE_LOCAL_AUTH_TOKEN: token,
            SKYDIVE_LAZY_AUDIO: "1",
            SKYDIVE_MAX_CACHED_SESSIONS: "4",
          },
        },
      );
      child = proc;
      activePort = port;
      activeToken = token;
      proc.stdout?.on("data", (chunk: Buffer) => {
        options.logger?.debug?.(`[miniskydive] ${chunk.toString("utf8").trim()}`);
      });
      proc.stderr?.on("data", (chunk: Buffer) => {
        const line = chunk.toString("utf8").trim();
        if (!line) return;
        // uvicorn 的正常启动/退出 INFO 会写入 stderr，不能误记为 lastError 显示在设置页。
        const looksLikeError = /ERROR|CRITICAL|Traceback|Exception|Failed/iu.test(line);
        if (!isRunning() || looksLikeError) {
          if (looksLikeError || !/^INFO:/iu.test(line)) {
            lastError = line.slice(0, 400);
          }
        }
        options.logger?.debug?.(`[miniskydive:err] ${line}`);
      });
      proc.once("exit", (code, signal) => {
        options.logger?.info?.(`[miniskydive] exited code=${String(code)} signal=${String(signal)}`);
        if (child === proc) {
          child = null;
          activePort = 0;
          activeToken = "";
          pythonMicActive = false;
          realtimeProvider = null;
        }
      });
      const url = `http://127.0.0.1:${port}`;
      try {
        await waitUntilHealthy(url, token);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        await stop("startup_failed");
        throw err;
      }
      lastError = undefined;
      options.logger?.info?.(`[miniskydive] started pid=${proc.pid ?? 0} port=${port}`);
      return { url, token, pid: proc.pid ?? 0, port };
    })().finally(() => {
      startPromise = null;
    });
    return startPromise;
  };

  const getActiveEndpoint = (): { url: string; token: string; port: number } | null =>
    isRunning() ? { url: `http://127.0.0.1:${activePort}`, token: activeToken, port: activePort } : null;

  const getStatus = (): MiniSkydiveInstallStatus => {
    const installed = isInstalled();
    const running = isRunning();
    const cfg = getEffectiveConfig();
    return {
      installed,
      enabled: isEnabled(),
      installing,
      audioInstalling,
      running,
      ...(installing || audioInstalling || lastInstallProgress?.phase === "error" || lastInstallProgress?.phase === "cancelled"
        ? { progress: lastInstallProgress }
        : {}),
      ...(running && child?.pid ? { pid: child.pid, port: activePort, url: `http://127.0.0.1:${activePort}` } : {}),
      installDir,
      ...(installed ? { pythonPath: getVenvPythonPath(installDir) } : {}),
      activeTasks,
      proactiveScreenWatch: cfg.proactiveScreenWatch,
      displayTarget: cfg.displayTarget,
      pythonMicActive,
      realtimeProvider,
      audioCapabilities: detectAudioCapabilitiesFromDisk(installDir, options.runtimeSourceDir),
      ...(lastError ? { error: lastError } : {}),
    };
  };

  /** 跟踪 uv 子进程并支持取消：execFile 的 signal abort 在 Windows 不杀孙进程，故 Abort 后显式杀进程树。 */
  const runUv = (
    args: string[],
    onOutputLine?: (line: string) => void,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (installCancelled) {
        reject(new Error("MiniSkydive install cancelled"));
        return;
      }
      const proc = spawn("uv", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      installProcesses.add(proc);
      let output = "";
      const handleChunk = (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-4000);
        for (const line of chunk.toString("utf8").split(/\r?\n/)) {
          if (line.trim()) onOutputLine?.(line.trim().slice(0, 160));
        }
      };
      proc.stdout?.on("data", handleChunk);
      proc.stderr?.on("data", handleChunk);
      proc.once("error", (err) => {
        installProcesses.delete(proc);
        reject(err);
      });
      proc.once("exit", (code) => {
        installProcesses.delete(proc);
        if (installCancelled) {
          reject(new Error("MiniSkydive install cancelled"));
        } else if (code === 0) {
          resolve();
        } else {
          const tail = output.trim().split(/\r?\n/).slice(-3).join(" ");
          reject(new Error(`uv exited with code ${String(code)}: ${tail}`.slice(0, 300)));
        }
      });
    });

  const cancelInstall = async (): Promise<boolean> => {
    if (!installing && !audioInstalling) return false;
    installCancelled = true;
    emitInstallProgress({ phase: "cancelled", percent: 0, message: "cancelled" });
    await Promise.allSettled(
      [...installProcesses].map((p) => (p.pid ? killProcessTree(p.pid) : Promise.resolve())),
    );
    return true;
  };

  const install = async (): Promise<MiniSkydiveInstallStatus> => {
    if (!options.isDesktopLocal()) throw new Error("Only available on desktop-local");
    if (installing) return getStatus();
    installing = true;
    installCancelled = false;
    lastError = undefined;
    try {
      await mkdir(installDir, { recursive: true });
      const pythonPath = getVenvPythonPath(installDir);
      emitInstallProgress({ phase: "creating-venv", percent: 10, installDir });
      await runUv(["venv", "--python", "3.12", join(installDir, ".venv")]);
      if (installCancelled) throw new Error("MiniSkydive install cancelled");
      emitInstallProgress({ phase: "installing-base", percent: 35, installDir });
      let resolved = 0;
      await runUv(
        ["pip", "install", "--python", pythonPath, "-e", options.runtimeSourceDir],
        (line) => {
          if (/Resolved|Installed|Building|Built|Downloading/iu.test(line)) {
            resolved = Math.min(92, resolved + 6);
            emitInstallProgress({
              phase: "installing-base",
              percent: 35 + resolved,
              message: line.slice(0, 120),
              installDir,
            });
          }
        },
      );
      if (installCancelled) throw new Error("MiniSkydive install cancelled");
      emitInstallProgress({ phase: "ready", percent: 100, installDir });
      return getStatus();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastError = message;
      if (!installCancelled) {
        emitInstallProgress({ phase: "error", percent: 0, message, installDir });
      }
      throw error;
    } finally {
      installing = false;
    }
  };

  /** 统一执行可选音频组件 / SileroVAD 的 uv 装卸；--no-deps 避免 silero-vad 拉入 PyTorch。 */
  const runAudioUvOp = async (
    buildArgs: (pythonPath: string) => string[],
    opts: { ensureVenv?: boolean; after?: () => Promise<void> } = {},
  ): Promise<MiniSkydiveInstallStatus> => {
    if (!options.isDesktopLocal()) throw new Error("Only available on desktop-local");
    const pythonPath = getVenvPythonPath(installDir);
    if (opts.ensureVenv && !existsSync(pythonPath)) await install();
    if (!existsSync(pythonPath) || audioInstalling) return getStatus();
    audioInstalling = true;
    installCancelled = false;
    lastError = undefined;
    try {
      emitInstallProgress({ phase: "installing-audio", percent: 20, installDir });
      await runUv(buildArgs(pythonPath), () => emitInstallProgress({ phase: "installing-audio", percent: 65, installDir }));
      await opts.after?.();
      emitInstallProgress({ phase: "ready", percent: 100, installDir });
      return getStatus();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastError = message;
      if (!installCancelled) emitInstallProgress({ phase: "error", percent: 0, message, installDir });
      throw error;
    } finally {
      audioInstalling = false;
    }
  };
  const installAudio = () => runAudioUvOp((py) => ["pip", "install", "--python", py, "-e", `${options.runtimeSourceDir}[audio]`], { ensureVenv: true });
  const uninstallAudio = () => runAudioUvOp((py) => ["pip", "uninstall", "--python", py, "onnxruntime", "sherpa-onnx", "sounddevice"]);
  const installSileroVad = () => runAudioUvOp((py) => ["pip", "install", "--python", py, "--no-deps", "silero-vad"], { ensureVenv: true });
  const uninstallSileroVad = () =>
    runAudioUvOp((py) => ["pip", "uninstall", "--python", py, "silero-vad"], {
      after: () => rm(join(installDir, "models", "silero_vad.onnx"), { force: true }).catch(() => undefined),
    });

  const uninstall = async (): Promise<MiniSkydiveInstallStatus> => {
    if (!options.isDesktopLocal()) throw new Error("Only available on desktop-local");
    await cancelInstall().catch(() => undefined);
    await stop("uninstall");
    await rm(installDir, { recursive: true, force: true });
    lastError = undefined;
    return getStatus();
  };

  const applyLiveConfig = async (payload: Record<string, unknown>): Promise<void> => {
    if (!isRunning()) return;
    const res = await fetch(`http://127.0.0.1:${activePort}/v1/config`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(4000),
    }).catch(() => null);
    if (res?.ok) {
      const data = (await res.json().catch(() => null)) as {
        realtime_provider?: string | null;
        python_mic_active?: boolean;
      } | null;
      if (data) {
        if ("realtime_provider" in data) realtimeProvider = data.realtime_provider ?? null;
        if (typeof data.python_mic_active === "boolean") pythonMicActive = data.python_mic_active;
      }
    }
  };

  const applyLiveWatchSetting = async (enabled: boolean): Promise<void> => {
    await applyLiveConfig({ proactive_screen_watch: enabled });
  };

  const getDisplays = async (): Promise<{
    displayTarget: string;
    displays: MiniSkydiveDisplayInfo[];
  }> => {
    if (!isRunning()) {
      return { displayTarget: getEffectiveConfig().displayTarget, displays: [] };
    }
    const res = await fetch(`http://127.0.0.1:${activePort}/v1/displays`, {
      headers: { Authorization: `Bearer ${activeToken}` },
      signal: AbortSignal.timeout(3000),
    }).catch(() => null);
    if (!res?.ok) {
      return { displayTarget: getEffectiveConfig().displayTarget, displays: [] };
    }
    const data = (await res.json()) as {
      display_target?: string;
      displays?: MiniSkydiveDisplayInfo[];
    };
    return {
      displayTarget: data.display_target ?? getEffectiveConfig().displayTarget,
      displays: Array.isArray(data.displays) ? data.displays : [],
    };
  };

  const setDisplayTarget = async (displayTarget: string): Promise<void> => {
    if (!isRunning()) return;
    await fetch(`http://127.0.0.1:${activePort}/v1/displays`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify({ display_target: displayTarget }),
      signal: AbortSignal.timeout(3000),
    }).catch(() => undefined);
  };

  const setPythonMic = async (enabled: boolean, sessionId?: string): Promise<boolean> => {
    if (!isRunning()) return false;
    const res = await fetch(`http://127.0.0.1:${activePort}/v1/audio/mic`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify({ enabled, ...(sessionId ? { session_id: sessionId } : {}) }),
      signal: AbortSignal.timeout(4000),
    }).catch(() => null);
    if (!res?.ok) return false;
    const data = (await res.json().catch(() => null)) as { python_mic_active?: boolean } | null;
    pythonMicActive = data?.python_mic_active === true;
    return pythonMicActive;
  };

  const ensureControlBridge = async (): Promise<{ url: string; token: string }> => {
    if (controlServer && controlUrl) return { url: controlUrl, token: controlToken };
    const server = createHttpServer((req, res) => {
      if (!safeTokenEqual(req.headers.authorization, controlToken)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const sendJson = (code: number, payload: unknown) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.method === "GET" && path === "/status") {
        sendJson(200, getStatus());
        return;
      }
      // /ensure-started 与 /task-begin 只允许已启用且已安装的场景（Host 侧亦校验 miniSkydiveEnabled）
      if (!isEnabled() && path !== "/stop" && path !== "/status") {
        sendJson(403, { ok: false, error: "MiniSkydive is disabled (miniSkydiveEnabled=false)" });
        return;
      }
      if (req.method === "POST" && path === "/ensure-started") {
        void ensureStarted()
          .then((ep) => sendJson(200, { ok: true, ...ep }))
          .catch((error: unknown) =>
            sendJson(500, { ok: false, error: error instanceof Error ? error.message : String(error) }),
          );
        return;
      }
      if (req.method === "POST" && path === "/task-begin") {
        activeTasks += 1;
        clearIdleTimer();
        options.onActiveTasksChanged?.(activeTasks);
        sendJson(200, { ok: true, activeTasks });
        return;
      }
      if (req.method === "POST" && path === "/task-end") {
        activeTasks = Math.max(0, activeTasks - 1);
        options.onActiveTasksChanged?.(activeTasks);
        scheduleIdleCheck();
        sendJson(200, { ok: true, activeTasks });
        return;
      }
      if (req.method === "POST" && path === "/idle-check") {
        scheduleIdleCheck();
        sendJson(200, { ok: true });
        return;
      }
      if (req.method === "POST" && path === "/stop") {
        void stop("control_bridge")
          .then(() => sendJson(200, { ok: true }))
          .catch((error: unknown) =>
            sendJson(500, { ok: false, error: error instanceof Error ? error.message : String(error) }),
          );
        return;
      }
      sendJson(404, { ok: false, error: "not_found" });
    });
    server.unref();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    controlServer = server;
    controlUrl = `http://127.0.0.1:${port}`;
    return { url: controlUrl, token: controlToken };
  };

  const dispose = async (): Promise<void> => {
    disposed = true;
    clearIdleTimer();
    await stop("dispose");
    if (controlServer) {
      await new Promise<void>((resolve) => {
        controlServer?.close(() => resolve());
      });
      controlServer = null;
      controlUrl = "";
    }
  };

  return {
    ensureStarted,
    getActiveEndpoint,
    stop,
    getStatus,
    install,
    installAudio,
    uninstallAudio,
    installSileroVad,
    uninstallSileroVad,
    uninstall,
    cancelInstall,
    applyLiveConfig,
    applyLiveWatchSetting,
    getDisplays,
    setDisplayTarget,
    setPythonMic,
    ensureControlBridge,
    /** 开关/保活分钟变更后重估保活定时器（0 分钟立即回收）。 */
    refreshIdleTimer: scheduleIdleCheck,
    isEnabled,
    notifyBarVisibilityChanged: (visible: boolean) => {
      if (visible) clearIdleTimer();
      else scheduleIdleCheck();
    },
    isRunning,
    dispose,
  };
}

export type MiniSkydiveProcessManager = ReturnType<typeof createMiniSkydiveProcessManager>;
