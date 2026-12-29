// 受管 Capability Manifest v3 与桌面工具白名单（纯 MIT cua-driver v0.88.0 实机校准，详见 docs/specs/cua-trycua-driver-mcp.md §2.1–2.2）：
// 1. 唯一工具名真相源来自 `@zcode/shared` 的 `CUA_DRIVER_ALLOWED_TOOL_NAMES`（22 项：19 核心桌面工具 + 2 光标工具 + 内部 `end_session`），
//    彻底排除 `browser*`、`kill_app`、`parse_visual_regions`、录制、配置与诊断工具。
// 2. 实机验证：standard 模式下若同时注入仅含 `allow.tools` 的 `CUA_DRIVER_CAPABILITY_MANIFEST_FILE`，`apps` / `list_windows` 会被误拦；
//    因此在 standard 模式下仅传 `CUA_DRIVER_POLICY_FILE=policy.yaml` 并剥离 `CUA_DRIVER_CAPABILITY_MANIFEST_FILE` / `APPROVED`；
//    `buildCuaCapabilityManifestV3()` 保留供未来 bounded 模式使用。
// 3. `CUA_DRIVER_EMBEDDED` / `CUA_DRIVER_MCP_ENVELOPES` 统一剥离，由 `CuaMcpBridge` 2b 紧凑门面仅暴露 `apps` + `computer`。

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CUA_DRIVER_ALLOWED_TOOL_NAMES } from "@zcode/shared";

export const CUA_CAPABILITY_MANIFEST_VERSION = 3 as const;
export const CUA_CAPABILITY_MANIFEST_FILE_NAME = "capabilities.yaml";
export const CUA_DESKTOP_POLICY_FILE_NAME = "policy.yaml";
export const CUA_TOOLS_SCHEMA_CACHE_FILE_NAME = "tools-schema-cache.json";
export const CUA_INSTALLED_MANIFEST_FILE_NAME = "installed.json";

/**
 * 写入 `policy.yaml`（及 `capabilities.yaml`）的 22 项桌面白名单（直接复用 `@zcode/shared` 单一真相源）：
 * 19 个核心桌面业务工具 + `set_agent_cursor` / `get_agent_cursor_state` + 内部 `end_session`（供 v0.88.0 断连释放会话与按住态，不暴露给模型）。
 */
export const CUA_DESKTOP_ALLOWED_TOOLS: readonly string[] = CUA_DRIVER_ALLOWED_TOOL_NAMES;

export const CUA_DESKTOP_TOOL_ALLOWLIST_SET: ReadonlySet<string> = new Set(CUA_DESKTOP_ALLOWED_TOOLS);

export const CUA_FORBIDDEN_BROWSER_TOOL_NAMES: readonly string[] = [
  "browser",
  "browser_prepare",
  "browser_cdp",
  "get_browser_state",
];

export const CUA_FORBIDDEN_PERCEPTION_TOOL_NAMES: readonly string[] = [
  "parse_visual_regions",
];

export interface CuaDriverManagedPaths {
  readonly toolRootDir: string;
  readonly installedManifestPath: string;
  readonly manifestPath: string;
  readonly policyPath: string;
  readonly schemaCachePath: string;
}

/** `{dataBaseDir}/.zcode/tools/cua-driver/` 下全部受管配置文件路径（唯一路径规则来源）。 */
export function resolveCuaDriverManagedPaths(dataBaseDir: string): CuaDriverManagedPaths {
  const toolRootDir = join(dataBaseDir, ".zcode", "tools", "cua-driver");
  return {
    toolRootDir,
    installedManifestPath: join(toolRootDir, CUA_INSTALLED_MANIFEST_FILE_NAME),
    manifestPath: join(toolRootDir, CUA_CAPABILITY_MANIFEST_FILE_NAME),
    policyPath: join(toolRootDir, CUA_DESKTOP_POLICY_FILE_NAME),
    schemaCachePath: join(toolRootDir, CUA_TOOLS_SCHEMA_CACHE_FILE_NAME),
  };
}

/** 生成上游 Capability Manifest v3：省略 mode/ask/lifetime（standard 模式均非必填），allow.tools 非空。 */
export function buildCuaCapabilityManifestV3(): string {
  const lines = [
    `# Managed by ZCode — Capability Manifest v${CUA_CAPABILITY_MANIFEST_VERSION} (standard permission ceiling).`,
    `version: ${CUA_CAPABILITY_MANIFEST_VERSION}`,
    "allow:",
    "  tools:",
    ...CUA_DESKTOP_ALLOWED_TOOLS.map((tool) => `    - ${tool}`),
    "",
  ];
  return lines.join("\n");
}

/**
 * 生成桌面白名单 `CUA_DRIVER_POLICY_FILE` YAML：
 * 仅放行 22 项桌面白名单（`CUA_DRIVER_ALLOWED_TOOL_NAMES`），默认拒绝其余全部工具（含 browser*、kill_app 与 parse_visual_regions）。
 */
export function buildCuaDesktopPolicyYaml(): string {
  const lines = [
    "# Managed by ZCode — desktop-only allowlist; browser and AGPL perception stay unlisted and denied.",
    "allow:",
    "  tools:",
    ...CUA_DESKTOP_ALLOWED_TOOLS.map((tool) => `    - ${tool}`),
    "",
  ];
  return lines.join("\n");
}

/** `manifestHash` 同时绑定 Capability Manifest v3 与 policy.yaml 内容，任一变更都会触发缓存重探。 */
export function computeCuaCapabilityManifestHash(
  manifestContent: string,
  policyContent: string,
): string {
  return createHash("sha256")
    .update(manifestContent, "utf8")
    .update("\0")
    .update(policyContent, "utf8")
    .digest("hex");
}

async function writeAtomicUtf8(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, content, "utf8");
  try {
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface CuaManagedCapabilityFiles {
  readonly manifestPath: string;
  readonly policyPath: string;
  readonly manifestHash: string;
}

async function writeIfChanged(path: string, content: string): Promise<void> {
  const existing = await readFile(path, "utf8").catch(() => undefined);
  if (existing !== content) await writeAtomicUtf8(path, content);
}

/** 确保受管 `capabilities.yaml` 与 `policy.yaml` 已写入磁盘，返回路径与组合哈希。 */
export async function ensureCuaManagedCapabilityFiles(
  dataBaseDir: string,
): Promise<CuaManagedCapabilityFiles> {
  const paths = resolveCuaDriverManagedPaths(dataBaseDir);
  const manifestContent = buildCuaCapabilityManifestV3();
  const policyContent = buildCuaDesktopPolicyYaml();
  await writeIfChanged(paths.manifestPath, manifestContent);
  await writeIfChanged(paths.policyPath, policyContent);
  return {
    manifestPath: paths.manifestPath,
    policyPath: paths.policyPath,
    manifestHash: computeCuaCapabilityManifestHash(manifestContent, policyContent),
  };
}

/**
 * 构造上游 `cua-driver mcp --embedded --socket` 子进程环境变量（2b 紧凑门面 `apps` + `computer` 底层）：
 * - 透传 `CUA_DRIVER_PERMISSION_MODE=standard` 与 `CUA_DRIVER_POLICY_FILE`（22 项桌面白名单，含内部 `end_session`）；
 * - 强制剥离 `CUA_PERCEPTION_BIN`（禁 AGPL）与 `CUA_DRIVER_EMBEDDED` / `CUA_DRIVER_MCP_ENVELOPES`；
 * - 严禁设置 `CUA_DRIVER_CAPABILITY_MANIFEST_FILE` / `APPROVED`：standard 模式下仅含 `allow.tools` 的 manifest 会误拦窗口发现。
 */
export function buildCuaMcpProcessEnv(options: {
  manifestPath?: string;
  policyPath: string;
  baseEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...(options.baseEnv ?? process.env),
    CUA_DRIVER_PERMISSION_MODE: "standard",
    CUA_DRIVER_POLICY_FILE: options.policyPath,
    CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
    CUA_DRIVER_RS_UPDATE_CHECK: "0",
  };
  delete env.CUA_PERCEPTION_BIN;
  // CUA_DRIVER_EMBEDDED=1 会让 mcp 切到 legacy 工具面；两种 mcp 用法都不设置该变量。
  delete env.CUA_DRIVER_EMBEDDED;
  // 2026-12-29 实测：allow.tools-only manifest 在 standard 模式下会误拦 apps({})，统一剥离。
  delete env.CUA_DRIVER_CAPABILITY_MANIFEST_FILE;
  delete env.CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED;
  // 2026-12-29 实测：CUA_DRIVER_MCP_ENVELOPES=1 会把 Packed 2 工具打回 19 个 legacy 工具（79.7KB）并拒调 apps。
  delete env.CUA_DRIVER_MCP_ENVELOPES;
  return env;
}

/**
 * Main 懒启桥拉起 `cua-driver mcp` 的标准启动参数（Option C）：
 * - 默认 `["mcp", "--embedded", "--socket", socketPath]`（无 `--foreground`）：连向自带虚拟光标浮层的
 *   `serve --socket`，提供单步 `delivery_mode: "background" | "foreground"` 与 `run_steps` `foreground_fallback: true`；
 * - 带 `CUA_DRIVER_POLICY_FILE` 桌面白名单，排除 `browser`、`kill_app`、`parse_visual_regions` 等边缘工具。
 */
export function buildCuaMcpProxyLaunchOptions(
  executablePath: string,
  socketPath: string,
  options: {
    manifestPath?: string;
    policyPath: string;
    baseEnv?: NodeJS.ProcessEnv;
    useEmbeddedSocket?: boolean;
    extraArgs?: readonly string[];
  },
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const modeArgs =
    options.useEmbeddedSocket === false
      ? ["mcp", "--socket", socketPath]
      : ["mcp", "--embedded", "--socket", socketPath];
  return {
    command: executablePath,
    args: [...modeArgs, ...(options.extraArgs ?? [])],
    env: buildCuaMcpProcessEnv({
      policyPath: options.policyPath,
      baseEnv: options.baseEnv,
    }),
  };
}
