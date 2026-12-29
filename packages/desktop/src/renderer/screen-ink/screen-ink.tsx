/**
 * 单屏画笔独立轻量入口（绕开主窗口 index.html / main.tsx / @zcode/ui 全量 barrel）。
 *
 * Bug 根因：此前画笔窗口加载 `/?windowKind=screen-ink` 会触发主入口 main.tsx 与 @zcode/ui 根桶，
 * 每次按快捷键都需重新解析整棵 App/Settings/Streamdown/xterm 依赖树（开发态耗时 >4.5 秒），
 * 期间透明窗口无任何视觉反馈，用户误以为无响应并连按快捷键把加载中的窗口再次关闭。
 * 改为独立 Vite 多页入口 + 窄路径导入，实现百毫秒级瞬开。
 */
import "../../../../ui/src/styles.css";
import { bootstrapScreenInkOverlay } from "../src/screen-ink-overlay.js";

function applySavedThemeClass(): void {
  const saved = localStorage.getItem("zcode-theme");
  const pref =
    saved === "light" ||
    saved === "dark" ||
    saved === "zai-light" ||
    saved === "zai-dark" ||
    saved === "system"
      ? saved
      : "zai-dark";
  const resolvedDark =
    pref === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : pref === "dark" || pref === "zai-dark";
  const applied =
    pref === "system"
      ? resolvedDark
        ? "zai-dark"
        : "zai-light"
      : pref === "dark"
        ? "zai-dark"
        : pref === "light"
          ? "zai-light"
          : pref;
  document.documentElement.classList.toggle("dark", resolvedDark);
  document.documentElement.classList.toggle("theme-zai-light", applied === "zai-light");
  document.documentElement.classList.toggle("theme-zai-dark", applied === "zai-dark");
}

applySavedThemeClass();
void bootstrapScreenInkOverlay();
