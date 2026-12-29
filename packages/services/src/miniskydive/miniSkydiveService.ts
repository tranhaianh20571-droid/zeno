/**
 * Host MiniSkydiveService：只服务用户本人的 MiniSkydive 独立可选扩展，与主 Agent CuaTask 队列彻底解绑。
 *
 * 唯一职责：
 * 1. 将 Host 内存态解析的主/备/实时模型（含 API Key）与 ASR/VAD/TTS/Agent 配置，经已鉴权 loopback
 *    Bearer `POST /v1/config` 注入 Python skydive_agent（绝不落盘、绝不写日志、绝不暴露给 Renderer）；
 * 2. 横栏直连 `WS /v1/session` 不可用时的文本提交 / 停止兜底（调用 Python HTTP 接口，不进入 CuaTask 队列、
 *    不广播 `CUA_RUNTIME_STATE_BROADCAST_CHANNEL`）。
 */
export interface MiniSkydiveModelConfig {
  dialect: "openai_responses" | "openai" | "deepseek" | "kimi" | "openai_realtime" | "gemini_live";
  baseUrl: string;
  model: string;
  apiKey?: string;
}

export interface MiniSkydiveFullSettingsSnapshot {
  locale?: string;
  replyLanguage?: string;
  miniSkydiveEnabled?: boolean;
  miniSkydiveProactiveScreenWatch?: boolean;
  miniSkydiveEarlyActionOnPartial?: boolean;
  miniSkydiveSlowBashEnabled?: boolean;
  miniSkydivePersistentDesktopMemory?: boolean;
  miniSkydiveShowVirtualCursor?: boolean;
  miniSkydiveDisplayTarget?: string;
  miniSkydiveVadBackend?: "energy" | "silero";
  miniSkydiveVadHangoverMs?: number;
  miniSkydiveAsrMode?: "ws" | "local" | "http";
  miniSkydiveAsrLocalProfile?: "sensevoice-small" | "paraformer-zh" | "whisper-small";
  miniSkydiveTtsEnabled?: boolean;
  miniSkydiveTtsMode?: "native" | "http";
}

export interface MiniSkydiveServiceOptions {
  /** 从 Main 控制桥获取 MiniSkydive HTTP 端点与一次性 Token（Main 内部会校验 miniSkydiveEnabled） */
  ensureStarted: () => Promise<{ url: string; token: string }>;
  /** 解析主视觉模型（内存态，含 apiKey/baseUrl/dialect）；调用方可忽略 sessionId 按会话缓存 */
  resolveModelConfig: (originSessionId?: string) => Promise<MiniSkydiveModelConfig | null>;
  resolveFallbackModelConfig?: () => Promise<MiniSkydiveModelConfig | null>;
  resolveRealtimeModelConfig?: () => Promise<MiniSkydiveModelConfig | null>;
  resolveAsrConfig?: () => Promise<{
    mode: "ws" | "http" | "local";
    endpoint?: string;
    model?: string;
    apiKey?: string;
    localProfile?: string;
  } | null>;
  getSettings: () => Promise<MiniSkydiveFullSettingsSnapshot>;
  /** 可选：仅 desktop-local 返回 true（远端 / standalone fail-closed） */
  isAllowedAuthority?: () => boolean;
  logger?: {
    info?(message: string, fields?: Record<string, unknown>): void;
    warn?(message: string, fields?: Record<string, unknown>): void;
  };
}

export interface MiniSkydiveService {
  syncConfig(): Promise<void>;
  /** 横栏 WS 不可用兜底：直接投递到 Python `/v1/input/text`（携带全新 session 上下文）。 */
  submitPrompt(text: string): Promise<{ ok: boolean; error?: string }>;
  /** 横栏停止兜底：停止当前 Python 会话。 */
  stopTask(): Promise<{ ok: boolean; error?: string }>;
  dispose(): void;
}

export function buildMiniSkydiveConfigPayload(params: {
  settings: MiniSkydiveFullSettingsSnapshot;
  modelCfg: MiniSkydiveModelConfig | null;
  fallbackCfg: MiniSkydiveModelConfig | null;
  realtimeCfg: MiniSkydiveModelConfig | null;
  asrCfg: {
    mode: "ws" | "http" | "local";
    endpoint?: string;
    model?: string;
    apiKey?: string;
    localProfile?: string;
  } | null;
}): Record<string, unknown> {
  const { settings, modelCfg, fallbackCfg, realtimeCfg, asrCfg } = params;
  // 配置了 OpenAI Realtime / Gemini Live 时作为主 llm 激活 llm/realtime_bridge.py。
  const effectivePrimary = realtimeCfg ?? modelCfg;
  const payload: Record<string, unknown> = {
    ...(settings.locale?.trim() ? { locale: settings.locale.trim() } : {}),
    ...(settings.replyLanguage?.trim() ? { reply_language: settings.replyLanguage.trim() } : {}),
    proactive_screen_watch: settings.miniSkydiveProactiveScreenWatch === true,
    early_action_on_partial: settings.miniSkydiveEarlyActionOnPartial !== false,
    allow_slow_bash: settings.miniSkydiveSlowBashEnabled !== false,
    virtual_cursor: settings.miniSkydiveShowVirtualCursor !== false,
    prefill_on_rollover: true,
    persistent_desktop_memory: settings.miniSkydivePersistentDesktopMemory !== false,
    restore_recent_memory: settings.miniSkydivePersistentDesktopMemory !== false,
    ...(settings.miniSkydiveDisplayTarget ? { display_target: settings.miniSkydiveDisplayTarget } : {}),
    vad: {
      backend: settings.miniSkydiveVadBackend ?? "energy",
      hangover_ms: settings.miniSkydiveVadHangoverMs ?? 450,
    },
    tts: {
      enabled: settings.miniSkydiveTtsEnabled === true,
      mode: settings.miniSkydiveTtsMode ?? "native",
    },
  };
  if (effectivePrimary) {
    payload.llm = {
      dialect: effectivePrimary.dialect,
      base_url: effectivePrimary.baseUrl,
      model: effectivePrimary.model,
      ...(effectivePrimary.apiKey ? { api_key: effectivePrimary.apiKey } : {}),
      ...(fallbackCfg
        ? {
            fallback_base_url: fallbackCfg.baseUrl,
            fallback_model: fallbackCfg.model,
            ...(fallbackCfg.apiKey ? { fallback_api_key: fallbackCfg.apiKey } : {}),
          }
        : {}),
    };
  }
  const desiredAsrMode = settings.miniSkydiveAsrMode ?? asrCfg?.mode ?? "ws";
  payload.asr = {
    mode: desiredAsrMode,
    local_profile: settings.miniSkydiveAsrLocalProfile ?? asrCfg?.localProfile ?? "sensevoice-small",
    ...(asrCfg?.endpoint ? { endpoint: asrCfg.endpoint } : {}),
    ...(asrCfg?.model ? { model: asrCfg.model } : {}),
    ...(asrCfg?.apiKey ? { api_key: asrCfg.apiKey } : {}),
  };
  return payload;
}

export function createMiniSkydiveService(options: MiniSkydiveServiceOptions): MiniSkydiveService {
  let disposed = false;

  const assertAllowed = async (): Promise<void> => {
    if (disposed) throw new Error("MiniSkydive service disposed");
    if (options.isAllowedAuthority && !options.isAllowedAuthority()) {
      throw new Error("MiniSkydive is only available on desktop-local authority");
    }
    const settings = await options.getSettings().catch(() => ({}) as MiniSkydiveFullSettingsSnapshot);
    if (settings.miniSkydiveEnabled !== true) {
      throw new Error("MiniSkydive is disabled (miniSkydiveEnabled=false)");
    }
  };

  const pushConfig = async (endpoint: { url: string; token: string }): Promise<void> => {
    const settings = await options.getSettings().catch(() => ({}) as MiniSkydiveFullSettingsSnapshot);
    const [modelCfg, fallbackCfg, realtimeCfg, asrCfg] = await Promise.all([
      options.resolveModelConfig().catch(() => null),
      options.resolveFallbackModelConfig?.().catch(() => null) ?? Promise.resolve(null),
      options.resolveRealtimeModelConfig?.().catch(() => null) ?? Promise.resolve(null),
      options.resolveAsrConfig?.().catch(() => null) ?? Promise.resolve(null),
    ]);
    if (!modelCfg && !realtimeCfg) {
      throw new Error(
        "No vision model configured for MiniSkydive (set miniSkydiveVisualModel or select a session model).",
      );
    }
    const payload = buildMiniSkydiveConfigPayload({
      settings,
      modelCfg,
      fallbackCfg,
      realtimeCfg,
      asrCfg,
    });
    const cfgRes = await fetch(`${endpoint.url}/v1/config`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${endpoint.token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!cfgRes.ok) {
      throw new Error(`MiniSkydive /v1/config failed: HTTP ${cfgRes.status}`);
    }
  };

  const syncConfig = async (): Promise<void> => {
    await assertAllowed();
    const endpoint = await options.ensureStarted();
    await pushConfig(endpoint);
  };

  const submitPrompt = async (text: string): Promise<{ ok: boolean; error?: string }> => {
    const goal = text.trim();
    if (!goal) return { ok: false, error: "empty" };
    try {
      await assertAllowed();
      const ep = await options.ensureStarted();
      // 若服务刚启动，先确保模型配置已注入再发指令。
      await pushConfig(ep).catch(() => undefined);
      const res = await fetch(`${ep.url}/v1/input/text`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ep.token}`,
        },
        body: JSON.stringify({
          session_id: `bar_${Date.now().toString(36)}`,
          text: goal,
          wait: false,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const stopTask = async (): Promise<{ ok: boolean; error?: string }> => {
    try {
      await assertAllowed();
      const ep = await options.ensureStarted();
      const res = await fetch(`${ep.url}/v1/control/stop`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ep.token}`,
        },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(3_000),
      });
      return { ok: res.ok };
    } catch {
      // 子进程可能已退出
      return { ok: false };
    }
  };

  const dispose = (): void => {
    disposed = true;
  };

  return { syncConfig, submitPrompt, stopTask, dispose };
}
