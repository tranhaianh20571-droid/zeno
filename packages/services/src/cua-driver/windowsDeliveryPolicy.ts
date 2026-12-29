// Windows 严格后台优先不作弊派发策略（纯函数）：不自动升级前台；不可达路径返回结构化 background_unavailable。
import {
  CUA_BACKGROUND_UNAVAILABLE_ERROR_CODE,
  CUA_FOREGROUND_GRANT_REQUIRED_ERROR_CODE,
  type CuaActionResult,
  type CuaBackgroundUnavailable,
  type CuaDeliveryMode,
  type CuaDeliveryPath,
  type CuaError,
  type CuaForegroundGrant,
  type CuaIntegrityLevel,
  type CuaWindowStep,
} from "@zcode/shared";
import {
  FOREGROUND_KEYBOARD_DRAIN_MS,
  FOREGROUND_TEXT_CHAR_INTERVAL_MS,
  isLongTextWithoutRestore,
} from "./foregroundController.js";

export type CuaUiFramework =
  | "win32"
  | "uwp"
  | "winui3"
  | "chromium"
  | "gtk"
  | "vcl"
  | "wpf"
  | "winforms"
  | "canvas"
  | "terminal"
  | "unknown";

export const CUA_UIPI_REFUSED_ERROR_CODE = "uipi_blocked";
export const CUA_DRAG_DWELL_MS = 35;
export const CUA_DRAG_STEPS = 12;
export const CUA_DRAG_STEP_INTERVAL_MS = 25;

export const WM_CHAR = 0x0102;
export const WM_HSCROLL = 0x0114;
export const WM_VSCROLL = 0x0115;
export const WM_LBUTTONDOWN = 0x0201;
export const WM_LBUTTONUP = 0x0202;
export const WM_MOUSEMOVE = 0x0200;
export const SB_LINEUP = 0;
export const SB_LINEDOWN = 1;
export const SB_PAGEUP = 2;
export const SB_PAGEDOWN = 3;
export const SB_THUMBTRACK = 5;
export const SB_ENDSCROLL = 8;

export interface CuaElementCapabilities {
  readonly framework?: CuaUiFramework;
  readonly hasUiaPeer?: boolean;
  readonly supportsInvoke?: boolean;
  readonly supportsToggle?: boolean;
  readonly supportsSelectionItem?: boolean;
  readonly supportsExpandCollapse?: boolean;
  readonly supportsValuePattern?: boolean;
  readonly supportsTextPattern?: boolean;
  readonly isTrackBar?: boolean;
  /** Chromium 普通左键元素中心（PostMessage 特例）。 */
  readonly isChromiumCenterLeftClick?: boolean;
  readonly isWin32ChildWindow?: boolean;
}

export interface CuaDeliveryContext {
  readonly requestedMode: CuaDeliveryMode;
  readonly sourceIntegrity: CuaIntegrityLevel;
  readonly targetIntegrity: CuaIntegrityLevel;
  readonly framework: CuaUiFramework;
  /** 目标点已被其他窗口遮挡。 */
  readonly occluded?: boolean;
  /** XAML/Chromium 焦点自抢 shield 激活中（single-flight，不重放）。 */
  readonly focusShieldActive?: boolean;
  /** 权限层签发且已校验绑定的前台授权（仅 foreground 模式使用）。 */
  readonly foregroundGrant?: CuaForegroundGrant | null;
  readonly element?: CuaElementCapabilities;
  readonly isRootWindow?: boolean;
}

export type CuaUiaAction = "invoke" | "toggle" | "select" | "expand" | "set_value";

export type CuaPostMessageKind =
  | "WM_LBUTTONDOWN"
  | "WM_LBUTTONUP"
  | "WM_CHAR"
  | "WM_VSCROLL"
  | "WM_HSCROLL"
  | "WM_MOUSEMOVE";

export type CuaDeliveryPlan =
  | {
      readonly kind: "uia";
      readonly action: CuaUiaAction;
      readonly path: "uia";
      readonly note?: string;
    }
  | {
      /** UWP / WinUI3 / Win11 打包应用：先 UIA 窗口域 hit-test，无闪窗。 */
      readonly kind: "uia_hit_test";
      readonly path: "uia";
      readonly note: string;
    }
  | {
      readonly kind: "post_message";
      readonly path: "post_message";
      readonly message: CuaPostMessageKind;
      readonly specialCase?: "chromium_center_click";
      readonly note?: string;
    }
  | {
      readonly kind: "foreground_send_input";
      readonly path: "foreground_send_input";
      readonly keyboardDrainMs: number;
      readonly charIntervalMs: number;
      readonly longTextNoRestore: boolean;
      readonly note?: string;
    }
  | {
      readonly kind: "refused";
      readonly error: CuaError;
      readonly actionResult: CuaActionResult;
    }
  | {
      readonly kind: "background_unavailable";
      readonly backgroundUnavailable: CuaBackgroundUnavailable;
      readonly actionResult: CuaActionResult;
    };

const INTEGRITY_RANK: Record<CuaIntegrityLevel, number | undefined> = {
  untrusted: 0,
  low: 1,
  medium: 2,
  high: 3,
  system: 4,
  unknown: undefined,
};

/** UIPI 完整性预检：源完整性低于目标 → 不可达，直接 refused（不激活、不 SendInput）。 */
export function isUipiBlocked(
  sourceIntegrity: CuaIntegrityLevel,
  targetIntegrity: CuaIntegrityLevel,
): boolean {
  const source = INTEGRITY_RANK[sourceIntegrity];
  const target = INTEGRITY_RANK[targetIntegrity];
  if (source === undefined || target === undefined) return false;
  return source < target;
}

function buildRefused(
  error: CuaError,
  deliveryMode: CuaDeliveryMode = "background",
): Extract<CuaDeliveryPlan, { kind: "refused" }> {
  return {
    kind: "refused",
    error,
    actionResult: {
      status: "refused",
      deliveryMode,
      path: "none",
      possiblySent: false,
      error,
      escalated: false,
    },
  };
}

function buildBackgroundUnavailable(
  reason: string,
  hint: string,
  options: { nextCall?: string; canRequestForeground?: boolean } = {},
): Extract<CuaDeliveryPlan, { kind: "background_unavailable" }> {
  const backgroundUnavailable: CuaBackgroundUnavailable = {
    reason,
    hint,
    ...(options.nextCall ? { nextCall: options.nextCall } : {}),
    canRequestForeground: options.canRequestForeground ?? true,
  };
  return {
    kind: "background_unavailable",
    backgroundUnavailable,
    actionResult: {
      status: "refused",
      deliveryMode: "background",
      path: "none",
      possiblySent: false,
      backgroundUnavailable,
      error: {
        code: CUA_BACKGROUND_UNAVAILABLE_ERROR_CODE,
        message: `background delivery unavailable: ${reason}`,
      },
      escalated: false,
    },
  };
}

function isElementActionStep(
  step: CuaWindowStep,
): step is CuaWindowStep & { kind: "invoke" | "toggle" | "select" | "expand" | "set_value" } {
  return (
    step.kind === "invoke" ||
    step.kind === "toggle" ||
    step.kind === "select" ||
    step.kind === "expand" ||
    step.kind === "set_value"
  );
}

function isKeyboardStep(step: CuaWindowStep): boolean {
  return step.kind === "press" || step.kind === "hotkey" || step.kind === "key";
}

function isTextStep(step: CuaWindowStep): boolean {
  return step.kind === "type" || step.kind === "set_value";
}

function isClickStep(step: CuaWindowStep): boolean {
  return (
    step.kind === "click" ||
    step.kind === "right_click" ||
    step.kind === "middle_click" ||
    step.kind === "double_click" ||
    step.kind === "hover"
  );
}

function planForeground(
  step: CuaWindowStep,
  context: CuaDeliveryContext,
): CuaDeliveryPlan {
  if (!context.foregroundGrant) {
    return buildRefused(
      {
        code: CUA_FOREGROUND_GRANT_REQUIRED_ERROR_CODE,
        message: "foreground delivery requires a foregroundGrantId bound to taskId and step",
      },
      "foreground",
    );
  }
  const text = step.text ?? "";
  return {
    kind: "foreground_send_input",
    path: "foreground_send_input",
    keyboardDrainMs: FOREGROUND_KEYBOARD_DRAIN_MS,
    charIntervalMs: FOREGROUND_TEXT_CHAR_INTERVAL_MS,
    longTextNoRestore: isLongTextWithoutRestore(text),
    note: "精确 HWND gate → SetForegroundWindow(target) → SendInput → 条件恢复原前台窗口",
  };
}

function planUiaElementAction(
  step: CuaWindowStep & { kind: "invoke" | "toggle" | "select" | "expand" | "set_value" },
  context: CuaDeliveryContext,
): CuaDeliveryPlan {
  const element = context.element;
  const framework = element?.framework ?? context.framework;
  if (framework === "canvas" || framework === "terminal") {
    return buildBackgroundUnavailable(
      "no_uia_peer",
      `${framework} 没有可用 UIA peer，后台语义动作不可达`,
      { nextCall: "request_foreground_grant" },
    );
  }
  if (element?.hasUiaPeer === false) {
    return buildBackgroundUnavailable("no_uia_peer", "元素没有 UIA peer，不能使用元素语义动作", {
      nextCall: "request_foreground_grant",
    });
  }
  switch (step.kind) {
    case "invoke":
      return element?.supportsInvoke === false
        ? buildBackgroundUnavailable("uia_action_unavailable", "元素未声明 Invoke action")
        : { kind: "uia", action: "invoke", path: "uia" };
    case "toggle":
      return element?.supportsToggle === false
        ? buildBackgroundUnavailable("uia_action_unavailable", "元素未声明 Toggle action")
        : { kind: "uia", action: "toggle", path: "uia" };
    case "select":
      return element?.supportsSelectionItem === false
        ? buildBackgroundUnavailable("uia_action_unavailable", "元素未声明 SelectionItem.Select action")
        : { kind: "uia", action: "select", path: "uia" };
    case "expand":
      return element?.supportsExpandCollapse === false
        ? buildBackgroundUnavailable("uia_action_unavailable", "元素未声明 ExpandCollapse.Expand action")
        : { kind: "uia", action: "expand", path: "uia" };
    case "set_value":
      if (element?.supportsValuePattern !== false && element?.supportsTextPattern !== false) {
        return { kind: "uia", action: "set_value", path: "uia" };
      }
      // 仅 VCL 文本可经 WM_CHAR 后台送达；其余框架文本后台不可达。
      if (framework === "vcl") {
        return {
          kind: "post_message",
          path: "post_message",
          message: "WM_CHAR",
          note: "VCL 键盘事件会丢，WM_CHAR 文本可用",
        };
      }
      if (framework === "wpf" || framework === "chromium" || framework === "winforms") {
        return buildBackgroundUnavailable(
          `${framework}_text_background_unsupported`,
          `${framework} 文本输入后台必丢，不自动升级前台`,
          { nextCall: "request_foreground_grant" },
        );
      }
      return buildBackgroundUnavailable("uia_action_unavailable", "元素未声明 ValuePattern/TextPattern", {
        nextCall: "request_foreground_grant",
      });
  }
}

function planBackgroundCoordinateOrText(
  step: CuaWindowStep,
  context: CuaDeliveryContext,
): CuaDeliveryPlan {
  const framework = context.element?.framework ?? context.framework;
  const occluded = context.occluded === true;

  // Chromium 普通左键元素中心 PostMessage 特例：直接宿主后台 + 遮挡可达；UIA 成功不采信。
  if (
    framework === "chromium" &&
    (step.kind === "click" || step.kind === "double_click") &&
    context.element?.isChromiumCenterLeftClick !== false
  ) {
    return {
      kind: "post_message",
      path: "post_message",
      message: "WM_LBUTTONDOWN",
      specialCase: "chromium_center_click",
      note: "Chromium 元素中心普通左键 PostMessage 特例（遮挡可达；UIA 成功不采信，异步自激活残差记录）",
    };
  }

  if (framework === "chromium") {
    return buildBackgroundUnavailable(
      "chromium_background_unsupported",
      "Chromium 坐标/键盘/滚轮/文本后台必丢，不自动升级前台",
      { nextCall: "request_foreground_grant" },
    );
  }
  if (framework === "gtk") {
    return buildBackgroundUnavailable(
      "gtk_click_conservative",
      "GTK 点击后台不可靠，保守回报而非自动升级前台",
      { nextCall: "request_foreground_grant" },
    );
  }
  if (framework === "winforms") {
    if (step.kind === "drag" && context.element?.isTrackBar === true) {
      return buildBackgroundUnavailable(
        "winforms_trackbar_drag",
        "WinForms TrackBar 拖拽控件级丢弃，后台不可达",
        { nextCall: "request_foreground_grant" },
      );
    }
    if (isKeyboardStep(step) || isTextStep(step) || step.kind === "drag") {
      return buildBackgroundUnavailable(
        "winforms_background_unsupported",
        "WinForms 键盘/文本/拖拽后台必丢",
        { nextCall: "request_foreground_grant" },
      );
    }
  }
  if (framework === "wpf" || framework === "winui3" || framework === "uwp") {
    if (step.kind === "scroll") {
      if (framework === "wpf" && context.isRootWindow !== false) {
        return {
          kind: "post_message",
          path: "post_message",
          message: "WM_VSCROLL",
          note: "仅 WPF 根窗 WM_VSCROLL/WM_HSCROLL SB 码族可达",
        };
      }
      if (framework === "winui3" && context.isRootWindow !== false) {
        return {
          kind: "post_message",
          path: "post_message",
          message: "WM_VSCROLL",
          note: "仅 WinUI3 根窗 WM_VSCROLL/WM_HSCROLL SB 码族可达",
        };
      }
      return buildBackgroundUnavailable(
        "scroll_requires_root_window",
        "滚动仅 WPF/WinUI3 根窗 WM_VSCROLL/WM_HSCROLL SB 码族可达",
        { nextCall: "request_foreground_grant" },
      );
    }
    if (step.kind === "drag" || isKeyboardStep(step) || isTextStep(step)) {
      return buildBackgroundUnavailable(
        "wpf_background_unsupported",
        `${framework} 拖拽/键盘/文本后台必丢`,
        { nextCall: "request_foreground_grant" },
      );
    }
  }
  if (framework === "vcl") {
    if (isKeyboardStep(step)) {
      return buildBackgroundUnavailable(
        "vcl_keyboard_dropped",
        "VCL 键盘事件后台会丢；文本可改用 WM_CHAR",
        { nextCall: "request_foreground_grant" },
      );
    }
    if (step.kind === "type" || step.kind === "set_value") {
      return {
        kind: "post_message",
        path: "post_message",
        message: "WM_CHAR",
        note: "VCL 键盘丢但 WM_CHAR 文本可用",
      };
    }
  }
  if (framework === "canvas" || framework === "terminal") {
    if (context.element?.isWin32ChildWindow === true) {
      if (occluded) {
        return buildBackgroundUnavailable("occluded", "目标点被遮挡，后台坐标注入不可达", {
          nextCall: "request_foreground_grant",
        });
      }
      return { kind: "post_message", path: "post_message", message: "WM_LBUTTONDOWN" };
    }
    return buildBackgroundUnavailable(
      "no_uia_peer",
      `${framework} 没有 UIA peer，后台坐标注入不可达`,
      { nextCall: "request_foreground_grant" },
    );
  }
  if (step.kind === "scroll" && framework !== "wpf" && framework !== "winui3") {
    return buildBackgroundUnavailable(
      "wheel_post_message_unavailable",
      "滚轮 PostMessage 全败；仅 WPF/WinUI3 根窗可用 WM_VSCROLL/WM_HSCROLL",
      { nextCall: "request_foreground_grant" },
    );
  }
  if (isClickStep(step) && (framework === "uwp" || framework === "winui3")) {
    if (occluded) {
      return buildBackgroundUnavailable("occluded", "目标点被遮挡", {
        nextCall: "request_foreground_grant",
      });
    }
    return {
      kind: "uia_hit_test",
      path: "uia",
      note: "UWP/WinUI3/Win11 打包应用先 UIA 窗口域 hit-test（无闪窗）",
    };
  }
  if (occluded) {
    return buildBackgroundUnavailable("occluded", "目标点被其他窗口遮挡，后台注入不可达", {
      nextCall: "request_foreground_grant",
    });
  }
  if (step.kind === "type" || step.kind === "set_value") {
    if (framework === "win32" || framework === "unknown") {
      return {
        kind: "post_message",
        path: "post_message",
        message: "WM_CHAR",
        note: "Win32 子窗口 WM_CHAR 文本",
      };
    }
  }
  if (step.kind === "drag") {
    return {
      kind: "post_message",
      path: "post_message",
      message: "WM_MOUSEMOVE",
      note: `drag 35ms 驻留/${CUA_DRAG_STEPS} 步/${CUA_DRAG_STEP_INTERVAL_MS}ms 节拍`,
    };
  }
  if (isKeyboardStep(step)) {
    return {
      kind: "post_message",
      path: "post_message",
      message: "WM_CHAR",
      note: "Win32 子窗口键盘消息",
    };
  }
  if (isClickStep(step) || step.kind === "open_url" || step.kind === "launch_app") {
    return { kind: "post_message", path: "post_message", message: "WM_LBUTTONDOWN" };
  }
  return { kind: "post_message", path: "post_message", message: "WM_LBUTTONDOWN" };
}

/**
 * 单步派发规划：
 * 1. UIPI 预检优先（不可达直接 refused，不激活不 SendInput）；
 * 2. 显式 foreground 模式必须带已校验的 foregroundGrant，返回 SendInput 计划；
 * 3. 默认 background 模式：UIA 语义通道 → 坐标 UIA hit-test → 未遮挡 PostMessage；
 *    遇已知后台必丢路径返回 background_unavailable + { reason, hint, next_call, can_request_foreground }，
 *    绝不自动升级前台（escalated=false）。
 */
export function planWindowStepDelivery(
  step: CuaWindowStep,
  context: CuaDeliveryContext,
): CuaDeliveryPlan {
  const requestedMode: CuaDeliveryMode = step.deliveryMode ?? context.requestedMode;
  if (isUipiBlocked(context.sourceIntegrity, context.targetIntegrity)) {
    return buildRefused(
      {
        code: CUA_UIPI_REFUSED_ERROR_CODE,
        message: `UIPI blocked: source ${context.sourceIntegrity} cannot reach target ${context.targetIntegrity}`,
      },
      requestedMode,
    );
  }
  if (requestedMode === "foreground") {
    return planForeground(step, context);
  }
  if (context.focusShieldActive === true) {
    return buildBackgroundUnavailable(
      "focus_shield_active",
      "XAML/Chromium 焦点自抢 shield 激活中（single-flight，不重放）",
      { nextCall: "wait_for_shield_generation" },
    );
  }
  if (step.kind === "wait" || step.kind === "say" || step.kind === "noop") {
    return { kind: "post_message", path: "post_message", message: "WM_LBUTTONDOWN", note: "no-op" };
  }
  if (isElementActionStep(step) && step.elementToken) {
    return planUiaElementAction(step, context);
  }
  return planBackgroundCoordinateOrText(step, context);
}

/** 供调用方构造带前台授权的 context；授权由 CuaForegroundGrantController 校验后传入。 */
export function describeDeliveryPathForPlan(plan: CuaDeliveryPlan): CuaDeliveryPath {
  switch (plan.kind) {
    case "uia":
    case "uia_hit_test":
      return "uia";
    case "post_message":
      return "post_message";
    case "foreground_send_input":
      return "foreground_send_input";
    case "refused":
    case "background_unavailable":
      return "none";
  }
}
