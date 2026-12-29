import { ServiceChannels } from "@zcode/shared";
import type { Event } from "@zcode/rpc";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * 语音输入失败原因（docs/chat/composer-voice-input.md「服务端失败」）。
 * UI 只按这里的分类给提示，不感知 zcode-server 的原始错误码。
 */
export type VoiceInputErrorCode =
  | "network"
  /** 经 HTTP 代理时，WS 在 started 前非正常关闭：服务端的 error / close 帧没有到达客户端 */
  | "proxy"
  | "unauthorized"
  | "rate_limited"
  | "unavailable"
  | "upstream_timeout"
  | "audio_limit_exceeded"
  | "audio_too_short"
  | "failed";

export type VoiceInputEvent =
  | { attemptId: string; type: "started" }
  /** text 是本次识别的完整快照，替换上一条，不追加 */
  | { attemptId: string; type: "result"; text: string }
  | { attemptId: string; type: "completed"; text: string }
  | { attemptId: string; type: "error"; code: VoiceInputErrorCode };

export type VoiceInputProviderKind =
  | "official"
  | "openai-compatible"
  | "local-sensevoice";

export type VoiceInputStreamingTransport =
  | "official-realtime-ws"
  | "openai-http"
  | "openai-sse"
  | "openai-realtime-ws"
  | "openai-sensevoice-ws"
  | "sensevoice-ws";

/**
 * 当前语音服务的能力标志（工单 04 §2.6）。
 * streaming=false 时录音过程中不会出现 result 快照，UI 需提示「安全抢跑不可用（说完后执行）」。
 */
export interface VoiceInputCapabilities {
  provider: VoiceInputProviderKind;
  /** 是否会在录音过程中发出 result 整句快照（流式 partial） */
  streaming: boolean;
  /** 是否支持流式语音安全抢跑（依赖 streaming） */
  earlyActionSupported: boolean;
  transport: VoiceInputStreamingTransport;
}

/**
 * 桌面本机 Host 的语音输入服务：申请 ASR ticket 并通过 WebSocket 转发 PCM16 音频。
 * 同一时间只有一个会话；新的 start 会取消上一个。只在桌面 base 连接注册给 renderer。
 * OpenAI 兼容适配器复用同一契约（start/sendAudio/finish/cancel + result 整句快照）。
 */
export interface IVoiceInputService {
  readonly onEvent: Event<VoiceInputEvent>;
  /** 立即返回；连接结果通过 onEvent 的 started / error 通知 */
  start(params: {
    attemptId: string;
    language: "zh-CN" | "en-US";
    /** 工单 04：显式语言覆盖（ISO 码或 "auto" 自动检测）；未传时按 language 参数 */
    languageOverride?: string;
  }): Promise<void>;
  /** 16kHz 单声道 PCM16LE；started 之前到达的音频按顺序缓存 */
  sendAudio(params: { attemptId: string; chunk: Uint8Array }): Promise<void>;
  /** 结束录音，等待 completed */
  finish(params: { attemptId: string }): Promise<void>;
  /** 取消识别，不再发出该 attempt 的事件 */
  cancel(params: { attemptId: string }): Promise<void>;
  /**
   * 可选：查询流式/安全抢跑能力。官方与 OpenAI 兼容实现均提供；
   * 未实现的服务（如旧 mock）由调用方按不支持流式处理。
   */
  getCapabilities?(): Promise<VoiceInputCapabilities>;
}

export const IVoiceInputService = createServiceDescriptor<IVoiceInputService>(
  ServiceChannels.VoiceInput,
);
