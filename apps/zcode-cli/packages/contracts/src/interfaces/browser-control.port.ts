import type { TraceContext } from "../tracing/tracer.js";



/**
 * BrowserControlPort —— agent 侧浏览器控制端口。
 *
 * browser-client 库把 agent.browsers.* 的每个调用构造成 BrowserCommand，经此端口执行；
 * 实现（ProtocolBrowserControlBroker）把它翻译成 ZCode Protocol 的
 * interaction/browserExecute 反向请求，由 app（host→main WebContentsView/CDP）执行。
 *
 * 类型说明：BrowserCommand/BrowserCommandResult 与 @zcode/shared 的 browser-use 契约同构。
 * 此处定义结构镜像（历史原因：contracts 曾使用 zod 3，不能复用 shared 的 zod 4 契约；两边现在是同一个
 * zod 4，改为直接复用留作后续）；协议边界用 shared 的 zod schema 做运行时校验，两侧一致性由 round-trip 测保证。
 */

/** Playwright 是 Tab API 层，不是 backend family。 */
export type BrowserBackendType = "iab" | "extension" | "cdp";

/**
 * 浏览器 backend 选择与同域 tab 复用的纯函数契约（Native `agent.browsers` 与 Antigravity
 * `zcode_browser_*` 共享同一实现，避免跨 backend 静默切换与同域 `<webview>` 膨胀）。
 * 本文件不依赖 Node 内置模块，保持纯函数可在任意 JS 运行时加载。
 */
export type BrowserSelectionInfo = BrowserBackendDescriptor;

export type BrowserTabsByBrowserId = ReadonlyMap<string, readonly string[]>;

function isPreferredExtension(info: BrowserBackendDescriptor): boolean {
  return (
    info.type === "extension" &&
    (info.metadata?.preferred === "true" ||
      info.metadata?.preferredInstance === "true" ||
      info.metadata?.profileIsLastUsed === "true" ||
      info.metadata?.profileOrdering === "0")
  );
}

function backendFallbackRank(info: BrowserBackendDescriptor): number {
  if (info.type === "iab") return 0;
  if (isPreferredExtension(info)) return 1;
  if (info.type === "extension") return 2;
  return 3;
}

/** 用户把「默认浏览器」设为 Chrome / Edge 时，Desktop 在每个 descriptor 上写入该浏览器名。 */
export function defaultBrowserPreference(
  infos: readonly BrowserBackendDescriptor[],
): string | undefined {
  for (const info of infos) {
    const name = info.metadata?.[BROWSER_DEFAULT_BROWSER_NAME_METADATA_KEY];
    if (name) return name;
  }
  return undefined;
}

/** 是否为设置选中的那个浏览器的扩展 backend。 */
export function isPreferredBrowser(info: BrowserBackendDescriptor, browserName: string): boolean {
  return info.type === "extension" && info.metadata?.[BROWSER_NAME_METADATA_KEY] === browserName;
}

function selectableBrowsers(
  infos: readonly BrowserBackendDescriptor[],
): readonly BrowserBackendDescriptor[] {
  const browserName = defaultBrowserPreference(infos);
  return browserName ? infos.filter((info) => isPreferredBrowser(info, browserName)) : infos;
}

export function selectDefaultBrowser(
  infos: readonly BrowserBackendDescriptor[],
): BrowserBackendDescriptor | undefined {
  return [...selectableBrowsers(infos)].sort(
    (left, right) => backendFallbackRank(left) - backendFallbackRank(right),
  )[0];
}

function parseUrl(value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error(`Invalid browser target URL: ${value}`);
  }
}

function isLocalTarget(url: URL): boolean {
  if (url.protocol === "file:") return true;
  const host = url.hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]"
  );
}

function withoutHash(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = "";
  return copy.href;
}

// WHATWG URL 已把 IPv4 归一成四段十进制点分；IPv6 带方括号，因此无需 node:net 的 isIP 也能排除 IP 字面量。
function isIpLiteralHost(host: string): boolean {
  return host.includes(":") || /^\d+\.\d+\.\d+\.\d+$/u.test(host);
}

function urlMatchRank(target: URL, candidate: URL): number | undefined {
  if (withoutHash(target) === withoutHash(candidate)) return 0;
  if (target.origin === candidate.origin && target.pathname === candidate.pathname) return 1;
  if (target.hostname === candidate.hostname) return 2;
  const targetHost = target.hostname.toLowerCase();
  const candidateHost = candidate.hostname.toLowerCase();

  const isParentHost = (parent: string, child: string) =>
    parent.includes(".") && !isIpLiteralHost(parent) && child.endsWith(`.${parent}`);
  if (isParentHost(candidateHost, targetHost) || isParentHost(targetHost, candidateHost)) return 3;
  return undefined;
}

/**
 * open(url) 的 tab 复用匹配：在 agent-owned tabs 里挑最值得原地跳转的一个。
 * 复用阈值 rank <= 2（同 hostname）；rank 3 父子域可能是不同站点，误跳风险高，不复制用。
 * 同 rank 优先 active 的 tab，否则取列表中最新（靠后）的一个。
 * 与 selectBrowserForUrl 同为纯函数，便于共享 contract cases。
 */
export function selectTabForUrl<T extends { url?: string; active?: boolean }>(
  targetValue: string,
  tabs: readonly T[],
): T | undefined {
  const target = parseUrl(targetValue);
  let best: { tab: T; rank: number } | undefined;
  for (const tab of tabs) {
    if (!tab.url) continue;
    let rank: number | undefined;
    try {
      rank = urlMatchRank(target, parseUrl(tab.url));
    } catch {
      continue; // 单个坏 URL 不应让复用匹配失效。
    }
    if (rank === undefined || rank > 2) continue;
    if (
      best === undefined ||
      rank < best.rank ||
      // 同 rank：active 优先；都不 active 时列表靠后（更新）的胜出。
      (rank === best.rank && (tab.active === true || best.tab.active !== true))
    ) {
      best = { tab, rank };
    }
  }
  return best?.tab;
}

/**
 * URL 选择是纯函数，便于用同一组 contract cases 约束 IAB/extension/CDP。
 * 显式 browser selection 不走这里，因此这里的 fallback 不会造成跨 backend 静默切换。
 */
export function selectBrowserForUrl(
  allInfos: readonly BrowserBackendDescriptor[],
  targetValue: string,
  tabsByBrowserId: BrowserTabsByBrowserId,
): BrowserBackendDescriptor {
  const infos = selectableBrowsers(allInfos);
  if (infos.length === 0) {
    throw new Error("No browser backend is available");
  }
  if (infos.length === 1) {
    return infos[0];
  }

  const target = parseUrl(targetValue);
  if (isLocalTarget(target)) {
    const iab = infos.find((info) => info.type === "iab");
    if (iab) return iab;
  }

  const matches = infos.flatMap((info) => {
    let best: number | undefined;
    for (const value of tabsByBrowserId.get(info.id) ?? []) {
      try {
        const rank = urlMatchRank(target, parseUrl(value));
        if (rank !== undefined && (best === undefined || rank < best)) best = rank;
      } catch {
        // backend 返回的单个坏 URL 不应让整个 registry 失效。
      }
    }
    return best === undefined ? [] : [{ info, matchRank: best }];
  });
  matches.sort(
    (left, right) =>
      left.matchRank - right.matchRank ||
      backendFallbackRank(left.info) - backendFallbackRank(right.info),
  );
  return matches[0]?.info ?? selectDefaultBrowser(infos) ?? infos[0];
}


export interface BrowserCapabilityDescriptor {
  id: string;
  description: string;
}

/**
 * 完成握手且真实可达的 backend descriptor；id 是运行时 connection identity，不能用 type 代替。
 */
export interface BrowserBackendDescriptor {
  id: string;
  generation: number;
  type: BrowserBackendType;
  name: string;
  capabilities: {
    browser?: BrowserCapabilityDescriptor[];
    tab?: BrowserCapabilityDescriptor[];
  };
  apiSupportOverrides?: Record<string, boolean>;
  metadata?: Record<string, string>;
}

/** 扩展 backend 在 descriptor metadata 里上报的浏览器名键（如 "Google Chrome"、"Microsoft Edge"）。 */
export const BROWSER_NAME_METADATA_KEY = "browserName";

/**
 * Desktop 按用户「默认浏览器」设置写入每个 descriptor 的 metadata 键，值对应扩展的
 * `metadata[BROWSER_NAME_METADATA_KEY]`；与 @zcode/shared 同名常量一致。
 */
export const BROWSER_DEFAULT_BROWSER_NAME_METADATA_KEY = "defaultBrowserName";

/** ZCode Protocol 使用包装结果；BrowserControlPort.list 会解包并直接返回 browsers。 */
export interface BrowserBackendListResult {
  browsers: BrowserBackendDescriptor[];
}

export type BrowserClientMode = "desktop-continuous" | "web-remote-replayable";
export type BrowserSessionContextKind = "live" | "cached";

/** 与 Desktop 自由尺寸视口保持同一组 CSS px 边界。 */
export const BROWSER_VIEWPORT_LIMITS = {
  minWidth: 320,
  maxWidth: 3840,
  minHeight: 320,
  maxHeight: 2160,
} as const;

export interface BrowserViewportSize {
  width: number;
  height: number;
}

/** backend discovery 使用的完整 workspace/session 隔离上下文。 */
export interface BrowserDiscoveryContext {
  requestId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string;
  turnId?: string;
  clientMode: BrowserClientMode;
  sessionContext: BrowserSessionContextKind;
}

/** execute 比 discovery 多一个精确 runtime browser identity。 */
export interface BrowserSessionContext extends BrowserDiscoveryContext {
  browserId: string;
  browserGeneration: number;
}

export type BrowserCommandMethod =
  | "navigate"
  | "back"
  | "forward"
  | "reload"
  | "snapshot"
  | "click"
  | "fill"
  | "type"
  | "press"
  | "cuaKeypress"
  | "scroll"
  | "cuaScroll"
  | "domCuaScroll"
  | "hover"
  | "select"
  | "check"
  | "drag"
  | "cuaDrag"
  | "screenshot"
  | "getState"
  | "elementInfo"
  | "evaluate"
  | "getDialog"
  | "handleDialog"
  | "waitFor"
  | "playwright"
  | "playwrightWaitForTimeout"
  | "capabilities"
  | "browserVisibilityGet"
  | "browserVisibilitySet"
  | "browserViewportSet"
  | "browserViewportReset"
  | "recordingStart"
  | "recordingStatus"
  | "recordingCancel"
  | "activateTab"
  | "newTab"
  | "finalize"
  | "finalizeTabs"
  | "listUserTabs"
  | "claimTab"
  | "markDeliverable"
  | "markHandoff"
  | "nameSession"
  | "openScope"
  | "releaseScope"
  | "turnEnded"
  | "closeSession"
  | "cancelRequest"
  | "close"
  | "list"
  // ax：AX Fast Path（只读 state；有副作用的 click/type/batch）。
  | "ax";

export type BrowserMouseButton = "left" | "right" | "middle";
export type BrowserKeyModifier = "Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift";
export type BrowserPlaywrightModifier = BrowserKeyModifier;
export type BrowserPlaywrightLocatorOperation =
  | "allTextContents"
  | "click"
  | "count"
  | "dblclick"
  | "downloadMedia"
  | "evaluate"
  | "fill"
  | "getAttribute"
  | "innerText"
  | "isEnabled"
  | "isVisible"
  | "press"
  | "selectOption"
  | "setChecked"
  | "textContent"
  | "waitFor";
export type BrowserPlaywrightAction =
  | { name: "domSnapshot" }
  | { name: "elementInfo"; x: number; y: number; includeNonInteractable?: boolean }
  | { name: "elementScreenshot"; x: number; y: number; includeNonInteractable?: boolean }
  | {
      name: "evaluate";
      expression: string;
      expressionKind: "string" | "function";
      arg?: unknown;
      timeoutMs?: number;
    }
  | {
      name: "waitForLoadState";
      state?: "load" | "domcontentloaded" | "networkidle";
      timeoutMs?: number;
    }
  | {
      name: "waitForURL";
      url: string;
      waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
      timeoutMs?: number;
    }
  | { name: "waitForEvent"; event: "download" | "filechooser"; timeoutMs?: number }
  | { name: "downloadPath"; downloadId: string; timeoutMs?: number }
  | {
      name: "fileChooserSetFiles";
      fileChooserId: string;
      files: string[];
      timeoutMs?: number;
    }
  | {
      name: "locator";
      selector: string;
      operation: BrowserPlaywrightLocatorOperation;
      value?: unknown;
      arg?: unknown;
      expression?: string;
      expressionKind?: "string" | "function";
      attribute?: string;
      checked?: boolean;
      replace?: boolean;
      force?: boolean;
      button?: BrowserMouseButton;
      modifiers?: BrowserPlaywrightModifier[];
      state?: "attached" | "detached" | "visible" | "hidden";
      selections?: Array<{ value?: string; label?: string; index?: number }>;
      timeoutMs?: number;
    };
export interface BrowserPoint {
  x: number;
  y: number;
}

export type BrowserRecordingAction =
  | { type: "wait"; durationMs: number }
  | {
      type: "click";
      selector?: string;
      x?: number;
      y?: number;
      button?: BrowserMouseButton;
      doubleClick?: boolean;
      delayAfterMs?: number;
    }
  | { type: "type"; selector: string; text: string; delayAfterMs?: number }
  | {
      type: "hover";
      selector?: string;
      x?: number;
      y?: number;
      durationMs?: number;
      delayAfterMs?: number;
    }
  | { type: "move"; x: number; y: number; durationMs?: number; delayAfterMs?: number }
  | {
      type: "scroll";
      deltaX?: number;
      deltaY: number;
      durationMs?: number;
      delayAfterMs?: number;
    }
  | {
      type: "scrollTo";
      selector?: string;
      x?: number;
      y?: number;
      durationMs?: number;
      delayAfterMs?: number;
    }
  | {
      type: "wheel";
      deltaX?: number;
      deltaY: number;
      times?: number;
      intervalMs?: number;
      delayAfterMs?: number;
    }
  | { type: "drag"; path: BrowserPoint[]; durationMs?: number; delayAfterMs?: number }
  | {
      type: "waitFor";
      selector: string;
      state?: "attached" | "detached" | "visible" | "hidden";
      timeoutMs?: number;
      delayAfterMs?: number;
    };

export interface BrowserRecordingOptions {
  viewport?: BrowserViewportSize;
  fps?: number;
  jpegQuality?: number;
  maxDurationMs?: number;
  settleMs?: number;
  showCursor?: boolean;
  actions?: BrowserRecordingAction[];
}

// tabId（可选）：agent 对象模型用于寻址指定受控 tab（含 human 开的 tab）；缺省作用于会话默认 view。
// 与 @zcode/shared 的 browserCommandSchema 各变体结构镜像同步。
export type BrowserCommand =
  | { method: "navigate"; url: string; tabId?: string }
  | { method: "back"; tabId?: string }
  | { method: "forward"; tabId?: string }
  | { method: "reload"; tabId?: string }
  | { method: "snapshot"; maxElements?: number; includeHidden?: boolean; tabId?: string }
  | {
      method: "click";
      ref?: string;
      x?: number;
      y?: number;
      button?: BrowserMouseButton;
      doubleClick?: boolean;
      modifiers?: BrowserKeyModifier[];
      tabId?: string;
    }
  | { method: "fill"; ref: string; value: string; tabId?: string }
  | { method: "type"; ref?: string; text: string; tabId?: string }
  | { method: "press"; key: string; ref?: string; modifiers?: BrowserKeyModifier[]; tabId?: string }
  | { method: "cuaKeypress"; keys: string[]; tabId?: string }
  | { method: "scroll"; ref?: string; x?: number; y?: number; tabId?: string }
  | {
      method: "cuaScroll";
      x: number;
      y: number;
      scrollX: number;
      scrollY: number;
      modifiers?: BrowserKeyModifier[];
      tabId?: string;
    }
  | { method: "domCuaScroll"; nodeId?: string; scrollX: number; scrollY: number; tabId?: string }
  | {
      method: "hover";
      ref?: string;
      x?: number;
      y?: number;
      modifiers?: BrowserKeyModifier[];
      tabId?: string;
    }
  | { method: "select"; ref: string; values: string[]; tabId?: string }
  | { method: "check"; ref: string; checked?: boolean; tabId?: string }
  | {
      method: "drag";
      fromRef?: string;
      toRef?: string;
      from?: BrowserPoint;
      to?: BrowserPoint;
      modifiers?: BrowserKeyModifier[];
      tabId?: string;
    }
  | {
      method: "cuaDrag";
      path: BrowserPoint[];
      modifiers?: BrowserKeyModifier[];
      tabId?: string;
    }
  | {
      method: "screenshot";
      ref?: string;
      fullPage?: boolean;
      clip?: { x: number; y: number; width: number; height: number };
      tabId?: string;
    }
  | { method: "getState"; tabId?: string }
  | { method: "elementInfo"; x: number; y: number; tabId?: string }
  | { method: "evaluate"; expression: string; tabId?: string }
  | { method: "getDialog"; tabId?: string }
  | { method: "handleDialog"; accept: boolean; promptText?: string; tabId?: string }
  | {
      method: "waitFor";
      selector?: string;
      text?: string;
      textGone?: string;
      timeoutMs?: number;
      tabId?: string;
    }
  | { method: "playwrightWaitForTimeout"; timeoutMs: number; tabId?: string }
  | { method: "playwright"; action: BrowserPlaywrightAction; tabId?: string }
  | { method: "capabilities"; tabId?: string }
  | { method: "browserVisibilityGet" }
  | { method: "browserVisibilitySet"; visible: boolean }
  | { method: "browserViewportSet"; width: number; height: number; tabId?: string }
  | { method: "browserViewportReset"; tabId?: string }
  | { method: "recordingStart"; options?: BrowserRecordingOptions; tabId?: string }
  | {
      method: "recordingStatus";
      recordingId: string;
      outputPath?: string;
      tabId?: string;
    }
  | { method: "recordingCancel"; recordingId: string; tabId?: string }
  | { method: "activateTab"; tabId: string }
  | { method: "newTab" }
  | { method: "listUserTabs" }
  | { method: "claimTab"; tabId: string }
  | {
      method: "finalizeTabs";
      keep: Array<{ tabId: string; status: "handoff" | "deliverable" }>;
    }
  | { method: "markDeliverable"; tabId: string }
  | { method: "markHandoff"; tabId: string }
  | { method: "nameSession"; name: string }
  | { method: "finalize"; tabId?: string; deliverable?: boolean }
  | { method: "openScope" }
  | { method: "releaseScope"; closeTabs?: boolean }
  | { method: "turnEnded"; turnId?: string }
  // closeTabs：连 tab 一起关（含已释放回该 session 的）。只给永不回来认领的 session（dwf 子代理）。
  | { method: "closeSession"; closeTabs?: boolean }
  | { method: "cancelRequest"; requestId: string }
  // close：关闭指定受控 tab；manager 层处理。
  | { method: "close"; tabId?: string }
  // list：枚举当前会话窗口下所有受控 tab 摘要，manager 层拦截处理，返回 tabs。
  | { method: "list" }
  // ax：AX Fast Path；state 只读，click/type/batch 有副作用并默认回显最新状态。
  // 与 @zcode/shared 的 browserAxCommandSchema / browserCommandSchema 同构。
  // 规格：docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md。
  | { method: "ax"; action: "state"; maxChars?: number; tabId?: string }
  | {
      method: "ax";
      action: "click";
      nodeId: number;
      returnState?: boolean;
      maxChars?: number;
      tabId?: string;
    }
  | {
      method: "ax";
      action: "type";
      nodeId: number;
      text: string;
      returnState?: boolean;
      maxChars?: number;
      tabId?: string;
    }
  | {
      method: "ax";
      action: "batch";
      steps: BrowserAxBatchStep[];
      returnState?: boolean;
      maxChars?: number;
      tabId?: string;
    };

export type BrowserErrorCode =
  | "backend_unavailable"
  | "capability_unsupported"
  | "duplicate_request_id"
  | "ref_not_found"
  | "navigation_blocked"
  | "timeout"
  | "renderer_unreachable"
  | "cancelled"
  | "execution_error";

export interface BrowserPageState {
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  scrollX?: number;
  scrollY?: number;
  viewportWidth?: number;
  viewportHeight?: number;
}

export interface BrowserSnapshotElement {
  ref: string;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  selector: string;
  xpath: string;
  rect: { x: number; y: number; width: number; height: number };
  inViewport: boolean;
  parentRef?: string;
  framePath?: string;
  attributes?: Record<string, string>;
}

export interface BrowserSnapshotDomNode {
  tag: string;
  depth: number;
  inViewport: boolean;
  ref?: string;
  role?: string;
  name?: string;
  text?: string;
  attributes?: Record<string, string>;
}

export interface BrowserSnapshot {
  url: string;
  title: string;
  elements: BrowserSnapshotElement[];
  truncated: boolean;
  dom?: BrowserSnapshotDomNode[];
  domTruncated?: boolean;
}

/** 受控 tab 摘要（list 命令返回）；与 @zcode/shared 的 browserTabSummarySchema 镜像同步。 */
export interface BrowserTabSummary {
  tabId: string;
  url: string;
  title: string;
  /** guest 当前真实 CSS viewport；normal/free-size 均必须返回。 */
  viewport: BrowserViewportSize;
  /** 当前可见/激活的内置浏览器 tab；agent 用它优先读取用户正在看的页面。 */
  active?: boolean;
  lifecycle?: "active" | "deliverable" | "handoff";
}

export interface BrowserUserTabInfo {
  id: string;
  lastOpened?: string;
  tabGroup?: string;
  title?: string;
  url?: string;
}

export interface BrowserResponseMeta {
  browserUse: true;
  backendType: BrowserBackendType;
  browserId: string;
  browserGeneration: number;
  openTabIds: string[];
  tabId?: string;
  currentUrl?: string;
  lifecycle?: "active" | "deliverable" | "handoff" | "closed";
}

/** JS 弹窗信息（getDialog 返回）。 */
export interface BrowserDialog {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt?: string;
}

/** 动作期间出现的新 tab 提示（CDP target id 或 backend tabId，二选一或都有）。 */
export interface BrowserAxNewTab {
  targetId?: string;
  tabId?: string;
  url: string;
  title: string;
}

/** AX click/type 动作摘要；与 @zcode/shared 的 axActionOutcomeSchema 同构。 */
export interface BrowserAxActionOutcome {
  kind: "click" | "type";
  /** 本动作寻址的 AX 节点标识（CDP backendDOMNodeId）。 */
  nodeId: number;
  /** 动作后是否发生导航（跨文档加载或 URL 变化）。 */
  navigated: boolean;
  /** 是否在到达上限前等到了安静窗口；false 表示到达上限时页面仍忙。 */
  settled: boolean;
  /** 从解析目标到 settle 结束的耗时（不含状态回显）。 */
  elapsedMs: number;
  /** 动作期间出现的新 tab（如有）；不中断已完成的单步动作。 */
  newTab?: BrowserAxNewTab;
  /** 动作因 JS 弹窗被立即中止时必为 true；未中止时省略。 */
  aborted?: boolean;
  /** 单步动作中止原因；目前只有 "dialog"。 */
  abortReason?: "dialog";
  /** 中止时的 JS 弹窗信息（绝不自动处理）；abortReason === "dialog" 时必有。 */
  dialog?: BrowserDialog;
}

/** AX batch 步骤；与 @zcode/shared 的 axBatchStepSchema 同构。 */
export type BrowserAxBatchStep =
  | { kind: "click"; nodeId: number }
  | { kind: "type"; nodeId: number; text: string };

/** AX batch 已完整执行的一步摘要；与 @zcode/shared 的 axBatchStepOutcomeSchema 同构。 */
export interface BrowserAxBatchStepOutcome {
  index: number;
  kind: "click" | "type";
  nodeId: number;
  navigated: boolean;
  settled: boolean;
  elapsedMs: number;
}

export type BrowserAxBatchAbortReason = "navigated" | "new_tab" | "dialog" | "step_error";

/** AX batch 动作摘要；与 @zcode/shared 的 axBatchOutcomeSchema 同构。 */
export interface BrowserAxBatchOutcome {
  kind: "batch";
  completed: number;
  total: number;
  steps: BrowserAxBatchStepOutcome[];
  aborted: boolean;
  abortReason?: BrowserAxBatchAbortReason;
  abortStepIndex?: number;
  error?: {
    code: "ref_not_found" | "execution_error";
    message: string;
    sideEffect?: "none" | "uncertain";
  };
  newTab?: BrowserAxNewTab;
  dialog?: BrowserDialog;
  navigated: boolean;
  settled: boolean;
  elapsedMs: number;
}

/** `ax` 动作命令的摘要：单步 click/type 或 batch。 */
export type BrowserAxCommandActionOutcome = BrowserAxActionOutcome | BrowserAxBatchOutcome;

/**
 * AX Fast Path 状态（ax 命令返回）；与 @zcode/shared 的 browserAxResultSchema 同构。
 * 规格：docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md。
 */
export interface BrowserAxResult {
  url: string;
  title: string;
  /** `document.readyState !== "complete"`。 */
  loading: boolean;
  /** 精简文本渲染，模型直接读。 */
  text: string;
  /** 本次实际输出的节点标识；tab 所有者据此计算下次的「新增」标记。 */
  nodeIds: number[];
  /** 因超长被裁剪掉的节点数；0 表示完整。 */
  omitted: number;
  /** 因可见性判定预算用尽而未输出、也未判定的节点数；0 表示全部判定过。 */
  unverified: number;
  /** backend 已知的 JS 弹窗；核心不产出。 */
  dialog?: BrowserDialog | null;
  /** 动作命令（click/type/batch）的执行摘要。 */
  action?: BrowserAxCommandActionOutcome;
}

export interface BrowserRecordingArtifact {
  path: string;
  mimeType: "video/webm";
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  frameCount: number;
}

export interface BrowserRecordingJob {
  id: string;
  status: "running" | "completed" | "failed" | "cancelled";
  phase: "preparing" | "capturing" | "finalizing" | "completed" | "failed" | "cancelled";
  progress: number;
  startedAt: number;
  updatedAt: number;
  artifact?: BrowserRecordingArtifact;
  error?: string;
}

export interface BrowserCommandResult {
  scope?: { id: string; state: "open" | "released" | "absent" | "rejected" };
  ok: boolean;
  state?: BrowserPageState;
  snapshot?: BrowserSnapshot;
  image?: { base64: string; mimeType: "image/png" };
  /** list 命令返回：当前会话窗口下所有受控 tab 的摘要。 */
  tabs?: BrowserTabSummary[];
  userTabs?: BrowserUserTabInfo[];
  tab?: BrowserTabSummary;
  /** evaluate 返回：页面表达式的可 JSON 序列化结果。 */
  value?: unknown;
  /** elementInfo 返回：坐标命中元素的信息（未命中则省略）。 */
  element?: BrowserSnapshotElement;
  /** getDialog 返回：当前 JS 弹窗信息；无弹窗时为 null。 */
  dialog?: BrowserDialog | null;
  /** ax 命令返回：AX Fast Path 状态（精简文本 + 节点标识；动作命令还带 action 摘要）。 */
  ax?: BrowserAxResult;
  /** ax 动作命令的动作摘要（click/type 或 batch）；returnState=false 或状态回显失败时仍会带上。 */
  axAction?: BrowserAxCommandActionOutcome;
  recording?: BrowserRecordingJob;
  error?: { code: BrowserErrorCode; message: string; sideEffect?: "none" | "uncertain" };
  meta?: BrowserResponseMeta;
  elapsedMs: number;
}

export interface BrowserControlExecuteInput {
  /** 精确 runtime backend id；不能只传 iab/extension/cdp family。 */
  browserId: string;
  browserGeneration: number;
  sessionId: string;
  turnId?: string;
  command: BrowserCommand;
  traceContext?: TraceContext;
  signal?: AbortSignal;
}

export interface BrowserControlListInput {
  sessionId: string;
  turnId?: string;
  traceContext?: TraceContext;
  signal?: AbortSignal;
}

/** 子会话 Browser 请求的 tab 归属：子会话自己（dwf 子代理）或父会话（core Agent 子代理）。 */
export type BrowserChildSessionTabOwner = "child" | "parent";

export interface BrowserControlPort {
  /** 只返回完成握手且当前 context 可达的 backend，不允许伪造 stub。 */
  list(input: BrowserControlListInput): Promise<BrowserBackendDescriptor[]>;
  execute(input: BrowserControlExecuteInput): Promise<BrowserCommandResult>;
  /** turn 结束时取消该 turn 尚未完成的 IAB 请求，不跨 session 清 tab。 */
  turnEnded?(input: BrowserControlListInput): Promise<void>;
  /** session 关闭时释放 browser guest、pending request 与 lease。 */
  closeSession?(input: BrowserControlListInput): Promise<void>;
  /**
   * 为一个客户端不认识的子会话派生端口：workspace / clientMode 按 parentSessionId 的会话解析。
   *
   * - `tabOwner: "child"`（默认，dwf 子代理）：tab 归属是子会话自己的 sessionId；派生端口的
   *   closeSession 连 tab 一起关，并结束这份登记。
   * - `tabOwner: "parent"`（core Agent 子代理）：下发的 sessionId 换成父会话，子代理与当前对话共用同一组
   *   tab（桌面据此展开面板、tabs.list 列出对话全部 tab）；派生端口的 turnEnded / closeSession 不向
   *   桌面发生命周期，tab 交给父会话自己的生命周期管理，closeSession 只结束登记。
   *
   * 登记结束后该子会话的请求与从未登记的一样被拒。
   *
   * 缺席表示实现不按客户端会话校验 sessionId（如 CLI headless CDP），子会话直接用本端口。
   * 见 apps/zcode-cli/packages/dynamic-workflow/docs/execution-engine.md「Subagent sessions」。
   */
  forChildSession?(input: {
    childSessionId: string;
    parentSessionId: string;
    tabOwner?: BrowserChildSessionTabOwner;
  }): BrowserControlPort;
}

/** Gen UI 离屏沙箱预检端口：由 Desktop Host → Electron Main 离屏沙箱执行真实 DOM/CSS 体检与可选截图。 */
export interface GenUiInspectRequest {
  requestId?: string;
  sessionId: string;
  fileName: string;
  html: string;
  width?: number;
  theme?: "light" | "dark";
  includeScreenshot?: boolean;
}

export interface GenUiInspectResponse {
  ok: boolean;
  viewportWidth: number;
  contentWidth: number;
  contentHeight: number;
  horizontalOverflowPx: number;
  theme: "light" | "dark";
  runtimeErrors: string[];
  layoutIssues: string[];
  undefinedCssVars: string[];
  invisibleVisualElements: number;
  zeroSizeMediaCount: number;
  interactionProbe?: {
    testedControls: number;
    errors: string[];
    postOverflowPx: number;
  };
  screenshotBase64?: string;
  screenshotMimeType?: "image/jpeg" | "image/png";
  error?: string;
}

export interface GenUiInspectPort {
  inspect(input: GenUiInspectRequest, options?: { signal?: AbortSignal }): Promise<GenUiInspectResponse>;
}
