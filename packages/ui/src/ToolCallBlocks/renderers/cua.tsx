/* oxlint-disable eslint(max-lines) -- summary 与同源 detail 投影暂集中维护，本次 review fix 不扩大重构范围。 */
import { type ReactNode, useCallback, useMemo } from "react";
import type { ApplicationIconRequest } from "@zcode/shared";
import { CheckCircle2, ChevronRight, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { isZCodeCuaToolName } from "@/lib/cuaPermissionAction.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import { readCuaActionDetail } from "@/ToolCallBlocks/renderers/cuaActionDetail.js";
import { buildCuaAccessDetails } from "@/ToolCallBlocks/renderers/cuaAccessDetails.js";
import { CuaToolCallDetails } from "@/ToolCallBlocks/renderers/cuaDetails.js";
import { CuaScreenshotSection } from "@/ToolCallBlocks/renderers/CuaScreenshotSection.js";
import { readCuaErrorDetails } from "@/ToolCallBlocks/renderers/cuaErrorDetails.js";
import { CUA_FALLBACK_ICON } from "@/ToolCallBlocks/renderers/cuaIcon.js";
import { CuaAppSummaryIcon } from "@/ToolCallBlocks/renderers/cuaAppSummaryIcon.js";
import {
  readCuaActionTargetName,
  readCuaAppName,
  readCuaResultBundleId,
  readCuaResultListCount,
  readCuaResultState,
} from "@/ToolCallBlocks/renderers/cuaResultState.js";
import {
  buildCuaDetailList,
  type CuaDetailList,
} from "@/ToolCallBlocks/renderers/cuaListDetails.js";
import {
  buildCuaScreenshotDetails,
  type CuaScreenshotDetails,
} from "@/ToolCallBlocks/renderers/cuaScreenshotDetails.js";
import { CUA_TOOL_SUMMARY_IDS } from "@/ToolCallBlocks/renderers/cuaSummaryMessages.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";
import { readToolResultDisplay } from "@/ToolCallBlocks/toolResultDisplay.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readText(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readNumber(record: Record<string, unknown> | null, key: string): number | null {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeCuaToolName(value: string | null | undefined): string {
  return value?.trim().toLowerCase().replace(/-/g, "_") ?? "";
}

function readCuaToolName(value: string | null | undefined): string | null {
  const normalized = normalizeCuaToolName(value);
  // trycua/cua-driver 2b 紧凑 2 工具与历史 Option C 19 工具：统一保留在 cua_driver_* 命名空间，
  // 兼容 mcp__cua_driver__*、mcp__cua__driver_*、mcp_cua_driver_* 与 mcp__cua-driver__*。
  // 修复原因：此前把 Option C 工具误别名到旧 macOS computer-use 分支，导致 15 个单步工具丢失
  // CUA_DISABLED / isError 解析、截图预览与新参数，且 run_steps 因只读 actions 而退化为“查看窗口画面”。
  const driverMatch = /(?:^|_)cua_+driver(?:__|_)+([a-z0-9_]+)$/u.exec(normalized);
  if (driverMatch) {
    return `cua_driver_${driverMatch[1]!}`;
  }
  // 工单 02：新原生 3 工具与 Antigravity mcp__zcode-host__zcode_cua_* 映射到统一 action 名。
  const compact = normalized.replace(/[-_]/gu, "");
  if (compact === "cuaapps") return "cua_apps";
  if (compact === "cuaoverlay") return "cua_overlay";
  if (compact === "cuatask") return "cua_task";
  if (normalized.includes("zcode_cua_apps")) return "cua_apps";
  if (normalized.includes("zcode_cua_overlay")) return "cua_overlay";
  if (normalized.includes("zcode_cua_task")) return "cua_task";
  // cua server key 段为 computer_use（feat）或 plugin namespace 里的 computer_use（main v3.5.3）。
  if (!normalized.includes("computer_use")) return null;
  // action = 最后一个 "__" 之后的段。兼容两种命名：
  //   feat:        mcp__computer_use__<action>
  //   main namesp: mcp__plugin_zcode_cua_computer_use__<action>
  // 都取尾部 <action>（get_app_state / left_click / type ...）。
  const lastSep = normalized.lastIndexOf("__");
  const shortName = lastSep >= 0 ? normalized.slice(lastSep + 2) : normalized;
  return /^[a-z0-9_]+$/u.test(shortName) ? shortName : null;
}

function readRawToolName(raw: unknown): string | null {
  const record = asRecord(raw);
  for (const key of ["toolName", "tool_name", "name"] as const) {
    const value = readText(record, key);
    if (value) return value;
  }
  return null;
}

function readCuaUserTitle(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): string | null {
  const raw = asRecord(toolCall.raw);
  for (const input of [asRecord(toolCall.input), asRecord(raw?.rawInput), asRecord(raw?.input)]) {
    const title = readText(input, "title");
    if (title) return title;
  }
  return null;
}

function collectToolNames(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): Array<string | null | undefined> {
  return [toolCall.toolName, toolCall.kind, toolCall.title, readRawToolName(toolCall.raw)];
}

function readBundleId(input: unknown): string | null {
  const record = asRecord(input);
  for (const container of [asRecord(record?.app), asRecord(record?.app_ref), record]) {
    const bundleId = readText(container, "bundle_id") ?? readText(container, "bundleId");
    if (bundleId) return bundleId;
  }
  return null;
}

export function readCuaApplicationIconRequest(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): ApplicationIconRequest | string | null {
  const display = readToolResultDisplay(toolCall.raw);
  if (display?.kind === "cua" && display.targetApp) {
    return display.targetApp.iconLocators.length > 0
      ? { locators: display.targetApp.iconLocators }
      : null;
  }
  // 历史记录没有 authority metadata 时继续兼容旧 bundle_id；新记录即使 locator
  // 为空也不回退模型 input，避免身份冲突后重新显示未经 Helper 校验的图标。
  return readBundleId(toolCall.input) ?? readCuaResultBundleId(toolCall);
}

interface CuaDetailRow {
  labelId: string;
  value: string;
  code?: boolean;
  status?: boolean;
}

export interface CuaDetailsModel {
  actionRows: CuaDetailRow[];
  resultId: string;
  resultValues?: Record<string, string>;
  stateRows: CuaDetailRow[];
  success: boolean;
  list?: CuaDetailList;
  permissionRows?: CuaDetailRow[];
  environmentRows?: CuaDetailRow[];
  screenshot?: CuaScreenshotDetails;
  failureReasonId?: string;
  failureReason?: string;
  suggestedActionId?: string;
  suggestedAction?: string;
}

function readTargetDescription(
  input: unknown,
): { id: string; values: Record<string, string> } | null {
  const target = asRecord(asRecord(input)?.target);
  if (target?.type === "element" && typeof target.index === "number") {
    return {
      id: "chat.toolCall.cua.details.elementTarget",
      values: { index: String(target.index) },
    };
  }
  if (
    target?.type === "coordinate" &&
    typeof target.x === "number" &&
    typeof target.y === "number"
  ) {
    return {
      id: "chat.toolCall.cua.details.coordinateTarget",
      values: { x: String(target.x), y: String(target.y) },
    };
  }
  return null;
}

function parseNewCuaPayload(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): Record<string, unknown> | null {
  const candidates = [toolCall.output, readText(asRecord(toolCall.raw), "rawOutput")];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    try {
      const parsed = JSON.parse(candidate);
      const record = asRecord(parsed);
      if (record) return record;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function readCuaDriverAppTarget(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return `PID ${value}`;
  const record = asRecord(value);
  if (!record) return null;
  const direct =
    readText(record, "name") ??
    readText(record, "app") ??
    readText(record, "title") ??
    readText(record, "display_name") ??
    readText(record, "bundle_id") ??
    readText(record, "bundleId") ??
    readText(record, "id");
  if (direct) return direct;
  const pid = readNumber(record, "pid");
  return pid !== null ? `PID ${pid}` : null;
}

interface CuaDriverStepView {
  index: number;
  labelId: string | null;
  rawType: string;
  detail: string | null;
  deliveryMode: "background" | "foreground" | null;
}

function isCuaDriverToolName(toolName: string | null): toolName is string {
  return typeof toolName === "string" && toolName.startsWith("cua_driver_");
}

const CUA_DRIVER_STEP_LABEL_IDS: Record<string, string> = {
  click: "chat.toolCall.cua.driver.step.click",
  left_click: "chat.toolCall.cua.driver.step.click",
  double_click: "chat.toolCall.cua.driver.step.doubleClick",
  triple_click: "chat.toolCall.cua.driver.step.tripleClick",
  right_click: "chat.toolCall.cua.driver.step.rightClick",
  middle_click: "chat.toolCall.cua.driver.step.middleClick",
  type: "chat.toolCall.cua.driver.step.type",
  type_text: "chat.toolCall.cua.driver.step.type",
  set_value: "chat.toolCall.cua.driver.step.type",
  input: "chat.toolCall.cua.driver.step.type",
  write: "chat.toolCall.cua.driver.step.type",
  key: "chat.toolCall.cua.driver.step.key",
  hotkey: "chat.toolCall.cua.driver.step.key",
  press: "chat.toolCall.cua.driver.step.key",
  press_key: "chat.toolCall.cua.driver.step.key",
  hold_key: "chat.toolCall.cua.driver.step.key",
  shortcut: "chat.toolCall.cua.driver.step.key",
  scroll: "chat.toolCall.cua.driver.step.scroll",
  scroll_until: "chat.toolCall.cua.driver.step.scrollUntil",
  drag: "chat.toolCall.cua.driver.step.drag",
  left_click_drag: "chat.toolCall.cua.driver.step.drag",
  mouse_drag: "chat.toolCall.cua.driver.step.drag",
  move: "chat.toolCall.cua.driver.step.move",
  mouse_move: "chat.toolCall.cua.driver.step.move",
  hover: "chat.toolCall.cua.driver.step.move",
  menu: "chat.toolCall.cua.driver.step.menu",
  select_menu: "chat.toolCall.cua.driver.step.menu",
  context_menu: "chat.toolCall.cua.driver.step.menu",
  invoke_menu: "chat.toolCall.cua.driver.step.menu",
  wait: "chat.toolCall.cua.driver.step.wait",
  sleep: "chat.toolCall.cua.driver.step.wait",
  screenshot: "chat.toolCall.cua.driver.step.capture",
  capture: "chat.toolCall.cua.driver.step.capture",
  observe: "chat.toolCall.cua.driver.step.capture",
  zoom: "chat.toolCall.cua.driver.step.capture",
  list_apps: "chat.toolCall.cua.driver.step.capture",
  list_windows: "chat.toolCall.cua.driver.step.capture",
  get_window_state: "chat.toolCall.cua.driver.step.capture",
  get_desktop_state: "chat.toolCall.cua.driver.step.capture",
  focus: "chat.toolCall.cua.driver.step.window",
  select: "chat.toolCall.cua.driver.step.window",
  activate: "chat.toolCall.cua.driver.step.window",
  window: "chat.toolCall.cua.driver.step.window",
  launch_app: "chat.toolCall.cua.driver.step.window",
  bring_to_front: "chat.toolCall.cua.driver.step.window",
  invoke: "chat.toolCall.cua.driver.step.invoke",
  toggle: "chat.toolCall.cua.driver.step.invoke",
  expand: "chat.toolCall.cua.driver.step.invoke",
  collapse: "chat.toolCall.cua.driver.step.invoke",
  check_permissions: "chat.toolCall.cua.driver.step.invoke",
  clipboard_read: "chat.toolCall.cua.driver.step.invoke",
  clipboard_write: "chat.toolCall.cua.driver.step.invoke",
  set_window_frame: "chat.toolCall.cua.driver.step.window",
};

function truncateDriverText(value: string, maxLen = 48): string {
  return value.length > maxLen ? `${value.slice(0, maxLen)}…` : value;
}

function readCuaDriverLaunchTarget(record: Record<string, unknown> | null): string | null {
  if (!record) return null;
  const direct =
    readText(record, "name") ??
    readText(record, "aumid") ??
    readText(record, "bundle_id") ??
    readText(record, "bundleId") ??
    readText(record, "launch_path") ??
    readText(record, "path") ??
    readText(record, "app") ??
    readText(record, "target");
  if (direct) return direct;
  if (Array.isArray(record.urls)) {
    const firstUrl = record.urls.find(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
    if (firstUrl) return firstUrl.trim();
  }
  return null;
}

function formatCuaDriverKeyCombo(record: Record<string, unknown> | null): string | null {
  if (!record) return null;
  const key = readText(record, "key") ?? readText(record, "shortcut");
  if (key) {
    const modifiers = Array.isArray(record.modifiers)
      ? record.modifiers.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    return modifiers.length > 0 ? [...modifiers.map((m) => m.trim()), key].join("+") : key;
  }
  if (Array.isArray(record.keys)) {
    const joined = record.keys
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim())
      .join("+");
    if (joined) return joined;
  }
  return null;
}

function formatCuaDriverMenuPath(record: Record<string, unknown> | null): string | null {
  if (!record) return null;
  const candidate = Array.isArray(record.menu_path)
    ? record.menu_path
    : Array.isArray(record.path) && record.path.every((item) => typeof item === "string")
      ? record.path
      : null;
  if (candidate) {
    const parts = candidate
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    if (parts.length > 0) return parts.join(" → ");
  }
  return readText(record, "menu") ?? readText(record, "item") ?? readText(record, "label");
}

function readCuaDriverCoords(record: Record<string, unknown> | null): string | null {
  if (!record) return null;
  const fromX = readNumber(record, "from_x");
  const fromY = readNumber(record, "from_y");
  const toX = readNumber(record, "to_x");
  const toY = readNumber(record, "to_y");
  if (fromX !== null && fromY !== null && toX !== null && toY !== null) {
    return `${fromX}, ${fromY} → ${toX}, ${toY}`;
  }
  const x = readNumber(record, "x");
  const y = readNumber(record, "y");
  return x !== null && y !== null ? `${x}, ${y}` : null;
}

function readCuaDriverScrollDetail(record: Record<string, unknown> | null): string | null {
  if (!record) return null;
  const direction = readText(record, "direction");
  if (!direction) return null;
  const amount = readNumber(record, "amount");
  return amount !== null ? `${direction} × ${amount}` : direction;
}

function readCuaDriverClickSummaryId(record: Record<string, unknown> | null): string {
  const button = readText(record, "button")?.toLowerCase();
  const count = readNumber(record, "count");
  if (button === "right") return "chat.toolCall.cua.rightClick";
  if (button === "middle") return "chat.toolCall.cua.middleClick";
  if (count === 2) return "chat.toolCall.cua.doubleClick";
  if (count === 3) return "chat.toolCall.cua.tripleClick";
  return "chat.toolCall.cua.leftClick";
}

function readStepDetail(record: Record<string, unknown> | null, normalizedTool?: string): string | null {
  if (!record) return null;
  if (normalizedTool === "scroll_until") {
    const query = readText(record, "query");
    const direction = readText(record, "direction") ?? "down";
    return query ? `${direction} · ${truncateDriverText(query)}` : direction;
  }
  const text = readText(record, "text") ?? readText(record, "value");
  if (text) return truncateDriverText(text);
  const keyCombo = formatCuaDriverKeyCombo(record);
  if (keyCombo) return keyCombo;
  const menuPath = formatCuaDriverMenuPath(record);
  if (menuPath) return menuPath;
  const scrollDetail = readCuaDriverScrollDetail(record);
  if (scrollDetail) return scrollDetail;
  const elementToken = readText(record, "element_token");
  if (elementToken) return elementToken;
  const element = readNumber(record, "element") ?? readNumber(record, "index");
  if (element !== null) return `#${element}`;
  const coords = readCuaDriverCoords(record);
  if (coords) return coords;
  return readCuaDriverLaunchTarget(record) ?? readText(record, "title");
}

function parseCuaDriverStep(rawStep: unknown, index: number): CuaDriverStepView {
  if (typeof rawStep === "string") {
    const normalized = rawStep.trim().toLowerCase().replace(/-/g, "_");
    return {
      index,
      labelId: CUA_DRIVER_STEP_LABEL_IDS[normalized] ?? null,
      rawType: rawStep.trim() || "action",
      detail: null,
      deliveryMode: null,
    };
  }
  const record = asRecord(rawStep);
  if (!record) {
    return { index, labelId: null, rawType: "action", detail: null, deliveryMode: null };
  }
  // Option C `run_steps` 实机 schema 支持三种步骤写法：
  // 1) { tool: "click", args: { ... } }；2) { tool: "click", ...args }；3) { click: { ... } }。
  let rawType =
    readText(record, "tool") ??
    readText(record, "type") ??
    readText(record, "action") ??
    readText(record, "kind") ??
    readText(record, "op");
  let detailSource: Record<string, unknown> | null = asRecord(record.args) ?? record;
  let detail: string | null = null;
  if (!rawType) {
    const keys = Object.keys(record).filter((key) => key !== "delivery_mode" && key !== "deliveryMode");
    if (keys.length === 1) {
      rawType = keys[0]!;
      const inner = record[rawType];
      if (typeof inner === "string" || typeof inner === "number") {
        detail = String(inner);
        detailSource = null;
      } else {
        detailSource = asRecord(inner);
      }
    }
  }
  let normalized = (rawType ?? "action").trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "click" && detailSource) {
    const button = readText(detailSource, "button")?.toLowerCase();
    const count = readNumber(detailSource, "count");
    if (button === "right") normalized = "right_click";
    else if (button === "middle") normalized = "middle_click";
    else if (count === 2) normalized = "double_click";
    else if (count === 3) normalized = "triple_click";
  }
  const deliveryRaw =
    readText(detailSource, "delivery_mode") ??
    readText(detailSource, "deliveryMode") ??
    readText(record, "delivery_mode") ??
    readText(record, "deliveryMode");
  const deliveryMode =
    deliveryRaw === "background" || deliveryRaw === "foreground" ? deliveryRaw : null;
  return {
    index,
    labelId: CUA_DRIVER_STEP_LABEL_IDS[normalized] ?? null,
    rawType: rawType ?? "action",
    detail: detail ?? readStepDetail(detailSource, normalized),
    deliveryMode,
  };
}

interface CuaDriverAppsInputView {
  mode: "list" | "launch" | "select" | "set_frame" | "permissions" | "clipboard_read" | "clipboard_write";
  target: string | null;
  query: string | null;
  detail: string | null;
}

function readCuaDriverAppsInput(input: unknown): CuaDriverAppsInputView {
  const record = asRecord(input);
  const query = readText(record, "query");
  if (!record) return { mode: "list", target: null, query: null, detail: null };
  const action = readText(record, "action")?.toLowerCase();
  if (record.launch !== undefined || action === "launch") {
    const target =
      readCuaDriverAppTarget(record.launch) ??
      readCuaDriverLaunchTarget(record) ??
      readCuaDriverAppTarget(record.app) ??
      readCuaDriverAppTarget(record.target) ??
      readCuaDriverAppTarget(record);
    return { mode: "launch", target, query, detail: null };
  }
  if (record.select !== undefined || record.focus !== undefined || action === "select" || action === "focus") {
    const target =
      readCuaDriverAppTarget(record.select) ??
      readCuaDriverAppTarget(record.focus) ??
      readCuaDriverAppTarget(record.app) ??
      readCuaDriverAppTarget(record.target) ??
      readCuaDriverAppTarget(record);
    return { mode: "select", target, query, detail: null };
  }
  if (action === "set_frame") {
    const target = readCuaDriverAppTarget(record.app) ?? readCuaDriverAppTarget(record);
    const x = readNumber(record, "x");
    const y = readNumber(record, "y");
    const w = readNumber(record, "width");
    const h = readNumber(record, "height");
    const detail = x !== null && y !== null && w !== null && h !== null ? `${x}, ${y} · ${w}×${h}` : null;
    return { mode: "set_frame", target, query, detail };
  }
  if (action === "permissions") {
    return { mode: "permissions", target: null, query, detail: null };
  }
  if (action === "clipboard_read" || action === "clipboard") {
    return { mode: "clipboard_read", target: null, query, detail: null };
  }
  if (action === "clipboard_write") {
    const rawDetail =
      readText(record, "text") ?? readText(record, "image_path") ?? readText(record, "file_path");
    return {
      mode: "clipboard_write",
      target: null,
      query,
      detail: rawDetail ? truncateDriverText(rawDetail) : null,
    };
  }
  return { mode: "list", target: null, query, detail: null };
}

interface CuaDriverComputerInputView {
  mode: "view" | "desktop" | "actions" | "stop";
  steps: CuaDriverStepView[];
  query: string | null;
  deliveryMode: "background" | "foreground" | null;
  foregroundFallback: boolean;
}

function readCuaDriverDeliveryMode(
  record: Record<string, unknown> | null,
): "background" | "foreground" | null {
  const deliveryRaw = readText(record, "delivery_mode") ?? readText(record, "deliveryMode");
  return deliveryRaw === "background" || deliveryRaw === "foreground" ? deliveryRaw : null;
}

function readCuaDriverComputerInput(
  input: unknown,
  options?: { readonly forceActionsMode?: boolean },
): CuaDriverComputerInputView {
  const record = asRecord(input);
  if (!record) {
    return {
      mode: options?.forceActionsMode ? "actions" : "view",
      steps: [],
      query: null,
      deliveryMode: null,
      foregroundFallback: false,
    };
  }
  const deliveryMode = readCuaDriverDeliveryMode(record);
  const foregroundFallback = record.foreground_fallback === true;
  if (record.stop === true) {
    return { mode: "stop", steps: [], query: null, deliveryMode, foregroundFallback };
  }
  // 同时支持 Option C `run_steps.steps` 与 Packed `computer.actions`。
  const rawSteps = Array.isArray(record.steps)
    ? record.steps
    : Array.isArray(record.actions)
      ? record.actions
      : [];
  if (rawSteps.length > 0 || options?.forceActionsMode) {
    return {
      mode: "actions",
      steps: rawSteps.map((item, idx) => parseCuaDriverStep(item, idx + 1)),
      query: readText(record, "query"),
      deliveryMode,
      foregroundFallback,
    };
  }
  return {
    mode: readText(record, "scope") === "desktop" ? "desktop" : "view",
    steps: [],
    query: readText(record, "query"),
    deliveryMode,
    foregroundFallback,
  };
}

interface CuaDriverToolPresentationView {
  description: string;
  taggedTarget: string | null;
  targetLabel: string | null;
  query: string | null;
  detail: string | null;
  deliveryMode: "background" | "foreground" | null;
  foregroundFallback: boolean;
  steps: CuaDriverStepView[];
  isAppsList: boolean;
  isWindowsList: boolean;
}

function readCuaDriverToolPresentation(
  toolName: string,
  input: unknown,
  intl: CuaIntl,
): CuaDriverToolPresentationView {
  const record = asRecord(input);
  const deliveryMode = readCuaDriverDeliveryMode(record);
  const base: CuaDriverToolPresentationView = {
    description: intl.formatMessage({ id: "chat.toolCall.cua.driverComputer" }),
    taggedTarget: null,
    targetLabel: null,
    query: readText(record, "query"),
    detail: null,
    deliveryMode,
    foregroundFallback: record?.foreground_fallback === true,
    steps: [],
    isAppsList: false,
    isWindowsList: false,
  };

  if (toolName === "cua_driver_apps") {
    const appsInput = readCuaDriverAppsInput(input);
    const description =
      appsInput.mode === "launch" && appsInput.target
        ? intl.formatMessage({ id: "chat.toolCall.cua.driverAppsLaunch" }, { app: appsInput.target })
        : appsInput.mode === "select" && appsInput.target
          ? intl.formatMessage({ id: "chat.toolCall.cua.driverAppsSelect" }, { app: appsInput.target })
          : appsInput.mode === "set_frame"
            ? intl.formatMessage(
                { id: "chat.toolCall.cua.driverAppsSetFrame" },
                { app: appsInput.target ?? intl.formatMessage({ id: "chat.toolCall.cua.appName" }) },
              )
            : appsInput.mode === "permissions"
              ? intl.formatMessage({ id: "chat.toolCall.cua.checkPermissions" })
              : appsInput.mode === "clipboard_read"
                ? intl.formatMessage({ id: "chat.toolCall.cua.readClipboard" })
                : appsInput.mode === "clipboard_write"
                  ? intl.formatMessage({ id: "chat.toolCall.cua.writeClipboard" })
                  : intl.formatMessage({ id: "chat.toolCall.cua.driverApps" });
    return {
      ...base,
      description,
      targetLabel: appsInput.target,
      query: appsInput.query,
      detail: appsInput.detail,
      isAppsList: appsInput.mode === "list",
    };
  }

  if (toolName === "cua_driver_computer" || toolName === "cua_driver_run_steps") {
    const computerInput = readCuaDriverComputerInput(input, {
      forceActionsMode: toolName === "cua_driver_run_steps",
    });
    const description =
      computerInput.mode === "stop"
        ? intl.formatMessage({ id: "chat.toolCall.cua.driverComputerStop" })
        : computerInput.mode === "desktop"
          ? intl.formatMessage({ id: "chat.toolCall.cua.driverComputerDesktop" })
          : computerInput.mode === "actions"
            ? computerInput.steps.length > 0
              ? intl.formatMessage(
                  { id: "chat.toolCall.cua.driverComputerActions" },
                  { count: computerInput.steps.length },
                )
              : intl.formatMessage({ id: "chat.toolCall.cua.driverComputer" })
            : intl.formatMessage({ id: "chat.toolCall.cua.driverComputerView" });
    return {
      ...base,
      description,
      query: computerInput.query,
      deliveryMode: computerInput.deliveryMode,
      foregroundFallback: computerInput.foregroundFallback,
      steps: computerInput.steps,
    };
  }

  const pid = readNumber(record, "pid");
  const pidLabel = pid !== null ? `PID ${pid}` : null;

  switch (toolName) {
    case "cua_driver_list_apps":
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.driverApps" }),
        isAppsList: true,
      };
    case "cua_driver_list_windows": {
      const appFilter = readText(record, "app");
      return {
        ...base,
        description: appFilter
          ? intl.formatMessage({ id: "chat.toolCall.cua.listNamedWindows" }, { app: appFilter })
          : intl.formatMessage({ id: "chat.toolCall.cua.listWindows" }),
        query: appFilter ?? base.query,
        targetLabel: appFilter ?? pidLabel,
        isWindowsList: true,
      };
    }
    case "cua_driver_get_window_state":
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.getAppState" }),
        targetLabel: pidLabel,
      };
    case "cua_driver_get_desktop_state":
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.screenshot" }),
        detail: readText(record, "metadata_only"),
      };
    case "cua_driver_check_permissions":
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.checkPermissions" }),
      };
    case "cua_driver_clipboard_read":
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.readClipboard" }),
      };
    case "cua_driver_clipboard_write":
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.writeClipboard" }),
        detail:
          readText(record, "text") ??
          readText(record, "image_path") ??
          readText(record, "file_path"),
      };
    case "cua_driver_set_window_frame": {
      const x = readNumber(record, "x");
      const y = readNumber(record, "y");
      const w = readNumber(record, "width");
      const h = readNumber(record, "height");
      return {
        ...base,
        description: intl.formatMessage(
          { id: "chat.toolCall.cua.driverAppsSetFrame" },
          { app: pidLabel ?? intl.formatMessage({ id: "chat.toolCall.cua.appName" }) },
        ),
        targetLabel: pidLabel,
        detail: x !== null && y !== null && w !== null && h !== null ? `${x}, ${y} · ${w}×${h}` : null,
      };
    }
    case "cua_driver_launch_app": {
      const launchTarget = readCuaDriverLaunchTarget(record);
      return {
        ...base,
        description: launchTarget
          ? intl.formatMessage({ id: "chat.toolCall.cua.driverAppsLaunch" }, { app: launchTarget })
          : intl.formatMessage({ id: "chat.toolCall.cua.openApplication" }),
        targetLabel: launchTarget,
      };
    }
    case "cua_driver_bring_to_front":
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.bringToFront" }),
        taggedTarget: pidLabel,
        targetLabel: pidLabel,
      };
    case "cua_driver_invoke_menu": {
      const menuPath = formatCuaDriverMenuPath(record);
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.performAction" }),
        taggedTarget: menuPath,
        targetLabel: pidLabel,
        detail: menuPath,
      };
    }
    case "cua_driver_click": {
      const target = readText(record, "element_token") ?? readCuaDriverCoords(record);
      return {
        ...base,
        description: intl.formatMessage({ id: readCuaDriverClickSummaryId(record) }),
        taggedTarget: target,
        targetLabel: pidLabel,
      };
    }
    case "cua_driver_hover": {
      const coords = readCuaDriverCoords(record);
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.mouseMove" }),
        taggedTarget: coords,
        targetLabel: pidLabel,
      };
    }
    case "cua_driver_drag": {
      const coords = readCuaDriverCoords(record);
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.drag" }),
        taggedTarget: coords,
        targetLabel: pidLabel,
      };
    }
    case "cua_driver_type_text": {
      const text = readText(record, "text");
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.type" }),
        taggedTarget: readText(record, "element_token"),
        targetLabel: pidLabel,
        detail: text ? truncateDriverText(text) : null,
      };
    }
    case "cua_driver_press_key":
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.pressKeyAction" }),
        taggedTarget: formatCuaDriverKeyCombo(record),
        targetLabel: pidLabel,
      };
    case "cua_driver_set_value": {
      const value = readText(record, "value");
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.setValue" }),
        taggedTarget: readText(record, "element_token"),
        targetLabel: pidLabel,
        detail: value ? truncateDriverText(value) : null,
      };
    }
    case "cua_driver_scroll":
      return {
        ...base,
        description: intl.formatMessage({ id: "chat.toolCall.cua.scroll" }),
        taggedTarget: readCuaDriverScrollDetail(record),
        targetLabel: pidLabel,
      };
    default:
      return base;
  }
}

interface CuaDriverScrollUntilResult {
  found: boolean;
  query: string;
  pagesScrolled: number;
  stopReason: "matched" | "end_of_scroll" | "max_pages" | "error";
}

interface CuaDriverOutputView {
  payload: Record<string, unknown> | null;
  text: string | null;
  isError: boolean;
  isDisabled: boolean;
  errorMessage: string | null;
  appCount: number | null;
  windowCount: number | null;
  scrollUntil: CuaDriverScrollUntilResult | null;
  rawPreview: string | null;
}

function readCuaDriverOutput(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
  toolName?: string,
): CuaDriverOutputView {
  const rawRecord = asRecord(toolCall.raw);
  const outputObj = asRecord(toolCall.output) ?? asRecord(rawRecord?.rawOutput);
  const display = readToolResultDisplay(toolCall.raw);
  const cuaDisplay = display?.kind === "cua" ? display : null;

  let text: string | null = null;
  if (typeof toolCall.output === "string" && toolCall.output.trim()) {
    text = toolCall.output.trim();
  } else if (Array.isArray(outputObj?.content)) {
    const joined = outputObj.content
      .flatMap((part) => {
        const rec = asRecord(part);
        return rec?.type === "text" && typeof rec.text === "string" ? [rec.text] : [];
      })
      .join("\n")
      .trim();
    if (joined) text = joined;
  } else if (typeof rawRecord?.rawOutput === "string" && rawRecord.rawOutput.trim()) {
    text = rawRecord.rawOutput.trim();
  } else if (cuaDisplay?.text) {
    text = cuaDisplay.text;
  }

  let parsedUnknown: unknown = undefined;
  let payload: Record<string, unknown> | null = parseNewCuaPayload(toolCall);
  if (!payload && text) {
    try {
      parsedUnknown = JSON.parse(text);
      payload = asRecord(parsedUnknown);
    } catch {
      payload = null;
    }
  }
  if (!payload && cuaDisplay?.structuredContent) {
    try {
      parsedUnknown = JSON.parse(cuaDisplay.structuredContent);
      payload = asRecord(parsedUnknown);
    } catch {
      payload = null;
    }
  }

  const errorObj = asRecord(payload?.error);
  const payloadError = readText(payload, "error");
  const errorCode =
    readText(errorObj, "code") ?? readText(payload, "code") ?? cuaDisplay?.errorCode ?? null;
  const isErrorFlag =
    toolCall.status === "failed" ||
    outputObj?.isError === true ||
    payload?.isError === true ||
    payload?.ok === false ||
    cuaDisplay?.status === "failed";
  // 仅依据结构化错误码/错误字段或明确失败态下的 CUA_DISABLED 标记判定，
  // 避免 list_apps 等正常返回标题中恰巧出现该字符串时误判为未启用。
  const isDisabled =
    errorCode === "CUA_DISABLED" ||
    errorCode === "CUA_NOT_INSTALLED" ||
    payloadError === "CUA_DISABLED" ||
    (isErrorFlag && Boolean(text && /\bCUA_DISABLED\b/u.test(text)));
  const isError = isErrorFlag || isDisabled;
  const errorMessage = isError
    ? (readText(errorObj, "message") ??
      readText(payload, "message") ??
      readText(payload, "reason") ??
      cuaDisplay?.text ??
      (text && text.length <= 320 ? text : null))
    : null;
  const arrayLength = Array.isArray(parsedUnknown)
    ? parsedUnknown.length
    : Array.isArray(toolCall.output)
      ? toolCall.output.length
      : null;
  const appCount = Array.isArray(payload?.apps)
    ? payload.apps.length
    : toolName === "cua_driver_apps" || toolName === "cua_driver_list_apps"
      ? arrayLength
      : null;
  const windowCount = Array.isArray(payload?.windows)
    ? payload.windows.length
    : toolName === "cua_driver_list_windows"
      ? arrayLength
      : null;

  const scrollUntilFromBlocks = (() => {
    if (!Array.isArray(outputObj?.content)) return null;
    for (const part of outputObj.content) {
      const rec = asRecord(part);
      if (rec?.type !== "text" || typeof rec.text !== "string") continue;
      const trimmed = rec.text.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const blockRecord = asRecord(JSON.parse(trimmed));
        const su = asRecord(blockRecord?.scroll_until);
        if (su) return su;
      } catch {
        // ignore non-JSON text blocks
      }
    }
    return null;
  })();
  const scrollUntilRecord = asRecord(payload?.scroll_until) ?? scrollUntilFromBlocks;
  const scrollUntilStopRaw = readText(scrollUntilRecord, "stop_reason");
  const scrollUntil: CuaDriverScrollUntilResult | null =
    scrollUntilRecord &&
    typeof scrollUntilRecord.found === "boolean" &&
    typeof scrollUntilRecord.query === "string" &&
    (scrollUntilStopRaw === "matched" ||
      scrollUntilStopRaw === "end_of_scroll" ||
      scrollUntilStopRaw === "max_pages" ||
      scrollUntilStopRaw === "error")
      ? {
          found: scrollUntilRecord.found,
          query: scrollUntilRecord.query,
          pagesScrolled: readNumber(scrollUntilRecord, "pages_scrolled") ?? 0,
          stopReason: scrollUntilStopRaw,
        }
      : null;

  let rawPreview: string | null = null;
  try {
    const bundle = { input: toolCall.input ?? null, output: toolCall.output ?? rawRecord?.rawOutput ?? null };
    rawPreview = JSON.stringify(bundle, null, 2);
  } catch {
    rawPreview = text;
  }

  return { payload, text, isError, isDisabled, errorMessage, appCount, windowCount, scrollUntil, rawPreview };
}

function readCuaDriverScreenshot(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): CuaScreenshotDetails | null {
  const base = buildCuaScreenshotDetails(toolCall);
  if (base.dataUrl) return base;
  const display = readToolResultDisplay(toolCall.raw);
  const media = display?.kind === "cua" ? display.media?.[0] : undefined;
  if (media?.data) {
    const dataUrl = /^data:/iu.test(media.data)
      ? media.data
      : `data:${media.mimeType};base64,${media.data}`;
    return {
      ...base,
      dataUrl,
      mimeType: media.mimeType,
    };
  }
  return null;
}

function CuaDriverToolCallDetails({
  toolName,
  toolCall,
}: {
  toolName: string;
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"];
}) {
  const { intl } = useZCodeIntl();
  const output = useMemo(() => readCuaDriverOutput(toolCall, toolName), [toolCall, toolName]);
  const screenshot = useMemo(
    () => (output.isError ? null : readCuaDriverScreenshot(toolCall)),
    [output.isError, toolCall],
  );
  const view = useMemo(
    () => readCuaDriverToolPresentation(toolName, toolCall.input, intl),
    [intl, toolCall.input, toolName],
  );

  const scrollUntilResultLabel = output.scrollUntil
    ? intl.formatMessage(
        {
          id:
            output.scrollUntil.stopReason === "matched"
              ? "chat.toolCall.cua.driver.scrollUntilFound"
              : output.scrollUntil.stopReason === "end_of_scroll"
                ? "chat.toolCall.cua.driver.scrollUntilEnd"
                : output.scrollUntil.stopReason === "error"
                  ? "chat.toolCall.cua.driver.scrollUntilError"
                  : "chat.toolCall.cua.driver.scrollUntilMaxPages",
        },
        { query: output.scrollUntil.query, pages: output.scrollUntil.pagesScrolled },
      )
    : null;

  const resultLabel = output.isError
    ? output.isDisabled
      ? intl.formatMessage({ id: "chat.toolCall.cua.driver.disabled" })
      : (scrollUntilResultLabel ?? intl.formatMessage({ id: "chat.toolCall.cua.details.failed" }))
    : scrollUntilResultLabel
      ? scrollUntilResultLabel
      : view.isAppsList && output.appCount !== null
        ? intl.formatMessage({ id: "chat.toolCall.cua.details.appsFound" }, { count: output.appCount })
        : view.isWindowsList && output.windowCount !== null
          ? intl.formatMessage({ id: "chat.toolCall.cua.details.windowsFound" }, { count: output.windowCount })
          : intl.formatMessage({ id: "chat.toolCall.cua.details.completed" });

  const hasMetaRows = Boolean(
    view.targetLabel || view.query || view.detail || view.deliveryMode || view.foregroundFallback,
  );

  return (
    <div className="space-y-3 rounded-xl border border-border bg-surface/40 p-3" data-testid="cua-driver-details">
      <section className="space-y-1.5">
        <div
          className={
            output.isError
              ? "flex items-center gap-2 text-ui-base text-destructive"
              : "flex items-center gap-2 text-ui-base text-foreground"
          }
        >
          {output.isError ? (
            <XCircle className="size-3.5 shrink-0" />
          ) : (
            <CheckCircle2 className="size-3.5 shrink-0 text-success" />
          )}
          <span>{resultLabel}</span>
        </div>
        {output.errorMessage && !output.isDisabled ? (
          <p className="whitespace-pre-wrap break-words rounded-lg bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground">
            {output.errorMessage}
          </p>
        ) : null}
      </section>

      {hasMetaRows ? (
        <dl className="grid grid-cols-[minmax(4rem,auto)_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t border-border pt-3 text-ui-sm">
          {view.targetLabel ? (
            <div className="contents">
              <dt className="text-foreground-subtlest">
                {intl.formatMessage({ id: "chat.toolCall.cua.details.app" })}
              </dt>
              <dd className="min-w-0 break-words text-foreground">{view.targetLabel}</dd>
            </div>
          ) : null}
          {view.query ? (
            <div className="contents">
              <dt className="text-foreground-subtlest">
                {intl.formatMessage({ id: "chat.toolCall.cua.driver.query" })}
              </dt>
              <dd className="min-w-0 break-words font-mono text-foreground">{view.query}</dd>
            </div>
          ) : null}
          {view.detail ? (
            <div className="contents">
              <dt className="text-foreground-subtlest">
                {intl.formatMessage({ id: "chat.toolCall.cua.details.value" })}
              </dt>
              <dd className="min-w-0 break-words font-mono text-foreground">{view.detail}</dd>
            </div>
          ) : null}
          {view.deliveryMode || view.foregroundFallback ? (
            <div className="contents">
              <dt className="text-foreground-subtlest">
                {intl.formatMessage({ id: "chat.toolCall.cua.driver.deliveryMode" })}
              </dt>
              <dd className="flex flex-wrap items-center gap-1.5 text-foreground">
                {view.deliveryMode ? (
                  <span>
                    {intl.formatMessage({
                      id:
                        view.deliveryMode === "foreground"
                          ? "chat.toolCall.cua.driver.deliveryForeground"
                          : "chat.toolCall.cua.driver.deliveryBackground",
                    })}
                  </span>
                ) : null}
                {view.foregroundFallback ? (
                  <span className="rounded-sm bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtlest">
                    {intl.formatMessage({ id: "chat.toolCall.cua.driver.foregroundFallback" })}
                  </span>
                ) : null}
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {view.steps.length > 0 ? (
        <Collapsible defaultOpen className="group/steps border-t border-border pt-2">
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 text-foreground-subtle hover:bg-transparent hover:text-foreground"
            >
              <ChevronRight className="size-3.5 transition-transform group-data-[state=open]/steps:rotate-90" />
              <span className="text-ui-sm font-medium">
                {intl.formatMessage(
                  { id: "chat.toolCall.cua.driver.steps" },
                  { count: view.steps.length },
                )}
              </span>
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ol className="mt-1.5 space-y-1 rounded-lg border border-border bg-card px-3 py-2 text-ui-sm">
              {view.steps.map((step) => (
                <li key={step.index} className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="w-5 shrink-0 font-mono text-ui-xs tabular-nums text-foreground-subtlest">
                    {step.index}.
                  </span>
                  <span className="shrink-0 font-medium text-foreground">
                    {step.labelId ? intl.formatMessage({ id: step.labelId }) : step.rawType}
                  </span>
                  {step.detail ? (
                    <span className="min-w-0 truncate font-mono text-ui-xs text-foreground-subtle">
                      {step.detail}
                    </span>
                  ) : null}
                  {step.deliveryMode ? (
                    <span className="rounded-sm bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtlest">
                      {intl.formatMessage({
                        id:
                          step.deliveryMode === "foreground"
                            ? "chat.toolCall.cua.driver.deliveryForeground"
                            : "chat.toolCall.cua.driver.deliveryBackground",
                      })}
                    </span>
                  ) : null}
                </li>
              ))}
            </ol>
          </CollapsibleContent>
        </Collapsible>
      ) : null}

      {screenshot?.dataUrl ? (
        <Collapsible defaultOpen className="group/shot border-t border-border pt-2">
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 text-foreground-subtle hover:bg-transparent hover:text-foreground"
            >
              <ChevronRight className="size-3.5 transition-transform group-data-[state=open]/shot:rotate-90" />
              <span className="text-ui-sm font-medium">
                {intl.formatMessage({ id: "chat.toolCall.cua.driver.screenshotPreview" })}
              </span>
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <CuaScreenshotSection screenshot={screenshot} />
          </CollapsibleContent>
        </Collapsible>
      ) : null}

      {output.rawPreview ? (
        <Collapsible className="group/raw border-t border-border pt-2">
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 text-foreground-subtlest hover:bg-transparent hover:text-foreground"
            >
              <ChevronRight className="size-3.5 transition-transform group-data-[state=open]/raw:rotate-90" />
              <span className="text-ui-sm">
                {intl.formatMessage({ id: "chat.toolCall.cua.details.raw" })}
              </span>
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border bg-card px-3 py-2 font-mono text-ui-xs text-foreground-subtlest">
              {output.rawPreview}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}

function buildNewCuaDetailsModel(
  toolName: "cua_apps" | "cua_overlay" | "cua_task",
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): CuaDetailsModel {
  const payload = parseNewCuaPayload(toolCall);
  const input = asRecord(toolCall.input);
  const ok = payload?.ok !== false && toolCall.status !== "failed";
  const actionRows: CuaDetailRow[] = [];
  const stateRows: CuaDetailRow[] = [];
  if (toolName === "cua_task") {
    const action = readText(input, "action") ?? "run";
    actionRows.push({ labelId: "chat.toolCall.cua.details.operation", value: action });
    const goal = readText(input, "goal");
    if (goal) actionRows.push({ labelId: "chat.toolCall.cua.details.value", value: goal, code: true });
    const taskId = readText(payload, "taskId");
    if (taskId) stateRows.push({ labelId: "chat.toolCall.cua.details.stateId", value: taskId, code: true });
    const status = readText(payload, "status");
    if (status) stateRows.push({ labelId: "chat.toolCall.cua.details.operation", value: status });
    const summary = readText(payload, "summary");
    if (summary) stateRows.push({ labelId: "chat.toolCall.cua.details.value", value: summary });
    const finalImagePath = readText(payload, "finalImagePath");
    if (finalImagePath) stateRows.push({ labelId: "chat.toolCall.cua.details.value", value: finalImagePath, code: true });
    const corrections = Array.isArray(payload?.userCorrections) ? payload?.userCorrections : [];
    if (corrections.length > 0) {
      stateRows.push({
        labelId: "chat.toolCall.cua.details.operation",
        value: `corrections: ${corrections.length}`,
      });
    }
  } else if (toolName === "cua_overlay") {
    const type = readText(input, "type") ?? "overlay";
    actionRows.push({ labelId: "chat.toolCall.cua.details.operation", value: type });
    const text = readText(input, "text");
    if (text) actionRows.push({ labelId: "chat.toolCall.cua.details.value", value: text, code: true });
  } else {
    const query = readText(input, "query");
    if (query) actionRows.push({ labelId: "chat.toolCall.cua.details.value", value: query });
    const apps = Array.isArray(payload?.apps) ? payload.apps : [];
    stateRows.push({ labelId: "chat.toolCall.cua.details.operation", value: `apps: ${apps.length}` });
  }
  const error = asRecord(payload?.error);
  const errorMessage = readText(error, "message");
  return {
    actionRows,
    stateRows,
    resultId: ok
      ? toolName === "cua_apps"
        ? "chat.toolCall.cua.details.appsFound"
        : "chat.toolCall.cua.details.completed"
      : "chat.toolCall.cua.details.failed",
    success: ok,
    ...(errorMessage ? { failureReason: errorMessage } : {}),
  };
}

function buildCuaDetailsModel(
  toolName: string,
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
  formatTarget: (id: string, values: Record<string, string>) => string,
): CuaDetailsModel {
  if (toolName === "cua_apps" || toolName === "cua_overlay" || toolName === "cua_task") {
    return buildNewCuaDetailsModel(toolName, toolCall);
  }
  const input = asRecord(toolCall.input);
  const result = readCuaResultState(toolCall);
  const appName = readCuaAppName(input, result);
  const stateRows: CuaDetailRow[] = [];
  const actionRows: CuaDetailRow[] = [];
  const actionDetail = readCuaActionDetail(toolName, input);
  const typedText = toolName === "type" ? readText(input, "text") : null;
  const openUrl = readText(asRecord(input?.app), "url");
  const target = readTargetDescription(input);
  const list = buildCuaDetailList(toolName, toolCall);
  const access =
    toolName === "request_access"
      ? buildCuaAccessDetails(toolCall, (id) => formatTarget(id, {}))
      : null;
  const screenshotCandidate =
    toolName === "screenshot" || toolName === "zoom"
      ? buildCuaScreenshotDetails(toolCall)
      : undefined;
  const error = readCuaErrorDetails(toolCall);
  const display = readToolResultDisplay(toolCall.raw);
  const cuaDisplay = display?.kind === "cua" ? display : undefined;
  const waitDuration = toolName === "wait" ? readNumber(input, "duration") : null;

  if (!appName && error?.targetAppName)
    actionRows.push({
      labelId: "chat.toolCall.cua.details.app",
      value: error.targetAppName,
    });

  if (!access && appName)
    actionRows.push({
      labelId: "chat.toolCall.cua.details.app",
      value: appName,
    });
  if (!access && toolName !== "list_apps" && toolName !== "screenshot") {
    actionRows.push({
      labelId: "chat.toolCall.cua.details.operation",
      value: formatTarget(CUA_TOOL_SUMMARY_IDS[toolName] ?? "chat.toolCall.cua.default", {}),
    });
  }
  if (actionDetail || typedText || openUrl) {
    actionRows.push({
      labelId: "chat.toolCall.cua.details.value",
      value: actionDetail ?? typedText ?? openUrl ?? "",
      code: true,
    });
  }
  if (waitDuration !== null)
    actionRows.push({
      labelId: "chat.toolCall.cua.details.duration",
      value: formatTarget("chat.toolCall.cua.seconds", {
        duration: String(waitDuration),
      }),
    });
  if (target) {
    actionRows.push({
      labelId: "chat.toolCall.cua.details.target",
      value: formatTarget(target.id, target.values),
    });
  }

  const stateId = readText(result, "state_id");
  const windowTitle = readText(asRecord(result?.window), "title");
  const focusedElement = result?.focused_element;
  const changes = asRecord(result?.changes);
  if (!stateId && error?.stateId)
    stateRows.push({
      labelId: "chat.toolCall.cua.details.stateId",
      value: error.stateId,
      code: true,
    });
  if (stateId)
    stateRows.push({
      labelId: "chat.toolCall.cua.details.stateId",
      value: stateId,
      code: true,
    });
  if (windowTitle)
    stateRows.push({
      labelId: "chat.toolCall.cua.details.window",
      value: windowTitle,
    });
  if (typeof focusedElement === "number") {
    stateRows.push({
      labelId: "chat.toolCall.cua.details.focus",
      value: formatTarget("chat.toolCall.cua.details.elementTarget", {
        index: String(focusedElement),
      }),
    });
  }
  if (typeof changes?.added_count === "number" || typeof changes?.removed_count === "number") {
    stateRows.push({
      labelId: "chat.toolCall.cua.details.changes",
      value: formatTarget("chat.toolCall.cua.details.changeCounts", {
        added: String(typeof changes?.added_count === "number" ? changes.added_count : 0),
        removed: String(typeof changes?.removed_count === "number" ? changes.removed_count : 0),
      }),
    });
  }

  // MCP transport completed 不代表 CUA 动作成功；新 session 优先采用 display 状态。
  const errorCode = cuaDisplay?.errorCode ?? error?.code;
  const success =
    cuaDisplay?.status !== "failed" &&
    toolCall.status !== "failed" &&
    !error &&
    (access?.ready ?? true);
  // 失败截图也创建详情模型时会渲染无效截图占位；失败原因区已足够。
  const screenshot = success ? screenshotCandidate : undefined;
  const resultValues: Record<string, string> | undefined = list
    ? { count: String(list.items.length) }
    : waitDuration !== null
      ? { duration: String(waitDuration) }
      : undefined;
  const resultId = !success
    ? access
      ? "chat.toolCall.cua.details.accessIncomplete"
      : errorCode === "element_stale"
        ? "chat.toolCall.cua.details.elementStale"
        : "chat.toolCall.cua.details.failed"
    : access
      ? "chat.toolCall.cua.details.accessReady"
      : toolName === "type" && typedText
        ? "chat.toolCall.cua.details.typed"
        : toolName === "key"
          ? "chat.toolCall.cua.details.keyPressed"
          : toolName === "open_application"
            ? "chat.toolCall.cua.details.opened"
            : toolName === "get_app_state"
              ? "chat.toolCall.cua.details.observed"
              : toolName === "screenshot"
                ? "chat.toolCall.cua.details.screenshotCaptured"
                : toolName === "wait" && waitDuration !== null
                  ? "chat.toolCall.cua.details.waited"
                  : toolName === "zoom"
                    ? "chat.toolCall.cua.details.zoomed"
                    : toolName === "list_apps"
                      ? list?.items.length
                        ? "chat.toolCall.cua.details.appsFound"
                        : "chat.toolCall.cua.details.noApps"
                      : toolName === "list_windows"
                        ? list?.items.length
                          ? "chat.toolCall.cua.details.windowsFound"
                          : "chat.toolCall.cua.details.noWindows"
                        : "chat.toolCall.cua.details.completed";
  return {
    actionRows,
    resultId,
    resultValues,
    stateRows,
    success,
    list,
    permissionRows: access?.permissionRows,
    environmentRows: access?.environmentRows,
    screenshot,
    failureReasonId:
      errorCode === "element_stale" ? "chat.toolCall.cua.details.elementStaleReason" : undefined,
    failureReason:
      errorCode !== "element_stale" && cuaDisplay?.status === "failed"
        ? (cuaDisplay.text ?? cuaDisplay.errorCode)
        : undefined,
    suggestedActionId:
      errorCode === "element_stale" ? "chat.toolCall.cua.details.elementStaleAction" : undefined,
    suggestedAction: errorCode !== "element_stale" ? cuaDisplay?.suggestedAction : undefined,
  };
}

export function isCuaToolCall(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): boolean {
  return collectToolNames(toolCall).some(isZCodeCuaToolName);
}

export interface CuaSummaryPresentation {
  toolName: string | null;
  icon: ReactNode;
  appName: string;
  primaryText: ReactNode;
  description: string;
  title: string;
  isFailed: boolean;
  failureText?: string;
}

type CuaIntl = ReturnType<typeof useZCodeIntl>["intl"];

export function buildCuaSummaryPresentation(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
  intl: CuaIntl,
  options?: { fallbackErrorText?: string; appIconClassName?: "size-4" | "size-5" },
): CuaSummaryPresentation {
  const toolName = collectToolNames(toolCall).map(readCuaToolName).find(Boolean) ?? null;
  const display = readToolResultDisplay(toolCall.raw);
  const cuaDisplay = display?.kind === "cua" ? display : null;
  const newCuaPayload =
    toolName === "cua_apps" || toolName === "cua_overlay" || toolName === "cua_task"
      ? parseNewCuaPayload(toolCall)
      : null;
  const isDriverTool = isCuaDriverToolName(toolName);
  const driverOutput = isDriverTool ? readCuaDriverOutput(toolCall, toolName) : null;
  const driverView = isDriverTool ? readCuaDriverToolPresentation(toolName, toolCall.input, intl) : null;
  const isFailed = driverOutput
    ? driverOutput.isError
    : newCuaPayload?.ok === false
      ? true
      : cuaDisplay
        ? cuaDisplay.status === "failed"
        : toolCall.status === "failed";
  const newCuaError = asRecord(newCuaPayload?.error);
  const failureText = driverOutput
    ? (driverOutput.isDisabled
        ? intl.formatMessage({ id: "chat.toolCall.cua.driver.disabled" })
        : (driverOutput.errorMessage ?? options?.fallbackErrorText))
    : newCuaPayload?.ok === false
      ? (readText(newCuaError, "message") ?? options?.fallbackErrorText)
      : cuaDisplay?.status === "failed"
        ? (cuaDisplay.text ?? options?.fallbackErrorText)
        : options?.fallbackErrorText;
  const rawCuaApp = asRecord(asRecord(toolCall.raw)?.cuaApp);
  const result = readCuaResultState(toolCall);
  const resultApp = asRecord(result?.app);
  const genericAppName = intl.formatMessage({ id: "chat.toolCall.cua.appName" });
  const appName =
    cuaDisplay?.targetApp?.displayName ??
    readText(resultApp, "name") ??
    readText(rawCuaApp, "name") ??
    genericAppName;
  const bundleId =
    readText(resultApp, "bundle_id") ??
    readText(resultApp, "bundleId") ??
    readText(rawCuaApp, "bundleId") ??
    undefined;
  const rawActionTarget =
    toolName === "left_click" || toolName === "right_click" || toolName === "type"
      ? readCuaActionTargetName(toolCall)
      : null;
  // CUA 无法解析元素可读名称时会返回纯数字 index；直接把 `57` 放进 tag
  // 看起来像无上下文的值，因此明确标注为本地化的元素编号。
  const actionTarget =
    rawActionTarget && /^\d+$/u.test(rawActionTarget)
      ? intl.formatMessage({ id: "chat.toolCall.cua.elementTarget" }, { index: rawActionTarget })
      : rawActionTarget;
  const keyName =
    toolName === "key" || toolName === "hold_key"
      ? readCuaActionDetail(toolName, toolCall.input)
      : null;
  const authoredDescription = toolName === "get_app_state" ? readCuaUserTitle(toolCall) : null;
  const listCount = toolName === "list_windows" ? readCuaResultListCount(toolCall) : null;
  const actionId =
    toolName === "type"
      ? "chat.toolCall.cua.type"
      : toolName === "right_click"
        ? "chat.toolCall.cua.rightClick"
        : "chat.toolCall.cua.leftClick";
  const description =
    driverView?.description ??
    authoredDescription ??
    (actionTarget
      ? intl.formatMessage({ id: actionId })
      : keyName
        ? intl.formatMessage({
            id:
              toolName === "hold_key"
                ? "chat.toolCall.cua.holdKey"
                : "chat.toolCall.cua.pressKeyAction",
          })
        : listCount !== null
          ? intl.formatMessage({ id: "chat.toolCall.cua.listWindowsCount" }, { count: listCount })
          : intl.formatMessage({
              id: CUA_TOOL_SUMMARY_IDS[toolName ?? ""] ?? "chat.toolCall.cua.default",
            }));
  const taggedTarget = driverView ? driverView.taggedTarget : (actionTarget ?? keyName);
  const primaryText =
    taggedTarget && !authoredDescription ? (
      <span className="inline-flex min-w-0 items-center gap-1">
        <span className="shrink-0">{description}</span>
        <span className="cua-action-target min-w-0 truncate rounded-full border border-border px-1.5 text-ui-sm text-foreground-subtlest">
          {taggedTarget}
        </span>
      </span>
    ) : (
      description
    );

  return {
    toolName,
    icon:
      appName === genericAppName ? (
        CUA_FALLBACK_ICON
      ) : (
        <CuaAppSummaryIcon
          bundleId={bundleId}
          iconRequest={readCuaApplicationIconRequest(toolCall)}
          name={appName}
          className={options?.appIconClassName}
        />
      ),
    appName,
    primaryText,
    description,
    title: `${appName} ${description}`,
    isFailed,
    ...(failureText ? { failureText } : {}),
  };
}

export function CuaToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useZCodeIntl();
  const { toolCall } = context.toolCallNode;
  const summary = buildCuaSummaryPresentation(toolCall, intl, {
    fallbackErrorText: context.errorText,
    appIconClassName: context.cuaAppIconClassName,
  });
  const { toolName } = summary;
  const isActive =
    context.isRunning || toolCall.status === "pending" || toolCall.status === "in_progress";
  const primaryText: ReactNode = summary.primaryText;
  const isDriverTool = isCuaDriverToolName(toolName);
  const detailsModel = useMemo(
    () =>
      toolName && !isDriverTool
        ? buildCuaDetailsModel(toolName, toolCall, (id, values) =>
            intl.formatMessage({ id }, values),
          )
        : null,
    [intl, isDriverTool, toolCall, toolName],
  );
  const renderContent = useCallback(
    () =>
      isDriverTool ? (
        <CuaDriverToolCallDetails toolName={toolName} toolCall={toolCall} />
      ) : detailsModel ? (
        <CuaToolCallDetails model={detailsModel} toolCall={toolCall} />
      ) : null,
    [detailsModel, isDriverTool, toolCall, toolName],
  );

  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={
        context.cuaAppIconClassName === "size-5" ? (
          <span className="shrink-0 size-4 flex items-center justify-center">{summary.icon}</span>
        ) : (
          summary.icon
        )
      }
      showIcon={context.showIcon !== false}
      canToggle={!isActive && (context.canToggle ?? true)}
      forceOpen={
        !isActive &&
        !(summary.isFailed && toolName === "screenshot") &&
        (context.forceOpen ?? false)
      }
      kindLabel={summary.appName}
      primaryText={primaryText}
      statusLabel={
        summary.isFailed ? intl.formatMessage({ id: "chat.toolCall.status.failed" }) : undefined
      }
      statusTooltip={summary.isFailed ? summary.failureText : undefined}
      showFailureStatus={summary.isFailed}
      isRunning={context.isRunning}
      title={summary.title}
      renderContent={renderContent}
    />
  );
}
