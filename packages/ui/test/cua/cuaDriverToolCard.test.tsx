// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ZCodeIntlProvider } from "../../src/i18n/IntlProvider.js";
import {
  CuaToolCallBlock,
  buildCuaSummaryPresentation,
  isCuaToolCall,
} from "../../src/ToolCallBlocks/renderers/cua.js";
import { resolveToolCallRenderer } from "../../src/ToolCallBlocks/resolveRenderer.js";
import { LOCALE_MESSAGES } from "../../src/i18n/localeMessages.js";
import type { ToolCallBlockRenderContext } from "../../src/ToolCallBlocks/shared.js";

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

function createIntl(locale: "zh-CN" | "en-US") {
  const messages = LOCALE_MESSAGES[locale] as Record<string, string>;
  return {
    formatMessage(
      descriptor: { id: string },
      values?: Record<string, string | number>,
    ): string {
      const template = messages[descriptor.id] ?? descriptor.id;
      if (!values) return template;
      return template.replace(/\{(\w+)\}/gu, (_m, key: string) =>
        key in values ? String(values[key]) : `{${key}}`,
      );
    },
  };
}

function makeContext(
  toolName: string,
  input: unknown,
  overrides: Partial<ToolCallBlockRenderContext["toolCallNode"]["toolCall"]> = {},
  ctxOverrides: Partial<ToolCallBlockRenderContext> = {},
): ToolCallBlockRenderContext {
  const toolCall = {
    toolId: `tool-${toolName}`,
    toolName,
    kind: toolName,
    title: toolName,
    status: "completed" as const,
    input,
    output: undefined,
    raw: undefined,
    ...overrides,
  };
  return {
    toolCallNode: {
      id: toolCall.toolId,
      toolCall,
      children: [],
    },
    isRunning: false,
    forceOpen: true,
    ...ctxOverrides,
  } as unknown as ToolCallBlockRenderContext;
}

async function renderCuaCard(
  context: ToolCallBlockRenderContext,
  locale: "zh-CN" | "en-US" = "zh-CN",
): Promise<HTMLDivElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mountedRoot = root;
  mountedContainer = container;
  await act(async () => {
    root.render(
      <ZCodeIntlProvider initialLocale={locale}>
        <CuaToolCallBlock {...context} />
      </ZCodeIntlProvider>,
    );
  });
  return container;
}

describe("cua.tsx Option C 17 工具与 run_steps 卡片投影", () => {
  it("resolveToolCallRenderer 将全部 Option C 工具路由至 CuaToolCallBlock（不退回通用 MCP）", () => {
    for (const name of [
      "mcp__cua_driver__list_apps",
      "mcp__cua_driver__list_windows",
      "mcp__cua_driver__get_window_state",
      "mcp__cua_driver__get_desktop_state",
      "mcp__cua_driver__check_permissions",
      "mcp__cua_driver__clipboard_read",
      "mcp__cua_driver__launch_app",
      "mcp__cua_driver__bring_to_front",
      "mcp__cua_driver__invoke_menu",
      "mcp__cua_driver__click",
      "mcp__cua_driver__hover",
      "mcp__cua_driver__drag",
      "mcp__cua_driver__type_text",
      "mcp__cua_driver__press_key",
      "mcp__cua_driver__set_value",
      "mcp__cua_driver__scroll",
      "mcp__cua_driver__run_steps",
      "mcp__cua__driver_run_steps",
      "mcp_cua_driver_check_permissions",
    ]) {
      const ctx = makeContext(name, {});
      expect(isCuaToolCall(ctx.toolCallNode.toolCall), name).toBe(true);
      expect(resolveToolCallRenderer(ctx), name).toBe(CuaToolCallBlock);
    }
  });

  it("run_steps 完整解析上游三种步骤写法、foreground_fallback 与投递方式（不退化为查看窗口画面）", async () => {
    const ctx = makeContext("mcp__cua_driver__run_steps", {
      pid: 4321,
      window_id: 99,
      foreground_fallback: true,
      steps: [
        { tool: "click", args: { element_token: "s00000001:4", button: "right" } },
        { tool: "type_text", text: "hello world", delivery_mode: "foreground" },
        { press_key: { key: "s", modifiers: ["ctrl"] } },
        { tool: "drag", args: { from_x: 10, from_y: 20, to_x: 300, to_y: 400 } },
      ],
    });
    const summary = buildCuaSummaryPresentation(ctx.toolCallNode.toolCall, createIntl("zh-CN"));
    expect(summary.description).toBe("执行 4 步操作");
    expect(summary.isFailed).toBe(false);

    const container = await renderCuaCard(ctx, "zh-CN");
    const text = container.textContent ?? "";
    expect(text).toContain("执行 4 步操作");
    expect(text).toContain("操作步骤（4）");
    expect(text).toContain("右键点击");
    expect(text).toContain("s00000001:4");
    expect(text).toContain("输入");
    expect(text).toContain("hello world");
    expect(text).toContain("前台");
    expect(text).toContain("快捷键");
    expect(text).toContain("ctrl+s");
    expect(text).toContain("10, 20 → 300, 400");
    expect(text).toContain("前台回退");
    expect(text).not.toContain("查看窗口画面");

    // Antigravity 实机命名变体 mcp__cua__driver_run_steps 保持一致
    const agyCtx = makeContext("mcp__cua__driver_run_steps", {
      steps: [{ tool: "click", args: { count: 2, x: 12, y: 34 } }],
    });
    const agySummary = buildCuaSummaryPresentation(
      agyCtx.toolCallNode.toolCall,
      createIntl("zh-CN"),
    );
    expect(agySummary.description).toBe("执行 1 步操作");
  });

  it("run_steps 空步骤显示通用操作桌面窗口，绝不退化为查看窗口画面", () => {
    const ctx = makeContext("mcp__cua_driver__run_steps", { steps: [] });
    const summary = buildCuaSummaryPresentation(ctx.toolCallNode.toolCall, createIntl("zh-CN"));
    expect(summary.description).toBe("操作桌面窗口");
    expect(summary.description).not.toBe("查看窗口画面");
  });

  it("17 个 Option C 单步工具与 Packed 工具展示专属文案、参数、计数与截图预览", async () => {
    const intl = createIntl("zh-CN");

    expect(
      buildCuaSummaryPresentation(
        makeContext("mcp__cua_driver__check_permissions", {}).toolCallNode.toolCall,
        intl,
      ).description,
    ).toBe("检查桌面控制权限");

    expect(
      buildCuaSummaryPresentation(
        makeContext("mcp__cua_driver__bring_to_front", { pid: 1234 }).toolCallNode.toolCall,
        intl,
      ),
    ).toMatchObject({ description: "切换窗口到前台", title: "电脑控制 切换窗口到前台" });

    expect(
      buildCuaSummaryPresentation(
        makeContext("mcp__cua_driver__launch_app", { name: "Notepad" }).toolCallNode.toolCall,
        intl,
      ).description,
    ).toBe("启动 Notepad");

    const menuContainer = await renderCuaCard(
      makeContext("mcp__cua_driver__invoke_menu", {
        pid: 1234,
        window_id: 1,
        path: ["File", "Save As..."],
      }),
      "zh-CN",
    );
    expect(menuContainer.textContent).toContain("File → Save As...");

    const keySummary = buildCuaSummaryPresentation(
      makeContext("mcp__cua_driver__press_key", {
        key: "s",
        modifiers: ["ctrl", "shift"],
      }).toolCallNode.toolCall,
      intl,
    );
    expect(keySummary.description).toBe("按下");

    const clickContainer = await renderCuaCard(
      makeContext("mcp__cua_driver__click", {
        element_token: "s0000000a:7",
        count: 2,
      }),
      "zh-CN",
    );
    expect(clickContainer.textContent).toContain("双击");
    expect(clickContainer.textContent).toContain("s0000000a:7");

    const listAppsContainer = await renderCuaCard(
      makeContext(
        "mcp__cua_driver__list_apps",
        {},
        { output: JSON.stringify({ apps: [{ name: "Notepad" }, { name: "Calc" }] }) },
      ),
      "zh-CN",
    );
    expect(listAppsContainer.textContent).toContain("找到 2 个运行中的应用");

    const listWinContainer = await renderCuaCard(
      makeContext(
        "mcp__cua_driver__list_windows",
        { app: "Notepad" },
        { output: JSON.stringify({ windows: [{ title: "Untitled" }] }) },
      ),
      "zh-CN",
    );
    expect(listWinContainer.textContent).toContain("找到 1 个窗口");

    const windowStateContainer = await renderCuaCard(
      makeContext(
        "mcp__cua_driver__get_window_state",
        { pid: 100, window_id: 2, query: "Save" },
        {
          output: {
            content: [
              { type: "text", text: "window state ok" },
              { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
            ],
          },
        },
      ),
      "zh-CN",
    );
    expect(windowStateContainer.textContent).toContain("截图预览");
    expect(windowStateContainer.textContent).toContain("Save");

    // Packed 兼容：computer.actions
    const packedSummary = buildCuaSummaryPresentation(
      makeContext("mcp__cua_driver__computer", {
        actions: [{ click: { x: 10, y: 20 } }, { type: "abc" }],
      }).toolCallNode.toolCall,
      intl,
    );
    expect(packedSummary.description).toBe("执行 2 步操作");
  });

  it("单步工具返回 CUA_DISABLED 时显示未启用引导，且正常应用名含 CUA_DISABLED 不误判", async () => {
    const intl = createIntl("zh-CN");
    const disabledPayload = {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: "CUA_DISABLED",
            code: "CUA_DISABLED",
            message: "Computer Use is disabled.",
          }),
        },
      ],
    };

    for (const toolName of [
      "mcp__cua_driver__list_apps",
      "mcp__cua_driver__click",
      "mcp__cua_driver__run_steps",
    ]) {
      const ctx = makeContext(toolName, {}, { output: disabledPayload });
      const summary = buildCuaSummaryPresentation(ctx.toolCallNode.toolCall, intl);
      expect(summary.isFailed, toolName).toBe(true);
      expect(summary.failureText, toolName).toBe("电脑控制未启用或驱动未就绪");
    }

    const disabledCard = await renderCuaCard(
      makeContext("mcp__cua_driver__list_apps", {}, { output: disabledPayload }),
      "zh-CN",
    );
    expect(disabledCard.textContent).toContain("电脑控制未启用或驱动未就绪");

    // 正常成功结果中标题恰巧包含 "CUA_DISABLED" 字样，不得误报为未启用。
    const benignCtx = makeContext(
      "mcp__cua_driver__list_apps",
      {},
      {
        status: "completed",
        output: JSON.stringify({ apps: [{ name: "CUA_DISABLED Demo" }] }),
      },
    );
    const benignSummary = buildCuaSummaryPresentation(benignCtx.toolCallNode.toolCall, intl);
    expect(benignSummary.isFailed).toBe(false);
    expect(benignSummary.failureText).toBeUndefined();
  });

  it("2b 紧凑门面：apps 全部动作、computer scope:desktop 与 scroll_until 步骤徽章/多块回执摘要", async () => {
    const intl = createIntl("zh-CN");

    expect(
      buildCuaSummaryPresentation(
        makeContext("mcp__cua_driver__apps", { action: "launch", name: "Calculator" }).toolCallNode.toolCall,
        intl,
      ).description,
    ).toBe("启动 Calculator");
    expect(
      buildCuaSummaryPresentation(
        makeContext("mcp__cua_driver__apps", { action: "focus", pid: 42 }).toolCallNode.toolCall,
        intl,
      ).description,
    ).toBe("切换到 PID 42");
    expect(
      buildCuaSummaryPresentation(
        makeContext("mcp__cua_driver__apps", {
          action: "set_frame",
          pid: 42,
          window_id: 9,
          x: 0,
          y: 0,
          width: 1200,
          height: 800,
        }).toolCallNode.toolCall,
        intl,
      ).description,
    ).toBe("调整窗口 PID 42");
    expect(
      buildCuaSummaryPresentation(
        makeContext("mcp__cua_driver__apps", { action: "permissions" }).toolCallNode.toolCall,
        intl,
      ).description,
    ).toBe("检查桌面控制权限");
    expect(
      buildCuaSummaryPresentation(
        makeContext("mcp__cua_driver__apps", { action: "clipboard_read" }).toolCallNode.toolCall,
        intl,
      ).description,
    ).toBe("读取剪贴板");
    expect(
      buildCuaSummaryPresentation(
        makeContext("mcp__cua_driver__apps", { action: "clipboard_write", text: "hello" }).toolCallNode.toolCall,
        intl,
      ).description,
    ).toBe("写入剪贴板");

    expect(
      buildCuaSummaryPresentation(
        makeContext("mcp__cua_driver__computer", { scope: "desktop" }).toolCallNode.toolCall,
        intl,
      ).description,
    ).toBe("查看桌面画面");

    const scrollCard = await renderCuaCard(
      makeContext(
        "mcp__cua_driver__computer",
        {
          pid: 100,
          window_id: 2,
          steps: [
            { tool: "invoke_menu", menu_path: ["View", "List"] },
            { tool: "scroll_until", query: "Export PDF", direction: "down", max_pages: 8 },
          ],
        },
        {
          output: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  scroll_until: {
                    found: true,
                    query: "Export PDF",
                    direction: "down",
                    pages_scrolled: 3,
                    stop_reason: "matched",
                  },
                }),
              },
              { type: "text", text: "window state markdown" },
              { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
            ],
          },
        },
      ),
      "zh-CN",
    );
    const text = scrollCard.textContent ?? "";
    expect(text).toContain("执行 2 步操作");
    expect(text).toContain("View → List");
    expect(text).toContain("翻页查找");
    expect(text).toContain("down · Export PDF");
    expect(text).toContain("翻页 3 次后找到「Export PDF」");
    expect(text).toContain("截图预览");
  });
});
