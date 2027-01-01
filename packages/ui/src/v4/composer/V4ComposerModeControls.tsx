import { modeTriggerColor } from "@/chat-input-toolbar/display-help.js";
import { memo, useCallback, useMemo } from "react";
import { ChevronDownIcon, LightbulbIcon, ShieldCheckIcon } from "lucide-react";
import type { ZCodeConfigOption } from "@zcode/shared";
import {
  TID_CHAT_MODE_SELECT_TRIGGER,
  TID_CHAT_MODE_SELECT_ITEM,
  TID_V4_COMPOSER_INPUT,
  testId,
} from "@zcode/shared/test-ids";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@/components/ui/dropdown-menu.js";
import { RollingToolbarLabel } from "@/chat-input-toolbar/RollingToolbarLabel.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { isCoarseTouchDevice } from "@/lib/pickerFocus.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import {
  getNextConfigSelectValue,
  useToolbarShortcutBindings,
} from "@/v4/composer/toolbarShortcuts.js";
import type { V4ComposerToolbarProps } from "@/v4/composer/V4ComposerToolbar.js";

function noop(): void {}

const GOVERNANCE_MODES = ["native", "intent"] as const;

/** 输入框只切换 Native / Intent；执行策略固定为 YOLO。 */
function V4ComposerModeSwitchImpl({
  draftConfig,
  disabled,
  compactSurface = false,
  activeConfigPicker,
  onConfigPickerOpenChange,
  onSwitchMode,
}: Pick<
  V4ComposerToolbarProps,
  | "workspacePath"
  | "workspaceIdentity"
  | "provider"
  | "draftConfig"
  | "disabled"
  | "compactSurface"
  | "activeConfigPicker"
  | "onConfigPickerOpenChange"
  | "onSwitchMode"
>) {
  const { intl } = useZCodeIntl();
  const modeShortcutLabel = useShortcutCommandLabel("cycleSessionMode");
  const intentEnabled = draftConfig?.planEnabled ?? false;
  const selectedMode = intentEnabled ? "intent" : "native";
  const modeOption = useMemo<ZCodeConfigOption>(
    () => ({
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: selectedMode,
      options: GOVERNANCE_MODES.map((mode) => ({ value: mode, name: mode })),
    }),
    [selectedMode],
  );
  const cycle = useCallback(() => {
    const next = getNextConfigSelectValue(modeOption);
    if (next) onSwitchMode(next === "intent" ? "plan" : "plan-off");
  }, [modeOption, onSwitchMode]);
  useToolbarShortcutBindings({
    hasAnyOption: Boolean(draftConfig),
    toolbarDisabled: disabled,
    modelMenuDisabled: true,
    modeOption,
    onCycleSessionMode: cycle,
    onOpenModelMenu: noop,
    onCycleThoughtLevel: noop,
  });
  if (!draftConfig) return null;
  const SelectedIcon = intentEnabled ? LightbulbIcon : ShieldCheckIcon;
  const selectedLabel = intl.formatMessage({ id: `chat.mode.${selectedMode}` });
  return (
    <div className="flex min-w-0 items-center gap-1">
      <DropdownMenu
        open={activeConfigPicker === "mode"}
        onOpenChange={(open) => onConfigPickerOpenChange("mode", open)}
      >
        <ControlHintTooltip
          title={intl.formatMessage({ id: "chat.toolbar.mode.label" })}
          shortcut={modeShortcutLabel}
          open={activeConfigPicker === "mode" ? false : undefined}
        >
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              data-testid={TID_CHAT_MODE_SELECT_TRIGGER}
              data-governance-mode={selectedMode}
              data-composer-collapse-priority="1"
              aria-label={intl.formatMessage({ id: "chat.toolbar.mode.label" })}
              className={cn(
                "group/mode h-7 shrink-0 gap-1 rounded-lg px-2 text-ui-base data-[composer-compact=true]:w-7 data-[composer-compact=true]:px-0",
                compactSurface && "px-1.5 @sm/composer:px-2",
                modeTriggerColor(intentEnabled ? "plan" : "build"),
              )}
            >
              <SelectedIcon className="size-4" />
              <span
                className={cn(
                  "inline group-data-[composer-compact=true]/mode:hidden",
                  compactSurface && "hidden @sm/composer:inline",
                )}
              >
                <RollingToolbarLabel label={selectedLabel} />
              </span>
              <ChevronDownIcon
                className={cn(
                  "size-3.5 group-data-[composer-compact=true]/mode:hidden",
                  compactSurface && "hidden @sm/composer:inline",
                )}
              />
            </Button>
          </DropdownMenuTrigger>
        </ControlHintTooltip>
        <DropdownMenuContent
          side="top"
          sideOffset={4}
          className="w-72"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!useConfirmDialogStore.getState().pendingRequest && !isCoarseTouchDevice())
              document
                .querySelector<HTMLElement>(`[data-testid="${TID_V4_COMPOSER_INPUT}"]`)
                ?.focus();
          }}
        >
          <DropdownMenuRadioGroup
            value={selectedMode}
            onValueChange={(value) => {
              onSwitchMode(value === "intent" ? "plan" : "plan-off");
            }}
          >
            {GOVERNANCE_MODES.map((mode) => {
              const ModeIcon = mode === "intent" ? LightbulbIcon : ShieldCheckIcon;
              return (
                <DropdownMenuRadioItem
                  key={mode}
                  value={mode}
                  data-testid={testId(TID_CHAT_MODE_SELECT_ITEM, mode)}
                  className="min-h-13 items-start gap-3 py-2"
                >
                  <ModeIcon className="mt-0.5 size-4.5 shrink-0" />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span>{intl.formatMessage({ id: `chat.mode.${mode}` })}</span>
                    <span className="text-ui-sm text-foreground-subtle">
                      {intl.formatMessage({ id: `chat.mode.${mode}.description` })}
                    </span>
                  </span>
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
export const V4ComposerModeSwitch = memo(V4ComposerModeSwitchImpl);
