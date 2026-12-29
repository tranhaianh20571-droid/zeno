// 浏览器安全的公共入口：只导出契约与纯类型/辅助。Renderer 经 @zcode/services 引到这里。
export { IVoiceInputService } from "./contract.js";
export type {
  VoiceInputCapabilities,
  VoiceInputErrorCode,
  VoiceInputEvent,
  VoiceInputProviderKind,
  VoiceInputStreamingTransport,
} from "./contract.js";
export {
  isVoiceInputEarlyActionSupported,
  resolveVoiceInputEarlyActionHint,
} from "./capabilities.js";
export type { VoiceInputEarlyActionHint } from "./capabilities.js";
export { createRoutedVoiceInputService } from "./routedVoiceInputService.js";
export type {
  LocalSenseVoiceEndpointError,
  LocalSenseVoiceEndpointErrorCode,
  LocalSenseVoiceEndpointResolution,
  LocalSenseVoiceEndpointResult,
  LocalSenseVoiceHostBridge,
  RoutedVoiceBrainPort,
  RoutedVoiceInputOptions,
  RoutedVoiceInputService,
  RoutedVoiceProvider,
} from "./routedVoiceInputService.js";
export {
  LOCAL_SENSEVOICE_DEFAULT_LANGUAGE,
  LOCAL_SENSEVOICE_MANIFEST_VERSION,
  LOCAL_SENSEVOICE_MODEL_VERSION,
  LOCAL_SENSEVOICE_NOTICE_TEXT,
  LOCAL_SENSEVOICE_SHERPA_ONNX_VERSION,
  LOCAL_SENSEVOICE_SUPPORTED_LANGUAGES,
  LOCAL_SENSEVOICE_TOOL_ID,
  LOCAL_SENSEVOICE_VAD_VERSION,
  LOCAL_SENSEVOICE_WIN32_X64_MANIFEST,
  collectLocalSenseVoiceExpectedFiles,
  getLocalSenseVoiceManifest,
  verifyLocalSenseVoiceManifestIntegrity,
} from "./localSenseVoiceManifest.js";
export type {
  LocalSenseVoiceArch,
  LocalSenseVoiceArchiveFormat,
  LocalSenseVoiceArtifact,
  LocalSenseVoiceLanguage,
  LocalSenseVoiceLicenseId,
  LocalSenseVoiceManifest,
  LocalSenseVoicePlatform,
  LocalSenseVoiceResolvedRuntime,
  LocalSenseVoiceUpstreamProtocolNotes,
} from "./localSenseVoiceManifest.js";
