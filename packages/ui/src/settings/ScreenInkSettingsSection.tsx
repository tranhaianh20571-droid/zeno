/**
 * 独立「画笔」设置页（与 MiniSkydive 桌面控制完全解耦，仅用于将标注与截图发送给当前 ZCode 对话）。
 * 所有解释文案收进小问号圆圈 `?`（悬停/点击弹出），保持设置行清爽。
 */
import { useCallback, useEffect, useState } from "react";
import type { JSX } from "react";
import { HelpCircle } from "lucide-react";
import {
  CUA_INK_BRUSH_COLOR_DEFAULT,
  CUA_INK_BRUSH_WIDTH_DEFAULT,
  CUA_INK_BRUSH_WIDTH_MAX,
  CUA_INK_BRUSH_WIDTH_MIN,
  CUA_INK_LEGEND_MAX_LENGTH,
} from "@zcode/shared";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { Input } from "@/components/ui/input.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { Switch } from "@/components/ui/switch.js";
import { SettingsFormActions } from "@/settings/SettingsFormActions.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { toast } from "@/components/ui/toast.js";

function HelpTip(props: { text: string; label: string }): JSX.Element {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={props.label}
          title={props.text}
          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground"
        >
          <HelpCircle className="size-3.5" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        className="max-w-72 p-2.5 text-ui-xs leading-relaxed"
      >
        {props.text}
      </PopoverContent>
    </Popover>
  );
}

export function ScreenInkSettingsSection(): JSX.Element {
  const { intl } = useZCodeIntl();
  const { settings, update } = useSettings();

  const [color, setColor] = useState(settings?.cuaInkBrushColor ?? CUA_INK_BRUSH_COLOR_DEFAULT);
  const [width, setWidth] = useState(
    String(settings?.cuaInkBrushWidth ?? CUA_INK_BRUSH_WIDTH_DEFAULT),
  );
  const [legend, setLegend] = useState(settings?.cuaInkLegend ?? "");
  const [autoClearAfterSend, setAutoClearAfterSend] = useState(
    settings?.cuaInkAutoClearAfterSend !== false,
  );
  const [middleClickToggle, setMiddleClickToggle] = useState(
    settings?.cuaInkMiddleClickToggle !== false,
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setColor(settings.cuaInkBrushColor ?? CUA_INK_BRUSH_COLOR_DEFAULT);
    setWidth(String(settings.cuaInkBrushWidth ?? CUA_INK_BRUSH_WIDTH_DEFAULT));
    setLegend(settings.cuaInkLegend ?? "");
    setAutoClearAfterSend(settings.cuaInkAutoClearAfterSend !== false);
    setMiddleClickToggle(settings.cuaInkMiddleClickToggle !== false);
  }, [settings]);

  const savedColor = settings?.cuaInkBrushColor ?? CUA_INK_BRUSH_COLOR_DEFAULT;
  const savedWidth = String(settings?.cuaInkBrushWidth ?? CUA_INK_BRUSH_WIDTH_DEFAULT);
  const savedLegend = settings?.cuaInkLegend ?? "";
  const savedAutoClearAfterSend = settings?.cuaInkAutoClearAfterSend !== false;
  const savedMiddleClickToggle = settings?.cuaInkMiddleClickToggle !== false;
  const middleClickLabel = intl.formatMessage({ id: "settings.screenInk.middleClickToggle" });
  const dirty =
    color !== savedColor ||
    width !== savedWidth ||
    legend !== savedLegend ||
    autoClearAfterSend !== savedAutoClearAfterSend ||
    middleClickToggle !== savedMiddleClickToggle;

  const handleSave = useCallback(async () => {
    const parsedWidth = Math.round(Number(width));
    const safeWidth = Number.isFinite(parsedWidth)
      ? Math.min(CUA_INK_BRUSH_WIDTH_MAX, Math.max(CUA_INK_BRUSH_WIDTH_MIN, parsedWidth))
      : CUA_INK_BRUSH_WIDTH_DEFAULT;
    setSaving(true);
    try {
      await update({
        cuaInkBrushColor: color.trim() || CUA_INK_BRUSH_COLOR_DEFAULT,
        cuaInkBrushWidth: safeWidth,
        cuaInkLegend: legend.slice(0, CUA_INK_LEGEND_MAX_LENGTH),
        cuaInkAutoClearAfterSend: autoClearAfterSend,
        cuaInkMiddleClickToggle: middleClickToggle,
      });
      toast(intl.formatMessage({ id: "settings.screenInk.saved" }));
    } catch (error) {
      toast(
        intl.formatMessage(
          { id: "settings.computerUse.advanced.saveFailed" },
          { error: error instanceof Error ? error.message : String(error) },
        ),
      );
    } finally {
      setSaving(false);
    }
  }, [autoClearAfterSend, color, intl, legend, middleClickToggle, update, width]);

  const handleReset = useCallback(() => {
    setColor(savedColor);
    setWidth(savedWidth);
    setLegend(savedLegend);
    setAutoClearAfterSend(savedAutoClearAfterSend);
    setMiddleClickToggle(savedMiddleClickToggle);
  }, [savedAutoClearAfterSend, savedColor, savedLegend, savedMiddleClickToggle, savedWidth]);

  return (
    <div className="space-y-4">
      <SettingsGroupCard>
        <SettingsRow
          searchId="settings.computerUse.ink.brushColor"
          label={
            <span className="inline-flex items-center gap-1.5">
              {intl.formatMessage({ id: "settings.computerUse.ink.brushColor" })}
              <HelpTip
                label={intl.formatMessage({ id: "settings.screenInk.helpLabel" })}
                text={intl.formatMessage({ id: "settings.screenInk.standaloneHint" })}
              />
            </span>
          }
          control={
            <div className="flex items-center gap-2">
              <input
                type="color"
                value={/^#[0-9a-f]{6}$/i.test(color) ? color : CUA_INK_BRUSH_COLOR_DEFAULT}
                onChange={(event) => setColor(event.target.value)}
                className="h-8 w-10 cursor-pointer rounded border border-border bg-transparent p-0.5"
              />
              <Input
                value={color}
                onChange={(event) => setColor(event.target.value)}
                className="w-28 font-mono text-ui-xs"
              />
            </div>
          }
        />
        <SettingsRow
          label={intl.formatMessage({ id: "settings.computerUse.ink.brushWidth" })}
          control={
            <Input
              type="number"
              min={CUA_INK_BRUSH_WIDTH_MIN}
              max={CUA_INK_BRUSH_WIDTH_MAX}
              value={width}
              onChange={(event) => setWidth(event.target.value)}
              className="w-24"
            />
          }
        />
        <SettingsRow
          searchId="settings.computerUse.ink.legend"
          label={
            <span className="inline-flex items-center gap-1.5">
              {intl.formatMessage({ id: "settings.computerUse.ink.legend" })}
              <HelpTip
                label={intl.formatMessage({ id: "settings.computerUse.ink.legend" })}
                text={intl.formatMessage({ id: "settings.screenInk.legendHint" })}
              />
            </span>
          }
          control={
            <Input
              value={legend}
              maxLength={CUA_INK_LEGEND_MAX_LENGTH}
              onChange={(event) => setLegend(event.target.value)}
              placeholder={intl.formatMessage({ id: "settings.screenInk.legendPlaceholder" })}
              className="w-72"
            />
          }
        />
        <SettingsRow
          searchId="settings.screenInk.autoClearAfterSend"
          label={
            <span className="inline-flex items-center gap-1.5">
              {intl.formatMessage({ id: "settings.screenInk.autoClearAfterSend" })}
              <HelpTip
                label={intl.formatMessage({ id: "settings.screenInk.autoClearAfterSend" })}
                text={intl.formatMessage({ id: "settings.screenInk.autoClearAfterSendHint" })}
              />
            </span>
          }
          control={
            <Switch
              checked={autoClearAfterSend}
              onCheckedChange={setAutoClearAfterSend}
              aria-label={intl.formatMessage({ id: "settings.screenInk.autoClearAfterSend" })}
              data-testid="settings-screen-ink-auto-clear-switch"
            />
          }
        />
        <SettingsRow
          searchId="settings.screenInk.middleClickToggle"
          label={
            <span className="inline-flex items-center gap-1.5">
              {middleClickLabel}
              <HelpTip
                label={intl.formatMessage({ id: "settings.screenInk.helpLabel" })}
                text={intl.formatMessage({ id: "settings.screenInk.standaloneHint" })}
              />
            </span>
          }
          control={
            <Switch
              checked={middleClickToggle}
              onCheckedChange={setMiddleClickToggle}
              aria-label={middleClickLabel}
              data-testid="settings-screen-ink-middle-click-switch"
            />
          }
        />
        <SettingsRow
          searchId="settings.screenInk.shortcutsTitle"
          label={intl.formatMessage({ id: "settings.screenInk.shortcutsTitle" })}
          description={intl.formatMessage({ id: "settings.screenInk.shortcutsHint" })}
          control={
            <Button
              type="button"
              variant="outline"
              size="lg"
              data-testid="settings-screen-ink-open-shortcuts"
              onClick={() => setPendingSettingsSectionIntent("shortcuts")}
            >
              {intl.formatMessage({ id: "settings.screenInk.openShortcuts" })}
            </Button>
          }
        />
        {dirty ? (
          <div className="border-t border-border/60 px-4 py-3">
            <SettingsFormActions>
              <Button
                type="button"
                variant="outline"
                size="lg"
                disabled={saving}
                onClick={handleReset}
              >
                {intl.formatMessage({ id: "common.cancel" })}
              </Button>
              <Button
                type="button"
                variant="default"
                size="lg"
                disabled={saving}
                onClick={() => void handleSave()}
              >
                {saving
                  ? intl.formatMessage({ id: "common.saving" })
                  : intl.formatMessage({ id: "common.save" })}
              </Button>
            </SettingsFormActions>
          </div>
        ) : null}
      </SettingsGroupCard>
    </div>
  );
}
