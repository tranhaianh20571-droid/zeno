import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PluginLoadOutcome, PluginMetadata } from "@zcode/contracts";
import {
  resolveAntigravityHostCapabilities,
  resolvePluginRuntimeFeatures,
} from "../src/app/plugin-runtime-features.js";
import { resolveBuiltInNodeReplMcpServers } from "../src/app/built-in-node-repl.js";

function plugin(id: string, enabled: boolean, rootPath = "/tmp/plugin"): PluginMetadata {
  const [name = id, marketplace = "test"] = id.split("@");
  return {
    commandRootCount: 0,
    components: [],
    dataPath: "/tmp/plugin-data",
    declaredMcpServerNames: [],
    enabled,
    hookDetails: [],
    id,
    manifestPath: `${rootPath}/.zcode-plugin/plugin.json`,
    marketplace,
    mcpServerNames: [],
    name,
    rootPath,
    skillCount: 0,
    skillRootCount: 0,
    source: "official",
  };
}

function outcome(plugins: PluginMetadata[]): Pick<PluginLoadOutcome, "plugins"> {
  return { plugins };
}

describe("resolvePluginRuntimeFeatures", () => {
  it("enables browser-use without exposing the legacy core node_repl tools", () => {
    expect(
      resolvePluginRuntimeFeatures(outcome([plugin("browser-use@zcode-plugins-official", true)])),
    ).toEqual({
      browserUse: true,
      browserDocumentationRoot: join("/tmp/plugin", "docs"),
    });
  });

  it("exposes only the stateless modern node_repl runtime, served from the host root", () => {
    const enabledServers = resolveBuiltInNodeReplMcpServers({
      pluginOutcome: outcome([
        plugin("node-repl-host@zcode-plugins-official", true, "/tmp/host"),
        plugin("browser-use@zcode-plugins-official", true),
      ]),
      workingDirectory: "/workspace",
    });
    expect(enabledServers.node_repl).toMatchObject({
      command: process.execPath,
      cwd: "/workspace",
      env: { ELECTRON_RUN_AS_NODE: "1", ZCODE_PLUGIN_ROOT: "/tmp/plugin" },
      timeoutMs: 600_000,
      isolation: "workspace",
      protocolVersion: "2026-07-28",
      // 内建来源决定进程意外退出后由 adapter 自动重启（docs/mcp-stateless-node-repl.md）。
      source: { kind: "builtin" },
      type: "stdio",
    });
    // 产物来自宿主自己的 root，不再来自 browser-use 的 root。
    expect(
      enabledServers.node_repl?.type === "stdio"
        ? enabledServers.node_repl.args?.at(-1)
        : undefined,
    ).toBe(join("/tmp/host", "dist", "mcp", "server.js"));
    expect(enabledServers.browser_use).toBeUndefined();
  });

  it("does not register node_repl when the shared host is missing", () => {
    // 宿主缺失只能安全地不注册：没有宿主可跑，绝不回退到某个插件包里的旧产物。
    expect(
      resolveBuiltInNodeReplMcpServers({
        pluginOutcome: outcome([plugin("browser-use@zcode-plugins-official", true)]),
        workingDirectory: "/workspace",
      }),
    ).toEqual({});
  });

  it("ignores the retired computer-use plugin and does not register node_repl without Browser Use", () => {
    // 2026-12-27：旧官方 computer-use 插件退役，node_repl 只由 Browser Use 启用；
    // 即使旧插件缓存仍被启用，也不再注入 ZCODE_CUA_PLUGIN_ROOT 或拉起宿主。
    const servers = resolveBuiltInNodeReplMcpServers({
      pluginOutcome: outcome([
        plugin("node-repl-host@zcode-plugins-official", true, "/tmp/host"),
        plugin("computer-use@zcode-plugins-official", true, "/tmp/cua-plugin"),
      ]),
      workingDirectory: "/workspace",
    });
    expect(servers).toEqual({});
  });

  it("ignores the retired computer-use plugin in runtime features and Antigravity capabilities", () => {
    expect(
      resolvePluginRuntimeFeatures(outcome([plugin("computer-use@zcode-plugins-official", true)])),
    ).toEqual({});
    // 旧 CUA 直通退役：即使旧插件被启用，也不再产出 cuaPluginEnabled/cuaMcpServer。
    expect(
      resolveAntigravityHostCapabilities({
        runtimeFeatures: { browserUse: true },
      }),
    ).toEqual({ browserPluginEnabled: true });
  });

  // 回归：browser-use 关闭后 node_repl 仍然被注册，宿主照样拉起 stdio 子进程，
  // mcp__node_repl__js 等 3 个高权限工具照样进模型工具池（线上日志实证：
  // runtimeFeatureBrowserUse=false 且用户 MCP 配置为 0 时，mcp.startup 仍 serverCount=1 / toolCount=3）。
  // 根因是这里只判断「browser-use 包存在」，漏掉了 plugin.enabled；
  // 而同一份 pluginOutcome 在 resolvePluginRuntimeFeatures 里是判断 enabled 的，两条路径语义分叉。
  it("does not register node_repl when the browser-use plugin is disabled", () => {
    expect(
      resolveBuiltInNodeReplMcpServers({
        pluginOutcome: outcome([
          plugin("node-repl-host@zcode-plugins-official", true, "/tmp/host"),
          plugin("browser-use@zcode-plugins-official", false),
        ]),
        workingDirectory: "/workspace",
      }),
    ).toEqual({});
  });

  it("does not register node_repl when Browser Use is disabled even if the retired CUA plugin is enabled", () => {
    const servers = resolveBuiltInNodeReplMcpServers({
      pluginOutcome: outcome([
        plugin("node-repl-host@zcode-plugins-official", true, "/tmp/host"),
        plugin("browser-use@zcode-plugins-official", false, "/tmp/browser-plugin"),
        plugin("computer-use@zcode-plugins-official", true, "/tmp/cua-plugin"),
      ]),
      workingDirectory: "/workspace",
    });
    expect(servers).toEqual({});
  });

  it("injects only the Browser Use root when both Browser Use and the retired CUA plugin are enabled", () => {
    const servers = resolveBuiltInNodeReplMcpServers({
      pluginOutcome: outcome([
        plugin("node-repl-host@zcode-plugins-official", true, "/tmp/host"),
        plugin("browser-use@zcode-plugins-official", true, "/tmp/browser-plugin"),
        plugin("computer-use@zcode-plugins-official", true, "/tmp/cua-plugin"),
      ]),
      workingDirectory: "/workspace",
    });
    expect(servers.node_repl).toMatchObject({
      env: { ZCODE_PLUGIN_ROOT: "/tmp/browser-plugin" },
      type: "stdio",
    });
    expect(
      servers.node_repl?.type === "stdio" ? servers.node_repl.env?.ZCODE_CUA_PLUGIN_ROOT : undefined,
    ).toBeUndefined();
  });

  it("does not register node_repl when the browser-use plugin is absent", () => {
    expect(
      resolveBuiltInNodeReplMcpServers({
        pluginOutcome: outcome([plugin("browser@third-party", true)]),
        workingDirectory: "/workspace",
      }),
    ).toEqual({});
  });

  it("keeps browser-use disabled for disabled or non-official plugins", () => {
    expect(
      resolvePluginRuntimeFeatures(outcome([plugin("browser-use@zcode-plugins-official", false)])),
    ).toEqual({});
    expect(resolvePluginRuntimeFeatures(outcome([plugin("browser@third-party", true)]))).toEqual(
      {},
    );
  });
});
