// Main 单例懒启 MCP 桥（loopback Streamable HTTP，0 额外常驻子进程）：
// - 监听 127.0.0.1:0 的 /mcp，32 字节随机 Bearer Token 恒定时间校验；
// - tools/list 已安装时直接从内存返回 2b 静态紧凑 Schema（apps + computer，≤ 5.8 KB，0 子进程、0 磁盘读；未安装返回 []）；
// - tools/call 实时校验 isEnabled() 与 ["apps", "computer"] 白名单，前置校验参数，Promise 队列串行映射至单例
//   Option C `serve --socket` + `mcp --embedded --socket`（含 invoke_menu 分段与 scroll_until 翻页循环）；
// - 首次真实 tools/call 才懒启；空闲 getKeepAliveMinutes()*60_000ms（默认 3 分钟，0 立即回收）后成对销毁归零；
// - 回收/崩溃后下次调用自动重拉（仅确认未写入 stdin 时重试 1 次，已发送中中断/报错绝不重放）；
// - AbortSignal 触发 → 立即截断 scroll_until 并向在途上游发 notifications/cancelled，500ms 未收敛强杀进程对。

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CUA_COMPACT_MCP_TOOL_NAMES, CUA_MCP_SERVER_NAME, type CuaDriverDoctorResult } from "@zcode/shared";
import {
  buildCuaMcpProcessEnv,
  ensureCuaManagedCapabilityFiles,
} from "./cuaCapabilityManifest.js";
import {
  CUA_COMPACT_MCP_TOOLS,
  executeAppsPlan,
  executeComputerPlan,
  validateAndBuildAppsPlan,
  validateAndBuildComputerPlan,
  type AppsCallPlan,
  type ComputerCallPlan,
} from "./cuaCompactFacade.js";
import {
  defaultProbeSocketReady,
  resolveCuaDriverExecutable,
  type CuaDriverExecutableResolution,
} from "./cuaDriverRuntimePaths.js";
import type { CuaToolSchemaEntry, readCuaToolsSchemaCache } from "./cuaToolsSchemaCache.js";

const BRIDGE_SERVER_VERSION = "1.0.0";
const DEFAULT_MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_HTTP_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_KEEP_ALIVE_MINUTES = 3;
const DEFAULT_CANCEL_GRACE_MS = 500;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const MAX_STDERR_TAIL_CHARS = 1_200;
const EXPOSED_TOOL_ALLOWLIST: ReadonlySet<string> = new Set(CUA_COMPACT_MCP_TOOL_NAMES);

export interface CuaMcpBridgeLogger {
  debug?(...args: unknown[]): void; info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void; error?(...args: unknown[]): void;
}
export interface CuaMcpBridgeHandle { readonly url: string; readonly token: string; readonly port: number; }
export interface CuaMcpBridgeState {
  readonly started: boolean; readonly url: string | null; readonly proxyRunning: boolean;
  readonly proxyPid: number | null; readonly daemonPid: number | null; readonly activeCallCount: number;
  readonly generation: number; readonly idleUntil: number | null; readonly keepAliveMinutes: number;
  readonly disposed: boolean;
}
export interface CuaMcpBridgeOptions {
  dataBaseDir: string | (() => string);
  /** 实时门控（通常为 desktop-local && cuaEnabled === true）。 */
  isEnabled: () => boolean;
  /** 空闲保活分钟数（0 = 调用结束立即回收，默认 3）。 */
  getKeepAliveMinutes?: () => number;
  /** 按需执行一次无常驻进程的 `cua-driver doctor --json`（供 Host `ICuaDriverService.doctor()` 复用，避免连接旧命名管道报 ENOENT）。 */
  runDoctor?: () => Promise<CuaDriverDoctorResult>;
  resourcesPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  spawn?: typeof spawn;
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string) => string;
  resolveExecutable?: () => CuaDriverExecutableResolution;
  readSchemaCache?: typeof readCuaToolsSchemaCache;
  ensureCapabilityFiles?: typeof ensureCuaManagedCapabilityFiles;
  terminateChild?: (child: ChildProcess, reason: string) => Promise<void>;
  /** 仅测试注入：默认按 platform 生成唯一私有 pipe/sock 路径。 */
  createSocketPath?: () => string;
  /** 仅测试注入：默认轮询 `net.connect` 等待 `serve` 就绪（≤5s）。 */
  waitForSocketReady?: (socketPath: string, daemon: ChildProcess, signal: AbortSignal) => Promise<void>;
  cancelGraceMs?: number;
  handshakeTimeoutMs?: number;
  callTimeoutMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  logger?: CuaMcpBridgeLogger;
}

interface PendingRpcWaiter { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void; }
interface ManagedProxyProcess {
  readonly generation: number; readonly child: ChildProcess; readonly daemon: ChildProcess;
  readonly socketPath: string; readonly pending: Map<number, PendingRpcWaiter>;
  nextId: number; stdoutBuffer: string; stderrTail: string; closed: boolean;
  initialized: boolean; initPromise: Promise<void> | null;
}

const DEFAULT_SOCKET_READY_TIMEOUT_MS = 5_000;
const SOCKET_POLL_INTERVAL_MS = 50;

function defaultCreateSocketPath(platform: NodeJS.Platform): string {
  const id = `${process.pid}-${randomUUID().slice(0, 8)}`;
  return platform === "win32" ? `\\\\.\\pipe\\zcode-cua-mcp-${id}` : join(tmpdir(), `zcode-cua-mcp-${id}.sock`);
}

async function defaultWaitForSocketReady(socketPath: string, daemon: ChildProcess, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + DEFAULT_SOCKET_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (signal.aborted) throw new RequestAbortedError();
    if (daemon.exitCode !== null || daemon.signalCode !== null) {
      throw new Error(`cua-driver serve exited before socket ready (code=${daemon.exitCode ?? "null"})`);
    }
    if (await defaultProbeSocketReady(socketPath)) return;
    await new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, SOCKET_POLL_INTERVAL_MS)); });
  }
  throw new Error(`cua-driver serve socket not ready within ${DEFAULT_SOCKET_READY_TIMEOUT_MS}ms`);
}

class PreWriteError extends Error {}
class RequestAbortedError extends Error {
  constructor(message = "CUA tool call aborted by client") { super(message); }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const rpcErr = (id: unknown, code: number, message: string): Record<string, unknown> => ({ id: id ?? null, jsonrpc: "2.0", error: { code, message } });
const toolErrorResult = (error: string, extra?: Record<string, unknown>): Record<string, unknown> => ({ content: [{ type: "text", text: JSON.stringify({ error, ...extra }) }], isError: true });
const disabledResult = (code: "CUA_DISABLED" | "CUA_NOT_INSTALLED", message: string) => toolErrorResult("CUA_DISABLED", { code, message });
const unrefTimer = (t: ReturnType<typeof setTimeout>) => (t as unknown as { unref?: () => void }).unref?.();

function isAuthorized(request: IncomingMessage, expectedToken: string): boolean {
  const match = typeof request.headers.authorization === "string" ? /^Bearer\s+(.+)$/u.exec(request.headers.authorization.trim()) : null;
  if (!match) return false;
  const actual = Buffer.from(match[1]!, "utf8"), expected = Buffer.from(expectedToken, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function acceptsEventStream(acceptHeader: string | string[] | undefined): boolean {
  const raw = (Array.isArray(acceptHeader) ? acceptHeader.join(",") : acceptHeader ?? "").trim().toLowerCase();
  return !raw || raw.split(",").some((part) => { const m = part.split(";")[0]?.trim(); return m === "text/event-stream" || m === "*/*"; });
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if ((total += buffer.byteLength) > MAX_HTTP_REQUEST_BYTES) throw new Error("Request body exceeds 1 MiB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded) return;
  const body = JSON.stringify(payload);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": String(Buffer.byteLength(body, "utf8")) });
  response.end(body);
}

function defaultTerminateChild(child: ChildProcess, platform: NodeJS.Platform): Promise<void> {
  return new Promise((resolve) => {
    try { child.stdin?.end(); } catch { /* ignore */ }
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const waitExit = new Promise<void>((done) => { child.once("exit", () => done()); unrefTimer(setTimeout(done, 1_500)); });
    if (platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
      execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => { void waitExit.then(resolve); });
      return;
    }
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
    void waitExit.then(resolve);
  });
}

export class CuaMcpBridge {
  private readonly getDataBaseDir: () => string;
  private readonly isEnabledImpl: () => boolean;
  private readonly getKeepAliveMinutesImpl: () => number;
  private readonly runDoctorImpl?: () => Promise<CuaDriverDoctorResult>;
  private readonly resourcesPath?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: typeof spawn;
  private readonly existsImpl: (path: string) => boolean;
  private readonly readFileImpl: (path: string) => string;
  private readonly resolveExecutableImpl: () => CuaDriverExecutableResolution;
  private readonly ensureCapabilityFilesImpl: typeof ensureCuaManagedCapabilityFiles;
  private readonly terminateChildImpl: (child: ChildProcess, reason: string) => Promise<void>;
  private readonly createSocketPathImpl: () => string;
  private readonly waitForSocketReadyImpl: (socketPath: string, daemon: ChildProcess, signal: AbortSignal) => Promise<void>;
  private readonly cancelGraceMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly now: () => number;
  private readonly setTimerImpl: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimerImpl: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly logger?: CuaMcpBridgeLogger;

  private readonly token = randomBytes(32).toString("hex");
  private server: Server | null = null;
  private startPromise: Promise<CuaMcpBridgeHandle> | null = null;
  private url: string | null = null;
  private port: number | null = null;
  private activeProxy: ManagedProxyProcess | null = null;
  private generation = 0;
  private activeCallCount = 0;
  private callQueue: Promise<void> = Promise.resolve();
  private terminateChain: Promise<void> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private idleUntil: number | null = null;
  private readonly sseClients = new Set<ServerResponse>();
  private disposed = false;

  constructor(options: CuaMcpBridgeOptions) {
    this.getDataBaseDir = typeof options.dataBaseDir === "function" ? options.dataBaseDir : () => options.dataBaseDir as string;
    this.isEnabledImpl = options.isEnabled;
    this.getKeepAliveMinutesImpl = options.getKeepAliveMinutes ?? (() => DEFAULT_KEEP_ALIVE_MINUTES);
    this.runDoctorImpl = options.runDoctor;
    this.resourcesPath = options.resourcesPath;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.spawnImpl = options.spawn ?? spawn;
    this.existsImpl = options.existsSync ?? existsSync;
    this.readFileImpl = options.readFileSync ?? ((path) => readFileSync(path, "utf8"));
    this.resolveExecutableImpl = options.resolveExecutable ?? (() =>
      resolveCuaDriverExecutable({
        env: this.env,
        dataBaseDir: this.getDataBaseDir(),
        platform: this.platform,
        ...(this.resourcesPath ? { resourcesPath: this.resourcesPath } : {}),
        existsSync: this.existsImpl,
        readFileSync: this.readFileImpl,
      }));
    this.ensureCapabilityFilesImpl = options.ensureCapabilityFiles ?? ensureCuaManagedCapabilityFiles;
    this.terminateChildImpl = options.terminateChild ?? ((child) => defaultTerminateChild(child, this.platform));
    this.createSocketPathImpl = options.createSocketPath ?? (() => defaultCreateSocketPath(this.platform));
    this.waitForSocketReadyImpl = options.waitForSocketReady ?? defaultWaitForSocketReady;
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.setTimerImpl = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimerImpl = options.clearTimer ?? ((timer) => clearTimeout(timer));
    this.logger = options.logger;
  }

  getState(): CuaMcpBridgeState {
    return {
      started: this.server !== null && this.url !== null,
      url: this.url,
      proxyRunning: this.isProxyAlive(this.activeProxy),
      proxyPid: this.activeProxy && typeof this.activeProxy.child.pid === "number" ? this.activeProxy.child.pid : null,
      daemonPid: this.activeProxy && typeof this.activeProxy.daemon.pid === "number" ? this.activeProxy.daemon.pid : null,
      activeCallCount: this.activeCallCount,
      generation: this.generation,
      idleUntil: this.idleUntil,
      keepAliveMinutes: this.currentKeepAliveMinutes(),
      disposed: this.disposed,
    };
  }

  async start(): Promise<CuaMcpBridgeHandle> {
    if (this.disposed) throw new Error("CuaMcpBridge is already disposed");
    if (this.url && this.port !== null && this.server) return { url: this.url, token: this.token, port: this.port };
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      const server = createServer((req, res) => {
        void this.handleHttpRequest(req, res).catch((err: unknown) => {
          if (!res.headersSent) writeJson(res, 500, { error: "internal_error", message: String(err) });
          else if (!res.writableEnded) res.end();
        });
      });
      server.unref();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
      });
      if (this.disposed) {
        await this.closeServer(server);
        throw new Error("CuaMcpBridge disposed while starting");
      }
      const address = server.address() as AddressInfo;
      this.server = server;
      this.port = address.port;
      this.url = `http://127.0.0.1:${address.port}/mcp`;
      this.logger?.info?.("[cua-mcp-bridge] loopback MCP server started", { port: address.port });
      return { url: this.url, token: this.token, port: address.port };
    })().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  /** 设置变更（如 cuaKeepAliveMinutes 更新）时重算空闲回收计时器。 */
  rescheduleIdleTimer(): void {
    if (this.activeCallCount === 0 && this.isProxyAlive(this.activeProxy)) this.scheduleIdleTimer();
  }

  /** 向所有在线 Streamable HTTP SSE 客户端广播 `notifications/tools/list_changed`。 */
  notifyToolsListChanged(): number {
    if (this.disposed || this.sseClients.size === 0) return 0;
    const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`;
    let sent = 0;
    for (const client of Array.from(this.sseClients)) {
      if (client.destroyed || client.writableEnded) {
        this.sseClients.delete(client);
        continue;
      }
      try {
        client.write(payload);
        sent += 1;
      } catch {
        this.sseClients.delete(client);
      }
    }
    this.logger?.info?.("[cua-mcp-bridge] broadcasted notifications/tools/list_changed", { clientCount: sent });
    return sent;
  }

  /** 立即终止当前单例 `cua-driver mcp --socket` 与其配对 `serve --socket` 进程树（不等保活倒计时），幂等且串行。 */
  terminateProxy(reason = "terminate"): Promise<void> {
    this.clearIdleTimer();
    const proxy = this.activeProxy;
    if (!proxy) {
      this.generation += 1;
      // 修复原因：mcp 意外崩溃会提前将 activeProxy 置空并把 daemon 清理挂入 terminateChain；
      // 此处仍须返回 terminateChain，确保 dispose()/before-quit/重试真正等待 daemon 退出。
      return this.terminateChain;
    }
    const terminationError = new Error(`cua-driver proxy terminated: ${reason}`);
    if (!proxy.closed) return this.scheduleProxyCleanup(proxy, reason, terminationError);
    this.activeProxy = null;
    this.generation += 1;
    this.rejectAllPending(proxy, terminationError);
    return this.terminateChain;
  }

  private removeUnixSocket(socketPath: string): void {
    if (this.platform === "win32") return;
    try { rmSync(socketPath, { force: true }); } catch { /* ignore */ }
  }

  private async cleanupFailedDaemon(daemon: ChildProcess, socketPath: string, reason: string): Promise<void> {
    await this.terminateChildImpl(daemon, reason).catch(() => undefined);
    this.removeUnixSocket(socketPath);
  }

  private scheduleProxyCleanup(proxy: ManagedProxyProcess, reason: string, pendingError?: Error): Promise<void> {
    if (proxy.closed) return this.terminateChain;
    proxy.closed = true;
    if (this.activeProxy === proxy) { this.activeProxy = null; this.clearIdleTimer(); this.generation += 1; }
    if (pendingError) this.rejectAllPending(proxy, pendingError);
    const task = this.terminateChain.then(async () => {
      await Promise.allSettled([this.terminateChildImpl(proxy.child, reason), this.terminateChildImpl(proxy.daemon, reason)]);
      this.removeUnixSocket(proxy.socketPath);
      this.logger?.info?.("[cua-mcp-bridge] proxy+daemon terminated", {
        reason, mcpPid: proxy.child.pid ?? null, daemonPid: proxy.daemon.pid ?? null, generation: proxy.generation,
      });
    });
    this.terminateChain = task.catch(() => undefined);
    return task;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.closeAllSseClients();
    const server = this.server;
    this.server = null;
    this.url = null;
    this.port = null;
    await Promise.all([this.terminateProxy("dispose"), server ? this.closeServer(server) : Promise.resolve()]);
  }

  private closeAllSseClients(): void {
    for (const client of Array.from(this.sseClients)) {
      this.sseClients.delete(client);
      if (!client.destroyed && !client.writableEnded) {
        try { client.end(); } catch { /* ignore */ }
      }
    }
  }

  private async closeServer(server: Server): Promise<void> {
    if (!server.listening) return;
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
  }

  private currentKeepAliveMinutes(): number {
    const raw = this.getKeepAliveMinutesImpl();
    return Number.isFinite(raw) ? Math.max(0, Math.min(10, Math.round(raw))) : DEFAULT_KEEP_ALIVE_MINUTES;
  }

  private isProxyAlive(proxy: ManagedProxyProcess | null): proxy is ManagedProxyProcess {
    return proxy !== null && !proxy.closed && proxy.child.exitCode === null && proxy.child.signalCode === null;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) { this.clearTimerImpl(this.idleTimer); this.idleTimer = undefined; }
    this.idleUntil = null;
  }

  private scheduleIdleTimer(): void {
    this.clearIdleTimer();
    const proxy = this.activeProxy;
    if (!this.isProxyAlive(proxy)) return;
    const minutes = this.currentKeepAliveMinutes();
    if (minutes <= 0) { void this.terminateProxy("keepalive-zero"); return; }
    const delayMs = minutes * 60_000;
    const targetGen = proxy.generation;
    this.idleUntil = this.now() + delayMs;
    this.idleTimer = this.setTimerImpl(() => {
      this.idleTimer = undefined;
      this.idleUntil = null;
      if (this.activeCallCount > 0 || !this.activeProxy || this.activeProxy.generation !== targetGen) return;
      void this.terminateProxy("keepalive-expired");
    }, delayMs);
    unrefTimer(this.idleTimer);
  }

  private async handleHttpRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/doctor") {
      if (request.method !== "POST") { response.setHeader("Allow", "POST"); return writeJson(response, 405, { error: "method_not_allowed" }); }
      if (!isAuthorized(request, this.token)) return writeJson(response, 401, { error: "unauthorized" });
      if (!this.runDoctorImpl) return writeJson(response, 404, { error: "not_found" });
      try { return writeJson(response, 200, await this.runDoctorImpl()); }
      catch (err) { return writeJson(response, 500, { available: false, status: "pipe_error", agplPerceptionLoaded: false, authority: "desktop-local", platform: this.platform, reason: err instanceof Error ? err.message : String(err) }); }
    }
    if (pathname !== "/mcp") return writeJson(response, 404, { error: "not_found" });
    if (request.method === "GET") {
      if (!isAuthorized(request, this.token)) return writeJson(response, 401, { error: "unauthorized" });
      if (this.disposed) return writeJson(response, 503, { error: "bridge_disposed" });
      if (!acceptsEventStream(request.headers.accept)) return writeJson(response, 406, { error: "not_acceptable" });
      this.handleSseStream(request, response);
      return;
    }
    if (request.method !== "POST") { response.setHeader("Allow", "POST, GET"); return writeJson(response, 405, { error: "method_not_allowed" }); }
    if (!isAuthorized(request, this.token)) return writeJson(response, 401, { error: "unauthorized" });
    let bodyText: string;
    try { bodyText = await readRequestBody(request); }
    catch (err) { return writeJson(response, 413, { error: "request_too_large", message: String(err) }); }
    let payload: unknown;
    try { payload = JSON.parse(bodyText); }
    catch { return writeJson(response, 400, rpcErr(null, -32700, "Parse error")); }
    const abortController = new AbortController();
    const abortIfOpen = () => { if (!response.writableEnded && !abortController.signal.aborted) abortController.abort(); };
    request.once("aborted", abortIfOpen);
    response.once("close", abortIfOpen);
    try {
      if (Array.isArray(payload)) {
        const out: unknown[] = [];
        for (const item of payload) {
          const handled = await this.handleJsonRpcMessage(item, abortController.signal);
          if (handled) out.push(handled);
        }
        return out.length === 0 ? void response.writeHead(202).end() : writeJson(response, 200, out);
      }
      const handled = await this.handleJsonRpcMessage(payload, abortController.signal);
      return !handled ? void response.writeHead(202).end() : writeJson(response, 200, handled);
    } finally {
      request.removeListener("aborted", abortIfOpen);
      response.removeListener("close", abortIfOpen);
    }
  }

  private handleSseStream(request: IncomingMessage, response: ServerResponse): void {
    response.socket?.setKeepAlive?.(true);
    response.socket?.setTimeout?.(0);
    response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
    response.flushHeaders();
    response.write(": ready\n\n");
    this.sseClients.add(response);
    const cleanup = () => {
      if (!this.sseClients.delete(response)) return;
      request.removeListener("aborted", cleanup);
      response.removeListener("close", cleanup);
      response.removeListener("error", cleanup);
      this.logger?.debug?.("[cua-mcp-bridge] SSE stream closed", { clientCount: this.sseClients.size });
    };
    request.once("aborted", cleanup);
    response.once("close", cleanup);
    response.once("error", cleanup);
    this.logger?.info?.("[cua-mcp-bridge] SSE stream opened", { clientCount: this.sseClients.size });
  }

  private async handleJsonRpcMessage(message: unknown, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
    if (!isRecord(message)) return rpcErr(null, -32600, "Invalid Request");
    const id = message.id;
    const hasId = typeof id === "number" || typeof id === "string" || id === null;
    const method = typeof message.method === "string" ? message.method : undefined;
    if (!method) return hasId ? rpcErr(id, -32600, "Invalid Request") : undefined;
    if (!hasId) return undefined;
    const params = isRecord(message.params) ? message.params : {};
    try {
      if (method === "initialize") {
        return {
          id,
          jsonrpc: "2.0",
          result: {
            capabilities: { tools: { listChanged: true } },
            protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : DEFAULT_MCP_PROTOCOL_VERSION,
            serverInfo: { name: CUA_MCP_SERVER_NAME, version: BRIDGE_SERVER_VERSION },
          },
        };
      }
      if (method === "ping") return { id, jsonrpc: "2.0", result: {} };
      if (method === "tools/list") return { id, jsonrpc: "2.0", result: { tools: await this.listToolsFromCache() } };
      if (method === "tools/call") return await this.handleToolsCall(id, params, signal);
      return rpcErr(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      return rpcErr(id, -32603, err instanceof Error ? err.message : String(err));
    }
  }

  private async handleToolsCall(id: unknown, params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const name = typeof params.name === "string" ? params.name.trim() : "";
    if (!name) return rpcErr(id, -32602, "tools/call requires a tool name");
    if (!EXPOSED_TOOL_ALLOWLIST.has(name)) return rpcErr(id, -32602, `unknown tool: ${name}`);
    if (this.disposed || !this.isEnabledImpl()) {
      return { id, jsonrpc: "2.0", result: disabledResult("CUA_DISABLED", "Computer Use is disabled. Enable it in Settings -> Computer Use.") };
    }
    const executable = this.resolveExecutableImpl();
    if (!executable.path || !this.existsImpl(executable.path)) {
      return { id, jsonrpc: "2.0", result: disabledResult("CUA_NOT_INSTALLED", "cua-driver is not installed. Install it in Settings -> Computer Use.") };
    }
    const args = isRecord(params.arguments) ? params.arguments : {};
    // 前置原子校验参数（如 scroll_until 位置/query、clipboard_write 三选一），非法入参不拉起守护进程。
    let executionPlan:
      | { readonly kind: "apps"; readonly plan: AppsCallPlan }
      | { readonly kind: "computer"; readonly plan: ComputerCallPlan };
    if (name === "apps") {
      const validated = validateAndBuildAppsPlan(args);
      if (!validated.ok) return { id, jsonrpc: "2.0", result: toolErrorResult("CUA_INVALID_ARGS", { message: validated.error }) };
      executionPlan = { kind: "apps", plan: validated.value };
    } else {
      const validated = validateAndBuildComputerPlan(args);
      if (!validated.ok) return { id, jsonrpc: "2.0", result: toolErrorResult("CUA_INVALID_ARGS", { message: validated.error }) };
      executionPlan = { kind: "computer", plan: validated.value };
    }
    try {
      return { id, jsonrpc: "2.0", result: await this.enqueueToolCall(executable.path, executionPlan, signal) };
    } catch (error) {
      return {
        id,
        jsonrpc: "2.0",
        result: toolErrorResult(error instanceof RequestAbortedError ? "CUA_ABORTED" : "CUA_CALL_FAILED", {
          message: error instanceof Error ? error.message : String(error),
        }),
      };
    }
  }

  private async listToolsFromCache(): Promise<readonly CuaToolSchemaEntry[]> {
    const executable = this.resolveExecutableImpl();
    if (!executable.path || !this.existsImpl(executable.path)) return [];
    // 2b 紧凑门面：已安装直接返回内存静态 [apps, computer]（0 子进程、0 磁盘读、字节恒定保 Prompt Cache）。
    return CUA_COMPACT_MCP_TOOLS;
  }

  private enqueueToolCall(
    executablePath: string,
    executionPlan:
      | { readonly kind: "apps"; readonly plan: AppsCallPlan }
      | { readonly kind: "computer"; readonly plan: ComputerCallPlan },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    this.activeCallCount += 1;
    this.clearIdleTimer();
    const execute = () => this.executeSerializedToolCall(executablePath, executionPlan, signal);
    const resultPromise = this.callQueue.then(execute, execute);
    this.callQueue = resultPromise.then(() => undefined, () => undefined);
    return resultPromise.finally(() => {
      this.activeCallCount = Math.max(0, this.activeCallCount - 1);
      if (this.activeCallCount === 0 && this.isProxyAlive(this.activeProxy)) this.scheduleIdleTimer();
    });
  }

  private async executeSerializedToolCall(
    executablePath: string,
    executionPlan:
      | { readonly kind: "apps"; readonly plan: AppsCallPlan }
      | { readonly kind: "computer"; readonly plan: ComputerCallPlan },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) throw new RequestAbortedError();
    if (this.disposed || !this.isEnabledImpl()) {
      return disabledResult("CUA_DISABLED", "Computer Use is disabled. Enable it in Settings -> Computer Use.");
    }
    const throwIfAborted = () => {
      if (signal.aborted) throw new RequestAbortedError();
    };
    const callUpstream = async (
      toolName: string,
      toolArgs: Record<string, unknown>,
      callSignal: AbortSignal,
    ): Promise<Record<string, unknown>> => {
      // 仅在确认请求尚未写入 stdin（启动/握手失败或写前管道断开）时最多重试 1 次；写入后绝不重放。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let proxy: ManagedProxyProcess;
        try {
          proxy = await this.ensureProxyReady(executablePath, callSignal);
        } catch (error) {
          if (error instanceof RequestAbortedError || callSignal.aborted || this.disposed || !this.isEnabledImpl() || attempt > 0) throw error;
          this.logger?.warn?.("[cua-mcp-bridge] proxy startup failed, retrying once", { message: String(error) });
          await this.terminateProxy("startup-retry");
          continue;
        }
        try {
          return await this.sendToolCallToProxy(proxy, toolName, toolArgs, callSignal);
        } catch (error) {
          if (!(error instanceof PreWriteError) || attempt > 0 || callSignal.aborted || this.disposed || !this.isEnabledImpl()) throw error;
          this.logger?.warn?.("[cua-mcp-bridge] proxy pipe closed before write, reconnecting once", { message: error.message });
          if (this.activeProxy === proxy) await this.terminateProxy("pre-write-reconnect");
          else await this.terminateChain;
        }
      }
      throw new Error("cua-driver call failed after retry");
    };
    return executionPlan.kind === "apps"
      ? await executeAppsPlan(executionPlan.plan, callUpstream, signal, throwIfAborted)
      : await executeComputerPlan(executionPlan.plan, callUpstream, signal, throwIfAborted);
  }

  private async ensureProxyReady(executablePath: string, signal: AbortSignal): Promise<ManagedProxyProcess> {
    if (signal.aborted) throw new RequestAbortedError();
    if (this.isProxyAlive(this.activeProxy)) {
      if (!this.activeProxy.initialized && this.activeProxy.initPromise) {
        await this.waitWithAbort(this.activeProxy.initPromise, signal);
      }
      if (this.isProxyAlive(this.activeProxy) && this.activeProxy.initialized) return this.activeProxy;
    }
    // 等待上一代崩溃/回收的 serve 守护进程彻底退出，防止新旧两套虚拟光标浮层重叠。
    await this.waitWithAbort(this.terminateChain, signal);
    const managed = await this.ensureCapabilityFilesImpl(this.getDataBaseDir());
    if (signal.aborted) throw new RequestAbortedError();
    if (this.disposed || !this.isEnabledImpl()) throw new Error("Computer Use is disabled");
    const env = buildCuaMcpProcessEnv({ policyPath: managed.policyPath, baseEnv: this.env });
    const socketPath = this.createSocketPathImpl();
    this.generation += 1;
    const generation = this.generation;
    // Option C（2026-12-29 实测）：
    // - `serve --socket`（不加 `--no-overlay` / `--embedded`）：持有透明虚拟鼠标浮层 UI runloop；
    // - `mcp --embedded --socket`（不加 `--foreground`）：默认纯后台不抢真鼠标，并暴露核心工具
    //   的逐调用 `delivery_mode: "background" | "foreground"` 与 `run_steps` `foreground_fallback: true`；
    // 空闲 3m / 关开关 / 退出时同步销毁两棵进程树归零。
    const daemon = this.spawnImpl(
      executablePath,
      ["serve", "--socket", socketPath, "--cursor-reduced-motion", "off", "--idle-hide-ms", "3000"],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env },
    );
    let daemonStderr = "";
    let daemonSpawnError: Error | null = null;
    const startupAbort = new AbortController();
    const forwardParentAbort = () => startupAbort.abort();
    const onDaemonStartupError = (err: Error) => { daemonSpawnError = err; startupAbort.abort(); };
    daemon.once("error", onDaemonStartupError);
    signal.addEventListener("abort", forwardParentAbort, { once: true });
    daemon.stderr?.on("data", (chunk: Buffer | string) => { daemonStderr = (daemonStderr + String(chunk)).slice(-MAX_STDERR_TAIL_CHARS); });
    const detachStartupListeners = () => {
      signal.removeEventListener("abort", forwardParentAbort);
      daemon.removeListener("error", onDaemonStartupError);
    };
    try {
      await this.waitForSocketReadyImpl(socketPath, daemon, startupAbort.signal);
      if (daemonSpawnError) throw daemonSpawnError;
      if (signal.aborted) throw new RequestAbortedError();
      if (this.disposed || !this.isEnabledImpl()) throw new Error("Computer Use is disabled");
    } catch (error) {
      detachStartupListeners();
      await this.cleanupFailedDaemon(daemon, socketPath, "daemon-startup-failed");
      const rootErr = daemonSpawnError ?? error;
      throw new Error(`cua-driver serve startup failed: ${rootErr instanceof Error ? rootErr.message : String(rootErr)}${daemonStderr.trim() ? `: ${daemonStderr.trim()}` : ""}`);
    }
    detachStartupListeners();
    let child: ChildProcess;
    try {
      child = this.spawnImpl(executablePath, ["mcp", "--embedded", "--socket", socketPath], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env });
    } catch (error) {
      // 修复原因：mcp 同步 spawn 失败时立即终止已启动的 serve 与 POSIX socket，杜绝孤儿守护进程。
      await this.cleanupFailedDaemon(daemon, socketPath, "mcp-spawn-failed");
      throw error;
    }
    const proxy: ManagedProxyProcess = {
      generation, child, daemon, socketPath, pending: new Map(), nextId: 1, stdoutBuffer: "", stderrTail: daemonStderr, closed: false, initialized: false, initPromise: null,
    };
    this.activeProxy = proxy;
    this.attachProxyListeners(proxy);
    daemon.once("error", (err) => {
      if (!proxy.closed) void this.scheduleProxyCleanup(proxy, "daemon-error", new Error(`cua-driver serve spawn error: ${err.message}`));
    });
    daemon.once("exit", (code, sig) => {
      if (!proxy.closed) {
        const suffix = daemonStderr.trim() ? `: ${daemonStderr.trim()}` : "";
        void this.scheduleProxyCleanup(proxy, "daemon-exited", new Error(`cua-driver serve exited (code=${code ?? "null"}, signal=${sig ?? "null"})${suffix}`));
      }
    });
    proxy.initPromise = this.performHandshake(proxy);
    try {
      await this.waitWithAbort(proxy.initPromise, signal);
      if (signal.aborted) throw new RequestAbortedError();
      proxy.initialized = true;
      this.logger?.info?.("[cua-mcp-bridge] lazy cua-driver serve+mcp started", { daemonPid: daemon.pid ?? null, mcpPid: child.pid ?? null, generation });
      return proxy;
    } catch (error) {
      if (this.activeProxy === proxy) await this.terminateProxy(error instanceof RequestAbortedError ? "handshake-aborted" : "handshake-failed");
      else await this.terminateChain;
      throw error;
    }
  }

  private waitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new RequestAbortedError());
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new RequestAbortedError());
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
        (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
      );
    });
  }

  private attachProxyListeners(proxy: ManagedProxyProcess): void {
    const { child } = proxy;
    child.stderr?.on("data", (chunk: Buffer | string) => {
      proxy.stderrTail = (proxy.stderrTail + String(chunk)).slice(-MAX_STDERR_TAIL_CHARS);
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      proxy.stdoutBuffer += String(chunk);
      let nl = proxy.stdoutBuffer.indexOf("\n");
      while (nl !== -1) {
        const line = proxy.stdoutBuffer.slice(0, nl).trim();
        proxy.stdoutBuffer = proxy.stdoutBuffer.slice(nl + 1);
        nl = proxy.stdoutBuffer.indexOf("\n");
        if (line) this.handleProxyStdoutLine(proxy, line);
      }
    });
    const markClosed = (cleanupReason: string, message: string) => {
      // 修复原因：此前 mcp 子进程崩溃/error 仅清空 activeProxy 并拒绝 waiter，未终止配对的 serve
      // 守护进程与 POSIX socket，导致空闲回收、关开关与应用退出都无法再杀掉孤儿 serve（~19 MB）。
      // 改为复用 scheduleProxyCleanup 串行挂入 terminateChain，保证幂等成对回收且绝不重放已发请求。
      void this.scheduleProxyCleanup(proxy, cleanupReason, new Error(message));
    };
    child.once("error", (err) => markClosed("mcp-error", `cua-driver mcp spawn error: ${err.message}`));
    child.once("exit", (code, sig) => {
      const suffix = proxy.stderrTail.trim() ? `: ${proxy.stderrTail.trim()}` : "";
      markClosed(
        "mcp-exited",
        `cua-driver mcp exited (code=${code ?? "null"}, signal=${sig ?? "null"})${suffix}`,
      );
    });
  }

  private handleProxyStdoutLine(proxy: ManagedProxyProcess, line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) return;
      message = parsed;
    } catch { return; }
    if (typeof message.id !== "number") return;
    const waiter = proxy.pending.get(message.id);
    if (!waiter) return;
    proxy.pending.delete(message.id);
    if (message.error !== undefined) {
      waiter.reject(new Error(`cua-driver MCP error: ${JSON.stringify(message.error).slice(0, 500)}`));
      return;
    }
    waiter.resolve(isRecord(message.result) ? message.result : {});
  }

  private rejectAllPending(proxy: ManagedProxyProcess, error: Error): void {
    for (const waiter of proxy.pending.values()) waiter.reject(error);
    proxy.pending.clear();
  }

  private async performHandshake(proxy: ManagedProxyProcess): Promise<void> {
    await this.sendRawRequest(
      proxy,
      "initialize",
      {
        protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "zcode-cua-mcp-bridge", version: BRIDGE_SERVER_VERSION },
      },
      this.handshakeTimeoutMs,
    );
    this.writeJsonLine(proxy, { jsonrpc: "2.0", method: "notifications/initialized" });
  }

  private writeJsonLine(proxy: ManagedProxyProcess, payload: Record<string, unknown>): void {
    if (
      proxy.closed || proxy.child.exitCode !== null || proxy.child.signalCode !== null ||
      !proxy.child.stdin || proxy.child.stdin.destroyed || proxy.child.stdin.writableEnded
    ) {
      throw new PreWriteError("cua-driver stdin is not writable");
    }
    try {
      proxy.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      throw new PreWriteError(error instanceof Error ? error.message : String(error));
    }
  }

  private sendRawRequest(proxy: ManagedProxyProcess, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const id = proxy.nextId++;
    return new Promise((resolve, reject) => {
      const timer = this.setTimerImpl(() => {
        if (proxy.pending.delete(id)) reject(new Error(`cua-driver MCP '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      unrefTimer(timer);
      proxy.pending.set(id, {
        resolve: (v) => { this.clearTimerImpl(timer); resolve(v); },
        reject: (e) => { this.clearTimerImpl(timer); reject(e); },
      });
      try {
        this.writeJsonLine(proxy, { jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.clearTimerImpl(timer);
        proxy.pending.delete(id);
        reject(error instanceof Error ? error : new PreWriteError(String(error)));
      }
    });
  }

  private sendToolCallToProxy(proxy: ManagedProxyProcess, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (signal.aborted) return Promise.reject(new RequestAbortedError());
    if (!this.isProxyAlive(proxy)) return Promise.reject(new PreWriteError("cua-driver proxy exited before write"));
    const requestId = proxy.nextId++;
    return new Promise((resolve, reject) => {
      let settled = false;
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        this.clearTimerImpl(timeoutTimer);
        if (cancelTimer !== undefined) { this.clearTimerImpl(cancelTimer); cancelTimer = undefined; }
        signal.removeEventListener("abort", onAbort);
      };
      const done = (fn: () => void) => { if (!settled) { settled = true; cleanup(); fn(); } };
      const onAbort = () => {
        if (settled) return;
        // 立刻通知上游取消，500ms 内未收敛则强杀当前子进程防止残留批处理继续点击屏幕（且绝不重放）。
        try {
          this.writeJsonLine(proxy, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason: "client_cancelled" } });
        } catch { /* pipe already closed */ }
        cancelTimer = this.setTimerImpl(() => {
          cancelTimer = undefined;
          if (settled) return;
          proxy.pending.delete(requestId);
          done(() => reject(new RequestAbortedError("CUA tool call cancelled and proxy killed after grace period")));
          if (this.activeProxy === proxy) void this.terminateProxy("abort-timeout");
        }, this.cancelGraceMs);
        unrefTimer(cancelTimer);
      };
      const timeoutTimer = this.setTimerImpl(() => {
        if (settled) return;
        proxy.pending.delete(requestId);
        done(() => reject(new Error(`cua-driver tool call '${name}' timed out after ${this.callTimeoutMs}ms`)));
        if (this.activeProxy === proxy) void this.terminateProxy("call-timeout");
      }, this.callTimeoutMs);
      unrefTimer(timeoutTimer);
      proxy.pending.set(requestId, {
        resolve: (v) => done(() => resolve(v)),
        reject: (e) => done(() => reject(e)),
      });
      try {
        this.writeJsonLine(proxy, { jsonrpc: "2.0", id: requestId, method: "tools/call", params: { name, arguments: args } });
      } catch (error) {
        proxy.pending.delete(requestId);
        done(() => reject(error instanceof Error ? error : new PreWriteError(String(error))));
        return;
      }
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export function createCuaMcpBridge(options: CuaMcpBridgeOptions): CuaMcpBridge {
  return new CuaMcpBridge(options);
}
