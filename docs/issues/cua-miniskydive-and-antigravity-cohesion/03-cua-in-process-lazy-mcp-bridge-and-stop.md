# 03: 零额外进程「进程内懒启 + 自动重连」CUA MCP 桥与即时停止

Status: ready-for-human
Spec: [docs/specs/cua-trycua-driver-mcp.md](../../specs/cua-trycua-driver-mcp.md)
Blocked by: [01-miniskydive-optional-extension-and-screen-ink-reclaim.md](./01-miniskydive-optional-extension-and-screen-ink-reclaim.md)、[02-cua-driver-upstream-probe-manifest-and-schema-cache.md](./02-cua-driver-upstream-probe-manifest-and-schema-cache.md)

## 目标

落地方案 1.B 升级版：以 **0 额外 Node 子进程** 的进程内懒启 MCP 桥同时服务 Native CLI 与 Antigravity ACP，做到「聊代码 0 `cua-driver` 进程、首次调用懒启单例守护进程、空闲 3 分钟归零、长会话透明重连不断链、聊天点停止即时截断」，并干净退役旧 `CuaTask` / `zcode_cua_*` 壳工具。

## 关键范围

### 1. Desktop Main 控制面接口与共享代理管理（`packages/desktop/src/main` + `packages/shared`）
- 向 Host / CLI 暴露精简本机控制桥接口（仅 `desktop-local` 可用，带随机 loopback Token）：
  - `getCachedToolsSchema()`：读取工单 02 的 `tools-schema-cache.json`（0 进程）；
  - `ensureDaemonReady()`：懒启动/复用单例 `cua-driver serve` 并返回 `{ executablePath, socketPath, generation }`；
  - `touchActivity()` / `markCallStart()` / `markCallEnd()`：驱动 3 分钟空闲计时器（有活跃调用时绝不回收，调用全部结束 3 分钟后自动关闭共享 `cua-driver mcp --socket` 与守护进程归零）。

### 2. 进程内懒启 MCP 转发核（`apps/zcode-cli`）
- 封装单一共享核 `LazyCuaDriverMcpBridge`（不改写原版参数与返回、不增加前台审批限制）：
  - `listTools()`：直接返回 `getCachedToolsSchema()`（0 进程）；
  - `callTool(name, args, { signal })`：
    1. 调 `ensureDaemonReady()` 取得当前 `generation`；
    2. 若当前没有活跃的 `cua-driver mcp --socket <pipe>` 共享连接，或 `generation` 已更新（上次空闲回收后重新拉起），自动关闭旧连接并懒建新连接完成 MCP 握手；
    3. 原样转发 `tools/call`；若请求因守护进程意外重启/管道陈旧失败且**确认未发送**（遵循上游不重放不确定副作用原则），做最多 1 次重连，已发送中中断则诚实报错；
    4. **`AbortSignal` 即时停止**：用户点聊天框「停止」触发 `signal` 时，立刻向 `cua-driver mcp` 发送 MCP `notifications/cancelled`，500ms 未收敛则中止当前代理调用、归还中止错误给会话（绝不跑完剩余批处理步骤，也绝不自动重放）。
- **Native CLI 接入**（`apps/zcode-cli/packages/bootstrap/src/app/create-app.ts`）：
  - 当 `cuaEnabled === true` 且驱动已安装时，在 CLI 进程内以受管虚拟 MCP Server（名称固定 `cua_driver`）挂载 `LazyCuaDriverMcpBridge`（**0 额外子进程**）；
  - 保留 `Intent` 模式约束：主会话可只读列举，变更桌面操作引导派发执行 Worker；子代理/Worker 直接可用；
  - 关闭 `cuaEnabled` 或未安装时不注入 `cua_driver`（0 token、0 进程）。
- **Antigravity ACP 接入**（`apps/zcode-cli/packages/adapters/src/antigravity/`）：
  - 在既有 `zcode-host` 同进程的 loopback Streamable HTTP Server 上挂独立端点（或同进程独立路由，带每会话随机 Bearer Token），以 `cua_driver` 名称注入 `session/new` 的 `mcpServers` + `eagerMcpServers`（**0 额外子进程**）；
  - `tool-boundary.ts` 继续封禁 Antigravity 不存在的内置 `computer_use*`，放行 Zeno 的 `cua_driver`；Antigravity 会话关闭/LRU 回收时释放绑定引用。

### 3. 退役旧 CUA 壳工具与冗余胶水
- 移除新会话中不再需要的旧壳工具 `CuaApps` / `CuaOverlay` / `CuaTask` 与 `zcode-host-cua-tools.ts` 转发、以及 `cua-model.ts` / `cua-broker.ts` 冗余调用链（保留历史会话 UI 回放与已移除插件迁移标记）；
- 绝不引入旧 `cua-brain`、绝不加 Auto-PiP 焦点侧带、绝不加额外双击 `Esc` 急停。

## 验收与验证

- 工程 Vitest / CLI 包测试覆盖：
  - `tools/list` 命中缓存 0 次拉起 `cua-driver`；
  - 首次 `callTool` 懒启、空闲回收后下一轮 `callTool` 跨 `generation` 自动重连不断链；
  - `AbortSignal` 触发时发送 `notifications/cancelled` 并在超时后中止，且不重放不确定调用；
  - `cuaEnabled = false` 时 Native 与 Antigravity 均不注入 `cua_driver`；
  - Antigravity `tool-boundary` 继续拦截内置 `computer_use*`、放行 `cua_driver`。
- 执行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint` 与相关 CLI 包单测。

## 实施记录

- **架构收敛**：改为 **Desktop Main 单例 loopback Streamable HTTP MCP 懒启桥**（`packages/desktop/src/main/cuaMcpBridge.ts`），Native 与 Antigravity 静态挂载同一 `cua_driver` 端点（0 额外子进程、全机共享唯一 `cua-driver mcp --foreground` 连接、实时 `cuaEnabled` 门控返回 `CUA_DISABLED` 保 Prompt Cache 与中途热切换）。
- **Main 桥与 `index.ts`**：`cuaMcpBridge.ts` 实现 Bearer `timingSafeEqual` 校验、缓存 `tools/list` 0 进程返回、白名单 `apps`/`computer`、Promise 队列串行转发、空闲 `cuaKeepAliveMinutes`（默认 3 分钟）回收与跨代透明重连、`AbortSignal` 发 `notifications/cancelled` + 500ms 强杀不重放、`dispose()`/`cuaEnabled=false` 立即清理；`index.ts` 移除 Host 启动时的主动 `attachCuaDriverToHost`（聊代码 0 `cua-driver.exe`），在 `app.whenReady()` 建窗前注入 `ZCODE_CUA_MCP_URL` / `ZCODE_CUA_MCP_TOKEN`，`before-quit`/`prepareAppQuit` 并行 `dispose()`。
- **CLI & Antigravity 接线与旧壳退役**：新增 `apps/zcode-cli/packages/bootstrap/src/app/built-in-cua-mcp.ts` 并接入 `create-app.ts`（严格 loopback 校验 + `source: { kind: "builtin" }`）；`acp-turn-executor-zcode-host.ts` 注入 `cua_driver` 至 `mcpServers` + `eagerMcpServers`；`zcode-host-mcp-server.ts` 移除 `buildZcodeHostCuaTools`，`core/src/tool/handlers/index.ts` 移除 `...cuaToolEntries`；`decision-helpers.ts`、`permission/service.ts`、`external-permission.ts`、`computer-use-policy.ts` 与 `session-features.ts` 已识别 `mcp__cua_driver__apps|computer`（区分只读/变更，Intent 主会话引导派发 Worker）。
- **验证**：`cuaMcpBridge.test.ts`（已登记 `scripts/engineering-test-files.json`）8/8 通过；真机 `cua-driver.exe` v0.87.0 smoke 通过（启动 0 spawn、缓存 `tools/list` 4ms 0 spawn、`apps({})` 85ms、`browser` `-32602`、`dispose()` 0 残留进程）；CLI 三包 build/typecheck 与定向测试全绿（`core` 28/28 + `governance` 13/13、`adapters` 23/23、`bootstrap` 11/11，并顺带修复工单 05 遗留的 `antigravity-zcode-host-mcp.test.ts` 旧断言）。
