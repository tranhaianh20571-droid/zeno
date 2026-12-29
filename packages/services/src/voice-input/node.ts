// Host 侧实现入口，由 @zcode/services/node 转出。
export { createVoiceInputService, mapAsrErrorCode } from "./voiceInputService.js";
export { createRoutedVoiceInputService } from "./routedVoiceInputService.js";
export type {
  RoutedVoiceInputOptions,
  RoutedVoiceInputService,
} from "./routedVoiceInputService.js";
export { createOpenAiCompatibleVoiceInputService } from "./openAiCompatibleAsr.js";
export type {
  OpenAiCompatiblePartialSpeech,
  OpenAiCompatibleVoiceInputOptions,
  OpenAiCompatibleVoiceInputService,
} from "./openAiCompatibleAsr.js";
export type {
  OpenAiCompatibleTransport,
  OpenAiCompatibleVoiceInputConfig,
  NormalizedOpenAiCompatibleConfig,
} from "./openAiCompatibleConfig.js";
export {
  AsrConfigError,
  buildRealtimeWsUrl,
  buildSenseVoiceWsUrl,
  buildTranscriptionUrl,
  normalizeOpenAiCompatibleConfig,
} from "./openAiCompatibleConfig.js";
export {
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_MIN_AUDIO_BYTES,
  Pcm16AudioBuffer,
  encodePcm16Wav,
} from "./pcmWav.js";
export { redactSecrets } from "./asrSecrets.js";
export type {
  VoiceInputSocket,
  VoiceInputSocketFactory,
  VoiceInputSocketInit,
} from "./openAiCompatibleSocket.js";
