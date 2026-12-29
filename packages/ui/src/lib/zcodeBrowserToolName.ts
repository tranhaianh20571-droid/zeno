// Antigravity zcode-host 浏览器工具的纯识别与展示投影模块（无 React / 无 IO，便于独立自检）。
// 工单 06：6 个新工具 + 历史旧工具统一走原生浏览器卡片，不落入通用 McpToolCallBlock。

export interface ZcodeBrowserToolCallLike {
  toolName?: string | null;
  kind?: string | null;
  status?: string | null;
  input?: unknown;
  output?: unknown;
  error?: string | null;
  raw?: unknown;
}

export interface ZcodeBrowserImage {
  base64: string;
  src?: string;
  mimeType: string;
}

export type ZcodeBrowserRunState = "running" | "success" | "failed" | "stopped" | "denied";

export type ZcodeBrowserIconKind =
  | "open"
  | "navigate"
  | "screenshot"
  | "snapshot"
  | "tabs"
  | "ax"
  | "escape"
  | "other";

export interface ZcodeBrowserSummaryRow {
  labelKey: string;
  value: string;
  monospace?: boolean;
}

export interface ZcodeBrowserBatchStepView {
  index: number;
  label: string;
  status?: string;
}

export interface ZcodeBrowserDisplayModel {
  shortName: string;
  iconKind: ZcodeBrowserIconKind;
  state: ZcodeBrowserRunState;
  titleKey: string;
  titleValues?: Record<string, string | number>;
  detail?: string;
  statusLabelKey?: string;
  failureText?: string;
  dialogText?: string;
  rows: ZcodeBrowserSummaryRow[];
  previewText?: string;
  batchSteps: ZcodeBrowserBatchStepView[];
  images: ZcodeBrowserImage[];
  rawPreview?: string;
  hasDetails: boolean;
}

const BROWSER_PREFIX = "zcode_browser_";
const IMAGE_MIME_TYPE_PATTERN = /^image\/[a-z0-9.+-]+$/iu;
const PROJECTED_IMAGE_PLACEHOLDER_PATTERN = /^\[Attached image\/[^\]]+\]$/u;
const MAX_PREVIEW_CHARS = 4000;
const MAX_DETAIL_CHARS = 120;
const MAX_BATCH_STEPS_SHOWN = 12;
const MAX_TEXT_EXTRACT_CHARS = 8000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readRecordString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  return record ? readNonEmptyString(record[key]) : undefined;
}

function truncate(value: string, maxLength: number): string {
  const trimmed = value.trim();
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed;
}

/** 把 mcp__zcode-host__zcode_browser_open / zcode-browser-open 等规整出短后缀（如 open）。 */
function extractBrowserSuffix(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase().replace(/-/gu, "_");
  const candidates = [normalized];
  const lastSep = normalized.lastIndexOf("__");
  if (lastSep >= 0) candidates.unshift(normalized.slice(lastSep + 2));
  for (const candidate of candidates) {
    if (candidate.startsWith(BROWSER_PREFIX)) {
      const suffix = candidate.slice(BROWSER_PREFIX.length);
      if (/^[a-z0-9_]+$/u.test(suffix)) return suffix;
    }
  }
  return null;
}

export function isZcodeBrowserToolName(value: string | null | undefined): boolean {
  return extractBrowserSuffix(value) !== null;
}

function readRawToolNames(raw: unknown): string[] {
  if (!isRecord(raw)) return [];
  const names: string[] = [];
  for (const key of ["toolName", "tool_name", "name"] as const) {
    const value = readNonEmptyString(raw[key]);
    if (value) names.push(value);
  }
  if (isRecord(raw.display)) {
    const displayToolName = readNonEmptyString(raw.display.toolName);
    if (displayToolName) names.push(displayToolName);
  }
  return names;
}

export function isZcodeBrowserToolCall(toolCall: ZcodeBrowserToolCallLike): boolean {
  // 不检查 title：网页标题可能恰好包含 zcode_browser_ 字样，避免误判普通工具。
  const candidates = [toolCall.toolName, toolCall.kind, ...readRawToolNames(toolCall.raw)];
  return candidates.some((name) => isZcodeBrowserToolName(name));
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 从 MCP content blocks / structuredContent / 直接对象中提取结构化结果记录。 */
function readPayloadRecord(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 4 || value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    return parseJsonRecord(value);
  }
  if (!isRecord(value)) return undefined;
  const structured = readPayloadRecord(value.structuredContent, depth + 1);
  if (structured) return structured;
  if (Array.isArray(value.content)) {
    for (const block of value.content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        const parsed = parseJsonRecord(block.text);
        if (parsed) return parsed;
      }
    }
  }
  return value;
}

/** 提取可读的文本结果（剥离图片占位符），有界截断。 */
function readPayloadText(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const parsed = parseJsonRecord(value);
    if (parsed) {
      const inner = readRecordString(parsed, "text") ?? readRecordString(parsed, "summary");
      return inner ?? undefined;
    }
    const cleaned = value
      .split("\n")
      .filter((line) => !PROJECTED_IMAGE_PLACEHOLDER_PATTERN.test(line.trim()))
      .join("\n")
      .trim();
    return cleaned.length > 0 ? cleaned.slice(0, MAX_TEXT_EXTRACT_CHARS) : undefined;
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => readPayloadText(item, depth + 1))
      .filter((item): item is string => Boolean(item));
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (!isRecord(value)) return undefined;
  if (value.type === "text" && typeof value.text === "string") {
    return readPayloadText(value.text, depth + 1);
  }
  if (isRecord(value.structuredContent)) return undefined;
  if (Array.isArray(value.content)) return readPayloadText(value.content, depth + 1);
  return undefined;
}

function readRawOutput(raw: unknown): unknown {
  if (!isRecord(raw)) return undefined;
  return raw.rawOutput ?? raw.output ?? raw.result;
}

function extractImages(values: unknown[]): ZcodeBrowserImage[] {
  const images: ZcodeBrowserImage[] = [];
  const seen = new Set<string>();
  const visited = new Set<object>();
  const addImage = (value: Record<string, unknown>) => {
    const base64 = readNonEmptyString(value.base64) ?? readNonEmptyString(value.data);
    const mimeType = readNonEmptyString(value.mimeType) ?? readNonEmptyString(value.mime_type);
    const rawSrc = readNonEmptyString(value.src);
    const src = rawSrc && /^(data:image\/|https?:\/\/|file:\/\/)/iu.test(rawSrc) ? rawSrc : undefined;
    if ((!base64 && !src) || !mimeType || !IMAGE_MIME_TYPE_PATTERN.test(mimeType)) {
      return;
    }
    const key = src ?? `${mimeType}:${base64!.length}:${base64!.slice(0, 24)}`;
    if (seen.has(key)) return;
    seen.add(key);
    images.push({ base64: base64 ?? "", mimeType, ...(src ? { src } : {}) });
  };
  const visit = (value: unknown, depth: number): void => {
    if (!value || typeof value !== "object" || visited.has(value) || depth > 10) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    if (
      record.type === "image" ||
      "base64" in record ||
      "src" in record ||
      ("data" in record && ("mimeType" in record || "mime_type" in record))
    ) {
      addImage(record);
    }
    for (const child of Object.values(record)) visit(child, depth + 1);
  };
  for (const value of values) visit(value, 0);
  return images;
}

function readDialogText(payload: Record<string, unknown> | undefined): string | undefined {
  if (!payload) return undefined;
  const dialog = payload.dialog;
  if (typeof dialog === "string" && dialog.trim()) return truncate(dialog, 240);
  if (isRecord(dialog)) {
    const message =
      readRecordString(dialog, "message") ??
      readRecordString(dialog, "text") ??
      readRecordString(dialog, "messageText");
    if (message) return truncate(message, 240);
  }
  const direct = readRecordString(payload, "dialogMessage");
  return direct ? truncate(direct, 240) : undefined;
}

function readUrl(input: Record<string, unknown> | undefined, payload: Record<string, unknown> | undefined): string | undefined {
  return readRecordString(input, "url") ?? readRecordString(payload, "url");
}

function readElementTarget(input: Record<string, unknown> | undefined): string | undefined {
  const ref =
    readRecordString(input, "ref") ??
    readRecordString(input, "element") ??
    readRecordString(input, "selector") ??
    readRecordString(input, "nodeId");
  if (ref) return truncate(ref, MAX_DETAIL_CHARS);
  const target = input?.target;
  if (isRecord(target)) {
    const targetRef = readRecordString(target, "ref") ?? readRecordString(target, "id");
    if (targetRef) return truncate(targetRef, MAX_DETAIL_CHARS);
    if (typeof target.index === "number") return `#${target.index}`;
  }
  if (typeof input?.x === "number" && typeof input?.y === "number") {
    return `${Math.round(input.x)}, ${Math.round(input.y)}`;
  }
  return undefined;
}

function readSafeJsonPreview(value: unknown, maxChars = MAX_PREVIEW_CHARS): string | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    const serialized = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    if (!serialized.trim()) return undefined;
    return truncate(serialized, maxChars);
  } catch {
    return undefined;
  }
}

function resolveBatchSteps(
  input: Record<string, unknown> | undefined,
  payload: Record<string, unknown> | undefined,
): ZcodeBrowserBatchStepView[] {
  const rawSteps = Array.isArray(payload?.steps)
    ? payload.steps
    : Array.isArray(payload?.results)
      ? payload.results
      : Array.isArray(input?.steps)
        ? input.steps
        : [];
  const steps: ZcodeBrowserBatchStepView[] = [];
  for (let index = 0; index < rawSteps.length && steps.length < MAX_BATCH_STEPS_SHOWN; index += 1) {
    const item = rawSteps[index];
    if (isRecord(item)) {
      const action = readRecordString(item, "action") ?? readRecordString(item, "kind") ?? readRecordString(item, "type");
      const detail =
        readRecordString(item, "error") ??
        readRecordString(item, "message") ??
        readElementTarget(item) ??
        (typeof item.value === "string" ? truncate(item.value, 40) : undefined);
      const status = readRecordString(item, "status") ?? (item.ok === false ? "failed" : item.ok === true ? "ok" : undefined);
      steps.push({
        index: index + 1,
        label: [action, detail].filter(Boolean).join(" ") || `#${index + 1}`,
        ...(status ? { status } : {}),
      });
    } else if (typeof item === "string") {
      steps.push({ index: index + 1, label: truncate(item, 60) });
    }
  }
  return steps;
}

interface ActionTitleSpec {
  iconKind: ZcodeBrowserIconKind;
  titleKey: string;
  runningTitleKey?: string;
  detail?: string;
  titleValues?: Record<string, string | number>;
}

function resolveActionTitle(
  shortName: string,
  input: Record<string, unknown> | undefined,
): ActionTitleSpec {
  switch (shortName) {
    case "open":
      return {
        iconKind: "open",
        titleKey: "zcodeBrowserTool.open",
        runningTitleKey: "zcodeBrowserTool.opening",
        ...(readUrl(input, undefined) ? { detail: truncate(readUrl(input, undefined)!, MAX_DETAIL_CHARS) } : {}),
      };
    case "navigate":
      return {
        iconKind: "navigate",
        titleKey: "zcodeBrowserTool.navigate",
        runningTitleKey: "zcodeBrowserTool.navigating",
        ...(readUrl(input, undefined) ? { detail: truncate(readUrl(input, undefined)!, MAX_DETAIL_CHARS) } : {}),
      };
    case "screenshot":
      return {
        iconKind: "screenshot",
        titleKey: "zcodeBrowserTool.screenshot",
        runningTitleKey: "zcodeBrowserTool.screenshotRunning",
      };
    case "snapshot":
      return {
        iconKind: "snapshot",
        titleKey: "zcodeBrowserTool.snapshot",
        runningTitleKey: "zcodeBrowserTool.snapshotRunning",
      };
    case "list":
      return { iconKind: "other", titleKey: "zcodeBrowserTool.list", runningTitleKey: "zcodeBrowserTool.listRunning" };
    case "tabs": {
      const action = readRecordString(input, "action") ?? "list";
      const key =
        action === "activate"
          ? "zcodeBrowserTool.tabsActivate"
          : action === "claim"
            ? "zcodeBrowserTool.tabsClaim"
            : action === "close"
              ? "zcodeBrowserTool.tabsClose"
              : "zcodeBrowserTool.tabsList";
      return {
        iconKind: "tabs",
        titleKey: key,
        runningTitleKey: "zcodeBrowserTool.tabsRunning",
        ...(readRecordString(input, "tabId") ? { detail: truncate(readRecordString(input, "tabId")!, 40) } : {}),
      };
    }
    case "ax": {
      const action = readRecordString(input, "action") ?? "state";
      if (action === "batch") {
        const count = Array.isArray(input?.steps) ? input.steps.length : 0;
        return {
          iconKind: "ax",
          titleKey: "zcodeBrowserTool.axBatch",
          runningTitleKey: "zcodeBrowserTool.axBatchRunning",
          titleValues: { count },
        };
      }
      const key =
        action === "click"
          ? "zcodeBrowserTool.axClick"
          : action === "type"
            ? "zcodeBrowserTool.axType"
            : "zcodeBrowserTool.axState";
      const runningKey =
        action === "click"
          ? "zcodeBrowserTool.axClickRunning"
          : action === "type"
            ? "zcodeBrowserTool.axTypeRunning"
            : "zcodeBrowserTool.axStateRunning";
      const detail =
        action === "type" && typeof input?.text === "string"
          ? truncate(input.text, 48)
          : action !== "state"
            ? readElementTarget(input)
            : undefined;
      return { iconKind: "ax", titleKey: key, runningTitleKey: runningKey, ...(detail ? { detail } : {}) };
    }
    case "escape": {
      const kind = readRecordString(input, "kind") ?? "click";
      const keyMap: Record<string, string> = {
        click: "zcodeBrowserTool.escapeClick",
        scroll: "zcodeBrowserTool.escapeScroll",
        press: "zcodeBrowserTool.escapePress",
        drag: "zcodeBrowserTool.escapeDrag",
        evaluate: "zcodeBrowserTool.escapeEvaluate",
        handle_dialog: "zcodeBrowserTool.escapeHandleDialog",
      };
      return {
        iconKind: "escape",
        titleKey: keyMap[kind] ?? "zcodeBrowserTool.default",
        runningTitleKey: "zcodeBrowserTool.actionRunning",
        ...(typeof input?.key === "string" && input.key.trim() ? { detail: truncate(input.key, 32) } : {}),
      };
    }
    case "click":
      return { iconKind: "escape", titleKey: "zcodeBrowserTool.click", runningTitleKey: "zcodeBrowserTool.actionRunning", ...(readElementTarget(input) ? { detail: readElementTarget(input) } : {}) };
    case "fill":
      return { iconKind: "escape", titleKey: "zcodeBrowserTool.fill", runningTitleKey: "zcodeBrowserTool.actionRunning", ...(readElementTarget(input) ? { detail: readElementTarget(input) } : {}) };
    case "type":
      return { iconKind: "escape", titleKey: "zcodeBrowserTool.type", runningTitleKey: "zcodeBrowserTool.actionRunning", ...(typeof input?.text === "string" && input.text.trim() ? { detail: truncate(input.text, 40) } : {}) };
    case "press":
      return { iconKind: "escape", titleKey: "zcodeBrowserTool.press", runningTitleKey: "zcodeBrowserTool.actionRunning", ...(readRecordString(input, "key") ? { detail: truncate(readRecordString(input, "key")!, 32) } : {}) };
    case "scroll":
      return { iconKind: "escape", titleKey: "zcodeBrowserTool.scroll", runningTitleKey: "zcodeBrowserTool.actionRunning" };
    case "evaluate":
      return { iconKind: "escape", titleKey: "zcodeBrowserTool.evaluate", runningTitleKey: "zcodeBrowserTool.actionRunning" };
    case "get_state":
      return { iconKind: "snapshot", titleKey: "zcodeBrowserTool.getState", runningTitleKey: "zcodeBrowserTool.axStateRunning" };
    default:
      return { iconKind: "other", titleKey: "zcodeBrowserTool.default", runningTitleKey: "zcodeBrowserTool.actionRunning" };
  }
}

export function buildZcodeBrowserDisplayModel(
  toolCall: ZcodeBrowserToolCallLike,
  options?: { isRunning?: boolean; fallbackErrorText?: string },
): ZcodeBrowserDisplayModel {
  const raw = isRecord(toolCall.raw) ? toolCall.raw : undefined;
  const candidates = [toolCall.toolName, toolCall.kind, ...readRawToolNames(toolCall.raw)];
  const shortName =
    candidates.map(extractBrowserSuffix).find((suffix): suffix is string => Boolean(suffix)) ?? "other";

  const input =
    (isRecord(toolCall.input) ? toolCall.input : undefined) ??
    (raw ? (readPayloadRecord(raw.rawInput) ?? readPayloadRecord(raw.input)) : undefined);

  const rawOutput = readRawOutput(raw);
  const payload =
    readPayloadRecord(toolCall.output) ??
    readPayloadRecord(rawOutput) ??
    (raw && isRecord(raw.result) ? readPayloadRecord(raw.result) : undefined);

  const display = raw && isRecord(raw.display) ? raw.display : undefined;
  const displayStatus = display?.status === "failed" || display?.status === "success" ? display.status : undefined;

  const dialogText = readDialogText(payload);
  const aborted =
    payload?.aborted === true ||
    payload?.status === "aborted" ||
    payload?.status === "stopped" ||
    (dialogText !== undefined && payload?.aborted !== false);
  const envelopeFailed =
    payload?.ok === false ||
    payload?.isError === true ||
    (payload?.status === "failed" && typeof payload?.ok === "boolean");
  const status = toolCall.status ?? "";

  let state: ZcodeBrowserRunState = "success";
  if (options?.isRunning || status === "pending" || status === "in_progress" || status === "running") {
    state = "running";
  } else if (status === "denied") {
    state = "denied";
  } else if (status === "stopped" || status === "cancelled" || (aborted && status !== "failed")) {
    state = "stopped";
  } else if (status === "failed" || status === "error" || envelopeFailed || displayStatus === "failed") {
    state = "failed";
  }

  const titleSpec = resolveActionTitle(shortName, input);
  const resultUrl = shortName === "open" || shortName === "navigate" || shortName === "get_state"
    ? readUrl(input, payload)
    : undefined;
  const detail = titleSpec.detail ?? (resultUrl ? truncate(resultUrl, MAX_DETAIL_CHARS) : undefined);

  const errorCandidate =
    readRecordString(isRecord(payload?.error) ? payload.error : undefined, "message") ??
    (typeof payload?.error === "string" ? truncate(payload.error, 400) : undefined) ??
    readRecordString(display, "text") ??
    (typeof toolCall.error === "string" && toolCall.error.trim() ? truncate(toolCall.error, 400) : undefined) ??
    options?.fallbackErrorText;

  const failureText = state === "failed" || state === "stopped" || state === "denied" ? errorCandidate : undefined;

  const statusLabelKey =
    state === "failed"
      ? "chat.toolCall.status.failed"
      : state === "stopped"
        ? "chat.toolCall.status.stopped"
        : state === "denied"
          ? "chat.toolCall.status.denied"
          : undefined;

  const rows: ZcodeBrowserSummaryRow[] = [];
  if (resultUrl) rows.push({ labelKey: "zcodeBrowserTool.urlLabel", value: resultUrl, monospace: true });
  const target = readElementTarget(input);
  if (target && titleSpec.detail !== target) {
    rows.push({ labelKey: "zcodeBrowserTool.elementLabel", value: target, monospace: true });
  }
  if (typeof input?.text === "string" && input.text.trim() && shortName !== "ax") {
    rows.push({ labelKey: "zcodeBrowserTool.textLabel", value: truncate(input.text, 200) });
  }
  if (dialogText) {
    rows.push({ labelKey: "zcodeBrowserTool.dialogLabel", value: dialogText });
  }

  // AX state / snapshot 结果往往极长，仅做有界预览，完整原始内容放在折叠的「原始详情」里。
  const rawTextCandidates = [toolCall.output, rawOutput];
  const payloadText = rawTextCandidates.map((value) => readPayloadText(value)).find(Boolean);
  const previewText =
    shortName === "ax" || shortName === "snapshot"
      ? (payloadText ? truncate(payloadText, 1500) : undefined)
      : payloadText && payloadText.length <= 600 && !payloadText.trim().startsWith("{")
        ? payloadText
        : undefined;

  // 与 nodeReplToolDisplay 一致直接扫描 raw 全树：实时 tool.updated 的 display 位于
  // raw.result.display，终态 snapshot 的 display 直接在 raw.display，图片通道位置随投影阶段变化。
  const images = extractImages([
    toolCall.output,
    rawOutput,
    raw,
    raw?.sharedImageSrc ? { src: raw.sharedImageSrc, mimeType: "image/png" } : undefined,
  ]);

  const batchSteps = shortName === "ax" ? resolveBatchSteps(input, payload) : [];
  const rawPreview = state === "running" ? undefined : readSafeJsonPreview(rawOutput ?? toolCall.output);

  const titleKey = state === "running" && titleSpec.runningTitleKey ? titleSpec.runningTitleKey : titleSpec.titleKey;
  const hasDetails = Boolean(
    rows.length > 0 ||
      previewText ||
      batchSteps.length > 0 ||
      images.length > 0 ||
      rawPreview ||
      failureText,
  );

  return {
    shortName,
    iconKind: titleSpec.iconKind,
    state,
    titleKey,
    ...(titleSpec.titleValues ? { titleValues: titleSpec.titleValues } : {}),
    ...(detail ? { detail } : {}),
    ...(statusLabelKey ? { statusLabelKey } : {}),
    ...(failureText ? { failureText } : {}),
    ...(dialogText ? { dialogText } : {}),
    rows,
    ...(previewText ? { previewText } : {}),
    batchSteps,
    images,
    ...(rawPreview ? { rawPreview } : {}),
    hasDetails,
  };
}
