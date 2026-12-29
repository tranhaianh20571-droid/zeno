// 机器级本地离线 SenseVoice（sherpa-onnx）守护进程单例：
// - 不 import electron 或 main/index.ts，全依赖注入（风格对齐 cuaDriverProcessManager.ts）；
// - 仅 desktop-local（且非远端）允许启动；远端/standalone 恒 fail-closed；
// - 懒启动：绑定 127.0.0.1 随机空闲端口 + 每次启动随机生成一次性私有 Bearer Token；
// - 单例复用与会话引用计数：全部会话释放后按 keepAliveMinutes（默认 3 分钟）热保活；
//   超期 / 切走 provider / 卸载 / dispose 立即杀进程树并清理 pid/lock 文件；
// - 安全红线：token 不进命令行参数、不落盘、不进 getState()；日志严禁写入语音原文、token 或子进程 stdout/stderr。
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, createConnection as createNetConnection } from "node:net";
import { join } from "node:path";
import { terminateProcessTreeAndWait } from "@zcode/services/node";

export const LOCAL_SENSEVOICE_AUTHORITY_MODE = "desktop-local";
export const LOCAL_SENSEVOICE_HOST = "127.0.0.1";
export const LOCAL_SENSEVOICE_AUTH_TOKEN_ENV = "ZCODE_SENSEVOICE_AUTH_TOKEN";
export const LOCAL_SENSEVOICE_BIN_PATH_ENV = "ZCODE_SENSEVOICE_BIN_PATH";
export const LOCAL_SENSEVOICE_MODEL_PATH_ENV = "ZCODE_SENSEVOICE_MODEL_PATH";
export const LOCAL_SENSEVOICE_TOKENS_PATH_ENV = "ZCODE_SENSEVOICE_TOKENS_PATH";
export const LOCAL_SENSEVOICE_VAD_MODEL_PATH_ENV = "ZCODE_SENSEVOICE_VAD_MODEL_PATH";
export const LOCAL_SENSEVOICE_PROVIDER_ID = "local-sensevoice";

export const LOCAL_SENSEVOICE_KEEP_ALIVE_DEFAULT_MINUTES = 3;
export const LOCAL_SENSEVOICE_KEEP_ALIVE_MIN_MINUTES = 0;
export const LOCAL_SENSEVOICE_KEEP_ALIVE_MAX_MINUTES = 60;

export const LOCAL_SENSEVOICE_INSTALL_HINT =
  "Install the native sherpa-onnx + SenseVoice-Small int8 package in Settings → Computer Use → Voice Input.";

const DEFAULT_SESSION_ID = "__default__";
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_INTERVAL_MS = 50;
const MAX_TRACKED_TOKENS = 16;

export type LocalSenseVoiceErrorCode =
  | "remote-fail-closed"
  | "not_installed"
  | "disposed"
  | "aborted"
  | "startup_failed";

export class LocalSenseVoiceError extends Error {
  readonly code: LocalSenseVoiceErrorCode;

  constructor(code: LocalSenseVoiceErrorCode, message: string) {
    super(message);
    this.name = "LocalSenseVoiceError";
    this.code = code;
  }
}

export interface LocalSenseVoiceRuntimePaths {
  readonly version: string;
  readonly executablePath: string;
  readonly modelPath: string;
  readonly tokensPath: string;
  readonly vadModelPath?: string;
}

export interface LocalSenseVoiceEndpoint {
  readonly url: string;
  readonly token: string;
  readonly pid: number | null;
  readonly version: string;
}

export interface LocalSenseVoiceLogger {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface LocalSenseVoiceProcessManagerOptions {
  /** Host 权威模式：仅 `desktop-local` 允许启动；其余恒 fail-closed。 */
  serviceAuthorityMode: string;
  /** 额外远端守卫：SSH / WSL / Docker 远端会话恒 fail-closed。 */
  isRemote?: boolean;
  env?: NodeJS.ProcessEnv;
  tmpDir?: string;
  stateKey?: string;
  initialKeepAliveMinutes?: number;
  readyTimeoutMs?: number;
  /** 由 Wave 2 cuaToolInstaller 注入的已安装运行时与模型路径解析器。 */
  resolveRuntime?: () =>
    | LocalSenseVoiceRuntimePaths
    | null
    | Promise<LocalSenseVoiceRuntimePaths | null>;
  /**
   * 生成子进程启动参数（不含 Bearer Token，token 仅通过环境变量注入）。
   * 注意：上游 sherpa-onnx v2.0.4 C++ offline-websocket-server 不原生支持 `--host` / Bearer 鉴权，
   * Wave 2 Track D 接入本地 127.0.0.1 轻桥接器时可通过此钩子覆盖参数。
   */
  buildArgs?: (input: {
    host: string;
    port: number;
    runtime: LocalSenseVoiceRuntimePaths;
  }) => string[];
  allocatePort?: () => Promise<number>;
  generateToken?: () => string;
  waitForReady?: (
    target: { url: string; token: string; host: string; port: number },
    signal: AbortSignal,
  ) => Promise<void>;
  spawn?: typeof spawn;
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string) => string;
  writeFileSync?: (path: string, data: string) => void;
  rmSync?: (path: string) => void;
  mkdirSync?: (path: string) => void;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  isPidAlive?: (pid: number) => boolean;
  killPid?: (pid: number) => void;
  terminateProcessTree?: (child: ChildProcess) => Promise<unknown>;
  logger?: LocalSenseVoiceLogger;
}

export interface LocalSenseVoiceProcessManagerState {
  readonly running: boolean;
  readonly starting: boolean;
  readonly pid: number | null;
  readonly url: string | null;
  readonly port: number | null;
  readonly version: string | null;
  readonly activeSessionCount: number;
  readonly generation: number;
  readonly keepAliveUntil: number | null;
  readonly keepAliveMinutes: number;
  readonly authorityMode: string;
  readonly disposed: boolean;
}

function safeTmpDir(): string {
  return process.env.TEMP ?? process.env.TMP ?? (process.platform === "win32" ? "." : "/tmp");
}

function clampKeepAliveMinutes(minutes: number): number {
  if (!Number.isFinite(minutes)) return LOCAL_SENSEVOICE_KEEP_ALIVE_DEFAULT_MINUTES;
  return Math.max(
    LOCAL_SENSEVOICE_KEEP_ALIVE_MIN_MINUTES,
    Math.min(LOCAL_SENSEVOICE_KEEP_ALIVE_MAX_MINUTES, Math.round(minutes)),
  );
}

function defaultAllocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.unref();
    server.once("error", (error) => {
      reject(error);
    });
    server.listen(0, LOCAL_SENSEVOICE_HOST, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("failed to allocate loopback port")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

function defaultGenerateToken(): string {
  return randomBytes(32).toString("base64url");
}

function defaultBuildArgs(input: {
  host: string;
  port: number;
  runtime: LocalSenseVoiceRuntimePaths;
}): string[] {
  const args = [
    `--host=${input.host}`,
    `--port=${input.port}`,
    `--tokens=${input.runtime.tokensPath}`,
    `--sense-voice-model=${input.runtime.modelPath}`,
    "--sense-voice-use-itn=1",
  ];
  if (input.runtime.vadModelPath) {
    args.push(`--silero-vad-model=${input.runtime.vadModelPath}`);
  }
  return args;
}

function defaultWaitForReady(
  target: { host: string; port: number },
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new LocalSenseVoiceError("aborted", "startup aborted"));
      return;
    }
    let settled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      signal.removeEventListener("abort", onAbort);
    };
    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const finishErr = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      finishErr(new LocalSenseVoiceError("aborted", "startup aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const attempt = () => {
      if (settled || signal.aborted) return;
      const socket = createNetConnection({ host: target.host, port: target.port });
      socket.once("connect", () => {
        socket.destroy();
        finishOk();
      });
      socket.once("error", () => {
        socket.destroy();
        if (settled || signal.aborted) return;
        pollTimer = setTimeout(attempt, READY_POLL_INTERVAL_MS);
      });
    };
    attempt();
  });
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function defaultKillPid(pid: number): void {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // 进程已退出时忽略
  }
}

function scrubTokens(text: string, tokens: readonly string[]): string {
  let result = text.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
  for (const token of tokens) {
    if (token) result = result.split(token).join("[REDACTED]");
  }
  return result;
}

function sanitizeMeta(
  meta: Record<string, unknown> | undefined,
  tokens: readonly string[],
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (/token|authorization|secret|transcript|text|utterance/i.test(key)) continue;
    if (typeof value === "string") out[key] = scrubTokens(value, tokens);
    else out[key] = value;
  }
  return out;
}

export class LocalSenseVoiceProcessManager {
  private readonly authorityMode: string;
  private readonly isRemote: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly stateDir: string;
  private readonly stateBasePath: string;
  private readonly readyTimeoutMs: number;
  private readonly resolveRuntimeImpl?: LocalSenseVoiceProcessManagerOptions["resolveRuntime"];
  private readonly buildArgsImpl: NonNullable<LocalSenseVoiceProcessManagerOptions["buildArgs"]>;
  private readonly allocatePortImpl: () => Promise<number>;
  private readonly generateTokenImpl: () => string;
  private readonly waitForReadyImpl: NonNullable<
    LocalSenseVoiceProcessManagerOptions["waitForReady"]
  >;
  private readonly spawnImpl: typeof spawn;
  private readonly existsImpl: (path: string) => boolean;
  private readonly readFileImpl: (path: string) => string;
  private readonly writeFileImpl: (path: string, data: string) => void;
  private readonly rmImpl: (path: string) => void;
  private readonly mkdirImpl: (path: string) => void;
  private readonly now: () => number;
  private readonly setTimerImpl: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimerImpl: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly isPidAliveImpl: (pid: number) => boolean;
  private readonly killPidImpl: (pid: number) => void;
  private readonly terminateImpl: (child: ChildProcess) => Promise<unknown>;
  private readonly logger?: LocalSenseVoiceLogger;

  private child: ChildProcess | undefined;
  private activeEndpoint: LocalSenseVoiceEndpoint | null = null;
  private activePort: number | null = null;
  private startPromise: Promise<LocalSenseVoiceEndpoint> | null = null;
  private startupAbortController: AbortController | null = null;
  private generation = 0;
  private readonly activeSessions = new Set<string>();
  private keepAliveTimer: ReturnType<typeof setTimeout> | undefined;
  private keepAliveUntil: number | null = null;
  private keepAliveMinutes: number;
  private disposed = false;
  /** 仅用于日志脱敏的历史/当前一次性 token 集合（有界保留，绝不写入日志或磁盘） */
  private readonly knownTokens: string[] = [];

  constructor(options: LocalSenseVoiceProcessManagerOptions) {
    this.authorityMode = options.serviceAuthorityMode;
    this.isRemote = options.isRemote === true;
    this.env = options.env ?? process.env;
    this.stateDir = options.tmpDir ?? safeTmpDir();
    const stateHash = createHash("sha256")
      .update(`zcode-local-sensevoice:${options.stateKey ?? "default"}`)
      .digest("hex")
      .slice(0, 12);
    this.stateBasePath = join(this.stateDir, `zcode-local-sensevoice-${stateHash}`);
    this.readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
    this.resolveRuntimeImpl = options.resolveRuntime;
    this.buildArgsImpl = options.buildArgs ?? defaultBuildArgs;
    this.allocatePortImpl = options.allocatePort ?? defaultAllocatePort;
    this.generateTokenImpl = options.generateToken ?? defaultGenerateToken;
    this.waitForReadyImpl = options.waitForReady ?? defaultWaitForReady;
    this.spawnImpl = options.spawn ?? spawn;
    this.existsImpl = options.existsSync ?? existsSync;
    this.readFileImpl = options.readFileSync ?? ((path) => readFileSync(path, "utf8"));
    this.writeFileImpl =
      options.writeFileSync ?? ((path, data) => writeFileSync(path, data, "utf8"));
    this.rmImpl = options.rmSync ?? ((path) => rmSync(path, { force: true }));
    this.mkdirImpl =
      options.mkdirSync ?? ((path) => mkdirSync(path, { recursive: true }));
    this.now = options.now ?? Date.now;
    this.setTimerImpl = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimerImpl = options.clearTimer ?? ((timer) => clearTimeout(timer));
    this.isPidAliveImpl = options.isPidAlive ?? defaultIsPidAlive;
    this.killPidImpl = options.killPid ?? defaultKillPid;
    this.terminateImpl =
      options.terminateProcessTree ??
      ((child) =>
        terminateProcessTreeAndWait(child, { forceAfterMs: 1_500, waitAfterForceMs: 1_500 }));
    this.logger = options.logger;
    this.keepAliveMinutes = clampKeepAliveMinutes(
      options.initialKeepAliveMinutes ?? LOCAL_SENSEVOICE_KEEP_ALIVE_DEFAULT_MINUTES,
    );
  }

  /** 是否允许启动本机语音守护进程：仅 desktop-local 且非远端。 */
  isLocalAuthority(): boolean {
    return this.authorityMode === LOCAL_SENSEVOICE_AUTHORITY_MODE && !this.isRemote;
  }

  isRunning(): boolean {
    return Boolean(
      this.activeEndpoint &&
        this.child &&
        this.child.exitCode === null &&
        this.child.killed !== true,
    );
  }

  /** 对外只读快照：故意不包含 token 字段，便于安全打印与诊断。 */
  getState(): LocalSenseVoiceProcessManagerState {
    const pid = typeof this.child?.pid === "number" ? this.child.pid : null;
    return {
      running: this.isRunning(),
      starting: this.startPromise !== null,
      pid,
      url: this.activeEndpoint?.url ?? null,
      port: this.activePort,
      version: this.activeEndpoint?.version ?? null,
      activeSessionCount: this.activeSessions.size,
      generation: this.generation,
      keepAliveUntil: this.keepAliveUntil,
      keepAliveMinutes: this.keepAliveMinutes,
      authorityMode: this.authorityMode,
      disposed: this.disposed,
    };
  }

  setKeepAliveMinutes(minutes: number): void {
    this.keepAliveMinutes = clampKeepAliveMinutes(minutes);
    if (this.keepAliveTimer !== undefined) {
      this.scheduleKeepAlive();
    }
  }

  /**
   * 按需懒启动并登记活跃会话；并发调用共享同一次启动，存活期内直接复用同一端点。
   * 远端/standalone 或未安装运行时直接 fail-closed 抛 LocalSenseVoiceError。
   */
  async ensureStarted(sessionId = DEFAULT_SESSION_ID): Promise<LocalSenseVoiceEndpoint> {
    if (this.disposed) {
      throw new LocalSenseVoiceError("disposed", "local SenseVoice manager is disposed");
    }
    if (!this.isLocalAuthority()) {
      this.log("warn", "[local-sensevoice] start refused: desktop-local authority required", {
        authorityMode: this.authorityMode,
        isRemote: this.isRemote,
      });
      throw new LocalSenseVoiceError(
        "remote-fail-closed",
        "local SenseVoice daemon is only available in desktop-local authority",
      );
    }

    const alreadyActive = this.activeSessions.has(sessionId);
    this.activeSessions.add(sessionId);
    this.clearKeepAliveTimer();
    this.keepAliveUntil = null;

    if (this.isRunning() && this.activeEndpoint) {
      return this.activeEndpoint;
    }

    if (this.startPromise) {
      try {
        return await this.startPromise;
      } catch (error) {
        if (!alreadyActive) this.rollbackSession(sessionId);
        throw error;
      }
    }

    const promise = this.startDaemon();
    this.startPromise = promise;
    try {
      return await promise;
    } catch (error) {
      if (!alreadyActive) this.rollbackSession(sessionId);
      throw error;
    } finally {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    }
  }

  /** 释放活跃会话；所有会话结束后按 keepAliveMinutes 热保活，0 分钟立即终止。 */
  releaseSession(sessionId = DEFAULT_SESSION_ID): void {
    if (!this.activeSessions.delete(sessionId)) return;
    if (this.activeSessions.size === 0 && (this.isRunning() || this.startPromise !== null)) {
      if (this.isRunning()) {
        this.scheduleKeepAlive();
      }
    }
  }

  /** 切离 local-sensevoice 时立即杀进程树并清理，不等保活超期。 */
  async handleProviderChange(provider: string): Promise<void> {
    if (provider === LOCAL_SENSEVOICE_PROVIDER_ID) return;
    this.activeSessions.clear();
    await this.terminate("provider-changed");
  }

  /** 卸载引擎/模型前彻底终止运行中的守护进程并清理状态文件。 */
  async prepareForUninstall(): Promise<void> {
    this.activeSessions.clear();
    await this.terminate("uninstall");
  }

  /** 彻底终止进程树并清理 pid/lock 文件（幂等）。 */
  async terminate(reason = "terminate"): Promise<void> {
    this.clearKeepAliveTimer();
    this.keepAliveUntil = null;
    this.activeSessions.clear();
    const abortController = this.startupAbortController;
    this.startupAbortController = null;
    const child = this.child;
    this.child = undefined;
    this.activeEndpoint = null;
    this.activePort = null;
    this.generation += 1;

    if (abortController) abortController.abort();
    if (child) {
      await this.safeTerminateChild(child, reason);
    }
    this.cleanupStateFiles();
    this.log("info", "[local-sensevoice] daemon terminated", { reason });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.terminate("dispose");
  }

  private rollbackSession(sessionId: string): void {
    this.activeSessions.delete(sessionId);
    if (this.activeSessions.size === 0 && this.isRunning()) {
      this.scheduleKeepAlive();
    }
  }

  private async resolveValidatedRuntime(): Promise<LocalSenseVoiceRuntimePaths> {
    const runtime = this.resolveRuntimeImpl
      ? await this.resolveRuntimeImpl()
      : this.resolveRuntimeFromEnv();
    if (
      !runtime ||
      !runtime.executablePath ||
      !runtime.modelPath ||
      !runtime.tokensPath ||
      !this.existsImpl(runtime.executablePath) ||
      !this.existsImpl(runtime.modelPath) ||
      !this.existsImpl(runtime.tokensPath) ||
      (runtime.vadModelPath !== undefined && !this.existsImpl(runtime.vadModelPath))
    ) {
      this.log("warn", "[local-sensevoice] runtime not installed", {
        hint: LOCAL_SENSEVOICE_INSTALL_HINT,
      });
      throw new LocalSenseVoiceError(
        "not_installed",
        `local SenseVoice runtime is not installed. ${LOCAL_SENSEVOICE_INSTALL_HINT}`,
      );
    }
    return runtime;
  }

  private resolveRuntimeFromEnv(): LocalSenseVoiceRuntimePaths | null {
    const executablePath = this.env[LOCAL_SENSEVOICE_BIN_PATH_ENV]?.trim();
    const modelPath = this.env[LOCAL_SENSEVOICE_MODEL_PATH_ENV]?.trim();
    const tokensPath = this.env[LOCAL_SENSEVOICE_TOKENS_PATH_ENV]?.trim();
    const vadModelPath = this.env[LOCAL_SENSEVOICE_VAD_MODEL_PATH_ENV]?.trim();
    if (!executablePath || !modelPath || !tokensPath) return null;
    return {
      version: "env",
      executablePath,
      modelPath,
      tokensPath,
      ...(vadModelPath ? { vadModelPath } : {}),
    };
  }

  private async startDaemon(): Promise<LocalSenseVoiceEndpoint> {
    const myGeneration = (this.generation += 1);
    const runtime = await this.resolveValidatedRuntime();
    this.ensureGenerationCurrent(myGeneration);

    // 清理残留状态：若发现上次崩溃遗留的存活孤儿进程，无法找回内存中的一次性 token，
    // 因此必须终止孤儿进程而不是盲目复用，再以新端口和新 token 重新拉起。
    this.cleanupOrphanedPidAndState();

    let port: number;
    try {
      port = await this.allocatePortImpl();
    } catch (error) {
      throw this.createStartupError("allocate-port", error);
    }
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new LocalSenseVoiceError(
        "startup_failed",
        `allocated port is invalid: ${String(port)}`,
      );
    }
    this.ensureGenerationCurrent(myGeneration);

    const token = this.generateTokenImpl();
    if (!token || !token.trim()) {
      throw new LocalSenseVoiceError("startup_failed", "generated auth token is empty");
    }
    this.rememberTokenForRedaction(token);

    const url = `ws://${LOCAL_SENSEVOICE_HOST}:${port}`;
    const args = this.buildArgsImpl({
      host: LOCAL_SENSEVOICE_HOST,
      port,
      runtime,
    });
    const abortController = new AbortController();
    this.startupAbortController = abortController;

    let child: ChildProcess;
    try {
      child = this.spawnImpl(runtime.executablePath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...this.env,
          // 私有 Bearer Token 仅经环境变量传递，避免出现在命令行参数 / 进程列表中。
          [LOCAL_SENSEVOICE_AUTH_TOKEN_ENV]: token,
        },
      });
    } catch (error) {
      if (this.startupAbortController === abortController) this.startupAbortController = null;
      throw this.createStartupError("spawn", error);
    }

    // 严禁把子进程 stdout/stderr 写入日志（ASR 运行时可能打印用户语音原文）。
    child.stdout?.on("data", () => undefined);
    child.stderr?.on("data", () => undefined);

    if (myGeneration !== this.generation || this.disposed) {
      if (this.startupAbortController === abortController) this.startupAbortController = null;
      await this.safeTerminateChild(child, "start-cancelled");
      throw new LocalSenseVoiceError("aborted", "local SenseVoice startup aborted");
    }

    this.child = child;
    this.activePort = port;
    this.writeStateFiles(child.pid);

    // 使用可变容器避免 TS 控制流分析忽略事件回调中的赋值而将变量收窄为 null/never。
    const earlyExit: { error: LocalSenseVoiceError | null } = { error: null };
    const onEarlyError = (error: Error) => {
      if (myGeneration !== this.generation) return;
      earlyExit.error = this.createStartupError("child-error", error);
      abortController.abort();
    };
    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (myGeneration !== this.generation) return;
      earlyExit.error = new LocalSenseVoiceError(
        "startup_failed",
        `local SenseVoice exited before ready (code=${String(code)}, signal=${String(signal)})`,
      );
      abortController.abort();
    };
    child.once("error", onEarlyError);
    child.once("exit", onEarlyExit);

    const readyTimer = this.setTimerImpl(() => {
      if (myGeneration !== this.generation) return;
      abortController.abort();
    }, this.readyTimeoutMs);

    try {
      await this.waitForReadyImpl(
        { url, token, host: LOCAL_SENSEVOICE_HOST, port },
        abortController.signal,
      );
    } catch (error) {
      child.removeListener("error", onEarlyError);
      child.removeListener("exit", onEarlyExit);
      this.clearTimerImpl(readyTimer);
      if (this.startupAbortController === abortController) this.startupAbortController = null;
      if (this.child === child) {
        this.child = undefined;
        this.activePort = null;
      }
      await this.safeTerminateChild(child, "startup-failed");
      this.cleanupStateFiles();
      if (myGeneration !== this.generation || this.disposed) {
        throw new LocalSenseVoiceError("aborted", "local SenseVoice startup aborted");
      }
      if (earlyExit.error) {
        this.log("warn", "[local-sensevoice] daemon failed during startup", {
          port,
          version: runtime.version,
          reason: earlyExit.error.message,
        });
        throw earlyExit.error;
      }
      throw this.createStartupError("wait-ready", error);
    }

    this.clearTimerImpl(readyTimer);
    child.removeListener("error", onEarlyError);
    child.removeListener("exit", onEarlyExit);
    if (this.startupAbortController === abortController) this.startupAbortController = null;

    if (myGeneration !== this.generation || this.disposed) {
      if (this.child === child) {
        this.child = undefined;
        this.activePort = null;
      }
      await this.safeTerminateChild(child, "start-cancelled-after-ready");
      this.cleanupStateFiles();
      throw new LocalSenseVoiceError("aborted", "local SenseVoice startup aborted");
    }

    const endpoint: LocalSenseVoiceEndpoint = {
      url,
      token,
      pid: typeof child.pid === "number" ? child.pid : null,
      version: runtime.version,
    };
    this.activeEndpoint = endpoint;

    child.once("error", (error) => {
      if (myGeneration !== this.generation) return;
      this.log("warn", "[local-sensevoice] daemon error", {
        pid: child.pid ?? null,
        errorType: error instanceof Error ? error.name : "unknown",
        message: error instanceof Error ? error.message : String(error),
      });
      if (this.child === child) {
        this.child = undefined;
        this.activeEndpoint = null;
        this.activePort = null;
      }
      this.clearKeepAliveTimer();
      this.keepAliveUntil = null;
      this.cleanupStateFiles();
    });
    child.once("exit", (code, signal) => {
      if (myGeneration !== this.generation) return;
      this.log("info", "[local-sensevoice] daemon exited", {
        pid: child.pid ?? null,
        code,
        signal,
      });
      if (this.child === child) {
        this.child = undefined;
        this.activeEndpoint = null;
        this.activePort = null;
      }
      this.clearKeepAliveTimer();
      this.keepAliveUntil = null;
      this.cleanupStateFiles();
    });

    this.log("info", "[local-sensevoice] daemon started", {
      pid: endpoint.pid,
      port,
      version: runtime.version,
    });

    if (this.activeSessions.size === 0) {
      this.scheduleKeepAlive();
    }
    return endpoint;
  }

  private ensureGenerationCurrent(expectedGeneration: number): void {
    if (this.disposed || expectedGeneration !== this.generation) {
      throw new LocalSenseVoiceError("aborted", "local SenseVoice startup aborted");
    }
  }

  private createStartupError(stage: string, error: unknown): LocalSenseVoiceError {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const scrubbed = scrubTokens(rawMessage, this.knownTokens);
    this.log("error", "[local-sensevoice] startup failed", {
      stage,
      errorType: error instanceof Error ? error.name : "unknown",
      message: scrubbed,
    });
    return new LocalSenseVoiceError(
      "startup_failed",
      `local SenseVoice startup failed (${stage}): ${scrubbed}`,
    );
  }

  private async safeTerminateChild(child: ChildProcess, reason: string): Promise<void> {
    try {
      await this.terminateImpl(child);
    } catch (error) {
      this.log("warn", "[local-sensevoice] terminate process tree failed", {
        reason,
        errorType: error instanceof Error ? error.name : "unknown",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private scheduleKeepAlive(): void {
    this.clearKeepAliveTimer();
    if (!this.isRunning()) return;
    if (this.keepAliveMinutes <= 0) {
      void this.terminate("keepalive-zero");
      return;
    }
    const delayMs = this.keepAliveMinutes * 60_000;
    this.keepAliveUntil = this.now() + delayMs;
    const expectedGeneration = this.generation;
    this.keepAliveTimer = this.setTimerImpl(() => {
      this.keepAliveTimer = undefined;
      if (expectedGeneration !== this.generation) return;
      if (this.activeSessions.size > 0) return;
      void this.terminate("keepalive-expired");
    }, delayMs);
  }

  private clearKeepAliveTimer(): void {
    if (this.keepAliveTimer !== undefined) {
      this.clearTimerImpl(this.keepAliveTimer);
      this.keepAliveTimer = undefined;
    }
  }

  private getPidFilePath(): string {
    return `${this.stateBasePath}.pid`;
  }

  private getLockFilePath(): string {
    return `${this.stateBasePath}.lock`;
  }

  private readPidFile(path: string): number | undefined {
    try {
      const parsed = Number(this.readFileImpl(path).trim());
      return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private writeStateFiles(pid: number | undefined): void {
    try {
      this.mkdirImpl(this.stateDir);
      // 仅写 pid 与时间戳，严禁把私有 Bearer Token 落盘。
      if (typeof pid === "number" && pid > 0) {
        this.writeFileImpl(this.getPidFilePath(), String(pid));
      }
      this.writeFileImpl(this.getLockFilePath(), String(this.now()));
    } catch (error) {
      this.log("warn", "[local-sensevoice] write state files failed", {
        errorType: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  private cleanupOrphanedPidAndState(): void {
    try {
      const pidFile = this.getPidFilePath();
      if (this.existsImpl(pidFile)) {
        const orphanPid = this.readPidFile(pidFile);
        if (orphanPid !== undefined && this.isPidAliveImpl(orphanPid)) {
          this.log("warn", "[local-sensevoice] terminating orphaned daemon", {
            pid: orphanPid,
          });
          try {
            this.killPidImpl(orphanPid);
          } catch (error) {
            this.log("warn", "[local-sensevoice] kill orphaned daemon failed", {
              pid: orphanPid,
              errorType: error instanceof Error ? error.name : "unknown",
            });
          }
        }
        this.rmImpl(pidFile);
      }
      const lockFile = this.getLockFilePath();
      if (this.existsImpl(lockFile)) this.rmImpl(lockFile);
    } catch (error) {
      this.log("warn", "[local-sensevoice] orphan cleanup failed", {
        errorType: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  private cleanupStateFiles(): void {
    try {
      const pidFile = this.getPidFilePath();
      if (this.existsImpl(pidFile)) this.rmImpl(pidFile);
      const lockFile = this.getLockFilePath();
      if (this.existsImpl(lockFile)) this.rmImpl(lockFile);
    } catch (error) {
      this.log("warn", "[local-sensevoice] state cleanup failed", {
        errorType: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  private rememberTokenForRedaction(token: string): void {
    if (this.knownTokens.includes(token)) return;
    this.knownTokens.push(token);
    if (this.knownTokens.length > MAX_TRACKED_TOKENS) {
      this.knownTokens.shift();
    }
  }

  private log(
    level: keyof LocalSenseVoiceLogger,
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    const fn = this.logger?.[level];
    if (!fn) return;
    const safeMessage = scrubTokens(message, this.knownTokens);
    const safeMeta = sanitizeMeta(meta, this.knownTokens);
    if (safeMeta) fn(safeMessage, safeMeta);
    else fn(safeMessage);
  }
}

export function createLocalSenseVoiceProcessManager(
  options: LocalSenseVoiceProcessManagerOptions,
): LocalSenseVoiceProcessManager {
  return new LocalSenseVoiceProcessManager(options);
}
