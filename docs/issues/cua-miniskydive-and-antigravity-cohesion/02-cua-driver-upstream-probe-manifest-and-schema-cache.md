# 02: 原版 `cua-driver` v0.87.0 实机探活、Capability Manifest v3 禁浏览器与 Schema 缓存

Status: ready-for-human
Spec: [docs/specs/cua-trycua-driver-mcp.md](../../specs/cua-trycua-driver-mcp.md)
Blocked by: 无（可立即开始，与 01、05 并行）

## 目标

对齐上游纯 MIT `trycua/cua`（`cua-driver-rs-v0.87.0`）的真实运行时行为，通过原版 Capability Manifest v3 禁用其自带 `browser` 工具，并在安装/版本变化时建立一次性 `tools-schema-cache.json` 缓存，为工单 03 的「平时聊代码 0 进程返回 `tools/list`」打好地基。

## 关键范围

### 1. 本机 `cua-driver.exe` v0.87.0 上游行为实测门禁（编码前第一步）
- 使用现有 `cuaToolInstaller.ts` 已固化的纯 MIT `cua-driver-rs-v0.87.0` 二进制做一次实机验证，确认并记录：
  1. `cua-driver serve --embedded --socket <pipe>` + `cua-driver mcp --socket <pipe>`（带/不带 `CUA_DRIVER_EMBEDDED=1`）实际返回的 `tools/list` 是 Packed 2 工具（`apps` + `computer`）还是全量工具；
  2. Capability Manifest v3 文件精确字段格式，验证 `CUA_DRIVER_CAPABILITY_MANIFEST_FILE` + `CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED=1` 在 `standard` 模式下能干净移除 `browser` 工具；
  3. 验证 `delivery_mode: "background"` 与 `delivery_mode: "foreground"` 在 `standard` 模式下的原生行为（无额外自造审批弹窗）。
- 若实测发现参数或清单格式与 Spec 预期有微小差异，同步更新 [cua-trycua-driver-mcp.md](../../specs/cua-trycua-driver-mcp.md) §2.1–2.2 再落代码。

### 2. 受管 Capability Manifest v3 生成与守护进程整理（`packages/desktop/src/main/cuaDriverProcessManager.ts`）
- 在 `{dataBaseDir}/.zcode/tools/cua-driver/capabilities.yaml` 生成受管 Capability Manifest v3，**只放行桌面工具、明确禁止 `browser` 工具**；
- 保持纯 MIT 守卫：继续强制剥离 `CUA_PERCEPTION_BIN` 与 `cuaToolInstaller.ts` 的 AGPL 阻断规则；
- 权限模式默认透传上游 `CUA_DRIVER_PERMISSION_MODE=standard`（不额外加 ZCode 自造的前台单步审批状态机）；
- 补齐 `ensureStarted()` 返回 `{ executablePath, socketPath, generation }`、每次真实工具调用重置 `cuaKeepAliveMinutes`（默认 3，0–10）空闲计时器、到期/关 `cuaEnabled`/卸载立即杀进程树与清 stale pipe。

### 3. 安装/升版 200ms 探活与 `tools-schema-cache.json`（`packages/desktop/src/main/cuaToolInstaller.ts` + `cuaDriverProcessManager.ts`）
- 新增轻量一次性探活函数 `probeCuaDriverToolsSchema(executablePath, manifestPath)`：临时启动 `cua-driver mcp` 仅执行 MCP `initialize` + `tools/list` 后立即关闭子进程（超时 5s），写出 `{ binaryPath, version, manifestHash, cachedAt, tools }` 到 `{dataBaseDir}/.zcode/tools/cua-driver/tools-schema-cache.json`；
- 触发时机：一键安装成功后自动探活落盘；读缓存时校验 `binaryPath` + `version` + `manifestHash` 一致直接命中（**0 进程启动**），不一致或缺失时才自动重探一次并更新缓存；卸载时同步删除缓存与 `capabilities.yaml`。

## 验收与验证

- 工程 Vitest 单测覆盖：Capability Manifest v3 生成与 `browser` 工具排除校验、AGPL 环境变量剥离、`tools-schema-cache.json` 命中/失效/重探/卸载清理、`cuaKeepAliveMinutes` 到期自动停守护进程与关开关立即停机；
- 执行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint`。

## 实施记录

- **实机探活关键修正（2026-12-29，本机 `cua-driver.exe` v0.87.0）**：
  - `cua-driver mcp --foreground` + `CUA_DRIVER_PERMISSION_MODE=standard` + 17 个核心桌面工具白名单 `policy.yaml`（**不传**仅含 `allow.tools` 的 `CUA_DRIVER_CAPABILITY_MANIFEST_FILE`，因实测 `apps({})` 会报 `window discovery failed: protected resource is outside the capability manifest`）：`tools/list` 仅返回 **Packed 2 工具 `apps` + `computer`（4,574 字节，45ms 冷探活，比 legacy 17 工具的 77,118 字节小 17 倍）**，`browser` 彻底移除且调用报 `-32602 unknown tool`，`apps({})` 正常返回前置顺序可见窗口。已同步更新 `docs/specs/cua-trycua-driver-mcp.md`。
- **代码实现**：`packages/shared/src/cuaDriver.ts`（追加 `CUA_PACKED_MCP_TOOL_NAMES`）、`packages/desktop/src/main/cuaCapabilityManifest.ts`（`CUA_DESKTOP_ALLOWED_TOOLS` 引用单一真相源 17 工具，`buildCuaMcpProcessEnv` 仅注 `policy.yaml` 并剥离 `CUA_PERCEPTION_BIN`、`CUA_DRIVER_EMBEDDED`、`CUA_DRIVER_CAPABILITY_MANIFEST_FILE`/`APPROVED`）、`packages/desktop/src/main/cuaToolsSchemaCache.ts`（`["mcp", "--foreground"]` 探活与 `apps`/`computer` 校验）、`packages/desktop/src/main/cuaDriverProcessManager.ts`、`packages/desktop/src/main/cuaToolInstaller.ts`（安装自动探活、卸载清缓存）。
- **验证**：`cuaDriverProcessManager.test.ts` + `cuaToolInstaller.test.ts` 28/28 通过；真机 `cua-driver.exe` v0.87.0 只读探活通过。
