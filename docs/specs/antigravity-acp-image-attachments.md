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
