import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Pencil, RotateCcw, X } from "lucide-react";
import {
  CUA_SHORTCUT_DEFAULTS,
  isValidCuaGlobalShortcut,
  normalizeCuaShortcutAccelerator,
  resolveCuaPaletteShortcut,
  SHORTCUT_COMMANDS,
  getDefaultShortcutBindings,
  type CuaShortcuts,
  type ShortcutCommandId,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Kbd, KbdGroup } from "@/components/ui/kbd.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { useSettingsSearchTarget } from "@/settings-search/SettingsSearchTarget.js";
import {
  buildShortcutOverridesAfterAppend,
  buildShortcutOverridesAfterSteal,
  buildShortcutOverridesWithBindingAt,
  checkShortcutBindingConflict,
  isSamePhysicalBinding,
} from "@/shortcuts/conflicts.js";
import { formatShortcutBindingLabel } from "@/shortcuts/label.js";
import {
  recordCuaShortcutEvent,
  resolveEffectiveShortcutBindings,
  setShortcutRecordingActive,
} from "@/shortcuts/bindings.js";
import { ShortcutBindingRow, type RecordingState } from "@/settings/ShortcutBindingRow.js";
import { ShortcutSearchBar } from "@/settings/ShortcutSearchBar.js";
import { useShortcutKeySearch } from "@/settings/useShortcutKeySearch.js";
import { useShortcutRecording } from "@/settings/useShortcutRecording.js";

/**
 * 快捷键设置分区：命令表只读展示 + 键盘录入 + 冲突处理。
 * 只读写 shortcutBindings 覆盖数据，键位语义（匹配/录制/冲突/抢绑）全部经 shortcuts 内核。
 * 系统保留键直接拒绝；app 内命令占用提示占用者并支持二次确认抢绑。
 * 单行多绑定：一个命令一行，多组键帽在键位列纵向排列；每条可替换/删除，
 * 命令级「+」追加；同命令物理等价重复在录制入口拒绝。
 */
export function ShortcutSettingsSection({ isDesktop = false }: { isDesktop?: boolean }) {
  const { intl } = useZCodeIntl();
  const { settings, update } = useSettings();
  const platform = usePlatform();
  const [query, setQuery] = useState("");
  const [recording, setRecording] = useState<RecordingState | null>(null);
  const keySearch = useShortcutKeySearch();
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  const overrides = settings?.shortcutBindings;
  const effective = useMemo(() => resolveEffectiveShortcutBindings(overrides), [overrides]);
  const cuaShortcuts: Required<CuaShortcuts> = useMemo(
    () => ({
      miniWindow: settings?.cuaShortcuts?.miniWindow ?? CUA_SHORTCUT_DEFAULTS.miniWindow,
      screenInk: settings?.cuaShortcuts?.screenInk ?? CUA_SHORTCUT_DEFAULTS.screenInk,
      inkPalette: resolveCuaPaletteShortcut(settings?.cuaShortcuts?.inkPalette),
      inkClear: settings?.cuaShortcuts?.inkClear ?? CUA_SHORTCUT_DEFAULTS.inkClear,
      voiceCommand: settings?.cuaShortcuts?.voiceCommand ?? CUA_SHORTCUT_DEFAULTS.voiceCommand,
      feedbackBar: settings?.cuaShortcuts?.feedbackBar ?? CUA_SHORTCUT_DEFAULTS.feedbackBar,
    }),
    [settings?.cuaShortcuts],
  );
  const [editingCuaKey, setEditingCuaKey] = useState<keyof CuaShortcuts | null>(null);
  const [cuaDraftValue, setCuaDraftValue] = useState("");
  const [cuaDraftError, setCuaDraftError] = useState<string | null>(null);
  const cuaScreenInkTarget = useSettingsSearchTarget("settings.computerUse.ink.screenInkShortcut");
  const cuaMiniWindowTarget = useSettingsSearchTarget("settings.computerUse.miniWindow.shortcut");
  const cuaVoiceCommandTarget = useSettingsSearchTarget(
    "settings.computerUse.voiceCommand.shortcut",
  );
  const cuaInkClearTarget = useSettingsSearchTarget("settings.computerUse.ink.inkClearShortcut");
  const cuaInkPaletteTarget = useSettingsSearchTarget(
    "settings.computerUse.ink.inkPaletteShortcut",
  );

  const hasCuaShortcutOverrides =
    cuaShortcuts.miniWindow !== CUA_SHORTCUT_DEFAULTS.miniWindow ||
    cuaShortcuts.screenInk !== CUA_SHORTCUT_DEFAULTS.screenInk ||
    cuaShortcuts.inkPalette !== CUA_SHORTCUT_DEFAULTS.inkPalette ||
    cuaShortcuts.inkClear !== CUA_SHORTCUT_DEFAULTS.inkClear ||
    cuaShortcuts.voiceCommand !== CUA_SHORTCUT_DEFAULTS.voiceCommand;

  const commandLabel = useCallback(
    (commandId: ShortcutCommandId) =>
      intl.formatMessage({ id: `settings.shortcuts.command.${commandId}` }),
    [intl],
  );

  const cuaShortcutRows = useMemo(
    () =>
      isDesktop
        ? [
            {
              key: "miniWindow" as const,
              label: intl.formatMessage({ id: "settings.computerUse.miniWindow.shortcut" }),
              scopeLabel: intl.formatMessage({ id: "settings.shortcuts.scopeSystemGlobal" }),
              defaultValue: CUA_SHORTCUT_DEFAULTS.miniWindow,
              value: cuaShortcuts.miniWindow,
              searchId: "settings.computerUse.miniWindow.shortcut",
              target: cuaMiniWindowTarget,
            },
            {
              key: "screenInk" as const,
              label: intl.formatMessage({ id: "settings.computerUse.ink.screenInkShortcut" }),
              scopeLabel: intl.formatMessage({ id: "settings.shortcuts.scopeSystemGlobal" }),
              defaultValue: CUA_SHORTCUT_DEFAULTS.screenInk,
              value: cuaShortcuts.screenInk,
              searchId: "settings.computerUse.ink.screenInkShortcut",
              target: cuaScreenInkTarget,
            },
            {
              key: "voiceCommand" as const,
              label: intl.formatMessage({ id: "settings.computerUse.voiceCommand.shortcut" }),
              scopeLabel: intl.formatMessage({ id: "settings.shortcuts.scopeSystemGlobal" }),
              defaultValue: CUA_SHORTCUT_DEFAULTS.voiceCommand,
              value: cuaShortcuts.voiceCommand,
              searchId: "settings.computerUse.voiceCommand.shortcut",
              target: cuaVoiceCommandTarget,
            },
            {
              key: "inkClear" as const,
              label: intl.formatMessage({ id: "settings.computerUse.ink.inkClearShortcut" }),
              scopeLabel: intl.formatMessage({ id: "settings.shortcuts.scopeInkCanvas" }),
              defaultValue: CUA_SHORTCUT_DEFAULTS.inkClear,
              value: cuaShortcuts.inkClear,
              searchId: "settings.computerUse.ink.inkClearShortcut",
              target: cuaInkClearTarget,
            },
            {
              key: "inkPalette" as const,
              label: intl.formatMessage({ id: "settings.computerUse.ink.inkPaletteShortcut" }),
              scopeLabel: intl.formatMessage({ id: "settings.shortcuts.scopeInkCanvas" }),
              defaultValue: CUA_SHORTCUT_DEFAULTS.inkPalette,
              value: cuaShortcuts.inkPalette,
              searchId: "settings.computerUse.ink.inkPaletteShortcut",
              target: cuaInkPaletteTarget,
            },
          ].filter((row) => {
            const keyword = query.trim().toLowerCase();
            if (!keyword && keySearch.binding === null) return true;
            if (keySearch.binding !== null) {
              return (
                row.value.toLowerCase().replaceAll("cmdorctrl", "ctrl") ===
                keySearch.binding.toLowerCase().replaceAll("cmdorctrl", "ctrl")
              );
            }
            return (
              row.label.toLowerCase().includes(keyword) ||
              row.key.toLowerCase().includes(keyword) ||
              row.value.toLowerCase().includes(keyword)
            );
          })
        : [],
    [
      cuaInkClearTarget,
      cuaInkPaletteTarget,
      cuaMiniWindowTarget,
      cuaScreenInkTarget,
      cuaShortcuts.inkClear,
      cuaShortcuts.inkPalette,
      cuaShortcuts.miniWindow,
      cuaShortcuts.screenInk,
      cuaShortcuts.voiceCommand,
      cuaVoiceCommandTarget,
      intl,
      isDesktop,
      keySearch.binding,
      query,
    ],
  );

  const inkBuiltinShortcutRows = useMemo(() => {
    if (!isDesktop) return [];
    const inkScope = intl.formatMessage({ id: "settings.shortcuts.scopeInkCanvas" });
    const inkPassScope = intl.formatMessage({ id: "settings.shortcuts.scopeInkCanvasAndPass" });
    const floatingBarScope = intl.formatMessage({
      id: "settings.shortcuts.scopeInkFloatingBar",
    });
    const rows = [
      {
        id: "ink-step-tool",
        label: intl.formatMessage({ id: "settings.shortcuts.inkCycleTool" }),
        keys: ["Ctrl", "← / → / ↑ / ↓"],
        scopeLabel: inkPassScope,
      },
      {
        id: "ink-quick-menu",
        label: intl.formatMessage({ id: "settings.shortcuts.inkQuickMenu" }),
        keys: [intl.formatMessage({ id: "settings.shortcuts.keyRightClick" })],
        scopeLabel: inkScope,
      },
      {
        id: "ink-stage-or-send",
        label: intl.formatMessage({ id: "settings.shortcuts.inkStageOrSend" }),
        keys: ["Enter"],
        scopeLabel: inkScope,
      },
      {
        id: "ink-capture-screen",
        label: intl.formatMessage({ id: "settings.shortcuts.inkCaptureScreen" }),
        keys: ["📷"],
        scopeLabel: floatingBarScope,
      },
      {
        id: "ink-undo-redo",
        label: intl.formatMessage({ id: "settings.shortcuts.inkUndoRedo" }),
        keys: ["Ctrl+Z", "Ctrl+Shift+Z"],
        scopeLabel: inkScope,
      },
      {
        id: "ink-escape",
        label: intl.formatMessage({ id: "settings.shortcuts.inkDoubleEsc" }),
        keys: ["Esc", "Esc"],
        scopeLabel: inkPassScope,
      },
    ];
    const keyword = query.trim().toLowerCase();
    if (!keyword && keySearch.binding === null) return rows;
    if (keySearch.binding !== null) {
      const target = keySearch.binding.toLowerCase().replaceAll("cmdorctrl", "ctrl");
      return rows.filter((row) =>
        row.keys.some((k) =>
          k.toLowerCase().replaceAll(" ", "").includes(target.replaceAll(" ", "")),
        ),
      );
    }
    return rows.filter(
      (row) =>
        row.label.toLowerCase().includes(keyword) ||
        row.keys.some((k) => k.toLowerCase().includes(keyword)),
    );
  }, [intl, isDesktop, keySearch.binding, query]);

  const visibleCommands = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    // 取局部变量：some 回调闭包里 TS 无法保持 keySearch.binding 的非空收窄
    const keyBinding = keySearch.binding;
    return SHORTCUT_COMMANDS.filter((entry) => {
      // 这些快捷键保留注册和冲突检测，但不在用户可见列表中展示。
      if (entry.id === "openOnboarding" || entry.id === "toggleInterfaceMode") return false;
      // 完整视图只在桌面端提供，Web 没有处理器，不展示无效的改键入口。
      if (entry.id === "toggleSidePaneFullView" && !isDesktop) return false;
      // 语音输入只在桌面端提供，Web 和手机远控没有处理器。
      if (entry.id === "toggleVoiceInput" && !isDesktop) return false;
      const matchesText =
        !keyword ||
        entry.id.toLowerCase().includes(keyword) ||
        commandLabel(entry.id).toLowerCase().includes(keyword);
      // 按键过滤走冲突检测的物理等价口径（win 的 Ctrl+m ≡ CmdOrCtrl+m），
      // 与「这组键占了谁」的冲突提示看到的是同一张表。
      const matchesKey =
        keyBinding === null ||
        (effective[entry.id] ?? []).some((binding) => isSamePhysicalBinding(binding, keyBinding));
      return matchesText && matchesKey;
    });
  }, [commandLabel, effective, isDesktop, keySearch.binding, query]);

  const persistBindings = useCallback(
    async (next: Record<string, string[]>) => {
      if (savingRef.current) {
        return;
      }
      // 原因：仅用 ref 拦截会静默丢弃后续点击；保存态同步禁用入口，直到权威快照刷新完成。
      savingRef.current = true;
      setSaving(true);
      setSaveFailed(false);
      setRecording(null);
      try {
        await update({ shortcutBindings: next });
      } catch (error) {
        logger.error("[shortcuts] 保存快捷键绑定失败", { error: String(error) });
        setSaveFailed(true);
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [update],
  );

  /** 追加一条（占位行录第一条也走这里：生效列表为空时等价于写入第一条）。 */
  const appendBinding = useCallback(
    (commandId: ShortcutCommandId, binding: string) => {
      void persistBindings(buildShortcutOverridesAfterAppend(overrides, commandId, binding));
    },
    [overrides, persistBindings],
  );

  /** 替换生效列表第 bindingIndex 条（覆盖整组替换语义，须写完整生效列表）。 */
  const replaceBindingAt = useCallback(
    (commandId: ShortcutCommandId, bindingIndex: number, binding: string) => {
      void persistBindings(
        buildShortcutOverridesWithBindingAt(overrides, commandId, bindingIndex, binding),
      );
    },
    [overrides, persistBindings],
  );

  /**
   * 二次确认后的抢绑：目标命令按录制时的行级语义写入新键（replace 指定条 / 未分配录
   * 第一条 → append），并从占用命令移除冲突键。抢绑只改变冲突处理方式，不改变用户
   * 原本选择的行级操作（多绑定命令抢绑不得静默删除其余绑定）。
   */
  const stealBinding = useCallback(
    (commandId: ShortcutCommandId, binding: string) => {
      const next = buildShortcutOverridesAfterSteal(overrides, commandId, binding, {
        mode: recording?.mode,
        bindingIndex: recording?.bindingIndex,
      });
      void persistBindings(next);
    },
    [overrides, persistBindings, recording],
  );

  /** 操作列垃圾桶「清除」= 清空该命令全部绑定 = 未分配：覆盖写显式空数组，不回退默认
   * （含 menu 通道 accelerator 摘除）。与录制态 Backspace 的「恢复默认」是两个语义。 */
  const clearAllBindings = useCallback(
    (commandId: ShortcutCommandId) => {
      void persistBindings({ ...overrides, [commandId]: [] });
    },
    [overrides, persistBindings],
  );

  /**
   * 录制态 Backspace「恢复默认」= 删除覆盖条目。默认键被同作用域其他命令占用
   * （含物理等价，如 win 的 Ctrl+m ≡ CmdOrCtrl+m）时提示冲突且不落盘——恢复默认与录制
   * 是同一不变量（一键一命令）的两个入口；按用户口径只提示不自动清占用方。
   */
  const clearBinding = useCallback(
    (commandId: ShortcutCommandId) => {
      if (overrides?.[commandId] === undefined) {
        return;
      }
      const defaultBinding = getDefaultShortcutBindings(commandId)[0];
      if (defaultBinding) {
        const conflict = checkShortcutBindingConflict(commandId, defaultBinding, overrides, {
          menuChannelReserved: !isDesktop,
        });
        if (conflict?.kind === "occupied" && conflict.ownerCommandId) {
          toast(
            intl.formatMessage(
              { id: "settings.shortcuts.clearConflict" },
              { command: commandLabel(conflict.ownerCommandId) },
            ),
          );
          return;
        }
      }
      const next = { ...overrides };
      delete next[commandId];
      void persistBindings(next);
    },
    [overrides, persistBindings, isDesktop, intl, commandLabel],
  );

  const persistCuaShortcut = useCallback(
    async (key: keyof CuaShortcuts, nextRaw: string) => {
      // 保存前做规范格式校验：防止把 "ctrl z x" 等多段连按文本落盘成无效全局快捷键；
      // 调色键允许裸单字母（如 B），全局快捷键必须带修饰键或为 F 键。
      const nextValue =
        key === "inkPalette"
          ? resolveCuaPaletteShortcut(nextRaw)
          : normalizeCuaShortcutAccelerator(nextRaw);
      if (
        !nextValue ||
        (key !== "inkPalette" && !isValidCuaGlobalShortcut(nextValue)) ||
        (key === "inkPalette" &&
          nextValue === CUA_SHORTCUT_DEFAULTS.inkPalette &&
          nextRaw.trim().toUpperCase() !== "B")
      ) {
        setCuaDraftError(
          intl.formatMessage({ id: "settings.computerUse.advanced.invalidShortcut" }),
        );
        return;
      }
      if (savingRef.current) return;
      savingRef.current = true;
      setSaving(true);
      setSaveFailed(false);
      setCuaDraftError(null);
      try {
        await update({ cuaShortcuts: { ...cuaShortcuts, [key]: nextValue } });
        setEditingCuaKey(null);
        setCuaDraftValue("");
      } catch (error) {
        logger.error("[shortcuts] 保存全局/画笔快捷键失败", { error: String(error) });
        setSaveFailed(true);
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [cuaShortcuts, intl, update],
  );

  // 「全部恢复默认」是破坏性操作（清空全部自定义键位覆盖），复用全局确认弹窗（Promise 式）防一键误触
  const requestConfirmation = useConfirmDialogStore((state) => state.requestConfirmation);
  const hasAnyResettableOverride =
    (overrides !== undefined && Object.keys(overrides).length > 0) ||
    (isDesktop && hasCuaShortcutOverrides);
  const resetAll = useCallback(async () => {
    if (!hasAnyResettableOverride) {
      return;
    }
    const confirmed = await requestConfirmation({
      confirmVariant: "destructive",
      title: intl.formatMessage({ id: "settings.shortcuts.resetAllConfirmTitle" }),
      description: intl.formatMessage({ id: "settings.shortcuts.resetAllConfirmDescription" }),
    });
    if (!confirmed) return;
    if (overrides && Object.keys(overrides).length > 0) {
      void persistBindings({});
    }
    if (isDesktop && hasCuaShortcutOverrides) {
      try {
        await update({ cuaShortcuts: { ...CUA_SHORTCUT_DEFAULTS } });
      } catch (error) {
        logger.error("[shortcuts] 恢复全局/画笔默认快捷键失败", { error: String(error) });
        setSaveFailed(true);
      }
    }
  }, [
    hasAnyResettableOverride,
    hasCuaShortcutOverrides,
    isDesktop,
    overrides,
    persistBindings,
    requestConfirmation,
    intl,
    update,
  ]);

  // 录制态抑制：录制监听注册晚于 useAppKeyboard 的 capture 监听（同阶段先注册先执行），
  // 不抑制的话录制按下的组合会先触发原命令，改键永远不成功。
  // renderer 通道靠内核标记短路 useAppKeyboard；menu 通道靠 main 摘除菜单 accelerator
  // （macOS 系统菜单先于 renderer 吃键，preventDefault 拦不住）。
  // 按键搜索武装态复用同一套键盘独占（同样是显式意图下捕获组合键，不触发命令）。
  const keyboardExclusive = recording !== null || keySearch.armed || editingCuaKey !== null;
  useEffect(() => {
    if (!keyboardExclusive) {
      return;
    }
    setShortcutRecordingActive(true);
    platform.setShortcutRecordingActive?.(true);
    return () => {
      setShortcutRecordingActive(false);
      platform.setShortcutRecordingActive?.(false);
    };
  }, [keyboardExclusive, platform]);

  useShortcutRecording({
    recording,
    setRecording,
    effective,
    overrides,
    isDesktop,
    clearBinding,
    appendBinding,
    replaceBindingAt,
  });

  const recordingCommandId = recording?.commandId ?? null;

  return (
    <div className="min-w-0 space-y-6" aria-busy={saving} data-testid="settings-shortcuts-section">
      <ShortcutSearchBar
        query={query}
        onQueryChange={setQuery}
        keySearch={keySearch}
        // 与行内录制互斥：武装前取消进行中的录制，两套 window capture 监听不并存
        onArmKeySearch={() => setRecording(null)}
        actions={
          <Button
            variant="outline"
            onClick={resetAll}
            disabled={saving || !settings || !hasAnyResettableOverride}
            data-testid="settings-shortcut-reset-all"
          >
            <RotateCcw className="size-3.5" />
            {intl.formatMessage({ id: saving ? "common.saving" : "settings.shortcuts.resetAll" })}
          </Button>
        }
      />

      {saveFailed ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-base text-destructive"
          data-testid="settings-shortcut-save-error"
        >
          {intl.formatMessage({ id: "settings.shortcuts.saveFailed" })}
        </div>
      ) : null}
      <div className="min-w-0 rounded-xl border border-card-border">
        <div className="hidden grid-cols-[minmax(0,1fr)_minmax(0,1fr)_80px_40px] rounded-t-xl bg-surface sm:grid px-4 py-3 text-ui-sm text-foreground-subtle">
          <span>{intl.formatMessage({ id: "settings.shortcuts.columnHeaderCommand" })}</span>
          <span>{intl.formatMessage({ id: "settings.shortcuts.columnHeaderBinding" })}</span>
          <span>{intl.formatMessage({ id: "settings.shortcuts.columnHeaderScope" })}</span>
          <span>{intl.formatMessage({ id: "settings.shortcuts.columnHeaderActions" })}</span>
        </div>
        {visibleCommands.map((entry) => (
          <ShortcutBindingRow
            key={entry.id}
            entry={entry}
            commandLabel={commandLabel(entry.id)}
            bindings={effective[entry.id] ?? []}
            saving={saving || !settings}
            isOverridden={overrides?.[entry.id] !== undefined}
            isRecording={recordingCommandId === entry.id}
            recording={recording}
            menuChannelUnavailable={entry.channel === "menu" && !isDesktop}
            onRecord={(bindingIndex) => {
              // 行内录制与按键搜索武装态互斥：两套 window capture 监听并存会互相吞键
              keySearch.disarm();
              setRecording({
                commandId: entry.id,
                mode: "replace",
                bindingIndex,
                preview: null,
                error: null,
                conflictBinding: null,
              });
            }}
            onSteal={(binding) => {
              stealBinding(entry.id, binding);
              setRecording(null);
            }}
            onClearAll={() => clearAllBindings(entry.id)}
          />
        ))}
        {visibleCommands.length === 0 &&
        cuaShortcutRows.length === 0 &&
        inkBuiltinShortcutRows.length === 0 ? (
          <div
            className="border-t border-border px-4 py-8 text-center text-ui-sm text-foreground-subtle"
            data-testid="settings-shortcut-search-empty"
          >
            {keySearch.binding !== null
              ? intl.formatMessage(
                  { id: "settings.shortcuts.keySearchEmpty" },
                  { keys: formatShortcutBindingLabel(keySearch.binding) },
                )
              : intl.formatMessage({ id: "settings.shortcuts.searchEmpty" })}
          </div>
        ) : null}
      </div>

      {isDesktop && (cuaShortcutRows.length > 0 || inkBuiltinShortcutRows.length > 0) ? (
        <div className="min-w-0 space-y-2" data-testid="settings-shortcuts-cua-section">
          <h3 className="text-ui-sm font-medium text-foreground-subtle">
            {intl.formatMessage({ id: "settings.shortcuts.cuaGroupTitle" })}
          </h3>
          <div className="min-w-0 rounded-xl border border-card-border">
            <div className="hidden grid-cols-[minmax(0,1fr)_minmax(0,1fr)_80px_40px] rounded-t-xl bg-surface px-4 py-3 text-ui-sm text-foreground-subtle sm:grid">
              <span>{intl.formatMessage({ id: "settings.shortcuts.columnHeaderCommand" })}</span>
              <span>{intl.formatMessage({ id: "settings.shortcuts.columnHeaderBinding" })}</span>
              <span>{intl.formatMessage({ id: "settings.shortcuts.columnHeaderScope" })}</span>
              <span>{intl.formatMessage({ id: "settings.shortcuts.columnHeaderActions" })}</span>
            </div>
            {cuaShortcutRows.map((row) => {
              const isEditing = editingCuaKey === row.key;
              const isOverridden = row.value !== row.defaultValue;
              const parts = row.value.split("+").filter(Boolean);
              return (
                <div
                  key={row.key}
                  ref={row.target?.ref}
                  tabIndex={row.target ? -1 : undefined}
                  data-settings-search-id={row.searchId}
                  data-settings-search-highlighted={row.target?.highlighted || undefined}
                  data-testid={`settings-shortcut-row-cua-${row.key}`}
                  className={`grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-t border-border px-4 py-3 text-ui-base first:border-t-0 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_80px_40px] sm:gap-x-0 ${
                    row.target?.highlighted ? "ring-1 ring-inset ring-input-border-focused" : ""
                  }`}
                >
                  <span className="order-1 flex min-w-0 items-center">
                    <span className="break-words">{row.label}</span>
                  </span>
                  <span className="order-3 flex min-w-0 flex-col items-start gap-1.5 sm:order-2">
                    {isEditing ? (
                      <span className="flex w-full max-w-xs flex-col gap-1">
                        <span className="flex items-center gap-1.5">
                          <Input
                            autoFocus
                            readOnly
                            size="sm"
                            spellCheck={false}
                            className="cursor-default"
                            value={cuaDraftValue}
                            placeholder={intl.formatMessage({ id: "settings.shortcuts.recording" })}
                            data-testid={`settings-shortcut-cua-input-${row.key}`}
                            onKeyDown={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              if (event.key === "Escape") {
                                setEditingCuaKey(null);
                                setCuaDraftValue("");
                                setCuaDraftError(null);
                                return;
                              }
                              const recorded = recordCuaShortcutEvent(
                                event,
                                row.key === "inkPalette" ? "palette" : "global",
                              );
                              if (recorded.kind === "binding") {
                                setCuaDraftValue(recorded.binding);
                                setCuaDraftError(null);
                              } else if (recorded.kind === "invalid") {
                                setCuaDraftError(
                                  intl.formatMessage({
                                    id: "settings.computerUse.advanced.invalidShortcut",
                                  }),
                                );
                              }
                            }}
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={saving}
                            aria-label={intl.formatMessage({ id: "common.save" })}
                            data-testid={`settings-shortcut-cua-save-${row.key}`}
                            onClick={() => void persistCuaShortcut(row.key, cuaDraftValue)}
                          >
                            <Check className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={saving}
                            aria-label={intl.formatMessage({ id: "common.cancel" })}
                            data-testid={`settings-shortcut-cua-cancel-${row.key}`}
                            onClick={() => {
                              setEditingCuaKey(null);
                              setCuaDraftValue("");
                              setCuaDraftError(null);
                            }}
                          >
                            <X className="size-3.5" />
                          </Button>
                        </span>
                        {cuaDraftError ? (
                          <span className="text-ui-xs text-destructive">{cuaDraftError}</span>
                        ) : null}
                      </span>
                    ) : (
                      <span className="flex min-w-0 max-w-full items-center gap-1.5">
                        <button
                          type="button"
                          disabled={saving || !settings}
                          aria-label={intl.formatMessage(
                            { id: "settings.shortcuts.rebindAria" },
                            { command: row.label },
                          )}
                          data-testid={`settings-shortcut-cua-bind-${row.key}`}
                          className="min-w-0 rounded-lg px-0 py-1 text-left focus-visible:outline-2 focus-visible:outline-offset-4 disabled:cursor-not-allowed disabled:opacity-60"
                          onClick={() => {
                            keySearch.disarm();
                            setRecording(null);
                            setEditingCuaKey(row.key);
                            setCuaDraftValue("");
                            setCuaDraftError(null);
                          }}
                        >
                          <KbdGroup className="flex-wrap">
                            {parts.map((part, idx) => (
                              <Kbd
                                key={`${part}-${idx}`}
                                className={isOverridden ? "text-brand" : undefined}
                              >
                                {part}
                              </Kbd>
                            ))}
                          </KbdGroup>
                        </button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={saving || !settings}
                          aria-label={intl.formatMessage(
                            { id: "settings.shortcuts.rebindAria" },
                            { command: row.label },
                          )}
                          data-testid={`settings-shortcut-cua-edit-${row.key}`}
                          onClick={() => {
                            keySearch.disarm();
                            setRecording(null);
                            setEditingCuaKey(row.key);
                            setCuaDraftValue("");
                            setCuaDraftError(null);
                          }}
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                      </span>
                    )}
                  </span>
                  <span className="order-2 text-ui-sm text-foreground-subtle sm:order-3">
                    {row.scopeLabel}
                  </span>
                  <Button
                    type="button"
                    className="order-4 justify-self-end sm:justify-self-start"
                    variant="ghost"
                    size="icon-sm"
                    disabled={saving || !settings || !isOverridden}
                    aria-label={intl.formatMessage(
                      { id: "settings.shortcuts.resetDefaultAria" },
                      { command: row.label },
                    )}
                    data-testid={`settings-shortcut-cua-reset-${row.key}`}
                    onClick={() => void persistCuaShortcut(row.key, row.defaultValue)}
                  >
                    <RotateCcw className="size-3.5" />
                  </Button>
                </div>
              );
            })}
            {inkBuiltinShortcutRows.map((row) => (
              <div
                key={row.id}
                data-testid={`settings-shortcut-row-${row.id}`}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-t border-border px-4 py-3 text-ui-base first:border-t-0 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_80px_40px] sm:gap-x-0"
              >
                <span className="order-1 flex min-w-0 items-center">
                  <span className="break-words">{row.label}</span>
                </span>
                <span className="order-3 flex min-w-0 flex-wrap items-center gap-1.5 sm:order-2">
                  <KbdGroup className="flex-wrap">
                    {row.keys.map((keyLabel) => (
                      <Kbd key={keyLabel}>{keyLabel}</Kbd>
                    ))}
                  </KbdGroup>
                </span>
                <span className="order-2 text-ui-sm text-foreground-subtle sm:order-3">
                  {row.scopeLabel}
                </span>
                <span className="order-4" aria-hidden="true" />
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
