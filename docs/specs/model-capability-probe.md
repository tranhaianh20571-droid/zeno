# 模型配置页「检测能力」三态探测方案

Status: in-progress

## 1. 目标与边界

解决手动新增第三方模型时不知如何勾选「输入类型（图片 / 视频 / PDF）」与「模型能力（结构化输出 / 原生联网搜索 / 对话中系统消息）」的痛点，同时避免保存时静默发请求导致误判与浪费额度。

- **零新常驻进程 / 零后台轮询**：全部由用户点击「检测能力」显式触发，单探针 timeout 15s，弹窗关闭立即 `AbortSignal` 取消。
- **内置极小测试媒体常量**：最小合法 PNG（< 1 KB）、最小 1 页含 `OK` 的 PDF（< 1 KB）、可选极短 MP4 base64 常量（~2–5 KB，无外部文件、无磁盘读写）。

## 2. 检测时机与三态防误判

1. **新建草稿填写模型 ID 时（免费、毫秒级）**：先匹配本地目录 / 已知模型特征预填默认值，仅对新建草稿且用户未手动改过的项生效。
2. **「高级配置」旁显式「检测能力」按钮**：
   - 默认勾选 4 项低成本高准确探针：**图片**、**PDF**、**结构化输出**、**对话中系统消息**；
   - **视频**（兼容差异大、耗时稍长）与 **原生联网搜索**（真实消耗搜索额度，仅 Anthropic 协议有意义）作为可勾选项，默认不勾选。
3. **三态结果**：
   - `supported`（绿标）：收到预期有效响应 → 自动勾选进草稿；
   - `unsupported`（灰/红标）：**仅当上游明确返回协议/参数/媒体类型拒绝（如 HTTP 400 明确拒绝该输入类型或参数）** → 取消勾选；
   - `unknown`（橙标）：遇超时、5xx、429、401/403、断网或模糊错误 → **保持用户当前勾选状态不变**，提示可稍后重试。
4. 探测结果仅写入当前对话框草稿，用户点击「保存」后才真正落盘。

## 3. 接口与实现位置

- `packages/shared/src/modelCapabilityProbe.ts`：请求/单项状态/结果 schema。
- `packages/services/src/model-provider/modelCapabilityProbeService.ts`（挂到现有 `IProviderSettingsService` 或独立轻量 descriptor `IModelCapabilityProbeService`）：按 `apiType`（OpenAI Chat Completions / Responses / Anthropic Messages）构造最小探针并走统一代理 `networkFetch`，API Key 绝不落日志。
- UI：`packages/ui/src/settings/model-provider-section/ModelCapabilityProbeBar.tsx`，嵌入 `ProviderModelMetadataDialog.tsx`「高级配置」旁，界面紧凑清爽（按钮 + 可选复选气泡 + 各项徽标）。

## 4. 验收标准

1. 默认 4 项并发探针可区分 `supported` / `unsupported` / `unknown`。
2. 429/500/超时/401 一律返回 `unknown` 且不改写用户原有勾选。
3. 弹窗关闭时中止在途请求。
4. 仅点「保存」才持久化到模型配置。
