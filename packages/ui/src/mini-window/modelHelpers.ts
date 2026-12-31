/**
 * 小浮窗模型与思考强度纯函数（无 React、无 IO）。
 *
 * 复用 `@zcode/shared` 的 `ModelSelection` 契约，不解析/拼接字符串作为权威状态，
 * 避免同名自定义 Provider 串台。
 */
import type { ModelSelection } from "@zcode/shared";
import type {
  MiniWindowModelOption,
  MiniWindowModelProviderGroup,
} from "./types.js";

/** 与 `ModelSelectionProviderView` 最小结构对齐，避免强制拖入重依赖。 */
export interface MiniWindowModelProviderSource {
  readonly providerId: string;
  // Host 在未配置展示名时返回 null，与缺省同义。
  readonly providerName?: string | Readonly<Record<string, string>> | null;
  readonly models: ReadonlyArray<{
    readonly modelId: string;
    readonly config?: {
      readonly displayName?: string;
      readonly name?: string;
      readonly optionSpecs?: {
        readonly reasoningLevel?: {
          readonly values?: readonly string[];
        };
      };
    };
  }>;
}

function resolveProviderName(source: MiniWindowModelProviderSource): string {
  const raw = source.providerName;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw && typeof raw === "object") {
    const candidate =
      raw["zh-CN"] || raw["en-US"] || Object.values(raw).find((value) => value.trim().length > 0);
    if (candidate?.trim()) return candidate.trim();
  }
  return source.providerId;
}

export function buildMiniWindowModelGroups(
  providers: readonly MiniWindowModelProviderSource[],
): MiniWindowModelProviderGroup[] {
  const groups: MiniWindowModelProviderGroup[] = [];
  for (const provider of providers) {
    const models: MiniWindowModelOption[] = [];
    const seenModels = new Set<string>();
    for (const model of provider.models) {
      const modelId = model.modelId.trim();
      if (!modelId || seenModels.has(modelId)) continue;
      seenModels.add(modelId);
      const displayName =
        model.config?.displayName?.trim() || model.config?.name?.trim() || modelId;
      const reasoningLevels = (model.config?.optionSpecs?.reasoningLevel?.values ?? []).filter(
        (level) => level.trim().length > 0,
      );
      models.push({ modelId, displayName, reasoningLevels });
    }
    if (models.length === 0) continue;
    groups.push({
      providerId: provider.providerId,
      providerName: resolveProviderName(provider),
      models,
    });
  }
  return groups;
}

export function findMiniWindowModelOption(
  groups: readonly MiniWindowModelProviderGroup[],
  selection: ModelSelection | null | undefined,
): {
  readonly provider: MiniWindowModelProviderGroup;
  readonly model: MiniWindowModelOption;
} | null {
  if (!selection) return null;
  const provider = groups.find((item) => item.providerId === selection.providerId);
  if (!provider) return null;
  const model = provider.models.find((item) => item.modelId === selection.modelId);
  if (!model) return null;
  return { provider, model };
}

/**
 * 切换模型时构建合法的 `ModelSelection`：
 * - 若目标模型无思考档位，省略 `options`；
 * - 若当前档位在目标模型支持列表内，保留它；
 * - 否则回落到目标模型声明的第一个档位，避免缺档位触发解析失败。
 */
export function resolveMiniWindowModelSelection(
  groups: readonly MiniWindowModelProviderGroup[],
  current: ModelSelection | null | undefined,
  nextProviderId: string,
  nextModelId: string,
): ModelSelection {
  const found = findMiniWindowModelOption(groups, {
    providerId: nextProviderId,
    modelId: nextModelId,
  });
  const levels = found?.model.reasoningLevels ?? [];
  if (levels.length === 0) {
    return { providerId: nextProviderId, modelId: nextModelId };
  }
  const currentLevel = current?.options?.reasoningLevel;
  const reasoningLevel =
    currentLevel && levels.includes(currentLevel) ? currentLevel : levels[0]!;
  return {
    providerId: nextProviderId,
    modelId: nextModelId,
    options: { reasoningLevel },
  };
}

export function filterMiniWindowModelGroups(
  groups: readonly MiniWindowModelProviderGroup[],
  query: string,
): MiniWindowModelProviderGroup[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...groups];
  const filtered: MiniWindowModelProviderGroup[] = [];
  for (const group of groups) {
    const providerMatched =
      group.providerName.toLowerCase().includes(normalized) ||
      group.providerId.toLowerCase().includes(normalized);
    const models = providerMatched
      ? group.models
      : group.models.filter(
          (model) =>
            model.displayName.toLowerCase().includes(normalized) ||
            model.modelId.toLowerCase().includes(normalized),
        );
    if (models.length > 0) {
      filtered.push({ ...group, models });
    }
  }
  return filtered;
}

export function formatMiniWindowModelTriggerLabel(
  selection: ModelSelection | null | undefined,
  groups: readonly MiniWindowModelProviderGroup[],
  fallbackLabel: string,
  formatThoughtLevel?: (level: string) => string,
): { readonly modelLabel: string; readonly thoughtLabel?: string } {
  if (!selection) return { modelLabel: fallbackLabel };
  const found = findMiniWindowModelOption(groups, selection);
  const modelLabel = found?.model.displayName || selection.modelId;
  const rawThought = selection.options?.reasoningLevel;
  if (!rawThought) return { modelLabel };
  const thoughtLabel = formatThoughtLevel ? formatThoughtLevel(rawThought) : rawThought;
  return { modelLabel, thoughtLabel };
}
