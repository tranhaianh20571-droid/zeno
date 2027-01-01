# 02: 冷恢复与跨账号恢复 `/compact` 全量挂载 `zcode-host` 与 `claude-mem` 工具面

**Parent:** [Antigravity 切账号与冷恢复 `/compact` 宿主工具、记忆及历史交接防丢失](../../specs/antigravity-compact-profile-and-host-tools-preservation.md)

**What to build:** 打通冷启动、空闲进程回收或切回此前已有绑定的 Antigravity 账号后直接执行 `/compact` 的宿主工具与记忆工具面，使其与普通对话轮保持完全一致：在 Core 到外部执行器的压缩请求契约中透传会话任务类型与记忆提示模式，并在 Antigravity 执行器内让 `compactSession` 与 `executeTurn` 共享同一套 `claude-mem` 门控解析与 `zcode-host` 宿主 MCP 启动路径；当 `/compact` 需要拉起进程并执行 `session/resume` 时，先挂齐完整的 `zcode-host` 服务（含 Worker 派发、文档修改总卡、浏览器/生图/爬虫/Gen UI 验图、延迟工具网关及受统一门控的 5 个 `memory_*` 记忆工具，且全部动态宿主回调通过会话状态懒加载），确保 `/compact` 完成后的后续普通对话轮复用该会话时所有 Zeno 宿主能力与记忆检索持续可用。

**Blocked by:** 01: 跨账号与无有效绑定时 Antigravity `/compact` 安全跳过且禁止新建空白会话

**Status:** done

验收标准：

- [ ] Core 手动压缩入口调用外部执行器 `compactSession` 时正确透传当前会话的任务类型与记忆提示模式，且兼容未传该可选字段的既有调用方
- [ ] 应用重启、空闲进程回收或切回此前已有绑定的 Antigravity 账号后先执行 `/compact`，`session/resume` 传入的 MCP 服务器列表必须包含已就绪的 `zcode-host`（与普通轮挂载口径一致）
- [ ] 主会话开启 `claude-mem` 且处于 `claude-mem` 记忆提示模式时，冷恢复 `/compact` 启动的 `zcode-host` 完整注册 5 个 `memory_*` 工具；子代理/工作流或关闭记忆时保持门控隔离不挂载
- [ ] 冷恢复 `/compact` 完成后紧接着发送普通消息复用同一 live ACP 会话，通过 `zcode-host` 调用 Worker 派发、文档修改总卡、记忆检索等宿主能力均能正确命中当轮注入的宿主回调，不出现工具丢失或空回调
- [ ] 在既有 Core 手动压缩与 Antigravity 执行器集成测试 Seams 补齐契约透传、冷恢复 `zcode-host` / `memory_*` 挂载及 `/compact` 后普通轮调用宿主工具回归用例，CLI 相关回归测试、`pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 全部通过
