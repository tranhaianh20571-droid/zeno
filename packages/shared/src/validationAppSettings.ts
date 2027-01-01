/* oxlint-disable eslint(max-lines) -- AppSettings schema 聚合历史迁移、默认值和 patch 校验，拆分会削弱设置迁移的单一入口。 */
import { z } from "zod";
import {
  appToolSearchModeSchema,
  DEFAULT_APP_TOOL_SEARCH_MODE,
  DEFAULT_GOVERNANCE_MODE,
  DEFAULT_NEW_SESSION_PERMISSION_MODE,
  defaultGovernanceModeSchema,
  defaultPermissionModeSchema,
} from "./app-runtime-preferences.js";
import { SUPPORTED_LOCALES } from "./protocol.js";
import { resolvePersistedUiLocale, resolvePersistedUiLocalePreference } from "./locale.js";
import { REMOTE_ASSET_INSTALL_MODES } from "./remoteAssetInstallMode.js";
import { isKnownRemoteResourcePackageId } from "./remoteResourcePackages.js";
import { wslUserSchema } from "./wslUserValidation.js";
import { desktopWallpaperSettingsSchema } from "./desktop-wallpaper/index.js";
import { ZCODE_ENABLED_AGENT_PROVIDERS } from "./zcode-agent-policy.js";
import { DYNAMIC_WORKFLOW_MODES } from "./dynamic-workflow-feature.js";
import { normalizeZCodeEndpointOrigin } from "./zcodeEndpoint.js";
import {
  DEFAULT_EMBEDDED_BROWSER_VIEWPORT_PREFERENCE,
  embeddedBrowserViewportPreferenceSchema,
} from "./browser-use/command-metadata.js";
import {
  DEFAULT_BROWSER_USE_DEFAULT_BROWSER,
  browserUseDefaultBrowserSchema,
} from "./browser-use/backend.js";
import { providerFamilyConnectionSelectionSettingsSchema } from "./provider-family-connection-selection.js";
import {
  connectionProfileSchema,
  sourceServerRecordSchema,
  sourceServerWorkspaceHistoryEntrySchema,
} from "./source-server/contracts.js";
import {
  CUA_INK_BRUSH_COLOR_DEFAULT,
  CUA_INK_QUICK_COLORS_DEFAULT,
  CUA_INK_BRUSH_WIDTH_DEFAULT,
  CUA_INK_BRUSH_WIDTH_MAX,
  CUA_INK_BRUSH_WIDTH_MIN,
  CUA_INK_LEGEND_MAX_LENGTH,
  CUA_LEGACY_OFFICIAL_PLUGIN_ID,
  CUA_KEEP_ALIVE_DEFAULT_MINUTES,
  CUA_KEEP_ALIVE_MAX_MINUTES,
  CUA_KEEP_ALIVE_MIN_MINUTES,
  CUA_MINI_WINDOW_MIN_HEIGHT,
  CUA_MINI_WINDOW_MIN_WIDTH,
  CUA_SHORTCUT_DEFAULTS,
  miniSkydiveBarGeometrySchema,
  VOICE_INPUT_LANGUAGE_DEFAULT,
  VOICE_INPUT_PROVIDER_DEFAULT,
  VOICE_INPUT_TRANSPORT_DEFAULT,
  voiceInputProviderSchema,
  voiceInputTransportSchema,
} from "./cuaDriver.js";
import {
  DEFAULT_IMAGE_GENERATION_SETTINGS,
  imageGenerationSettingsSchema,
} from "./imageGeneration.js";
import { DEFAULT_WEB_SEARCH_SETTINGS, webSearchSettingsSchema } from "./webSearch.js";

/** 引导职业枚举；单独导出供 onboarding 记录回填 settings 时做窄化校验。 */
const appSettingsOccupationSchema = z.enum([
  "office",
  "developer",
  "independent",
  "infrastructure",
  "product",
  "design",
  "student",
  "creator",
  "operations",
  "marketing",
  "finance",
  "accounting",
  "legal",
  "other",
]);
export const appSettingsOccupationEnum = appSettingsOccupationSchema;

const nonEmptyStringSchema = z.string().trim().min(1);

export const localeSchema = z.enum(SUPPORTED_LOCALES);
export const localePreferenceSchema = z.enum(["system", ...SUPPORTED_LOCALES]);
/** Agent 回复语言：用户自由输入的语言名，见 docs/i18n/agent-reply-language.md。 */
export const REPLY_LANGUAGE_MAX_LENGTH = 256;
export const replyLanguageSchema = z.string().trim().min(1).max(REPLY_LANGUAGE_MAX_LENGTH);
const zcodeInteractionBehaviorSchema = z.enum(["queue", "guide"]);
const cuaVisualModelSettingsSchema = z.preprocess(
  // 空串/null 是「跟随当前会话视觉模型」的删除哨兵：patch 可携带，完整解析时归一为 undefined。
  (value) => (value === "" || value === null ? undefined : value),
  z
    .object({
      providerId: z.string().trim().min(1).max(256),
      model: z.string().trim().min(1).max(256),
    })
    .strict()
    .optional(),
);
const cuaShortcutsSettingsSchema = z
  .object({
    miniWindow: z.string().trim().min(1).max(64).default(CUA_SHORTCUT_DEFAULTS.miniWindow),
    screenInk: z.string().trim().min(1).max(64).default(CUA_SHORTCUT_DEFAULTS.screenInk),
    inkPalette: z.string().trim().min(1).max(64).default(CUA_SHORTCUT_DEFAULTS.inkPalette),
    inkClear: z.string().trim().min(1).max(64).default(CUA_SHORTCUT_DEFAULTS.inkClear),
    voiceCommand: z.string().trim().min(1).max(64).default(CUA_SHORTCUT_DEFAULTS.voiceCommand),
    feedbackBar: z.string().trim().min(1).max(64).default(CUA_SHORTCUT_DEFAULTS.feedbackBar),
  })
  .strict();
const miniSkydiveShortcutsSettingsSchema = z
  .object({
    summon: z.string().trim().min(1).max(64).default(CUA_SHORTCUT_DEFAULTS.voiceCommand),
    toggleBar: z.string().trim().min(1).max(64).default(CUA_SHORTCUT_DEFAULTS.feedbackBar),
  })
  .strict();
const cuaMiniWindowGeometrySettingsSchema = z
  .object({
    x: z.number().int(),
    y: z.number().int(),
    width: z.number().int().min(CUA_MINI_WINDOW_MIN_WIDTH),
    height: z.number().int().min(CUA_MINI_WINDOW_MIN_HEIGHT),
    pinned: z.boolean().catch(true).default(true),
  })
  .strict();
const cuaInkSurfaceGeometrySchema = z.object({
  x: z.number().int(), bottom: z.number().int(), width: z.number().int().positive(),
  drawerHeight: z.number().int().positive(),
});
const voiceInputProviderSettingsSchema = voiceInputProviderSchema;
// launch.md「The user's choice」：读文件时未知取值（降级后读到新版本写的值）按「跟随」处理，
// 不能让一个偏好字段把整份设置读坏。
const dynamicWorkflowModeSettingSchema = z.enum(DYNAMIC_WORKFLOW_MODES).optional().catch(undefined);
const electronReleaseChannelSchema = z.enum(["stable", "preview"]);
const desktopZoomLevelSchema = z.number().int().min(-3).max(5);
const desktopWindowSizeSchema = z.object({
  width: z.number().int().min(480),
  height: z.number().int().min(640),
  maximized: z.boolean(),
});
export const integratedTerminalShellSelectionSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("auto"),
  }),
  z.object({
    mode: z.literal("shell"),
    dialect: z.enum(["cmd", "git-bash"]),
    id: nonEmptyStringSchema,
    label: nonEmptyStringSchema,
    path: nonEmptyStringSchema,
  }),
]);
const enabledBuiltinAgentCliProvidersSchema = z
  // 兼容旧 settings：历史列表可能残留三方 CLI provider，解析后统一归一为 ZCode Agent。
  .array(z.enum(["claude", "opencode", "gemini", "codex", "glm"]))
  .transform(() => [...ZCODE_ENABLED_AGENT_PROVIDERS]);
const providerFamilyDomainSchema = z.enum(["zai", "bigmodel"]);

export const postUpdateReleaseNotesPayloadSchema = z.object({
  version: nonEmptyStringSchema,
  title: nonEmptyStringSchema,
  markdown: nonEmptyStringSchema,
  releaseDate: nonEmptyStringSchema.optional(),
  releaseNotesByLocale: z
    .partialRecord(
      localeSchema,
      z.object({ title: nonEmptyStringSchema, markdown: nonEmptyStringSchema }),
    )
    .optional(),
});

const skippedElectronUpdateVersionsSchema = z
  .partialRecord(electronReleaseChannelSchema, nonEmptyStringSchema)
  .default({});

const remoteWorkspaceTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("ssh"),
    host: nonEmptyStringSchema,
    port: z.number().int().positive().max(65535).optional(),
    username: nonEmptyStringSchema,
    sshConfigAlias: nonEmptyStringSchema.optional(),
    privateKeyPath: z.string().optional(),
    assetInstallMode: z.enum(REMOTE_ASSET_INSTALL_MODES).optional(),
    resourcePackages: z
      .object({
        selectedPackageIds: z.array(z.string().refine(isKnownRemoteResourcePackageId)).optional(),
      })
      .optional(),
    passwordCredentialKey: nonEmptyStringSchema.optional(),
    privateKeyPassphraseCredentialKey: nonEmptyStringSchema.optional(),
  }),
  z.object({
    kind: z.literal("wsl"),
    distro: z.string().optional(),
    // 远程历史重连会直接使用 settings 中的 WSL user，必须和连接入口共用校验，避免绕过 UI 后污染 identity/日志。
    user: wslUserSchema.optional(),
  }),
  z.object({
    kind: z.literal("docker"),
    container: nonEmptyStringSchema,
  }),
  z.object({
    kind: z.literal("server"),
    url: z.string().url(),
    name: nonEmptyStringSchema.optional(),
    workspacePath: z.string().optional(),
    serverId: nonEmptyStringSchema.optional(),
    tokenCredentialKey: nonEmptyStringSchema.optional(),
  }),
]);

const appWorkspaceSessionEntrySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("local"),
    workspacePath: nonEmptyStringSchema,
    workspacePurpose: z.enum(["project", "conversation"]).default("project"),
  }),
  z.object({
    kind: z.literal("remote"),
    workspacePath: nonEmptyStringSchema,
    workspacePurpose: z.enum(["project", "conversation"]).default("project"),
    localWorkspacePath: nonEmptyStringSchema.optional(),
    workspaceIdentity: nonEmptyStringSchema.optional(),
    target: remoteWorkspaceTargetSchema,
    lastOpenedAt: z.number().int().nonnegative(),
    lastConnectionStatus: z.enum(["connected", "failed"]),
    lastConnectionError: z.string().optional(),
    lastConnectionErrorCode: z.string().optional(),
  }),
]);

const webRemoteControlRelayV2DeviceSchema = z.object({
  deviceSid: z.string().min(1),
  userId: z.string().min(1),
  endpointOrigin: z.url(),
});
const remoteConversationWorkspaceRecordSchema = z
  .object({
    workspacePath: nonEmptyStringSchema,
    lastResolvedAt: z.number().int().nonnegative(),
  })
  .strict();

const webRemoteControlExternalRelayDeviceSchema = z.object({
  deviceSid: nonEmptyStringSchema,
});
const webRemoteControlLastEnabledContextSchema = z.object({
  workspacePath: nonEmptyStringSchema,
  workspaceIdentity: nonEmptyStringSchema.optional(),
  initialTaskId: nonEmptyStringSchema.optional(),
});
const zcodeEndpointOriginSchema = z.preprocess((value) => {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    return normalizeZCodeEndpointOrigin(trimmed);
  } catch {
    return undefined;
  }
}, z.string().optional());

function sanitizeZCodeEndpointOrigin(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const raw = value as Record<string, unknown>;
  if (!("zcodeEndpointOrigin" in raw)) {
    return value;
  }
  const parsed = zcodeEndpointOriginSchema.safeParse(raw.zcodeEndpointOrigin);
  if (parsed.success && typeof parsed.data === "string") {
    return { ...raw, zcodeEndpointOrigin: parsed.data };
  }
  const { zcodeEndpointOrigin: _zcodeEndpointOrigin, ...next } = raw;
  // 非生产 endpoint override 是开发辅助字段，坏值只丢弃该字段，不能拖垮整个 settings 读取。
  return next;
}

function sanitizeDesktopWindowSize(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const raw = value as Record<string, unknown>;
  if (!("desktopWindowSize" in raw)) {
    return value;
  }
  const parsed = desktopWindowSizeSchema.safeParse(raw.desktopWindowSize);
  if (parsed.success) {
    return value;
  }
  const { desktopWindowSize: _desktopWindowSize, ...next } = raw;
  // 窗口尺寸是非关键偏好，坏值若参与整份 schema 校验，会让其他合法设置全部回退默认。
  // 读取历史设置时只丢弃损坏字段；写入 patch 仍保持严格校验，避免继续产生坏数据。
  return next;
}

function sanitizeDesktopWallpaper(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const raw = value as Record<string, unknown>;
  if (!("desktopWallpaper" in raw) || raw.desktopWallpaper === null) {
    return value;
  }
  if (desktopWallpaperSettingsSchema.safeParse(raw.desktopWallpaper).success) {
    return value;
  }
  const { desktopWallpaper: _desktopWallpaper, ...next } = raw;
  // 壁纸是非关键外观偏好，手改或旧版写出的坏值只丢弃该字段，不能让整份设置回退默认；
  // patch 写入仍严格校验。
  return next;
}

function sanitizeEmbeddedBrowserViewportPreference(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const raw = value as Record<string, unknown>;
  if (!("embeddedBrowserViewportPreference" in raw)) {
    return value;
  }
  const parsed = embeddedBrowserViewportPreferenceSchema.safeParse(
    raw.embeddedBrowserViewportPreference,
  );
  if (parsed.success) {
    return value;
  }
  const { embeddedBrowserViewportPreference: _embeddedBrowserViewportPreference, ...next } = raw;
  // 显示偏好不是关键启动状态，单字段损坏不应让整份 setting.json 被隔离。
  // 读取时只丢弃坏偏好并回到默认值；patch 写入仍严格拒绝非法尺寸与缩放。
  return next;
}

function migrateCuaEnabledFromLegacyPlugin(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const raw = value as Record<string, unknown>;
  if (raw.cuaEnabledMigrationInitialized === true) return value;
  // 显式 cuaEnabled：视为已完成迁移，只补标记，绝不覆盖用户显式值。
  if ("cuaEnabled" in raw && typeof raw.cuaEnabled === "boolean") {
    return { ...raw, cuaEnabledMigrationInitialized: true };
  }
  // 兼容把旧插件开关随设置或 config 形状一起传入的升级场景：只认旧官方 computer-use 插件。
  const legacyPlugins =
    raw.enabledPlugins &&
    typeof raw.enabledPlugins === "object" &&
    !Array.isArray(raw.enabledPlugins)
      ? (raw.enabledPlugins as Record<string, unknown>)
      : raw.plugins && typeof raw.plugins === "object" && !Array.isArray(raw.plugins)
        ? ((raw.plugins as Record<string, unknown>).enabledPlugins as
            | Record<string, unknown>
            | undefined)
        : undefined;
  if (!legacyPlugins || typeof legacyPlugins !== "object" || Array.isArray(legacyPlugins)) {
    return value;
  }
  if (!(CUA_LEGACY_OFFICIAL_PLUGIN_ID in legacyPlugins)) return value;
  return {
    ...raw,
    cuaEnabled: legacyPlugins[CUA_LEGACY_OFFICIAL_PLUGIN_ID] === true,
    cuaEnabledMigrationInitialized: true,
  };
}

function migrateRemoteBoundaryIntroAcknowledgement(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const raw = value as Record<string, unknown>;
  if (raw.remoteBoundaryOnboardingVersion !== 3) return value;
  // 原因：旧客户端只接受 2，写 3 会让整份设置回退默认值。迁移已确认的 3 到新字段，
  // 同时恢复旧字段合同；不能仅收窄 schema，否则修复版读取存量 3 也会丢设置。
  return {
    ...raw,
    remoteBoundaryOnboardingVersion: 2,
    remoteBoundaryIntroAcknowledgedVersion: 1,
  };
}

function migrateTaskAutoArchiveReset(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const raw = value as Record<string, unknown>;
  if (raw.taskAutoArchiveResetVersion === 1) return value;
  // 旧版开关开启后可能未执行；修复后直接沿用会在启动时突然归档历史会话。
  // 首次读取统一关闭并持久化标记，用户重新开启后不再重置。
  return { ...raw, taskAutoArchiveEnabled: false, taskAutoArchiveResetVersion: 1 };
}

function migrateCloseToTrayOnWindowsDefault(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const raw = value as Record<string, unknown>;
  if (raw.closeToTrayOnWindowsMigrationInitialized === true) {
    return value;
  }
  return {
    ...raw,
    // 初始化原因：旧版会把默认 false 和用户手动关闭都保存成同一个值，无法可靠区分。
    // 本版本统一开启一次；写入迁移标记后，后续再按用户明确选择保留 true/false。
    closeToTrayOnWindows: true,
    closeToTrayOnWindowsMigrationInitialized: true,
  };
}

function migrateMessageStreamShowReasoningDefault(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const raw = value as Record<string, unknown>;
  if (raw.messageStreamShowReasoningMigrationInitialized === true) {
    return value;
  }
  return {
    ...raw,
    // 初始化原因：旧版会把默认 false 和用户手动关闭都保存成同一个值，无法可靠区分。
    // 本版本统一开启一次；写入迁移标记后，后续再按用户明确选择保留 true/false。
    messageStreamShowReasoning: true,
    messageStreamShowReasoningMigrationInitialized: true,
  };
}

/**
 * setting.json 的 uiLocale / uiLocalePreference（真实界面语言）合并回内存字段 locale / localePreference。
 * 落盘时旧字段只存中英以兼容旧版本 schema，见 locale.ts「setting.json 界面语言存储格式」。
 * 新字段不进 appSettingsObjectSchema：内存 AppSettings 只有一份真实语言，由 z.object 默认 strip 掉。
 */
function applyPersistedUiLocaleFields(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const raw = value as Record<string, unknown>;
  if (!("uiLocale" in raw) && !("uiLocalePreference" in raw)) {
    return value;
  }
  const merged: Record<string, unknown> = { ...raw };
  const locale = resolvePersistedUiLocale(raw);
  const localePreference = resolvePersistedUiLocalePreference(raw);
  if (locale !== undefined) merged.locale = locale;
  if (localePreference !== undefined) merged.localePreference = localePreference;
  return merged;
}

function migrateLegacyLocalePreference(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }

  const raw = value as Record<string, unknown>;
  if ("localePreference" in raw || !("locale" in raw)) {
    return value;
  }

  const parsedLocale = localeSchema.safeParse(raw.locale);
  if (!parsedLocale.success) {
    return value;
  }

  return {
    ...raw,
    // 旧 setting.json 只有 locale，无法区分“用户显式选择 zh-CN”和“默认值 zh-CN”。
    // 对已经落盘的旧配置保留原 locale 作为显式偏好，避免升级后误切到 system。
    localePreference: parsedLocale.data,
  };
}

const legacyRemoteWorkspaceHistoryEntrySchema = z.object({
  id: nonEmptyStringSchema,
  workspacePath: nonEmptyStringSchema,
  localWorkspacePath: nonEmptyStringSchema.optional(),
  workspaceIdentity: nonEmptyStringSchema.optional(),
  target: remoteWorkspaceTargetSchema,
  lastOpenedAt: z.number().int().nonnegative(),
  lastConnectionStatus: z.enum(["connected", "failed"]),
  lastConnectionError: z.string().optional(),
});

function migrateLegacyBuiltinAgentCliProviders(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }

  const raw = value as {
    enabledBuiltinAgentCliProviders?: unknown;
  };

  // Bugfix: 单 ZCode Agent 迁移后，旧 setting.json 可能还保存已移除的第三方 CLI provider
  // 的启用状态。若这些值继续进入 UI / bot 的 provider 选项，会和 server 侧唯一 glm 状态打架。
  // 这里在 schema 入口统一归一到 ZCode Agent，让核心 provider 状态只有一个事实源。
  return {
    ...raw,
    enabledBuiltinAgentCliProviders: [...ZCODE_ENABLED_AGENT_PROVIDERS],
  };
}

function stripHistoricalRemoteResourcePackages(target: unknown): unknown {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    return target;
  }

  const rawTarget = target as Record<string, unknown>;
  if (rawTarget.kind !== "ssh" || !("resourcePackages" in rawTarget)) {
    return target;
  }

  const { resourcePackages: _resourcePackages, ...nextTarget } = rawTarget;
  // SSH 部署固定使用完整 active 资源集；旧 setting.json 里的 resourcePackages 是历史裁剪，
  // 在配置入口清掉，避免后续重连或 tab 恢复继续读取。
  return nextTarget;
}

function migrateLegacyWorkspaceSession(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }

  const raw = value as {
    lastOpenTabs?: unknown;
    lastWorkspaceSession?: unknown;
    remoteWorkspaceHistory?: unknown;
  };
  const migrated = { ...raw } as Record<string, unknown>;
  const lastWorkspaceSession = Array.isArray(raw.lastWorkspaceSession)
    ? raw.lastWorkspaceSession
    : [];

  const hasLegacyRemoteEntries = lastWorkspaceSession.some((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return false;
    }
    return "historyId" in (entry as Record<string, unknown>);
  });

  const legacyRemoteHistory = Array.isArray(raw.remoteWorkspaceHistory)
    ? raw.remoteWorkspaceHistory
    : [];
  const legacyRemoteHistoryById = new Map(
    legacyRemoteHistory.flatMap((entry) => {
      const sanitizedEntry =
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? {
              ...(entry as Record<string, unknown>),
              // 更老的 remoteWorkspaceHistory 可能保存了已退役资源包 ID。
              // 先剥离历史选择再走 schema，避免迁移阶段误删整条远程历史。
              target: stripHistoricalRemoteResourcePackages(
                (entry as Record<string, unknown>).target,
              ),
            }
          : entry;
      const parsed = legacyRemoteWorkspaceHistoryEntrySchema.safeParse(sanitizedEntry);
      return parsed.success ? [[parsed.data.id, parsed.data] as const] : [];
    }),
  );

  const migratedWorkspaceSessionEntries: Record<string, unknown>[] =
    lastWorkspaceSession.length > 0
      ? lastWorkspaceSession.flatMap((entry): Record<string, unknown>[] => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            return [];
          }

          const rawEntry = entry as Record<string, unknown>;
          if (rawEntry.kind === "local" && typeof rawEntry.workspacePath === "string") {
            return [
              {
                kind: "local",
                workspacePath: rawEntry.workspacePath,
                workspacePurpose:
                  rawEntry.workspacePurpose === "conversation" ? "conversation" : "project",
              },
            ];
          }

          if (rawEntry.kind === "remote") {
            if (typeof rawEntry.workspacePath === "string" && rawEntry.target) {
              return [
                {
                  ...rawEntry,
                  target: stripHistoricalRemoteResourcePackages(rawEntry.target),
                },
              ];
            }

            if (typeof rawEntry.historyId === "string") {
              const legacyRemoteEntry = legacyRemoteHistoryById.get(rawEntry.historyId);
              return legacyRemoteEntry
                ? [
                    {
                      kind: "remote",
                      workspacePath: legacyRemoteEntry.workspacePath,
                      ...(legacyRemoteEntry.localWorkspacePath
                        ? { localWorkspacePath: legacyRemoteEntry.localWorkspacePath }
                        : {}),
                      ...(legacyRemoteEntry.workspaceIdentity
                        ? { workspaceIdentity: legacyRemoteEntry.workspaceIdentity }
                        : {}),
                      target: stripHistoricalRemoteResourcePackages(legacyRemoteEntry.target),
                      lastOpenedAt: legacyRemoteEntry.lastOpenedAt,
                      lastConnectionStatus: legacyRemoteEntry.lastConnectionStatus,
                      ...(legacyRemoteEntry.lastConnectionError
                        ? { lastConnectionError: legacyRemoteEntry.lastConnectionError }
                        : {}),
                    },
                  ]
                : [];
            }
          }

          return [];
        })
      : [];
  const migratedLegacyLocalEntries = Array.isArray(raw.lastOpenTabs)
    ? raw.lastOpenTabs.flatMap((workspacePath) =>
        typeof workspacePath === "string"
          ? [
              {
                kind: "local" as const,
                workspacePath,
                workspacePurpose: "project" as const,
              },
            ]
          : [],
      )
    : [];
  const existingLocalWorkspacePaths = new Set(
    migratedWorkspaceSessionEntries.flatMap((entry) =>
      entry.kind === "local" && typeof entry.workspacePath === "string"
        ? [entry.workspacePath]
        : [],
    ),
  );
  const nextWorkspaceSession = [
    ...migratedWorkspaceSessionEntries,
    ...migratedLegacyLocalEntries.filter(
      (entry) => !existingLocalWorkspacePaths.has(entry.workspacePath),
    ),
  ];

  // 旧 setting.json 把本地会话、远端历史、组合会话拆在三处存，
  // 一旦只删掉其中一处，启动恢复就会出现“列表还在但恢复不到”或“远端数据残留”的分叉状态。
  // 这里在 schema 解析阶段统一合并进 lastWorkspaceSession，并主动移除旧字段，
  // 保证后续所有读写都只围绕单一真相源展开。
  if (
    nextWorkspaceSession.length > 0 ||
    hasLegacyRemoteEntries ||
    Array.isArray(raw.lastOpenTabs)
  ) {
    migrated.lastWorkspaceSession = nextWorkspaceSession;
  }
  delete migrated.lastOpenTabs;
  delete migrated.remoteWorkspaceHistory;
  return migrated;
}

/**
 * MiniSkydive 独立配置一次性迁移（在唯一解析出口 appSettingsSchema 预处理中执行，幂等）。
 * 设计依据（spec §2.3）：升级用户迁移非总开关偏好以免体验突变，但绝不从 cuaEnabled 继承
 * miniSkydiveEnabled，防止升级后意外抢占 Alt+Shift+Space 全局快捷键。
 */
function migrateMiniSkydiveSettings(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const raw = value as Record<string, unknown>;
  if (raw.miniSkydiveSettingsMigrated === true) return value;

  const next: Record<string, unknown> = { ...raw, miniSkydiveSettingsMigrated: true };
  const copyIfMissing = (
    targetKey: string,
    legacyValue: unknown,
    isValid: (v: unknown) => boolean,
  ) => {
    if (next[targetKey] !== undefined && next[targetKey] !== null && next[targetKey] !== "") return;
    if (legacyValue === undefined || legacyValue === null || legacyValue === "") return;
    if (isValid(legacyValue)) next[targetKey] = legacyValue;
  };
  const isBool = (v: unknown) => typeof v === "boolean";
  const isStr = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  const isModel = (v: unknown) =>
    Boolean(
      v &&
      typeof v === "object" &&
      isStr((v as Record<string, unknown>).providerId) &&
      isStr((v as Record<string, unknown>).model),
    );

  copyIfMissing(
    "miniSkydiveKeepAliveMinutes",
    raw.cuaKeepAliveMinutes,
    (v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 10,
  );
  copyIfMissing("miniSkydiveProactiveScreenWatch", raw.cuaProactiveScreenWatch, isBool);
  copyIfMissing("miniSkydiveEarlyActionOnPartial", raw.cuaEarlyActionOnPartial, isBool);
  copyIfMissing("miniSkydiveSlowBashEnabled", raw.cuaSlowBashEnabled, isBool);
  copyIfMissing("miniSkydivePersistentDesktopMemory", raw.cuaPersistentDesktopMemory, isBool);
  copyIfMissing("miniSkydiveShowVirtualCursor", raw.cuaShowVirtualCursor, isBool);
  copyIfMissing("miniSkydiveDisplayTarget", raw.cuaDisplayTarget, isStr);
  copyIfMissing("miniSkydiveVisualModel", raw.cuaVisualModel, isModel);
  copyIfMissing("miniSkydiveFallbackVisualModel", raw.cuaFallbackVisualModel, isModel);
  copyIfMissing("miniSkydiveRealtimeModel", raw.cuaRealtimeModel, isModel);
  copyIfMissing(
    "miniSkydiveMicSource",
    raw.cuaMicSource,
    (v) => v === "renderer" || v === "python",
  );
  copyIfMissing(
    "miniSkydiveVadBackend",
    raw.cuaVadBackend,
    (v) => v === "energy" || v === "silero",
  );
  copyIfMissing(
    "miniSkydiveVadHangoverMs",
    raw.cuaVadHangoverMs,
    (v) => typeof v === "number" && v >= 150 && v <= 2500,
  );
  copyIfMissing(
    "miniSkydiveAsrMode",
    raw.cuaAsrMode,
    (v) => v === "ws" || v === "local" || v === "http",
  );
  copyIfMissing(
    "miniSkydiveAsrLocalProfile",
    raw.cuaAsrLocalProfile,
    (v) => v === "sensevoice-small" || v === "paraformer-zh" || v === "whisper-small",
  );
  copyIfMissing("miniSkydiveTtsEnabled", raw.cuaTtsEnabled, isBool);
  copyIfMissing("miniSkydiveTtsMode", raw.cuaTtsMode, (v) => v === "native" || v === "http");

  // cuaShortcuts 在 schema 中带默认值；仅当用户显式提供过对应子键（或完整非默认结构）时才迁移快捷键，
  // 避免把未经用户修改的默认 cuaShortcuts 对象误判为显式自定义。
  if (
    raw.cuaShortcuts &&
    typeof raw.cuaShortcuts === "object" &&
    !Array.isArray(raw.cuaShortcuts)
  ) {
    const cuaSc = raw.cuaShortcuts as Record<string, unknown>;
    const existingMs =
      next.miniSkydiveShortcuts &&
      typeof next.miniSkydiveShortcuts === "object" &&
      !Array.isArray(next.miniSkydiveShortcuts)
        ? { ...(next.miniSkydiveShortcuts as Record<string, unknown>) }
        : {};
    if (existingMs.summon === undefined && isStr(cuaSc.voiceCommand))
      existingMs.summon = cuaSc.voiceCommand;
    if (existingMs.toggleBar === undefined && isStr(cuaSc.feedbackBar))
      existingMs.toggleBar = cuaSc.feedbackBar;
    if (Object.keys(existingMs).length > 0) next.miniSkydiveShortcuts = existingMs;
  }
  return next;
}

const appSettingsObjectSchema = z.object({
  recentProjects: z.array(z.string()).default([]),
  locale: localeSchema.default("zh-CN"),
  // 快捷键用户覆盖（语义校验在 ui/src/shortcuts 生效表阶段容错，schema 只管形状）
  shortcutBindings: z.record(z.string(), z.array(z.string())).optional(),
  localePreference: localePreferenceSchema.default("system"),
  terminalInheritSystemProfile: z.boolean().default(true),
  terminalFontFamily: nonEmptyStringSchema.optional(),
  integratedTerminalShell: integratedTerminalShellSelectionSchema.optional(),
  httpProxy: nonEmptyStringSchema.optional(),
  httpProxyNoProxy: nonEmptyStringSchema.optional(),
  httpProxyCaCertPath: nonEmptyStringSchema.optional(),
  preinstalledToolsAutoInstall: z.boolean().optional(),
  preinstalledToolsAgentDisabled: z.array(z.string().min(1)).optional(),
  embeddedBrowserAllowInsecureCertificates: z.boolean().default(false),
  fileTreeHtmlClickOpensBrowser: z.boolean().default(false),
  // 交互视图按项目共进程常驻上限；旧 setting.json 缺失或损坏均回退默认 8，避免整份设置失效。
  genUiMaxRetainedProjects: z.number().int().min(1).max(32).catch(8).default(8),
  // 无法识别的取值（如回滚后读到更新版本新增的浏览器）按默认处理，不让整份设置校验失败回到默认值。
  browserUseDefaultBrowser: browserUseDefaultBrowserSchema.catch(
    DEFAULT_BROWSER_USE_DEFAULT_BROWSER,
  ),
  embeddedBrowserViewportPreference: embeddedBrowserViewportPreferenceSchema.default(
    DEFAULT_EMBEDDED_BROWSER_VIEWPORT_PREFERENCE,
  ),
  // 输入框电脑操作入口改为默认不展示，设置项保留、默认关闭。
  // default 只对缺省字段生效，显式存过 false 的用户仍保持展示。
  computerUseComposerEntryHidden: z.boolean().default(true),
  taskAutoArchiveEnabled: z.boolean().default(false),
  taskAutoArchiveResetVersion: z.literal(1).default(1),
  taskAutoArchiveOlderThanDays: z.number().int().positive().max(365).default(30),
  closeToTrayOnWindows: z.boolean().default(true),
  closeToTrayOnWindowsMigrationInitialized: z.boolean().default(true),
  // default(false)：新装与存量用户首次启动都视为未归位，由 main 进程按平台决定是否迁移。
  closeToTrayLinuxMigrationInitialized: z.boolean().default(false),
  keepAwakeWhileRunning: z.boolean().default(false),
  // 本机 offline push 上报开关（spec：docs/web-remote-control/mobile-event-push.md 6.4）。
  // 必须声明在完整 schema，否则合并后显式 false 会被剥离。
  mobilePushEnabled: z.boolean().default(true),
  desktopZoomLevel: desktopZoomLevelSchema.optional(),
  desktopWindowSize: desktopWindowSizeSchema.optional(),
  desktopChromiumHardwareAccelerationEnabled: z.boolean().default(true),
  desktopWallpaper: desktopWallpaperSettingsSchema.nullable().optional(),
  messageStreamShowReasoning: z.boolean().default(true),
  messageStreamShowReasoningMigrationInitialized: z.boolean().default(true),
  messageStreamShowTodos: z.boolean().default(false),
  zcodeInteractionBehavior: zcodeInteractionBehaviorSchema.default("queue"),
  askUserQuestionAutoResolutionEnabled: z.boolean().default(true),
  // 历史字段只读兼容，归一入口将旧值投影为 YOLO。
  defaultPermissionMode: defaultPermissionModeSchema.default(DEFAULT_NEW_SESSION_PERMISSION_MODE),
  // 新会话默认入口模式（native / intent）；只影响新会话草稿与新建会话，不改变既有会话。
  defaultGovernanceMode: defaultGovernanceModeSchema.default(DEFAULT_GOVERNANCE_MODE),
  // CUA 唯一总开关（新版 trycua/cua-driver）：默认关闭；旧 computer-use 插件开关一次性迁移。
  // 旧 setting.json 含已移除的 entryDecider 字段时由 zod 对象默认剥离（宽容忽略）。
  cuaEnabled: z.boolean().default(false),
  cuaEnabledMigrationInitialized: z.boolean().default(false),
  cuaKeepAliveMinutes: z
    .number()
    .int()
    .min(CUA_KEEP_ALIVE_MIN_MINUTES)
    .max(CUA_KEEP_ALIVE_MAX_MINUTES)
    .catch(CUA_KEEP_ALIVE_DEFAULT_MINUTES)
    .default(CUA_KEEP_ALIVE_DEFAULT_MINUTES),
  cuaShowVirtualCursor: z.boolean().default(true),
  /** 空闲主动盯屏开关（仅 is_idle 空闲期生效；默认关，不影响任务执行期间的每步截图确认）。 */
  cuaProactiveScreenWatch: z.boolean().default(false),
  /** 边说边抢跑安全前置动作（默认开）。 */
  cuaEarlyActionOnPartial: z.boolean().default(true),
  /** 慢脑受控 Bash/PowerShell 辅助工具（默认开，按用户要求保留原版能力）。 */
  cuaSlowBashEnabled: z.boolean().default(true),
  /** 横栏长期会话跨轮桌面记忆（默认开；一次性 CuaTask 仍保持会话隔离回收）。 */
  cuaPersistentDesktopMemory: z.boolean().default(true),
  /** 多屏目标显示器（"auto" 自动跟随光标/活动窗口，或显示器 ID）。 */
  cuaDisplayTarget: z.string().trim().min(1).max(64).default("auto"),
  /** 备用视觉模型（主模型 502/503/504 或异常时自动切换）。 */
  cuaFallbackVisualModel: cuaVisualModelSettingsSchema,
  /** 可选实时全双工语音模型（配置 OpenAI Realtime 或 Gemini Live 时自动启用 llm/realtime_bridge.py）。 */
  cuaRealtimeModel: cuaVisualModelSettingsSchema,
  /** 横栏麦克风采集源：renderer（带回声消除/降噪 30ms 直传 WS /v1/session）或 python（原版 audio/mic.py）。 */
  cuaMicSource: z.enum(["renderer", "python"]).catch("renderer").default("renderer"),
  /** 原版音频断句 VAD 后端：energy（纯 Python 0 ONNX 默认）或 silero。 */
  cuaVadBackend: z.enum(["energy", "silero"]).catch("energy").default("energy"),
  /** VAD 静音断句时长（ms，默认 450ms）。 */
  cuaVadHangoverMs: z.number().int().min(150).max(2500).catch(450).default(450),
  /** 原版 audio/asr.py 识别模式：ws（直连 Zeno 现有 SenseVoice WS）/ local / http。 */
  cuaAsrMode: z.enum(["ws", "local", "http"]).catch("ws").default("ws"),
  /** 本地 sherpa-onnx 模型档位（仅 asrMode=local 时使用）。 */
  cuaAsrLocalProfile: z
    .enum(["sensevoice-small", "paraformer-zh", "whisper-small"])
    .catch("sensevoice-small")
    .default("sensevoice-small"),
  /** 语音播报开关（audio/tts.py，默认关）。 */
  cuaTtsEnabled: z.boolean().default(false),
  /** 语音播报模式：native（Windows 原生 SAPI 0 MB）或 http（OpenAI 兼容 /v1/audio/speech）。 */
  cuaTtsMode: z.enum(["native", "http"]).catch("native").default("native"),
  cuaVoiceEarlyAction: z.boolean().default(true),
  cuaVisualModel: cuaVisualModelSettingsSchema,
  cuaInkLegend: z.string().max(CUA_INK_LEGEND_MAX_LENGTH).default(""),
  cuaInkBrushColor: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .catch(CUA_INK_BRUSH_COLOR_DEFAULT)
    .default(CUA_INK_BRUSH_COLOR_DEFAULT),
  cuaInkQuickColors: z
    .array(
      z
        .string()
        .trim()
        .regex(/^#[0-9a-fA-F]{6}$/),
    )
    .length(4)
    .catch([...CUA_INK_QUICK_COLORS_DEFAULT])
    .default([...CUA_INK_QUICK_COLORS_DEFAULT]),
  cuaInkBrushWidth: z
    .number()
    .int()
    .min(CUA_INK_BRUSH_WIDTH_MIN)
    .max(CUA_INK_BRUSH_WIDTH_MAX)
    .catch(CUA_INK_BRUSH_WIDTH_DEFAULT)
    .default(CUA_INK_BRUSH_WIDTH_DEFAULT),
  /** 单屏画笔发送成功后是否自动清屏（默认 true）。 */
  cuaInkAutoClearAfterSend: z.boolean().default(true),
  cuaInkMiddleClickToggle: z.boolean().default(true),
  cuaShortcuts: cuaShortcutsSettingsSchema.default({ ...CUA_SHORTCUT_DEFAULTS }),
  cuaMiniWindowEnabled: z.boolean().default(true),
  cuaMiniWindowGeometry: cuaMiniWindowGeometrySettingsSchema.optional(),
  cuaInkSurfaceGeometry: cuaInkSurfaceGeometrySchema.optional(),
  /** MiniSkydive 反馈横栏拖动后的记忆位置（DIP）。 */
  miniSkydiveBarGeometry: miniSkydiveBarGeometrySchema.optional(),
  // MiniSkydive 独立可选扩展配置：与 cua* 命名空间彻底解耦，默认关闭、未安装零占用。
  miniSkydiveEnabled: z.boolean().default(false),
  miniSkydiveSettingsMigrated: z.boolean().default(false),
  miniSkydiveKeepAliveMinutes: z.number().int().min(0).max(10).catch(3).default(3),
  miniSkydiveProactiveScreenWatch: z.boolean().default(false),
  miniSkydiveEarlyActionOnPartial: z.boolean().default(true),
  miniSkydiveSlowBashEnabled: z.boolean().default(true),
  miniSkydivePersistentDesktopMemory: z.boolean().default(true),
  miniSkydiveShowVirtualCursor: z.boolean().default(true),
  miniSkydiveDisplayTarget: z.string().trim().min(1).max(64).catch("auto").default("auto"),
  miniSkydiveVisualModel: cuaVisualModelSettingsSchema,
  miniSkydiveFallbackVisualModel: cuaVisualModelSettingsSchema,
  miniSkydiveRealtimeModel: cuaVisualModelSettingsSchema,
  miniSkydiveMicSource: z.enum(["renderer", "python"]).catch("renderer").default("renderer"),
  miniSkydiveVadBackend: z.enum(["energy", "silero"]).catch("energy").default("energy"),
  miniSkydiveVadHangoverMs: z.number().int().min(150).max(2500).catch(450).default(450),
  miniSkydiveAsrMode: z.enum(["ws", "local", "http"]).catch("ws").default("ws"),
  miniSkydiveAsrLocalProfile: z
    .enum(["sensevoice-small", "paraformer-zh", "whisper-small"])
    .catch("sensevoice-small")
    .default("sensevoice-small"),
  miniSkydiveTtsEnabled: z.boolean().default(false),
  miniSkydiveTtsMode: z.enum(["native", "http"]).catch("native").default("native"),
  miniSkydiveShortcuts: miniSkydiveShortcutsSettingsSchema.default({
    summon: CUA_SHORTCUT_DEFAULTS.voiceCommand,
    toggleBar: CUA_SHORTCUT_DEFAULTS.feedbackBar,
  }),
  voiceInputProvider: voiceInputProviderSettingsSchema
    .catch(VOICE_INPUT_PROVIDER_DEFAULT)
    .default(VOICE_INPUT_PROVIDER_DEFAULT),
  voiceInputTransport: voiceInputTransportSchema
    .catch(VOICE_INPUT_TRANSPORT_DEFAULT)
    .default(VOICE_INPUT_TRANSPORT_DEFAULT),
  voiceInputBaseUrl: z.string().max(2048).default(""),
  // 存于加密凭据库的标记占位（VOICE_INPUT_API_KEY_STORED_SENTINEL）或空串；绝不写明文 Key。
  voiceInputApiKey: z.string().max(4096).default(""),
  voiceInputModel: z.string().max(256).default(""),
  voiceInputLanguage: z
    .string()
    .trim()
    .max(32)
    .catch(VOICE_INPUT_LANGUAGE_DEFAULT)
    .default(VOICE_INPUT_LANGUAGE_DEFAULT),
  // 长耗时工具精准取消开关：默认关闭，仅显式 true 启用（Ticket 05 Pass 5A-3a）。
  workerToolCancellationEnabled: z.boolean().default(false),
  pluginAutoRecommendationEnabled: z.boolean().default(false),
  modelIoFullRetentionEnabled: z.boolean().default(false),
  dynamicWorkflowMode: dynamicWorkflowModeSettingSchema,
  enabledBuiltinAgentCliProviders: enabledBuiltinAgentCliProvidersSchema.default([
    ...ZCODE_ENABLED_AGENT_PROVIDERS,
  ]),
  startPlanRecommendationDismissed: z.boolean().default(false),
  providerFamilyConnectionSelections: providerFamilyConnectionSelectionSettingsSchema.default({}),
  providerFamilyDomain: providerFamilyDomainSchema.optional(),
  providerFamilyDomainUpdatedAt: z.number().int().nonnegative().optional(),
  providerFamilyDomainMigrated: z.boolean().default(false),
  nativeSearchEnhancementsEnabled: z.boolean().default(true),
  toolSearchMode: appToolSearchModeSchema.default(DEFAULT_APP_TOOL_SEARCH_MODE),
  totalTokensReminderEnabled: z.boolean().default(false),
  agentAlwaysBackgroundEnabled: z.boolean().default(true),
  onboardingOccupation: appSettingsOccupationSchema.nullish(),
  proactiveSuggestionsEnabled: z.boolean().optional(),
  memoryEnabled: z.boolean().default(false),
  claudeMemEnabled: z.boolean().default(false),
  // 原生图片生成配置：旧 setting.json 缺省或损坏时回退默认配置，避免整份设置失效。
  imageGeneration: imageGenerationSettingsSchema
    .catch(DEFAULT_IMAGE_GENERATION_SETTINGS)
    .default(DEFAULT_IMAGE_GENERATION_SETTINGS),
  // 独立托管联网搜索配置：默认 native（跟随模型原生），旧配置缺省回退默认值。
  webSearch: webSearchSettingsSchema
    .catch(DEFAULT_WEB_SEARCH_SETTINGS)
    .default(DEFAULT_WEB_SEARCH_SETTINGS),
  // 手改出的非法值（空串、超长）按未设置处理，不能让这一项把整份设置读坏。
  replyLanguage: replyLanguageSchema.optional().catch(undefined),
  lastWorkspaceSession: z.array(appWorkspaceSessionEntrySchema).default([]),
  lastActiveWorkspace: appWorkspaceSessionEntrySchema.nullable().optional(),
  remoteConversationWorkspaceBySourceServerId: z
    .record(nonEmptyStringSchema, remoteConversationWorkspaceRecordSchema)
    .optional(),
  sourceServers: z.array(sourceServerRecordSchema).default([]),
  connectionProfiles: z.array(connectionProfileSchema).default([]),
  sourceServerWorkspaceHistory: z.array(sourceServerWorkspaceHistoryEntrySchema).default([]),
  // Bug 原因：该开关过去只声明在 patch schema，SettingService 合并后再走完整 schema 时会把
  // 显式 false 剥离，导致重启后恢复为默认开启。完整 schema 必须拥有这项持久化事实。
  remoteStartupAutoReconnectEnabled: z.boolean().optional(),
  sourceServerDirectoryMigrationVersion: z.literal(1).optional(),
  remoteBoundaryOnboardingVersion: z.literal(2).optional(),
  remoteBoundaryIntroAcknowledgedVersion: z.literal(1).optional(),
  lastActiveTabIndex: z.number().int().nonnegative().default(0),
  lastActiveTaskByWorkspace: z.record(z.string(), z.string()).optional(),
  dataBaseDir: z.string().trim().min(1).optional(),
  pendingPostUpdateReleaseNotes: postUpdateReleaseNotesPayloadSchema.optional(),
  receivePreviewUpdates: z.boolean().default(false),
  autoDownloadAndInstallUpdates: z.boolean().default(false),
  skippedElectronUpdateVersions: skippedElectronUpdateVersionsSchema,
  settingsSyncFirstRunPromptHandled: z.boolean().optional(),
  webRemoteControlRelayV2Device: webRemoteControlRelayV2DeviceSchema.optional(),
  webRemoteControlExternalRelayDevice: webRemoteControlExternalRelayDeviceSchema.optional(),
  webRemoteControlLastEnabledContext: webRemoteControlLastEnabledContextSchema.optional(),
  zcodeEndpointOrigin: zcodeEndpointOriginSchema.optional(),
});

export const appSettingsSchema = z.preprocess(
  (value) =>
    migrateMiniSkydiveSettings(
      sanitizeEmbeddedBrowserViewportPreference(
        sanitizeDesktopWallpaper(
          sanitizeDesktopWindowSize(
            migrateMessageStreamShowReasoningDefault(
              migrateCloseToTrayOnWindowsDefault(
                migrateLegacyLocalePreference(
                  applyPersistedUiLocaleFields(
                    sanitizeZCodeEndpointOrigin(
                      migrateLegacyWorkspaceSession(
                        migrateLegacyBuiltinAgentCliProviders(
                          migrateRemoteBoundaryIntroAcknowledgement(
                            migrateTaskAutoArchiveReset(migrateCuaEnabledFromLegacyPlugin(value)),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  appSettingsObjectSchema,
);

export const appSettingsPatchSchema = z.object({
  recentProjects: z.array(z.string()).optional(),
  locale: localeSchema.optional(),
  shortcutBindings: z.record(z.string(), z.array(z.string())).optional(),
  localePreference: localePreferenceSchema.optional(),
  terminalInheritSystemProfile: z.boolean().optional(),
  terminalFontFamily: nonEmptyStringSchema.optional(),
  integratedTerminalShell: integratedTerminalShellSelectionSchema.optional(),
  httpProxy: nonEmptyStringSchema.optional(),
  httpProxyNoProxy: nonEmptyStringSchema.optional(),
  httpProxyCaCertPath: nonEmptyStringSchema.optional(),
  preinstalledToolsAutoInstall: z.boolean().optional(),
  preinstalledToolsAgentDisabled: z.array(z.string().min(1)).optional(),
  embeddedBrowserAllowInsecureCertificates: z.boolean().optional(),
  fileTreeHtmlClickOpensBrowser: z.boolean().optional(),
  genUiMaxRetainedProjects: z.number().int().min(1).max(32).optional(),
  browserUseDefaultBrowser: browserUseDefaultBrowserSchema.optional(),
  embeddedBrowserViewportPreference: embeddedBrowserViewportPreferenceSchema.optional(),
  computerUseComposerEntryHidden: z.boolean().optional(),
  taskAutoArchiveEnabled: z.boolean().optional(),
  taskAutoArchiveOlderThanDays: z.number().int().positive().max(365).optional(),
  closeToTrayOnWindows: z.boolean().optional(),
  keepAwakeWhileRunning: z.boolean().optional(),
  mobilePushEnabled: z.boolean().optional(),
  closeToTrayOnWindowsMigrationInitialized: z.boolean().optional(),
  closeToTrayLinuxMigrationInitialized: z.boolean().optional(),
  desktopZoomLevel: desktopZoomLevelSchema.optional(),
  desktopWindowSize: desktopWindowSizeSchema.optional(),
  desktopChromiumHardwareAccelerationEnabled: z.boolean().optional(),
  desktopWallpaper: desktopWallpaperSettingsSchema.nullable().optional(),
  messageStreamShowReasoning: z.boolean().optional(),
  messageStreamShowReasoningMigrationInitialized: z.boolean().optional(),
  messageStreamShowTodos: z.boolean().optional(),
  zcodeInteractionBehavior: zcodeInteractionBehaviorSchema.optional(),
  askUserQuestionAutoResolutionEnabled: z.boolean().optional(),
  defaultPermissionMode: defaultPermissionModeSchema.optional(),
  defaultGovernanceMode: defaultGovernanceModeSchema.optional(),
  cuaEnabled: z.boolean().optional(),
  // 一次性迁移标记：仅供首次升级迁移写入，UI 不暴露。
  cuaEnabledMigrationInitialized: z.boolean().optional(),
  cuaKeepAliveMinutes: z
    .number()
    .int()
    .min(CUA_KEEP_ALIVE_MIN_MINUTES)
    .max(CUA_KEEP_ALIVE_MAX_MINUTES)
    .optional(),
  cuaShowVirtualCursor: z.boolean().optional(),
  cuaProactiveScreenWatch: z.boolean().optional(),
  cuaEarlyActionOnPartial: z.boolean().optional(),
  cuaSlowBashEnabled: z.boolean().optional(),
  cuaPersistentDesktopMemory: z.boolean().optional(),
  cuaDisplayTarget: z.string().trim().min(1).max(64).optional(),
  cuaFallbackVisualModel: z
    .union([
      z
        .object({
          providerId: z.string().trim().min(1).max(256),
          model: z.string().trim().min(1).max(256),
        })
        .strict(),
      z.literal(""),
    ])
    .nullish(),
  cuaRealtimeModel: z
    .union([
      z
        .object({
          providerId: z.string().trim().min(1).max(256),
          model: z.string().trim().min(1).max(256),
        })
        .strict(),
      z.literal(""),
    ])
    .nullish(),
  cuaMicSource: z.enum(["renderer", "python"]).optional(),
  cuaVadBackend: z.enum(["energy", "silero"]).optional(),
  cuaVadHangoverMs: z.number().int().min(150).max(2500).optional(),
  cuaAsrMode: z.enum(["ws", "local", "http"]).optional(),
  cuaAsrLocalProfile: z.enum(["sensevoice-small", "paraformer-zh", "whisper-small"]).optional(),
  cuaTtsEnabled: z.boolean().optional(),
  cuaTtsMode: z.enum(["native", "http"]).optional(),
  cuaVoiceEarlyAction: z.boolean().optional(),
  // 空对象/null 表示「删除选择、回到跟随当前会话模型」；normalizeSettingsPatch 会归一成删除。
  cuaVisualModel: z
    .union([
      z
        .object({
          providerId: z.string().trim().min(1).max(256),
          model: z.string().trim().min(1).max(256),
        })
        .strict(),
      z.literal(""),
    ])
    .nullish(),
  cuaInkLegend: z.string().max(CUA_INK_LEGEND_MAX_LENGTH).optional(),
  cuaInkBrushColor: z.string().trim().min(1).max(64).optional(),
  cuaInkQuickColors: z
    .array(
      z
        .string()
        .trim()
        .regex(/^#[0-9a-fA-F]{6}$/),
    )
    .length(4)
    .optional(),
  cuaInkBrushWidth: z
    .number()
    .int()
    .min(CUA_INK_BRUSH_WIDTH_MIN)
    .max(CUA_INK_BRUSH_WIDTH_MAX)
    .optional(),
  cuaInkAutoClearAfterSend: z.boolean().optional(),
  cuaInkMiddleClickToggle: z.boolean().optional(),
  cuaShortcuts: cuaShortcutsSettingsSchema.partial().optional(),
  cuaMiniWindowEnabled: z.boolean().optional(),
  cuaMiniWindowGeometry: cuaMiniWindowGeometrySettingsSchema.optional(),
  cuaInkSurfaceGeometry: cuaInkSurfaceGeometrySchema.optional(),
  /** MiniSkydive 反馈横栏拖动后的记忆位置（DIP）。 */
  miniSkydiveBarGeometry: miniSkydiveBarGeometrySchema.optional(),
  miniSkydiveEnabled: z.boolean().optional(),
  miniSkydiveSettingsMigrated: z.boolean().optional(),
  miniSkydiveKeepAliveMinutes: z.number().int().min(0).max(10).optional(),
  miniSkydiveProactiveScreenWatch: z.boolean().optional(),
  miniSkydiveEarlyActionOnPartial: z.boolean().optional(),
  miniSkydiveSlowBashEnabled: z.boolean().optional(),
  miniSkydivePersistentDesktopMemory: z.boolean().optional(),
  miniSkydiveShowVirtualCursor: z.boolean().optional(),
  miniSkydiveDisplayTarget: z.string().trim().min(1).max(64).optional(),
  miniSkydiveVisualModel: z
    .union([
      z
        .object({
          providerId: z.string().trim().min(1).max(256),
          model: z.string().trim().min(1).max(256),
        })
        .strict(),
      z.literal(""),
    ])
    .nullish(),
  miniSkydiveFallbackVisualModel: z
    .union([
      z
        .object({
          providerId: z.string().trim().min(1).max(256),
          model: z.string().trim().min(1).max(256),
        })
        .strict(),
      z.literal(""),
    ])
    .nullish(),
  miniSkydiveRealtimeModel: z
    .union([
      z
        .object({
          providerId: z.string().trim().min(1).max(256),
          model: z.string().trim().min(1).max(256),
        })
        .strict(),
      z.literal(""),
    ])
    .nullish(),
  miniSkydiveMicSource: z.enum(["renderer", "python"]).optional(),
  miniSkydiveVadBackend: z.enum(["energy", "silero"]).optional(),
  miniSkydiveVadHangoverMs: z.number().int().min(150).max(2500).optional(),
  miniSkydiveAsrMode: z.enum(["ws", "local", "http"]).optional(),
  miniSkydiveAsrLocalProfile: z
    .enum(["sensevoice-small", "paraformer-zh", "whisper-small"])
    .optional(),
  miniSkydiveTtsEnabled: z.boolean().optional(),
  miniSkydiveTtsMode: z.enum(["native", "http"]).optional(),
  miniSkydiveShortcuts: miniSkydiveShortcutsSettingsSchema.partial().optional(),
  voiceInputProvider: voiceInputProviderSettingsSchema.optional(),
  voiceInputTransport: voiceInputTransportSchema.optional(),
  voiceInputBaseUrl: z.string().max(2048).optional(),
  voiceInputApiKey: z.string().max(4096).optional(),
  voiceInputModel: z.string().max(256).optional(),
  voiceInputLanguage: z.string().trim().min(1).max(32).optional(),
  workerToolCancellationEnabled: z.boolean().optional(),
  pluginAutoRecommendationEnabled: z.boolean().optional(),
  modelIoFullRetentionEnabled: z.boolean().optional(),
  // 空串是「删除选择、回到跟随」的哨兵：RPC 会吞掉 undefined，normalizeSettingsPatch 把它归一成删除。
  dynamicWorkflowMode: z.union([z.enum(DYNAMIC_WORKFLOW_MODES), z.literal("")]).optional(),
  enabledBuiltinAgentCliProviders: enabledBuiltinAgentCliProvidersSchema.optional(),
  startPlanRecommendationDismissed: z.boolean().optional(),
  providerFamilyConnectionSelections: providerFamilyConnectionSelectionSettingsSchema.optional(),
  providerFamilyDomain: z.union([providerFamilyDomainSchema, z.literal("")]).optional(),
  providerFamilyDomainUpdatedAt: z.number().int().nonnegative().optional(),
  providerFamilyDomainMigrated: z.boolean().optional(),
  nativeSearchEnhancementsEnabled: z.boolean().optional(),
  toolSearchMode: appToolSearchModeSchema.optional(),
  totalTokensReminderEnabled: z.boolean().optional(),
  agentAlwaysBackgroundEnabled: z.boolean().optional(),
  onboardingOccupation: z
    .enum([
      "office",
      "developer",
      "independent",
      "infrastructure",
      "product",
      "design",
      "student",
      "creator",
      "operations",
      "marketing",
      "finance",
      "accounting",
      "legal",
      "other",
    ])
    .nullish(),
  proactiveSuggestionsEnabled: z.boolean().optional(),
  memoryEnabled: z.boolean().optional(),
  claudeMemEnabled: z.boolean().optional(),
  imageGeneration: imageGenerationSettingsSchema.optional(),
  webSearch: webSearchSettingsSchema.optional(),
  replyLanguage: replyLanguageSchema.optional(),
  lastWorkspaceSession: z.array(appWorkspaceSessionEntrySchema).optional(),
  lastActiveWorkspace: appWorkspaceSessionEntrySchema.nullable().optional(),
  remoteConversationWorkspaceBySourceServerId: z
    .record(nonEmptyStringSchema, remoteConversationWorkspaceRecordSchema)
    .optional(),
  sourceServers: z.array(sourceServerRecordSchema).optional(),
  connectionProfiles: z.array(connectionProfileSchema).optional(),
  sourceServerWorkspaceHistory: z.array(sourceServerWorkspaceHistoryEntrySchema).optional(),
  remoteStartupAutoReconnectEnabled: z.boolean().optional(),
  sourceServerDirectoryMigrationVersion: z.literal(1).optional(),
  remoteBoundaryOnboardingVersion: z.literal(2).optional(),
  remoteBoundaryIntroAcknowledgedVersion: z.literal(1).optional(),
  lastActiveTabIndex: z.number().int().nonnegative().optional(),
  lastActiveTaskByWorkspace: z.record(z.string(), z.string()).optional(),
  dataBaseDir: z.string().trim().min(1).optional(),
  pendingPostUpdateReleaseNotes: postUpdateReleaseNotesPayloadSchema.optional(),
  receivePreviewUpdates: z.boolean().optional(),
  autoDownloadAndInstallUpdates: z.boolean().optional(),
  skippedElectronUpdateVersions: z
    .partialRecord(electronReleaseChannelSchema, nonEmptyStringSchema)
    .optional(),
  settingsSyncFirstRunPromptHandled: z.boolean().optional(),
  webRemoteControlRelayV2Device: webRemoteControlRelayV2DeviceSchema.optional(),
  webRemoteControlExternalRelayDevice: webRemoteControlExternalRelayDeviceSchema.optional(),
  webRemoteControlLastEnabledContext: webRemoteControlLastEnabledContextSchema.optional(),
  zcodeEndpointOrigin: zcodeEndpointOriginSchema.optional(),
});
