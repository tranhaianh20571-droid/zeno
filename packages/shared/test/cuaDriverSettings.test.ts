import { describe, expect, it } from "vitest";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
} from "../src/validationAppSettings.js";
import {
  CUA_DISABLED_ERROR_CODE,
  CUA_LEGACY_OFFICIAL_PLUGIN_ID,
  CUA_SHORTCUT_DEFAULTS,
  createCuaDisabledActionResult,
  createCuaDisabledError,
  resolveLegacyCuaEnabledMigration,
} from "../src/cuaDriver.js";

describe("旧 setting.json 宽容解析与 entryDecider 移除", () => {
  it("含已移除 entryDecider 字段的旧设置可无错解析并剥离该键，其余 CUA 默认值正确", () => {
    const parsed = appSettingsSchema.parse({
      locale: "zh-CN",
      entryDecider: {
        enabled: true,
        providerId: "provider-a",
        model: "decider-model",
        timeoutMs: 1500,
        confidenceThreshold: 0.75,
        endpointPath: "/api/v1/decisions",
      },
    });
    expect(parsed).not.toHaveProperty("entryDecider");
    expect(parsed.cuaEnabled).toBe(false);
    expect(parsed.cuaEnabledMigrationInitialized).toBe(false);
    expect(parsed.cuaKeepAliveMinutes).toBe(3);
    expect(parsed.cuaShowVirtualCursor).toBe(true);
    expect(parsed.cuaVoiceEarlyAction).toBe(true);
    expect(parsed.cuaInkLegend).toBe("");
    expect(parsed.cuaInkBrushColor).toBe("#ff3b30");
    expect(parsed.cuaInkBrushWidth).toBe(4);
    expect(parsed.cuaShortcuts).toEqual(CUA_SHORTCUT_DEFAULTS);
    expect(parsed.cuaMiniWindowEnabled).toBe(true);
    expect(parsed.voiceInputProvider).toBe("official");
    expect(parsed.voiceInputLanguage).toBe("zh-CN");
  });

  it("旧 enabledPlugins[computer-use@zcode-plugins-official]=true 首次迁移为 cuaEnabled=true", () => {
    const parsed = appSettingsSchema.parse({
      enabledPlugins: { [CUA_LEGACY_OFFICIAL_PLUGIN_ID]: true },
    });
    expect(parsed.cuaEnabled).toBe(true);
    expect(parsed.cuaEnabledMigrationInitialized).toBe(true);
  });

  it("显式 cuaEnabled 不被旧插件开关覆盖，只补迁移标记", () => {
    const parsed = appSettingsSchema.parse({
      cuaEnabled: false,
      enabledPlugins: { [CUA_LEGACY_OFFICIAL_PLUGIN_ID]: true },
    });
    expect(parsed.cuaEnabled).toBe(false);
    expect(parsed.cuaEnabledMigrationInitialized).toBe(true);
  });

  it("patch 支持新字段；cuaVisualModel 空串删除哨兵归一为 undefined；旧 entryDecider patch 被剥离", () => {
    const patch = appSettingsPatchSchema.parse({
      cuaEnabled: true,
      cuaKeepAliveMinutes: 5,
      cuaVisualModel: { providerId: "p1", model: "m1" },
      cuaInkBrushWidth: 8,
      cuaShortcuts: { miniWindow: "Ctrl+Shift+M" },
      cuaMiniWindowGeometry: { x: 10, y: 20, width: 400, height: 300 },
      voiceInputProvider: "openai-compatible",
      voiceInputBaseUrl: "https://api.example.com/v1",
      voiceInputApiKey: "sk-test",
      voiceInputModel: "whisper-1",
      entryDecider: { enabled: true },
    });
    expect(patch).not.toHaveProperty("entryDecider");
    expect(patch.cuaEnabled).toBe(true);
    expect(patch.cuaMiniWindowGeometry).toEqual({
      x: 10,
      y: 20,
      width: 400,
      height: 300,
      pinned: true,
    });

    const current = appSettingsSchema.parse({});
    const cleared = appSettingsSchema.parse({ ...current, cuaVisualModel: "" });
    expect(cleared.cuaVisualModel).toBeUndefined();

    const invalidKeepAlive = appSettingsSchema.parse({ cuaKeepAliveMinutes: 99 });
    expect(invalidKeepAlive.cuaKeepAliveMinutes).toBe(3);
    const invalidBrushWidth = appSettingsSchema.parse({ cuaInkBrushWidth: 0 });
    expect(invalidBrushWidth.cuaInkBrushWidth).toBe(4);
  });

  it("旧 settings.json 残留的小浮窗开关与几何字段仍宽容解析且不报错", () => {
    const parsed = appSettingsSchema.parse({
      cuaMiniWindowEnabled: false,
      cuaMiniWindowGeometry: { x: 120, y: 80, width: 420, height: 320, pinned: false },
    });
    expect(parsed.cuaMiniWindowEnabled).toBe(false);
    expect(parsed.cuaMiniWindowGeometry).toEqual({
      x: 120,
      y: 80,
      width: 420,
      height: 320,
      pinned: false,
    });
    expect(parsed.cuaInkMiddleClickToggle).toBe(true);

    const patch = appSettingsPatchSchema.parse({ cuaMiniWindowEnabled: true });
    expect(patch.cuaMiniWindowEnabled).toBe(true);
  });

  it("关闭时返回结构化 disabled 结果与错误码", () => {
    expect(createCuaDisabledError()).toMatchObject({ code: CUA_DISABLED_ERROR_CODE });
    expect(createCuaDisabledActionResult()).toMatchObject({
      status: "refused",
      deliveryMode: "background",
      path: "none",
      possiblySent: false,
      error: { code: CUA_DISABLED_ERROR_CODE },
    });
  });

  it("resolveLegacyCuaEnabledMigration 只迁移一次且不覆盖显式值语义", () => {
    expect(
      resolveLegacyCuaEnabledMigration({
        cuaEnabledMigrationInitialized: true,
        legacyComputerUsePluginEnabled: true,
      }),
    ).toBeNull();
    expect(
      resolveLegacyCuaEnabledMigration({
        cuaEnabledMigrationInitialized: false,
        legacyComputerUsePluginEnabled: true,
      }),
    ).toEqual({ cuaEnabled: true, cuaEnabledMigrationInitialized: true });
    expect(
      resolveLegacyCuaEnabledMigration({
        cuaEnabledMigrationInitialized: false,
        legacyComputerUsePluginEnabled: false,
      }),
    ).toEqual({ cuaEnabled: false, cuaEnabledMigrationInitialized: true });
  });
});
