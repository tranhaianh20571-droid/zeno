// 原版 `cua-driver` Option C（`serve --socket` + `mcp --embedded --socket`）安装期 tools/list 校验与内部缓存：
// - 探活走 `mcp --legacy-mcp`（与 `mcp --embedded --socket` 单步 schema 一致，无需先起守护进程），仅校验保留 19 个核心业务工具；
// - 严禁 browser* / parse_visual_regions 工具；运行时对外 `tools/list` 不再透出 77 KB 全量缓存，改由 `CuaMcpBridge` 2b 门面返回内存静态 `[apps, computer]`。

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CUA_EMBEDDED_MCP_TOOL_NAMES } from "@zcode/shared";
import {
  buildCuaCapabilityManifestV3,
  buildCuaDesktopPolicyYaml,
  buildCuaMcpProcessEnv,
  computeCuaCapabilityManifestHash,
  CUA_CAPABILITY_MANIFEST_FILE_NAME,
  CUA_DESKTOP_POLICY_FILE_NAME,
  CUA_FORBIDDEN_BROWSER_TOOL_NAMES,
  CUA_FORBIDDEN_PERCEPTION_TOOL_NAMES,
  CUA_TOOLS_SCHEMA_CACHE_FILE_NAME,
  ensureCuaManagedCapabilityFiles,
  resolveCuaDriverManagedPaths,
  type CuaManagedCapabilityFiles,
} from "./cuaCapabilityManifest.js";

const EMBEDDED_MCP_TOOL_ALLOWLIST: ReadonlySet<string> = new Set(CUA_EMBEDDED_MCP_TOOL_NAMES);

export const CUA_SCHEMA_PROBE_DEFAULT_TIMEOUT_MS = 5_000;

export interface CuaToolSchemaEntry {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface CuaToolsSchemaCacheRecord {
  readonly binaryPath: string;
  readonly version: string;
  readonly manifestHash: string;
  readonly cachedAt: number;
  readonly tools: CuaToolSchemaEntry[];
}

export interface CuaSchemaProbeLogger {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
}

export interface ProbeCuaToolsSchemaOptions {
  readonly version?: string;
  readonly policyPath?: string;
  readonly timeoutMs?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly spawnImpl?: typeof spawn;
  readonly now?: () => number;
  readonly logger?: CuaSchemaProbeLogger;
}

export interface ReadCuaToolsSchemaCacheInput {
  readonly dataBaseDir: string;
  readonly executablePath?: string;
  readonly version?: string;
  readonly timeoutMs?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly spawnImpl?: typeof spawn;
  readonly now?: () => number;
  readonly logger?: CuaSchemaProbeLogger;
}

export function resolveCuaToolsSchemaCachePath(dataBaseDir: string): string {
  return resolveCuaDriverManagedPaths(dataBaseDir).schemaCachePath;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateTools(tools: unknown): CuaToolSchemaEntry[] {
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new Error("cua-driver tools/list returned an empty or non-array tools list");
  }
  const forbidden = new Set([
    ...CUA_FORBIDDEN_BROWSER_TOOL_NAMES,
    ...CUA_FORBIDDEN_PERCEPTION_TOOL_NAMES,
  ]);
  const result: CuaToolSchemaEntry[] = [];
  for (const item of tools) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name) {
      throw new Error("cua-driver tools/list entry is missing a valid tool name");
    }
    if (forbidden.has(item.name)) {
      throw new Error(`cua-driver tools/list still contains forbidden tool '${item.name}'`);
    }
    if (!EMBEDDED_MCP_TOOL_ALLOWLIST.has(item.name)) continue;
    const entry: Record<string, unknown> = { ...item };
    if (!isRecord(entry.inputSchema)) entry.inputSchema = { type: "object" };
    result.push(entry as CuaToolSchemaEntry);
  }
  if (result.length === 0) {
    throw new Error("cua-driver tools/list returned no allowed embedded desktop tools");
  }
  return result;
}

function killProcessTreeSyncFallback(pid: number | undefined, child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
      return;
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    resolve();
  });
}

/** 一次性探活：仅 initialize + tools/list，拿到结果后立即终止子进程（绝不残留）。 */
export async function probeCuaDriverToolsSchema(
  executablePath: string,
  manifestPath: string,
  options: ProbeCuaToolsSchemaOptions = {},
): Promise<CuaToolsSchemaCacheRecord> {
  const timeoutMs = options.timeoutMs ?? CUA_SCHEMA_PROBE_DEFAULT_TIMEOUT_MS;
  const policyPath = options.policyPath ?? join(dirname(manifestPath), CUA_DESKTOP_POLICY_FILE_NAME);
  if (!existsSync(policyPath)) {
    await mkdir(dirname(policyPath), { recursive: true });
    await writeAtomicUtf8(policyPath, buildCuaDesktopPolicyYaml());
  }
  const [manifestContent, policyContent] = await Promise.all([
    readFile(manifestPath, "utf8"),
    readFile(policyPath, "utf8"),
  ]);
  const manifestHash = computeCuaCapabilityManifestHash(manifestContent, policyContent);
  const env = buildCuaMcpProcessEnv({
    manifestPath,
    policyPath,
    baseEnv: options.baseEnv,
  });
  const spawnImpl = options.spawnImpl ?? spawn;
  const now = options.now ?? Date.now;

  return await new Promise<CuaToolsSchemaCacheRecord>((resolve, reject) => {
    let child: ChildProcess;
    try {
      // Option C 探活：`mcp --legacy-mcp` 与 `mcp --embedded --socket` 返回完全一致的单步 schema
      // （含 `delivery_mode` 与 `foreground_fallback`），且无需先起守护进程；内部校验缓存保留 19 个核心桌面工具。
      child = spawnImpl(executablePath, ["mcp", "--legacy-mcp"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env,
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    let settled = false;
    let stdoutBuffer = "";
    let stderrTail = "";
    const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }>();
    let nextId = 1;

    const finish = async (error: Error | undefined, tools?: CuaToolSchemaEntry[], version?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      const exitPromise = new Promise<void>((done) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          done();
          return;
        }
        child.once("exit", () => done());
        setTimeout(() => done(), 1_500).unref();
      });
      await killProcessTreeSyncFallback(child.pid, child);
      await exitPromise;
      options.logger?.info?.("[cua-schema-probe] child process closed", { pid: child.pid ?? null });
      if (error) {
        reject(error);
        return;
      }
      resolve({
        binaryPath: executablePath,
        version: options.version ?? version ?? "unknown",
        manifestHash,
        cachedAt: now(),
        tools: tools ?? [],
      });
    };

    const send = (method: string, params?: Record<string, unknown>, notification = false): Promise<Record<string, unknown>> => {
      if (notification) {
        child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
        return Promise.resolve({});
      }
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej });
        child.stdin?.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`,
        );
      });
    };

    const timer = setTimeout(() => {
      void finish(new Error(`cua-driver mcp schema probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    child.once("error", (error) => {
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
      void finish(new Error(`cua-driver mcp spawn error: ${error.message}`));
    });
    child.once("exit", (code) => {
      if (!settled) {
        for (const entry of pending.values()) {
          entry.reject(new Error(`cua-driver mcp exited early (code=${code}): ${stderrTail}`));
        }
        pending.clear();
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrTail = (stderrTail + String(chunk)).slice(-1_200);
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBuffer += String(chunk);
      let newlineIndex = stdoutBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = stdoutBuffer.slice(0, newlineIndex).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        newlineIndex = stdoutBuffer.indexOf("\n");
        if (!line) continue;
        try {
          const message = JSON.parse(line) as Record<string, unknown>;
          const id = message.id;
          if (typeof id === "number" && pending.has(id)) {
            const waiter = pending.get(id)!;
            pending.delete(id);
            if (message.error !== undefined) {
              waiter.reject(new Error(`MCP error for id=${id}: ${JSON.stringify(message.error).slice(0, 500)}`));
            } else {
              waiter.resolve(isRecord(message.result) ? message.result : {});
            }
          }
        } catch {
          // 非 JSON 行忽略
        }
      }
    });

    void (async () => {
      try {
        const initResult = await send("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "zcode-cua-schema-probe", version: "1.0.0" },
        });
        await send("notifications/initialized", undefined, true);
        const listResult = await send("tools/list", {});
        const tools = validateTools(listResult.tools);
        const serverInfo = isRecord(initResult.serverInfo) ? initResult.serverInfo : undefined;
        const serverVersion = typeof serverInfo?.version === "string" ? serverInfo.version : undefined;
        await finish(undefined, tools, serverVersion);
      } catch (error) {
        await finish(error instanceof Error ? error : new Error(String(error)));
      }
    })();
  });
}

async function writeAtomicUtf8(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, content, "utf8");
  try {
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function computeExpectedCuaManagedManifestHash(): string {
  return computeCuaCapabilityManifestHash(
    buildCuaCapabilityManifestV3(),
    buildCuaDesktopPolicyYaml(),
  );
}

interface ResolvedBinaryIdentity {
  readonly binaryPath: string;
  readonly version: string;
}

async function resolveBinaryIdentity(input: ReadCuaToolsSchemaCacheInput): Promise<ResolvedBinaryIdentity | null> {
  if (input.executablePath) {
    return { binaryPath: input.executablePath, version: input.version ?? "0.88.0" };
  }
  const paths = resolveCuaDriverManagedPaths(input.dataBaseDir);
  try {
    const raw = JSON.parse(await readFile(paths.installedManifestPath, "utf8")) as {
      toolId?: unknown;
      version?: unknown;
      executablePath?: unknown;
    };
    if (raw.toolId === "cua-driver" && typeof raw.executablePath === "string" && raw.executablePath) {
      if (existsSync(raw.executablePath)) {
        return {
          binaryPath: raw.executablePath,
          version: typeof raw.version === "string" ? raw.version : "0.88.0",
        };
      }
    }
  } catch {
    // fallback below
  }
  return null;
}

export async function writeCuaToolsSchemaCache(
  dataBaseDir: string,
  record: CuaToolsSchemaCacheRecord,
): Promise<void> {
  await writeAtomicUtf8(
    resolveCuaToolsSchemaCachePath(dataBaseDir),
    JSON.stringify(record, null, 2),
  );
}

const inFlightReads = new Map<string, Promise<CuaToolsSchemaCacheRecord>>();

/** 删除受管清单、桌面策略与 tools-schema-cache.json（卸载/关总开关清理用）。 */
export async function clearCuaDriverCaches(dataBaseDir: string): Promise<void> {
  const paths = resolveCuaDriverManagedPaths(dataBaseDir);
  inFlightReads.delete(paths.toolRootDir);
  await Promise.all([
    rm(paths.schemaCachePath, { force: true }),
    rm(paths.manifestPath, { force: true }),
    rm(paths.policyPath, { force: true }),
  ]);
}

/**
 * 读取工具 schema 缓存：
 * 1. 命中（binaryPath + version + manifestHash 一致）→ 立即返回，0 子进程；
 * 2. 未命中/损坏/缺失 → 自动确保受管 capabilities.yaml + policy.yaml 并探活一次，原子写回缓存。
 */
export function readCuaToolsSchemaCache(
  input: ReadCuaToolsSchemaCacheInput,
): Promise<CuaToolsSchemaCacheRecord> {
  const key = resolveCuaDriverManagedPaths(input.dataBaseDir).toolRootDir;
  const existing = inFlightReads.get(key);
  if (existing) return existing;
  const promise = readCuaToolsSchemaCacheInner(input).finally(() => {
    if (inFlightReads.get(key) === promise) inFlightReads.delete(key);
  });
  inFlightReads.set(key, promise);
  return promise;
}

async function readCuaToolsSchemaCacheInner(
  input: ReadCuaToolsSchemaCacheInput,
): Promise<CuaToolsSchemaCacheRecord> {
  const identity = await resolveBinaryIdentity(input);
  if (!identity) {
    throw new Error("cua-driver is not installed in the managed tools directory");
  }
  const expectedHash = computeExpectedCuaManagedManifestHash();
  const cachePath = resolveCuaToolsSchemaCachePath(input.dataBaseDir);
  try {
    const parsed = JSON.parse(await readFile(cachePath, "utf8")) as Partial<CuaToolsSchemaCacheRecord>;
    if (
      parsed.binaryPath === identity.binaryPath &&
      parsed.version === identity.version &&
      parsed.manifestHash === expectedHash &&
      Array.isArray(parsed.tools) &&
      parsed.tools.length > 0 &&
      parsed.tools.every(
        (tool) =>
          isRecord(tool) &&
          typeof tool.name === "string" &&
          EMBEDDED_MCP_TOOL_ALLOWLIST.has(tool.name),
      )
    ) {
      return parsed as CuaToolsSchemaCacheRecord;
    }
  } catch {
    // 缓存不存在或不可读 → 走重探
  }

  const managed: CuaManagedCapabilityFiles = await ensureCuaManagedCapabilityFiles(input.dataBaseDir);
  input.logger?.info?.("[cua-schema-probe] cache miss, probing cua-driver mcp tools/list", {
    binaryPath: identity.binaryPath,
    version: identity.version,
  });
  const probed = await probeCuaDriverToolsSchema(identity.binaryPath, managed.manifestPath, {
    policyPath: managed.policyPath,
    version: identity.version,
    timeoutMs: input.timeoutMs,
    baseEnv: input.baseEnv,
    spawnImpl: input.spawnImpl,
    now: input.now,
    logger: input.logger,
  });
  await writeCuaToolsSchemaCache(input.dataBaseDir, probed);
  return probed;
}

export { CUA_CAPABILITY_MANIFEST_FILE_NAME, CUA_DESKTOP_POLICY_FILE_NAME, CUA_TOOLS_SCHEMA_CACHE_FILE_NAME };
