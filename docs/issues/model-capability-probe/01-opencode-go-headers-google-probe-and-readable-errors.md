# 01: 模型能力探测补齐 OpenCode Go 请求头、Google Gemini 协议与可读报错面板

**Parent:** [模型配置页「检测能力」三态探测方案](../../specs/model-capability-probe.md)

**Status:** done

## 目标与范围

修复模型配置页「检测能力」在 OpenCode Go、带隐藏自定义请求头的供应商、部分推理模型与 Google Gemini 协议下全部失败显示红 `?` 且错误原因被浏览器原生 `title` 隐藏无法阅读/截图的问题。

## 具体改动清单

1. **单源复用 `isOpenCodeGoBaseUrl`**：
   - 在 `packages/provider/src/` 新增或导出 `isOpenCodeGoBaseUrl(baseUrl)`（匹配 `opencode.ai` 或其子域下的 `/zen/go/v1` 或 `/inference/go/...`），从 `packages/provider/src/index.ts` 公开导出。
   - `apps/zcode-cli/packages/adapters/src/model/opencode-session.ts` 复用 `@zcode/provider` 的 `isOpenCodeGoBaseUrl`（保留原导出名不破测试与调用点）。
2. **协议 Schema 扩展 (`packages/shared/src/modelCapabilityProbe.ts`)**：
   - `modelCapabilityProbeRequestSchema.apiType` 新增 `"google-generative-ai"`。
3. **Host 能力探测服务补强 (`packages/services/src/model-provider/modelCapabilityProbeService.ts` & `packages/services/src/node.ts`)**：
   - `CreateModelCapabilityProbeServiceOptions` 增加可选 `providerSettingsService?: Pick<IProviderSettingsService, "getView">` 与 `defaultHeaders?: Record<string, string>`；`packages/services/src/node.ts` 实例化时传入 `providerSettingsService: providerRuntime.providerSettings` 与客户端 `User-Agent`。
   - 引入大小写不敏感请求头合并函数，按 Spec §5.1 优先级合并：默认 `User-Agent` +（命中 `isOpenCodeGoBaseUrl` 时自动生成 `x-opencode-session: probe_<uuid>`）→ 按 `providerId` 读取的供应商隐藏 `api.headers` → `req.headers` → 协议必需头与鉴权头。
   - `openai-chat-completions` 遇 HTTP 400 且报错提示改用 `max_completion_tokens` 时自动替换字段单次重试。
   - `classifyProbeFailure("structuredOutput", ...)` 增加 `output_config` 匹配。
   - 实现 `google-generative-ai` 协议的 `image`、`pdf`、`video`、`structuredOutput`、`nativeWebSearch` 探针与 `midConversationSystemMessage`（返回 `unsupported` / `protocol_unsupported`），使用 `x-goog-api-key` 鉴权头与 `:generateContent` 路径。
   - 确保 API Key 脱敏覆盖 `x-goog-api-key` 等全部错误文案。
4. **UI 透传与可读/可复制/可截图报错面板 (`packages/ui/src/settings/model-provider-section/` & `packages/ui/src/i18n/locales/*.ts`)**：
   - `InlineEditableProviderCard.tsx` 允许 `"google-generative-ai"` 构造 `probeContext`，并把 `provider.config.api?.headers` 透传进 `probeContext.headers`。
   - `ModelCapabilityProbeBar.tsx`：
     - 扩展 `ModelCapabilityProbeContext` 支持 `"google-generative-ai"` 与可选 `headers?: Record<string, string>` 并在 `probeService.probe(...)` 中透传。
     - 遵循 `DESIGN.md`（复用语义 token、无硬编码调色），移除仅靠原生 `title` 展示错误的缺陷：在徽标下方展示去重后的可读错误摘要框（含受影响项数、`HTTP 状态码`、脱敏原文、一键「复制」按钮与复制成功反馈），支持点击非 `supported` 徽标查看对应单项的 `状态码 · 耗时 · 原因`，并为 `protocol_unsupported` 展示友好多语言文案。
     - 严格保留三态防误判：`unknown` 绝不改动用户勾选。
   - 同步补齐全部 10 套语言包（`en-US`、`zh-CN`、`ja-JP`、`ko-KR`、`es-ES`、`pt-BR`、`ru-RU`、`tr-TR`、`id-ID`、`hi-IN`），复用现有 `useZCodeIntl` 消息键而非硬编码 `isZh` 三元分支（连同组件原有中英文一起纳入 i18n 或保持一致且 10 语言键齐整）。
5. **工程回归测试与门禁**：
   - 更新/扩充 `packages/services/test/webSearchAndProbe.test.ts`，覆盖 OpenCode Go `x-opencode-session` 自动注入、默认 `User-Agent`、按 `providerId` 合并隐藏 `headers` 与大小写去重、`max_tokens → max_completion_tokens` 自动单次重试、`anthropic-messages` `output_config` 拒绝分类、`google-generative-ai` 全探针形态与 `x-goog-api-key` 脱敏。
   - 不新增已退役的 App 业务单测或 `contract.test.ts`。

## 验收与门禁要求

- 先按 `.agents/skills/architecture-governance/SKILL.md` 执行 `pnpm architecture:check --changed`。
- 执行并报告真实结果：
  - `pnpm typecheck`
  - `pnpm --dir apps/zcode-cli/packages/adapters exec tsc --noEmit`
  - `pnpm lint`（重点复核 React Hooks 规则与依赖）
  - `pnpm architecture:check --changed`
  - `pnpm test:engineering packages/services/test/webSearchAndProbe.test.ts`
  - `pnpm --dir apps/zcode-cli/packages/adapters exec vitest run tests/runner-options.test.ts tests/opencode-go-wire.test.ts tests/google-wire.test.ts`
  - `git diff --check`
- 完成后将本工单顶部 `Status:` 更新为 `done`（不要修改 `docs/agents/issue-tracker.md`，由主代理复验后统一更新；不执行 `git commit` 或 `push`）。
