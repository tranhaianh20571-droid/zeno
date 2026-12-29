/**
 * 语音输入 API Key 凭据存储与设置适配（工单 04 §2.6 Track F）。
 *
 * 安全约束：
 * - API Key 明文只写 ICredentialService（系统密钥库/加密存储），setting.json 只保存占位标记
 *   VOICE_INPUT_API_KEY_STORED_SENTINEL；绝不写明文到 setting.json，也不写日志；
 * - 对 renderer RPC 暴露的 credentialService.load/delete 拒绝该 key（见 restrictVoiceApiKeyCredentialRpc），
 *   防止任意 renderer 脚本读取明文；save 也只允许经 ISettingService.update 走统一校验。
 */
import {
  VOICE_INPUT_API_KEY_CREDENTIAL_KEY,
  VOICE_INPUT_API_KEY_STORED_SENTINEL,
  type AppSettings,
} from "@zcode/shared";
import type { ICredentialService } from "../credential/credential.js";
import type { ISettingService } from "../setting/setting.js";
import type { OpenAiCompatibleTransport } from "./openAiCompatibleConfig.js";

export const VOICE_API_KEY_RPC_FORBIDDEN_MESSAGE = "Voice API key is host-private; update via settings";

export async function resolveStoredVoiceApiKey(
  settings: Pick<AppSettings, "voiceInputApiKey">,
  credentialService: Pick<ICredentialService, "load">,
): Promise<string> {
  const raw = typeof settings.voiceInputApiKey === "string" ? settings.voiceInputApiKey.trim() : "";
  if (raw && raw !== VOICE_INPUT_API_KEY_STORED_SENTINEL) return raw;
  try {
    const stored = await credentialService.load(VOICE_INPUT_API_KEY_CREDENTIAL_KEY);
    return stored?.trim() ?? "";
  } catch {
    return "";
  }
}

/** 包装 ISettingService：voiceInputApiKey 非空新值落加密凭据库，setting.json 只写占位标记。 */
export function wrapSettingServiceForVoiceApiKey(
  base: ISettingService & { onDidUpdate?: (listener: (event: { keys: readonly (keyof AppSettings)[] }) => void) => () => void },
  credentialService: Pick<ICredentialService, "load" | "save" | "delete">,
): typeof base {
  const wrapped: typeof base = {
    ...base,
    async get() {
      const settings = await base.get();
      return {
        ...settings,
        voiceInputApiKey: await resolveStoredVoiceApiKey(settings, credentialService)
          ? VOICE_INPUT_API_KEY_STORED_SENTINEL
          : "",
      };
    },
    async update(patch, expectedAccountSettings) {
      if (!Object.prototype.hasOwnProperty.call(patch, "voiceInputApiKey")) {
        if (expectedAccountSettings) return base.update(patch, expectedAccountSettings);
        return base.update(patch);
      }
      const next = { ...patch };
      const raw = typeof patch.voiceInputApiKey === "string" ? patch.voiceInputApiKey.trim() : "";
      if (!raw || raw === VOICE_INPUT_API_KEY_STORED_SENTINEL) {
        // 空输入或占位符：保持已存 Key 不变，不在 setting.json 落明文。
        delete next.voiceInputApiKey;
      } else if (raw === "__clear__") {
        await credentialService.delete(VOICE_INPUT_API_KEY_CREDENTIAL_KEY);
        next.voiceInputApiKey = "";
      } else {
        await credentialService.save(VOICE_INPUT_API_KEY_CREDENTIAL_KEY, raw);
        next.voiceInputApiKey = VOICE_INPUT_API_KEY_STORED_SENTINEL;
      }
      if (expectedAccountSettings) return base.update(next, expectedAccountSettings);
      return base.update(next);
    },
  };
  if (base.onDidUpdate) {
    wrapped.onDidUpdate = (listener) => base.onDidUpdate!(listener);
  }
  return wrapped;
}

/** 对 RPC 通道隐藏 voiceInputApiKey 的明文读取；本机 Host 内部继续直接用原始 credentialService。 */
export function restrictVoiceApiKeyCredentialRpc(service: ICredentialService): ICredentialService {
  const guardLoad = (key: string): void => {
    if (key === VOICE_INPUT_API_KEY_CREDENTIAL_KEY) {
      throw new Error(VOICE_API_KEY_RPC_FORBIDDEN_MESSAGE);
    }
  };
  return {
    ...service,
    async load(key) {
      guardLoad(key);
      return service.load(key);
    },
    async save(key, value) {
      guardLoad(key);
      return service.save(key, value);
    },
    async delete(key) {
      guardLoad(key);
      return service.delete(key);
    },
  };
}

export function resolveVoiceInputTransportSetting(
  settings: Pick<AppSettings, "voiceInputTransport" | "voiceInputBaseUrl">,
): OpenAiCompatibleTransport {
  const t = settings.voiceInputTransport;
  if (t === "sse" || t === "realtime-ws" || t === "sensevoice-ws" || t === "http") return t;
  return "http";
}
