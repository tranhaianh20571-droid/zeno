/**
 * 小浮窗紧凑视图公开入口（Track G，工单 05 §2 / Spec §2.7）。
 * 纯展示组件 + props 回调注入；不 import window.zcode、不创建第二套会话 Store。
 * Track H 可通过相对路径或给 package.json 加 `./mini-window` export 后引用。
 */
export {
  ZCodeMiniWindowView,
  MiniWindowResizeHandles,
  type MiniWindowResizeHandlesProps,
} from "./ZCodeMiniWindowView.js";
export {
  ZCodeMiniWindowConnectedView,
  type MiniWindowPlatformBridgeExtensions,
  type ZCodeMiniWindowConnectedViewProps,
} from "./ZCodeMiniWindowConnectedView.js";
export {
  createMiniWindowPlatform,
  type MiniWindowPlatformService,
} from "./miniPlatform.js";
export { useMiniWindowVoiceInput } from "./useMiniWindowVoiceInput.js";
export type {
  MiniWindowIpcBridge,
  MiniWindowPlatformExtension,
} from "./miniPlatformTypes.js";
export { MiniWindowTopBar, type MiniWindowTopBarProps } from "./MiniWindowTopBar.js";
export {
  MiniWindowConversation,
  type MiniWindowConversationProps,
} from "./MiniWindowConversation.js";
export { MiniWindowMarkdown, type MiniWindowMarkdownProps } from "./MiniWindowMarkdown.js";
export {
  MiniWindowGenUiCard,
  type MiniWindowGenUiCardProps,
} from "./MiniWindowGenUiCard.js";
export {
  MiniWindowGeneratedImageCard,
  type MiniWindowGeneratedImageCardProps,
} from "./MiniWindowGeneratedImageCard.js";
export { MiniWindowToolCard, type MiniWindowToolCardProps } from "./MiniWindowToolCard.js";
export {
  MiniWindowImageGallery,
  type MiniWindowImageGalleryProps,
  type MiniWindowImageItemView,
} from "./MiniWindowImageGallery.js";
export { MiniWindowComposer, type MiniWindowComposerProps } from "./MiniWindowComposer.js";
export {
  MiniWindowModelPicker,
  type MiniWindowModelPickerProps,
} from "./MiniWindowModelPicker.js";
export {
  buildMiniWindowModelGroups,
  filterMiniWindowModelGroups,
  findMiniWindowModelOption,
  formatMiniWindowModelTriggerLabel,
  resolveMiniWindowModelSelection,
  type MiniWindowModelProviderSource,
} from "./modelHelpers.js";

export {
  MINI_WINDOW_BUILTIN_LABELS,
  DEFAULT_MINI_WINDOW_LABELS,
  resolveMiniWindowLabels,
} from "./labels.js";

export {
  MINI_WINDOW_RESIZE_DIRECTIONS,
  MINI_WINDOW_RESIZE_HANDLE_CLASS_NAMES,
  resizeMiniWindowRect,
  type MiniWindowRect,
} from "./resizeMath.js";

export {
  buildMiniWindowSessionView,
  filterMiniWindowSessions,
  type MiniWindowSessionSection,
} from "./sessionFilter.js";

export {
  canSubmitMiniWindowDraft,
  clampImageGalleryIndex,
  collectMiniWindowImages,
  isMiniWindowComposerSubmitKey,
  isSafeMiniWindowExternalUrl,
  isSafeMiniWindowImageSrc,
  normalizeMiniWindowMessageParts,
  normalizeMiniWindowSessionOptions,
  toolStatusTone,
} from "./formatters.js";

export {
  segmentMiniWindowMessageParts,
  type MiniWindowContentSegment,
} from "./miniWindowContentModel.js";

export type {
  MiniWindowAttachmentReader,
  MiniWindowComposerActions,
  MiniWindowCuaActiveTaskView,
  MiniWindowCuaActions,
  MiniWindowCuaTaskBarState,
  MiniWindowImageAttachment,
  MiniWindowImageGenPayload,
  MiniWindowLabels,
  MiniWindowMessageItem,
  MiniWindowMessagePart,
  MiniWindowModelOption,
  MiniWindowModelProviderGroup,
  MiniWindowMoveSessionResult,
  MiniWindowPlatformActions,
  MiniWindowProjectFilter,
  MiniWindowProjectOption,
  MiniWindowResizeDirection,
  MiniWindowSendPayload,
  MiniWindowSessionOption,
  MiniWindowSessionViewMode,
  MiniWindowTaskGroupOption,
  MiniWindowToolCallSummary,
  MiniWindowVoiceInputState,
  ZCodeMiniWindowViewProps,
} from "./types.js";
