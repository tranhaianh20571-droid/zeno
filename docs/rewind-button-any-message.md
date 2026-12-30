# 消息级撤销入口下线

## 当前状态

历史上任意消息的级联“撤销”入口保持下线（不在较早的用户消息或助手消息下方展示），V4 仍不存在任意历史消息的 conversation cascade rewind 命令。

2026-12-30 起，仅在**最新一条 real-user 消息**（`row.actions.canEdit === true`）操作栏新增「回退到输入框」入口（`recallUserQuery`，规格见 [composer-edit-mode.md](ui/composer-edit-mode.md)），用于立即撤回最新一轮并将该消息原文与图片/文件等附件还原到底部输入框修改重发；不影响 `MessageChangeSummaryPanel` 中基于文件变更摘要的单 turn 文件撤销/重新应用能力。

## 背景

该入口最早由以下提交引入：

| commit | 作者 | 时间 | 标题 |
| --- | --- | --- | --- |
| `a9e3ace78` | — | `2026-06-24 18:20:03 +0800` | `feat(ui): support message-level rewind with preview confirmation` |

后续同一功能还有多笔修复提交，例如 `ab1a92254`、`daed7eb81`、`51889364a`、`fc764779b`。当前产品语义决定先移除 UI 入口，避免用户把“消息历史回退 + 文件回退”和文件摘要里的单 turn 文件切换混在一起。

## 约束

- V4 `ConversationRowView` 不提供 conversation rewind action。
- 独立 `session/rewind` / `session/rewindCascade` 已从协议和调用链删除。
- 修改历史 query 使用 `editUserQuery`；重试使用 `retryTurn`。
- 文件状态回退使用 `applyFileRewind`，不会隐式截断聊天历史。

## 验证重点

- 消息 actions 只保留当前 row projection 允许的 copy、edit、retry、fork 等动作。
- 文件变更摘要面板仍可按原语义触发文件级撤销 / 重新应用。
- 手机远控不新增任何 replayable rewind 入口。
