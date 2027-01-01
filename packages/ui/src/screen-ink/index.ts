/**
 * 单屏画笔模块公开入口（供 Track F 的 overlay 窗口 / 小浮窗 / Composer 接线使用）。
 * 纯 UI + 纯逻辑：不直接调用 window.zcode、IPlatformService 或 CUA 服务。
 */
export type {
  InkDocument,
  InkItem,
  InkLabel,
  InkPoint,
  InkStroke,
  Point,
  Rect,
  Size,
} from "./types.js";
export { isInkLabel, isInkStroke } from "./types.js";

export {
  DEFAULT_INK_COLOR_HEX,
  DEFAULT_INK_COLOR_ID,
  DEFAULT_INK_WIDTH_ID,
  DEFAULT_INK_WIDTH_PX,
  DEFAULT_QUICK_INK_COLORS,
  INK_BRUSH_WIDTH_MAX,
  INK_BRUSH_WIDTH_MIN,
  INK_COLORS,
  INK_WIDTHS,
  clampInkBrushWidthPx,
  hexToHsv,
  hsvToHex,
  inkColorHex,
  inkColorName,
  inkColorNameFromHex,
  inkColorOption,
  inkWidthOption,
  isHighlighterWidth,
  isInkColorId,
  isInkWidthId,
  normalizeHexColor,
  normalizeQuickInkColors,
  resolveInkColorId,
  resolveInkWidthId,
  type HsvColor,
  type InkColorId,
  type InkColorOption,
  type InkWidthId,
  type InkWidthOption,
} from "./palette.js";

export {
  DEFAULT_LABEL_METRICS,
  MAX_LABEL_MAX_TEXT_WIDTH,
  MIN_LABEL_MAX_TEXT_WIDTH,
  SCREEN_REGION_ORDER,
  clampLabelPosition,
  estimateTextWidth,
  labelBounds,
  labelLayout,
  regionOfPoint,
  regionOfRect,
  resolveLabelMetrics,
  screenRegionName,
  wrapLabelText,
  type InkLabelLayout,
  type LabelMetrics,
  type ScreenRegionId,
} from "./labelLayout.js";

export {
  DEFAULT_ERASER_RADIUS,
  circlePolygon,
  distance,
  distancePointToPolyline,
  eraseByGesture,
  expandRect,
  findErasedItemIds,
  hitTestItem,
  hitTestLabel,
  hitTestStroke,
  isLoopStroke,
  outlineToSvgPath,
  pointInRect,
  pointToSegmentDistance,
  segmentIntersectsRect,
  segmentToSegmentDistance,
  segmentsIntersect,
  strokeBoundingBox,
  strokeCenter,
  strokeOptionsFor,
  strokeOutline,
  strokeOutlineForStroke,
  type StrokeStyle,
} from "./geometry.js";

export {
  addLabel,
  addStroke,
  canRedoInk,
  canUndoInk,
  clearInk,
  commitItems,
  createInkDocument,
  deleteLabel,
  eraseItems,
  inkItemCounts,
  moveLabel,
  moveLabelLive,
  nextLabelNumber,
  redoInk,
  renumberLabels,
  replaceItemsTransient,
  resizeLabelLive,
  undoInk,
  updateLabelText,
} from "./model.js";

export {
  SCREEN_INK_IMAGE_PREFIX,
  SCREEN_INK_LEGEND_MAX_LENGTH,
  buildScreenAnnotationBlock,
  buildScreenInkPayload,
  quoteScreenAnnotationText,
  summarizeFreehandStrokes,
  type ScreenAnnotationInput,
  type ScreenInkPayloadInput,
} from "./annotation.js";

export {
  SCREEN_INK_COMPOSITE_MAX_LONG_EDGE,
  computeCompositeSize,
  contrastTextColor,
  drawInkLabel,
  loadScreenInkCompositeBaseImage,
  captureScreenInkAttachment,
  renderScreenInkComposite,
  renderScreenInkCompositeBlob,
  type CompositeInkBlobResult,
  type CompositeInkRenderOptions,
  type CompositeInkRenderResult,
  type CompositeSize,
  type ComputeCompositeSizeOptions,
} from "./composite.js";

export {
  INK_PALETTE_MARGIN,
  INK_PALETTE_PANEL_SIZE,
  INK_TOOLBAR_TOOL_ORDER,
  clampPaletteAnchor,
  closePalette,
  createScreenInkPaletteState,
  dismissPaletteAfterAction,
  isClearInkKey,
  isPaletteToggleKey,
  matchesPaletteShortcut,
  openPaletteAt,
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
  type InkTool,
  type InkToolbarTool,
  type ScreenInkPaletteState,
} from "./paletteState.js";

export {
  DEFAULT_INK_PALETTE_LABELS,
  InkPalette,
  resolveInkPaletteLabels,
  type InkPaletteLabels,
  type InkPaletteLabelsInput,
  type InkPaletteProps,
} from "./InkPalette.js";
export {
  DEFAULT_SCREEN_INK_CANVAS_LABELS,
  ScreenInkCanvas,
  createDefaultScreenInkPaletteState,
  resolveScreenInkCanvasLabels,
  type ScreenInkCanvasLabels,
  type ScreenInkCanvasLabelsInput,
  type ScreenInkCanvasProps,
  type ScreenInkEntrySource,
  type ScreenInkSendPayload,
  type ScreenInkSendTarget,
} from "./ScreenInkCanvas.js";
export { buildStructuredAnnotationFromInk } from "./buildStructuredAnnotation.js";
export {
  deliverScreenInkToCurrentChat,
  deliverStagedScreenInkToCurrentChat,
} from "./delivery.js";
export type {
  ScreenInkDeliveryAttachment,
  ScreenInkDeliveryDeps,
  ScreenInkDeliveryResult,
  ScreenInkDeliveryTarget,
} from "./delivery.js";
export {
  EMPTY_SCREEN_INK_STAGED_DRAFT,
  SCREEN_INK_READ_COMPOSER_TEXT_EVENT,
  SCREEN_INK_SUBMIT_STAGED_EVENT,
  ScreenInkStagedDraftStrip,
  ScreenInkAttachmentControls,
  useScreenInkLocalAttachments,
  useScreenInkVideoUnsupported,
  getDisplayedMainScreenInkTarget,
  matchesScreenInkTarget,
  readActiveScreenInkComposerText,
  resolveAppendedScreenInkEntrySection,
  setDisplayedMainScreenInkTarget,
  subscribeDisplayedMainScreenInkTarget,
  useScreenInkStagedDraft,
} from "./ScreenInkStagedDraftStrip.js";
export { createV4ScreenInkDeliveryDeps } from "./ScreenInkResultBridge.js";

export { useScreenInkFrozenFrame } from "./useScreenInkFrozenFrame.js";
