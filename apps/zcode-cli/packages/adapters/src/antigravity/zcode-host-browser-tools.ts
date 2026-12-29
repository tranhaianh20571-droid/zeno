import type {
  BrowserBackendDescriptor,
  BrowserCommand,
  BrowserCommandResult,
  BrowserControlPort,
} from "@zcode/contracts";
import {
  defaultBrowserPreference,
  isPreferredBrowser,
  selectBrowserForUrl,
  selectDefaultBrowser,
  selectTabForUrl,
} from "@zcode/contracts/browser-control";
import {
  asRecord,
  clampInteger,
  readTrimmedString,
  requireString,
  type ToolCallResult,
  type ToolDefinition,
  type ZcodeHostRuntimeContext,
} from "./zcode-host-mcp-shared.js";

const DEFAULT_AX_MAX_CHARS = 4000;
const MAX_AX_STEPS = 20;

/**
 * Antigravity 的 6 个紧凑 AX 优先浏览器工具（Spec §2.2）。
 * - 所有 I/O 只经 BrowserControlPort；路由与同域复用复用共享纯函数（不依赖 @zcode/core）。
 * - 权限按工具名粒度分类：list/screenshot 只读免审批；tabs/ax 因含变更 action 归变更组，由 ACP 权限仲裁。
 */
export function buildZcodeHostBrowserTools(
  context: ZcodeHostRuntimeContext,
  port: BrowserControlPort,
): ToolDefinition[] {
  const run = (
    backend: BrowserBackendDescriptor,
    command: BrowserCommand,
    signal?: AbortSignal,
  ): Promise<BrowserCommandResult> =>
    port.execute({
      browserGeneration: backend.generation,
      browserId: backend.id,
      command,
      sessionId: context.sessionId,
      ...(signal ? { signal } : {}),
    });

  const resolveExplicitOrSelected = async (
    args: Record<string, unknown>,
    url?: string,
  ): Promise<{ backend?: BrowserBackendDescriptor; error?: ToolCallResult }> => {
    const browsers = await port.list({ sessionId: context.sessionId });
    const requestedId = readTrimmedString(args.browserId);
    if (requestedId) {
      const exact = browsers.find((item) => item.id === requestedId);
      if (exact) return { backend: exact };
      return {
        error: errorResult(
          `Browser backend "${requestedId}" is not available. Call zcode_browser_list to inspect available backends; do not silently switch browsers.`,
        ),
      };
    }
    const preferenceError = defaultBrowserUnavailableResult(browsers);
    if (preferenceError) return { error: preferenceError };
    if (url !== undefined) {
      const tabsByBrowserId = await collectTabsByBrowserId(browsers, run);
      try {
        return { backend: selectBrowserForUrl(browsers, url, tabsByBrowserId) };
      } catch (error) {
        return {
          error: errorResult(error instanceof Error ? error.message : String(error)),
        };
      }
    }
    const fallback = selectDefaultBrowser(browsers);
    if (!fallback) {
      return { error: errorResult("No browser backend is available for this session.") };
    }
    return { backend: fallback };
  };

  const readOnly = { readOnlyHint: true };
  const mutating = { readOnlyHint: false };

  return [
    {
      annotations: readOnly,
      description:
        "List connected browser backends (iab, extension, cdp) and the user's default-browser setting. Check this first when browser selection fails or the user asks which browser is used.",
      execute: async () => {
        const browsers = await port.list({ sessionId: context.sessionId });
        const defaultBrowser = defaultBrowserPreference(browsers);
        return {
          payload: {
            browsers: browsers.map((item) => ({
              ...compactBrowserDescriptor(item),
              ...(defaultBrowser && isPreferredBrowser(item, defaultBrowser)
                ? { preferred: true }
                : {}),
            })),
            ...(defaultBrowser ? { defaultBrowser } : {}),
            ...(defaultBrowser &&
            !browsers.some((item) => isPreferredBrowser(item, defaultBrowser))
              ? {
                  defaultBrowserConnected: false,
                  note: `Default browser "${defaultBrowser}" is not connected. Ask the user to connect it in Settings → Browser Use → Default browser.`,
                }
              : defaultBrowser
                ? { defaultBrowserConnected: true }
                : {}),
          },
        };
      },
      inputSchema: { additionalProperties: false, properties: {}, type: "object" },
      name: "zcode_browser_list",
    },
    {
      annotations: mutating,
      description:
        "Open a URL in the best browser backend, reusing a same-domain controlled tab unless newTab is true, and return the tabId with initial AX state in one call. Localhost, 127.0.0.1 and file: URLs prefer the in-app browser (and auto-reveal the side pane); external URLs prefer an already-open matching tab. Respects the user's default browser setting: if their chosen Chrome/Edge is not connected it returns an error instead of silently switching; pass browserId only for an explicit user choice.",
      execute: async (args, toolContext) => {
        const url = requireString(args.url, "url");
        const signal = toolContext?.signal;
        const { backend, error } = await resolveExplicitOrSelected(args, url);
        if (error || !backend) return error ?? errorResult("No browser backend selected.");
        const newTab = args.newTab === true;
        let targetTabId: string | undefined;
        let reused = false;

        if (!newTab) {
          const listResult = await run(backend, { method: "list" }, signal);
          if (listResult.ok) {
            const matched = selectTabForUrl(url, listResult.tabs ?? []);
            if (matched?.tabId) {
              const activated = await run(
                backend,
                { method: "activateTab", tabId: matched.tabId },
                signal,
              );
              if (activated.ok) {
                targetTabId = activated.tab?.tabId ?? matched.tabId;
                reused = true;
              }
            }
          }
        }

        if (!reused) {
          const created = await run(backend, { method: "newTab" }, signal);
          if (!created.ok || !created.tab?.tabId) return errorResultFromCommand(created);
          targetTabId = created.tab.tabId;
        }

        const navigated = await run(backend, { method: "navigate", url, tabId: targetTabId }, signal);
        if (!navigated.ok) return errorResultFromCommand(navigated);
        targetTabId = navigated.tab?.tabId ?? navigated.meta?.tabId ?? targetTabId;

        // 仅 IAB 需要显式通知桌面展开侧边栏面板；失败不阻断已完成的导航与 AX 读取。
        if (backend.type === "iab") {
          await run(backend, { method: "browserVisibilitySet", visible: true }, signal).catch(
            () => undefined,
          );
        }

        const axResult = await run(
          backend,
          { method: "ax", action: "state", tabId: targetTabId, maxChars: DEFAULT_AX_MAX_CHARS },
          signal,
        );
        return {
          ...(axResult.ok ? {} : { isError: true }),
          payload: {
            browserId: backend.id,
            ...(axResult.meta?.browserGeneration !== undefined
              ? { browserGeneration: axResult.meta.browserGeneration }
              : { browserGeneration: backend.generation }),
            tabId: axResult.meta?.tabId ?? targetTabId,
            reused,
            url: axResult.ax?.url ?? navigated.tab?.url ?? url,
            title: axResult.ax?.title ?? navigated.tab?.title ?? "",
            ...(axResult.ax ? { ax: axResult.ax } : {}),
            ...(axResult.ok
              ? {}
              : { axError: axResult.error ?? { message: "Failed to read initial AX state" } }),
          },
        };
      },
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserId: { type: "string" },
          newTab: { type: "boolean" },
          url: { type: "string" },
        },
        required: ["url"],
        type: "object",
      },
      name: "zcode_browser_open",
    },
    {
      annotations: mutating,
      description:
        "Manage browser tabs by stable tabId (never by array index). action='list' (default) returns controlled tabs plus claimable user-opened tabs; 'activate', 'claim' and 'close' require tabId. list also works for read-only inspection of what pages exist.",
      execute: async (args, toolContext) => {
        const action = readTrimmedString(args.action) ?? "list";
        const signal = toolContext?.signal;
        const { backend, error } = await resolveExplicitOrSelected(args);
        if (error || !backend) return error ?? errorResult("No browser backend selected.");
        const tabId = readTrimmedString(args.tabId);
        let command: BrowserCommand;
        if (action === "list") {
          command = { method: "list" };
        } else {
          if (!tabId) throw new Error(`Argument "tabId" is required for action "${action}"`);
          if (action === "activate") command = { method: "activateTab", tabId };
          else if (action === "claim") command = { method: "claimTab", tabId };
          else if (action === "close") command = { method: "close", tabId };
          else {
            return errorResult(`Unsupported tabs action "${action}". Use list, activate, claim or close.`);
          }
        }
        const result = await run(backend, command, signal);
        if (action === "list" && result.ok) {
          const userResult = await run(backend, { method: "listUserTabs" }, signal).catch(
            () => undefined,
          );
          return {
            payload: {
              browserId: backend.id,
              tabs: result.tabs ?? [],
              ...(userResult?.ok && userResult.userTabs
                ? {
                    userTabs: userResult.userTabs.map((item) => ({
                      tabId: item.id,
                      ...(item.title ? { title: item.title } : {}),
                      ...(item.url ? { url: item.url } : {}),
                      ...(item.lastOpened ? { lastOpened: item.lastOpened } : {}),
                    })),
                  }
                : {}),
            },
          };
        }
        return result.ok
          ? { payload: compactBrowserResult(result) }
          : errorResultFromCommand(result);
      },
      inputSchema: {
        additionalProperties: false,
        properties: {
          action: { enum: ["list", "activate", "claim", "close"], type: "string" },
          browserId: { type: "string" },
          tabId: { type: "string" },
        },
        type: "object",
      },
      name: "zcode_browser_tabs",
    },
    {
      annotations: mutating,
      description:
        "AX Fast Path: the primary way to read and operate a web page. action='state' returns the compact accessibility tree (nodeId refs inline); 'click' (nodeId) and 'type' (nodeId, text) run one step; 'batch' runs 1-20 steps [{kind:'click',nodeId}|{kind:'type',nodeId,text}] on the same page. Actions auto-settle and echo fresh AX state unless returnState=false. Execution stops safely on a JS dialog, navigation, new tab, or step error — never reuse stale nodeIds after a page change; handle dialogs with zcode_browser_escape(kind='handle_dialog').",
      execute: async (args, toolContext) => {
        const action = requireString(args.action, "action");
        const tabId = readTrimmedString(args.tabId);
        const maxChars = clampInteger(args.maxChars, 256, 20000, DEFAULT_AX_MAX_CHARS);
        const signal = toolContext?.signal;
        const { backend, error } = await resolveExplicitOrSelected(args);
        if (error || !backend) return error ?? errorResult("No browser backend selected.");
        const returnState = args.returnState !== false;
        let command: BrowserCommand;
        if (action === "state") {
          command = { method: "ax", action: "state", maxChars, ...(tabId ? { tabId } : {}) };
        } else if (action === "click" || action === "type") {
          const nodeId = positiveInt(args.nodeId, "nodeId");
          if (action === "click") {
            command = {
              method: "ax",
              action: "click",
              nodeId,
              returnState,
              maxChars,
              ...(tabId ? { tabId } : {}),
            };
          } else {
            command = {
              method: "ax",
              action: "type",
              nodeId,
              text: requireString(args.text, "text", true),
              returnState,
              maxChars,
              ...(tabId ? { tabId } : {}),
            };
          }
        } else if (action === "batch") {
          const steps = parseAxBatchSteps(args.steps);
          if (!steps.ok) return errorResult(steps.error);
          command = {
            method: "ax",
            action: "batch",
            steps: steps.steps,
            returnState,
            maxChars,
            ...(tabId ? { tabId } : {}),
          };
        } else {
          return errorResult(`Unsupported ax action "${action}". Use state, click, type or batch.`);
        }
        const result = await run(backend, command, signal);
        if (!result.ok) return errorResultFromCommand(result);
        let ax = result.ax;
        if (!ax && action !== "state" && returnState) {
          // 兼容 backend 只回 axAction 时，补读一次紧凑状态。
          const stateCommand = await readAxStateRaw(backend, tabId, maxChars, run, signal);
          ax = stateCommand;
        }
        return {
          payload: {
            ok: true,
            browserId: backend.id,
            ...(ax ? { ax } : {}),
            ...(result.axAction ? { action: result.axAction } : ax?.action ? { action: ax.action } : {}),
            ...((result.dialog ?? ax?.dialog) ? { dialog: result.dialog ?? ax?.dialog } : {}),
          },
        };
      },
      inputSchema: {
        additionalProperties: false,
        properties: {
          action: { enum: ["state", "click", "type", "batch"], type: "string" },
          browserId: { type: "string" },
          maxChars: { maximum: 20000, minimum: 256, type: "integer" },
          nodeId: { minimum: 1, type: "integer" },
          returnState: { type: "boolean" },
          steps: {
            items: {
              additionalProperties: false,
              properties: {
                kind: { enum: ["click", "type"], type: "string" },
                nodeId: { minimum: 1, type: "integer" },
                text: { type: "string" },
              },
              required: ["kind", "nodeId"],
              type: "object",
            },
            maxItems: MAX_AX_STEPS,
            minItems: 1,
            type: "array",
          },
          tabId: { type: "string" },
          text: { type: "string" },
        },
        required: ["action"],
        type: "object",
      },
      name: "zcode_browser_ax",
    },
    {
      annotations: readOnly,
      description:
        "Capture a screenshot of the current page, a specific element ref, or the full page. Returns the image via MCP image content and only a small text summary (never base64 inside text).",
      execute: async (args, toolContext) => {
        const { backend, error } = await resolveExplicitOrSelected(args);
        if (error || !backend) return error ?? errorResult("No browser backend selected.");
        const tabId = readTrimmedString(args.tabId);
        const result = await run(
          backend,
          {
            method: "screenshot",
            ...(typeof args.ref === "string" && args.ref ? { ref: args.ref } : {}),
            ...(typeof args.fullPage === "boolean" ? { fullPage: args.fullPage } : {}),
            ...(tabId ? { tabId } : {}),
          },
          toolContext?.signal,
        );
        if (!result.ok) return errorResultFromCommand(result);
        if (!result.image?.base64) {
          return { isError: true, payload: { ok: false, error: { message: "Screenshot returned no image data." } } };
        }
        const imageBytes = Buffer.byteLength(result.image.base64, "base64");
        const payload = {
          ok: true,
          bytes: imageBytes,
          mimeType: result.image.mimeType,
          ...(result.meta?.currentUrl ? { url: result.meta.currentUrl } : {}),
          ...(result.state ? { url: result.state.url, title: result.state.title } : {}),
        };
        // 图片只走 outcome.images（MCP image 内容块），绝不拼进文本 payload；
        // 文本预算由 MCP 服务器的 MAX_TOOL_TEXT_BYTES 独立约束。
        return {
          payload,
          images: [{ base64: result.image.base64, mimeType: result.image.mimeType }],
        };
      },
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserId: { type: "string" },
          fullPage: { type: "boolean" },
          ref: { type: "string" },
          tabId: { type: "string" },
        },
        type: "object",
      },
      name: "zcode_browser_screenshot",
    },
    {
      annotations: mutating,
      description:
        "Escape hatch when AX Fast Path cannot reach the target (canvas/self-drawn controls, coordinate gestures, scrolling, keyboard shortcuts, read-only JS evaluate, or handling a JS dialog). Prefer zcode_browser_ax for normal DOM controls. kind maps 1:1 to the underlying BrowserCommand (handle_dialog uses accept + optional promptText).",
      execute: async (args, toolContext) => {
        const kind = requireString(args.kind, "kind");
        const { backend, error } = await resolveExplicitOrSelected(args);
        if (error || !backend) return error ?? errorResult("No browser backend selected.");
        const tabId = readTrimmedString(args.tabId);
        const tabPart = tabId ? { tabId } : {};
        const modifiers = optionalModifiers(args.modifiers);
        const commandOrError = buildEscapeCommand(kind, args, modifiers, tabPart);
        if ("error" in commandOrError) return errorResult(commandOrError.error);
        const result = await run(backend, commandOrError, toolContext?.signal);
        return result.ok
          ? { payload: compactBrowserResult(result) }
          : errorResultFromCommand(result);
      },
      inputSchema: {
        additionalProperties: false,
        properties: {
          accept: { type: "boolean" },
          browserId: { type: "string" },
          button: { enum: ["left", "right", "middle"], type: "string" },
          doubleClick: { type: "boolean" },
          expression: { type: "string" },
          from: {
            additionalProperties: false,
            properties: { x: { type: "number" }, y: { type: "number" } },
            required: ["x", "y"],
            type: "object",
          },
          fromRef: { type: "string" },
          key: { type: "string" },
          kind: {
            enum: ["click", "scroll", "press", "drag", "evaluate", "handle_dialog"],
            type: "string",
          },
          modifiers: {
            items: { enum: ["Alt", "Control", "ControlOrMeta", "Meta", "Shift"], type: "string" },
            type: "array",
          },
          promptText: { type: "string" },
          ref: { type: "string" },
          tabId: { type: "string" },
          to: {
            additionalProperties: false,
            properties: { x: { type: "number" }, y: { type: "number" } },
            required: ["x", "y"],
            type: "object",
          },
          toRef: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
        },
        required: ["kind"],
        type: "object",
      },
      name: "zcode_browser_escape",
    },
  ];
}

async function readAxStateRaw(
  backend: BrowserBackendDescriptor,
  tabId: string | undefined,
  maxChars: number,
  run: (
    backend: BrowserBackendDescriptor,
    command: BrowserCommand,
    signal?: AbortSignal,
  ) => Promise<BrowserCommandResult>,
  signal?: AbortSignal,
) {
  const result = await run(
    backend,
    { method: "ax", action: "state", maxChars, ...(tabId ? { tabId } : {}) },
    signal,
  );
  return result.ok ? result.ax : undefined;
}

async function collectTabsByBrowserId(
  browsers: readonly BrowserBackendDescriptor[],
  run: (
    backend: BrowserBackendDescriptor,
    command: BrowserCommand,
    signal?: AbortSignal,
  ) => Promise<BrowserCommandResult>,
): Promise<Map<string, readonly string[]>> {
  const entries = await Promise.all(
    browsers.map(async (backend) => {
      try {
        const result = await run(backend, { method: "list" });
        return [
          backend.id,
          result.ok ? (result.tabs ?? []).flatMap((tab) => (tab.url ? [tab.url] : [])) : ([] as string[]),
        ] as const;
      } catch {
        return [backend.id, [] as string[]] as const;
      }
    }),
  );
  return new Map(entries);
}

function defaultBrowserUnavailableResult(
  browsers: readonly BrowserBackendDescriptor[],
): ToolCallResult | undefined {
  const preferredName = defaultBrowserPreference(browsers);
  if (!preferredName || browsers.some((item) => isPreferredBrowser(item, preferredName))) {
    return undefined;
  }
  return errorResult(
    `The user set their own ${preferredName} as the default browser for AI tasks, but ${preferredName} is not connected. ` +
      `Tell the user to connect ${preferredName} in Settings → Browser Use → Default browser ` +
      "(Chinese UI: 设置 → 浏览器控制 → 默认浏览器) and stop. " +
      "Do not switch to the in-app browser or another browser unless the user explicitly asks for it.",
  );
}

function buildEscapeCommand(
  kind: string,
  args: Record<string, unknown>,
  modifiers: {
    modifiers?: Array<"Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift">;
  },
  tabPart: { tabId?: string },
): BrowserCommand | { error: string } {
  const ref = readTrimmedString(args.ref);
  const x = typeof args.x === "number" && Number.isFinite(args.x) ? args.x : undefined;
  const y = typeof args.y === "number" && Number.isFinite(args.y) ? args.y : undefined;
  if (kind === "click") {
    if (!ref && (x === undefined || y === undefined)) {
      return { error: 'kind="click" requires ref or numeric x and y.' };
    }
    return {
      method: "click",
      ...(ref ? { ref } : {}),
      ...(x !== undefined && y !== undefined ? { x, y } : {}),
      ...(args.button === "left" || args.button === "right" || args.button === "middle"
        ? { button: args.button }
        : {}),
      ...(typeof args.doubleClick === "boolean" ? { doubleClick: args.doubleClick } : {}),
      ...modifiers,
      ...tabPart,
    };
  }
  if (kind === "scroll") {
    if (x === undefined && y === undefined && !ref) return { method: "scroll", ...tabPart };
    return {
      method: "scroll",
      ...(ref ? { ref } : {}),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...tabPart,
    };
  }
  if (kind === "press") {
    const key = readTrimmedString(args.key);
    if (!key) return { error: 'kind="press" requires key.' };
    return { method: "press", key, ...(ref ? { ref } : {}), ...modifiers, ...tabPart };
  }
  if (kind === "drag") {
    const fromRef = readTrimmedString(args.fromRef);
    const toRef = readTrimmedString(args.toRef);
    const from = asPoint(args.from);
    const to = asPoint(args.to);
    if ((!fromRef && !from) || (!toRef && !to)) {
      return { error: 'kind="drag" requires fromRef or from {x,y}, and toRef or to {x,y}.' };
    }
    return {
      method: "drag",
      ...(fromRef ? { fromRef } : {}),
      ...(toRef ? { toRef } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...modifiers,
      ...tabPart,
    };
  }
  if (kind === "evaluate") {
    const expression = requireString(args.expression, "expression");
    return { method: "evaluate", expression, ...tabPart };
  }
  if (kind === "handle_dialog") {
    if (typeof args.accept !== "boolean") {
      return { error: 'kind="handle_dialog" requires boolean accept.' };
    }
    return {
      method: "handleDialog",
      accept: args.accept,
      ...(typeof args.promptText === "string" ? { promptText: args.promptText } : {}),
      ...tabPart,
    };
  }
  return { error: `Unsupported escape kind "${kind}".` };
}

function asPoint(value: unknown): { x: number; y: number } | undefined {
  const record = asRecord(value);
  if (
    record &&
    typeof record.x === "number" &&
    Number.isFinite(record.x) &&
    typeof record.y === "number" &&
    Number.isFinite(record.y)
  ) {
    return { x: record.x, y: record.y };
  }
  return undefined;
}

function parseAxBatchSteps(
  value: unknown,
):
  | { ok: true; steps: Array<{ kind: "click"; nodeId: number } | { kind: "type"; nodeId: number; text: string }> }
  | { ok: false; error: string } {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_AX_STEPS) {
    return { ok: false, error: `batch requires steps with 1-${MAX_AX_STEPS} items.` };
  }
  const steps: Array<{ kind: "click"; nodeId: number } | { kind: "type"; nodeId: number; text: string }> = [];
  for (const [index, raw] of value.entries()) {
    const record = asRecord(raw);
    const nodeId = record && typeof record.nodeId === "number" ? record.nodeId : NaN;
    if (!Number.isInteger(nodeId) || nodeId <= 0) {
      return { ok: false, error: `steps[${index}].nodeId must be a positive integer.` };
    }
    if (record?.kind === "click") {
      steps.push({ kind: "click", nodeId });
    } else if (record?.kind === "type" && typeof record.text === "string") {
      steps.push({ kind: "type", nodeId, text: record.text });
    } else {
      return { ok: false, error: `steps[${index}] must be {kind:"click",nodeId} or {kind:"type",nodeId,text}.` };
    }
  }
  return { ok: true, steps };
}

function positiveInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Argument "${name}" must be a positive integer`);
  }
  return value;
}

function optionalModifiers(value: unknown): {
  modifiers?: Array<"Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift">;
} {
  if (!Array.isArray(value)) return {};
  const allowed = new Set(["Alt", "Control", "ControlOrMeta", "Meta", "Shift"]);
  const modifiers = value.filter(
    (item): item is "Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift" =>
      typeof item === "string" && allowed.has(item),
  );
  return modifiers.length > 0 ? { modifiers } : {};
}

function errorResult(message: string): ToolCallResult {
  return { isError: true, payload: { ok: false, error: { message } } };
}

function errorResultFromCommand(result: BrowserCommandResult): ToolCallResult {
  return {
    isError: true,
    payload: {
      ok: false,
      ...(result.error ? { error: result.error } : { error: { message: "Browser command failed" } }),
      ...(result.meta ? { meta: result.meta } : {}),
    },
  };
}

function compactBrowserDescriptor(descriptor: BrowserBackendDescriptor): Record<string, unknown> {
  return {
    capabilities: {
      ...(descriptor.capabilities.browser
        ? { browser: descriptor.capabilities.browser.map((item) => item.id) }
        : {}),
      ...(descriptor.capabilities.tab
        ? { tab: descriptor.capabilities.tab.map((item) => item.id) }
        : {}),
    },
    generation: descriptor.generation,
    id: descriptor.id,
    ...(descriptor.metadata ? { metadata: descriptor.metadata } : {}),
    name: descriptor.name,
    type: descriptor.type,
  };
}

function compactBrowserResult(result: BrowserCommandResult): Record<string, unknown> {
  const { image, ...rest } = result;
  if (image) {
    return {
      ...rest,
      hasImage: true,
      imageBytes: Buffer.byteLength(image.base64, "base64"),
      imageMimeType: image.mimeType,
    };
  }
  return rest;
}
