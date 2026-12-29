// 首次升级迁移：把旧官方 computer-use 插件开关（enabledPlugins["computer-use@zcode-plugins-official"]）
// 迁移为 cuaEnabled: true；只做一次（cuaEnabledMigrationInitialized），绝不覆盖显式 cuaEnabled。
import {
  CUA_LEGACY_OFFICIAL_PLUGIN_ID,
  resolveLegacyCuaEnabledMigration,
} from "@zcode/shared";
import { normalizePluginIdKey, readUserPluginConfigState } from "#src/plugin-sync/pluginSyncService.js";

export interface LegacyCuaMigrationSettingService {
  get(): Promise<{
    cuaEnabled?: boolean;
    cuaEnabledMigrationInitialized?: boolean;
  }>;
  update(patch: {
    cuaEnabled?: boolean;
    cuaEnabledMigrationInitialized?: boolean;
  }): Promise<void>;
}

export interface LegacyCuaMigrationResult {
  /** 是否执行了写入（首次迁移或补标记）。 */
  readonly migrated: boolean;
  readonly cuaEnabled?: boolean;
  readonly legacyPluginEnabled: boolean;
}

export interface LegacyCuaMigrationOptions {
  /** 读取旧插件开关（缺省读用户 CLI config.json）；返回 true 表示旧官方插件处于启用态。 */
  readLegacyPluginEnabled?: () => Promise<boolean>;
}

async function defaultReadLegacyPluginEnabled(): Promise<boolean> {
  const state = await readUserPluginConfigState();
  const enabled = state.enabledOverrides.get(normalizePluginIdKey(CUA_LEGACY_OFFICIAL_PLUGIN_ID));
  return enabled === true;
}

/**
 * 运行一次性迁移：
 * - 已有 `cuaEnabledMigrationInitialized === true` → 跳过；
 * - 否则读取旧官方插件开关，写入 `{ cuaEnabled, cuaEnabledMigrationInitialized: true }`；
 * - 显式 `cuaEnabled` 在 setting.json 读取阶段已被标记为已迁移，不会走到这里覆盖。
 */
export async function runLegacyCuaEnabledMigration(
  settingService: LegacyCuaMigrationSettingService,
  options: LegacyCuaMigrationOptions = {},
): Promise<LegacyCuaMigrationResult> {
  const settings = await settingService.get();
  if (settings.cuaEnabledMigrationInitialized === true) {
    return { migrated: false, legacyPluginEnabled: false };
  }
  let legacyPluginEnabled = false;
  try {
    legacyPluginEnabled = await (options.readLegacyPluginEnabled ?? defaultReadLegacyPluginEnabled)();
  } catch {
    // 旧插件配置不可读按未启用处理，但依然写入标记，避免每次启动重复尝试。
    legacyPluginEnabled = false;
  }
  const migration = resolveLegacyCuaEnabledMigration({
    cuaEnabledMigrationInitialized: settings.cuaEnabledMigrationInitialized,
    legacyComputerUsePluginEnabled: legacyPluginEnabled,
  });
  if (!migration) {
    return { migrated: false, legacyPluginEnabled };
  }
  await settingService.update(migration);
  return {
    migrated: true,
    cuaEnabled: migration.cuaEnabled,
    legacyPluginEnabled,
  };
}
