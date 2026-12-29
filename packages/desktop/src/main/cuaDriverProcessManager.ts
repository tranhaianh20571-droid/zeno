// 机器级 cua-driver 守护进程单例：desktop-local 守卫、受管 Capability Manifest v3 + policy 注入、
// ensureStarted() 返回 { executablePath, socketPath, generation }、markCallStart/markCallEnd 活跃调用计数、
// cuaKeepAliveMinutes（0–10，默认 3，0 立即回收）空闲回收、关总开关/退出立即杀进程树与 stale 清理。
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CUA_DRIVER_DISABLE_PERCEPTION_ENV,
  CUA_KEEP_ALIVE_DEFAULT_MINUTES,
  CUA_KEEP_ALIVE_MAX_MINUTES,
  CUA_KEEP_ALIVE_MIN_MINUTES,
  type CuaDriverDoctorResult,
} from "@zcode/shared";
import { terminateProcessTreeAndWait } from "@zcode/services/node";
import { buildCuaCapabilityManifestV3, buildCuaDesktopPolicyYaml } from "./cuaCapabilityManifest.js";
import {
  CUA_DRIVER_PATH_ENV,
  cuaDriverStateFileBase,
  defaultProbeSocketReady,
  parseUpstreamDoctorJson,
  resolveCuaDriverExecutable,
  resolveCuaDriverPipePath,
  resolveManagedCuaDriverExecutable,
  safeTmpDir,
  type CuaDriverExecutableResolution,
  type CuaDriverExecutableSource,
} from "./cuaDriverRuntimePaths.js";

export {
  CUA_DRIVER_PATH_ENV,
  parseUpstreamDoctorJson,
  resolveCuaDriverExecutable,
  resolveCuaDriverPipePath,
  resolveManagedCuaDriverExecutable,
  type CuaDriverExecutableResolution,
  type CuaDriverExecutableSource,
};

/** 上游 trycua/cua 嵌入式模式开关（仅用于 `serve`；`mcp` 一旦带它或 --embedded 会回落到全量 legacy 工具表）。 */
export const CUA_DRIVER_UPSTREAM_EMBEDDED_ENV = "CUA_DRIVER_EMBEDDED";
/** 上游可选 perception worker 覆盖环境变量；启动守护进程时强制剥离，严禁 AGPL 组件注入。 */
export const CUA_DRIVER_UPSTREAM_PERCEPTION_BIN_ENV = "CUA_PERCEPTION_BIN";
export const CUA_DRIVER_PERMISSION_MODE_ENV = "CUA_DRIVER_PERMISSION_MODE";
export const CUA_DRIVER_CAPABILITY_MANIFEST_FILE_ENV = "CUA_DRIVER_CAPABILITY_MANIFEST_FILE";
export const CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED_ENV = "CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED";
export const CUA_DRIVER_POLICY_FILE_ENV = "CUA_DRIVER_POLICY_FILE";
export const CUA_DESKTOP_LOCAL_AUTHORITY_MODE = "desktop-local";
export const CUA_DRIVER_DEFAULT_APPS_AGPL_FORBIDDEN_NOTE =
  "Embedded cua-driver must be the MIT build; AGPL cua-perception is never loaded.";
export const CUA_DRIVER_INSTALL_HINT =
  "Install MIT cua-driver in Settings → Computer Use, or set ZCODE_CUA_DRIVER_PATH.";

const DOCTOR_TIMEOUT_MS = 5_000;
const DEFAULT_SOCKET_READY_TIMEOUT_MS = 6_000;
const SOCKET_PROBE_INTERVAL_MS = 80;
const MAX_SPAWNS_PER_WINDOW = 5;
const SPAWN_RATE_WINDOW_MS = 60_000;

export interface CuaDriverProcessManagerLogger {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface CuaDriverEnsureStartedResult {
  readonly executablePath: string;
  readonly socketPath: string;
  readonly pipePath: string;
  readonly generation: number;
  readonly pid: number | null;
}

export interface CuaDriverProcessManagerOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** 一键安装托管根目录（`{dataBaseDir}/.zcode/tools/cua-driver/`）。 */
  dataBaseDir?: string | (() => string);
  resourcesPath?: string;
  /** Host 权威模式：仅 `desktop-local` 允许启动本机驱动；其余（远端/standalone）恒 fail-closed。 */
  serviceAuthorityMode: string;
  /** 额外远端守卫：远端 workspace / SSH / WSL / Docker 恒 fail-closed。 */
  isRemote?: boolean;
  pipePath?: string;
  username?: string;
  tmpDir?: string;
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
  /** doctor 探活实现（测试注入）；缺省执行 `cua-driver doctor --json`。 */
  probeDoctor?: (executablePath: string) => Promise<Partial<CuaDriverDoctorResult>>;
  /** 停止守护进程前回调（Main 懒启桥用来关闭共享 `cua-driver mcp` 代理连接）；有界等待 1.5s。 */
  onBeforeStop?: (reason: string) => Promise<void> | void;
  /** socket/pipe 可连接探测（测试注入）；缺省 net.connect 后立刻断开。 */
  probeSocketReady?: (socketPath: string, platform: NodeJS.Platform) => Promise<boolean>;
  logger?: CuaDriverProcessManagerLogger;
}

export interface CuaDriverProcessManagerState {
  readonly running: boolean;
  readonly pid: number | null;
  readonly reusedPid: boolean;
  readonly attachmentCount: number;
  readonly activeCallCount: number;
  readonly generation: number;
  readonly keepAliveUntil: number | null;
  readonly keepAliveMinutes: number;
  readonly cuaEnabled: boolean;
  readonly authorityMode: string;
  readonly executablePath: string | null;
  readonly pipePath: string;
  readonly manifestPath: string | null;
  readonly policyPath: string | null;
}

export class CuaDriverProcessManager {
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly getDataBaseDir: (() => string) | undefined;
  private readonly resourcesPath?: string;
  private readonly authorityMode: string;
  private readonly isRemote: boolean;
  private readonly pipePath: string;
  private readonly spawnImpl: typeof spawn;
  private readonly existsImpl: (path: string) => boolean;
  private readonly readFileImpl: (path: string) => string;
  private readonly writeFileImpl: (path: string, data: string) => void;
  private readonly useNativeFsWrite: boolean;
  private readonly rmImpl: (path: string) => void;
  private readonly mkdirImpl: (path: string) => void;
  private readonly now: () => number;
  private readonly setTimerImpl: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimerImpl: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly probeDoctorImpl: (executablePath: string) => Promise<Partial<CuaDriverDoctorResult>>;
  private lastDoctor: CuaDriverDoctorResult | undefined;
  private readonly isPidAliveImpl: (pid: number) => boolean;
  private readonly killPidImpl: (pid: number) => void;
  private readonly terminateImpl: (child: ChildProcess) => Promise<unknown>;
  private readonly onBeforeStopImpl?: (reason: string) => Promise<void> | void;
  private readonly probeSocketReadyImpl: (socketPath: string, platform: NodeJS.Platform) => Promise<boolean>;
  private readonly logger?: CuaDriverProcessManagerLogger;

  private child: ChildProcess | undefined;
  private externalPid: number | undefined;
  private generation = 0;
  private readonly attachments = new Set<string>();
  private activeCallCount = 0;
  private keepAliveTimer: ReturnType<typeof setTimeout> | undefined;
  private keepAliveUntil: number | null = null;
  private keepAliveMinutes: number;
  private cuaEnabled = false;
  private disposed = false;
  private resolvedExecutablePath: string | undefined;
  private manifestPath: string | undefined;
  private policyPath: string | undefined;
  private readonly recentSpawnTimestamps: number[] = [];
  private terminateChain: Promise<void> = Promise.resolve();

  constructor(options: CuaDriverProcessManagerOptions) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.getDataBaseDir = options.dataBaseDir
      ? typeof options.dataBaseDir === "function"
        ? options.dataBaseDir
        : () => options.dataBaseDir as string
      : undefined;
    this.resourcesPath = options.resourcesPath;
    this.authorityMode = options.serviceAuthorityMode;
    this.isRemote = options.isRemote === true;
    this.pipePath =
      options.pipePath ??
      resolveCuaDriverPipePath({
        platform: this.platform,
        ...(options.username ? { username: options.username } : {}),
        ...(options.tmpDir ? { tmpDir: options.tmpDir } : {}),
      });
    this.spawnImpl = options.spawn ?? spawn;
    this.existsImpl = options.existsSync ?? existsSync;
    this.readFileImpl = options.readFileSync ?? ((path) => readFileSync(path, "utf8"));
    this.writeFileImpl = options.writeFileSync ?? ((path, data) => writeFileSync(path, data, "utf8"));
    this.useNativeFsWrite = !options.writeFileSync;
    this.rmImpl = options.rmSync ?? ((path) => rmSync(path, { force: true }));
    this.mkdirImpl = options.mkdirSync ?? ((path) => mkdirSync(path, { recursive: true }));
    this.now = options.now ?? Date.now;
    this.setTimerImpl = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimerImpl = options.clearTimer ?? ((timer) => clearTimeout(timer));
    this.probeDoctorImpl = options.probeDoctor ?? ((executablePath) => this.probeDoctorProcess(executablePath));
    this.isPidAliveImpl = options.isPidAlive ?? defaultIsPidAlive;
    this.killPidImpl = options.killPid ?? defaultKillPid;
    this.terminateImpl =
      options.terminateProcessTree ??
      ((child) => terminateProcessTreeAndWait(child, { forceAfterMs: 2_000, waitAfterForceMs: 1_500 }));
    this.onBeforeStopImpl = options.onBeforeStop;
    this.probeSocketReadyImpl = options.probeSocketReady ?? defaultProbeSocketReady;
    this.logger = options.logger;
    this.keepAliveMinutes = CUA_KEEP_ALIVE_DEFAULT_MINUTES;
  }

  /** Host / Main 懒启桥接入的私有 socket 地址。 */
  getControlPipePath(): string {
    return this.pipePath;
  }

  getSocketPath(): string {
    return this.pipePath;
  }

  getManifestPath(): string | undefined {
    return this.manifestPath;
  }

  /** 返回受管 `capabilities.yaml` 路径（尚未写过时立即按当前 `dataBaseDir` 落盘并返回）。 */
  getCapabilityManifestPath(): string | undefined {
    if (!this.manifestPath) {
      try {
        this.ensureManagedConfigFilesSync();
      } catch {
        return undefined;
      }
    }
    return this.manifestPath;
  }

  /** `ensureStartedReady()` 的别名：等待守护进程私有 pipe/socket 可连接后返回 `{ executablePath, socketPath, pipePath, generation }`。 */
  async ensureDaemonReady(options: { timeoutMs?: number } = {}): Promise<CuaDriverEnsureStartedResult | null> {
    return await this.ensureStartedReady(options);
  }

  getPolicyPath(): string | undefined {
    return this.policyPath;
  }

  getActiveCallCount(): number {
    return this.activeCallCount;
  }

  isCuaEnabled(): boolean {
    return this.cuaEnabled;
  }

  getState(): CuaDriverProcessManagerState {
    const childPid = this.child?.pid;
    const pid = typeof childPid === "number" ? childPid : (this.externalPid ?? null);
    return {
      running: this.isRunning(),
      pid,
      reusedPid: this.externalPid !== undefined,
      attachmentCount: this.attachments.size,
      activeCallCount: this.activeCallCount,
      generation: this.generation,
      keepAliveUntil: this.keepAliveUntil,
      keepAliveMinutes: this.keepAliveMinutes,
      cuaEnabled: this.cuaEnabled,
      authorityMode: this.authorityMode,
      executablePath: this.resolvedExecutablePath ?? null,
      pipePath: this.pipePath,
      manifestPath: this.manifestPath ?? null,
      policyPath: this.policyPath ?? null,
    };
  }

  isLocalAuthority(): boolean {
    return this.authorityMode === CUA_DESKTOP_LOCAL_AUTHORITY_MODE && !this.isRemote;
  }

  isRunning(): boolean {
    if (this.child && this.child.exitCode === null && this.child.killed !== true) return true;
    return this.externalPid !== undefined;
  }

  setSettings(input: { cuaEnabled?: boolean; cuaKeepAliveMinutes?: number }): void {
    if (input.cuaEnabled !== undefined) this.cuaEnabled = input.cuaEnabled === true;
    if (input.cuaKeepAliveMinutes !== undefined && Number.isFinite(input.cuaKeepAliveMinutes)) {
      this.keepAliveMinutes = Math.max(
        CUA_KEEP_ALIVE_MIN_MINUTES,
        Math.min(CUA_KEEP_ALIVE_MAX_MINUTES, Math.round(input.cuaKeepAliveMinutes)),
      );
    }
    if (!this.cuaEnabled) {
      void this.terminate("cua-disabled");
      return;
    }
    if (this.keepAliveTimer !== undefined && this.activeCallCount === 0 && this.attachments.size === 0) {
      this.scheduleKeepAlive();
    }
  }

  attach(attachmentId: string): boolean {
    if (this.disposed || !this.isLocalAuthority() || !this.cuaEnabled) return false;
    this.attachments.add(attachmentId);
    this.clearKeepAliveTimer();
    this.keepAliveUntil = null;
    return this.ensureStarted() !== null;
  }

  detach(attachmentId: string): void {
    if (!this.attachments.delete(attachmentId)) return;
    if (this.attachments.size === 0 && this.activeCallCount === 0 && this.isRunning()) {
      this.scheduleKeepAlive();
    }
  }

  /** 工具调用开始计数：活跃期间绝不空闲回收。返回 false 表示当前门控拒绝执行 CUA 调用。 */
  markCallStart(): boolean {
    if (this.disposed || !this.isLocalAuthority() || !this.cuaEnabled) return false;
    this.activeCallCount += 1;
    this.clearKeepAliveTimer();
    this.keepAliveUntil = null;
    return true;
  }

  /** 工具调用结束计数：最后一次调用结束后启动 `cuaKeepAliveMinutes` 倒计时（0 立即回收）。 */
  markCallEnd(): void {
    this.activeCallCount = Math.max(0, this.activeCallCount - 1);
    if (this.activeCallCount === 0 && this.attachments.size === 0 && this.isRunning()) {
      this.scheduleKeepAlive();
    }
  }

  async withActivity<T>(run: () => Promise<T>): Promise<T> {
    const admitted = this.markCallStart();
    try {
      return await run();
    } finally {
      if (admitted) this.markCallEnd();
    }
  }

  /**
   * 确保守护进程运行（同步返回 `{ executablePath, socketPath, generation }` 或 null）。
   * 每次新拉起守护进程递增 `generation`；已存活复用时保持同一 `generation`。
   * 若需等待私有 socket 真正可连接，请使用 `ensureStartedReady()`。
   */
  ensureStarted(): CuaDriverEnsureStartedResult | null {
    if (this.disposed || !this.isLocalAuthority() || !this.cuaEnabled) return null;
    if (this.isRunning()) {
      return {
        executablePath: this.resolvedExecutablePath ?? "",
        socketPath: this.pipePath,
        pipePath: this.pipePath,
        generation: this.generation,
        pid: this.getState().pid,
      };
    }
    const dataBaseDir = this.getDataBaseDir?.();
    const resolution = resolveCuaDriverExecutable({
      env: this.env,
      ...(dataBaseDir ? { dataBaseDir } : {}),
      platform: this.platform,
      ...(this.resourcesPath ? { resourcesPath: this.resourcesPath } : {}),
      existsSync: this.existsImpl,
      readFileSync: this.readFileImpl,
    });
    if (!resolution.path || !this.existsImpl(resolution.path)) {
      this.logger?.warn?.("[cua-driver] executable not found", {
        path: resolution.path ?? null,
        hint: CUA_DRIVER_INSTALL_HINT,
      });
      return null;
    }
    if (!this.checkSpawnRateLimit()) return null;
    this.resolvedExecutablePath = resolution.path;
    try {
      this.ensureManagedConfigFilesSync();
    } catch (error) {
      this.logger?.error?.("[cua-driver] failed to write managed capability files", {
        errorType: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    this.cleanupStaleState();
    const pidFile = this.getPidFilePath();
    if (this.existsImpl(pidFile)) {
      const existingPid = this.readPidFile(pidFile);
      if (existingPid !== undefined && this.isPidAliveImpl(existingPid)) {
        this.externalPid = existingPid;
        this.logger?.info?.("[cua-driver] reusing existing daemon", { pid: existingPid });
        return {
          executablePath: resolution.path,
          socketPath: this.pipePath,
          pipePath: this.pipePath,
          generation: this.generation,
          pid: existingPid,
        };
      }
      this.rmImpl(pidFile);
    }
    return this.spawnDaemon(resolution.path);
  }

  /** 确保守护进程拉起且私有 pipe/socket 可连接（超时强杀并返回 null，绝不无限重启）。 */
  async ensureStartedReady(options: { timeoutMs?: number } = {}): Promise<CuaDriverEnsureStartedResult | null> {
    const handle = this.ensureStarted();
    if (!handle || !this.isRunning()) return handle;
    const timeoutMs = options.timeoutMs ?? DEFAULT_SOCKET_READY_TIMEOUT_MS;
    const deadline = this.now() + timeoutMs;
    while (this.now() < deadline) {
      if (!this.isRunning() || this.disposed || !this.cuaEnabled) return null;
      if (await this.probeSocketReadyImpl(this.pipePath, this.platform)) return handle;
      await new Promise<void>((done) => {
        const timer = setTimeout(done, SOCKET_PROBE_INTERVAL_MS);
        timer.unref?.();
      });
    }
    this.logger?.warn?.("[cua-driver] daemon socket not ready before timeout, terminating", {
      pipePath: this.pipePath,
      timeoutMs,
    });
    await this.terminate("socket-ready-timeout");
    return null;
  }

  private checkSpawnRateLimit(): boolean {
    const nowTs = this.now();
    while (this.recentSpawnTimestamps.length > 0 && nowTs - this.recentSpawnTimestamps[0]! > SPAWN_RATE_WINDOW_MS) {
      this.recentSpawnTimestamps.shift();
    }
    if (this.recentSpawnTimestamps.length >= MAX_SPAWNS_PER_WINDOW) {
      this.logger?.warn?.("[cua-driver] spawn rate limit reached (preventing crash restart loop)");
      return false;
    }
    return true;
  }

  private currentToolRoot(): string | undefined {
    const dataBaseDir = this.getDataBaseDir?.();
    // 未注入 dataBaseDir 时（例如仅配置 ZCODE_CUA_DRIVER_PATH / resourcesPath）回退到系统临时受管目录，确保证书与策略仍生效。
    return dataBaseDir ? join(dataBaseDir, ".zcode", "tools", "cua-driver") : join(safeTmpDir(), "zcode-cua-driver-managed");
  }

  private ensureManagedConfigFilesSync(): void {
    const toolRoot = this.currentToolRoot();
    if (!toolRoot) return;
    this.mkdirImpl(toolRoot);
    this.manifestPath = join(toolRoot, "capabilities.yaml");
    this.policyPath = join(toolRoot, "policy.yaml");
    this.writeFileImplIfChanged(this.manifestPath, buildCuaCapabilityManifestV3());
    this.writeFileImplIfChanged(this.policyPath, buildCuaDesktopPolicyYaml());
  }

  private writeFileImplIfChanged(path: string, content: string): void {
    try {
      if (this.existsImpl(path) && this.readFileImpl(path) === content) return;
    } catch {
      // overwrite
    }
    if (this.useNativeFsWrite) {
      const tmp = `${path}.${randomUUID()}.tmp`;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(tmp, content, "utf8");
      renameSync(tmp, path);
    } else {
      this.writeFileImpl(path, content);
    }
  }

  private buildChildEnv(): NodeJS.ProcessEnv {
    const childEnv: NodeJS.ProcessEnv = {
      ...this.env,
      [CUA_DRIVER_UPSTREAM_EMBEDDED_ENV]: "1",
      [CUA_DRIVER_DISABLE_PERCEPTION_ENV]: "1",
      [CUA_DRIVER_PERMISSION_MODE_ENV]: "standard",
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
      CUA_DRIVER_RS_UPDATE_CHECK: "0",
    };
    delete childEnv[CUA_DRIVER_UPSTREAM_PERCEPTION_BIN_ENV];
    // standard 模式下若注入仅含 allow.tools 的 capabilities.yaml，
    // 窗口发现会被误拦并报 `protected resource is outside the capability manifest`；仅保留 policy.yaml。
    delete childEnv[CUA_DRIVER_CAPABILITY_MANIFEST_FILE_ENV];
    delete childEnv[CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED_ENV];
    if (this.policyPath) {
      childEnv[CUA_DRIVER_POLICY_FILE_ENV] = this.policyPath;
    }
    return childEnv;
  }

  private spawnDaemon(executablePath: string): CuaDriverEnsureStartedResult | null {
    this.recentSpawnTimestamps.push(this.now());
    this.generation += 1;
    const childGeneration = this.generation;
    let child: ChildProcess;
    try {
      child = this.spawnImpl(executablePath, ["serve", "--embedded", "--socket", this.pipePath], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: this.buildChildEnv(),
      });
    } catch (error) {
      this.logger?.error?.("[cua-driver] spawn failed", { errorType: String(error) });
      return null;
    }
    this.child = child;
    this.externalPid = undefined;
    this.writeStateFiles(child.pid);
    child.once("error", (error) => {
      if (childGeneration !== this.generation) return;
      this.logger?.warn?.("[cua-driver] daemon error", { errorType: error.message });
      if (this.child === child) this.child = undefined;
      this.clearKeepAliveTimer();
      this.keepAliveUntil = null;
      this.removeStateFiles();
      if (this.platform !== "win32" && this.existsImpl(this.pipePath)) this.rmImpl(this.pipePath);
    });
    child.once("exit", (code, signal) => {
      if (childGeneration !== this.generation) return;
      this.logger?.info?.("[cua-driver] daemon exited", { code, signal });
      if (this.child === child) this.child = undefined;
      // 意外退出同样递增 generation，使懒启桥持有的旧共享 mcp 连接立即判定为跨代失效。
      this.generation += 1;
      this.clearKeepAliveTimer();
      this.keepAliveUntil = null;
      this.removeStateFiles();
      if (this.platform !== "win32" && this.existsImpl(this.pipePath)) this.rmImpl(this.pipePath);
    });
    this.logger?.info?.("[cua-driver] daemon started", {
      pid: child.pid ?? null,
      generation: childGeneration,
      pipePath: this.pipePath,
    });
    return {
      executablePath,
      socketPath: this.pipePath,
      pipePath: this.pipePath,
      generation: childGeneration,
      pid: child.pid ?? null,
    };
  }

  getLastDoctor(): CuaDriverDoctorResult | undefined {
    return this.lastDoctor;
  }

  async doctor(): Promise<CuaDriverDoctorResult> {
    const base = { platform: this.platform, agplPerceptionLoaded: false as const, checkedAt: this.now() };
    if (!this.isLocalAuthority()) return { ...base, available: false, status: "remote_blocked", authority: "remote-fail-closed", reason: "cua-driver is only available in desktop-local authority" };
    if (!this.cuaEnabled) return { ...base, available: false, status: "disabled", authority: "disabled", reason: "Computer Use is disabled (cuaEnabled=false)." };
    const dataBaseDir = this.getDataBaseDir?.();
    const resolution = resolveCuaDriverExecutable({
      env: this.env, ...(dataBaseDir ? { dataBaseDir } : {}), platform: this.platform,
      ...(this.resourcesPath ? { resourcesPath: this.resourcesPath } : {}),
      existsSync: this.existsImpl, readFileSync: this.readFileImpl,
    });
    if (!resolution.path || !this.existsImpl(resolution.path)) {
      return (this.lastDoctor = { ...base, available: false, status: "not_installed", authority: "desktop-local", reason: resolution.path ? `未找到已配置的桌面驱动 cua-driver：${resolution.path}` : "未安装本地桌面驱动 cua-driver", installHint: CUA_DRIVER_INSTALL_HINT });
    }
    try {
      const probe = await this.probeDoctorImpl(resolution.path);
      if ((probe as { agplPerceptionLoaded?: unknown }).agplPerceptionLoaded === true || probe.status === "agpl_rejected") {
        return (this.lastDoctor = { ...base, available: false, status: "agpl_rejected", executablePath: resolution.path, authority: "desktop-local", reason: "AGPL cua-perception is forbidden; MIT cua-driver only" });
      }
      const available = probe.available === true;
      return (this.lastDoctor = {
        ...base, available, status: probe.status ?? (available ? "ready" : "pipe_error"),
        ...(probe.version ? { version: probe.version } : {}), executablePath: resolution.path,
        ...(probe.checks ? { checks: probe.checks } : {}), authority: "desktop-local",
        ...(probe.reason ? { reason: probe.reason } : {}), ...(available ? {} : { installHint: CUA_DRIVER_INSTALL_HINT }),
      });
    } catch (error) {
      return (this.lastDoctor = { ...base, available: false, status: "pipe_error", executablePath: resolution.path, authority: "desktop-local", reason: `doctor probe failed: ${String(error)}`, installHint: CUA_DRIVER_INSTALL_HINT });
    }
  }

  private probeDoctorProcess(executablePath: string): Promise<Partial<CuaDriverDoctorResult>> {
    return new Promise((done) => {
      let settled = false;
      let stdout = "";
      let child: ChildProcess | undefined;
      const finish = (value: Partial<CuaDriverDoctorResult>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (child) void this.terminateImpl(child).catch(() => undefined);
        done(value);
      };
      try {
        child = this.spawnImpl(executablePath, ["doctor", "--json"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: this.buildChildEnv() });
      } catch (error) {
        done({ available: false, status: "pipe_error", reason: `spawn failed: ${String(error)}` });
        return;
      }
      const timer = this.setTimerImpl(() => finish({ available: false, status: "pipe_error", reason: "doctor probe timeout" }), DOCTOR_TIMEOUT_MS);
      child.stdout?.on("data", (chunk: unknown) => { stdout += String(chunk); });
      child.once("error", (error) => finish({ available: false, status: "pipe_error", reason: `spawn error: ${error.message}` }));
      child.once("exit", (code) => finish(code !== 0 ? { available: false, status: "pipe_error", reason: `doctor exited with code ${code ?? "null"}` } : parseUpstreamDoctorJson(stdout)));
    });
  }

  /** 串行化停机：立即摘除运行句柄与 pid/lock，再关共享代理（onBeforeStop）、优雅停服并杀进程树。 */
  terminate(reason = "terminate"): Promise<void> {
    this.clearKeepAliveTimer();
    this.keepAliveUntil = null;
    const child = this.child;
    const externalPid = this.externalPid;
    this.child = undefined;
    this.externalPid = undefined;
    this.generation += 1;
    this.removeStateFiles();
    const run = this.terminateChain.then(() => this.doTerminate(reason, child, externalPid));
    this.terminateChain = run.catch(() => undefined);
    return run;
  }

  private async doTerminate(
    reason: string,
    child: ChildProcess | undefined,
    externalPid: number | undefined,
  ): Promise<void> {
    if (this.onBeforeStopImpl) {
      try {
        await Promise.race([
          Promise.resolve(this.onBeforeStopImpl(reason)),
          new Promise<void>((done) => {
            const t = setTimeout(done, 1_500);
            t.unref?.();
          }),
        ]);
      } catch {
        // ignore hook errors
      }
    }
    if (child) {
      try {
        await this.terminateImpl(child);
      } catch (error) {
        this.logger?.warn?.("[cua-driver] terminate process tree failed", { reason, error: String(error) });
      }
    } else if (externalPid !== undefined) {
      try {
        if (this.platform === "win32") {
          execFileSync("taskkill", ["/PID", String(externalPid), "/T", "/F"], { stdio: "ignore" });
        } else {
          this.killPidImpl(externalPid);
        }
      } catch {
        this.killPidImpl(externalPid);
      }
    }
    this.cleanupStaleState();
    this.logger?.info?.("[cua-driver] daemon terminated", { reason });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.attachments.clear();
    await this.terminate("dispose");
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
    const generation = this.generation;
    this.keepAliveTimer = this.setTimerImpl(() => {
      this.keepAliveTimer = undefined;
      this.keepAliveUntil = null;
      if (generation !== this.generation) return;
      if (this.activeCallCount > 0 || this.attachments.size > 0) return;
      void this.terminate("keepalive-expired");
    }, delayMs);
    const rawTimer = this.keepAliveTimer as unknown as { unref?: () => void };
    rawTimer.unref?.();
  }

  private clearKeepAliveTimer(): void {
    if (this.keepAliveTimer !== undefined) {
      this.clearTimerImpl(this.keepAliveTimer);
      this.keepAliveTimer = undefined;
    }
  }

  private getPidFilePath(): string {
    return `${cuaDriverStateFileBase(this.pipePath)}.pid`;
  }

  private getLockFilePath(): string {
    return `${cuaDriverStateFileBase(this.pipePath)}.lock`;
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
      this.mkdirImpl(safeTmpDir());
      if (typeof pid === "number" && pid > 0) this.writeFileImpl(this.getPidFilePath(), String(pid));
      this.writeFileImpl(this.getLockFilePath(), String(this.now()));
    } catch (error) {
      this.logger?.warn?.("[cua-driver] write state files failed", { error: String(error) });
    }
  }

  private removeStateFiles(): void {
    try {
      this.rmImpl(this.getPidFilePath());
      this.rmImpl(this.getLockFilePath());
    } catch {
      // ignore
    }
  }

  private cleanupStaleState(): void {
    try {
      const pidFile = this.getPidFilePath();
      const pidValue = this.existsImpl(pidFile) ? this.readPidFile(pidFile) : undefined;
      if (this.existsImpl(pidFile) && (pidValue === undefined || !this.isPidAliveImpl(pidValue))) {
        this.rmImpl(pidFile);
      }
      const lockFile = this.getLockFilePath();
      if (this.existsImpl(lockFile)) this.rmImpl(lockFile);
      if (this.platform !== "win32" && this.existsImpl(this.pipePath)) this.rmImpl(this.pipePath);
    } catch (error) {
      this.logger?.warn?.("[cua-driver] stale cleanup failed", { error: String(error) });
    }
  }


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
    // ignore
  }
}

export function createCuaDriverProcessManager(
  options: CuaDriverProcessManagerOptions,
): CuaDriverProcessManager {
  return new CuaDriverProcessManager(options);
}

