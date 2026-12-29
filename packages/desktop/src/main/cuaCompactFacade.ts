// 2b 紧凑结构化门面（apps + computer）：
// - 纯静态扁平 JSON Schema（零 oneOf/anyOf，目标 ~4.5 KB，硬上限 5.8 KB），两工具均标 readOnlyHint: false；
// - 桥内无损映射至 Option C 19 个核心桌面工具（含 v0.88.0 region/capture_id/drag.path/click.hold、
//   invoke_menu 自动分段执行与声明式翻页循环 scroll_until），不拉起额外 Node 子进程、不读磁盘。

import type { CuaToolSchemaEntry } from "./cuaToolsSchemaCache.js";

export const CUA_COMPACT_MAX_SCHEMA_BYTES = 5_800;
export const CUA_COMPACT_MAX_STEPS = 64;
export const CUA_SCROLL_UNTIL_DEFAULT_MAX_PAGES = 8;
export const CUA_SCROLL_UNTIL_MIN_PAGES = 1;
export const CUA_SCROLL_UNTIL_MAX_PAGES = 20;
export const CUA_SCROLL_UNTIL_MAX_QUERY_LENGTH = 256;

const RUN_STEPS_ALLOWED_TOOLS = new Set([
  "click",
  "hover",
  "set_value",
  "type_text",
  "press_key",
  "scroll",
  "drag",
]);

const COMPUTER_SUPPORTED_STEP_TOOLS = new Set([
  ...RUN_STEPS_ALLOWED_TOOLS,
  "invoke_menu",
  "scroll_until",
]);

const APPS_SUPPORTED_ACTIONS = new Set([
  "list",
  "launch",
  "focus",
  "set_frame",
  "permissions",
  "clipboard_read",
  "clipboard_write",
]);

const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

/**
 * 内存静态编译的 2 工具紧凑 Schema（字节恒定保 Prompt Cache；严格禁用 oneOf/anyOf）。
 * 两工具均声明 `readOnlyHint: false`（CUA 读写一体，供 ReadOnlySubagentPermissionService fail-closed 拦截）。
 */
export const CUA_COMPACT_MCP_TOOLS: readonly CuaToolSchemaEntry[] = [
  {
    name: "apps",
    description:
      "Desktop apps/windows/clipboard. Actions: list (include_apps:true adds apps), launch, focus, set_frame, permissions, clipboard_read, clipboard_write.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          enum: ["list", "launch", "focus", "set_frame", "permissions", "clipboard_read", "clipboard_write"],
        },
        app: { type: "string" },
        pid: { type: "integer", minimum: 1 },
        window_id: { type: "integer" },
        on_screen_only: { type: "boolean" },
        include_apps: { type: "boolean" },
        name: { type: "string" },
        path: { type: "string" },
        launch_path: { type: "string" },
        aumid: { type: "string" },
        bundle_id: { type: "string" },
        urls: { type: "array", items: { type: "string" } },
        additional_arguments: { type: "array", items: { type: "string" } },
        start_minimized: { type: "boolean" },
        creates_new_application_instance: { type: "boolean" },
        x: { type: "integer" },
        y: { type: "integer" },
        width: { type: "integer", minimum: 1 },
        height: { type: "integer", minimum: 1 },
        include_text: { type: "boolean" },
        text: { type: "string" },
        image_path: { type: "string" },
        file_path: { type: "string" },
        prompt: { type: "boolean" },
      },
    },
  },
  {
    name: "computer",
    description:
      "Observe/operate a native window (scope:\"desktop\" for taskbar). Empty steps=observe; steps[1..64]=actions (virtual cursor background; foreground_fallback:true retries rejected step). Use scroll_until last for multi-page list search.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        pid: { type: "integer", minimum: 1 },
        window_id: { type: "integer" },
        scope: { type: "string", enum: ["window", "desktop"] },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: CUA_COMPACT_MAX_STEPS,
          items: {
            type: "object",
            required: ["tool"],
            additionalProperties: true,
            properties: {
              tool: {
                type: "string",
                enum: ["click", "hover", "drag", "type_text", "press_key", "set_value", "scroll", "invoke_menu", "scroll_until"],
              },
              element_token: { type: "string" },
              x: { type: "number" },
              y: { type: "number" },
              from_x: { type: "number" },
              from_y: { type: "number" },
              to_x: { type: "number" },
              to_y: { type: "number" },
              path: {
                type: "array",
                minItems: 2,
                maxItems: 400,
                items: { type: "array", minItems: 2, maxItems: 2, items: { type: "number" } },
              },
              menu_path: {
                type: "array",
                minItems: 1,
                maxItems: 16,
                items: { type: "string" },
              },
              button: { type: "string", enum: ["left", "right", "middle"] },
              count: { type: "integer", minimum: 1, maximum: 3 },
              hold: { type: "string", enum: ["down", "up"] },
              modifier: { type: "string" },
              modifiers: { type: "array", items: { type: "string" } },
              action: { type: "string" },
              text: { type: "string" },
              value: { type: "string" },
              key: { type: "string" },
              literal: { type: "boolean" },
              direction: { type: "string", enum: ["up", "down", "left", "right"] },
              amount: { type: "integer", minimum: 1, maximum: 10 },
              by: { type: "string", enum: ["page", "line"] },
              query: { type: "string", maxLength: CUA_SCROLL_UNTIL_MAX_QUERY_LENGTH, description: "scroll_until target text (a|b)." },
              max_pages: { type: "integer", minimum: CUA_SCROLL_UNTIL_MIN_PAGES, maximum: CUA_SCROLL_UNTIL_MAX_PAGES },
              duration_ms: { type: "integer", minimum: 0 },
              delay_ms: { type: "integer", minimum: 0 },
              capture_id: { type: "string" },
              scope: { type: "string", enum: ["window", "desktop"] },
              delivery_mode: { type: "string", enum: ["background", "foreground"] },
            },
          },
        },
        delivery_mode: { type: "string", enum: ["background", "foreground"] },
        foreground_fallback: { type: "boolean" },
        delay_ms: { type: "integer", minimum: 0, maximum: 5000 },
        observe: { type: "boolean" },
        query: { type: "string", maxLength: CUA_SCROLL_UNTIL_MAX_QUERY_LENGTH },
        since: { type: "string" },
        tree_format: { type: "string", enum: ["markdown", "elements", "both"] },
        include_screenshot: { type: "boolean" },
        include_accessibility_tree: { type: "boolean" },
        display_only: { type: "boolean" },
        region: {
          type: "object",
          required: ["x", "y", "width", "height"],
          additionalProperties: false,
          properties: {
            x: { type: "number", minimum: 0 },
            y: { type: "number", minimum: 0 },
            width: { type: "number", minimum: 1 },
            height: { type: "number", minimum: 1 },
          },
          description: "Native-resolution crop box.",
        },
        capture_id: { type: "string" },
        max_image_dimension: { type: "integer", minimum: 0 },
        screenshot_format: { type: "string", enum: ["png", "jpeg"] },
        screenshot_quality: { type: "integer", minimum: 1, maximum: 95 },
        max_depth: { type: "integer", minimum: 1 },
        max_elements: { type: "integer", minimum: 1 },
        timeout_ms: { type: "integer", minimum: 100, maximum: 120000 },
        metadata_only: { type: "string", enum: ["display", "pointer"] },
      },
    },
  },
];

export type UpstreamCallFn = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<Record<string, unknown>>;

export interface CompactScrollUntilSummary {
  found: boolean;
  query: string;
  direction: "up" | "down" | "left" | "right";
  pages_scrolled: number;
  stop_reason: "matched" | "end_of_scroll" | "max_pages" | "error";
  matched_preview?: string;
  error?: string;
}

interface NormalizedStep {
  readonly tool: string;
  readonly args: Record<string, unknown>;
}

interface ScrollUntilSpec {
  readonly query: string;
  readonly direction: "up" | "down" | "left" | "right";
  readonly maxPages: number;
  readonly amount: number;
  readonly by: "page" | "line";
  readonly elementToken?: string;
  readonly x?: number;
  readonly y?: number;
  readonly deliveryMode?: "background" | "foreground";
}

export type AppsCallPlan =
  | { readonly kind: "list"; readonly listWindowsArgs: Record<string, unknown>; readonly includeApps: boolean }
  | { readonly kind: "single"; readonly tool: string; readonly args: Record<string, unknown> };

export type ComputerCallPlan =
  | { readonly kind: "observe"; readonly tool: "get_window_state" | "get_desktop_state"; readonly args: Record<string, unknown> }
  | {
      readonly kind: "actions";
      readonly pid?: number;
      readonly windowId?: number;
      readonly scope: "window" | "desktop";
      readonly steps: NormalizedStep[];
      readonly scrollUntil: ScrollUntilSpec | null;
      readonly deliveryMode?: "background" | "foreground";
      readonly foregroundFallback: boolean;
      readonly delayMs?: number;
      readonly observe: boolean;
      readonly actionObserveArgs: Record<string, unknown>;
      readonly finalObserveArgs: Record<string, unknown>;
    };

export type ValidationResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPositiveInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;
const isFiniteInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && Number.isFinite(v);
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isDeliveryMode = (v: unknown): v is "background" | "foreground" => v === "background" || v === "foreground";

function pickDefined(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function makeToolError(message: string, extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: message, ...extra }) }],
    isError: true,
  };
}

export function extractResultText(result: Record<string, unknown>): string {
  const content = result.content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n");
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isBackgroundUnavailableResult(result: Record<string, unknown>): boolean {
  const text = extractResultText(result);
  const parsed = parseJsonObjectSafe(text);
  const errorObj = isRecord(parsed?.error) ? parsed.error : null;
  if (
    parsed?.code === "background_unavailable" ||
    parsed?.error === "background_unavailable" ||
    parsed?.reason === "background_unavailable" ||
    errorObj?.code === "background_unavailable" ||
    errorObj?.reason === "background_unavailable"
  ) {
    return true;
  }
  return result.isError === true && /\bbackground_unavailable\b/u.test(text);
}

export function normalizePageFingerprint(text: string): string {
  return text
    // 剥离每轮变化的快照 ID 前缀（如 s00000001:4 → :4）与时间戳/耗时字段，避免误判未触底。
    .replace(/\bs[0-9a-f]{1,16}:(?=\d+)/giu, ":")
    .replace(/"(?:snapshot_id|capture_id|state_id)"\s*:\s*"[^"]*"/giu, "")
    .replace(/"elapsed_ms"\s*:\s*\d+(?:\.\d+)?/giu, "")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

export function matchesScrollQuery(
  text: string,
  query: string,
): { readonly matched: boolean; readonly preview?: string } {
  const terms = query
    .split("|")
    .map((term) => term.trim())
    .filter((term) => term.length > 0);
  if (terms.length === 0) return { matched: false };
  const lines = text.split(/\r?\n/u);
  for (const term of terms) {
    const needle = term.toLowerCase();
    for (const line of lines) {
      const idx = line.toLowerCase().indexOf(needle);
      if (idx === -1) continue;
      const trimmed = line.trim();
      const preview =
        trimmed.length <= 120
          ? trimmed
          : trimmed.slice(Math.max(0, idx - 30), Math.min(trimmed.length, idx + needle.length + 60)).trim();
      return { matched: true, preview };
    }
    const lowerText = text.toLowerCase();
    const fallbackIdx = lowerText.indexOf(needle);
    if (fallbackIdx !== -1) {
      const start = Math.max(0, fallbackIdx - 30);
      const end = Math.min(text.length, fallbackIdx + needle.length + 60);
      return { matched: true, preview: text.slice(start, end).replace(/\s+/gu, " ").trim() };
    }
  }
  return { matched: false };
}

export function validateAndBuildAppsPlan(rawArgs: Record<string, unknown>): ValidationResult<AppsCallPlan> {
  const rawAction = typeof rawArgs.action === "string" ? rawArgs.action.trim().toLowerCase() : "list";
  const action = rawAction === "clipboard" ? "clipboard_read" : rawAction || "list";
  if (!APPS_SUPPORTED_ACTIONS.has(action)) {
    return { ok: false, error: `Unsupported apps action '${action}'. Expected one of: list, launch, focus, set_frame, permissions, clipboard_read, clipboard_write.` };
  }
  if (action === "list") {
    return {
      ok: true,
      value: {
        kind: "list",
        listWindowsArgs: pickDefined(rawArgs, ["app", "pid", "on_screen_only"]),
        includeApps: rawArgs.include_apps === true,
      },
    };
  }
  if (action === "launch") {
    const launchArgs = pickDefined(rawArgs, [
      "name",
      "path",
      "launch_path",
      "aumid",
      "bundle_id",
      "urls",
      "additional_arguments",
      "start_minimized",
      "creates_new_application_instance",
    ]);
    const hasTarget =
      isNonEmptyString(launchArgs.name) ||
      isNonEmptyString(launchArgs.path) ||
      isNonEmptyString(launchArgs.launch_path) ||
      isNonEmptyString(launchArgs.aumid) ||
      isNonEmptyString(launchArgs.bundle_id) ||
      (Array.isArray(launchArgs.urls) && launchArgs.urls.some((item) => isNonEmptyString(item)));
    if (!hasTarget) {
      return { ok: false, error: "apps launch requires at least one of: name, path, launch_path, aumid, bundle_id, or non-empty urls." };
    }
    return { ok: true, value: { kind: "single", tool: "launch_app", args: launchArgs } };
  }
  if (action === "focus") {
    if (!isPositiveInt(rawArgs.pid)) {
      return { ok: false, error: "apps focus requires a positive integer pid." };
    }
    return { ok: true, value: { kind: "single", tool: "bring_to_front", args: pickDefined(rawArgs, ["pid", "window_id"]) } };
  }
  if (action === "set_frame") {
    if (
      !isPositiveInt(rawArgs.pid) ||
      !isFiniteInt(rawArgs.window_id) ||
      !isFiniteInt(rawArgs.x) ||
      !isFiniteInt(rawArgs.y) ||
      !isPositiveInt(rawArgs.width) ||
      !isPositiveInt(rawArgs.height)
    ) {
      return { ok: false, error: "apps set_frame requires integer pid (>=1), window_id, x, y, width (>=1), and height (>=1)." };
    }
    return {
      ok: true,
      value: { kind: "single", tool: "set_window_frame", args: pickDefined(rawArgs, ["pid", "window_id", "x", "y", "width", "height"]) },
    };
  }
  if (action === "permissions") {
    return { ok: true, value: { kind: "single", tool: "check_permissions", args: pickDefined(rawArgs, ["prompt"]) } };
  }
  if (action === "clipboard_read") {
    return { ok: true, value: { kind: "single", tool: "clipboard_read", args: pickDefined(rawArgs, ["include_text"]) } };
  }
  // clipboard_write：校验 text / image_path / file_path 恰好提供其一。
  const hasText = typeof rawArgs.text === "string";
  const hasImagePath = isNonEmptyString(rawArgs.image_path);
  const hasFilePath = isNonEmptyString(rawArgs.file_path);
  const providedCount = Number(hasText) + Number(hasImagePath) + Number(hasFilePath);
  if (providedCount !== 1) {
    return { ok: false, error: "apps clipboard_write requires exactly one of: text, image_path, or file_path." };
  }
  return {
    ok: true,
    value: {
      kind: "single",
      tool: "clipboard_write",
      args: hasText
        ? { text: rawArgs.text }
        : hasImagePath
          ? { image_path: rawArgs.image_path }
          : { file_path: rawArgs.file_path },
    },
  };
}

function normalizeStep(rawStep: unknown, index: number): ValidationResult<NormalizedStep> {
  if (!isRecord(rawStep)) {
    return { ok: false, error: `computer.steps[${index}] must be an object.` };
  }
  const tool = typeof rawStep.tool === "string" ? rawStep.tool.trim() : "";
  if (!tool || !COMPUTER_SUPPORTED_STEP_TOOLS.has(tool)) {
    return { ok: false, error: `computer.steps[${index}] has unsupported tool '${tool}'.` };
  }
  // 防御性兼容 `{ tool, args }` 与扁平 `{ tool, ...args }` 两种写法；扁平字段优先于嵌套 args 避免静默丢失。
  const nestedArgs = isRecord(rawStep.args) ? rawStep.args : {};
  const args: Record<string, unknown> = { ...nestedArgs };
  for (const [key, value] of Object.entries(rawStep)) {
    if (key === "tool" || key === "args" || value === undefined) continue;
    args[key] = value;
  }
  // 2b Schema 中 invoke_menu 使用 menu_path（与 drag.path 点阵类型彻底隔离，避免扁平 Schema 冲突）；兼容传入 path。
  if (tool === "invoke_menu" && args.path === undefined && Array.isArray(args.menu_path)) {
    args.path = args.menu_path;
    delete args.menu_path;
  } else if (tool === "invoke_menu" && args.menu_path !== undefined) {
    delete args.menu_path;
  }
  return { ok: true, value: { tool, args } };
}

function parseScrollUntilSpec(stepArgs: Record<string, unknown>, fallbackDeliveryMode?: "background" | "foreground"): ValidationResult<ScrollUntilSpec> {
  const query = typeof stepArgs.query === "string" ? stepArgs.query.trim() : "";
  if (!query || query.length > CUA_SCROLL_UNTIL_MAX_QUERY_LENGTH) {
    return { ok: false, error: `scroll_until requires a non-empty query up to ${CUA_SCROLL_UNTIL_MAX_QUERY_LENGTH} chars.` };
  }
  const rawDir = typeof stepArgs.direction === "string" ? stepArgs.direction.trim().toLowerCase() : "down";
  if (!SCROLL_DIRECTIONS.has(rawDir)) {
    return { ok: false, error: `scroll_until direction must be one of: up, down, left, right.` };
  }
  const rawMaxPages = stepArgs.max_pages;
  const maxPages =
    typeof rawMaxPages === "number" && Number.isFinite(rawMaxPages)
      ? Math.max(CUA_SCROLL_UNTIL_MIN_PAGES, Math.min(CUA_SCROLL_UNTIL_MAX_PAGES, Math.round(rawMaxPages)))
      : CUA_SCROLL_UNTIL_DEFAULT_MAX_PAGES;
  const rawAmount = stepArgs.amount;
  const amount =
    typeof rawAmount === "number" && Number.isFinite(rawAmount)
      ? Math.max(1, Math.min(10, Math.round(rawAmount)))
      : 1;
  const by = stepArgs.by === "line" ? "line" : "page";
  const deliveryMode = isDeliveryMode(stepArgs.delivery_mode) ? stepArgs.delivery_mode : fallbackDeliveryMode;
  return {
    ok: true,
    value: {
      query,
      direction: rawDir as ScrollUntilSpec["direction"],
      maxPages,
      amount,
      by,
      ...(typeof stepArgs.element_token === "string" && stepArgs.element_token.trim()
        ? { elementToken: stepArgs.element_token.trim() }
        : {}),
      ...(typeof stepArgs.x === "number" && Number.isFinite(stepArgs.x) ? { x: stepArgs.x } : {}),
      ...(typeof stepArgs.y === "number" && Number.isFinite(stepArgs.y) ? { y: stepArgs.y } : {}),
      ...(deliveryMode ? { deliveryMode } : {}),
    },
  };
}

const WINDOW_OBSERVE_KEYS = [
  "query",
  "since",
  "tree_format",
  "include_screenshot",
  "include_accessibility_tree",
  "display_only",
  "region",
  "capture_id",
  "max_image_dimension",
  "screenshot_format",
  "screenshot_quality",
  "max_depth",
  "max_elements",
  "timeout_ms",
] as const;

const DESKTOP_OBSERVE_KEYS = [
  "capture_id",
  "display_only",
  "max_image_dimension",
  "metadata_only",
  "region",
  "screenshot_format",
  "screenshot_quality",
] as const;

export function validateAndBuildComputerPlan(rawArgs: Record<string, unknown>): ValidationResult<ComputerCallPlan> {
  const scope = rawArgs.scope === "desktop" ? "desktop" : "window";
  const pid = isPositiveInt(rawArgs.pid) ? rawArgs.pid : undefined;
  const windowId = isFiniteInt(rawArgs.window_id) ? rawArgs.window_id : undefined;
  const rawSteps = rawArgs.steps;

  if (rawSteps === undefined || (Array.isArray(rawSteps) && rawSteps.length === 0)) {
    if (scope === "desktop") {
      return {
        ok: true,
        value: {
          kind: "observe",
          tool: "get_desktop_state",
          args: pickDefined(rawArgs, DESKTOP_OBSERVE_KEYS),
        },
      };
    }
    if (pid === undefined || windowId === undefined) {
      return { ok: false, error: "computer window observation requires positive integer pid and integer window_id (or pass scope:\"desktop\")." };
    }
    return {
      ok: true,
      value: {
        kind: "observe",
        tool: "get_window_state",
        args: { pid, window_id: windowId, ...pickDefined(rawArgs, WINDOW_OBSERVE_KEYS) },
      },
    };
  }

  if (!Array.isArray(rawSteps)) {
    return { ok: false, error: "computer.steps must be an array." };
  }
  if (rawSteps.length > CUA_COMPACT_MAX_STEPS) {
    return { ok: false, error: `computer.steps supports at most ${CUA_COMPACT_MAX_STEPS} steps.` };
  }
  const steps: NormalizedStep[] = [];
  for (let i = 0; i < rawSteps.length; i += 1) {
    const normalized = normalizeStep(rawSteps[i], i);
    if (!normalized.ok) return normalized;
    steps.push(normalized.value);
  }

  const deliveryMode = isDeliveryMode(rawArgs.delivery_mode) ? rawArgs.delivery_mode : undefined;
  const scrollUntilIndex = steps.findIndex((step) => step.tool === "scroll_until");
  let scrollUntil: ScrollUntilSpec | null = null;
  if (scrollUntilIndex !== -1) {
    if (scrollUntilIndex !== steps.length - 1) {
      return { ok: false, error: "scroll_until must be the last (or only) step in computer.steps." };
    }
    if (pid === undefined || windowId === undefined) {
      return { ok: false, error: "scroll_until requires positive integer pid and integer window_id." };
    }
    const parsed = parseScrollUntilSpec(steps[scrollUntilIndex]!.args, deliveryMode);
    if (!parsed.ok) return parsed;
    scrollUntil = parsed.value;
  }

  const baseObserve = pickDefined(rawArgs, WINDOW_OBSERVE_KEYS);
  // 动作后默认 observe 走上游省流组合（since:"latest" + include_screenshot:false，0 图像 token）；
  // scroll_until 终态观察则默认带原生截图且不强加 since:"latest"，确保命中页完整可见。
  const actionObserveArgs: Record<string, unknown> = {
    ...(pid !== undefined ? { pid } : {}),
    ...(windowId !== undefined ? { window_id: windowId } : {}),
    ...baseObserve,
    since: baseObserve.since !== undefined ? baseObserve.since : "latest",
    include_screenshot: baseObserve.include_screenshot === true,
  };
  const finalObserveWithoutSince = { ...baseObserve };
  if (finalObserveWithoutSince.since === undefined) delete finalObserveWithoutSince.since;
  const finalObserveArgs: Record<string, unknown> = {
    ...(pid !== undefined ? { pid } : {}),
    ...(windowId !== undefined ? { window_id: windowId } : {}),
    ...finalObserveWithoutSince,
    include_screenshot: baseObserve.include_screenshot !== false,
    include_accessibility_tree: baseObserve.include_accessibility_tree !== false,
  };
  const delayMs =
    typeof rawArgs.delay_ms === "number" && Number.isInteger(rawArgs.delay_ms) && rawArgs.delay_ms >= 0 && rawArgs.delay_ms <= 5000
      ? rawArgs.delay_ms
      : undefined;

  return {
    ok: true,
    value: {
      kind: "actions",
      ...(pid !== undefined ? { pid } : {}),
      ...(windowId !== undefined ? { windowId } : {}),
      scope,
      steps,
      scrollUntil,
      ...(deliveryMode ? { deliveryMode } : {}),
      foregroundFallback: rawArgs.foreground_fallback === true,
      ...(delayMs !== undefined ? { delayMs } : {}),
      observe: rawArgs.observe !== false,
      actionObserveArgs,
      finalObserveArgs,
    },
  };
}

export async function executeAppsPlan(
  plan: AppsCallPlan,
  callUpstream: UpstreamCallFn,
  signal: AbortSignal,
  throwIfAborted: () => void,
): Promise<Record<string, unknown>> {
  if (plan.kind === "single") {
    return await callUpstream(plan.tool, plan.args, signal);
  }
  const windowsRes = await callUpstream("list_windows", plan.listWindowsArgs, signal);
  if (!plan.includeApps || windowsRes.isError === true) return windowsRes;
  throwIfAborted();
  const appsRes = await callUpstream("list_apps", {}, signal);
  if (appsRes.isError === true) return appsRes;
  const windowsText = extractResultText(windowsRes);
  const appsText = extractResultText(appsRes);
  const windowsData = parseJsonObjectSafe(windowsText) ?? windowsText;
  const appsData = parseJsonObjectSafe(appsText) ?? appsText;
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          windows: isRecord(windowsData) && "windows" in windowsData ? windowsData.windows : windowsData,
          apps: isRecord(appsData) && "apps" in appsData ? appsData.apps : appsData,
        }),
      },
    ],
  };
}

type ActionSegment =
  | { readonly kind: "batch"; readonly steps: NormalizedStep[] }
  | { readonly kind: "invoke_menu"; readonly step: NormalizedStep };

function segmentActionSteps(steps: readonly NormalizedStep[]): ActionSegment[] {
  const segments: ActionSegment[] = [];
  for (const step of steps) {
    if (step.tool === "invoke_menu") {
      segments.push({ kind: "invoke_menu", step });
      continue;
    }
    const last = segments.at(-1);
    if (last?.kind === "batch") last.steps.push(step);
    else segments.push({ kind: "batch", steps: [step] });
  }
  return segments;
}

function mergeStepWindowDefaults(
  args: Record<string, unknown>,
  pid: number | undefined,
  windowId: number | undefined,
  scope: "window" | "desktop",
  defaultDeliveryMode?: "background" | "foreground",
): Record<string, unknown> {
  const effectiveScope = args.scope === "desktop" || args.scope === "window" ? args.scope : scope;
  const out: Record<string, unknown> = { ...args };
  if (effectiveScope !== "desktop") {
    if (out.pid === undefined && pid !== undefined) out.pid = pid;
    if (out.window_id === undefined && windowId !== undefined) out.window_id = windowId;
  } else if (out.scope === undefined) {
    out.scope = "desktop";
  }
  if (out.delivery_mode === undefined && defaultDeliveryMode) out.delivery_mode = defaultDeliveryMode;
  return out;
}

async function runSegmentedActions(
  steps: readonly NormalizedStep[],
  plan: Extract<ComputerCallPlan, { kind: "actions" }>,
  attachObserve: boolean,
  callUpstream: UpstreamCallFn,
  signal: AbortSignal,
  throwIfAborted: () => void,
): Promise<Record<string, unknown>> {
  const segments = segmentActionSteps(steps);
  if (steps.length === 1 && !attachObserve && !plan.foregroundFallback && segments[0]?.kind === "batch") {
    const only = steps[0]!;
    return await callUpstream(
      only.tool,
      mergeStepWindowDefaults(only.args, plan.pid, plan.windowId, plan.scope, plan.deliveryMode),
      signal,
    );
  }
  const hasInvokeMenu = segments.some((seg) => seg.kind === "invoke_menu");
  const wantObserve = attachObserve && plan.pid !== undefined && plan.windowId !== undefined;
  let lastResult: Record<string, unknown> = { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };

  for (const segment of segments) {
    throwIfAborted();
    if (segment.kind === "batch") {
      const batchArgs: Record<string, unknown> = {
        steps: segment.steps.map((step) => ({ tool: step.tool, args: step.args })),
      };
      if (plan.pid !== undefined && plan.scope !== "desktop") batchArgs.pid = plan.pid;
      if (plan.windowId !== undefined && plan.scope !== "desktop") batchArgs.window_id = plan.windowId;
      if (plan.deliveryMode) batchArgs.delivery_mode = plan.deliveryMode;
      if (plan.foregroundFallback) batchArgs.foreground_fallback = true;
      if (plan.delayMs !== undefined) batchArgs.delay_ms = plan.delayMs;
      if (!hasInvokeMenu && wantObserve) batchArgs.observe = plan.actionObserveArgs;
      lastResult = await callUpstream("run_steps", batchArgs, signal);
    } else {
      const menuArgs = mergeStepWindowDefaults(segment.step.args, plan.pid, plan.windowId, "window", plan.deliveryMode);
      lastResult = await callUpstream("invoke_menu", menuArgs, signal);
      if (plan.foregroundFallback && menuArgs.delivery_mode !== "foreground" && isBackgroundUnavailableResult(lastResult)) {
        throwIfAborted();
        lastResult = await callUpstream("invoke_menu", { ...menuArgs, delivery_mode: "foreground" }, signal);
      }
    }
    if (lastResult.isError === true) return lastResult;
  }

  if (hasInvokeMenu && wantObserve) {
    throwIfAborted();
    lastResult = await callUpstream("get_window_state", plan.actionObserveArgs, signal);
  }
  return lastResult;
}

export async function executeComputerPlan(
  plan: ComputerCallPlan,
  callUpstream: UpstreamCallFn,
  signal: AbortSignal,
  throwIfAborted: () => void,
): Promise<Record<string, unknown>> {
  if (plan.kind === "observe") {
    return await callUpstream(plan.tool, plan.args, signal);
  }
  if (!plan.scrollUntil) {
    return await runSegmentedActions(plan.steps, plan, plan.observe, callUpstream, signal, throwIfAborted);
  }
  if (plan.pid === undefined || plan.windowId === undefined) {
    return makeToolError("scroll_until requires positive integer pid and integer window_id.");
  }

  // 前序步骤先跑（不附中间 observe），失败即停不进入翻页循环。
  if (plan.steps.length > 1) {
    const prefixRes = await runSegmentedActions(plan.steps.slice(0, -1), plan, false, callUpstream, signal, throwIfAborted);
    if (prefixRes.isError === true) return prefixRes;
  }

  const spec = plan.scrollUntil;
  const summary: CompactScrollUntilSummary = {
    found: false,
    query: spec.query,
    direction: spec.direction,
    pages_scrolled: 0,
    stop_reason: "max_pages",
  };
  let prevFingerprint: string | null = null;

  for (let page = 0; page <= spec.maxPages; page += 1) {
    throwIfAborted();
    const stateRes = await callUpstream(
      "get_window_state",
      {
        pid: plan.pid,
        window_id: plan.windowId,
        include_screenshot: false,
        include_accessibility_tree: true,
      },
      signal,
    );
    if (stateRes.isError === true) {
      summary.stop_reason = "error";
      summary.error = extractResultText(stateRes).slice(0, 300) || "get_window_state failed";
      break;
    }
    const text = extractResultText(stateRes);
    const match = matchesScrollQuery(text, spec.query);
    if (match.matched) {
      summary.found = true;
      summary.stop_reason = "matched";
      if (match.preview) summary.matched_preview = match.preview;
      break;
    }
    const fingerprint = normalizePageFingerprint(text);
    if (page > 0 && fingerprint === prevFingerprint) {
      summary.stop_reason = "end_of_scroll";
      break;
    }
    prevFingerprint = fingerprint;
    if (page === spec.maxPages) {
      summary.stop_reason = "max_pages";
      break;
    }

    throwIfAborted();
    const scrollArgs: Record<string, unknown> = {
      pid: plan.pid,
      window_id: plan.windowId,
      direction: spec.direction,
      by: spec.by,
      amount: spec.amount,
      ...(spec.elementToken ? { element_token: spec.elementToken } : {}),
      ...(spec.x !== undefined ? { x: spec.x } : {}),
      ...(spec.y !== undefined ? { y: spec.y } : {}),
      ...(spec.deliveryMode ? { delivery_mode: spec.deliveryMode } : {}),
    };
    let scrollRes = await callUpstream("scroll", scrollArgs, signal);
    if (plan.foregroundFallback && scrollArgs.delivery_mode !== "foreground" && isBackgroundUnavailableResult(scrollRes)) {
      throwIfAborted();
      scrollRes = await callUpstream("scroll", { ...scrollArgs, delivery_mode: "foreground" }, signal);
    }
    if (scrollRes.isError === true) {
      summary.stop_reason = "error";
      summary.error = extractResultText(scrollRes).slice(0, 300) || "scroll failed";
      break;
    }
    summary.pages_scrolled += 1;
  }

  const headerBlock = { type: "text", text: JSON.stringify({ scroll_until: summary }) };
  if (!plan.observe) {
    return {
      content: [headerBlock],
      ...(summary.stop_reason === "error" ? { isError: true } : {}),
    };
  }
  throwIfAborted();
  const finalRes = await callUpstream("get_window_state", plan.finalObserveArgs, signal);
  const existingContent = Array.isArray(finalRes.content) ? finalRes.content : [];
  return {
    ...finalRes,
    content: [headerBlock, ...existingContent],
    ...(summary.stop_reason === "error" ? { isError: true } : {}),
  };
}
