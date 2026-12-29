# voice-input-service

Composer 语音输入（`docs/chat/composer-voice-input.md`）与单屏画笔（工单 04）的本机 Host 服务：既保留官方 realtime ASR，也提供无需官方登录的 OpenAI 兼容 `/audio/transcriptions` 适配器。

- `IVoiceInputService`（通道 `voice-input`）：`start`、`sendAudio`、`finish`、`cancel`，结果经 `onEvent` 发出 `started` / `result`（整句快照，替换不追加）/ `completed` / `error`；可选 `getCapabilities()` 返回 `{ provider, streaming, earlyActionSupported, transport }`，供 UI 显示「安全抢跑不可用（说完后执行）」降级提示。
- `createVoiceInputService({ apiClient, getToken, resolveOrigin, createSocket })`（`node.ts`）：官方 ticket 请求走 `NodeApiClient`（带 `zcodejwttoken`，401 由全局登录失效流程处理）；WebSocket 经 Host 网络 transport。
- `createOpenAiCompatibleVoiceInputService(options)`（`node.ts`）：PCM16 在内存有界累积并封装 WAV，经 `createDynamicProxyFetch` 发往 `POST {baseUrl}/audio/transcriptions`；`transport` 支持 `http`（非流式）、`sse`（`stream=true`）、`realtime-ws`（`/v1/realtime`）、`sensevoice-ws`（本地 SenseVoice/FunASR WS）。流式 partial 通过注入的 `partialSpeech`（`isEnabled` / `onPartialSpeech` / `onFinalSpeech?`）转发给 `cuaBrainService.onPartialSpeech`；出错只发出 `error`，绝不静默改投官方 ASR 或其它端点。

不变量：

- 唯一数据源是当前会话；同一时间只有一个会话，新的 `start` 取消旧会话。旧会话的回调和事件直接丢弃。
- 每个 attempt 最多发出一个终态事件（`completed` 或 `error`）；`cancel` 后不再发出事件；`result` 永远是整句快照，不追加。
- 官方服务不设客户端超时，依赖服务端 start / idle / finish 超时；OpenAI 兼容适配器仅在显式配置 `requestTimeoutMs` 时超时（`upstream_timeout`），取消/外部 AbortSignal 立即中止请求。
- 日志不记录识别文本、音频、ticket、JWT；OpenAI 兼容适配器的 API Key 在日志与错误 detail 中统一经 `redactSecrets` 脱敏。
- `cuaVoiceEarlyAction` 与桌面语音态的判定由注入的 `partialSpeech.isEnabled()` 提供；本模块不依赖 Track C 实现。
- 只在桌面 base 连接暴露给 renderer，不进入远程 workspace RPC 合同和手机白名单。

## Track F 集成扩展（工单 04 §2.6.1）

- `createRoutedVoiceInputService`（`routedVoiceInputService.ts`，由 `services/node.ts` 在 `desktop-local` 注册为唯一 `IVoiceInputService`）：按 `voiceInputProvider` 在官方 ASR 与 OpenAI 兼容 ASR 之间选择底层实例；新 `start` 或切换 provider 时先取消另一侧活跃 attempt，维持全局单识别会话互斥。
- `voiceInputApiKey` 明文只存 `ICredentialService`（key `"voice-input:openai-compatible-api-key"`）；`setting.json` 仅存占位标记 `VOICE_INPUT_API_KEY_STORED_SENTINEL`（`"__credential_stored__"`）或空串，绝不落明文、不落日志。`ISettingService.update` 遇到非占位符的 `voiceInputApiKey` 时先写凭据库再落占位符；`get` 返回占位符供 UI 显示「已保存」。
- `IVoiceInputService.start` 的 `language` 参数兼容 `"zh-CN" | "en-US"`（类型扩展为 `string` 由实现收敛，或新增可选 `languageOverride`）：当未传时 OpenAI 适配器使用设置 `voiceInputLanguage`；`voiceInputLanguage === "auto"` 时 HTTP 表单不附 `language`（模型自动检测）。为不破坏既有调用与类型契约，`start` 参数保持 `{ attemptId: string; language: "zh-CN" | "en-US" }`，另增可选 `languageOverride?: string`（画笔/门面按 `voiceInputLanguage` 注入）。
- 桌面语音态 `desktopVoiceActive` 由门面内聚合并通过可选 `onVoiceActivityChange?(speaking: boolean)` 通知外部（Track F 用于 `cuaOverlayController.notifyVoiceSpeaking` 前台软暂停联动）。只有处于桌面语音态（画笔内语音录音或显式语音指挥态）且 `cuaVoiceEarlyAction !== false` 时，`result` 快照才转发给 `cuaBrainService.onPartialSpeech`；`completed` 调 `onFinalSpeech` 收敛重置计数；`error`/`cancel` 只清理语音态，不触发 final 收敛执行。OpenAI 适配器的 `partialSpeech` 钩子与门面事件转发二选一（OpenAI 走适配器内 `partialSpeech` 回调，门面只对官方 ASR 的 `result` 做转发），杜绝同一条 partial 重复触发。
- 非流式 HTTP（`voiceInputTransport === "http"`）时 `getCapabilities()` 返回 `streaming: false, earlyActionSupported: false`；UI 用 `resolveVoiceInputEarlyActionHint` 显示「安全抢跑不可用（说完后执行）」，不报错。
