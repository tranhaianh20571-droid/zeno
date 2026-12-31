// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ScreenInkCanvas, type ScreenInkSendPayload } from "./ScreenInkCanvas.js";
import type { IPlatformService } from "@zcode/shared";
import { PlatformProvider } from "../hooks/usePlatform.js";
import { ZCodeIntlProvider } from "../i18n/IntlProvider.js";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // jsdom 未实现 pointer capture 系列 API，补齐空实现避免指针事件报错
  Element.prototype.setPointerCapture = () => undefined;
  Element.prototype.releasePointerCapture = () => undefined;
  Element.prototype.hasPointerCapture = () => false;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function drawStroke(target: Element, start: [number, number], end: [number, number]) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: start[0],
        clientY: start[1],
      }),
    );
    target.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        pointerId: 1,
        clientX: end[0],
        clientY: end[1],
      }),
    );
    target.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        pointerId: 1,
        clientX: end[0],
        clientY: end[1],
      }),
    );
  });
}

function selectedTarget(): string | null {
  const capsule = container.querySelector('[data-testid="screen-ink-target-capsule"]');
  if (!capsule) return null;
  return capsule.getAttribute("data-target");
}

function pressKey(key: string, init: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
  });
}

describe("ScreenInkCanvas 目标胶囊与画布快捷键集成（工单 04 §2.5）", () => {
  it("无 CUA 运行（cuaTask=null）时彻底隐藏目标胶囊，发送恒为 current-chat", async () => {
    const onSend = vi.fn();
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
          onSend={onSend}
        />,
      );
    });
    expect(container.querySelector('[data-testid="screen-ink-target-capsule"]')).toBeNull();
    pressKey("Tab");

    const sendBtn = container.querySelector<HTMLButtonElement>('[data-testid="screen-ink-send"]')!;
    await act(async () => {
      sendBtn.click();
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    const payload = onSend.mock.calls[0]![0] as ScreenInkSendPayload;
    expect(payload.target).toBe("current-chat");
    expect(payload.cuaTaskId).toBeNull();
  });

  it("解耦后即使传入 cuaTask/cuaEnabled/correction-bar 也不显示目标胶囊或画笔纠偏按钮，发送恒为 current-chat", async () => {
    const onSend = vi.fn();
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={{ taskId: "task-42", appName: "Chrome" }}
          cuaEnabled
          entrySource="correction-bar"
          onSend={onSend}
        />,
      );
    });
    expect(container.querySelector('[data-testid="screen-ink-target-capsule"]')).toBeNull();
    expect(container.querySelector('[data-testid="screen-ink-correction"]')).toBeNull();
    expect(selectedTarget()).toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="screen-ink-send"]')!.click();
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]![0].target).toBe("current-chat");
    expect(onSend.mock.calls[0]![0].cuaTaskId).toBeNull();
  });

  it("语音字幕显示在底部胶囊上方，caption 为空时不渲染", async () => {
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
          desktopVoiceActive
          caption="把这里改成深色"
        />,
      );
    });
    const caption = container.querySelector('[data-testid="screen-ink-voice-caption"]');
    expect(caption).not.toBeNull();
    expect(caption?.textContent).toContain("把这里改成深色");
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
          desktopVoiceActive
          caption={null}
        />,
      );
    });
    expect(container.querySelector('[data-testid="screen-ink-voice-caption"]')).toBeNull();
  });

  it("工具栏显示 4 个快捷色、右键画笔按钮弹出调色面板（不再使用 B/Ctrl+B 浮窗快捷键）、Esc 优先收起面板、chromeHidden 隐藏全部控件", async () => {
    const onQuickColorsChange = vi.fn();
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={{ taskId: "t-1", appName: "Explorer" }}
          entrySource="alt-d"
          onQuickColorsChange={onQuickColorsChange}
        />,
      );
    });
    expect(container.querySelector('[data-testid="screen-ink-quick-colors"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid^="screen-ink-quick-color-"]').length).toBe(4);
    expect(container.querySelector('[data-testid="screen-ink-palette"]')).toBeNull();
    // B 不再唤起旧调色小浮窗
    pressKey("b");
    expect(container.querySelector('[data-testid="screen-ink-palette"]')).toBeNull();

    // 右键画笔按钮在按钮下方弹出连续 HSV 调色面板 + 粗细滑杆
    const penBtn = container.querySelector<HTMLButtonElement>('[data-tool="pen"]')!;
    act(() => {
      penBtn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="screen-ink-palette"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="screen-ink-palette-sv-plane"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="screen-ink-palette-hue-slider"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="screen-ink-palette-width-slider"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="screen-ink-palette-highlighter-toggle"]'),
    ).not.toBeNull();
    // 底部输入框为长方形（rounded-xl，不再是 rounded-full 胶囊）
    const bar = container.querySelector<HTMLElement>('[data-testid="screen-ink-instruction-bar"]')!;
    expect(bar.className).toContain("rounded-xl");
    expect(bar.className).not.toContain("rounded-full");

    // 修改 Hex 色值会回调 onQuickColorsChange，且面板保持打开方便继续调粗细
    const hexInput = container.querySelector<HTMLInputElement>(
      '[data-testid="screen-ink-palette-hex-input"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(hexInput, "#3366ff");
      hexInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onQuickColorsChange).toHaveBeenCalled();
    expect(container.querySelector('[data-testid="screen-ink-palette"]')).not.toBeNull();

    // Esc 优先收起面板而不是关闭画布
    pressKey("Escape");
    expect(container.querySelector('[data-testid="screen-ink-palette"]')).toBeNull();

    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={{ taskId: "t-1", appName: "Explorer" }}
          entrySource="alt-d"
          chromeHidden
        />,
      );
    });
    expect(container.querySelector('[data-testid="screen-ink-target-capsule"]')).toBeNull();
    expect(container.querySelector('[data-testid="screen-ink-send"]')).toBeNull();
  });

  it("10 套 locale 中工单 04 新增 key 集合完全一致且占位符匹配", async () => {
    const { LOCALE_MESSAGES } = await import("../i18n/localeMessages.js");
    const locales = Object.keys(LOCALE_MESSAGES);
    expect(locales.length).toBe(10);
    const requiredKeys = [
      "screenInk.toolbar.aria",
      "screenInk.tool.pen",
      "screenInk.tool.label",
      "screenInk.tool.eraser",
      "screenInk.action.clear",
      "screenInk.action.undo",
      "screenInk.action.redo",
      "screenInk.action.close",
      "screenInk.action.send",
      "screenInk.action.correct",
      "screenInk.correction.hint",
      "screenInk.label.delete",
      "screenInk.label.inputPlaceholder",
      "screenInk.input.instructionPlaceholder",
      "screenInk.palette.aria",
      "screenInk.palette.colors",
      "screenInk.palette.widths",
      "screenInk.capsule.currentChat",
      "screenInk.capsule.correct",
      "screenInk.capsule.correctApp",
      "screenInk.capsule.switchHint",
      "screenInk.capsule.targetAria",
      "screenInk.capsule.toCurrentChat",
      "screenInk.capsule.toDesktop",
      "screenInk.error.captureFailed",
      "screenInk.error.sendFailed",
      "screenInk.error.staleTask",
      "screenInk.status.sending",
      "screenInk.bar.runningApp",
      "screenInk.bar.running",
      "screenInk.bar.correct",
      "voiceInput.earlyAction.unavailableHint",
      "settings.computerUse.voice.transport",
      "settings.computerUse.voice.transportHttp",
      "settings.computerUse.voice.transportSse",
      "settings.computerUse.voice.transportRealtimeWs",
      "settings.computerUse.voice.transportSensevoiceWs",
      "settings.computerUse.voice.nonStreamingDegradation",
      "settings.computerUse.ink.canvasShortcutsHelp",
      "settings.computerUse.ink.legendExamples",
    ];
    for (const loc of locales) {
      const dict = LOCALE_MESSAGES[loc as keyof typeof LOCALE_MESSAGES] as Record<string, string>;
      for (const key of requiredKeys) {
        expect(dict[key], `${loc} missing ${key}`).toBeTruthy();
      }
      expect(dict["screenInk.capsule.correctApp"]).toContain("{app}");
      expect(dict["screenInk.error.captureFailed"]).toContain("{error}");
      expect(dict["screenInk.error.sendFailed"]).toContain("{error}");
    }
  });

  it("10 套原始语言包零漏键且占位符一致（CUA 本地运行时 Wave 2 新增 29 键）", async () => {
    const rawLoaders = {
      "zh-CN": () => import("../i18n/locales/zh-CN.js"),
      "en-US": () => import("../i18n/locales/en-US.js"),
      "ja-JP": () => import("../i18n/locales/ja-JP.js"),
      "ko-KR": () => import("../i18n/locales/ko-KR.js"),
      "es-ES": () => import("../i18n/locales/es-ES.js"),
      "pt-BR": () => import("../i18n/locales/pt-BR.js"),
      "ru-RU": () => import("../i18n/locales/ru-RU.js"),
      "id-ID": () => import("../i18n/locales/id-ID.js"),
      "hi-IN": () => import("../i18n/locales/hi-IN.js"),
      "tr-TR": () => import("../i18n/locales/tr-TR.js"),
    };
    const trackEKeys = [
      "settings.computerUse.diagnostics.notInstalled",
      "settings.computerUse.diagnostics.notInstalledHint",
      "settings.computerUse.diagnostics.install",
      "settings.computerUse.diagnostics.reinstall",
      "settings.computerUse.diagnostics.uninstall",
      "settings.computerUse.diagnostics.capabilities",
      "settings.computerUse.diagnostics.pipeErrorHint",
      "settings.computerUse.tool.phase.downloading",
      "settings.computerUse.tool.phase.verifying",
      "settings.computerUse.tool.phase.extracting",
      "settings.computerUse.tool.phase.cancelled",
      "settings.computerUse.tool.progressWithTotal",
      "settings.computerUse.tool.progressIndeterminate",
      "settings.computerUse.tool.installFailed",
      "settings.computerUse.tool.uninstallFailed",
      "settings.computerUse.tool.remoteUnavailable",
      "settings.computerUse.tool.installedSize",
      "settings.computerUse.tool.cancel",
      "settings.computerUse.tool.installed",
      "settings.computerUse.tool.notInstalled",
      "settings.computerUse.voice.providerLocalSenseVoice",
      "settings.computerUse.voice.localSenseVoiceTitle",
      "settings.computerUse.voice.localSenseVoiceSizeHint",
      "settings.computerUse.voice.localSenseVoiceDownload",
      "settings.computerUse.voice.localSenseVoiceUninstall",
      "settings.computerUse.voice.localSenseVoicePath",
      "settings.computerUse.voice.streamingLocalHint",
      "settings.computerUse.voiceCommand.shortcut",
      "settings.computerUse.voiceCommand.shortcutDescription",
    ];
    for (const [loc, loader] of Object.entries(rawLoaders)) {
      const mod = await loader();
      const dict = mod.default as Record<string, string>;
      for (const key of trackEKeys) {
        expect(Object.prototype.hasOwnProperty.call(dict, key), `${loc} raw missing ${key}`).toBe(
          true,
        );
        expect(dict[key]?.trim().length, `${loc} empty ${key}`).toBeGreaterThan(0);
      }
      expect(dict["settings.computerUse.diagnostics.capabilities"]).toContain("{capabilities}");
      expect(dict["settings.computerUse.tool.progressWithTotal"]).toContain("{downloaded}");
      expect(dict["settings.computerUse.tool.progressWithTotal"]).toContain("{total}");
      expect(dict["settings.computerUse.tool.progressWithTotal"]).toContain("{percent}");
      expect(dict["settings.computerUse.tool.progressIndeterminate"]).toContain("{downloaded}");
      expect(dict["settings.computerUse.tool.installFailed"]).toContain("{error}");
      expect(dict["settings.computerUse.tool.uninstallFailed"]).toContain("{error}");
      expect(dict["settings.computerUse.tool.installedSize"]).toContain("{size}");
      expect(dict["settings.computerUse.voice.localSenseVoicePath"]).toContain("{path}");
    }
  });
});

describe("ScreenInkCanvas 透明窗指针捕获容错与旁注气泡拖动/拉伸", () => {
  function commitLabel(text: string, start: [number, number] = [300, 260]) {
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-tool="label"]')!.click();
    });
    drawStroke(container.querySelector('[data-testid="screen-ink-canvas"]')!, start, start);
    const labelInput = container.querySelector<HTMLInputElement>(
      '[data-testid="screen-ink-label-input"]',
    )!;
    expect(labelInput).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )!.set!;
    act(() => {
      setter.call(labelInput, text);
      labelInput.dispatchEvent(new Event("input", { bubbles: true }));
      labelInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
  }

  function labelRect(): { x: number; y: number; width: number; height: number } {
    const rect = container.querySelector("[data-label-id] rect")!;
    return {
      x: Number(rect.getAttribute("x")),
      y: Number(rect.getAttribute("y")),
      width: Number(rect.getAttribute("width")),
      height: Number(rect.getAttribute("height")),
    };
  }

  function pointerGesture(
    target: Element,
    kind: "pointerdown" | "pointermove" | "pointerup",
    x: number,
    y: number,
  ) {
    act(() => {
      target.dispatchEvent(
        new PointerEvent(kind, {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 7,
          clientX: x,
          clientY: y,
        }),
      );
    });
  }

  it("setPointerCapture 抛 NotFoundError 时落笔、清屏、橡皮擦仍完整可用", async () => {
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
        />,
      );
    });
    const captureError = new DOMException(
      "No active pointer with the given id is found.",
      "NotFoundError",
    );
    Element.prototype.setPointerCapture = () => {
      throw captureError;
    };
    const canvas = container.querySelector('[data-testid="screen-ink-canvas"]')!;
    drawStroke(canvas, [100, 100], [180, 140]);
    const clear = () => container.querySelector<HTMLButtonElement>('[aria-label="清屏"]')!;
    const inkPaths = () =>
      container.querySelectorAll('[data-testid="screen-ink-canvas"] > svg path').length;
    expect(clear().disabled).toBe(false);
    expect(inkPaths()).toBeGreaterThan(0);
    act(() => clear().click());
    expect(clear().disabled).toBe(true);
    expect(inkPaths()).toBe(0);

    drawStroke(canvas, [100, 100], [180, 140]);
    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label="橡皮擦"]')!.click();
    });
    drawStroke(canvas, [100, 100], [180, 140]);
    expect(clear().disabled).toBe(true);
    expect(inkPaths()).toBe(0);
  });

  it("旁注气泡可拖动位置，并可由右下角缩放手柄拉伸宽高", async () => {
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
        />,
      );
    });
    commitLabel("把这里改成深灰色背景，并保留原来的边框和阴影细节");
    const initial = labelRect();
    expect(initial.width).toBeGreaterThan(0);

    const labelGroup = container.querySelector("[data-label-id]")!;
    pointerGesture(labelGroup, "pointerdown", initial.x + 30, initial.y + 15);
    pointerGesture(labelGroup, "pointermove", initial.x + 130, initial.y + 65);
    pointerGesture(labelGroup, "pointerup", initial.x + 130, initial.y + 65);
    const moved = labelRect();
    expect(moved.x).toBe(initial.x + 100);
    expect(moved.y).toBe(initial.y + 50);

    const resizeHandle = container.querySelector<SVGRectElement>(
      '[data-testid="screen-ink-label-resize"]',
    )!;
    expect(resizeHandle).not.toBeNull();
    pointerGesture(
      resizeHandle,
      "pointerdown",
      moved.x + moved.width - 3,
      moved.y + moved.height - 3,
    );
    pointerGesture(
      resizeHandle,
      "pointermove",
      moved.x + moved.width + 140,
      moved.y + moved.height + 40,
    );
    pointerGesture(
      resizeHandle,
      "pointerup",
      moved.x + moved.width + 140,
      moved.y + moved.height + 40,
    );
    const resized = labelRect();
    expect(resized.width).toBeGreaterThan(moved.width + 60);
    expect(resized.height).toBeLessThan(moved.height);

    // 撤销一次回到拉伸前尺寸，再撤销回到拖动前位置
    const undo = () => container.querySelector<HTMLButtonElement>('[aria-label="撤销"]')!;
    act(() => undo().click());
    expect(labelRect().width).toBe(moved.width);
    act(() => undo().click());
    expect(labelRect().x).toBe(initial.x);
  });

  it("左上角工具栏可通过拖动柄移动位置且点击按钮不误触发画布落笔", async () => {
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
        />,
      );
    });
    const dragHandle = container.querySelector<HTMLElement>(
      '[data-testid="screen-ink-toolbar-drag"]',
    )!;
    expect(dragHandle).not.toBeNull();
    pointerGesture(dragHandle, "pointerdown", 18, 24);
    pointerGesture(dragHandle, "pointermove", 418, 224);
    pointerGesture(dragHandle, "pointerup", 418, 224);
    const toolbar = container.querySelector<HTMLElement>('[role="toolbar"]')!;
    expect(Number.parseFloat(toolbar.style.left)).toBeCloseTo(412, 0);
    expect(Number.parseFloat(toolbar.style.top)).toBeCloseTo(212, 0);
    expect(container.querySelectorAll('[data-testid="screen-ink-canvas"] > svg path').length).toBe(
      0,
    );
  });

  it("点击工具栏按钮内部的 <svg>/<path> 图标不会触发画布落笔或抢指针捕获，工具切换正常", async () => {
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
        />,
      );
    });
    const eraserPath = container.querySelector('[data-tool="eraser"] svg path')!;
    expect(eraserPath).not.toBeNull();
    expect(eraserPath instanceof HTMLElement).toBe(false);
    drawStroke(eraserPath, [10, 10], [12, 12]);
    act(() => {
      eraserPath.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector('[data-tool="eraser"]')!.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(container.querySelectorAll('[data-testid="screen-ink-canvas"] > svg path').length).toBe(
      0,
    );
    expect(container.querySelector('[data-testid="screen-ink-label-input"]')).toBeNull();
  });

  it("底部补充说明栏可拖动换位与拉伸宽高；穿透按钮存在", async () => {
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
        />,
      );
    });
    expect(container.querySelector('[data-testid="screen-ink-mouse-pass-through"]')).not.toBeNull();
    const bar = container.querySelector<HTMLElement>('[data-testid="screen-ink-instruction-bar"]')!;
    const drag = container.querySelector<HTMLElement>(
      '[data-testid="screen-ink-instruction-drag"]',
    )!;
    pointerGesture(drag, "pointerdown", 960, 1020);
    pointerGesture(drag, "pointermove", 560, 620);
    pointerGesture(drag, "pointerup", 560, 620);
    const wrapper = bar.parentElement!;
    const leftAfterDrag = Number.parseFloat(wrapper.style.left);
    const topAfterDrag = Number.parseFloat(wrapper.style.top);
    expect(Number.isFinite(leftAfterDrag)).toBe(true);
    expect(Number.isFinite(topAfterDrag)).toBe(true);

    const resize = container.querySelector<HTMLElement>(
      '[data-testid="screen-ink-instruction-resize"]',
    )!;
    // 四角拉伸命中区必须透明（不再渲染明显的四个圆点/方块）
    expect(resize.className).not.toContain("bg-accent");
    expect(resize.className).not.toContain("border-popover-border");
    const beforeWidth = Number.parseFloat(wrapper.style.width);
    pointerGesture(resize, "pointerdown", 1200, 1000);
    pointerGesture(resize, "pointermove", 1350, 1060);
    pointerGesture(resize, "pointerup", 1350, 1060);
    expect(Number.parseFloat(wrapper.style.width)).toBeGreaterThan(beforeWidth + 100);
  });

  it("鼠标穿透态拖动或拉伸底栏时仅临时拦截指针，不切画笔模式", async () => {
    const setScreenInkMousePassThrough = vi.fn(async () => undefined);
    const platform = { setScreenInkMousePassThrough } as unknown as IPlatformService;
    await act(async () => {
      root.render(
        <PlatformProvider platform={platform}>
          <ScreenInkCanvas
            screen={{ width: 1920, height: 1080 }}
            cuaTask={null}
            entrySource="alt-d"
            initialMousePassThrough
          />
        </PlatformProvider>,
      );
    });
    const mouse = container.querySelector('[data-testid="screen-ink-mouse-pass-through"]')!;
    for (const id of ["screen-ink-instruction-drag", "screen-ink-instruction-resize"]) {
      setScreenInkMousePassThrough.mockClear();
      const handle = container.querySelector(`[data-testid="${id}"]`)!;
      pointerGesture(handle, "pointerdown", 960, 1020);
      expect(setScreenInkMousePassThrough.mock.calls).toEqual([[false]]);
      expect(mouse.getAttribute("aria-pressed")).toBe("true");
      pointerGesture(handle, "pointermove", 1110, 1060);
      pointerGesture(handle, "pointerup", 1110, 1060);
      expect(setScreenInkMousePassThrough.mock.calls).toEqual([[false], [true]]);
      expect(mouse.getAttribute("aria-pressed")).toBe("true");
    }
    expect(container.querySelectorAll('[data-testid="screen-ink-canvas"] > svg path')).toHaveLength(
      0,
    );
  });

  it("Ctrl+方向键循环切换鼠标/画笔/文字/橡皮（输入框内放行）；单按 Enter 暂存不清空，连按两次 Enter 发送且不重复暂存", async () => {
    const onStage = vi.fn(async () => true);
    const onRequestSendStaged = vi.fn(async () => true).mockResolvedValueOnce(false);
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
          initialMousePassThrough
          openSequence={1}
          autoClearOnSend
          onStage={onStage}
          onRequestSendStaged={onRequestSendStaged}
        />,
      );
    });
    expect(
      container
        .querySelector('[data-testid="screen-ink-mouse-pass-through"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", ctrlKey: true, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-tool="pen"]')?.getAttribute("aria-pressed")).toBe("true");

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", ctrlKey: true, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-tool="label"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", ctrlKey: true, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-tool="pen"]')?.getAttribute("aria-pressed")).toBe("true");

    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="screen-ink-instruction"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "第一条说明");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // 中文输入法组合态回车不得触发暂存
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
    });
    expect(onStage).toHaveBeenCalledTimes(0);

    // 单按 Enter 暂存并自动清屏
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("");
    expect(onRequestSendStaged).toHaveBeenCalledTimes(0);

    // 紧接连按第二次 Enter 发送且不重复暂存
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onRequestSendStaged).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("");
    expect(container.querySelector('[data-tool="pen"]')?.getAttribute("aria-pressed")).toBe("true");

    // 发送按钮与 Enter 一致：单击先暂存不发送，400ms 内连点两次才发送且不重复暂存
    onStage.mockClear();
    onRequestSendStaged.mockClear();
    const sendBtn = container.querySelector<HTMLButtonElement>('[data-testid="screen-ink-send"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "按钮测试",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      sendBtn.click();
    });
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onRequestSendStaged).toHaveBeenCalledTimes(0);

    await act(async () => {
      sendBtn.click();
    });
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onRequestSendStaged).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("");
    expect(
      container
        .querySelector('[data-testid="screen-ink-mouse-pass-through"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("直接发送成功后从任意工具切回鼠标态，并按 autoClearOnSend 控制是否清屏；失败时保持原状态", async () => {
    const onSendFail = vi.fn(async () => false);
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
          autoClearOnSend
          onSend={onSendFail}
        />,
      );
    });
    const canvas = container.querySelector('[data-testid="screen-ink-canvas"]')!;
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="screen-ink-instruction"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    drawStroke(canvas, [100, 100], [200, 180]);
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-tool="label"]')!.click();
      setter.call(input, "失败保留测试");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onSendFail).toHaveBeenCalledTimes(1);
    expect(
      container
        .querySelector('[data-testid="screen-ink-mouse-pass-through"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("false");
    expect(
      container.querySelectorAll('[data-testid="screen-ink-canvas"] > svg path').length,
    ).toBeGreaterThan(0);
    expect(input.value).toBe("失败保留测试");

    // 发送成功 + autoClearOnSend=true：切回鼠标态并清空画布和指令
    const onSendOk = vi.fn(async () => true);
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
          autoClearOnSend
          onSend={onSendOk}
        />,
      );
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="screen-ink-send"]')!.click();
    });
    expect(onSendOk).toHaveBeenCalledTimes(1);
    expect(
      container
        .querySelector('[data-testid="screen-ink-mouse-pass-through"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(container.querySelectorAll('[data-testid="screen-ink-canvas"] > svg path').length).toBe(
      0,
    );
    expect(input.value).toBe("");

    // 发送成功 + autoClearOnSend=false：切回鼠标态但保留墨迹与指令
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
          autoClearOnSend={false}
          onSend={onSendOk}
        />,
      );
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-tool="eraser"]')!.click();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-tool="pen"]')!.click();
    });
    drawStroke(canvas, [120, 120], [220, 200]);
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-tool="eraser"]')!.click();
      setter.call(input, "保留测试");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="screen-ink-send"]')!.click();
    });
    expect(
      container
        .querySelector('[data-testid="screen-ink-mouse-pass-through"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      container.querySelectorAll('[data-testid="screen-ink-canvas"] > svg path').length,
    ).toBeGreaterThan(0);
    expect(input.value).toBe("保留测试");
  });

  it("暂存成功后按设置清屏并保留撤销，400ms 后切回鼠标穿透态", async () => {
    vi.useFakeTimers();
    const onStage = vi.fn(async () => true);
    const onAutoClear = vi.fn();
    await act(async () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          entrySource="alt-d"
          autoClearOnSend
          onStage={onStage}
          onAutoClear={onAutoClear}
        />,
      ),
    );
    const canvas = container.querySelector('[data-testid="screen-ink-canvas"]')!;
    drawStroke(canvas, [100, 100], [180, 140]);
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="screen-ink-instruction"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(input, "暂存清屏");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onAutoClear).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("");
    expect(container.querySelectorAll('[data-testid="screen-ink-canvas"] > svg path')).toHaveLength(
      0,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(
      container
        .querySelector('[data-testid="screen-ink-mouse-pass-through"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(document.activeElement).not.toBe(input);
    pressKey("z", { ctrlKey: true });
    expect(
      container.querySelectorAll('[data-testid="screen-ink-canvas"] > svg path').length,
    ).toBeGreaterThan(0);
  });

  it("关闭暂存自动清屏时保留画布与指令，但仍在400ms后切穿透", async () => {
    vi.useFakeTimers();
    const onAutoClear = vi.fn();
    await act(async () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          entrySource="alt-d"
          autoClearOnSend={false}
          onStage={async () => true}
          onAutoClear={onAutoClear}
        />,
      ),
    );
    const canvas = container.querySelector('[data-testid="screen-ink-canvas"]')!;
    drawStroke(canvas, [100, 100], [180, 140]);
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="screen-ink-instruction"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(input, "保留内容");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="screen-ink-send"]')!.click(),
    );
    expect(onAutoClear).not.toHaveBeenCalled();
    expect(input.value).toBe("保留内容");
    expect(
      container.querySelectorAll('[data-testid="screen-ink-canvas"] > svg path').length,
    ).toBeGreaterThan(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(
      container
        .querySelector('[data-testid="screen-ink-mouse-pass-through"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("400ms 内第二次发送（暂存已完成或仍在途）取消延迟穿透并只发送一次", async () => {
    vi.useFakeTimers();
    for (const pending of [false, true]) {
      let resolveStage!: (value: boolean) => void;
      const onStage = vi.fn(() =>
        pending
          ? new Promise<boolean>((resolvePromise) => {
              resolveStage = resolvePromise;
            })
          : Promise.resolve(true),
      );
      const onRequestSendStaged = vi.fn(async () => true);
      await act(async () =>
        root.render(
          <ScreenInkCanvas
            screen={{ width: 1920, height: 1080 }}
            entrySource="alt-d"
            onStage={onStage}
            onRequestSendStaged={onRequestSendStaged}
          />,
        ),
      );
      const input = container.querySelector<HTMLInputElement>(
        '[data-testid="screen-ink-instruction"]',
      )!;
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
      await act(async () => {
        if (pending) resolveStage(true);
      });
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
      expect(onStage).toHaveBeenCalledTimes(1);
      expect(onRequestSendStaged).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(
        container
          .querySelector('[data-testid="screen-ink-mouse-pass-through"]')
          ?.getAttribute("aria-pressed"),
      ).toBe("true");
    }
  });

  it("400ms 内主动切回画笔工具并落笔会取消延迟穿透", async () => {
    vi.useFakeTimers();
    await act(async () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          entrySource="alt-d"
          onStage={async () => true}
        />,
      ),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="screen-ink-send"]')!.click(),
    );
    await act(async () => container.querySelector<HTMLButtonElement>('[data-tool="pen"]')!.click());
    drawStroke(
      container.querySelector('[data-testid="screen-ink-canvas"]')!,
      [100, 100],
      [180, 140],
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(
      container
        .querySelector('[data-testid="screen-ink-mouse-pass-through"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("false");
    expect(
      container.querySelectorAll('[data-testid="screen-ink-canvas"] > svg path').length,
    ).toBeGreaterThan(0);
  });

  it("暂存草稿缩略图打开预览，移除按钮仅调用 onRemove", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    const { ScreenInkStagedDraftStrip } = await import("./ScreenInkStagedDraftStrip.js");
    const onRemove = vi.fn();
    await act(async () =>
      root.render(
        <ZCodeIntlProvider>
          <ScreenInkStagedDraftStrip
            snapshot={{
              revision: 1,
              // 暂存快照已包含输入框文本与合成图尺寸；fixture 必须与生产消息同形。
              formattedText: "",
              entries: [
                {
                  stageId: "stage-1",
                  commandId: "command-1",
                  index: 1,
                  createdAt: 1,
                  entrySource: "correction-bar",
                  annotationBlock: "",
                  instruction: "",
                  composite: {
                    mime: "image/png",
                    dataBase64: "aGVsbG8=",
                    width: 1,
                    height: 1,
                    screenDip: { width: 1, height: 1 },
                  },
                },
              ],
            }}
            onRemove={onRemove}
          />
        </ZCodeIntlProvider>,
      ),
    );
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="screen-ink-staged-remove-1"]')!
        .click(),
    );
    expect(onRemove).toHaveBeenCalledWith("stage-1");
    expect(
      document.body.querySelector('[data-testid="screen-ink-staged-preview-dialog"]'),
    ).toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="screen-ink-staged-preview-1"]')!
        .click(),
    );
    expect(
      document.body.querySelector('[data-testid="screen-ink-staged-preview-dialog"]'),
    ).not.toBeNull();
    expect(
      document.body
        .querySelector('[data-testid="screen-ink-staged-preview-image"]')
        ?.getAttribute("src"),
    ).toBe("data:image/png;base64,aGVsbG8=");
  });
});
