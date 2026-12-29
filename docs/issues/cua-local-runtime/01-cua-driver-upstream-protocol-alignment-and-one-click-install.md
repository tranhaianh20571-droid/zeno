# 01: `cua-driver`（MIT）上游协议实机对齐与设置页一键下载安装

Status: done
Spec: [docs/specs/cua-local-runtime-and-realtime-voice-ink.md](../../specs/cua-local-runtime-and-realtime-voice-ink.md)
Blocked by: 无

## 目标

彻底消除「电脑控制」开启后因本机缺少 `cua-driver.exe` 出现的 `doctor failed: connect ENOENT \\.\pipe\zcode-cua-driver-...` 不可用状态，完成 `trycua/cua` 纯 MIT Windows 二进制的真实协议对齐，并在设置页提供一键按需下载安装能力（不提交 `.exe` 进 Git，不加载 AGPL `cua-perception`）。

## 关键范围

### 1. 上游 `trycua/cua` 真实契约核对与版本固定

- 拉取并核对上游 `trycua/cua` 固定 release tag 的纯 MIT `cua-driver` Windows 产物（`win32-x64`，及按需 `darwin-arm64`）与 `EMBEDDING.md` / `WINDOWS.md`：
  - 核对真实 CLI 启动参数（`serve` / `--embedded` / `--socket` 或 stdio 传输）、退出信号与健康检查命令；
  - 核对真实 RPC 帧协议（JSON-RPC 2.0 `{ jsonrpc: "2.0", id, method, params }` 或行分隔 JSON）以及 `doctor`、`list_apps`、`get_window_state`、`run_steps`、`capture_window`、`value_readback`、`get_z_order`、`foreground_window`、`cursor_position` 的方法名与返回结构；
  - 验证并锁定不加载任何 AGPL `cua-perception` / OmniParser 组件，在清单中记录固定版本、下载 URL、SHA-256 校验和与 MIT `NOTICE` 来源。

### 2. 统一工具包一键安装器（`packages/desktop/src/main/cuaToolInstaller.ts`）

- 在 Desktop Main 实现通用按需工具安装器（供本工单 `cua-driver` 与工单 02 `sensevoice` 共用）：
  - 托管目录：`{dataBaseDir}/.zcode/tools/<toolId>/`（`versions/<version>/` + `installed.json` + `NOTICE.txt`），临时目录 `.staging/<attemptId>/` 校验通过后原子切换并清理旧版本；
  - 网络走 Zeno 动态代理链路（Zeno 设置 > 环境变量 > 系统代理 + 自定义 CA）；
  - 强制 SHA-256 校验与最大文件体积保护，校验失败自动删除暂存文件并回报结构化错误；
  - 单工具安装并发互斥（同一工具不重复并行下载），流式推送 `{ toolId, phase: "downloading" | "verifying" | "extracting" | "ready" | "cancelled" | "error", downloadedBytes, totalBytes, percent, message? }` 进度事件，全阶段支持主动取消（`AbortSignal`）；
  - 严格 `serviceAuthorityMode === "desktop-local"` 守卫，远端/standalone 拒绝下载。

### 3. `CuaDriverProcessManager` 与 `PipeCuaDriverTransport` 协议对齐

- 扩展 `packages/desktop/src/main/cuaDriverProcessManager.ts` 的路径解析顺序：`ZCODE_CUA_DRIVER_PATH` → `{dataBaseDir}/.zcode/tools/cua-driver/`（已校验托管版本）→ `resources/tools/cua-driver/cua-driver(.exe)` → `PATH`；
- 修正 `doctor()` 行为：未找到可执行文件时直接返回结构化未安装态（`available: false`, `status: "not_installed"`），不先去连不存在的 pipe 产生 `connect ENOENT \\.\pipe\...` 噪音；
- 按第 1 步核对结果更新 `packages/services/src/cua-driver/pipeTransport.ts` 与启动参数，使其与真实 MIT `cua-driver.exe` 100% 握手互通；若上游方法名/字段与既有 `ICuaDriverService` 有差异，在 transport 适配层做确定性映射并保持 Zod 严格校验。

### 4. 平台契约与设置页一键安装 UI

- 在 `packages/shared/src/platform.ts`、`channels.ts`、Desktop preload 与 `desktopPlatform.ts` 暴露 `getCuaToolStatus`、`installCuaTool`、`cancelCuaToolInstall`、`uninstallCuaTool`、`onCuaToolInstallProgress`（UI 严禁直触 `window.zcode`）；
- 在 `packages/ui/src/settings/ComputerUseAdvancedSection.tsx` 的「驱动诊断」行：
  - 未安装态展示清晰的「未安装」徽标 + **「一键下载安装」**按钮；
  - 下载中展示进度条、已下载大小与「取消」按钮；
  - 安装完成后自动触发守护进程启动与 `doctor` 探活，切换为「驱动可用（版本 + 能力）」，并提供「重新检测 / 重新安装 / 卸载」操作；
  - 补齐 10 套 locale；若新增未受管源文件，在 `architecture-policy.yaml` 显式登记。

## 验收与测试

- 工程 Vitest 单测（mock HTTP 流、文件系统与子进程）：
  - `cuaToolInstaller`：正常流式下载 + 进度事件 + SHA-256 通过 + 原子切换 + 旧版本清理 + `NOTICE.txt` 写入；SHA-256 不匹配拒绝且清理 `.staging`；下载中途取消立刻中止并清理；并发重复点击互斥；远端/非 `desktop-local` fail-closed；
  - `cuaDriverProcessManager`：托管目录优先级正确；未安装时 `doctor()` 返回 `not_installed`（不连 pipe）；AGPL 标志拒绝；
  - `PipeCuaDriverTransport`：按上游真实协议 fixture 覆盖 `doctor` / `list_apps` / `get_window_state` / `run_steps` / `capture_window` / `value_readback` / `get_z_order` 编码与响应解析；
- 静态门禁：`pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint`（清零 React Hooks 诊断）全通过。
