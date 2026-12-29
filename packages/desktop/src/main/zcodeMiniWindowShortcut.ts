/**
 * 小浮窗全局快捷键注册与冲突优雅降级管理器（纯依赖注入，不 import electron）。
 * 冲突时不抛异常、不抢占其它软件快捷键：回退到仍生效的旧快捷键，报告 conflict 供设置页提示。
 */
import { CUA_SHORTCUT_DEFAULTS } from "@zcode/shared";
import type {
  MiniWindowGlobalShortcutPort,
  MiniWindowLogger,
  ZCodeMiniWindowShortcutUpdateResult,
} from "./zcodeMiniWindowTypes.js";

export interface MiniWindowShortcutManagerOptions {
  readonly globalShortcut: MiniWindowGlobalShortcutPort;
  readonly onTrigger: () => void;
  readonly onConflict?: (info: { accelerator: string; reason: "register-failed" }) => void;
  readonly saveShortcut?: (accelerator: string) => Promise<void> | void;
  readonly logger?: MiniWindowLogger;
}

export class MiniWindowShortcutManager {
  private readonly options: MiniWindowShortcutManagerOptions;
  private accelerator: string;
  private registeredAccelerator: string | null = null;
  private registered = false;
  private conflict = false;
  private enabled = true;
  private disposed = false;
  private readonly callback: () => void;

  constructor(options: MiniWindowShortcutManagerOptions, initialAccelerator?: string) {
    this.options = options;
    this.accelerator = initialAccelerator?.trim() || CUA_SHORTCUT_DEFAULTS.miniWindow;
    this.callback = () => {
      if (!this.disposed && this.enabled) this.options.onTrigger();
    };
  }

  getSnapshot(): { accelerator: string; registered: boolean; conflict: boolean } {
    return {
      accelerator: this.accelerator,
      registered: this.registered,
      conflict: this.conflict,
    };
  }

  initializeFromSettings(accelerator: string | undefined): void {
    if (accelerator?.trim()) this.accelerator = accelerator.trim();
  }

  enable(): void {
    this.enabled = true;
    this.register();
  }

  disable(): void {
    this.enabled = false;
    this.unregister();
  }

  dispose(): void {
    this.disposed = true;
    this.unregister();
  }

  private register(): void {
    if (this.disposed || !this.enabled) return;
    const target = this.accelerator.trim();
    if (!target) return;
    if (this.registered && this.registeredAccelerator === target) return;

    try {
      if (this.options.globalShortcut.register(target, this.callback)) {
        const previous = this.registeredAccelerator;
        this.registeredAccelerator = target;
        this.registered = true;
        this.conflict = false;
        if (previous && previous !== target) {
          try {
            this.options.globalShortcut.unregister(previous);
          } catch (error) {
            this.options.logger?.warn?.(
              "[mini-window] failed to unregister previous shortcut",
              error,
            );
          }
        }
        return;
      }
    } catch (error) {
      this.options.logger?.warn?.("[mini-window] globalShortcut.register threw", error);
    }

    this.conflict = true;
    this.options.logger?.warn?.(
      `[mini-window] global shortcut "${target}" registration conflicted; fallback gracefully`,
    );
    this.options.onConflict?.({ accelerator: target, reason: "register-failed" });
  }

  private unregister(): void {
    if (this.registeredAccelerator) {
      try {
        this.options.globalShortcut.unregister(this.registeredAccelerator);
      } catch (error) {
        this.options.logger?.warn?.("[mini-window] globalShortcut.unregister failed", error);
      }
    }
    this.registeredAccelerator = null;
    this.registered = false;
  }

  async setAccelerator(accelerator: string): Promise<ZCodeMiniWindowShortcutUpdateResult> {
    const normalized = accelerator.trim();
    if (!normalized) {
      return { ok: false, accelerator: this.accelerator, conflict: false };
    }
    if (!this.enabled || this.disposed) {
      this.accelerator = normalized;
      this.conflict = false;
      return { ok: true, accelerator: normalized, conflict: false };
    }

    const previousAccelerator = this.accelerator;
    this.accelerator = normalized;
    this.register();
    if (this.conflict) {
      // 新键冲突：恢复旧快捷键的显示与注册状态（旧快捷键仍保留在系统中）。
      this.accelerator = previousAccelerator;
      this.registered = this.registeredAccelerator !== null;
      return { ok: false, accelerator: previousAccelerator, conflict: true };
    }

    if (previousAccelerator !== normalized && this.options.saveShortcut) {
      try {
        await this.options.saveShortcut(normalized);
      } catch (error) {
        this.options.logger?.warn?.(
          "[mini-window] failed to persist shortcut accelerator",
          error,
        );
      }
    }
    return { ok: true, accelerator: normalized, conflict: false };
  }
}
