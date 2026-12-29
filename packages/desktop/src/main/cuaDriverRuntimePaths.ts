// cua-driver 可执行文件路径解析、doctor JSON 解析与私有 pipe/socket 路径纯辅助（供 cuaDriverProcessManager 复用与再导出）。
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { userInfo } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import type { CuaDriverDoctorResult } from "@zcode/shared";

export const CUA_DRIVER_PATH_ENV = "ZCODE_CUA_DRIVER_PATH";
const SAFE_VERSION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

export type CuaDriverExecutableSource = "env" | "managed" | "resources" | "path" | "none";

export interface CuaDriverExecutableResolution {
  readonly path?: string;
  readonly source: CuaDriverExecutableSource;
}

function resolvePathEnv(env: NodeJS.ProcessEnv): string {
  if (typeof env.PATH === "string") return env.PATH;
  if (typeof env.Path === "string") return env.Path;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "path" && typeof value === "string") return value;
  }
  return "";
}

function driverBinaryName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "cua-driver.exe" : "cua-driver";
}

function isInsideDirectory(parentDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidatePath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** 解析 `{dataBaseDir}/.zcode/tools/cua-driver/` 下已校验的托管可执行文件（防路径穿越）。 */
export function resolveManagedCuaDriverExecutable(options: {
  dataBaseDir?: string;
  platform?: NodeJS.Platform;
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string) => string;
}): string | undefined {
  if (!options.dataBaseDir) return undefined;
  const platform = options.platform ?? process.platform;
  const exists = options.existsSync ?? existsSync;
  const readFile = options.readFileSync ?? ((path: string) => readFileSync(path, "utf8"));
  const toolRoot = join(options.dataBaseDir, ".zcode", "tools", "cua-driver");
  const versionsDir = join(toolRoot, "versions");
  const manifestPath = join(toolRoot, "installed.json");
  if (!exists(manifestPath)) return undefined;
  try {
    const raw = JSON.parse(readFile(manifestPath)) as {
      toolId?: unknown;
      version?: unknown;
      executablePath?: unknown;
    };
    if (raw.toolId !== undefined && raw.toolId !== "cua-driver") return undefined;
    if (typeof raw.executablePath === "string") {
      if (raw.executablePath.trim() && isInsideDirectory(versionsDir, raw.executablePath) && exists(raw.executablePath)) {
        return raw.executablePath;
      }
      return undefined;
    }
    if (typeof raw.version === "string" && SAFE_VERSION_SEGMENT.test(raw.version)) {
      const candidate = join(versionsDir, raw.version, driverBinaryName(platform));
      if (isInsideDirectory(versionsDir, candidate) && exists(candidate)) return candidate;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** 路径解析顺序：ZCODE_CUA_DRIVER_PATH → {dataBaseDir}/.zcode/tools/cua-driver/ → resources/tools/cua-driver/ → PATH。 */
export function resolveCuaDriverExecutable(options: {
  env?: NodeJS.ProcessEnv;
  dataBaseDir?: string;
  platform?: NodeJS.Platform;
  resourcesPath?: string;
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string) => string;
}): CuaDriverExecutableResolution {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.existsSync ?? existsSync;
  const configured = env[CUA_DRIVER_PATH_ENV]?.trim();
  if (configured) return { path: configured, source: "env" };
  const managed = resolveManagedCuaDriverExecutable({
    ...(options.dataBaseDir ? { dataBaseDir: options.dataBaseDir } : {}),
    platform,
    existsSync: exists,
    ...(options.readFileSync ? { readFileSync: options.readFileSync } : {}),
  });
  if (managed) return { path: managed, source: "managed" };
  if (options.resourcesPath) {
    const bundled = join(options.resourcesPath, "tools", "cua-driver", driverBinaryName(platform));
    if (exists(bundled)) return { path: bundled, source: "resources" };
  }
  const pathValue = resolvePathEnv(env);
  if (pathValue) {
    const name = driverBinaryName(platform);
    for (const entry of pathValue.split(delimiter)) {
      const dir = entry.trim();
      if (!dir) continue;
      const candidate = join(dir, name);
      if (exists(candidate)) return { path: candidate, source: "path" };
    }
  }
  return { source: "none" };
}

/** 解析上游 `cua-driver doctor --json`（`{ ok, probes, build }`）并兼容简化诊断结构。 */
export function parseUpstreamDoctorJson(stdout: string): Partial<CuaDriverDoctorResult> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return { available: false, status: "pipe_error", reason: "doctor output is not valid JSON" };
  }
  if ((parsed as { agplPerceptionLoaded?: unknown }).agplPerceptionLoaded === true) {
    return {
      available: false,
      status: "agpl_rejected",
      agplPerceptionLoaded: false,
      reason: "AGPL cua-perception is forbidden; MIT cua-driver only",
    };
  }
  if (Array.isArray(parsed.probes)) {
    const probes = parsed.probes as Array<Record<string, unknown>>;
    let version: string | undefined;
    let uia: boolean | undefined;
    let errReason: string | undefined;
    for (const probe of probes) {
      const label = typeof probe.label === "string" ? probe.label.toLowerCase() : "";
      const status = typeof probe.status === "string" ? probe.status : "";
      const message = typeof probe.message === "string" ? probe.message : "";
      if (label === "binary" && message) {
        const match = /cua-driver\s+([^\s(]+)/iu.exec(message);
        if (match?.[1]) version = match[1];
      } else if (label === "ui automation") {
        uia = status === "ok";
      }
      if (status === "err" && !errReason) {
        errReason = `${typeof probe.label === "string" ? probe.label : "probe"}: ${message || "failed"}`;
      }
    }
    const available = parsed.ok === true;
    const checks = uia !== undefined ? { com: uia, uia } : undefined;
    return {
      available,
      status: available ? "ready" : "pipe_error",
      ...(version ? { version } : {}),
      ...(checks ? { checks } : {}),
      ...(!available && errReason ? { reason: errReason } : {}),
    };
  }
  const checks = parsed.checks && typeof parsed.checks === "object"
    ? (parsed.checks as CuaDriverDoctorResult["checks"])
    : undefined;
  const available = parsed.available === true;
  return {
    available,
    status: available ? "ready" : "pipe_error",
    ...(typeof parsed.version === "string" ? { version: parsed.version } : {}),
    ...(checks ? { checks } : {}),
    ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
  };
}

/** 机器级私有 pipe/socket 路径：Windows 私有 Named Pipe；macOS/Linux 用户私有 tmp socket。 */
export function resolveCuaDriverPipePath(options: {
  platform?: NodeJS.Platform;
  username?: string;
  tmpDir?: string;
}): string {
  const platform = options.platform ?? process.platform;
  const username = options.username ?? safeUsername();
  const tmpDir = options.tmpDir ?? join(userInfo().homedir ?? ".", ".zcode", "run");
  const hash = createHash("sha256").update(`zcode-cua-driver:${username}`).digest("hex").slice(0, 12);
  if (platform === "win32") return `\\\\.\\pipe\\zcode-cua-driver-${hash}`;
  return join(tmpDir, `zcode-cua-driver-${hash}.sock`);
}

export function safeUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return process.env.USERNAME ?? process.env.USER ?? "user";
  }
}

export function safeTmpDir(): string {
  return process.env.TEMP ?? process.env.TMP ?? (process.platform === "win32" ? "." : "/tmp");
}

export function cuaDriverStateFileBase(pipePath: string): string {
  const hash = createHash("sha256").update(pipePath).digest("hex").slice(0, 12);
  return join(safeTmpDir(), `zcode-cua-driver-${hash}`);
}

/** 默认连接探测：尝试连接 socket/pipe 后立刻断开（不向守护进程发送任何动作指令）。 */
export function defaultProbeSocketReady(socketPath: string): Promise<boolean> {
  return new Promise((done) => {
    const sock = connect(socketPath);
    const settle = (ok: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      done(ok);
    };
    const timer = setTimeout(() => settle(false), 500);
    sock.once("connect", () => {
      clearTimeout(timer);
      settle(true);
    });
    sock.once("error", () => {
      clearTimeout(timer);
      settle(false);
    });
  });
}
