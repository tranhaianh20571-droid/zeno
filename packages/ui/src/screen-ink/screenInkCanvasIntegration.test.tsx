// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ScreenInkCanvas, type ScreenInkSendPayload } from "./ScreenInkCanvas.js";
import type { IPlatformService, ScreenInkFreezeEvent } from "@zcode/shared";
import { useScreenInkFrozenFrame } from "./useScreenInkFrozenFrame.js";
import { captureScreenInkAttachment, loadScreenInkCompositeBaseImage } from "./composite.js";
import {
  EMPTY_SCREEN_INK_STAGED_DRAFT,
  ScreenInkAttachmentControls,
  ScreenInkStagedDraftStrip,
  useScreenInkLocalAttachments,
  useScreenInkVideoUnsupported,
} from "./ScreenInkStagedDraftStrip.js";
import { PlatformProvider } from "../hooks/usePlatform.js";
import { useZCodeIntl, ZCodeIntlProvider } from "../i18n/IntlProvider.js";
import { ChatContextUsage } from "../chat-input-toolbar/contextUsage.js";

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
  it("画布空白有文字时单按 Enter 暂存纯文字且不抓屏，400ms 连按两次发送全部内容", async () => {
    const onStage = vi.fn(async (_payload: ScreenInkSendPayload) => true);
    const onSend = vi.fn();
    const onSubmit = vi.fn(async (_text: string) => true);
    await act(async () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 800, height: 600 }}
          entrySource="alt-d"
          autoClearOnSend
          onStage={onStage}
          onSend={onSend}
          onRequestSendStaged={onSubmit}
        />,
      ),
    );
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="screen-ink-instruction"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "只发送正文",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(0);
    const payload = onStage.mock.calls[0]![0] as ScreenInkSendPayload;
    expect(payload.kind).toBe("text");
    expect(payload.document.items).toHaveLength(0);
    expect(payload.annotationBlock).toBe("");
    expect(payload.payloadText).toBe("只发送正文");
    expect(payload.instruction).toBe("只发送正文");
    expect(input.value).toBe("");

    // 400ms 内紧接第二下 Enter：发送全部暂存内容，不重复暂存。
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("空画布空输入单按不发、连按两下发送已有内容，全部为空静默不发；鼠标暂存与直接发送单按钮生效", async () => {
    const onStage = vi.fn(async (_payload: ScreenInkSendPayload) => true);
    const onSubmit = vi.fn(async (_text: string) => true);
    await act(async () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 800, height: 600 }}
          entrySource="alt-d"
          onStage={onStage}
          onRequestSendStaged={onSubmit}
        />,
      ),
    );
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="screen-ink-instruction"]',
    )!;
    const stageBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="screen-ink-stage"]',
    )!;
    const sendBtn = container.querySelector<HTMLButtonElement>('[data-testid="screen-ink-send"]')!;
    expect(stageBtn.disabled).toBe(true);
    expect(sendBtn.disabled).toBe(true);

    // 空画布空输入单按 Enter 不发送；400ms 内双击才尝试发送已有暂存/附件。
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("");
    expect(onStage).not.toHaveBeenCalled();

    // 放下文字后：暂存按钮可用、发送按钮可用，鼠标单击直接发送无需双击。
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "鼠标直接发送",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {});
    expect(stageBtn.disabled).toBe(false);
    expect(sendBtn.disabled).toBe(false);
    onSubmit.mockClear();
    await act(async () => {
      sendBtn.click();
    });
    expect(onStage).toHaveBeenCalledTimes(1);
    expect((onStage.mock.calls[0]![0] as ScreenInkSendPayload).kind).toBe("text");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("");

    // 仅暂存按钮：单击只暂存，不发送。
    onStage.mockClear();
    onSubmit.mockClear();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "只暂存",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      stageBtn.click();
    });
    expect(onStage).toHaveBeenCalledTimes(1);
    expect((onStage.mock.calls[0]![0] as ScreenInkSendPayload).kind).toBe("text");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("空白画布已有外部暂存/附件时发送按钮可单击直接发出", async () => {
    const onSubmit = vi.fn(async (_text: string) => true);
    await act(async () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 800, height: 600 }}
          entrySource="alt-d"
          onStage={vi.fn(async () => true)}
          onRequestSendStaged={onSubmit}
          hasExternalContent
        />,
      ),
    );
    const sendBtn = container.querySelector<HTMLButtonElement>('[data-testid="screen-ink-send"]')!;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => {
      sendBtn.click();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("");
  });
  it("加号、粘贴、拖放和手动截屏统一进入附件条；图片灯箱可切换，移除不打开预览", async () => {
    const createUrl = vi.fn(() => "blob:screen-ink-test");
    vi.stubGlobal(
      "URL",
      class extends URL {
        static override createObjectURL = createUrl;
        static override revokeObjectURL = vi.fn();
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const capture = vi.fn(async () => ({ ok: true, dataBase64: "AQI=" }));
    let frozen: Blob | undefined = new Blob([new Uint8Array([3])], { type: "image/png" });
    const send = vi.fn(async (_text: string, _files: string[]) => true);
    const selected = { providerId: "provider", modelId: "text-only" };
    const readSession = vi.fn(async () => ({ settings: { model: { current: selected } } }));
    const disposeCatalog = vi.fn();
    const getView = vi.fn(async () => ({
      effectiveSelection: selected,
      providers: [
        {
          providerId: selected.providerId,
          models: [
            {
              modelId: selected.modelId,
              config: { properties: { inputFormat: { supportsVideo: false } } },
            },
          ],
        },
      ],
    }));
    const services = {
      zcodeAgentService: { readSession },
      modelSelectionService: { getView, onDidChange: () => ({ dispose: disposeCatalog }) },
    } as unknown as NonNullable<Parameters<typeof useScreenInkVideoUnsupported>[0]>;
    const target = {
      sessionId: "selected-session",
      workspacePath: "/workspace",
      workspaceIdentity: "workspace-id",
    };
    function Composer() {
      const { attachments, addFiles, readFiles, removeFiles } = useScreenInkLocalAttachments();
      const videoUnsupported = useScreenInkVideoUnsupported(
        services,
        target,
        attachments.some((file) => file.mimeType.startsWith("video/")),
      );
      return (
        <ScreenInkCanvas
          screen={{ width: 800, height: 600 }}
          entrySource="alt-d"
          onAddFiles={addFiles}
          onRequestSendStaged={(text) =>
            send(
              text,
              readFiles().map((file) => file.filename),
            )
          }
          footerExtra={
            <ScreenInkAttachmentControls
              onAddFiles={addFiles}
              capturing={false}
              onCapture={async () => addFiles([await captureScreenInkAttachment(frozen, capture)])}
            />
          }
          footerAttachments={
            <ScreenInkStagedDraftStrip
              snapshot={EMPTY_SCREEN_INK_STAGED_DRAFT}
              onRemove={() => undefined}
              attachments={attachments}
              onRemoveAttachment={(id) => removeFiles([id])}
              videoUnsupported={videoUnsupported}
            />
          }
        />
      );
    }
    try {
      await act(async () =>
        root.render(
          <ZCodeIntlProvider initialLocale="en-US">
            <Composer />
          </ZCodeIntlProvider>,
        ),
      );
      const button = (label: string) =>
        document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
      const picker = container.querySelector<HTMLInputElement>(
        '[data-testid="screen-ink-attachment-picker"]',
      )!;
      const openPicker = vi.spyOn(picker, "click");
      const add = button("Add attachment");
      const enterOnAdd = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      act(() => add.dispatchEvent(enterOnAdd));
      expect(enterOnAdd.defaultPrevented).toBe(false);
      expect(send).not.toHaveBeenCalled();
      act(() => add.click());
      expect(openPicker).toHaveBeenCalledOnce();
      Object.defineProperty(picker, "files", {
        value: [new File(["image"], "photo.png", { type: "image/png" })],
      });
      act(() => picker.dispatchEvent(new Event("change", { bubbles: true })));
      const bar = container.querySelector('[data-testid="screen-ink-instruction-bar"]')!;
      const input = container.querySelector<HTMLInputElement>(
        '[data-testid="screen-ink-instruction"]',
      )!;
      const deliverFiles = (target: Element, kind: string, property: string, file: File) => {
        const event = new Event(kind, { bubbles: true, cancelable: true });
        Object.defineProperty(event, property, { value: { files: [file] } });
        act(() => target.dispatchEvent(event));
        expect(event.defaultPrevented).toBe(true);
      };
      deliverFiles(
        input,
        "paste",
        "clipboardData",
        new File(["clip"], "film.mp4", { type: "video/mp4" }),
      );
      deliverFiles(
        bar,
        "drop",
        "dataTransfer",
        new File(["file"], "notes.ts", { type: "text/plain" }),
      );
      expect(container.textContent).toContain("film.mp4");
      expect(container.textContent).toContain("notes.ts");
      await act(async () => {});
      expect(readSession).toHaveBeenCalledWith(target);
      expect(getView).toHaveBeenCalledWith({ selection: selected });
      expect(container.querySelector('[role="status"]')?.textContent).toContain(
        "does not support video input",
      );
      await act(async () => button("Capture current screen").click());
      expect(capture).not.toHaveBeenCalled();
      frozen = undefined;
      await act(async () => button("Capture current screen").click());
      expect(capture).toHaveBeenCalledOnce();
      expect(container.querySelectorAll('img[alt="screen-capture.png"]')).toHaveLength(2);
      act(() => button("Remove attachment: notes.ts").click());
      expect(container.textContent).not.toContain("notes.ts");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      act(() => button("Open image preview: photo.png").click());
      const dialog = document.querySelector('[data-testid="screen-ink-staged-preview-dialog"]')!;
      expect(dialog.className).toContain("top-1/2");
      act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })));
      expect(dialog.textContent).toContain("screen-capture.png");
      act(() => button("Close").click());
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "正文",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
      expect(send).toHaveBeenCalledExactlyOnceWith("正文", [
        "photo.png",
        "film.mp4",
        "screen-capture.png",
        "screen-capture.png",
      ]);
      expect(capture).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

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
    drawStroke(container.querySelector('[data-testid="screen-ink-canvas"]')!, [30, 30], [70, 70]);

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
    drawStroke(container.querySelector('[data-testid="screen-ink-canvas"]')!, [30, 30], [70, 70]);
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

  it("默认隐藏顶部工具栏，画布右键显示四个快捷色，B 与选单可以唤出精细调色", async () => {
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
    expect(container.querySelector('[role="toolbar"]')).toBeNull();
    pressKey("b");
    expect(container.querySelector('[data-testid="screen-ink-palette"]')).not.toBeNull();
    pressKey("Escape");
    const canvas = container.querySelector('[data-testid="screen-ink-canvas"]')!;
    act(() => {
      canvas.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 1919,
          clientY: 1079,
        }),
      );
    });
    const menu = container.querySelector<HTMLElement>('[data-testid="screen-ink-context-menu"]')!;
    expect(menu.querySelectorAll('[data-testid^="screen-ink-menu-color-"]')).toHaveLength(4);
    expect(Number.parseFloat(menu.style.left)).toBeLessThan(1919);
    expect(Number.parseFloat(menu.style.top)).toBeLessThan(1079);
    act(() =>
      menu.querySelector<HTMLButtonElement>('[data-testid="screen-ink-menu-palette"]')!.click(),
    );
    expect(container.querySelector('[data-testid="screen-ink-context-menu"]')).toBeNull();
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

  it("快捷菜单工具、颜色与撤销/重做/清空生效，外点与 Esc 不退出画笔", async () => {
    const onClose = vi.fn();
    const onFreezeChange = vi.fn();
    const onSend = vi.fn((_payload: ScreenInkSendPayload) => false);
    await act(async () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 800, height: 600 }}
          entrySource="alt-d"
          quickColors={["#123456", "#7931a2", "#44aaff", "#f5e42a"]}
          onClose={onClose}
          onSend={onSend}
          onFreezeChange={onFreezeChange}
        />,
      ),
    );
    const canvas = container.querySelector<HTMLElement>('[data-testid="screen-ink-canvas"]')!;
    const menu = () => container.querySelector('[data-testid="screen-ink-context-menu"]');
    const open = (middle = false) =>
      act(() => {
        canvas.dispatchEvent(
          new MouseEvent(middle ? "auxclick" : "contextmenu", {
            button: middle ? 1 : 2,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    const pick = (id: string) => {
      open();
      act(() =>
        menu()!.querySelector<HTMLButtonElement>(`[data-testid="screen-ink-menu-${id}"]`)!.click(),
      );
      expect(menu()).toBeNull();
    };
    open(true);
    expect(menu()).not.toBeNull();
    pressKey("Escape");
    expect(menu()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(canvas.style.cursor).toBe("crosshair");
    open();
    drawStroke(canvas, [25, 25], [45, 45]);
    expect(menu()).toBeNull();
    const paths = () => canvas.querySelectorAll(":scope > svg > path");
    expect(paths()).toHaveLength(0);
    pick("label");
    expect(canvas.style.cursor).toBe("text");
    pick("eraser");
    expect(canvas.style.cursor).toBe("cell");
    pick("pen");
    for (const [index, color] of ["#123456", "#7931a2", "#44aaff", "#f5e42a"].entries()) {
      pick(`color-${index}`);
      drawStroke(canvas, [100 + 40 * index, 50], [120 + 40 * index, 80]);
      pressKey("Enter");
      expect(onSend.mock.calls.at(-1)?.[0].document.items.at(-1)).toMatchObject({ color });
    }
    expect(paths()).toHaveLength(4);
    pick("undo");
    expect(paths()).toHaveLength(3);
    pick("redo");
    expect(paths()).toHaveLength(4);
    pick("clear");
    expect(paths()).toHaveLength(0);
    pick("freeze");
    expect(onFreezeChange).toHaveBeenCalledWith(true);
    pick("mouse");
    expect(canvas.style.cursor).toBe("default");
    open();
    expect(menu()).toBeNull();
  });

  it("定格帧先铺设再回执，合图不抓屏；切实时与卸载撤销对象 URL", async () => {
    const revoke = vi.fn();
    const create = vi.fn().mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second");
    const capture = vi.fn(async () => ({ ok: true, dataBase64: btoa("png") }));
    let onFrame: (event: ScreenInkFreezeEvent) => void = () => undefined;
    const unsubscribe = vi.fn();
    const bridge = {
      onFreezeChanged: (listener: typeof onFrame) => {
        onFrame = listener;
        return unsubscribe;
      },
      freezeCommand: vi.fn(async () => undefined),
    };
    const submit = vi.fn();
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = create;
        static revokeObjectURL = revoke;
      },
    );
    vi.stubGlobal(
      "Image",
      class {
        src = "";
        decode = async () => undefined;
      },
    );
    const originalDecodeDescriptor = Object.getOwnPropertyDescriptor(
      HTMLImageElement.prototype,
      "decode",
    );
    let resolveDecode: (() => void) | null = null;
    const decodeSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDecode = resolve;
        }),
    );
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: decodeSpy,
    });
    const originalRaf = globalThis.requestAnimationFrame;
    const rafQueue: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      rafQueue.push(callback);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    function Fixture() {
      const state = useScreenInkFrozenFrame(bridge);
      return (
        <ScreenInkCanvas
          screen={{ width: 800, height: 600 }}
          entrySource="alt-d"
          frozenFrame={state.frozenFrame}
          onFrozenFrameReady={state.handleFrozenFrameReady}
          quickMenuRequest={state.quickMenuRequest}
          onFreezeChange={state.handleFreezeChange}
          onSend={async () => {
            const image = await loadScreenInkCompositeBaseImage(state.getFrozenFrameSrc(), capture);
            submit(image.src);
            return false;
          }}
        />
      );
    }
    try {
      await act(async () => root.render(<Fixture />));
      expect(bridge.freezeCommand).toHaveBeenCalledWith({ kind: "ready" });
      act(() => onFrame({ kind: "frame", id: 1, dataBase64: btoa("png") }));
      const frame = () => container.querySelector('[data-testid="screen-ink-frozen-frame"]');
      expect(frame()?.getAttribute("src")).toBe("blob:first");
      expect(frame()?.classList.contains("pointer-events-none")).toBe(true);
      expect(bridge.freezeCommand).not.toHaveBeenCalledWith({ kind: "painted", id: 1, ok: true });
      act(() => frame()!.dispatchEvent(new Event("load")));
      expect(decodeSpy).toHaveBeenCalledTimes(1);
      expect(bridge.freezeCommand).not.toHaveBeenCalledWith({ kind: "painted", id: 1, ok: true });
      await act(async () => {
        resolveDecode?.();
      });
      await vi.waitFor(() => expect(rafQueue.length).toBe(1));
      expect(bridge.freezeCommand).not.toHaveBeenCalledWith({ kind: "painted", id: 1, ok: true });
      // 双 rAF 提交后才回报 painted：第一帧仍不回报，第二帧才回报。
      act(() => rafQueue.shift()?.(16));
      await vi.waitFor(() => expect(rafQueue.length).toBe(1));
      expect(bridge.freezeCommand).not.toHaveBeenCalledWith({ kind: "painted", id: 1, ok: true });
      act(() => rafQueue.shift()?.(32));
      await vi.waitFor(() =>
        expect(bridge.freezeCommand).toHaveBeenCalledWith({ kind: "painted", id: 1, ok: true }),
      );
      drawStroke(container.querySelector('[data-testid="screen-ink-canvas"]')!, [30, 30], [70, 70]);
      await act(async () => pressKey("Enter"));
      expect(submit).toHaveBeenCalledWith("blob:first");
      expect(capture).not.toHaveBeenCalled();
      act(() => onFrame({ kind: "menu", x: 50, y: 80 }));
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="screen-ink-menu-freeze"]')!
          .click(),
      );
      expect(bridge.freezeCommand).toHaveBeenCalledWith({ kind: "live" });
      act(() => onFrame({ kind: "clear" }));
      expect(frame()).toBeNull();
      expect(revoke.mock.calls).toEqual([["blob:first"]]);
      act(() => onFrame({ kind: "frame", id: 2, dataBase64: btoa("png") }));
      await act(async () => root.render(null));
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(revoke.mock.calls).toEqual([["blob:first"], ["blob:second"]]);
    } finally {
      vi.unstubAllGlobals();
      globalThis.requestAnimationFrame = originalRaf;
      if (originalDecodeDescriptor) {
        Object.defineProperty(HTMLImageElement.prototype, "decode", originalDecodeDescriptor);
      } else {
        delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
      }
    }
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

  it("10 套原始语言包含画笔快捷菜单和 CUA 运行时文案且占位符一致", async () => {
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
    const requiredKeys = [
      "screenInk.quickMenu.aria",
      "screenInk.tool.mouse",
      "screenInk.action.freeze",
      "screenInk.action.live",
      "screenInk.action.detailedPalette",
      "settings.screenInk.middleClickToggle",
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
      "settings.shortcuts.cuaGroupTitle",
      "settings.shortcuts.inkStageOrSend",
      "settings.shortcuts.inkCycleTool",
      "settings.shortcuts.inkQuickMenu",
      "settings.shortcuts.inkCaptureScreen",
      "settings.shortcuts.inkUndoRedo",
      "settings.shortcuts.inkDoubleEsc",
      "settings.shortcuts.keyRightClick",
      "settings.shortcuts.scopeInkFloatingBar",
      "settings.shortcuts.scopeInkCanvasAndPass",
      "settings.computerUse.miniWindow.shortcut",
      "settings.computerUse.miniWindow.shortcutDescription",
      "settings.computerUse.ink.screenInkShortcut",
      "settings.computerUse.ink.screenInkShortcutDescription",
      "settings.computerUse.ink.inkPaletteShortcut",
      "settings.computerUse.ink.inkPaletteShortcutDescription",
      "settings.computerUse.ink.inkClearShortcut",
      "settings.computerUse.ink.inkClearShortcutDescription",
      "settings.computerUse.ink.canvasShortcutsHelp",
      "settings.screenInk.standaloneHint",
      "settings.screenInk.shortcutsTitle",
      "settings.screenInk.shortcutsHint",
      "settings.screenInk.openShortcuts",
    ];
    for (const [loc, loader] of Object.entries(rawLoaders)) {
      const mod = await loader();
      const dict = mod.default as Record<string, string>;
      for (const key of requiredKeys) {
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

  it("10 套语言包均包含双按钮、纯文字暂存与目标选择器新增文案且占位符一致", async () => {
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
    const requiredKeys = [
      "screenInk.action.stage",
      "screenInk.action.sendNow",
      "screenInk.staged.annotationTitle",
      "screenInk.staged.clear",
      "screenInk.target.placeholder",
      "screenInk.target.noSessions",
      "screenInk.target.newChat",
      "screenInk.target.newChatAction",
      "screenInk.target.side",
      "screenInk.target.current",
      "screenInk.target.previewLoading",
      "screenInk.target.previewEmpty",
      "screenInk.target.previewUnavailable",
      "screenInk.target.previewDraft",
      "screenInk.target.viewAria",
      "screenInk.target.viewRecent",
      "screenInk.target.viewProject",
      "screenInk.target.viewGroup",
      "screenInk.target.groupUngrouped",
    ];
    for (const [loc, loader] of Object.entries(rawLoaders)) {
      const mod = await loader();
      const dict = mod.default as Record<string, string>;
      for (const key of requiredKeys) {
        expect(Object.prototype.hasOwnProperty.call(dict, key), `${loc} missing ${key}`).toBe(true);
        expect(dict[key]?.trim().length, `${loc} empty ${key}`).toBeGreaterThan(0);
      }
      expect(dict["screenInk.staged.annotationTitle"]).toContain("{index}");
    }
  });

  it("统一两层胶囊渲染拖拽手柄、双层控制栏与「放到暂存」「直接发送」双按钮", async () => {
    await act(async () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 800, height: 600 }}
          entrySource="alt-d"
          onStage={vi.fn(async () => true)}
          onRequestSendStaged={vi.fn(async () => true)}
          unifiedFooter={{
            frame: { x: 0, bottom: 0, width: 560 },
            dragHandle: <span data-testid="unified-drag-handle" />,
            status: null,
            stop: <div className="contents" data-ink-stop />,
            controlLeading: <span data-testid="unified-leading" />,
            controlTrailing: <span data-testid="unified-trailing" />,
            drawer: <div data-testid="unified-drawer" />,
          }}
        />,
      ),
    );
    const bar = container.querySelector<HTMLElement>('[data-testid="screen-ink-instruction-bar"]')!;
    expect(bar.className).toContain("@container/composer");
    expect(bar.className).toContain("rounded-xl");
    expect(bar.className).toContain("bg-popover");
    expect(bar.className).toContain("text-popover-foreground");
    expect(bar.className).not.toContain("bg-popover/90");
    expect(container.querySelector('[data-testid="unified-drag-handle"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="screen-ink-stage"]')?.getAttribute("aria-label"),
    ).toContain("放到暂存");
    expect(
      container.querySelector('[data-testid="screen-ink-send"]')?.getAttribute("aria-label"),
    ).toContain("直接发送");
    expect(
      container.querySelector('[data-testid="screen-ink-stage"]')?.getAttribute("disabled"),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="screen-ink-send"]')?.getAttribute("disabled"),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="unified-leading"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="unified-trailing"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="unified-drawer"]')).not.toBeNull();
  });

  it("画笔模式按钮固定显示 ✎ 图标：画笔态主色高亮、鼠标态中性，aria-pressed 与提示明确状态", async () => {
    await act(async () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 800, height: 600 }}
          entrySource="alt-d"
          initialMousePassThrough
          openSequence={1}
        />,
      ),
    );
    const mouseModeButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="screen-ink-mouse-pass-through"]',
    )!;
    expect(mouseModeButton).not.toBeNull();
    expect(mouseModeButton.getAttribute("data-state")).toBe("mouse");
    expect(mouseModeButton.getAttribute("aria-pressed")).toBe("false");
    expect(mouseModeButton.getAttribute("aria-label")).toBe("切换到画笔");
    expect(mouseModeButton.getAttribute("title")).toBe("切换到画笔");
    expect(mouseModeButton.className).not.toContain("bg-primary/15");
    expect(mouseModeButton.querySelector("svg")).not.toBeNull();

    await act(async () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 800, height: 600 }}
          entrySource="alt-d"
          initialMousePassThrough={false}
          openSequence={2}
        />,
      ),
    );
    const penModeButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="screen-ink-mouse-pass-through"]',
    )!;
    expect(penModeButton.getAttribute("data-state")).toBe("pen");
    expect(penModeButton.getAttribute("aria-pressed")).toBe("true");
    expect(penModeButton.getAttribute("aria-label")).toBe("切换到鼠标");
    expect(penModeButton.className).toContain("bg-primary/15");
    expect(penModeButton.className).toContain("text-primary");
    expect(penModeButton.querySelector("svg")).not.toBeNull();
  });

  it("运行态有可发送内容时同时显示 ■ 停止与 ↑ 发送（排队）按钮，无内容时隐藏 ↑ 突出停止", async () => {
    const onStage = vi.fn(async () => true);
    const onRequestSendStaged = vi.fn(async () => true);
    const renderWithStop = () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 800, height: 600 }}
          entrySource="alt-d"
          onStage={onStage}
          onRequestSendStaged={onRequestSendStaged}
          unifiedFooter={{
            frame: { x: 0, bottom: 0, width: 560 },
            dragHandle: <span data-testid="unified-drag-handle" />,
            status: null,
            stop: (
              <div data-ink-stop>
                <button type="button" data-testid="screen-ink-stop">
                  停止
                </button>
              </div>
            ),
            controlLeading: null,
            controlTrailing: null,
            drawer: null,
          }}
        />,
      );
    await act(async () => renderWithStop());
    const sendButton = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="screen-ink-send"]')!;
    // 运行中且无内容：↑ 隐藏并禁用，仅突出 ■ 停止。
    expect(container.querySelector('[data-testid="screen-ink-stop"]')).not.toBeNull();
    expect(sendButton().disabled).toBe(true);
    expect(sendButton().className).toContain("group-has-[[data-ink-stop]>button]/send:hidden");

    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="screen-ink-instruction"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "排队内容",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // 运行中有内容：■ 停止与 ↑ 发送（排队）同时可用。
    expect(container.querySelector('[data-testid="screen-ink-stop"]')).not.toBeNull();
    expect(sendButton().disabled).toBe(false);
    expect(sendButton().className).not.toContain("group-has-[[data-ink-stop]>button]/send:hidden");
    await act(async () => sendButton().click());
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onRequestSendStaged).toHaveBeenCalledTimes(1);
  });

  it("外部编辑态：Enter 与 ↑ 直接提交编辑而非暂存，Esc 取消编辑，暂存按钮禁用", async () => {
    const onStage = vi.fn(async () => true);
    const onSubmit = vi.fn(async () => true);
    const onCancel = vi.fn();
    await act(async () =>
      root.render(
        <ScreenInkCanvas
          screen={{ width: 800, height: 600 }}
          entrySource="alt-d"
          onStage={onStage}
          externalEdit={{ active: true, onSubmit, onCancel }}
        />,
      ),
    );
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="screen-ink-instruction"]',
    )!;
    const setInputValue = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await setInputValue("编辑保存内容");
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(onSubmit).toHaveBeenCalledWith("编辑保存内容");
    expect(onStage).not.toHaveBeenCalled();
    expect(input.value).toBe("");

    await setInputValue("再次编辑");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="screen-ink-send"]')!.click(),
    );
    expect(onSubmit).toHaveBeenCalledWith("再次编辑");
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onStage).not.toHaveBeenCalled();
    expect(input.value).toBe("");
    expect(
      container.querySelector('[data-testid="screen-ink-stage"]')?.getAttribute("disabled"),
    ).not.toBeNull();

    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("纯文字暂存条目在缩略条显示紧凑文字摘要胶囊并支持单项移除", async () => {
    const onRemove = vi.fn();
    await act(async () =>
      root.render(
        <ZCodeIntlProvider initialLocale="zh-CN">
          <ScreenInkStagedDraftStrip
            snapshot={{
              revision: 2,
              formattedText: "纯文字说明",
              entries: [
                {
                  kind: "text",
                  stageId: "text-stage-1",
                  commandId: "text-command-1",
                  index: 0,
                  createdAt: 1,
                  entrySource: "alt-d",
                  instruction: "纯文字说明",
                },
              ],
            }}
            onRemove={onRemove}
          />
        </ZCodeIntlProvider>,
      ),
    );
    const item = container.querySelector<HTMLElement>(
      '[data-testid="screen-ink-staged-item-text-stage-1"]',
    )!;
    expect(item.dataset.entryKind).toBe("text");
    expect(item.textContent).toContain("纯文字说明");
    expect(item.querySelector("img")).toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="screen-ink-staged-remove-text-stage-1"]')!
        .click(),
    );
    expect(onRemove).toHaveBeenCalledWith("text-stage-1");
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
          showTopToolbar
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
          showTopToolbar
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
          showTopToolbar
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
          showTopToolbar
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
          showTopToolbar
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
            showTopToolbar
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
          showTopToolbar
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

    drawStroke(container.querySelector('[data-testid="screen-ink-canvas"]')!, [30, 30], [70, 70]);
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

    // 重新落笔后：「直接发送」实心主按钮单击直接合图并发送，无需双击。
    drawStroke(container.querySelector('[data-testid="screen-ink-canvas"]')!, [30, 30], [70, 70]);
    onStage.mockClear();
    onRequestSendStaged.mockClear();
    const stageBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="screen-ink-stage"]',
    )!;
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
    expect(onRequestSendStaged).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("");
    expect(
      container
        .querySelector('[data-testid="screen-ink-mouse-pass-through"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    // 「放到暂存」轻图标次按钮单击只暂存，不发送。
    drawStroke(container.querySelector('[data-testid="screen-ink-canvas"]')!, [40, 40], [80, 80]);
    onStage.mockClear();
    onRequestSendStaged.mockClear();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "暂存按钮测试",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      stageBtn.click();
    });
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onRequestSendStaged).toHaveBeenCalledTimes(0);
    expect(input.value).toBe("");
  });

  it("直接发送成功后从任意工具切回鼠标态，并按 autoClearOnSend 控制是否清屏；失败时保持原状态", async () => {
    const onSendFail = vi.fn(async () => false);
    await act(async () => {
      root.render(
        <ScreenInkCanvas
          screen={{ width: 1920, height: 1080 }}
          cuaTask={null}
          entrySource="alt-d"
          showTopToolbar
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
          showTopToolbar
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
          showTopToolbar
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
          showTopToolbar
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
          showTopToolbar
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
            showTopToolbar
            onStage={onStage}
            onRequestSendStaged={onRequestSendStaged}
          />,
        ),
      );
      const input = container.querySelector<HTMLInputElement>(
        '[data-testid="screen-ink-instruction"]',
      )!;
      if (pending)
        act(() => container.querySelector<HTMLButtonElement>('[data-tool="pen"]')!.click());
      drawStroke(container.querySelector('[data-testid="screen-ink-canvas"]')!, [30, 30], [70, 70]);
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
      if (pending) {
        expect(onRequestSendStaged).not.toHaveBeenCalled();
        await act(async () => resolveStage(true));
      }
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
          showTopToolbar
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

describe("ChatContextUsage 悬浮横栏点击开关与主大窗悬停兼容", () => {
  const taskUsage = {
    used: 5000,
    size: 10000,
    cache: { hitRate: 0.42 },
    breakdown: [{ source: "messages" as const, chars: 120 }],
    speed: {
      modelDurationMs: 1200,
      modelDurationEstimated: false,
      toolDurationMs: 300,
      avgTtftMs: 250,
      turnCount: 1,
      stepCount: 1,
      tps: 10,
      estimated: false,
      streaming: false,
      avgTps: 9,
      avgTpsEstimated: false,
      outputTokens: 100,
      durationMs: 1000,
    },
  };

  it("click 模式悬停不打开、点击打开完整卡片并可再次点击/外部点击/Esc 关闭；默认 hover 模式保持悬停打开", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const accessRefresh = vi.fn(async () => undefined);
    function Harness({ triggerMode }: { triggerMode: "hover" | "click" }) {
      const { intl, locale } = useZCodeIntl();
      return (
        <ChatContextUsage
          taskUsage={taskUsage}
          startPlanBalance={{ loading: false, snapshot: null, onAccess: accessRefresh }}
          intl={intl}
          locale={locale}
          triggerMode={triggerMode}
        />
      );
    }
    const renderUsage = async (triggerMode: "hover" | "click") => {
      await act(async () =>
        root.render(
          <ZCodeIntlProvider initialLocale="zh-CN">
            <Harness triggerMode={triggerMode} />
          </ZCodeIntlProvider>,
        ),
      );
    };
    const trigger = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="chat-context-usage-trigger"]')!;
    const popoverContent = () =>
      document.body.querySelector<HTMLElement>('[data-slot="popover-content"]');
    const hoverCardContent = () =>
      document.body.querySelector<HTMLElement>('[data-slot="hover-card-content"]');
    const flush = async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const clickTrigger = async () => {
      await act(async () => {
        trigger().click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    try {
      // click 模式（悬浮横栏）：悬停/扫过触发器绝不打开统计卡片。
      await renderUsage("click");
      expect(trigger()).not.toBeNull();
      act(() => {
        trigger().dispatchEvent(
          new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }),
        );
        trigger().dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
      await flush();
      expect(popoverContent()).toBeNull();
      expect(hoverCardContent()).toBeNull();

      // 点击打开完整统计卡片并沿用打开时刷新语义。
      await clickTrigger();
      const card = popoverContent();
      expect(card).not.toBeNull();
      expect(card?.getAttribute("data-ink-popup")).toBe("true");
      expect(card?.className).toContain("w-80");
      expect(card?.textContent).toContain("上下文容量");
      expect(card?.textContent).toContain("平均缓存命中率");
      expect(card?.textContent).toContain("模型用时");
      expect(card?.textContent).toContain("工具用时");
      expect(accessRefresh).toHaveBeenCalledTimes(1);

      // 再次点击触发器关闭。
      await clickTrigger();
      expect(popoverContent()).toBeNull();

      // 点击卡片外部关闭。
      await clickTrigger();
      expect(popoverContent()).not.toBeNull();
      await act(async () => {
        document.body.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(popoverContent()).toBeNull();

      // Esc 关闭。
      await clickTrigger();
      expect(popoverContent()).not.toBeNull();
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(popoverContent()).toBeNull();

      // 默认 hover 模式（主大窗）：仍挂载 HoverCard，悬停即打开。
      await renderUsage("hover");
      expect(popoverContent()).toBeNull();
      act(() => {
        trigger().dispatchEvent(
          new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(hoverCardContent()).not.toBeNull();
      expect(popoverContent()).toBeNull();
    } finally {
      act(() => root.render(null));
      vi.unstubAllGlobals();
    }
  });
});
