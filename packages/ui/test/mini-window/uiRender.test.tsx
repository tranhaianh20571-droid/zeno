// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ZCodeMiniWindowView } from "../../src/mini-window/ZCodeMiniWindowView.js";
import { useMiniWindowVoiceInput } from "../../src/mini-window/useMiniWindowVoiceInput.js";
import { ServiceProvider } from "../../src/hooks/useServices.js";
import type { ZCodeMiniWindowViewProps } from "../../src/mini-window/types.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

afterEach(async () => {
  if (mountedRoot) {
    await act(async () => {
      mountedRoot?.unmount();
    });
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
  document.body.replaceChildren();
});

async function renderComponent(props: Partial<ZCodeMiniWindowViewProps>) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mountedRoot = root;
  mountedContainer = container;
  await act(async () => {
    root.render(
      <ZCodeMiniWindowView
        locale="zh-CN"
        sessions={[{ id: "s1", title: "会话一" }]}
        onSelectSession={() => {}}
        onDismiss={() => {}}
        onSend={() => {}}
        messages={[]}
        {...props}
      />,
    );
  });
  return container;
}

function click(element: Element | null) {
  expect(element, "target element should exist").not.toBeNull();
  element!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

describe("ZCodeMiniWindowView 组件渲染与回调（暗亮主题/窄宽/交互）", () => {
  it("顶部精简栏四个核心控件齐全（会话切换/图钉/展开/收回），pin 默认开启且回调切换", async () => {
    const onPinnedChange = vi.fn();
    const onDismiss = vi.fn();
    const onExpandToMain = vi.fn();
    const container = await renderComponent({
      onPinnedChange,
      onDismiss,
      onExpandToMain,
    });

    expect(container.querySelector('[data-testid="mini-window-session-trigger"]')).not.toBeNull();
    const pinButton = container.querySelector('[data-testid="mini-window-pin-button"]')!;
    expect(pinButton.getAttribute("aria-pressed")).toBe("true");

    click(pinButton);
    expect(onPinnedChange).toHaveBeenCalledWith(false);

    click(container.querySelector('[data-testid="mini-window-expand-button"]'));
    expect(onExpandToMain).toHaveBeenCalledWith({ sessionId: "s1" });

    click(container.querySelector('[data-testid="mini-window-dismiss-button"]'));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("未传 pinned 的受控值时内部 pin 默认 true，点击图钉本地切换 aria-pressed", async () => {
    const onPinnedChange = vi.fn();
    const container = await renderComponent({ onPinnedChange });
    const pinButton = container.querySelector('[data-testid="mini-window-pin-button"]')!;
    expect(pinButton.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      click(pinButton);
    });
    expect(pinButton.getAttribute("aria-pressed")).toBe("false");
    expect(onPinnedChange).toHaveBeenCalledWith(false);
  });

  it("CUA 任务条展示目标应用/步骤摘要/排队数，三个按钮触发对应回调", async () => {
    const onCuaPause = vi.fn();
    const onCuaInkCorrection = vi.fn();
    const onCuaStop = vi.fn();
    const container = await renderComponent({
      cuaTask: {
        active: {
          taskId: "task-cua-1",
          targetApp: "Chrome",
          step: 4,
          maxSteps: 12,
          summary: "点击页面上的提交按钮",
          softPaused: false,
          sessionId: "sess-1",
        },
        queuedCount: 2,
      },
      onCuaPause,
      onCuaInkCorrection,
      onCuaStop,
    });

    expect(container.querySelector('[data-testid="mini-window-cua-task-bar"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mini-window-cua-target-app"]')!.textContent).toBe(
      "Chrome",
    );
    expect(container.querySelector('[data-testid="mini-window-cua-queued-count"]')!.textContent).toContain(
      "2",
    );
    expect(container.querySelector('[data-testid="mini-window-cua-step-summary"]')!.textContent).toContain(
      "提交按钮",
    );

    click(container.querySelector('[data-testid="mini-window-cua-pause-resume-button"]'));
    expect(onCuaPause).toHaveBeenCalledWith("task-cua-1");

    click(container.querySelector('[data-testid="mini-window-cua-ink-correction-button"]'));
    expect(onCuaInkCorrection).toHaveBeenCalledWith({
      taskId: "task-cua-1",
      targetApp: "Chrome",
      sessionId: "sess-1",
    });

    click(container.querySelector('[data-testid="mini-window-cua-stop-button"]'));
    expect(onCuaStop).toHaveBeenCalledWith("task-cua-1");
  });

  it("CUA 任务已 softPaused 时暂停按钮变为继续并触发 onCuaResume；无任务时不显示任务条", async () => {
    const onCuaResume = vi.fn();
    const container = await renderComponent({
      cuaTask: {
        active: { taskId: "t-2", targetApp: "VS Code", softPaused: true },
        queuedCount: 0,
      },
      onCuaResume,
    });
    const btn = container.querySelector('[data-testid="mini-window-cua-pause-resume-button"]')!;
    expect(btn.textContent).toContain("继续");
    click(btn);
    expect(onCuaResume).toHaveBeenCalledWith("t-2");

    const emptyContainer = await renderComponent({ cuaTask: { active: null, queuedCount: 0 } });
    expect(emptyContainer.querySelector('[data-testid="mini-window-cua-task-bar"]')).toBeNull();
  });

  it("底部输入框支持输入、Enter 发送、Shift+Enter 换行、IME 组词 Enter 不发送、停止/模式切换/语音回调（已移除画笔按钮）", async () => {
    const onSend = vi.fn();
    const onStopGeneration = vi.fn();
    const onToggleGovernanceMode = vi.fn();
    const onToggleVoice = vi.fn();
    const onDraftChange = vi.fn();

    const container = await renderComponent({
      draft: "   ",
      onDraftChange,
      isStreaming: true,
      onSend,
      onStopGeneration,
      governanceMode: "native",
      onToggleGovernanceMode,
      onToggleVoice,
      voiceState: "idle",
      voiceEnabled: true,
    });

    const textarea = container.querySelector(
      '[data-testid="mini-window-composer-input"]',
    ) as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();

    // 空草稿发送按钮禁用
    const sendButton = container.querySelector(
      '[data-testid="mini-window-send-button"]',
    ) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);

    // 空草稿点击不触发发送
    click(sendButton);
    expect(onSend).not.toHaveBeenCalled();

    // 非空草稿 Enter 发送（调用方受控更新 draft 后触发提交）
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      setter.call(textarea, "帮我继续执行");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onDraftChange).toHaveBeenCalledWith("帮我继续执行");

    // 带 draft prop 重渲染后 Enter 触发 onSend
    await act(async () => {
      mountedRoot!.render(
        <ZCodeMiniWindowView
          locale="zh-CN"
          sessions={[{ id: "s1", title: "会话一" }]}
          onSelectSession={() => {}}
          onDismiss={() => {}}
          onSend={onSend}
          draft="帮我继续执行"
          isStreaming
          onStopGeneration={onStopGeneration}
          governanceMode="native"
          onToggleGovernanceMode={onToggleGovernanceMode}
          onToggleVoice={onToggleVoice}
          messages={[]}
        />,
      );
    });

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(onSend).toHaveBeenCalledWith({ text: "帮我继续执行", sessionId: "s1" });

    // Shift+Enter 换行不发送
    onSend.mockClear();
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onSend).not.toHaveBeenCalled();

    // 输入法组词 Enter 不发送
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    // 第一次无 isComposing 触发过，此处单独模拟原生 isComposing=true
    onSend.mockClear();
    const composingEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composingEvent, "isComposing", { value: true });
    await act(async () => {
      textarea.dispatchEvent(composingEvent);
    });
    expect(onSend).not.toHaveBeenCalled();

    click(container.querySelector('[data-testid="mini-window-stop-generation-button"]'));
    expect(onStopGeneration).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="mini-window-ink-button"]')).toBeNull();
    click(container.querySelector('[data-testid="mini-window-governance-mode-toggle"]'));
    expect(onToggleGovernanceMode).toHaveBeenCalledOnce();
    click(container.querySelector('[data-testid="mini-window-voice-button"]'));
    expect(onToggleVoice).toHaveBeenCalledOnce();
  });

  it("对话区渲染用户气泡、Markdown 文本、单/多图内联与精简工具卡，窄宽样式带 min-w-0/min-w-80", () => {
    const html = renderToStaticMarkup(
      <ZCodeMiniWindowView
        locale="zh-CN"
        sessions={[{ id: "s1", title: "会话一" }]}
        onSelectSession={() => {}}
        onDismiss={() => {}}
        onSend={() => {}}
        messages={[
          { id: "u1", role: "user", content: "帮我看看屏幕" },
          {
            id: "a1",
            role: "assistant",
            parts: [
              { type: "text", text: "好的，这是 **分析结果**：" },
              {
                type: "image",
                image: { id: "i1", src: "data:image/png;base64,AAAA", alt: "截图1" },
              },
              {
                type: "image",
                image: { id: "i2", src: "data:image/png;base64,BBBB", alt: "截图2" },
              },
              {
                type: "tool",
                tool: { id: "t1", toolName: "CuaApps", status: "success", summary: "列出 4 个应用" },
              },
            ],
          },
        ]}
      />,
    );
    expect(html).toContain("帮我看看屏幕");
    expect(html).toContain("分析结果");
    expect(html).toContain('data-testid="mini-window-image-gallery"');
    expect(html).toContain('data-image-count="2"');
    expect(html).toContain('data-testid="mini-window-tool-card"');
    expect(html).toContain("CuaApps");
    // 最小宽度 320px 对应 Tailwind min-w-80（20rem = 320px）且文字区带 min-w-0
    expect(html).toContain("min-w-80");
    expect(html).toContain("min-w-0");
    expect(html).not.toContain("window.zcode");
  });
});

describe("MiniWindowMarkdown Streamdown 真实渲染（无 store 依赖）", () => {
  it("渲染加粗、行内代码、代码围栏与受控外链点击回调", async () => {
    const onOpenExternalUrl = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    mountedRoot = root;
    mountedContainer = container;

    const { MiniWindowMarkdown } = await import(
      "../../src/mini-window/MiniWindowMarkdown.js"
    );
    await act(async () => {
      root.render(
        <MiniWindowMarkdown
          text={"这是 **重点**，运行 `pnpm dev`。\n\n```ts\nconst a = 1;\n```\n\n[文档](https://example.com/docs)"}
          streaming={false}
          onOpenExternalUrl={onOpenExternalUrl}
        />,
      );
    });

    expect(container.textContent).toContain("重点");
    expect(container.textContent).toContain("const a = 1;");
    const codeElements = Array.from(container.querySelectorAll("code"));
    expect(codeElements.length).toBeGreaterThanOrEqual(2);
    const inlineEl = codeElements.find((el) => el.textContent === "pnpm dev");
    const blockEl = codeElements.find((el) => el.textContent?.includes("const a = 1;"));
    expect(inlineEl, "inline code 应独立渲染").toBeDefined();
    expect(inlineEl!.className).toContain("rounded-sm");
    expect(blockEl, "围栏代码块应渲染为代码块").toBeDefined();
    // 围栏代码块不能被打上行内样式 rounded-sm
    expect(blockEl!.className).toContain("block");

    const link = container.querySelector("a");
    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe("https://example.com/docs");
    click(link);
    expect(onOpenExternalUrl).toHaveBeenCalledWith("https://example.com/docs");
  });
});

describe("useMiniWindowVoiceInput 免登录门禁（local-sensevoice）", () => {
  function VoiceAvailabilityProbe(props: { isLoggedIn: boolean; onValue: (available: boolean) => void }) {
    const voice = useMiniWindowVoiceInput({
      sessionId: "s1",
      enabled: true,
      isLoggedIn: props.isLoggedIn,
      draft: "",
      onDraftChange: () => {},
    });
    props.onValue(voice.available);
    return <span data-testid="voice-available">{String(voice.available)}</span>;
  }

  it("未登录时 official 禁用麦克风，local-sensevoice 允许启用麦克风", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    mountedRoot = root;
    mountedContainer = container;

    const makeServices = (provider: string) =>
      ({
        voiceInputService: {
          onEvent: () => ({ dispose: () => {} }),
          start: vi.fn(),
          sendAudio: vi.fn(),
          finish: vi.fn(),
          cancel: vi.fn(),
        },
        settingService: {
          get: vi.fn(async () => ({ voiceInputProvider: provider })),
        },
      }) as never;

    let latest = false;
    await act(async () => {
      root.render(
        <ServiceProvider services={makeServices("official")}>
          <VoiceAvailabilityProbe isLoggedIn={false} onValue={(v) => { latest = v; }} />
        </ServiceProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(latest).toBe(false);
    expect(container.querySelector('[data-testid="voice-available"]')?.textContent).toBe("false");

    await act(async () => {
      root.render(
        <ServiceProvider services={makeServices("local-sensevoice")}>
          <VoiceAvailabilityProbe isLoggedIn={false} onValue={(v) => { latest = v; }} />
        </ServiceProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(latest).toBe(true);
    expect(container.querySelector('[data-testid="voice-available"]')?.textContent).toBe("true");
  });
});

describe("ZCodeMiniWindowView 项目显示与模型/思考强度触发器", () => {
  it("顶部栏展示当前会话所属项目名；底部栏渲染模型名与思考强度徽章", async () => {
    const onSelectModel = vi.fn();
    const container = await renderComponent({
      projects: [
        { id: "proj-1", name: "Zeno", primaryRoot: "G:/zeno" },
        { id: "proj-2", name: "Docs", primaryRoot: "G:/docs" },
      ],
      sessions: [
        { id: "s1", title: "修 Bug", projectId: "proj-1", workspacePath: "G:/zeno" },
        { id: "s2", title: "写文档", projectId: "proj-2", workspacePath: "G:/docs" },
      ],
      activeSessionId: "s1",
      modelGroups: [
        {
          providerId: "p1",
          providerName: "Provider One",
          models: [
            {
              modelId: "gpt-6.2-sol",
              displayName: "GPT 6.2 Sol",
              reasoningLevels: ["low", "medium", "high"],
            },
          ],
        },
      ],
      selectedModel: {
        providerId: "p1",
        modelId: "gpt-6.2-sol",
        options: { reasoningLevel: "high" },
      },
      onSelectModel,
      onNewSession: vi.fn(),
    });

    expect(container.querySelector('[data-testid="mini-window-active-project"]')?.textContent).toBe(
      "Zeno",
    );
    expect(container.querySelector('[data-testid="mini-window-model-trigger"]')?.textContent).toContain(
      "GPT 6.2 Sol",
    );
    expect(container.querySelector('[data-testid="mini-window-thought-badge"]')?.textContent).toBe(
      "高",
    );
  });

  it("未传 projects 与 onSelectModel 时不渲染项目前缀和模型选择器，保持旧契约兼容", async () => {
    const container = await renderComponent({});
    expect(container.querySelector('[data-testid="mini-window-active-project"]')).toBeNull();
    expect(container.querySelector('[data-testid="mini-window-model-trigger"]')).toBeNull();
  });

  it("模型切换中禁用触发器，未归类会话显示未归类标识", async () => {
    const container = await renderComponent({
      projects: [{ id: "proj-1", name: "Zeno", primaryRoot: "G:/zeno" }],
      sessions: [{ id: "s1", title: "临时会话", projectId: null, workspacePath: "G:/tmp" }],
      activeSessionId: "s1",
      modelGroups: [],
      selectedModel: null,
      modelSwitching: true,
      onSelectModel: vi.fn(),
    });

    expect(container.querySelector('[data-testid="mini-window-active-project"]')?.textContent).toBe(
      "未归类",
    );
    const trigger = container.querySelector(
      '[data-testid="mini-window-model-trigger"]',
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger!.disabled).toBe(true);
  });
});

describe("ZCodeMiniWindowView 工作态计时、artifact 图片、生图画廊与 Visualize 内联", () => {
  it("streaming 且传入 workingStartedAt 时渲染「工作中 N 秒」指示", async () => {
    const startedAt = Date.now() - 12_000;
    const container = await renderComponent({
      isStreaming: true,
      workingStartedAt: startedAt,
      messages: [
        {
          id: "u1",
          role: "user",
          parts: [{ type: "text", text: "你好" }],
        },
        {
          id: "a1",
          role: "assistant",
          parts: [],
          streaming: true,
        },
      ],
    });
    const indicator = container.querySelector('[data-testid="mini-window-streaming-indicator"]');
    expect(indicator).not.toBeNull();
    expect(indicator!.textContent).toMatch(/工作中\s*1[2-9]\s*秒/);
  });

  it("用户消息 zcode-artifact:// 附件经 readAttachment 异步渲染，拒绝 javascript:/file:// 危险 src", async () => {
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mini-artifact-1");
    URL.revokeObjectURL = vi.fn();
    try {
      const readAttachment = vi.fn(async () => ({
        bytes: new Uint8Array([137, 80, 78, 71]),
        mediaType: "image/png",
      }));
      const container = await renderComponent({
        activeSessionId: "s1",
        readAttachment,
        messages: [
          {
            id: "u-img",
            role: "user",
            parts: [
              {
                type: "image",
                image: {
                  id: "att-1",
                  src: "",
                  artifactRef: "zcode-artifact://s1/art-1",
                  alt: "annotated.png",
                },
              },
              {
                type: "image",
                image: {
                  id: "bad-js",
                  src: "javascript:alert(1)",
                  alt: "bad",
                },
              },
              {
                type: "image",
                image: {
                  id: "bad-file",
                  src: "file:///C:/secret.png",
                  alt: "bad2",
                },
              },
            ],
          },
        ],
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(readAttachment).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "s1", ref: "zcode-artifact://s1/art-1" }),
      );
      const imgs = Array.from(container.querySelectorAll("img"));
      expect(imgs.map((img) => img.getAttribute("src"))).toEqual(["blob:mini-artifact-1"]);
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  it("助手调用 GenerateImage 时渲染紧凑画廊（静态图与 GIF）并调用 imageGenerationService.readImage", async () => {
    const readImage = vi.fn(async ({ variant }: { imageId: string; variant: string }) => ({
      status: "ok",
      dataBase64: "iVBORw0KGgo=",
      mimeType: variant === "original" ? "image/gif" : "image/png",
    }));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    mountedRoot = root;
    mountedContainer = container;
    await act(async () => {
      root.render(
        <ServiceProvider
          services={{ imageGenerationService: { readImage } } as never}
        >
          <ZCodeMiniWindowView
            locale="zh-CN"
            sessions={[{ id: "s1", title: "生图会话", workspacePath: "G:/zeno" }]}
            activeSessionId="s1"
            onSelectSession={() => {}}
            onDismiss={() => {}}
            onSend={() => {}}
            messages={[
              {
                id: "a-gen",
                role: "assistant",
                parts: [
                  {
                    type: "tool",
                    tool: {
                      id: "tool-gen-1",
                      toolName: "GenerateImage",
                      status: "success",
                      imageGen: {
                        tool: "generate",
                        output: {
                          kind: "image_gallery",
                          tool: "generate",
                          ok: true,
                          total: 2,
                          images: [
                            {
                              slot: 0,
                              id: "img-static",
                              status: "succeeded",
                              label: "猫猫",
                              format: "png",
                              mimeType: "image/png",
                              isAnimated: false,
                              frameCount: 1,
                              frameDurationMs: null,
                              width: 512,
                              height: 512,
                              bytes: 1024,
                              aspectRatio: "1:1",
                              prompt: "a cat",
                              revisedPrompt: null,
                              model: "m1",
                              error: null,
                              errorCode: null,
                            },
                            {
                              slot: 1,
                              id: "img-gif",
                              status: "succeeded",
                              label: "动图",
                              format: "gif",
                              mimeType: "image/gif",
                              isAnimated: true,
                              frameCount: 8,
                              frameDurationMs: 120,
                              width: 256,
                              height: 256,
                              bytes: 2048,
                              aspectRatio: "1:1",
                              prompt: "animated cat",
                              revisedPrompt: null,
                              model: "m1",
                              error: null,
                              errorCode: null,
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            ]}
          />
        </ServiceProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="mini-window-generate-image-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mini-window-tool-card"]')).toBeNull();
    expect(readImage).toHaveBeenCalledWith({ imageId: "img-static", variant: "thumb" });
    expect(readImage).toHaveBeenCalledWith({ imageId: "img-gif", variant: "original" });
    expect(container.querySelectorAll("img").length).toBe(2);
  });

  it("助手输出 ::visualize 时渲染内联 GenUi 卡片而不是裸露指令文本", async () => {
    const container = await renderComponent({
      activeSessionId: "s1",
      workspacePath: "G:/zeno",
      messages: [
        {
          id: "a-viz",
          role: "assistant",
          parts: [
            {
              type: "text",
              text: '结果如下：\n\n::visualize{"path":"G:/zeno/.zcode/gen-ui/demo.html","title":"演示图表"}',
            },
          ],
        },
      ],
    });
    expect(container.textContent).not.toContain("::visualize");
    expect(container.querySelector('[data-testid="mini-window-gen-ui-card"]')).not.toBeNull();
  });

  it("Markdown 图片继续拒绝 javascript: 与 file:// 危险协议", async () => {
    const container = await renderComponent({
      activeSessionId: "s1",
      workspacePath: "G:/zeno",
      messages: [
        {
          id: "a-md-img",
          role: "assistant",
          parts: [
            {
              type: "text",
              text: "![bad1](javascript:alert(1)) ![bad2](file:///C:/secret.png)",
            },
          ],
        },
      ],
    });
    expect(container.querySelectorAll("img").length).toBe(0);
  });
});
