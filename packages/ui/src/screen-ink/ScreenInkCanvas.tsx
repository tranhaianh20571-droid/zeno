/* eslint-disable max-lines -- 单屏画笔画布集中管理指针手势、撤销栈、快捷键与调色浮窗；保持在独占文件内。 */
/**
 * 独立单屏画笔纯 UI 组件（2026-12-28：与 MiniSkydive 彻底解耦）。
 * 不依赖 overlay 窗口、平台 API 或桌面控制服务；发送固定 target="current-chat"，只回调 onSend(payload)。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ArrowUp, AudioLines, GripVertical } from "lucide-react";
import { Button } from "../components/ui/button.js";
import {
  CUA_SHORTCUT_DEFAULTS,
  SCREEN_INK_DOUBLE_ESC_MS,
  resolveCuaClearKeyMatch,
} from "@zcode/shared";
import { useOptionalPlatform } from "../hooks/usePlatform.js";
import { cn } from "../components/lib/utils.js";
import {
  buildScreenAnnotationBlock,
  buildScreenInkPayload,
  SCREEN_INK_LEGEND_MAX_LENGTH,
} from "./annotation.js";
import { computeCompositeSize, type CompositeSize } from "./composite.js";
import {
  DEFAULT_ERASER_RADIUS,
  distance,
  eraseByGesture,
  outlineToSvgPath,
  strokeOutlineForStroke,
} from "./geometry.js";
import {
  estimateTextWidth,
  labelLayout,
  MAX_LABEL_MAX_TEXT_WIDTH,
  MIN_LABEL_MAX_TEXT_WIDTH,
} from "./labelLayout.js";
import { InkCanvasLayer } from "./InkCanvasLayer.js";
import { InkLabelInput } from "./InkLabelInput.js";
import {
  InkPalette,
  resolveInkPaletteLabels,
  type InkPaletteLabels,
  type InkPaletteLabelsInput,
} from "./InkPalette.js";
import { InkToolbar } from "./InkToolbar.js";
import {
  addLabel,
  addStroke,
  clearInk,
  commitItems,
  createInkDocument,
  deleteLabel,
  moveLabelLive,
  redoInk,
  replaceItemsTransient,
  resizeLabelLive,
  undoInk,
  updateLabelText,
} from "./model.js";
import { type InkColorId, type InkWidthId } from "./palette.js";
import {
  closePalette,
  createScreenInkPaletteState,
  resolveToolbarArrowDirection,
  selectInkColor,
  selectInkTool,
  selectInkWidth,
  selectQuickColorSlot,
  setInkBrushWidthPx,
  setInkHighlighter,
  stepInkToolbarTool,
  togglePaletteAt,
  updateQuickColorSlot,
  type InkToolbarTool,
  type ScreenInkPaletteState,
} from "./paletteState.js";
import {
  isInkStroke,
  type InkDocument,
  type InkLabel,
  type InkPoint,
  type InkStroke,
  type Point,
  type Size,
} from "./types.js";

/** 独立单屏画笔入口来源（保留 correction-bar 字面量兼容已有调用方与测试）。 */
export type ScreenInkEntrySource = "alt-d" | "correction-bar";
/** 独立单屏画笔发送目标（与旧 CUA 解耦后恒发给 current-chat）。 */
export type ScreenInkSendTarget = "current-chat";
/** 连按两下 Enter 发送判定窗口（ms）。 */
export const SCREEN_INK_DOUBLE_ENTER_MS = 400;

export interface ScreenInkCanvasLabels extends InkPaletteLabels {
  inputPlaceholder: string;
  deleteLabel: string;
  send: string;
  close: string;
  instructionPlaceholder: string;
  toolbarAriaLabel: string;
}

export type ScreenInkCanvasLabelsInput = InkPaletteLabelsInput &
  Partial<
    Pick<
      ScreenInkCanvasLabels,
      | "inputPlaceholder"
      | "deleteLabel"
      | "send"
      | "close"
      | "instructionPlaceholder"
      | "toolbarAriaLabel"
    >
  >;

export const DEFAULT_SCREEN_INK_CANVAS_LABELS: ScreenInkCanvasLabels = {
  ...resolveInkPaletteLabels(),
  inputPlaceholder: "输入旁注，回车固定",
  deleteLabel: "删除标签",
  send: "发送",
  close: "关闭画笔",
  instructionPlaceholder: "补充指令（可选）",
  toolbarAriaLabel: "单屏画笔工具条",
};

export function resolveScreenInkCanvasLabels(
  labels?: ScreenInkCanvasLabelsInput,
): ScreenInkCanvasLabels {
  return {
    ...resolveInkPaletteLabels(labels),
    inputPlaceholder: labels?.inputPlaceholder ?? DEFAULT_SCREEN_INK_CANVAS_LABELS.inputPlaceholder,
    deleteLabel: labels?.deleteLabel ?? DEFAULT_SCREEN_INK_CANVAS_LABELS.deleteLabel,
    send: labels?.send ?? DEFAULT_SCREEN_INK_CANVAS_LABELS.send,
    close: labels?.close ?? DEFAULT_SCREEN_INK_CANVAS_LABELS.close,
    instructionPlaceholder:
      labels?.instructionPlaceholder ?? DEFAULT_SCREEN_INK_CANVAS_LABELS.instructionPlaceholder,
    toolbarAriaLabel: labels?.toolbarAriaLabel ?? DEFAULT_SCREEN_INK_CANVAS_LABELS.toolbarAriaLabel,
  };
}

export interface ScreenInkSendPayload {
  /** 最终发送目标：current-chat 发给 ZCode 当前会话；correct-cua-task 走 CuaSteerService / steerWorker */
  target: ScreenInkSendTarget;
  /** 完整模型载荷：`[Image: ...]` + `<screen_annotation>` + 用户指令 */
  payloadText: string;
  /** 仅 `<screen_annotation>...</screen_annotation>` 块 */
  annotationBlock: string;
  instruction: string;
  document: InkDocument;
  compositeSize: CompositeSize;
  /** target=correct-cua-task 时对应的 CuaTask id；发给当前对话时为 null */
  cuaTaskId: string | null;
  /** 规范化后的图例约定（trim 后 ≤500 字）；未配置时为 null */
  legend: string | null;
}

export interface ScreenInkLiveFrameRequest {
  inkRevision: number;
  hasInkContent?: boolean;
  /** 最新墨迹与旁注文档快照 */
  document: InkDocument;
  /** 最新 `<screen_annotation>` 结构化旁注文本 */
  annotationBlock: string;
  /** 逻辑屏幕尺寸 */
  screen: Size;
  /** 轻量实时采样目标尺寸 */
  sampleSize: CompositeSize;
  /** 规范化后的图例约定；未配置时为 null */
  legend: string | null;
}

export interface ScreenInkCanvasProps {
  /** 逻辑屏幕尺寸（与截屏底图同坐标空间），同时用于合图尺寸计算与 <screen_annotation> 头 */
  screen: Size;
  /** 设置项 cuaInkBrushColor（hex 或颜色 id） */
  defaultColor?: string;
  /** 设置项 cuaInkQuickColors（4 个快捷色 hex） */
  quickColors?: readonly string[];
  /** 4 个快捷色变化时通知宿主持久化 */
  onQuickColorsChange?: (colors: string[]) => void;
  /** 设置项 cuaInkBrushWidth（1–32px） */
  defaultWidth?: number;
  /** 连续粗细变化回调（宿主持久化） */
  onWidthChange?: (widthPx: number) => void;
  /** 设置项 cuaInkLegend（≤500 字；空串不输出） */
  legend?: string | null;
  /** 发送成功后是否自动清空当前画布墨迹、旁注与指令文本（默认 false 保持旧调用兼容，宿主按设置显式传入） */
  autoClearOnSend?: boolean;
  /** 正在运行的 CUA 任务；null 表示无 CUA 运行时（目标胶囊隐藏） */
  cuaTask?: { taskId: string; appName: string } | null;
  /** 入口来源：浮条/小浮窗纠偏 → 默认纠偏任务；Alt+D → 默认当前对话 */
  entrySource: ScreenInkEntrySource;
  /** 是否处于桌面语音指挥活跃态；与 correction-bar 共同作为实时喂帧开关条件 */
  desktopVoiceActive?: boolean;
  /** CUA 总开关：true 时底部目标切换按钮常显且默认「桌面执行」；缺省退化为是否存在活跃任务 */
  cuaEnabled?: boolean;
  /** 语音转写实时字幕（显示在底部胶囊正上方，录音停止传 null 隐藏） */
  caption?: string | null;
  /** 调色面板开关快捷键（来自 cuaShortcuts.inkPalette，默认 "B"） */
  paletteShortcut?: string;
  /** 画布清空全部笔迹快捷键（来自 cuaShortcuts.inkClear，默认 "F7"） */
  clearShortcut?: string;
  /** 打开时的初始鼠标穿透态（主窗在后台/最小化/被遮挡时为 true）。 */
  initialMousePassThrough?: boolean;
  /** 每次打开递增序号，复用隐藏窗口时据此重置初始模式。 */
  openSequence?: number;
  /** 抓干净底图前隐藏工具条/调色面板/发送栏（墨迹与标签由 Canvas 合成） */
  chromeHidden?: boolean;
  labels?: ScreenInkCanvasLabelsInput;
  /** 点击发送（或未提供 onStage 时的 Enter 直接发送）；返回 false 表示发送失败，不切换状态/不清屏 */
  onSend?: (payload: ScreenInkSendPayload) => boolean | void | Promise<boolean | void>;
  /** 单按 Enter：暂存当前屏幕标注到主窗与小浮屏共享输入框（不清空画笔）。 */
  onStage?: (
    payload: ScreenInkSendPayload,
    meta: { commandId: string; signature: string },
  ) => boolean | Promise<boolean>;
  /** 连按两下 Enter 或点击发送按钮：触发发出共享暂存草稿中的全部条目。 */
  onRequestSendStaged?: () => boolean | Promise<boolean>;
  /** 自动清屏成功后同步清理宿主维护的旁注字幕。 */
  onAutoClear?: () => void;
  /**
   * 实时喂帧回调：仅在 correction-bar 或桌面语音指挥态下，pointerup / 旁注气泡确认后
   * 300ms 防抖触发轻量采样；普通 Alt+D 静态提问态 0 触发。
   */
  onRequestLiveFrame?: (request: ScreenInkLiveFrameRequest) => void | Promise<void>;
  /** Esc 清空并关闭画布；工具栏关闭按钮也调用 */
  onClose?: () => void;
  /** 文档变化通知（用于父层在 chromeHidden 期间读取或持久化） */
  onDocumentChange?: (document: InkDocument) => void;
  /** 外部写入发送栏指令（如画笔内语音转写结果）；nonce 变化时覆盖一次指令草稿 */
  externalInstruction?: { text: string; nonce: number } | null;
  /** 底部发送栏附加插槽（例如语音麦克风按钮，会随 chromeHidden 一并隐藏） */
  footerExtra?: React.ReactNode;
  /** 底部发送栏左侧前置插槽（例如目标会话上拉选择器，会随 chromeHidden 一并隐藏） */
  footerLeading?: React.ReactNode;
  /** 点击底栏「画笔纠偏」或切到桌面执行时回调（由画笔挂载层通知 Main 立即软暂停活跃 CuaTask） */
  onRequestCorrection?: () => void;
  className?: string;
  testId?: string;
}

type Gesture =
  | { kind: "stroke"; stroke: InkStroke; baseDoc: InkDocument }
  | {
      kind: "erase";
      baseDoc: InkDocument;
      points: Point[];
      wholeStroke: boolean;
      lastPoint: Point | null;
    }
  | { kind: "label-drag"; labelId: string; startDoc: InkDocument; offset: Point }
  | { kind: "toolbar-drag"; startToolbar: Point; offset: Point; restorePassThrough: boolean }
  | {
      kind: "instruction-drag";
      startRect: InstructionRect;
      offset: Point;
      restorePassThrough: boolean;
    }
  | {
      kind: "instruction-resize";
      corner: ResizeCorner;
      startRect: InstructionRect;
      startPoint: Point;
      restorePassThrough: boolean;
    }
  | {
      kind: "label-input-resize";
      corner: ResizeCorner;
      startRect: InstructionRect;
      startPoint: Point;
      target: "pending" | "editing";
    }
  | {
      kind: "label-resize";
      labelId: string;
      startDoc: InkDocument;
      startTextWidth: number;
      startPoint: Point;
    };

interface PendingLabel {
  x: number;
  y: number;
  text: string;
}

interface InstructionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type ResizeCorner = "nw" | "ne" | "sw" | "se";

function computeCornerRect(
  start: InstructionRect,
  corner: ResizeCorner,
  dx: number,
  dy: number,
  minW: number,
  maxW: number,
  minH: number,
  maxH: number,
): InstructionRect {
  const west = corner === "nw" || corner === "sw";
  const north = corner === "nw" || corner === "ne";
  const right = start.x + start.width;
  const bottom = start.y + start.height;
  let width = start.width + (west ? -dx : dx);
  let height = start.height + (north ? -dy : dy);
  width = Math.min(Math.max(minW, width), maxW);
  height = Math.min(Math.max(minH, height), maxH);
  const x = west ? right - width : start.x;
  const y = north ? bottom - height : start.y;
  return { x, y, width, height };
}

/** 把四角拉伸后的指令栏夹在视口内：旧实现只限制宽高，向下/向外拉伸会把栏拖出屏幕底边。 */
function clampRectToViewport(rect: InstructionRect, viewport: Size): InstructionRect {
  let x = rect.x;
  let y = rect.y;
  let width = rect.width;
  let height = rect.height;
  if (x < 0) {
    width += x;
    x = 0;
  }
  if (y < 0) {
    height += y;
    y = 0;
  }
  if (x + width > viewport.width) width = Math.max(0, viewport.width - x);
  if (y + height > viewport.height) height = Math.max(0, viewport.height - y);
  return { x, y, width, height };
}

function pointerToScreen(
  event: { clientX: number; clientY: number },
  element: HTMLElement | null,
  screen: Size,
): Point {
  const rect = element?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return { x: event.clientX, y: event.clientY };
  }
  // 逻辑画布宽高就是屏幕 DIP（与 viewport / screen 对齐）；rect 仅用来抵消 CSS 缩放倍率。
  return {
    x: ((event.clientX - rect.left) / rect.width) * screen.width,
    y: ((event.clientY - rect.top) / rect.height) * screen.height,
  };
}

function sampleSegment(from: Point, to: Point, stepPx: number): Point[] {
  const total = distance(from, to);
  const steps = Math.max(1, Math.ceil(total / Math.max(1, stepPx)));
  const points: Point[] = [];
  for (let index = 1; index <= steps; index += 1) {
    const ratio = index / steps;
    points.push({
      x: from.x + (to.x - from.x) * ratio,
      y: from.y + (to.y - from.y) * ratio,
    });
  }
  return points;
}

function pointWithPressure(point: Point, event: ReactPointerEvent<HTMLDivElement>): InkPoint {
  if (event.pointerType === "pen" && event.pressure > 0) {
    return { x: point.x, y: point.y, pressure: event.pressure };
  }
  return { x: point.x, y: point.y };
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
  );
}

export function ScreenInkCanvas({
  screen,
  defaultColor,
  quickColors,
  onQuickColorsChange,
  defaultWidth,
  onWidthChange,
  legend,
  autoClearOnSend = false,
  cuaTask: _cuaTask,
  entrySource: _entrySource,
  desktopVoiceActive: _desktopVoiceActive = false,
  cuaEnabled: _cuaEnabled,
  caption,
  paletteShortcut: _paletteShortcut,
  clearShortcut = CUA_SHORTCUT_DEFAULTS.inkClear,
  initialMousePassThrough = false,
  openSequence,
  chromeHidden = false,
  labels: labelsProp,
  onSend,
  onStage,
  onRequestSendStaged,
  onAutoClear,
  onRequestLiveFrame: _onRequestLiveFrame,
  onClose,
  onDocumentChange,
  externalInstruction,
  footerExtra,
  footerLeading,
  onRequestCorrection: _onRequestCorrection,
  className,
  testId,
}: ScreenInkCanvasProps) {
  const labels = useMemo(() => resolveScreenInkCanvasLabels(labelsProp), [labelsProp]);
  const platform = useOptionalPlatform();
  void _cuaTask;
  void _entrySource;
  void _desktopVoiceActive;
  void _cuaEnabled;
  void _onRequestLiveFrame;
  void _onRequestCorrection;
  void _paletteShortcut;

  // Windows 透明窗 / 合成指针事件下 setPointerCapture 可能抛 NotFoundError，
  // 不能让捕获失败中断 handlePointerDown（否则清屏、橡皮擦、标签拖动整条链路失效）。
  const trySetPointerCapture = (element: HTMLElement | null, pointerId: number) => {
    try {
      element?.setPointerCapture(pointerId);
    } catch {
      // 无活跃指针时退化为容器冒泡事件，不影响手势状态推进。
    }
  };

  const containerRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const lastPointerRef = useRef<Point>({ x: 0, y: 0 });
  const pendingSettledRef = useRef(false);
  const editingSettledRef = useRef(false);

  const [doc, setDoc] = useState<InkDocument>(() => createInkDocument());
  const latestDocRef = useRef(doc);
  latestDocRef.current = doc;
  const [inkRevision, setInkRevision] = useState(0);
  const inkRevisionRef = useRef(inkRevision);
  inkRevisionRef.current = inkRevision;
  const [palette, setPalette] = useState<ScreenInkPaletteState>(() =>
    createScreenInkPaletteState({ color: defaultColor, width: defaultWidth, quickColors }),
  );
  const paletteOpenRef = useRef(palette.open);
  paletteOpenRef.current = palette.open;
  const paletteToolRef = useRef(palette.tool);
  paletteToolRef.current = palette.tool;
  const [instruction, setInstruction] = useState("");
  const instructionRef = useRef(instruction);
  instructionRef.current = instruction;
  useEffect(() => {
    if (externalInstruction) setInstruction(externalInstruction.text);
  }, [externalInstruction]);
  const [draftStroke, setDraftStroke] = useState<InkStroke | null>(null);
  const [pendingLabel, setPendingLabel] = useState<PendingLabel | null>(null);
  const [editingLabelId, setEditingLabelId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [selectedLabelId, setSelectedLabelId] = useState<string | null>(null);
  const [toolbarPosition, setToolbarPosition] = useState<Point | null>(null);
  const [instructionRect, setInstructionRect] = useState<InstructionRect | null>(null);
  const [pendingLabelRect, setPendingLabelRect] = useState<InstructionRect | null>(null);
  const [editingLabelRect, setEditingLabelRect] = useState<InstructionRect | null>(null);
  const [mousePassThrough, setMousePassThrough] = useState(initialMousePassThrough);

  // 鼠标穿透（画笔期间点击屏幕）：穿透时鼠标移动事件经 forward 回来，精确落在工具栏矩形内或按 Esc 恢复画笔。
  const mousePassThroughRef = useRef(initialMousePassThrough);
  const lastMouseModeExitAtRef = useRef(0);
  const lastEnterAtRef = useRef(0);
  const delayedStageTimerRef = useRef<number | null>(null);
  const stagePassThroughTimerRef = useRef<number | null>(null);
  const stageTriggeredAtRef = useRef(0);
  const inFlightStageRef = useRef<Promise<boolean> | null>(null);
  const inFlightSendRef = useRef(false);
  const autoClearOnSendRef = useRef(autoClearOnSend);
  autoClearOnSendRef.current = autoClearOnSend;
  const lastStagedSignatureRef = useRef<string | null>(null);
  const hasStagedAnyRef = useRef(false);

  const setPassThrough = useCallback(
    (next: boolean) => {
      if (mousePassThroughRef.current && !next) lastMouseModeExitAtRef.current = Date.now();
      mousePassThroughRef.current = next;
      setMousePassThrough(next);
      void platform?.setScreenInkMousePassThrough?.(next)?.catch?.(() => undefined);
    },
    [platform],
  );

  const clearStagePassThroughTimer = useCallback(() => {
    if (stagePassThroughTimerRef.current !== null) {
      window.clearTimeout(stagePassThroughTimerRef.current);
      stagePassThroughTimerRef.current = null;
    }
  }, []);

  const wasMousePassThroughRef = useRef(false);
  useEffect(() => {
    if (wasMousePassThroughRef.current && !mousePassThrough) {
      lastMouseModeExitAtRef.current = Date.now();
    }
    wasMousePassThroughRef.current = mousePassThrough;
  }, [mousePassThrough]);

  // 鼠标穿透状态与 Main 同步：按 Esc（即使焦点在底下应用）或 Main 侧复位时，由 Main 主动推送回画笔窗口。
  const stepToolbarTool = useCallback(
    (direction: "prev" | "next") => {
      clearStagePassThroughTimer();
      const current: InkToolbarTool = mousePassThroughRef.current
        ? "mouse"
        : paletteToolRef.current;
      const next = stepInkToolbarTool(current, direction);
      if (next === "mouse") {
        setPassThrough(true);
        return;
      }
      if (mousePassThroughRef.current) setPassThrough(false);
      paletteToolRef.current = next;
      setPalette((previous) => selectInkTool(previous, next));
    },
    [clearStagePassThroughTimer, setPassThrough],
  );

  // 每次打开（含 3 分钟空闲复用）按前后台判定重置默认工具：后台→鼠标穿透态，前台→画笔态。
  const lastOpenSequenceRef = useRef<number | undefined>(openSequence);
  useEffect(() => {
    if (openSequence === undefined || openSequence === lastOpenSequenceRef.current) return;
    lastOpenSequenceRef.current = openSequence;
    lastEnterAtRef.current = 0;
    lastStagedSignatureRef.current = null;
    hasStagedAnyRef.current = false;
    if (delayedStageTimerRef.current !== null) {
      window.clearTimeout(delayedStageTimerRef.current);
      delayedStageTimerRef.current = null;
    }
    if (stagePassThroughTimerRef.current !== null) {
      window.clearTimeout(stagePassThroughTimerRef.current);
      stagePassThroughTimerRef.current = null;
    }
    clearStagePassThroughTimer();
    if (initialMousePassThrough) {
      setPassThrough(true);
    } else {
      setPassThrough(false);
      paletteToolRef.current = "pen";
      setPalette((previous) => selectInkTool(previous, "pen"));
    }
  }, [clearStagePassThroughTimer, initialMousePassThrough, openSequence, setPassThrough]);

  useEffect(() => {
    return () => {
      if (delayedStageTimerRef.current !== null) {
        window.clearTimeout(delayedStageTimerRef.current);
        delayedStageTimerRef.current = null;
      }
      if (stagePassThroughTimerRef.current !== null) {
        window.clearTimeout(stagePassThroughTimerRef.current);
        stagePassThroughTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const bridge =
      typeof window !== "undefined"
        ? (
            window as unknown as {
              zcodeScreenInkOverlay?: {
                onMouseModeChanged?: (cb: (p: { active: boolean }) => void) => () => void;
                onStepTool?: (cb: (p: { direction: "prev" | "next" }) => void) => () => void;
              };
            }
          ).zcodeScreenInkOverlay
        : undefined;
    const unsubMouse = bridge?.onMouseModeChanged?.((payload) => {
      if (mousePassThroughRef.current !== payload.active) {
        // 同步写冷却时间戳：Main 全局 Esc 与窗口内 keydown 同拍到达，
        // 必须在 ref 翻转的同时打点，不能等 useEffect（异步会导致同一次 Esc 把关画布也执行了）。
        lastMouseModeExitAtRef.current = Date.now();
        mousePassThroughRef.current = payload.active;
        setMousePassThrough(payload.active);
      }
    });
    const unsubStep = bridge?.onStepTool?.((payload) => {
      stepToolbarTool(payload.direction);
    });
    return () => {
      unsubMouse?.();
      unsubStep?.();
    };
  }, [stepToolbarTool]);

  // 把可见 UI 矩形（CSS 逻辑坐标，与 Main 的 DIP 光标坐标一致）上报给 Main 做穿透态命中轮询。
  // 这样鼠标移回工具栏/底部输入栏/调色板/标签时，Main 原生恢复鼠标事件，用户点击按钮不依赖 Chromium forward。
  useEffect(() => {
    if (!mousePassThrough || chromeHidden) return;
    const report = () => {
      const container = containerRef.current;
      const els = container
        ? Array.from(container.querySelectorAll('[data-ink-chrome="true"]'))
        : [];
      const rects = els.map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      });
      void platform?.setScreenInkMouseChromeRegions?.(rects)?.catch?.(() => undefined);
    };
    report();
    const timer = setInterval(report, 250);
    return () => {
      clearInterval(timer);
    };
  }, [chromeHidden, doc.items.length, mousePassThrough, platform]);

  // 画布坐标始终按「窗口实际 CSS 像素尺寸」绘制，pointerToScreen 把 DOM clientX/Y 映射到该逻辑空间；
  // 若传入的 screen（主屏 DIP）与窗口视口不一致（如 per-host zoom 残留），也不会出现坐标错位。
  const viewportRef = useRef<Size>({ width: screen.width, height: screen.height });
  const [viewportSize, setViewportSize] = useState<Size>({
    width: screen.width,
    height: screen.height,
  });
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth || screen.width;
      const height = el.clientHeight || screen.height;
      if (width > 0 && height > 0) {
        viewportRef.current = { width, height };
        setViewportSize((prev) =>
          prev.width === width && prev.height === height ? prev : { width, height },
        );
      }
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [screen.height, screen.width]);

  // 逻辑屏幕坐标（screenDip）→ 当前 HTML 视口的 CSS 像素坐标：
  // 当透明窗口存在非 1 的 zoomFactor（继承宿主缩放）时，逻辑宽高与 innerWidth 不同，
  // 直接把逻辑 x/y 赋给 HTML input 的 left/top 会让输入框飞出屏幕，这里统一按比例换算。
  const toCssPoint = useCallback(
    (point: Point): Point => ({
      x: (point.x / Math.max(1, screen.width)) * viewportSize.width,
      y: (point.y / Math.max(1, screen.height)) * viewportSize.height,
    }),
    [screen.height, screen.width, viewportSize.height, viewportSize.width],
  );

  useEffect(() => {
    onDocumentChange?.(doc);
  }, [doc, onDocumentChange]);

  const renderedStrokes = useMemo(
    () =>
      doc.items
        .filter(isInkStroke)
        .map((stroke) => ({
          stroke,
          path: outlineToSvgPath(strokeOutlineForStroke(stroke)),
        }))
        .filter((entry) => entry.path.length > 0),
    [doc.items],
  );
  const draftPath = useMemo(
    () => (draftStroke ? outlineToSvgPath(strokeOutlineForStroke(draftStroke)) : ""),
    [draftStroke],
  );
  const editingLabel = useMemo(
    () =>
      editingLabelId
        ? (doc.items.find(
            (item): item is InkLabel => item.kind === "label" && item.id === editingLabelId,
          ) ?? null)
        : null,
    [doc.items, editingLabelId],
  );

  const commitPendingLabel = () => {
    if (!pendingLabel || pendingSettledRef.current) return;
    pendingSettledRef.current = true;
    const text = pendingLabel.text.trim();
    if (text) {
      const { x, y } = pendingLabel;
      const color = palette.color;
      const colorHex = palette.activeColorHex;
      setDoc((previous) => addLabel(previous, { x, y, text, color, colorHex, screen }));
      setInkRevision((prev) => prev + 1);
    }
    setPendingLabel(null);
  };

  const cancelPendingLabel = () => {
    pendingSettledRef.current = true;
    setPendingLabel(null);
  };

  const commitEditingLabel = () => {
    if (!editingLabelId || editingSettledRef.current) return;
    editingSettledRef.current = true;
    const text = editingText.trim();
    if (text) {
      const id = editingLabelId;
      setDoc((previous) => updateLabelText(previous, id, text));
      setInkRevision((prev) => prev + 1);
    }
    setEditingLabelId(null);
    setEditingText("");
  };

  const cancelEditingLabel = () => {
    editingSettledRef.current = true;
    setEditingLabelId(null);
    setEditingText("");
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    clearStagePassThroughTimer();
    if (event.button !== 0) return;
    // Bug 根因：原判断只用 `target instanceof HTMLElement`，但工具栏按钮内的图标 <svg>/<path>
    // 属于 SVGElement，绕过该判断让画布抢走指针捕获并开始落笔/弹标签输入框，导致按钮收不到 click。
    // 修复：用 target !== currentTarget 覆盖一切子节点（含 SVG），并兜底放行已明确拦截的交互控件。
    if (event.target !== event.currentTarget || mousePassThroughRef.current) {
      return;
    }
    if (paletteOpenRef.current) {
      setPalette((previous) => closePalette(previous));
    }
    const container = containerRef.current;
    const point = pointerToScreen(event, container, screen);
    // 若已有未回车的标签输入框：点击画布其它位置直接在新位置重新开启（并保存非空旧草稿），不再静默忽略。
    if (pendingLabel || editingLabelId) {
      if (palette.tool !== "label" && palette.tool !== "pen") return;
      if (pendingLabel && pendingLabel.text.trim()) {
        commitPendingLabel();
      } else {
        pendingSettledRef.current = true;
        setPendingLabel(null);
      }
      if (editingLabelId) commitEditingLabel();
      if (palette.tool === "label") {
        pendingSettledRef.current = false;
        setPendingLabel({ x: point.x, y: point.y, text: "" });
        setPendingLabelRect(null);
        setSelectedLabelId(null);
        return;
      }
    }
    lastPointerRef.current = point;
    trySetPointerCapture(container, event.pointerId);
    if (palette.tool === "pen") {
      const stroke: InkStroke = {
        id: "draft",
        kind: "stroke",
        colorId: palette.color,
        color: palette.activeColorHex,
        widthId: palette.width,
        size: palette.widthPx,
        opacity: palette.highlighter ? 0.35 : 1,
        highlighter: palette.highlighter,
        points: [pointWithPressure(point, event)],
      };
      gestureRef.current = { kind: "stroke", stroke, baseDoc: doc };
      setDraftStroke(stroke);
      setSelectedLabelId(null);
      return;
    }
    if (palette.tool === "label") {
      pendingSettledRef.current = false;
      setPendingLabel({ x: point.x, y: point.y, text: "" });
      setPendingLabelRect(null);
      setSelectedLabelId(null);
      return;
    }
    gestureRef.current = {
      kind: "erase",
      baseDoc: doc,
      points: [point],
      wholeStroke: event.shiftKey,
      lastPoint: point,
    };
    setSelectedLabelId(null);
    if (!event.shiftKey) {
      const first = eraseByGesture(doc.items, [point], DEFAULT_ERASER_RADIUS);
      if (first.removedIds.length > 0 || first.changedIds.length > 0) {
        setDoc(replaceItemsTransient(doc, first.items));
      }
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    // 穿透态下用工具栏精确 DOM 矩形判断是否移回工具栏（不放大热区，防止在屏幕上方误退出穿透）。
    if (mousePassThroughRef.current) return;
    const point = pointerToScreen(event, containerRef.current, screen);
    lastPointerRef.current = point;
    const gesture = gestureRef.current;
    if (!gesture) return;
    if (gesture.kind === "stroke") {
      const last = gesture.stroke.points.at(-1);
      if (last && distance(last, point) < 0.5) return;
      const nextStroke: InkStroke = {
        ...gesture.stroke,
        points: [...gesture.stroke.points, pointWithPressure(point, event)],
      };
      gesture.stroke = nextStroke;
      setDraftStroke(nextStroke);
      return;
    }
    if (gesture.kind === "erase") {
      const last = gesture.lastPoint;
      if (last && distance(last, point) < 2) return;
      // 以鼠标移动线段插值采样，避免快速划过时中间漏擦
      const segment = sampleSegment(last ?? point, point, 4);
      gesture.points.push(...segment);
      gesture.lastPoint = point;
      const result = eraseByGesture(
        gesture.baseDoc.items,
        gesture.points,
        DEFAULT_ERASER_RADIUS,
        undefined,
        gesture.wholeStroke,
      );
      if (result.removedIds.length > 0 || result.changedIds.length > 0) {
        setDoc(replaceItemsTransient(gesture.baseDoc, result.items));
      }
      return;
    }
    if (gesture.kind === "toolbar-drag") {
      const cssPoint = toCssPoint(point);
      const nextX = cssPoint.x - gesture.offset.x;
      const nextY = cssPoint.y - gesture.offset.y;
      const viewport = viewportRef.current;
      const maxX = Math.max(0, viewport.width - 320);
      const maxY = Math.max(0, viewport.height - 52);
      setToolbarPosition({
        x: Math.min(Math.max(0, nextX), maxX),
        y: Math.min(Math.max(0, nextY), maxY),
      });
      return;
    }
    if (gesture.kind === "label-input-resize") {
      const cssPoint = toCssPoint(point);
      const boxPos = toCssPoint(
        gesture.target === "pending" && pendingLabel
          ? pendingLabel
          : (editingLabel ?? { x: 0, y: 0 }),
      );
      const baseBox: InstructionRect = (gesture.target === "pending"
        ? pendingLabelRect
        : editingLabelRect) ?? {
        x: boxPos.x,
        y: boxPos.y,
        width: 240,
        height: 36,
      };
      const next = computeCornerRect(
        baseBox,
        gesture.corner,
        cssPoint.x - gesture.startPoint.x,
        cssPoint.y - gesture.startPoint.y,
        160,
        Math.max(240, viewportRef.current.width * 0.9),
        36,
        120,
      );
      if (gesture.target === "pending") {
        setPendingLabelRect(next);
      } else if (editingLabel) {
        setEditingLabelRect(next);
      }
      return;
    }
    if (gesture.kind === "instruction-drag" || gesture.kind === "instruction-resize") {
      const cssPoint = toCssPoint(point);
      const viewport = viewportRef.current;
      if (gesture.kind === "instruction-drag") {
        const maxX = Math.max(0, viewport.width - gesture.startRect.width);
        const maxY = Math.max(0, viewport.height - gesture.startRect.height);
        setInstructionRect({
          ...gesture.startRect,
          x: Math.min(Math.max(0, cssPoint.x - gesture.offset.x), maxX),
          y: Math.min(Math.max(0, cssPoint.y - gesture.offset.y), maxY),
        });
      } else {
        setInstructionRect(
          clampRectToViewport(
            computeCornerRect(
              gesture.startRect,
              gesture.corner,
              cssPoint.x - gesture.startPoint.x,
              cssPoint.y - gesture.startPoint.y,
              320,
              viewport.width,
              44,
              Math.min(260, viewport.height),
            ),
            viewport,
          ),
        );
      }
      return;
    }
    if (gesture.kind === "label-resize") {
      const deltaX = point.x - gesture.startPoint.x;
      const maxTextWidth = Math.min(
        MAX_LABEL_MAX_TEXT_WIDTH,
        Math.max(MIN_LABEL_MAX_TEXT_WIDTH, gesture.startTextWidth + deltaX),
      );
      setDoc((previous) => resizeLabelLive(previous, gesture.labelId, maxTextWidth));
      return;
    }
    const nextX = point.x - gesture.offset.x;
    const nextY = point.y - gesture.offset.y;
    const labelId = gesture.labelId;
    setDoc((previous) => moveLabelLive(previous, labelId, nextX, nextY, screen));
  };

  const finishGesture = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const container = containerRef.current;
    try {
      if (container?.hasPointerCapture(event.pointerId)) {
        container.releasePointerCapture(event.pointerId);
      }
    } catch {
      // 指针捕获已失效时忽略释放异常，手势状态照常收尾。
    }
    const gesture = gestureRef.current;
    gestureRef.current = null;
    if (!gesture) return;
    if (
      (gesture.kind === "toolbar-drag" ||
        gesture.kind === "instruction-drag" ||
        gesture.kind === "instruction-resize") &&
      gesture.restorePassThrough
    ) {
      const rects = Array.from(container?.querySelectorAll('[data-ink-chrome="true"]') ?? []).map(
        (el) => {
          const rect = el.getBoundingClientRect();
          return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
        },
      );
      void platform?.setScreenInkMouseChromeRegions?.(rects)?.catch?.(() => undefined);
      void platform?.setScreenInkMousePassThrough?.(true)?.catch?.(() => undefined);
    }
    if (gesture.kind === "stroke") {
      const stroke = gesture.stroke;
      setDraftStroke(null);
      if (!cancelled && stroke.points.length > 0) {
        setDoc((previous) =>
          addStroke(previous, {
            points: stroke.points,
            color: stroke.colorId,
            colorHex: stroke.color,
            width: stroke.widthId,
            sizePx: stroke.size,
            highlighter: stroke.highlighter,
          }),
        );
        setInkRevision((prev) => prev + 1);
      }
      return;
    }
    if (gesture.kind === "erase") {
      if (cancelled) {
        setDoc(gesture.baseDoc);
        return;
      }
      const result = eraseByGesture(
        gesture.baseDoc.items,
        gesture.points,
        DEFAULT_ERASER_RADIUS,
        undefined,
        gesture.wholeStroke,
      );
      if (result.removedIds.length === 0 && result.changedIds.length === 0) {
        setDoc(gesture.baseDoc);
      } else {
        setDoc(commitItems(gesture.baseDoc, result.items));
        setInkRevision((prev) => prev + 1);
      }
      return;
    }
    if (
      gesture.kind === "instruction-drag" ||
      gesture.kind === "instruction-resize" ||
      gesture.kind === "label-input-resize"
    ) {
      return;
    }
    if (gesture.kind !== "label-drag" && gesture.kind !== "label-resize") return;
    if (cancelled) {
      setDoc(gesture.startDoc);
      return;
    }
    if (gesture.kind === "label-resize") {
      setInkRevision((prev) => prev + 1);
    }
    const startDoc = gesture.startDoc;
    setDoc((previous) => commitItems(startDoc, previous.items));
    setInkRevision((prev) => prev + 1);
  };

  const handleLabelPointerDown = (event: ReactPointerEvent<SVGGElement>, label: InkLabel) => {
    if (palette.tool === "eraser") return;
    event.stopPropagation();
    if (event.button !== 0) return;
    if (pendingLabel || editingLabelId) return;
    const container = containerRef.current;
    const point = pointerToScreen(event, container, screen);
    lastPointerRef.current = point;
    setSelectedLabelId(label.id);
    trySetPointerCapture(container, event.pointerId);
    gestureRef.current = {
      kind: "label-drag",
      labelId: label.id,
      startDoc: doc,
      offset: { x: point.x - label.x, y: point.y - label.y },
    };
  };

  const handleToolbarDragPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const restorePassThrough = mousePassThroughRef.current;
    if (restorePassThrough) {
      void platform?.setScreenInkMousePassThrough?.(false)?.catch?.(() => undefined);
    }
    const cssPoint = toCssPoint(pointerToScreen(event, containerRef.current, screen));
    const startToolbar: Point = toolbarPosition ?? { x: 12, y: 12 };
    trySetPointerCapture(containerRef.current, event.pointerId);
    gestureRef.current = {
      kind: "toolbar-drag",
      startToolbar,
      restorePassThrough,
      offset: {
        x: cssPoint.x - startToolbar.x,
        y: cssPoint.y - startToolbar.y,
      },
    };
  };

  const handleInstructionDragPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const target = event.target as Element | null;
    if (target?.closest("input, button")) return;
    const restorePassThrough = mousePassThroughRef.current;
    if (restorePassThrough) {
      void platform?.setScreenInkMousePassThrough?.(false)?.catch?.(() => undefined);
    }
    const cssPoint = toCssPoint(pointerToScreen(event, containerRef.current, screen));
    const containerRect = containerRef.current?.getBoundingClientRect();
    const barEl = (event.currentTarget as HTMLElement).closest(
      '[data-testid="screen-ink-instruction-bar"]',
    ) as HTMLElement | null;
    const barRect = barEl?.getBoundingClientRect();
    const base: InstructionRect = instructionRect ?? {
      x:
        barRect && containerRect
          ? barRect.left - containerRect.left
          : (viewportSize.width - 520) / 2,
      y: barRect && containerRect ? barRect.top - containerRect.top : viewportSize.height - 60,
      width: barRect?.width || Math.min(520, viewportSize.width - 24),
      height: barRect?.height || 48,
    };
    trySetPointerCapture(containerRef.current, event.pointerId);
    gestureRef.current = {
      kind: "instruction-drag",
      startRect: base,
      restorePassThrough,
      offset: { x: cssPoint.x - base.x, y: cssPoint.y - base.y },
    };
  };

  const handleInstructionResizePointerDown = (
    corner: ResizeCorner,
    event: ReactPointerEvent<HTMLElement>,
  ) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const restorePassThrough = mousePassThroughRef.current;
    if (restorePassThrough) {
      void platform?.setScreenInkMousePassThrough?.(false)?.catch?.(() => undefined);
    }
    const cssPoint = toCssPoint(pointerToScreen(event, containerRef.current, screen));
    const containerRect = containerRef.current?.getBoundingClientRect();
    const barEl = (event.currentTarget as HTMLElement).closest(
      '[data-testid="screen-ink-instruction-bar"]',
    ) as HTMLElement | null;
    const barRect = barEl?.getBoundingClientRect();
    const base: InstructionRect = instructionRect ?? {
      x:
        barRect && containerRect
          ? barRect.left - containerRect.left
          : (viewportSize.width - 520) / 2,
      y: barRect && containerRect ? barRect.top - containerRect.top : viewportSize.height - 60,
      width: barRect?.width || Math.min(520, viewportSize.width - 24),
      height: barRect?.height || 48,
    };
    trySetPointerCapture(containerRef.current, event.pointerId);
    gestureRef.current = {
      kind: "instruction-resize",
      corner,
      startRect: base,
      restorePassThrough,
      startPoint: cssPoint,
    };
  };

  const handleLabelInputResizePointerDown = (
    target: "pending" | "editing",
    corner: ResizeCorner,
    event: ReactPointerEvent<HTMLSpanElement>,
  ) => {
    event.stopPropagation();
    if (event.button !== 0) return;
    const cssPoint = toCssPoint(pointerToScreen(event, containerRef.current, screen));
    const start: InstructionRect = (target === "pending" ? pendingLabelRect : editingLabelRect) ?? {
      x: cssPoint.x - 10,
      y: cssPoint.y - 10,
      width: 240,
      height: 36,
    };
    trySetPointerCapture(containerRef.current, event.pointerId);
    gestureRef.current = {
      kind: "label-input-resize",
      corner,
      startRect: start,
      startPoint: cssPoint,
      target,
    };
  };

  const handleResizeHandlePointerDown = (
    event: ReactPointerEvent<SVGRectElement>,
    label: InkLabel,
  ) => {
    if (palette.tool === "eraser") return;
    event.stopPropagation();
    if (event.button !== 0) return;
    if (pendingLabel || editingLabelId) return;
    const container = containerRef.current;
    const point = pointerToScreen(event, container, screen);
    lastPointerRef.current = point;
    setSelectedLabelId(label.id);
    trySetPointerCapture(container, event.pointerId);
    const layout = labelLayout(label);
    gestureRef.current = {
      kind: "label-resize",
      labelId: label.id,
      startDoc: doc,
      startTextWidth:
        label.maxTextWidth ??
        layout.lines.reduce(
          (max, line) => Math.max(max, estimateTextWidth(line, layout.fontSize)),
          MIN_LABEL_MAX_TEXT_WIDTH,
        ),
      startPoint: point,
    };
  };

  const handleLabelDoubleClick = (event: ReactMouseEvent<SVGGElement>, label: InkLabel) => {
    if (palette.tool === "eraser") return;
    event.stopPropagation();
    gestureRef.current = null;
    editingSettledRef.current = false;
    setPendingLabel(null);
    setSelectedLabelId(label.id);
    setEditingLabelId(label.id);
    setEditingText(label.text);
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (chromeHidden) return;
    if (event.target === event.currentTarget) {
      event.preventDefault();
    }
  };

  const dismissAndClose = useCallback(() => {
    clearStagePassThroughTimer();
    gestureRef.current = null;
    setDraftStroke(null);
    pendingSettledRef.current = true;
    editingSettledRef.current = true;
    setPendingLabel(null);
    setEditingLabelId(null);
    setEditingText("");
    setSelectedLabelId(null);
    setPalette((previous) => closePalette(previous));
    setDoc(createInkDocument());
    setInkRevision(0);
    onClose?.();
  }, [clearStagePassThroughTimer, onClose]);

  const buildCurrentSendPayload = useCallback((): {
    payload: ScreenInkSendPayload;
    signature: string;
  } => {
    // 发送/暂存前先把尚未按 Enter 提交的旁注气泡落盘到文档（不清空现有笔迹/旁注/指令）。
    let effectiveDoc = latestDocRef.current;
    let labelMutated = false;
    if (pendingLabel && !pendingSettledRef.current) {
      const text = pendingLabel.text.trim();
      if (text) {
        effectiveDoc = addLabel(effectiveDoc, {
          x: pendingLabel.x,
          y: pendingLabel.y,
          text,
          color: palette.color,
          screen,
        });
        setDoc(effectiveDoc);
        labelMutated = true;
      }
      pendingSettledRef.current = true;
      setPendingLabel(null);
    }
    if (editingLabelId && !editingSettledRef.current) {
      const text = editingText.trim();
      if (text) {
        effectiveDoc = updateLabelText(effectiveDoc, editingLabelId, text);
        setDoc(effectiveDoc);
        labelMutated = true;
      }
      editingSettledRef.current = true;
      setEditingLabelId(null);
      setEditingText("");
    }
    const nextRevision = labelMutated ? inkRevisionRef.current + 1 : inkRevisionRef.current;
    if (labelMutated) {
      inkRevisionRef.current = nextRevision;
      setInkRevision(nextRevision);
    }
    const target: ScreenInkSendTarget = "current-chat";
    const normalizedLegend =
      legend && legend.trim() ? legend.trim().slice(0, SCREEN_INK_LEGEND_MAX_LENGTH) : null;
    const currentInstruction = instructionRef.current;
    const annotationBlock = buildScreenAnnotationBlock({
      screen,
      items: effectiveDoc.items,
      legend: normalizedLegend,
    });
    const payloadText = buildScreenInkPayload({
      screen,
      items: effectiveDoc.items,
      legend: normalizedLegend,
      instruction: currentInstruction,
    });
    return {
      payload: {
        target,
        payloadText,
        annotationBlock,
        instruction: currentInstruction,
        document: effectiveDoc,
        compositeSize: computeCompositeSize(screen),
        cuaTaskId: null,
        legend: normalizedLegend,
      },
      signature: `${nextRevision}|${currentInstruction.trim()}`,
    };
  }, [editingLabelId, editingText, legend, palette.color, pendingLabel, screen]);

  const applyPostSendTransition = useCallback(() => {
    if (delayedStageTimerRef.current !== null) {
      window.clearTimeout(delayedStageTimerRef.current);
      delayedStageTimerRef.current = null;
    }
    if (stagePassThroughTimerRef.current !== null) {
      window.clearTimeout(stagePassThroughTimerRef.current);
      stagePassThroughTimerRef.current = null;
    }
    gestureRef.current = null;
    setDraftStroke(null);
    pendingSettledRef.current = true;
    editingSettledRef.current = true;
    setPendingLabel(null);
    setEditingLabelId(null);
    setEditingText("");
    setSelectedLabelId(null);
    setPalette((previous) => closePalette(previous));
    // 原因：发送成功后无论当前处于画笔/文字/橡皮何种工具，统一回退到鼠标穿透态；
    // 仅在开启「发送后自动清屏」时清空墨迹与指令（clearInk 保留 Ctrl+Z 撤销栈）。
    if (autoClearOnSendRef.current) {
      setDoc((previous) => clearInk(previous));
      setInstruction("");
      instructionRef.current = "";
      setInkRevision(0);
      inkRevisionRef.current = 0;
      onAutoClear?.();
    }
    if (typeof document !== "undefined" && isEditableTarget(document.activeElement)) {
      (document.activeElement as HTMLElement).blur();
    }
    setPassThrough(true);
  }, [onAutoClear, setPassThrough]);

  const handleSend = useCallback(() => {
    if (!onSend || inFlightSendRef.current) return;
    const { payload } = buildCurrentSendPayload();
    const result = onSend(payload);
    if (result && typeof (result as Promise<unknown>).then === "function") {
      inFlightSendRef.current = true;
      void Promise.resolve(result)
        .then((outcome) => {
          if (outcome !== false) applyPostSendTransition();
        })
        .catch(() => undefined)
        .finally(() => {
          inFlightSendRef.current = false;
        });
      return;
    }
    if (result !== false) applyPostSendTransition();
  }, [applyPostSendTransition, buildCurrentSendPayload, onSend]);

  const runStage = useCallback(async (): Promise<boolean> => {
    if (!onStage) return false;
    if (inFlightStageRef.current) return inFlightStageRef.current;
    const { payload, signature } = buildCurrentSendPayload();
    const commandId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `stage-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const task = Promise.resolve(onStage(payload, { commandId, signature }))
      .then((ok) => {
        if (ok) {
          hasStagedAnyRef.current = true;
          pendingSettledRef.current = true;
          editingSettledRef.current = true;
          setPendingLabel(null);
          setEditingLabelId(null);
          setEditingText("");
          setSelectedLabelId(null);
          setPalette((previous) => closePalette(previous));
          if (autoClearOnSendRef.current) {
            setDoc((previous) => clearInk(previous));
            setInstruction("");
            instructionRef.current = "";
            setInkRevision(0);
            inkRevisionRef.current = 0;
            onAutoClear?.();
          }
          if (!inFlightSendRef.current) {
            if (stagePassThroughTimerRef.current !== null) {
              window.clearTimeout(stagePassThroughTimerRef.current);
            }
            const elapsed = Date.now() - stageTriggeredAtRef.current;
            stagePassThroughTimerRef.current = window.setTimeout(
              () => {
                stagePassThroughTimerRef.current = null;
                if (typeof document !== "undefined" && isEditableTarget(document.activeElement)) {
                  (document.activeElement as HTMLElement).blur();
                }
                setSelectedLabelId(null);
                setPalette((previous) => closePalette(previous));
                setPassThrough(true);
              },
              Math.max(0, SCREEN_INK_DOUBLE_ENTER_MS - elapsed),
            );
          }
        }
        return ok;
      })
      .catch(() => false)
      .finally(() => {
        if (inFlightStageRef.current === task) {
          inFlightStageRef.current = null;
        }
      });
    inFlightStageRef.current = task;
    return task;
  }, [buildCurrentSendPayload, onAutoClear, onStage, setPassThrough]);

  const handleEnterPress = useCallback(() => {
    if (!onStage) {
      handleSend();
      return;
    }
    if (inFlightSendRef.current) return;
    const now = Date.now();
    const isDoubleEnter =
      lastEnterAtRef.current > 0 && now - lastEnterAtRef.current <= SCREEN_INK_DOUBLE_ENTER_MS;
    if (isDoubleEnter) {
      lastEnterAtRef.current = 0;
      if (delayedStageTimerRef.current !== null) {
        // 此前未改画笔仅想双击发送已有暂存项：取消重复暂存，直接发送。
        window.clearTimeout(delayedStageTimerRef.current);
        delayedStageTimerRef.current = null;
      }
      if (stagePassThroughTimerRef.current !== null) {
        window.clearTimeout(stagePassThroughTimerRef.current);
        stagePassThroughTimerRef.current = null;
      }
      if (!onRequestSendStaged) return;
      const pending = inFlightStageRef.current;
      inFlightSendRef.current = true;
      void (async () => {
        if (pending && !(await pending) && !hasStagedAnyRef.current) return;
        if (await onRequestSendStaged()) {
          // 暂存 ACK 不代表发送成功；只有发送请求成功后才切回鼠标态并按设置清屏。
          hasStagedAnyRef.current = false;
          lastStagedSignatureRef.current = null;
          applyPostSendTransition();
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          inFlightSendRef.current = false;
        });
      return;
    }
    lastEnterAtRef.current = now;
    stageTriggeredAtRef.current = now;
    const currentSignature = `${inkRevisionRef.current}|${instructionRef.current.trim()}`;
    if (hasStagedAnyRef.current && lastStagedSignatureRef.current === currentSignature) {
      // 4. 不清空：内容未变时短暂等待 400ms，区分“双击发送已有暂存”与“换了底图再次暂存”。
      if (delayedStageTimerRef.current !== null) {
        window.clearTimeout(delayedStageTimerRef.current);
      }
      delayedStageTimerRef.current = window.setTimeout(() => {
        delayedStageTimerRef.current = null;
        lastEnterAtRef.current = 0;
        void runStage();
      }, SCREEN_INK_DOUBLE_ENTER_MS);
      return;
    }
    void runStage();
  }, [applyPostSendTransition, handleSend, onRequestSendStaged, onStage, runStage]);

  const handleSendButtonClick = useCallback(() => {
    // 与 Enter 保持完全一致：单击暂存到输入框不清空，400ms 内连点两次才触发发送（不重复暂存）。
    handleEnterPress();
  }, [handleEnterPress]);

  const lastEscAtRef = useRef(0);
  const clearKeyMatch = useMemo(() => resolveCuaClearKeyMatch(clearShortcut), [clearShortcut]);
  const handleEscapePress = useCallback(() => {
    // 调色面板打开时，单击 Esc 优先收起面板；否则须双击 Esc 才退出画笔与小浮窗。
    if (paletteOpenRef.current) {
      lastEscAtRef.current = 0;
      setPalette((previous) => closePalette(previous));
      return;
    }
    const now = Date.now();
    if (now - lastEscAtRef.current <= SCREEN_INK_DOUBLE_ESC_MS) {
      lastEscAtRef.current = 0;
      dismissAndClose();
      return;
    }
    lastEscAtRef.current = now;
  }, [dismissAndClose]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (chromeHidden) return;
      const key = event.key;
      const modifier = event.ctrlKey || event.metaKey;
      // 发送栏输入框聚焦时仍允许 Ctrl+Z 撤销；清空键让位给正常打字。
      if (isEditableTarget(event.target)) {
        if (modifier && key.toLowerCase() === "z") {
          event.preventDefault();
          if (event.shiftKey) setDoc((previous) => redoInk(previous));
          else setDoc((previous) => undoInk(previous));
          setInkRevision((prev) => prev + 1);
        }
        return;
      }
      if (modifier && key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) setDoc((previous) => redoInk(previous));
        else setDoc((previous) => undoInk(previous));
        setInkRevision((prev) => prev + 1);
        return;
      }
      if (modifier && key.toLowerCase() === "y") {
        event.preventDefault();
        setDoc((previous) => redoInk(previous));
        setInkRevision((prev) => prev + 1);
        return;
      }
      const normalizedKey = key === " " ? " " : key.toLowerCase();
      if (
        !event.repeat &&
        normalizedKey === clearKeyMatch.key &&
        modifier === clearKeyMatch.ctrl &&
        event.altKey === clearKeyMatch.alt &&
        event.shiftKey === clearKeyMatch.shift
      ) {
        event.preventDefault();
        setDoc((previous) => clearInk(previous));
        return;
      }
      const arrowDirection = resolveToolbarArrowDirection(event);
      if (arrowDirection) {
        event.preventDefault();
        stepToolbarTool(arrowDirection);
        return;
      }
      if (modifier || event.altKey) return;

      if (key === "Enter" && !event.shiftKey) {
        if (event.isComposing || event.keyCode === 229 || event.repeat) return;
        event.preventDefault();
        handleEnterPress();
        return;
      }
      if (key === "Delete" || key === "Backspace") {
        if (selectedLabelId) {
          event.preventDefault();
          const id = selectedLabelId;
          setDoc((previous) => deleteLabel(previous, id));
          setSelectedLabelId(null);
          setInkRevision((prev) => prev + 1);
        }
        return;
      }
      if (key === "Escape") {
        if (event.repeat) return;
        event.preventDefault();
        event.stopPropagation();
        handleEscapePress();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    chromeHidden,
    clearKeyMatch,
    handleEnterPress,
    handleEscapePress,
    selectedLabelId,
    stepToolbarTool,
  ]);

  const cursor = mousePassThrough
    ? "default"
    : palette.tool === "eraser"
      ? "cell"
      : palette.tool === "label"
        ? "text"
        : "crosshair";

  return (
    <div
      ref={containerRef}
      data-testid={testId ?? "screen-ink-canvas"}
      className={cn("relative h-full w-full touch-none overflow-hidden select-none", className)}
      style={{ cursor }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => finishGesture(event, false)}
      onPointerCancel={(event) => finishGesture(event, true)}
      onContextMenu={handleContextMenu}
    >
      <InkCanvasLayer
        screen={screen}
        items={doc.items}
        renderedStrokes={renderedStrokes}
        draftStroke={draftStroke}
        draftPath={draftPath}
        selectedLabelId={selectedLabelId}
        deleteLabelTitle={labels.deleteLabel}
        hidden={chromeHidden}
        onLabelPointerDown={handleLabelPointerDown}
        onLabelDoubleClick={handleLabelDoubleClick}
        onDeleteLabel={(label) => {
          setDoc((previous) => deleteLabel(previous, label.id));
          setSelectedLabelId(null);
          setInkRevision((prev) => prev + 1);
        }}
        onResizeHandlePointerDown={handleResizeHandlePointerDown}
      />

      {!chromeHidden && pendingLabel ? (
        <InkLabelInput
          x={pendingLabelRect ? pendingLabelRect.x : toCssPoint(pendingLabel).x}
          y={pendingLabelRect ? pendingLabelRect.y : toCssPoint(pendingLabel).y}
          width={pendingLabelRect?.width ?? 240}
          height={pendingLabelRect?.height ?? 36}
          text={pendingLabel.text}
          ariaLabel={labels.inputPlaceholder}
          placeholder={labels.inputPlaceholder}
          testId="screen-ink-label-input"
          onChange={(value) =>
            setPendingLabel((previous) => (previous ? { ...previous, text: value } : previous))
          }
          onCommit={commitPendingLabel}
          onCancel={cancelPendingLabel}
          onResizePointerDown={(corner, event) =>
            handleLabelInputResizePointerDown("pending", corner, event)
          }
        />
      ) : null}

      {!chromeHidden && editingLabel && editingLabelId ? (
        <InkLabelInput
          x={editingLabelRect ? editingLabelRect.x : toCssPoint(editingLabel).x}
          y={editingLabelRect ? editingLabelRect.y : toCssPoint(editingLabel).y}
          width={editingLabelRect?.width ?? 240}
          height={editingLabelRect?.height ?? 36}
          text={editingText}
          ariaLabel={labels.label}
          testId="screen-ink-label-edit-input"
          onChange={setEditingText}
          onCommit={commitEditingLabel}
          onCancel={cancelEditingLabel}
          onResizePointerDown={(corner, event) =>
            handleLabelInputResizePointerDown("editing", corner, event)
          }
        />
      ) : null}

      {!chromeHidden ? (
        <>
          <InkToolbar
            tool={palette.tool}
            labels={labels}
            canUndo={doc.past.length > 0}
            canRedo={doc.future.length > 0}
            canClear={doc.items.length > 0}
            onSelectTool={(tool) => {
              clearStagePassThroughTimer();
              if (mousePassThroughRef.current) setPassThrough(false);
              setPalette((previous) => selectInkTool(previous, tool));
            }}
            onUndo={() => {
              setDoc((previous) => undoInk(previous));
              setInkRevision((prev) => prev + 1);
            }}
            onRedo={() => {
              setDoc((previous) => redoInk(previous));
              setInkRevision((prev) => prev + 1);
            }}
            onClear={() => {
              setDoc((previous) => clearInk(previous));
            }}
            onClose={() => {
              onClose?.();
            }}
            position={toolbarPosition}
            onDragPointerDown={handleToolbarDragPointerDown}
            mousePassThroughActive={mousePassThrough}
            onToggleMousePassThrough={() => setPassThrough(!mousePassThroughRef.current)}
            quickColors={palette.quickColors}
            activeColorIndex={palette.activeSlotIndex}
            activeColorHex={palette.activeColorHex}
            onSelectQuickColor={(slotIndex) => {
              clearStagePassThroughTimer();
              if (mousePassThroughRef.current) setPassThrough(false);
              setPalette((previous) => selectQuickColorSlot(previous, slotIndex));
            }}
            onPenContextMenu={(anchorRect) => {
              clearStagePassThroughTimer();
              if (mousePassThroughRef.current) setPassThrough(false);
              const containerRect = containerRef.current?.getBoundingClientRect();
              const left = containerRect ? anchorRect.left - containerRect.left : anchorRect.left;
              const top =
                (containerRect ? anchorRect.bottom - containerRect.top : anchorRect.bottom) + 8;
              setPalette((previous) =>
                togglePaletteAt(previous, { x: left, y: top }, viewportRef.current),
              );
            }}
          />

          <InkPalette
            state={palette}
            labels={labels}
            onSelectColor={(color: InkColorId) => {
              setPalette((previous) => {
                const next = selectInkColor(previous, color);
                onQuickColorsChange?.(next.quickColors);
                return next;
              });
            }}
            onSelectQuickColor={(slotIndex) => {
              clearStagePassThroughTimer();
              if (mousePassThroughRef.current) setPassThrough(false);
              setPalette((previous) => selectQuickColorSlot(previous, slotIndex));
            }}
            onUpdateQuickColor={(slotIndex, hex) => {
              if (mousePassThroughRef.current) setPassThrough(false);
              setPalette((previous) => {
                const next = updateQuickColorSlot(previous, slotIndex, hex);
                onQuickColorsChange?.(next.quickColors);
                return next;
              });
            }}
            onSelectWidth={(width: InkWidthId) =>
              setPalette((previous) => selectInkWidth(previous, width))
            }
            onWidthPxChange={(widthPx) => {
              setPalette((previous) => setInkBrushWidthPx(previous, widthPx));
              onWidthChange?.(widthPx);
            }}
            onHighlighterChange={(highlighter) =>
              setPalette((previous) => setInkHighlighter(previous, highlighter))
            }
          />

          <div
            className={instructionRect ? "absolute z-40" : "absolute bottom-6 z-40"}
            style={
              instructionRect
                ? {
                    left: instructionRect.x,
                    top: instructionRect.y,
                    width: instructionRect.width,
                    height: instructionRect.height,
                  }
                : {
                    left: "50%",
                    transform: "translateX(-50%)",
                    width: "min(640px, calc(100% - 24px))",
                  }
            }
          >
            {caption && caption.trim() ? (
              <div
                data-testid="screen-ink-voice-caption"
                className="pointer-events-none absolute bottom-full left-1/2 z-40 mb-3 flex max-w-[min(560px,80vw)] -translate-x-1/2 items-start gap-2 rounded-2xl border border-popover-border bg-popover/90 px-4 py-2.5 text-ui-base text-foreground shadow-lg backdrop-blur-xl"
              >
                <AudioLines className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                <span className="line-clamp-3 break-words whitespace-pre-wrap">
                  {caption.trim()}
                </span>
              </div>
            ) : null}
            <div
              data-ink-chrome="true"
              data-testid="screen-ink-instruction-bar"
              className="relative flex h-full min-h-[48px] w-full items-center gap-1.5 rounded-xl border border-popover-border bg-popover/90 px-2 text-popover-foreground shadow-xl backdrop-blur-xl transition-[border-color,box-shadow] focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/15"
              onPointerDown={handleInstructionDragPointerDown}
              onMouseDown={(event) => {
                if (event.target instanceof HTMLInputElement) return;
                event.preventDefault();
              }}
            >
              <span
                data-testid="screen-ink-instruction-drag"
                aria-hidden="true"
                className="inline-flex h-8 w-6 shrink-0 cursor-grab items-center justify-center text-foreground-subtle active:cursor-grabbing"
              >
                <GripVertical className="size-4" aria-hidden="true" />
              </span>
              {footerLeading}
              <input
                type="text"
                value={instruction}
                placeholder={labels.instructionPlaceholder}
                aria-label={labels.instructionPlaceholder}
                data-testid="screen-ink-instruction"
                className="h-9 min-w-0 flex-1 bg-transparent px-2 text-ui-base text-foreground outline-none placeholder:text-foreground-subtlest"
                onChange={(event) => setInstruction(event.target.value)}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !event.ctrlKey &&
                    !event.altKey &&
                    !event.metaKey
                  ) {
                    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat)
                      return;
                    event.preventDefault();
                    handleEnterPress();
                    return;
                  }
                  if (event.key === "Escape") {
                    if (event.repeat) return;
                    event.preventDefault();
                    event.stopPropagation();
                    handleEscapePress();
                  }
                }}
              />
              {footerExtra}
              <Button
                type="button"
                size="icon"
                aria-label={labels.send}
                title={labels.send}
                data-testid="screen-ink-send"
                className="size-8 shrink-0 rounded-lg"
                onClick={handleSendButtonClick}
              >
                <ArrowUp className="size-4" aria-hidden="true" />
              </Button>
              {[
                { corner: "nw" as const, cls: "-left-2 -top-2 cursor-nwse-resize" },
                { corner: "ne" as const, cls: "-right-2 -top-2 cursor-nesw-resize" },
                { corner: "sw" as const, cls: "-bottom-2 -left-2 cursor-nesw-resize" },
                { corner: "se" as const, cls: "-bottom-2 -right-2 cursor-nwse-resize" },
              ].map((item) => (
                <span
                  key={item.corner}
                  data-testid={
                    item.corner === "se"
                      ? "screen-ink-instruction-resize"
                      : `screen-ink-instruction-resize-${item.corner}`
                  }
                  aria-hidden="true"
                  className={`absolute z-10 size-4 touch-none bg-transparent ${item.cls}`}
                  onPointerDown={(event) => handleInstructionResizePointerDown(item.corner, event)}
                />
              ))}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

export function createDefaultScreenInkPaletteState(
  color?: string,
  width?: number,
): ScreenInkPaletteState {
  return createScreenInkPaletteState({ color, width });
}
