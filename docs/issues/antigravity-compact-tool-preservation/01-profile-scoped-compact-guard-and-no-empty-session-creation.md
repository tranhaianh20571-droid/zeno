# 01: 跨账号与无有效绑定时 Antigravity `/compact` 安全跳过且禁止新建空白会话

**Parent:** [Antigravity 切账号与冷恢复 `/compact` 宿主工具、记忆及历史交接防丢失](../../specs/antigravity-compact-profile-and-host-tools-preservation.md)

**What to build:** 收口 Antigravity 原生 `/compact` 的账号归属与会话边界：当用户切换到尚未建立绑定（或绑定已标记损坏）的 Antigravity 账号后立刻执行 `/compact` 时，严格按目标账号判定可压缩性并安全跳过（返回无需压缩），不借用其他账号内存中的活跃会话、不销毁原账号仍在复用的进程与宿主服务、也绝不静默新建空白 ACP 会话；若目标账号虽有持久化绑定但底层 `session/resume` 恢复失败，同样中止压缩、作废该账号失效绑定并清理内存会话态，绝不回退到 `session/new` 或残留未落库会话 ID，从而确保用户随后在该账号发送的首条普通消息能干净创建会话，完整带上跨账号历史交接（Handoff）、`claude-mem` 启动时间线与全部 Zeno 宿主工具。

**Blocked by:** 无（可立即开始）

**Status:** done

验收标准：

- [ ] 账号 A 已有活跃会话时，切换到无绑定的账号 B 并执行 `/compact`，返回跳过（`nothing_to_compact`），不启动账号 B 进程、不创建空白 ACP 会话、且不破坏账号 A 的内存进程与宿主状态
- [ ] 目标账号持久化绑定为 `broken: true` 时执行 `/compact`，直接返回跳过且不新建空白会话
- [ ] 目标账号持久化绑定存在但 `session/resume` 失败时，`/compact` 绝不回退调用 `session/new`，同时将该账号绑定标记失效、不残留内存会话 ID，并返回跳过
- [ ] 上述任一跳过场景之后，用户在目标账号发送下一条普通消息时，正常触发 `session/new`、完整注入跨账号历史 Handoff、挂载全部 `zcode-host` 工具，并在 `claude-mem` 开启时注入启动时间线与 `# Memory` 系统提示
- [ ] 在既有 Antigravity 执行器集成测试 Seam 补齐跨账号跳过、损坏绑定跳过、resume 失败不新建及后续普通轮完整恢复用例，CLI 相关回归测试、`pnpm typecheck`、`pnpm lint` 与 `pnpm architecture:check --changed` 全部通过
