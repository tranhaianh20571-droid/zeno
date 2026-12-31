# Antigravity ACP 图片附件透传规格

Status: ready-for-agent

## 1. 背景与根因

- 实机验证（2026-12-28）确认：屏幕画笔合图及普通图片附件已成功上传到 Zeno `zcode-artifact://` 并在 `turn.ts` 完成 `resolveTurnAttachments`；
- 但在转发给 Antigravity 外部执行器时存在 3 处断点：
  1. `ExternalTurnExecutionRequest` 无图片附件字段；
  2. `runExternalTurn` 未将 `resolvedAttachments` 中的图片传给 `executor.executeTurn`；
  3. `AntigravityAcpTurnExecutor` 向 `agy.exe` 发送的 `session/prompt` 写死为纯文本块 `[{ type: "text", text }]`。
- 实测本机 `agy.exe acp`（`Antigravity ACP Server 1.6.4`）`initialize` 返回 `agentCapabilities.promptCapabilities.image: true`，原生支持标准 ACP `image` 内容块。

## 2. 契约与事件顺序

```text
resolvedAttachments (turn.ts)
  → runExternalTurn (提取 type="image" 且含 base64 dataUrl 的图片，剥离 data: URL 前缀)
  → ExternalTurnExecutionRequest.images (仅首轮 executeTurn 携带，stop hook 续跑不重复附带)
  → AntigravityAcpTurnExecutor
      ├─ supportsPromptImage !== false → prompt = [{ type: "text", text }, { type: "image", data, mimeType }, ...]
      └─ supportsPromptImage === false → 仅发送 text 并记录 warn 日志
```

- 唯一事实源：沿用 `turn.ts` 的 `resolveTurnAttachments` 结果，不二次读取磁盘或重复上传。
- 隐私约束：日志仅记录图片数量与 MIME 类型，绝不输出 base64 图片内容。

## 3. 验收标准

1. `extractExternalTurnImages` 仅提取合法 base64 图片 data URL，跳过文本/占位/非 base64 项并剥离前缀。
2. `buildAntigravityAcpPromptBlocks` 在支持图片时输出 `text` + `image` 内容块；在 `supportsPromptImage === false` 时安全退化为仅 `text`。
3. Zeno 屏幕画笔（`Alt+X`）和输入框上传的图片发给 Antigravity 会话后，模型能真实看到图像画面。

---

## 4. 跨引擎 / 跨会话交接保留历史用户图片（2026-12-30 扩展）

### 4.1 背景与根因

切引擎、切账号 profile 或重建 ACP 会话触发历史交接（`handoffMode !== "none"`）时，存在 3 处断点导致此前轮次的用户图片附件丢失：
1. `handoff-builder.ts` 的 `textFromParts` 忽略所有 `part.type === "file"`，且对空文本条目直接 `return`，导致纯图片用户消息从 `[Historical handoff context]` 与 `HandoffHistoryStore` 索引中整条消失；
2. `ExternalTurnHost` 缺少只读 artifact 解析端口（`adapters` 禁止直接依赖 `core`），`acp-turn-executor.ts` 调用 `buildAntigravityAcpPromptBlocks` 时仅透传本轮 `request.images`，从未附带交接历史图片；
3. `zcode_handoff_read_history` 仅返回纯文本，无法按需回读历史条目的附件清单或图片块。

### 4.2 唯一所有者、分层边界与事件顺序

```text
canonical history (MessageWithParts, 含 FilePart zcode-artifact://...)
  → handoff-builder.ts (adapters)
      ├─ 提取每条 user 消息的图片附件元信息（ref/artifactUri, mime, fileName, bytes）存入 HandoffHistoryEntry.attachments?
      ├─ 生成明确文本占位标记（如 `[Image attachment: <name> (<mime>), entry=<id>]`），纯图片用户消息不再被丢弃
      └─ 产出有序的近期历史用户图片候选列表（按时间由新到旧筛选，输出保持时间正序）
  → acp-turn-executor.ts (adapters) ──▶ ExternalTurnHost.readImageAttachment?(ref) (contracts 窄接口 → core/external-turn.ts 经 artifactStore.readToolResultArtifact 实现)
      ├─ 仅当 handoffMode !== "none" 且 supportsPromptImage !== false 时触发
      ├─ 严格按预算裁剪：最多最近 3 张历史用户图片，且总原始字节数 ≤ 8 MB（超预算或非 provider_ready 项跳过内联，保留文本占位并可用工具按需读取）
      ├─ 交接内联图片排在本轮 request.images 之前，与文本一并组成标准 ACP `session/prompt` 内容块；无交接（resume）时零额外图片注入，不破坏 Prompt Cache
  → zcode_handoff_read_history(entryId) (zcode-host-handoff-tools.ts)
      ├─ 返回条目文本（保持 8 KB UTF-8 上限向后兼容）及附件清单元数据
      └─ 支持可选参数（如 `includeImages?: boolean`）按需读取该条目的单张/有界图片并经 `ToolCallResult.images` 返回 MCP 图片块（单次同样受预算与 session 归属校验保护，跨 session 拒绝）
```

- **分层约束**：`adapters` 通过 `@zcode/contracts` 的 `ExternalTurnHost` 可选窄方法读取本会话只读图片 artifact，不直接导入 `core` 或 `artifactStore` 实现；日志仅记录内联图片张数与字节数，绝不打印 base64 内容。
- **Prompt Cache 安全**：不修改 `tools/list` 工具名（仅在既有 `zcode_handoff_read_history` 响应与可选参数上做向后兼容扩展），不改变静态 `systemPrompt.append`。

### 4.3 扩展验收标准

1. `handoff-builder`：纯图片用户消息与图文混排用户消息均保留在 `[Historical handoff context]` 与 `HandoffHistoryStore` 中，并携带准确的 `attachments` 元数据与文本占位标记。
2. `acp-turn-executor`：发生交接（`handoffMode !== "none"`）且 `supportsPromptImage !== false` 时，按最近 **3 张 / 总计 ≤ 8 MB** 上限将近期历史用户图片内联进 `session/prompt`；超出上限或读取失败时优雅降级为文本占位，不中断本轮；`handoffMode === "none"` 时不重复附带历史图片。
3. `zcode_handoff_read_history`：既有分页与 8 KB 文本上限回归全绿；按 `entryId` 回读含图片的历史条目时返回附件元数据，并在请求读取图片时通过 MCP `images` 块返回图片（严守本会话作用域，缺失/跨会话安全拒绝）。
