// 浏览器安全的 CUA 驱动服务公共入口：只导出契约描述符与纯控制器/调度器。
// Node-only 实现（PipeCuaDriverTransport / createCuaDriverService / legacyCuaMigration）
// 只能从 node.ts 或对应子模块导入，避免把 node:net / node:fs 带入 renderer bundle。
export {
  ICuaDesktopScheduler,
  ICuaDriverService,
} from "./contracts.js";
export type { CuaDriverTransport } from "./contracts.js";
export {
  CuaDesktopScheduler,
  createCuaDesktopScheduler,
  CuaTaskAbortedError,
  CuaTaskBudgetExceededError,
  CUA_DEFAULT_MAX_TASK_DURATION_MS,
} from "./scheduler.js";
export type {
  CuaDesktopSchedulerOptions,
  CuaScheduledTaskInput,
  CuaTaskBudget,
  CuaTaskExecutionContext,
} from "./scheduler.js";
export {
  CuaOcclusionEvaluator,
  classifyExcludedSelfWindow,
  isTargetPointVisible,
  CUA_OCCLUSION_UNCERTAIN_GRACE_MS,
} from "./occlusion.js";
export type {
  CuaOcclusionEvaluatorOptions,
  CuaOcclusionSnapshot,
  CuaWindowRole,
  CuaWindowZOrderEntry,
} from "./occlusion.js";
export {
  dpiToScaleFactor,
  dipToPhysicalPoint,
  physicalToDipPoint,
  dipRectToPhysicalRect,
  physicalRectToDipRect,
  normalizePhysicalRect,
  isPointInPhysicalRect,
  intersectPhysicalRects,
  physicalRectSize,
} from "./dip.js";
export type { CuaDpiContext } from "./dip.js";
export {
  CuaForegroundGrantController,
  FOREGROUND_KEYBOARD_DRAIN_MS,
  FOREGROUND_TEXT_CHAR_INTERVAL_MS,
  FOREGROUND_TEXT_DRAIN_PER_CHAR_MS,
  FOREGROUND_LONG_TEXT_UTF16_THRESHOLD,
  FOREGROUND_USER_YIELD_MOUSE_DISTANCE_PX,
  FOREGROUND_GRANT_DEFAULT_TTL_MS,
  computeTextDrainMs,
  computeKeyboardDrainMs,
  isLongTextWithoutRestore,
  shouldRestorePreviousForeground,
  hasUserMovedMouseBeyondYieldThreshold,
  createForegroundActionSession,
  evaluateForegroundYield,
  buildTextInjectionSchedule,
} from "./foregroundController.js";
export type {
  CuaForegroundGrantValidation,
  CuaForegroundGrantControllerOptions,
  CuaRestoreEvaluationInput,
  CuaForegroundActionSession,
} from "./foregroundController.js";
export {
  classifyValueReadback,
  consumeActionResult,
  shouldAutoReplayActionResult,
  isTerminalActionResultStatus,
  CUA_CHROMIUM_ECHO_DELAYED_PUBLISH_MS,
} from "./actionResult.js";
export type {
  CuaValueReadbackClassificationInput,
  CuaActionResultConsumption,
} from "./actionResult.js";
export {
  planWindowStepDelivery,
  isUipiBlocked,
  describeDeliveryPathForPlan,
  CUA_UIPI_REFUSED_ERROR_CODE,
  CUA_DRAG_DWELL_MS,
  CUA_DRAG_STEPS,
  CUA_DRAG_STEP_INTERVAL_MS,
  WM_CHAR,
  WM_HSCROLL,
  WM_VSCROLL,
  WM_LBUTTONDOWN,
  WM_LBUTTONUP,
  WM_MOUSEMOVE,
  SB_LINEUP,
  SB_LINEDOWN,
  SB_PAGEUP,
  SB_PAGEDOWN,
  SB_THUMBTRACK,
  SB_ENDSCROLL,
} from "./windowsDeliveryPolicy.js";
export type {
  CuaDeliveryContext,
  CuaDeliveryPlan,
  CuaElementCapabilities,
  CuaPostMessageKind,
  CuaUiaAction,
  CuaUiFramework,
} from "./windowsDeliveryPolicy.js";
export {
  synthesizeAppFrameSurface,
  resolvePopupOwnership,
  isDecorationWindow,
  compositePremultipliedLayers,
  blendPremultipliedPixel,
  clipLayerToRootBounds,
  createFrameBinding,
  revalidateFrameBinding,
  CUA_DECORATION_WINDOW_CLASSES,
} from "./appFrameSurface.js";
export type {
  CuaWindowSurfaceDescriptor,
  CuaAppFrameSurfaceInput,
  CuaAppFrameSurfaceSynthesis,
  CuaAppFrameSurfaceLayer,
  CuaAppFrameCaptureSurface,
  CuaSurfaceKind,
  CuaSurfaceLayerBitmap,
  CuaCompositedBitmap,
  CuaFrameBinding,
  CuaFrameRevalidationInput,
} from "./appFrameSurface.js";
export { computeTreeDelta, applyWindowStateQuery } from "./treeState.js";
export type {
  CuaTreeSnapshot,
  CuaWindowStateQueryInput,
  CuaWindowStateQueryOutput,
} from "./treeState.js";
