# 会话模型输出速度（TPS）显示

Status: done

## 1. 目标与边界

在现有输入框上下文小圆环悬浮卡片（`ChatContextUsage`）内、紧邻「平均缓存命中率」下方展示当前会话的实时与终态输出速度（Tokens/s）：

- **零额外工具栏占位**：仅在悬浮小圆环弹出的卡片内呈现。
- **零协议变更、零 CLI 重建、零缓存影响**：复用现有 `snapshot.rows.window` 中的 `turnHeader`（`outputTokens`、`modelDurationMs`、`activeMs`、`startedAt`、`endedAt`）及流式 `assistantText` / `reasoning` 行。
- **空闲零定时器**：仅当最新 `turnHeader.state === "running"` 时每 `500ms` 节流刷新一次估算速度。

## 2. 口径与计算

- **完成后（精确值）**：优先用 `modelDurationMs`（剔除工具耗时）计算 `outputTokens / (durationMs / 1000)`；若缺失 `modelDurationMs`，退回 `activeMs` 或 `endedAt - startedAt` 并标 `~`（估算）。同时按当前窗口内已完成轮累计计算加权 `avgTps`。
- **生成中（实时估算）**：统计最新运行轮 `turnHeader` 之后的 `assistantText` 与 `reasoning` 文本字符数（汉字按 `1.5 chars/token`、其余按 `4 chars/token` 粗估），按距首条输出行 `createdAt`（或 `turnHeader.startedAt`）经过时长估算，显示 `~XX t/s`。

## 3. UI 呈现

- 悬浮卡片内「平均缓存命中率」下方新增：
  - `输出速度`：`52.3 t/s` 或 `~48.1 t/s`（生成中附带轻呼吸小圆点）；
  - `会话均速`（仅窗口内至少有 1 轮已完成精确统计时显示）：`46.8 t/s`。
