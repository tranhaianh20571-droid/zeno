import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS,
  OFFICIAL_PLUGIN_DEFINITIONS,
  resolveOfficialPluginNameByHostMcpServerName,
} from "../src/app/official-plugin-definitions.js";
import { readOfficialCuaAction } from "../src/zcode-protocol-v4/cua-app-snapshot.js";

const CUA_PLUGIN_ROOT = resolve(import.meta.dirname, "../../zcode-cua-plugin");

async function readCuaPluginFile(relativePath: string): Promise<string> {
  return await readFile(resolve(CUA_PLUGIN_ROOT, relativePath), "utf8");
}

describe("legacy computer-use plugin retirement (Spec §2.1)", () => {
  it("removes computer-use from official definitions, default-enabled ids and node_repl ownership", () => {
    expect(OFFICIAL_PLUGIN_DEFINITIONS.some(({ name }) => name === "computer-use")).toBe(false);
    expect(DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS.has("computer-use@zcode-plugins-official")).toBe(
      false,
    );
    // node_repl 仍归 Browser Use 插件所有，不再指向旧 computer-use 插件。
    expect(resolveOfficialPluginNameByHostMcpServerName("node_repl")).toBe("browser-use");
  });

  it("keeps zcode-cua-plugin only as deprecated compatibility without model-visible skill/docs guidance", async () => {
    const manifest = JSON.parse(await readCuaPluginFile(".zcode-plugin/plugin.json")) as Record<
      string,
      unknown
    >;
    expect(manifest.name).toBe("computer-use");
    // manifest 不再声明 skills，新会话不会发现旧 computer-use 技能。
    expect(manifest.skills).toBeUndefined();

    const legacyGuidance =
      /Main agent only|Never delegate Computer Use to a subagent|mcp__node_repl__js|setupComputerUseRuntime|agent\.computerUse|ZCODE_CUA_PLUGIN_ROOT/u;
    for (const relativePath of ["docs/computer-use.md", "skills/computer-use/SKILL.md"]) {
      const content = await readCuaPluginFile(relativePath);
      // 旧 skill/文档路径仍需存在（remote asset 清单兼容），但只剩退役提示，不含旧引导。
      expect(content).toContain("deprecated");
      expect(content).not.toMatch(legacyGuidance);
    }
  });

  it("keeps legacy mcp__computer-use__* and mcp__plugin_zcode-cua_computer-use__* replay compatibility", () => {
    expect(readOfficialCuaAction("mcp__computer-use__list_apps")).toBe("list_apps");
    expect(readOfficialCuaAction("mcp__computer-use__left_click")).toBe("left_click");
    expect(readOfficialCuaAction("mcp__plugin_zcode-cua_computer-use__list_apps")).toBe(
      "list_apps",
    );
    expect(readOfficialCuaAction("mcp__plugin_zcode-cua_computer-use__key")).toBe("key");
    // 新原生/zcode-host 工具不属于旧前缀回放，走新的 CUA display metadata。
    expect(readOfficialCuaAction("CuaTask")).toBeNull();
    expect(readOfficialCuaAction("mcp__zcode-host__zcode_cua_task")).toBeNull();
  });
});
