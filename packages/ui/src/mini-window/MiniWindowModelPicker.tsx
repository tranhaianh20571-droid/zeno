/**
 * 小浮窗底部紧凑模型与思考强度选择器（纯展示，不直触服务或 window.zcode）。
 *
 * - 复用 `thoughtLevelLabelId` 映射标准思考档位词条；
 * - 仅传结构化 `ModelSelection` 给回调 `onSelectModel`，避免同名自定义 Provider 串台。
 */
import { useCallback, useMemo, useState } from "react";
import { Brain, Check, ChevronDown, Loader2 } from "lucide-react";
import type { ModelSelection } from "@zcode/shared";
import { useOptionalZCodeIntl } from "../i18n/IntlProvider.js";
import { thoughtLevelLabelId } from "../chat-input-toolbar/thoughtLevelLabels.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { Input } from "../components/ui/input.js";
import { cn } from "../components/lib/utils.js";
import {
  filterMiniWindowModelGroups,
  findMiniWindowModelOption,
  formatMiniWindowModelTriggerLabel,
  resolveMiniWindowModelSelection,
} from "./modelHelpers.js";
import type { MiniWindowLabels, MiniWindowModelProviderGroup } from "./types.js";

export interface MiniWindowModelPickerProps {
  readonly modelGroups: readonly MiniWindowModelProviderGroup[];
  readonly selectedModel?: ModelSelection | null;
  readonly modelSwitching?: boolean;
  readonly modelError?: string | null;
  readonly labels: MiniWindowLabels;
  readonly onSelectModel: (selection: ModelSelection) => void | Promise<void>;
}

export function MiniWindowModelPicker({
  modelGroups,
  selectedModel,
  modelSwitching = false,
  modelError,
  labels,
  onSelectModel,
}: MiniWindowModelPickerProps) {
  const { intl } = useOptionalZCodeIntl();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const formatThoughtLevel = useCallback(
    (level: string) => {
      const labelId = thoughtLevelLabelId(level);
      if (labelId && intl) {
        const formatted = intl.formatMessage({ id: labelId });
        if (formatted && formatted !== labelId) return formatted;
      }
      return level;
    },
    [intl],
  );

  const filteredGroups = useMemo(
    () => filterMiniWindowModelGroups(modelGroups, query),
    [modelGroups, query],
  );

  const activeEntry = useMemo(
    () => findMiniWindowModelOption(modelGroups, selectedModel),
    [modelGroups, selectedModel],
  );

  const activeReasoningLevels = activeEntry?.model.reasoningLevels ?? [];
  const activeReasoningLevel = selectedModel?.options?.reasoningLevel;

  const triggerText = useMemo(
    () =>
      formatMiniWindowModelTriggerLabel(
        selectedModel,
        modelGroups,
        labels.modelPlaceholder,
        formatThoughtLevel,
      ),
    [selectedModel, modelGroups, labels.modelPlaceholder, formatThoughtLevel],
  );

  const tooltip = [
    triggerText.modelLabel,
    triggerText.thoughtLabel ? `${labels.thoughtLevelLabel}: ${triggerText.thoughtLabel}` : null,
    modelError ?? null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="mini-window-model-trigger"
          aria-label={labels.modelSelectLabel}
          title={tooltip}
          disabled={modelSwitching}
          className={cn(
            "flex h-7 max-w-44 min-w-0 items-center gap-1 rounded-lg px-2 text-ui-xs transition-colors [@media(max-width:300px)]:flex-1 [@media(max-width:300px)]:px-1",
            "text-foreground-subtle hover:bg-hover hover:text-foreground",
            "focus-visible:ring-1 focus-visible:ring-ring/40 focus-visible:outline-none",
            "disabled:opacity-60",
            modelError && "text-destructive",
          )}
        >
          {modelSwitching ? (
            <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
          ) : null}
          <span className="min-w-0 flex-1 truncate text-left">{triggerText.modelLabel}</span>
          {triggerText.thoughtLabel ? (
            <span
              data-testid="mini-window-thought-badge"
              className="max-w-20 shrink-0 truncate rounded-sm bg-surface px-1 py-px text-ui-xs text-foreground-subtlest [@media(max-width:270px)]:hidden"
            >
              {triggerText.thoughtLabel}
            </span>
          ) : null}
          <ChevronDown className="size-3 shrink-0 text-foreground-subtlest" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="start"
        side="top"
        sideOffset={6}
        data-testid="mini-window-model-menu"
        className="flex max-h-(--radix-dropdown-menu-content-available-height) w-64 max-w-(--radix-dropdown-menu-content-available-width) flex-col overflow-y-auto p-1 [app-region:no-drag]"
      >
        {selectedModel && activeReasoningLevels.length > 0 ? (
          <>
            <div className="px-2 py-1">
              <div className="mb-1 flex items-center gap-1 text-ui-xs text-foreground-subtle">
                <Brain className="size-3 shrink-0" aria-hidden="true" />
                <span>{labels.thoughtLevelLabel}</span>
              </div>
              <div className="flex flex-wrap gap-1" data-testid="mini-window-thought-options">
                {activeReasoningLevels.map((level) => {
                  const selected = activeReasoningLevel === level;
                  const label = formatThoughtLevel(level);
                  return (
                    <button
                      key={level}
                      type="button"
                      data-testid={`mini-window-thought-option-${level}`}
                      aria-pressed={selected}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        void onSelectModel({
                          providerId: selectedModel.providerId,
                          modelId: selectedModel.modelId,
                          options: { reasoningLevel: level },
                        });
                      }}
                      className={cn(
                        "rounded-md border px-1.5 py-0.5 text-ui-xs transition-colors",
                        selected
                          ? "border-border bg-selected text-foreground"
                          : "border-transparent bg-surface text-foreground-subtle hover:bg-hover hover:text-foreground",
                      )}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
            <DropdownMenuSeparator />
          </>
        ) : null}

        <div className="px-1 pb-1" onKeyDown={(event) => event.stopPropagation()}>
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={labels.modelSearchPlaceholder}
            aria-label={labels.modelSearchPlaceholder}
            data-testid="mini-window-model-search"
            className="h-7 rounded-md bg-input text-ui-caption"
          />
        </div>

        {modelError ? (
          <div
            role="alert"
            className="px-2 py-1 text-ui-xs break-words text-destructive"
            data-testid="mini-window-model-error"
          >
            {modelError}
          </div>
        ) : null}

        <DropdownMenuSeparator />

        <div className="min-h-16 max-h-52 overflow-y-auto">
          {filteredGroups.length === 0 ? (
            <div className="px-2 py-3 text-center text-ui-caption text-foreground-subtle">
              {labels.noModels}
            </div>
          ) : (
            filteredGroups.map((group, groupIndex) => (
              <div key={group.providerId}>
                {groupIndex > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuLabel className="truncate px-2 py-1 text-ui-xs text-foreground-subtle">
                  {group.providerName}
                </DropdownMenuLabel>
                {group.models.map((model) => {
                  const isSelected =
                    selectedModel?.providerId === group.providerId &&
                    selectedModel?.modelId === model.modelId;
                  return (
                    <DropdownMenuItem
                      key={`${group.providerId}/${model.modelId}`}
                      data-testid={`mini-window-model-item-${group.providerId}-${model.modelId}`}
                      className="gap-2 rounded-md px-2 py-1.5 text-ui-caption"
                      onSelect={() => {
                        const next = resolveMiniWindowModelSelection(
                          modelGroups,
                          selectedModel,
                          group.providerId,
                          model.modelId,
                        );
                        void onSelectModel(next);
                      }}
                    >
                      <span className="flex size-3.5 shrink-0 items-center justify-center">
                        {isSelected ? (
                          <Check className="size-3 text-foreground" aria-hidden="true" />
                        ) : null}
                      </span>
                      <span className="min-w-0 flex-1 truncate" title={model.modelId}>
                        {model.displayName}
                      </span>
                    </DropdownMenuItem>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
