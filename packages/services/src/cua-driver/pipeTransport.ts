// 上游 trycua/cua（cua-driver-rs-v0.87.0）私有 pipe/socket 传输：
// 对齐 serve.rs / core-daemon.rs 的行分隔 DaemonRequest/DaemonResponse 与 MCP ToolResult。
import net from "node:net";
import { z } from "zod";
import {
  cuaActionResultSchema,
  cuaCaptureWindowResultSchema,
  cuaDriverDoctorResultSchema,
  cuaGetWindowStateResultSchema,
  cuaRunStepsResultSchema,
  cuaValueReadbackResultSchema,
  type CuaActionResult,
  type CuaAppsRequest,
  type CuaAppsResult,
  type CuaBringToFrontRequest,
  type CuaBringToFrontResult,
  type CuaCaptureWindowRequest,
  type CuaCaptureWindowResult,
  type CuaDriverDoctorResult,
  type CuaGetWindowStateRequest,
  type CuaGetWindowStateResult,
  type CuaPhysicalRect,
  type CuaPoint,
  type CuaRunStepsRequest,
  type CuaRunStepsResult,
  type CuaStepResult,
  type CuaTreeDelta,
  type CuaValueReadbackRequest,
  type CuaValueReadbackResult,
  type CuaWindowStep,
} from "@zcode/shared";
import { classifyValueReadback } from "./actionResult.js";
import { pipeBringToFront, queryPipeApps } from "./pipeAppsQuery.js";
import type { CuaDriverTransport } from "./contracts.js";
import type { CuaOcclusionSnapshot, CuaWindowZOrderEntry } from "./occlusion.js";

// 上游 wire schema（宽松接受未来追加字段）；出站结果仍由 @zcode/shared .strict() 严格校验。
const upstreamDaemonResponseSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  exit_code: z.number().int().optional(),
});

const upstreamDaemonMetadataSchema = z.object({
  driver_version: z.string().min(1),
  pid: z.number().int().positive(),
  embedded: z.boolean().optional(),
  permissions_pending: z.boolean().optional(),
  agpl_perception_loaded: z.boolean().optional(),
});

const upstreamContentPartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string().min(1) }),
]);

const upstreamToolResultSchema = z.object({
  content: z.array(upstreamContentPartSchema).default([]),
  isError: z.boolean().optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
});

const upstreamAppRowSchema = z.object({
  pid: z.number().int().nonnegative().optional().default(0),
  name: z.string().optional(),
  bundle_id: z.string().nullable().optional(),
  running: z.boolean().optional(),
  active: z.boolean().optional(),
  launch_path: z.string().nullable().optional(),
});

const upstreamWindowBoundsSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite(),
  height: z.number().finite(),
});

const upstreamWindowRowSchema = z.object({
  window_id: z.union([z.number().int(), z.string().min(1)]),
  pid: z.number().int().positive(),
  title: z.string().optional(),
  class_name: z.string().optional(),
  bounds: upstreamWindowBoundsSchema.optional(),
  z_index: z.number().int().optional(),
  is_on_screen: z.boolean().optional(),
  minimized: z.boolean().optional(),
  focused: z.boolean().optional(),
});

const upstreamRunStepsItemSchema = z.object({
  index: z.number().int().nonnegative().optional(),
  tool: z.string().optional(),
  ok: z.boolean(),
  message: z.string().optional(),
  phase: z.string().optional(),
  code: z.string().optional(),
  hint: z.string().optional(),
  next_call: z.string().optional(),
  reason: z.string().optional(),
  committed: z.string().optional(),
  delivery_fallback: z.string().optional(),
});

const upstreamRunStepsStructuredSchema = z.object({
  ok: z.boolean(),
  total: z.number().int().nonnegative().optional(),
  executed: z.number().int().nonnegative().optional(),
  failed_step: z.number().int().nonnegative().nullable().optional(),
  steps: z.array(upstreamRunStepsItemSchema).default([]),
  observation: z.record(z.string(), z.unknown()).optional(),
});

export interface UpstreamDaemonRequest {
  readonly method: "metadata" | "list" | "describe" | "call" | "shutdown";
  readonly name?: string;
  readonly args?: Record<string, unknown>;
}

export interface PipeCuaDriverTransportOptions {
  readonly pipePath: string;
  readonly connectTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly createConnection?: (path: string) => net.Socket;
}

interface QueuedRequest {
  readonly methodLabel: string;
  readonly resolve: (value: z.infer<typeof upstreamDaemonResponseSchema>) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type MappedStep =
  | { kind: "batch"; tool: string; args: Record<string, unknown> }
  | { kind: "launch"; args: Record<string, unknown> }
  | { kind: "local_noop" }
  | { kind: "wait"; ms: number }
  | { kind: "unsupported"; reason: string };

const toPhysicalRect = (b: z.infer<typeof upstreamWindowBoundsSchema>): CuaPhysicalRect => ({
  left: b.x, top: b.y, right: b.x + b.width, bottom: b.y + b.height,
});

const parseWindowIdNum = (id: number | string): number | undefined => {
  const n = typeof id === "number" ? id : Number(id);
  return Number.isInteger(n) ? n : undefined;
};

const firstText = (content: z.infer<typeof upstreamToolResultSchema>["content"]): string =>
  content.reduce((acc, p) => (acc || (p.type === "text" ? p.text.trim() : "")), "");

const firstImage = (
  content: z.infer<typeof upstreamToolResultSchema>["content"],
): { data: string; mimeType: string } | undefined => {
  const part = content.find((p) => p.type === "image");
  return part ? { data: part.data, mimeType: part.mimeType } : undefined;
};

function extractTreeDiffLines(markdown: string): Pick<CuaTreeDelta, "added" | "changed" | "removed"> {
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const rawLine of markdown.split("\n")) {
    const t = rawLine.trim();
    if (t.startsWith("+ ")) added.push(t.slice(2));
    else if (t.startsWith("~ ")) changed.push(t.slice(2));
    else if (t.startsWith("- ") && !t.startsWith("- [")) removed.push(t.slice(2));
  }
  return { added, changed, removed };
}

function mapUpstreamWindowState(
  raw: z.infer<typeof upstreamToolResultSchema>,
  request: CuaGetWindowStateRequest,
): CuaGetWindowStateResult {
  const s = raw.structuredContent ?? {};
  if (raw.isError === true) {
    const code = typeof s.code === "string" ? s.code : "driver_error";
    const message = firstText(raw.content) || `get_window_state failed (${code})`;
    return cuaGetWindowStateResultSchema.parse({
      ok: false,
      ...(s.minimized === true ? { minimized: true } : {}),
      error: { code: code.slice(0, 128), message: message.slice(0, 2048) },
    });
  }
  const image = firstImage(raw.content);
  const treeMarkdown = typeof s.tree_markdown === "string" ? s.tree_markdown : firstText(raw.content) || undefined;
  const stateId = typeof s.snapshot_id === "string" ? s.snapshot_id : typeof s.state_id === "string" ? s.state_id : undefined;
  const frameId = typeof s.capture_id === "string" ? s.capture_id : typeof s.frame_id === "string" ? s.frame_id : undefined;
  const sinceStatus = typeof s.since_status === "string" ? s.since_status : undefined;
  const delta: CuaTreeDelta | undefined =
    stateId && (sinceStatus === "diff" || sinceStatus === "no_change")
      ? {
          stateId,
          isDelta: true,
          ...(treeMarkdown ? extractTreeDiffLines(treeMarkdown) : { added: [], changed: [], removed: [] }),
          unchangedCount: sinceStatus === "no_change" ? 1 : 0,
        }
      : undefined;
  return cuaGetWindowStateResultSchema.parse({
    ok: true,
    pid: request.pid,
    windowId: request.windowId,
    ...(treeMarkdown !== undefined ? { treeMarkdown } : {}),
    ...(stateId !== undefined ? { stateId } : {}),
    ...(delta ? { delta } : {}),
    ...(s.minimized === true ? { minimized: true } : {}),
    ...(image ? { screenshotBase64: image.data, screenshotMediaType: image.mimeType } : {}),
    ...(frameId !== undefined ? { frameId } : {}),
  });
}

function mapStepToUpstream(step: CuaWindowStep, fallbackMode?: "background" | "foreground"): MappedStep {
  const deliveryMode = step.deliveryMode ?? fallbackMode;
  const base = (extra: Record<string, unknown>): Record<string, unknown> => ({
    ...(deliveryMode ? { delivery_mode: deliveryMode } : {}),
    ...(step.elementToken ? { element_token: step.elementToken } : {}),
    ...(step.frameId ? { capture_id: step.frameId } : {}),
    ...extra,
  });
  const coords = step.x !== undefined && step.y !== undefined && !step.elementToken ? { x: step.x, y: step.y } : {};
  switch (step.kind) {
    case "click":
    case "double_click":
    case "right_click":
    case "middle_click":
    case "invoke":
    case "toggle":
    case "select":
    case "expand":
      return {
        kind: "batch",
        tool: "click",
        args: base({
          ...coords,
          ...(step.kind === "right_click" ? { button: "right" } : {}),
          ...(step.kind === "middle_click" ? { button: "middle" } : {}),
          ...(step.kind === "double_click" ? { count: 2 } : {}),
        }),
      };
    case "hover":
      return { kind: "batch", tool: "hover", args: base(coords) };
    case "set_value":
      return { kind: "batch", tool: "set_value", args: base({ value: step.text ?? "" }) };
    case "type":
      return { kind: "batch", tool: "type_text", args: base({ text: step.text ?? "" }) };
    case "press":
    case "hotkey":
    case "key": {
      const keys = step.keys ?? (step.text ? [step.text] : []);
      if (keys.length === 0) return { kind: "unsupported", reason: "press_key step requires key or keys" };
      const modifiers = keys.slice(0, -1);
      return {
        kind: "batch",
        tool: "press_key",
        args: base({ key: keys.at(-1)!, ...(modifiers.length > 0 ? { modifiers } : {}) }),
      };
    }
    case "scroll": {
      const dx = step.deltaX ?? 0;
      const dy = step.deltaY ?? 0;
      const direction = Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? "up" : "down") : dx < 0 ? "left" : "right";
      const amount = Math.max(1, Math.min(50, Math.round(Math.max(Math.abs(dx), Math.abs(dy)) || 3)));
      return { kind: "batch", tool: "scroll", args: base({ ...coords, direction, amount }) };
    }
    case "drag":
      if (step.x === undefined || step.y === undefined || step.toX === undefined || step.toY === undefined) {
        return { kind: "unsupported", reason: "drag step requires x, y, toX, and toY" };
      }
      return { kind: "batch", tool: "drag", args: base({ from_x: step.x, from_y: step.y, to_x: step.toX, to_y: step.toY }) };
    case "launch_app":
      return step.app
        ? { kind: "launch", args: { name: step.app, ...(step.url ? { urls: [step.url] } : {}) } }
        : { kind: "unsupported", reason: "launch_app step requires app" };
    case "open_url":
      // 根因（2026-12-28）：上游 cua-driver launch_app 文档明确 urls 只走默认浏览器 ShellExecuteEx，
      // 与 name 混用时 Chrome 不会打开目标 URL。指定 app 时改用 additional_arguments 传入 URL，
      // 否则直接用 urls 打开默认浏览器。
      return step.url
        ? step.app
          ? { kind: "launch", args: { name: step.app, additional_arguments: [step.url] } }
          : { kind: "launch", args: { urls: [step.url] } }
        : { kind: "unsupported", reason: "open_url step requires url" };
    case "wait": {
      const parsedMs = Number(step.text);
      return { kind: "wait", ms: Number.isFinite(parsedMs) ? Math.max(0, Math.min(5_000, parsedMs)) : 250 };
    }
    case "say":
    case "noop":
      return { kind: "local_noop" };
  }
}

function mapBatchStepResult(
  item: z.infer<typeof upstreamRunStepsItemSchema>,
  requestedMode: "background" | "foreground",
): CuaActionResult {
  const deliveryMode = item.delivery_fallback === "foreground" ? "foreground" : requestedMode;
  const path =
    deliveryMode === "foreground"
      ? "foreground_send_input"
      : item.tool === "set_value" || item.tool === "click"
        ? "uia"
        : "post_message";
  if (item.ok) {
    // committed="unknown" 时绝不虚报 confirmed，诚实标注 unverifiable + possiblySent。
    const unverifiable = item.committed === "unknown";
    return cuaActionResultSchema.parse({
      status: unverifiable ? "unverifiable" : "confirmed",
      deliveryMode,
      path,
      possiblySent: unverifiable,
      ...(item.delivery_fallback === "foreground" ? { escalated: true } : {}),
    });
  }
  const code = (item.code ?? item.phase ?? "action_failed").slice(0, 128);
  const message = (item.message ?? item.reason ?? `step failed (${code})`).slice(0, 2048);
  return cuaActionResultSchema.parse({
    status: "refused",
    deliveryMode,
    path: "none",
    possiblySent: false,
    ...(code === "background_unavailable"
      ? {
          backgroundUnavailable: {
            reason: (item.reason ?? code).slice(0, 256),
            hint: (item.hint ?? message).slice(0, 512),
            ...(item.next_call ? { nextCall: item.next_call.slice(0, 512) } : {}),
            canRequestForeground: true,
          },
        }
      : {}),
    error: { code, message },
  });
}

function findElementValue(structured: Record<string, unknown>, elementToken?: string): string | undefined {
  const elements = structured.elements;
  if (!Array.isArray(elements)) return undefined;
  const match = elementToken
    ? elements.find((e) => {
        if (!e || typeof e !== "object") return false;
        const row = e as Record<string, unknown>;
        return row.element_token === elementToken || row.token === elementToken;
      })
    : elements[0];
  const val = match && typeof match === "object" ? (match as Record<string, unknown>).value : undefined;
  return typeof val === "string" ? val : undefined;
}

/**
 * 上游 trycua/cua（v0.87.0 `cua-driver serve`）私有 pipe/socket JSON-lines 客户端：
 * 响应不含 id，因此严格按 FIFO 队列串行匹配；超时/断开立即 fail-closed（绝不自动重放）。
 */
export class PipeCuaDriverTransport implements CuaDriverTransport {
  private socket: net.Socket | undefined;
  private connectPromise: Promise<void> | undefined;
  private buffer = "";
  private readonly inFlight: QueuedRequest[] = [];
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly createConnection: (path: string) => net.Socket;

  constructor(private readonly options: PipeCuaDriverTransportOptions) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? 3_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.createConnection = options.createConnection ?? ((path) => net.connect({ path }));
  }

  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      const socket = this.createConnection(this.options.pipePath);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error(`cua-driver pipe connect timeout: ${this.options.pipePath}`));
      }, this.connectTimeoutMs);
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket = socket;
        this.attachSocket(socket);
        resolve();
      });
      socket.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
    }).finally(() => {
      this.connectPromise = undefined;
    });
    return this.connectPromise;
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = undefined;
    this.buffer = "";
    this.failAllPending("cua-driver transport closed");
    socket?.destroy();
  }

  private attachSocket(socket: net.Socket): void {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl = this.buffer.indexOf("\n");
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) this.handleLine(line);
        nl = this.buffer.indexOf("\n");
      }
    });
    const onDrop = () => {
      if (this.socket === socket) this.socket = undefined;
      this.buffer = "";
      this.failAllPending("cua-driver pipe disconnected");
    };
    socket.on("error", onDrop);
    socket.on("close", onDrop);
  }

  private failAllPending(message: string): void {
    while (this.inFlight.length > 0) {
      const entry = this.inFlight.shift()!;
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
  }

  private handleLine(line: string): void {
    const entry = this.inFlight.shift();
    if (!entry) return;
    clearTimeout(entry.timer);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      entry.reject(new Error(`cua-driver invalid JSON for ${entry.methodLabel}: ${String(error)}`));
      return;
    }
    const env = upstreamDaemonResponseSchema.safeParse(parsed);
    if (!env.success) {
      entry.reject(new Error(`cua-driver invalid daemon envelope for ${entry.methodLabel}`));
      return;
    }
    entry.resolve(env.data);
  }

  private async sendDaemonRequest(
    request: UpstreamDaemonRequest,
  ): Promise<z.infer<typeof upstreamDaemonResponseSchema>> {
    await this.connect();
    const socket = this.socket;
    if (!socket || socket.destroyed) throw new Error("cua-driver pipe not connected");
    const methodLabel = request.name ? `${request.method}:${request.name}` : request.method;
    const payload = `${JSON.stringify(request)}\n`;
    return await new Promise((resolve, reject) => {
      const entry: QueuedRequest = {
        methodLabel,
        resolve,
        reject,
        timer: setTimeout(() => {
          const i = this.inFlight.indexOf(entry);
          if (i >= 0) this.inFlight.splice(i, 1);
          // 响应无 id，单条超时后流位置不可信任，关闭连接避免错位串线。
          this.socket?.destroy();
          this.socket = undefined;
          reject(new Error(`cua-driver request timeout: ${methodLabel}`));
        }, this.requestTimeoutMs),
      };
      this.inFlight.push(entry);
      socket.write(payload, (error) => {
        if (!error) return;
        const i = this.inFlight.indexOf(entry);
        if (i >= 0) {
          this.inFlight.splice(i, 1);
          clearTimeout(entry.timer);
          reject(error);
        }
      });
    });
  }

  private async callTool(name: string, args: Record<string, unknown> = {}) {
    const res = await this.sendDaemonRequest({ method: "call", name, args });
    if (!res.ok) throw new Error(res.error ?? `cua-driver tool call failed: ${name}`);
    return upstreamToolResultSchema.parse(res.result);
  }

  async doctor(): Promise<CuaDriverDoctorResult> {
    // 守护进程刚拉起时命名管道需要几十~几百毫秒创建完成，首次 ENOENT 短重试一次避免误报不可用。
    const res = await this.sendDaemonRequest({ method: "metadata" }).catch(async (error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      if (!/ENOENT|ECONNREFUSED|EPIPE/i.test(msg)) throw error;
      await new Promise((r) => setTimeout(r, 700));
      return this.sendDaemonRequest({ method: "metadata" });
    });
    if (!res.ok) {
      return cuaDriverDoctorResultSchema.parse({
        available: false,
        status: "pipe_error",
        platform: process.platform,
        agplPerceptionLoaded: false,
        authority: "desktop-local",
        reason: (res.error ?? "cua-driver metadata request failed").slice(0, 512),
        checkedAt: Date.now(),
      });
    }
    const meta = upstreamDaemonMetadataSchema.parse(res.result);
    if (meta.agpl_perception_loaded === true) {
      return cuaDriverDoctorResultSchema.parse({
        available: false,
        status: "agpl_rejected",
        version: meta.driver_version,
        platform: process.platform,
        agplPerceptionLoaded: false,
        authority: "desktop-local",
        reason: "AGPL cua-perception is forbidden; MIT cua-driver only",
        checkedAt: Date.now(),
      });
    }
    return cuaDriverDoctorResultSchema.parse({
      available: true,
      status: "ready",
      version: meta.driver_version,
      platform: process.platform,
      agplPerceptionLoaded: false,
      authority: "desktop-local",
      checkedAt: Date.now(),
    });
  }

  private async fetchRawWindows() {
    const res = await this.callTool("list_windows", { on_screen_only: false });
    if (res.isError === true) throw new Error(firstText(res.content) || "list_windows failed");
    const rows = res.structuredContent?.windows;
    return Array.isArray(rows) ? rows.map((row) => upstreamWindowRowSchema.parse(row)) : [];
  }

  async listApps(request: CuaAppsRequest): Promise<CuaAppsResult> {
    return queryPipeApps(
      {
        callTool: (name, args) => this.callTool(name, args),
        doctor: () => this.doctor(),
      },
      request,
    );
  }

  async bringToFront(request: CuaBringToFrontRequest): Promise<CuaBringToFrontResult> {
    return pipeBringToFront({ callTool: (name, args) => this.callTool(name, args) }, request);
  }

  async getWindowState(request: CuaGetWindowStateRequest): Promise<CuaGetWindowStateResult> {
    const args: Record<string, unknown> = {
      pid: request.pid,
      window_id: parseWindowIdNum(request.windowId) ?? request.windowId,
      ...(request.query ? { query: request.query } : {}),
      ...(request.since === "latest" ? { since: "latest" } : {}),
      ...(request.includeScreenshot !== undefined ? { include_screenshot: request.includeScreenshot } : {}),
    };
    return mapUpstreamWindowState(await this.callTool("get_window_state", args), request);
  }

  async runSteps(request: CuaRunStepsRequest): Promise<CuaRunStepsResult> {
    const stepIndexStart = request.stepIndexStart ?? 0;
    const results: CuaStepResult[] = [];
    let stoppedEarly = false;
    let stopReason: string | undefined;
    let finalObservation: CuaGetWindowStateResult | undefined;

    for (let cursor = 0; cursor < request.steps.length; ) {
      const mapped = mapStepToUpstream(request.steps[cursor]!, request.deliveryMode);
      if (mapped.kind === "batch") {
        // 连续可批处理步骤合并为一次上游 run_steps 调用，保留原子早停语义。
        const batchStart = cursor;
        const batchCalls = [{ tool: mapped.tool, args: mapped.args }];
        cursor += 1;
        while (cursor < request.steps.length) {
          const next = mapStepToUpstream(request.steps[cursor]!, request.deliveryMode);
          if (next.kind !== "batch") break;
          batchCalls.push({ tool: next.tool, args: next.args });
          cursor += 1;
        }
        const wantObserve = cursor === request.steps.length && request.observe === true;
        const raw = await this.callTool("run_steps", {
          pid: request.pid,
          window_id: parseWindowIdNum(request.windowId) ?? request.windowId,
          steps: batchCalls,
          ...(request.deliveryMode ? { delivery_mode: request.deliveryMode } : {}),
          ...(wantObserve ? { observe: {} } : {}),
        });
        const parsed = upstreamRunStepsStructuredSchema.safeParse(raw.structuredContent);
        if (!parsed.success) {
          return cuaRunStepsResultSchema.parse({
            ok: false,
            results,
            stoppedEarly: true,
            stopReason: "invalid_response",
            error: {
              code: "driver_error",
              message: (firstText(raw.content) || "run_steps returned invalid structuredContent").slice(0, 2048),
            },
          });
        }
        for (let offset = 0; offset < parsed.data.steps.length; offset += 1) {
          const item = parsed.data.steps[offset]!;
          const reqMode = request.steps[batchStart + offset]!.deliveryMode ?? request.deliveryMode ?? "background";
          const actionResult = mapBatchStepResult(item, reqMode);
          const failed = !item.ok || actionResult.status !== "confirmed";
          const remaining = request.steps.length - (batchStart + offset) - 1;
          results.push({
            index: stepIndexStart + batchStart + offset,
            actionResult,
            ...(failed && remaining > 0 ? { skippedRemaining: remaining } : {}),
          });
          if (failed) {
            stoppedEarly = true;
            stopReason = item.code ?? item.phase ?? actionResult.status;
            break;
          }
        }
        const obsState = parsed.data.observation?.state;
        if (obsState && typeof obsState === "object") {
          finalObservation = mapUpstreamWindowState(
            { content: raw.content, structuredContent: obsState as Record<string, unknown> },
            { pid: request.pid, windowId: request.windowId },
          );
        }
        if (!parsed.data.ok || stoppedEarly) {
          stoppedEarly = true;
          break;
        }
        continue;
      }

      const step = request.steps[cursor]!;
      const mode = step.deliveryMode ?? request.deliveryMode ?? "background";
      const remaining = request.steps.length - cursor - 1;
      const idx = stepIndexStart + cursor;
      cursor += 1;
      if (mapped.kind === "local_noop" || mapped.kind === "wait") {
        if (mapped.kind === "wait") await new Promise((r) => setTimeout(r, mapped.ms));
        results.push({ index: idx, actionResult: { status: "confirmed", deliveryMode: mode, path: "none", possiblySent: false } });
      } else if (mapped.kind === "launch") {
        const res = await this.callTool("launch_app", mapped.args);
        const ok = res.isError !== true;
        results.push({
          index: idx,
          actionResult: ok
            ? { status: "confirmed", deliveryMode: mode, path: "none", possiblySent: false }
            : {
                status: "refused",
                deliveryMode: mode,
                path: "none",
                possiblySent: false,
                error: { code: "launch_failed", message: (firstText(res.content) || "launch_app failed").slice(0, 2048) },
              },
          ...(!ok && remaining > 0 ? { skippedRemaining: remaining } : {}),
        });
        if (!ok) {
          stoppedEarly = true;
          stopReason = "launch_failed";
          break;
        }
      } else {
        results.push({
          index: idx,
          actionResult: {
            status: "refused",
            deliveryMode: mode,
            path: "none",
            possiblySent: false,
            error: { code: "unsupported_step", message: mapped.reason.slice(0, 2048) },
          },
          ...(remaining > 0 ? { skippedRemaining: remaining } : {}),
        });
        stoppedEarly = true;
        stopReason = "unsupported_step";
        break;
      }
    }
    return cuaRunStepsResultSchema.parse({
      ok: true,
      results,
      ...(stoppedEarly ? { stoppedEarly: true } : {}),
      ...(stopReason ? { stopReason } : {}),
      ...(finalObservation ? { observation: finalObservation } : {}),
    });
  }

  async captureWindow(request: CuaCaptureWindowRequest): Promise<CuaCaptureWindowResult> {
    // 上游无独立 capture_window 工具：通过无树 get_window_state 取帧。
    const raw = await this.callTool("get_window_state", {
      pid: request.pid,
      window_id: parseWindowIdNum(request.windowId) ?? request.windowId,
      include_screenshot: true,
      include_accessibility_tree: false,
    });
    const s = raw.structuredContent ?? {};
    if (s.minimized === true) {
      return cuaCaptureWindowResultSchema.parse({
        ok: false,
        minimized: true,
        error: { code: "minimized", message: "target window is minimized; capture refused without restoring it" },
      });
    }
    if (raw.isError === true) {
      return cuaCaptureWindowResultSchema.parse({
        ok: false,
        error: {
          code: (typeof s.code === "string" ? s.code : "capture_failed").slice(0, 128),
          message: (firstText(raw.content) || "window capture failed").slice(0, 2048),
        },
      });
    }
    const image = firstImage(raw.content);
    const frameId = typeof s.capture_id === "string" ? s.capture_id : typeof s.frame_id === "string" ? s.frame_id : undefined;
    const width = typeof s.width === "number" && s.width > 0 ? Math.round(s.width) : undefined;
    const height = typeof s.height === "number" && s.height > 0 ? Math.round(s.height) : undefined;
    return cuaCaptureWindowResultSchema.parse({
      ok: Boolean(image),
      ...(image ? { imageBase64: image.data, mediaType: image.mimeType } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(frameId !== undefined ? { frameId } : {}),
      ...(!image ? { error: { code: "capture_empty", message: "cua-driver get_window_state returned no screenshot image" } } : {}),
    });
  }

  async valueReadback(request: CuaValueReadbackRequest): Promise<CuaValueReadbackResult> {
    // 上游无独立 value_readback 工具：通过 tree_format="elements" 读取控件真实值并本地分类判定。
    const raw = await this.callTool("get_window_state", {
      pid: request.pid,
      window_id: parseWindowIdNum(request.windowId) ?? request.windowId,
      tree_format: "elements",
      include_screenshot: false,
    });
    if (raw.isError === true) {
      const message = (firstText(raw.content) || "value_readback observation failed").slice(0, 2048);
      return cuaValueReadbackResultSchema.parse({
        ok: false,
        actionResult: { status: "unverifiable", deliveryMode: "background", path: "uia", possiblySent: false, error: { code: "driver_error", message } },
        error: { code: "driver_error", message },
      });
    }
    const after = findElementValue(raw.structuredContent ?? {}, request.elementToken);
    const valueReadback = classifyValueReadback({
      action: request.action,
      requested: request.requested,
      ...(request.before !== undefined ? { before: request.before } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(request.insertionMode ? { insertionMode: request.insertionMode } : {}),
      ...(request.chromiumEcho !== undefined ? { chromiumEcho: request.chromiumEcho } : {}),
      ...(request.delayedPublishMs !== undefined ? { delayedPublishMs: request.delayedPublishMs } : {}),
    });
    return cuaValueReadbackResultSchema.parse({
      ok: true,
      actionResult: {
        status: valueReadback.verified ? "confirmed" : "unverifiable",
        deliveryMode: "background",
        path: valueReadback.source === "chromium_echo" ? "none" : "uia",
        possiblySent: !valueReadback.verified,
        valueReadback,
      },
    });
  }

  async getZOrder(): Promise<CuaOcclusionSnapshot> {
    const windows = await this.fetchRawWindows();
    // 上游 Windows 约定：z_index 越大越靠前；按降序排列以匹配 CuaOcclusionSnapshot（索引 0 最顶层）。
    const sorted = windows
      .map((entry, idx) => ({ entry, idx }))
      .sort((a, b) =>
        a.entry.z_index !== undefined && b.entry.z_index !== undefined && a.entry.z_index !== b.entry.z_index
          ? b.entry.z_index - a.entry.z_index
          : a.idx - b.idx,
      );
    const entries: CuaWindowZOrderEntry[] = [];
    for (const { entry } of sorted) {
      const hwnd = parseWindowIdNum(entry.window_id);
      if (hwnd === undefined || !entry.bounds) continue;
      entries.push({
        hwnd,
        pid: entry.pid,
        bounds: toPhysicalRect(entry.bounds),
        ...(entry.is_on_screen !== undefined ? { visible: entry.is_on_screen } : {}),
        ...(entry.minimized !== undefined ? { minimized: entry.minimized } : {}),
        ...(entry.class_name !== undefined ? { className: entry.class_name.slice(0, 256) } : {}),
      });
    }
    return { windows: entries };
  }

  async getForegroundWindow(): Promise<number | null> {
    const rawApps = await this.callTool("list_apps", {});
    if (rawApps.isError === true) return null;
    const apps = Array.isArray(rawApps.structuredContent?.apps)
      ? rawApps.structuredContent.apps.map((row) => upstreamAppRowSchema.parse(row))
      : [];
    const activeApp = apps.find((app) => app.active === true && app.pid > 0);
    if (!activeApp) return null;
    const top = (await this.fetchRawWindows())
      .filter((w) => w.pid === activeApp.pid && w.minimized !== true && w.is_on_screen !== false)
      .sort((a, b) => (b.z_index ?? 0) - (a.z_index ?? 0))[0];
    return top ? (parseWindowIdNum(top.window_id) ?? null) : null;
  }

  async getCursorPosition(): Promise<CuaPoint | null> {
    // 上游 trycua/cua Windows daemon 仅在录像采样器内部读光标，不暴露独立 cursor_position 工具。
    return null;
  }
}
