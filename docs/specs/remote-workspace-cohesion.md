# 远程工作区（SSH / WSL）非 Antigravity 能力内聚规格

- Status: `ready-for-agent`
- Date: 2026-12-29
- Scope: `packages/shared`、`packages/server`、`packages/services`、`packages/desktop/src/host`、`apps/zcode-cli/packages/contracts`、`apps/zcode-cli/packages/adapters/src/claude-mem`
- Non-goal: **不包含 Antigravity 远程适配**（按用户确认，仅适配其它能力）。

---

## 1. 目标与边界

远程工作区（SSH / WSL）连接时，Intent / Native 模式、执行策略、`RequestDocEdit`、Worker/Worktree、插件发现、定时任务、跨会话协同、Gen UI 均已通过 V4 协议与 `AgentRuntime` 随远端自动工作。本次补齐剩余 4 项跨机差异：

1. **原生生图（`imageGenerationService`）复用本机配置与图库**：
   - 在 `createServerRemoteWorkspaceServiceCollection` 中，优先注册本机 Local Host（`sourceServices`）的 `IImageGenerationService`；仅当 `sourceServices` 缺失时回退远端 `connectionServices.imageGenerationService`。API Key 与图库统一留在本机。
2. **远端明确关闭 Computer Use（`cuaEnabled: false`）**：
   - `resolveSessionRuntimePreferences` 在 `isDesktopAttachedRemote` 或 `serviceAuthorityMode !== "desktop-local"` 时强制下发 `cuaEnabled: false`，与 `cuaDriverService` 的 `desktop-local` 门控完全一致，避免在无头 SSH/远端会话注入 CUA 契约。
3. **统一记忆 `claude-mem` 支持外置 Worker URL 与远程回连**：
   - `@zcode/shared` 新增 `CLAUDE_MEM_WORKER_URL_ENV_KEY`、`CLAUDE_MEM_WORKER_TOKEN_ENV_KEY`。
   - CLI `claude-mem` 客户端（`settings.ts` / `client.ts`）识别 `CLAUDE_MEM_WORKER_URL`（仅允许 `http:`/`https:`、无内嵌凭据、去除末尾 `/`）与可选 `CLAUDE_MEM_WORKER_TOKEN`（通过 `Authorization: Bearer <token>` 传递），配置后跳过本地 `worker.port`/`worker.pid` 探测。
   - `packages/services/src/node.ts` 在 `isDesktopAttachedRemote` 或存在 `CLAUDE_MEM_WORKER_URL` 时禁止在远端自动拉起本地 Bun/Worker 与自动更新调度器。
   - `IRemoteBackend` 声明可选 `openDirectTcpChannel(port)` 与 `openReverseTcpForward(localPort)`；`SSHBackend` 实现 `openReverseTcpForward`（`forwardIn("127.0.0.1", 0)` 反向转发并随 `dispose()` 回收）。
   - `connectRemote` 支持可选 `remoteClaudeMem`：SSH 走反向转发，WSL 复用 `resolveRuntimeProxy` 将 `127.0.0.1` 改写为宿主机网关，将 `CLAUDE_MEM_WORKER_URL`（及可选 token）注入远端进程 env，断连/销毁时回收反向转发。
4. **Browser Use SSH `localhost` 自动端口转发**：
   - `SourceServerTransportAdapter` 与 `SourceServerConnectionManager` 暴露受当前连接代次约束的 `createDirectTcpChannel` / `openDirectTcpChannel`。
   - Desktop Host 新增 `sshBrowserPortForwarder.ts`，在 `browserControlMainBridge.execute` 转发 `navigate`（及 `playwright` 的 `waitForURL`）到 Main 前：仅当存在 `remoteSessionId`、目标 URL host 为 `localhost` / `127.0.0.1` / `[::1]`、且该连接具备 `openRemoteTcpChannel`（SSH）时，按 `(remoteSessionId, remotePort)` 懒建并复用 `127.0.0.1:0` → `openRemoteTcpChannel(remotePort)` 隧道，改写 URL 为 `http(s)://127.0.0.1:<localPort>...`（保留路径、query、hash）。
   - 远端连接 `dispose()` 或 Host 关闭时立即关闭对应 `remoteSessionId` 的全部本地转发监听端口与在途 socket。

---

## 2. 所有者与生命周期

```text
Browser Use (SSH localhost):
  CLI browserExecute(navigate, localhost:5173)
    → Desktop Host browserControlMainBridge
    → sshBrowserPortForwarder.rewriteCommand(scope, command)
      → resolve openRemoteTcpChannel via windowRemoteConnectionRegistry
      → lazy TCP server 127.0.0.1:localPort ↔ SSH direct-tcpip 127.0.0.1:5173
    → Main WebContentsView opens http://127.0.0.1:localPort
  On remote handle dispose() → portForwarder.disposeScope(remoteSessionId)

claude-mem (remote):
  Desktop Host local Worker (127.0.0.1:workerPort)
    ← SSH reverse forward (forwardIn 127.0.0.1:0) OR WSL host gateway
    ← Remote CLI ClaudeMemRuntimeClient via CLAUDE_MEM_WORKER_URL (+ optional Bearer token)
  Remote createLocalServices (isDesktopAttachedRemote || CLAUDE_MEM_WORKER_URL)
    → suppresses local ensureWorkerRunning() & startAutoUpdateScheduler()
```

---

## 3. 验收场景

1. `createServerRemoteWorkspaceServiceCollection` 在提供 `sourceServices` 时返回本机 `IImageGenerationService`；缺失时回退远端。
2. `resolveSessionRuntimePreferences` 在 `desktop-attached-remote` 下返回 `cuaEnabled: false`，即便 `settings.cuaEnabled === true`。
3. `resolveClaudeMemRuntimeState` 在设置 `CLAUDE_MEM_WORKER_URL` 与 `CLAUDE_MEM_WORKER_TOKEN` 时直连该 URL 并携带 `Authorization: Bearer <token>`；非法 URL（非 http/https 或含 userinfo）被拒绝回退本地探测。
4. `sshBrowserPortForwarder` 真实启动本地 TCP echo server 模拟远端 `openDirectTcpChannel`，验证 `navigate("http://localhost:<remotePort>/app?x=1#h")` 被改写为 `http://127.0.0.1:<localPort>/app?x=1#h` 且流量真实转发；非 loopback URL 或无 `openRemoteTcpChannel` 的连接原样透传；`disposeScope` 后监听端口关闭且缓存清理。
5. `architecture:check --changed`、`pnpm lint`、受影响包 build/typecheck 与定向 Vitest 全部通过。
