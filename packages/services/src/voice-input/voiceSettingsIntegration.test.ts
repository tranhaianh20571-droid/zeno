import { describe, expect, it, vi } from "vitest";
import {
  VOICE_INPUT_API_KEY_CREDENTIAL_KEY,
  VOICE_INPUT_API_KEY_STORED_SENTINEL,
} from "@zcode/shared";
import {
  VOICE_API_KEY_RPC_FORBIDDEN_MESSAGE,
  resolveStoredVoiceApiKey,
  resolveVoiceInputTransportSetting,
  restrictVoiceApiKeyCredentialRpc,
  wrapSettingServiceForVoiceApiKey,
} from "./voiceSettingsIntegration.js";

function createBaseSettings(initialKey = "") {
  let settings: Record<string, unknown> = { voiceInputApiKey: initialKey };
  return {
    getSettings: () => settings,
    service: {
      async get() {
        return settings as never;
      },
      async update(patch: Record<string, unknown>) {
        settings = { ...settings, ...patch };
      },
    },
  };
}

describe("语音 API Key 加密凭据存储与设置适配（工单 04）", () => {
  it("新输入的 Key 只写加密凭据库，setting.json 仅落占位标记；UI get 返回占位符；Host 读回真实 Key", async () => {
    const base = createBaseSettings();
    const store = new Map<string, string>();
    const creds = {
      load: vi.fn(async (k: string) => store.get(k) ?? null),
      save: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
      }),
      delete: vi.fn(async (k: string) => {
        store.delete(k);
      }),
    };
    const wrapped = wrapSettingServiceForVoiceApiKey(base.service as never, creds);

    await wrapped.update({ voiceInputApiKey: "sk-secret-real-key-123" } as never);
    expect(creds.save).toHaveBeenCalledWith(VOICE_INPUT_API_KEY_CREDENTIAL_KEY, "sk-secret-real-key-123");
    expect(base.getSettings().voiceInputApiKey).toBe(VOICE_INPUT_API_KEY_STORED_SENTINEL);

    const publicSettings = await wrapped.get();
    expect(publicSettings.voiceInputApiKey).toBe(VOICE_INPUT_API_KEY_STORED_SENTINEL);
    expect(JSON.stringify(publicSettings)).not.toContain("sk-secret-real-key-123");

    const real = await resolveStoredVoiceApiKey(await wrapped.get(), creds);
    expect(real).toBe("sk-secret-real-key-123");
  });

  it("空输入或占位符不覆盖已存 Key；空库时返回空 Key；__clear__ 清除凭据", async () => {
    const base = createBaseSettings();
    const store = new Map<string, string>([[VOICE_INPUT_API_KEY_CREDENTIAL_KEY, "existing-key"]]);
    const creds = {
      load: vi.fn(async (k: string) => store.get(k) ?? null),
      save: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
      }),
      delete: vi.fn(async (k: string) => {
        store.delete(k);
      }),
    };
    const wrapped = wrapSettingServiceForVoiceApiKey(base.service as never, creds);

    await wrapped.update({ voiceInputApiKey: "" } as never);
    await wrapped.update({ voiceInputApiKey: VOICE_INPUT_API_KEY_STORED_SENTINEL } as never);
    expect(creds.save).not.toHaveBeenCalled();
    expect(store.get(VOICE_INPUT_API_KEY_CREDENTIAL_KEY)).toBe("existing-key");

    await wrapped.update({ voiceInputApiKey: "__clear__" } as never);
    expect(store.has(VOICE_INPUT_API_KEY_CREDENTIAL_KEY)).toBe(false);
    expect(await resolveStoredVoiceApiKey({ voiceInputApiKey: "" }, creds)).toBe("");
  });

  it("RPC 层拦截 voice-input API Key 的 load/save/delete，其他凭据不受影响", async () => {
    const creds = {
      load: vi.fn(async (k: string) => `val-${k}`),
      save: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    };
    const guarded = restrictVoiceApiKeyCredentialRpc(creds as never);
    await expect(guarded.load(VOICE_INPUT_API_KEY_CREDENTIAL_KEY)).rejects.toThrow(
      VOICE_API_KEY_RPC_FORBIDDEN_MESSAGE,
    );
    await expect(guarded.save(VOICE_INPUT_API_KEY_CREDENTIAL_KEY, "x")).rejects.toThrow(
      VOICE_API_KEY_RPC_FORBIDDEN_MESSAGE,
    );
    await expect(guarded.delete(VOICE_INPUT_API_KEY_CREDENTIAL_KEY)).rejects.toThrow(
      VOICE_API_KEY_RPC_FORBIDDEN_MESSAGE,
    );
    expect(await guarded.load("other-key")).toBe("val-other-key");
  });

  it("resolveVoiceInputTransportSetting 默认 http，透传 4 种合法流式传输", () => {
    expect(resolveVoiceInputTransportSetting({})).toBe("http");
    expect(resolveVoiceInputTransportSetting({ voiceInputTransport: "sse" })).toBe("sse");
    expect(resolveVoiceInputTransportSetting({ voiceInputTransport: "realtime-ws" })).toBe("realtime-ws");
    expect(resolveVoiceInputTransportSetting({ voiceInputTransport: "sensevoice-ws" })).toBe("sensevoice-ws");
  });
});
