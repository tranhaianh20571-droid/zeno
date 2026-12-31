import { describe, expect, it, vi } from "vitest";
import { SUPPORTED_LOCALES } from "@zcode/shared";
import {
  DEFAULT_MINI_WINDOW_LABELS,
  MINI_WINDOW_BUILTIN_LABELS,
  resolveMiniWindowLabels,
} from "../../src/mini-window/labels.js";
import {
  canSubmitMiniWindowDraft,
  isMiniWindowComposerSubmitKey,
  isSafeMiniWindowImageSrc,
} from "../../src/mini-window/formatters.js";
import {
  buildMiniWindowSessionView,
  filterMiniWindowSessions,
} from "../../src/mini-window/sessionFilter.js";
import {
  buildMiniWindowModelGroups,
  filterMiniWindowModelGroups,
  formatMiniWindowModelTriggerLabel,
  resolveMiniWindowModelSelection,
} from "../../src/mini-window/modelHelpers.js";
import { segmentMiniWindowMessageParts } from "../../src/mini-window/miniWindowContentModel.js";
import {
  MINI_WINDOW_RESIZE_DIRECTIONS,
  resizeMiniWindowRect,
} from "../../src/mini-window/resizeMath.js";
import { createMiniWindowPlatform } from "../../src/mini-window/miniPlatform.js";

describe("小浮窗 labels 与 10 套语言包支持", () => {
  it("全部 10 个 SUPPORTED_LOCALES 都能解析出完整无 undefined 的 labels，且内置字典零漏键零空串", () => {
    expect(SUPPORTED_LOCALES).toHaveLength(10);
    const expectedKeys = Object.keys(DEFAULT_MINI_WINDOW_LABELS) as Array<
      keyof typeof DEFAULT_MINI_WINDOW_LABELS
    >;
    for (const locale of SUPPORTED_LOCALES) {
      const builtin = MINI_WINDOW_BUILTIN_LABELS[locale];
      const labels = resolveMiniWindowLabels(locale);
      for (const key of expectedKeys) {
        expect(
          Object.prototype.hasOwnProperty.call(builtin, key),
          `builtin ${locale}.${String(key)}`,
        ).toBe(true);
        const value = labels[key];
        expect(value, `${locale}.${String(key)}`).toBeDefined();
        if (typeof value === "string") {
          expect(value.trim().length, `non-empty ${locale}.${String(key)}`).toBeGreaterThan(0);
        }
      }
      expect(labels.cuaPauseLabel.length).toBeGreaterThan(0);
      expect(labels.cuaResumeLabel.length).toBeGreaterThan(0);
      expect(labels.cuaInkCorrectionLabel.length).toBeGreaterThan(0);
      expect(labels.cuaStopTaskLabel.length).toBeGreaterThan(0);
      expect(labels.resizeHandleLabel("se")).toContain("SE");
      expect(labels.composerInkShortcutTitle).toContain("Alt+D");
    }
    expect(resolveMiniWindowLabels("zh-CN").copyImageLabel).toBe("图片");
    // 非英文语言不再直接回退英文默认值（专有名词如 "ZCode Mini" / "Desktop" 除外）
    for (const locale of SUPPORTED_LOCALES.filter((item) => item !== "en-US")) {
      const labels = resolveMiniWindowLabels(locale);
      expect(labels.thinkingLabel, `${locale}.thinkingLabel`).not.toBe(
        DEFAULT_MINI_WINDOW_LABELS.thinkingLabel,
      );
      expect(labels.connectionBannerLabel, `${locale}.connectionBannerLabel`).not.toBe(
        DEFAULT_MINI_WINDOW_LABELS.connectionBannerLabel,
      );
      expect(labels.voiceUnavailableHint, `${locale}.voiceUnavailableHint`).not.toBe(
        DEFAULT_MINI_WINDOW_LABELS.voiceUnavailableHint,
      );
    }
  });

  it("中文标签包含任务条与精简栏核心文案；overrides 的 undefined 不会覆盖有效值", () => {
    const zh = resolveMiniWindowLabels("zh-CN");
    expect(zh.expandToMainLabel).toBe("在主窗口展开");
    expect(zh.cuaInkCorrectionLabel).toBe("画笔纠偏");
    expect(zh.cuaPauseLabel).toBe("暂停");
    expect(zh.cuaResumeLabel).toBe("继续");
    expect(zh.composerInkShortcutTitle).toContain("Alt+D");

    const overridden = resolveMiniWindowLabels("zh-CN", {
      dismissLabel: undefined,
      sendLabel: "发送!",
    });
    expect(overridden.dismissLabel).toBe(zh.dismissLabel);
    expect(overridden.sendLabel).toBe("发送!");
  });
});

describe("小浮窗纯状态与交互规则", () => {
  it("输入框发送键判定：Enter 发送、Shift+Enter 换行、中文输入法组词 Enter 不发送、空草稿不发送", () => {
    expect(canSubmitMiniWindowDraft("  hello  ")).toBe(true);
    expect(canSubmitMiniWindowDraft("   ")).toBe(false);
    expect(canSubmitMiniWindowDraft("hello", true)).toBe(false);

    expect(isMiniWindowComposerSubmitKey({ key: "Enter" })).toBe(true);
    expect(isMiniWindowComposerSubmitKey({ key: "Enter", shiftKey: true })).toBe(false);
    expect(isMiniWindowComposerSubmitKey({ key: "Enter", isComposing: true })).toBe(false);
    expect(isMiniWindowComposerSubmitKey({ key: "Enter", keyCode: 229 })).toBe(false);
    expect(isMiniWindowComposerSubmitKey({ key: "a" })).toBe(false);
  });

  it("图片 src 安全过滤拒绝 javascript: / file: / 非图片 data:", () => {
    expect(isSafeMiniWindowImageSrc("data:image/png;base64,AAAA")).toBe(true);
    expect(isSafeMiniWindowImageSrc("https://example.com/a.png")).toBe(true);
    expect(isSafeMiniWindowImageSrc("blob:https://app/uuid")).toBe(true);
    expect(isSafeMiniWindowImageSrc("zcode-media://local/a.png")).toBe(true);
    expect(isSafeMiniWindowImageSrc("javascript:alert(1)")).toBe(false);
    expect(isSafeMiniWindowImageSrc("file:///C:/secret.png")).toBe(false);
    expect(isSafeMiniWindowImageSrc("data:text/html;base64,PHNjcmlwdD4=")).toBe(false);
  });

  it("会话过滤：按标题/路径匹配、去重、限流", () => {
    const options = [
      { id: "1", title: "修复登录 Bug", workspacePath: "C:/repo-a" },
      { id: "1", title: "重复项", workspacePath: "C:/repo-a" },
      { id: "2", title: "Write docs", workspacePath: "D:/docs" },
    ];
    expect(filterMiniWindowSessions(options, "")).toHaveLength(2);
    expect(filterMiniWindowSessions(options, "登录").map((s) => s.id)).toEqual(["1"]);
    expect(filterMiniWindowSessions(options, "docs").map((s) => s.id)).toEqual(["2"]);
  });

  it("消息分段：相邻文本合并、相邻图片成组、工具卡独立、非法图片剔除", () => {
    const segments = segmentMiniWindowMessageParts({
      id: "m1",
      role: "assistant",
      parts: [
        { type: "text", text: "第一段" },
        { type: "text", text: "第二段" },
        { type: "image", image: { id: "i1", src: "data:image/png;base64,AA" } },
        { type: "image", image: { id: "i2", src: "javascript:alert(1)" } },
        { type: "image", image: { id: "i3", src: "data:image/png;base64,BB" } },
        {
          type: "tool",
          tool: { id: "tool1", toolName: "CuaTask", status: "running", summary: "点击确定" },
        },
      ],
    });
    expect(segments).toHaveLength(3);
    expect(segments[0]).toMatchObject({ kind: "text", text: "第一段\n\n第二段" });
    expect(segments[1]).toMatchObject({ kind: "images" });
    if (segments[1]?.kind === "images") {
      expect(segments[1].images.map((i) => i.id)).toEqual(["i1", "i3"]);
    }
    expect(segments[2]).toMatchObject({ kind: "tool" });
  });
});

describe("8 方向缩放纯函数", () => {
  const start = { x: 100, y: 100, width: 400, height: 500 };

  it("8 个方向都有定义且对侧锚点固定", () => {
    expect(MINI_WINDOW_RESIZE_DIRECTIONS).toHaveLength(8);
    for (const dir of MINI_WINDOW_RESIZE_DIRECTIONS) {
      const next = resizeMiniWindowRect(start, dir, { dx: 30, dy: -40 });
      if (!dir.includes("w")) expect(next.x).toBe(start.x);
      if (!dir.includes("n")) expect(next.y).toBe(start.y);
      if (!dir.includes("e")) expect(next.x + next.width).toBe(start.x + start.width);
      if (!dir.includes("s")) expect(next.y + next.height).toBe(start.y + start.height);
      expect(next.width).toBeGreaterThanOrEqual(240);
      expect(next.height).toBeGreaterThanOrEqual(240);
    }
  });

  it("向外放大与向内缩小时均满足最小宽高，且提供 workArea 时不越界", () => {
    // 向东放大 500px
    const expanded = resizeMiniWindowRect(start, "e", { dx: 500, dy: 0 });
    expect(expanded.width).toBe(900);

    // 向西缩到极小，对侧右边缘不动，宽度收至 240（CUA_MINI_WINDOW_MIN_WIDTH）
    const shrunk = resizeMiniWindowRect(start, "w", { dx: 900, dy: 0 });
    expect(shrunk.width).toBe(240);
    expect(shrunk.x + shrunk.width).toBe(500);

    // 工作区限制：x∈[0,1920], y∈[0,1040]
    const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
    const clamped = resizeMiniWindowRect(start, "ne", { dx: 5000, dy: -5000 }, undefined, workArea);
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(1920);
    expect(clamped.y).toBeGreaterThanOrEqual(0);
    expect(clamped.width).toBeGreaterThanOrEqual(240);
    expect(clamped.height).toBeGreaterThanOrEqual(240);
  });
});

describe("createMiniWindowPlatform 平台适配器", () => {
  it("通过注入的 MiniWindowIpcBridge 调用小浮窗动作、画笔与外链打开，不触碰 window.zcode", async () => {
    const bridge = {
      setMiniWindowPinned: vi.fn(async () => {}),
      expandMiniWindowToMain: vi.fn(async () => {}),
      toggleMiniWindow: vi.fn(async () => {}),
      openScreenInkOverlay: vi.fn(
        async (
          options?: import("@zcode/shared").OpenScreenInkOverlayOptions,
        ): Promise<import("@zcode/shared").OpenScreenInkOverlayResult> => ({
          opened: true,
          entrySource: options?.source ?? "alt-d",
        }),
      ),
      openExternal: vi.fn(),
    };
    const baseOpenExternal = vi.fn();
    const base = {
      openExternal: baseOpenExternal,
      getDeviceId: () => "device-1",
      onSettingsChanged: vi.fn(() => () => {}),
    } as never;

    const platform = createMiniWindowPlatform({ base, bridge });
    await platform.setMiniWindowPinned(false);
    await platform.expandMiniWindowToMain({ sessionId: "s-1" });
    await platform.toggleMiniWindow();
    await platform.openScreenInkOverlay({ source: "correction-bar", cuaTaskId: "t-1" });
    platform.openExternal("https://example.com");

    expect(bridge.setMiniWindowPinned).toHaveBeenCalledWith(false);
    expect(bridge.expandMiniWindowToMain).toHaveBeenCalledWith({ sessionId: "s-1" });
    expect(bridge.toggleMiniWindow).toHaveBeenCalledOnce();
    expect(bridge.openScreenInkOverlay).toHaveBeenCalledWith({
      source: "correction-bar",
      cuaTaskId: "t-1",
    });
    expect(bridge.openExternal).toHaveBeenCalledWith("https://example.com");
    expect(baseOpenExternal).not.toHaveBeenCalled();
    expect(platform.getDeviceId()).toBe("device-1");
  });

  it("转发 expand workspace 信息与 onMiniWindowSelectSession 订阅，返回 disposer", async () => {
    let emitSession: ((payload: { sessionId: string; workspacePath?: string }) => void) | null =
      null;
    const dispose = vi.fn();
    const bridge = {
      setMiniWindowPinned: vi.fn(async () => {}),
      expandMiniWindowToMain: vi.fn(async () => {}),
      toggleMiniWindow: vi.fn(async () => {}),
      onMiniWindowSelectSession: vi.fn(
        (handler: (payload: { sessionId: string; workspacePath?: string }) => void) => {
          emitSession = handler;
          return dispose;
        },
      ),
      openExternal: vi.fn(),
    };
    const base = { openExternal: vi.fn(), getDeviceId: () => "device-2" } as never;
    const platform = createMiniWindowPlatform({ base, bridge });

    await platform.expandMiniWindowToMain({
      sessionId: "s-2",
      workspacePath: "C:/proj",
      workspaceIdentity: "id-2",
    });
    expect(bridge.expandMiniWindowToMain).toHaveBeenCalledWith({
      sessionId: "s-2",
      workspacePath: "C:/proj",
      workspaceIdentity: "id-2",
    });

    const received: Array<{ sessionId: string; workspacePath?: string }> = [];
    const unsubscribe = platform.onMiniWindowSelectSession((payload) => received.push(payload));
    expect(bridge.onMiniWindowSelectSession).toHaveBeenCalledOnce();
    emitSession?.({ sessionId: "s-3", workspacePath: "C:/p2" });
    expect(received).toEqual([{ sessionId: "s-3", workspacePath: "C:/p2" }]);
    unsubscribe();
    expect(dispose).toHaveBeenCalledOnce();
  });
});

describe("模型/思考强度纯函数与项目筛选", () => {
  it("按项目筛选会话：all / ungrouped / 具体 projectId", () => {
    const sessions = [
      { id: "s1", title: "A", projectId: "p1", workspacePath: "C:/p1" },
      { id: "s2", title: "B", projectId: "p2", workspacePath: "C:/p2" },
      { id: "s3", title: "C", projectId: null, workspacePath: "C:/tmp" },
    ];
    expect(filterMiniWindowSessions(sessions, "", 50, "all").map((s) => s.id)).toEqual([
      "s1",
      "s2",
      "s3",
    ]);
    expect(filterMiniWindowSessions(sessions, "", 50, "ungrouped").map((s) => s.id)).toEqual([
      "s3",
    ]);
    expect(filterMiniWindowSessions(sessions, "", 50, "p1").map((s) => s.id)).toEqual(["s1"]);
  });

  it("buildMiniWindowSessionView 支持按项目 / 按分组 / 最近更新 / 按未读四种视图", () => {
    const projects = [
      { id: "p1", name: "Zeno" },
      { id: "p2", name: "EmptyProj" },
    ];
    const taskGroups = [{ id: "g1", title: "日常" }];
    const sessions = [
      { id: "s1", title: "旧任务", projectId: "p1", groupId: "g1", updatedAt: 10 },
      { id: "s2", title: "新未读", projectId: null, groupId: null, updatedAt: 30, unreadAt: 50 },
      { id: "s3", title: "中任务", projectId: "p1", groupId: null, updatedAt: 20, unreadAt: 40 },
    ];

    const byProject = buildMiniWindowSessionView({
      sessions,
      projects,
      taskGroups,
      query: "",
      viewMode: "project",
      unassignedProjectLabel: "未归类",
      ungroupedGroupLabel: "未分组",
    });
    expect(byProject.sections.map((s) => s.title)).toEqual(["Zeno", "EmptyProj", "未归类"]);
    expect(byProject.sections[0]?.sessions.map((s) => s.id)).toEqual(["s3", "s1"]);

    const byGroup = buildMiniWindowSessionView({
      sessions,
      projects,
      taskGroups,
      query: "",
      viewMode: "group",
      unassignedProjectLabel: "未归类",
      ungroupedGroupLabel: "未分组",
    });
    expect(byGroup.sections.map((s) => s.title)).toEqual(["日常", "未分组"]);
    expect(byGroup.sections[0]?.sessions.map((s) => s.id)).toEqual(["s1"]);

    const recent = buildMiniWindowSessionView({
      sessions,
      projects,
      taskGroups,
      query: "",
      viewMode: "recent",
      unassignedProjectLabel: "未归类",
      ungroupedGroupLabel: "未分组",
    });
    expect(recent.flatSessions.map((s) => s.id)).toEqual(["s2", "s3", "s1"]);

    const unread = buildMiniWindowSessionView({
      sessions,
      projects,
      taskGroups,
      query: "",
      viewMode: "unread",
      unassignedProjectLabel: "未归类",
      ungroupedGroupLabel: "未分组",
    });
    expect(unread.flatSessions.map((s) => s.id)).toEqual(["s2", "s3"]);
  });

  it("build/filter/resolve 模型分组与思考强度兼容策略", () => {
    const groups = buildMiniWindowModelGroups([
      {
        providerId: "p1",
        providerName: { "zh-CN": "Provider 一" },
        models: [
          {
            modelId: "m-think",
            config: {
              displayName: "Think Model",
              optionSpecs: { reasoningLevel: { values: ["low", "medium", "high"] } },
            },
          },
          {
            modelId: "m-plain",
            config: { displayName: "Plain Model" },
          },
        ],
      },
      {
        providerId: "p2",
        providerName: "OpenAI",
        models: [
          {
            modelId: "m-limited",
            config: {
              optionSpecs: { reasoningLevel: { values: ["minimal", "high"] } },
            },
          },
        ],
      },
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0]?.providerName).toBe("Provider 一");
    expect(
      filterMiniWindowModelGroups(groups, "plain").flatMap((g) => g.models.map((m) => m.modelId)),
    ).toEqual(["m-plain"]);

    // 目标模型支持原档位 → 保留 high
    expect(
      resolveMiniWindowModelSelection(
        groups,
        { providerId: "p1", modelId: "m-think", options: { reasoningLevel: "high" } },
        "p2",
        "m-limited",
      ),
    ).toEqual({
      providerId: "p2",
      modelId: "m-limited",
      options: { reasoningLevel: "high" },
    });

    // 目标模型不支持原档位 medium → 回落首个声明档位 minimal
    expect(
      resolveMiniWindowModelSelection(
        groups,
        { providerId: "p1", modelId: "m-think", options: { reasoningLevel: "medium" } },
        "p2",
        "m-limited",
      ),
    ).toEqual({
      providerId: "p2",
      modelId: "m-limited",
      options: { reasoningLevel: "minimal" },
    });

    // 目标模型无思考档位 → 省略 options
    expect(
      resolveMiniWindowModelSelection(
        groups,
        { providerId: "p1", modelId: "m-think", options: { reasoningLevel: "high" } },
        "p1",
        "m-plain",
      ),
    ).toEqual({ providerId: "p1", modelId: "m-plain" });

    expect(
      formatMiniWindowModelTriggerLabel(
        { providerId: "p1", modelId: "m-think", options: { reasoningLevel: "high" } },
        groups,
        "模型",
        (lvl) => `lvl:${lvl}`,
      ),
    ).toEqual({ modelLabel: "Think Model", thoughtLabel: "lvl:high" });
  });

  it("workingForLabel 在全部 10 套内置 locale 下均可正常格式化", async () => {
    const { MINI_WINDOW_BUILTIN_LABELS } = await import("../../src/mini-window/labels.js");
    for (const [locale, dict] of Object.entries(MINI_WINDOW_BUILTIN_LABELS)) {
      const rendered = dict.workingForLabel(12);
      expect(rendered, locale).toContain("12");
      expect(rendered.length, locale).toBeGreaterThan(2);
    }
  });
});
