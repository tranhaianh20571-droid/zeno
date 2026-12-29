# 01: MiniSkydive 剥离为独立可选扩展、独立画笔 3 分钟空闲销毁与退出强清

Status: ready-for-human
Spec: [docs/specs/miniskydive-optional-extension.md](../../specs/miniskydive-optional-extension.md)
Blocked by: 无（可立即开始，与 02、05 并行）

## 目标

保留现有 MiniSkydive 全部已调通功能，将其从 CUA 槽位无损剥离为独立可选安装扩展（仿 `claude-mem` 范式），同时补齐独立单屏画笔（`Alt+D`）3 分钟空闲窗口 `destroy()` 与 Electron `before-quit` 2.5s 硬上限并行清理。

## 关键范围

### 1. 共享设置 Schema 与一次性迁移（`packages/shared`）
- 在 `packages/shared/src/validationAppSettings.ts` 新增独立 `miniSkydiveEnabled`（默认 `false`）、`miniSkydiveSettingsMigrated` 与全部 `miniSkydive*` 配置键（保活时间、主动盯屏、流式预执行、慢脑 Bash、跨轮记忆、虚拟光标、目标显示器、视觉/备用/实时模型、麦克风源、VAD、ASR、TTS、`miniSkydiveShortcuts: { summon, toggleBar }`）；
- 一次性从旧 `cua*` 配置迁移对应非总开关字段（**严禁**从 `cuaEnabled` 自动开启 `miniSkydiveEnabled`）；旧字段继续宽容解析避免历史配置文件校验失败。

### 2. Desktop Main 与 Host 解耦（`packages/desktop` + `packages/services/src/miniskydive`）
- `packages/desktop/src/main/index.ts`：
  - MiniSkydive 快捷键（`Alt+Shift+Space` / `Alt+Shift+H`）与浮条生命周期改为严格受 `miniSkydiveEnabled && installed` 门控；未安装或关闭时 **0 Python 进程、0 浮条窗口、0 全局快捷键、0 SenseVoice 占用**；
  - 关闭 `miniSkydiveEnabled` 不等保活倒计时：立即注销快捷键、`destroy()` 浮条窗口、停止 Python 进程树、`releaseAsr()`；
  - 卸载指令先执行上述强清，再删除 `{dataBaseDir}/.zcode/tools/miniskydive/` 并置 `miniSkydiveEnabled = false`；
  - 拦截首次 `before-quit`，2.5 秒硬上限并行清理 `MiniSkydiveProcessManager`、`MiniSkydiveFeedbackBar`、`CuaDriverProcessManager`、`LocalSenseVoiceProcessManager`、`ScreenInkOverlayController` 与小浮窗，超时强杀进程树再放行退出。
- `packages/services/src/miniskydive/`：
  - 解除与 CUA `CuaTask` / `CUA_RUNTIME_STATE_BROADCAST_CHANNEL` 队列的绑定，收敛为纯 MiniSkydive 内存态配置同步与横栏提交/停止兜底服务（API Key 仍只经已鉴权 loopback Bearer 内存注入，绝不落盘或写日志）；
  - 保留 `apps/miniskydive-runtime/**`、`miniSkydiveProcessManager.ts`、`miniSkydiveFeedbackBar.ts` 与渲染层全部功能不动。

### 3. 独立画笔 3 分钟空闲销毁（`packages/desktop/src/main/screenInkOverlay.ts`）
- 关闭/发送完成收起画笔时先 `hide()` 并启动 180,000 ms（3 分钟）空闲计时器；3 分钟内再次按 `Alt+D` 取消计时器秒出；
- 超时未复用自动 `destroy()` 画笔 `BrowserWindow` 并 `detachHostAttachment()` 释放 ~60–100 MB 显存与 Renderer 内存；下次按 `Alt+D` 懒重建；
- 保持 `setContentProtection(false)`（使 MiniSkydive 启用时实时可见笔迹）与 `current-chat` 抓底图前短暂隐藏。

### 4. 独立设置页与国际化（`packages/ui`）
- `packages/ui/src/lib/settingsNavigation.ts` 与 `packages/ui/src/SettingsPage.tsx` 新增独立设置分区 `"miniSkydive"`（位于扩展/能力区，与 `computerUse` / `screenInk` 并列）；
- 新增 `packages/ui/src/settings/MiniSkydiveSettingsSection.tsx`（仿 `MemorySettingsSection.tsx`）：清晰呈现「未安装引导 + 一键安装 → 已安装总开关 + 原有全部可配项（保留 `?` 问号 `ControlHintTooltip` 清爽布局）→ 一键卸载二次确认」；远端/非 `desktop-local` 显示明确提示；
- 补齐全部 10 套语言包文案。

## 验收与验证

- 工程 Vitest 单测覆盖：`miniSkydive*` 设置迁移与不自动开启总开关、未安装/关闭态零快捷键注册、关闭开关立即销毁浮条与进程、独立画笔 3 分钟空闲 `destroy()` 与重开重建、`before-quit` 2.5s 强清超时保护；
- 执行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint`（逐条清零 React Hooks 诊断）。

## 实施记录

- **共享设置 Schema 与一次性迁移**（`packages/shared/src/validationAppSettings.ts`）：新增 `miniSkydiveEnabled`（默认 `false`）、`miniSkydiveSettingsMigrated` 与全部 `miniSkydive*` 独立配置键；`migrateMiniSkydiveSettings` 在 `appSettingsSchema` 预处理中幂等迁移旧 `cua*` 非总开关字段，**严禁**从 `cuaEnabled` 自动开启 `miniSkydiveEnabled`。
- **Desktop Main 与 Host 解耦**（`packages/desktop/src/main/index.ts`、`miniSkydiveHostBridge.ts`、`miniSkydiveProcessManager.ts`、`packages/services/src/miniskydive/`、`packages/services/src/node.ts`）：快捷键与浮条受 `miniSkydiveEnabled && installed` 门控；关闭开关/卸载立即注销快捷键、`destroy()` 浮条、停 Python 进程树并释放 SenseVoice；`before-quit` 并行 2.5s 硬上限强清；Host 侧暴露独立 `IMiniSkydiveService`（`mini-skydive` 频道），不再绑定 `CuaTask`。
- **独立画笔 3 分钟空闲销毁**（`packages/desktop/src/main/screenInkOverlay.ts`、`screenInkOverlayOperations.ts`）：关闭后先 `hide()` 并启动 `180_000ms` 定时器，超时自动 `destroy()` 并 `detachHostAttachment()`；保持 `setContentProtection(false)`；顺带将两条 IPC 载荷校验纯函数抽到 `screenInkOverlayOperations.ts` 满足 `max-lines`（800）。
- **独立设置页与 10 套语言包**（`packages/ui/src/settings/MiniSkydiveSettingsSection.tsx`、`useMiniSkydive.ts`、`settingsNavigation.ts`、`SettingsPage.tsx`、`settingsPageConfig.ts`、`packages/ui/src/i18n/locales/*.ts`）：补齐全部 78 个 `miniSkydive.*` key（10 套语言包校验 0 缺失/0 重复/占位符完整）。
- **验证**：`packages/services/test/miniSkydiveService.test.ts` 更新为解耦契约并 3/3 通过；`packages/desktop/test/screenInkOverlay.test.ts` 15/15 通过；`packages/ui` `tsc --noEmit` 0 错误、`oxlint` 0 错误。
