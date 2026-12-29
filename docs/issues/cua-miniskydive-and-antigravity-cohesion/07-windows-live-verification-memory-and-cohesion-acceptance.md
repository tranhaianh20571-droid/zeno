# 07: Windows 真机端到端验收（零占用内存回收、原版 CUA、MiniSkydive 独立扩展与 Antigravity 整体感）

Status: ready-for-human
Specs: [miniskydive-optional-extension.md](../../specs/miniskydive-optional-extension.md)、[cua-trycua-driver-mcp.md](../../specs/cua-trycua-driver-mcp.md)、[antigravity-browser-and-cua-cohesion.md](../../specs/antigravity-browser-and-cua-cohesion.md)
Blocked by: [01](./01-miniskydive-optional-extension-and-screen-ink-reclaim.md)、[03](./03-cua-in-process-lazy-mcp-bridge-and-stop.md)、[04](./04-cua-zcode-style-prompts-skill-and-native-ui-cards.md)、[05](./05-antigravity-ambient-browser-context-and-ax-tools.md)、[06](./06-antigravity-browser-native-ui-cards-and-history-compat.md)、[08](./08-cua-compact-two-tool-facade-scroll-until-and-unified-governance.md)

## 目标

在真实 Windows 桌面环境下，通过任务管理器 / 进程观察与实际对话操作，完成全链路内存占用、进程回收、停止响应、双端（Native + Antigravity）浑然一体体感与各模块零冲突验收。

## 真机验收清单

### 1. 冷启动与写代码零占用
- [ ] 未安装 MiniSkydive + 关闭 `cuaEnabled` 启动 Zeno：任务管理器无 `python.exe`、无 `cua-driver.exe`、`Alt+Shift+Space` 不拦截。
- [ ] 安装 `cua-driver` 纯 MIT 并开启 `cuaEnabled`，打开多个 Native 与 Antigravity 会话连续聊代码：任务管理器 **0 个 `cua-driver.exe`、0 个额外 Node 代理进程**，且 `tools/list` 正常就绪。

### 2. CUA（原版 `trycua/cua-driver` 2b 两工具紧凑桥 + `scroll_until` + 统一治理）
- [ ] `tools/list` 仅暴露 `apps` 与 `computer` 两个紧凑工具（总 Schema ≤ 5.5 KB，无 `browser*`），Native 与 Antigravity 会话聊代码时任务管理器仍 0 进程。
- [ ] 在 Native 模式（含 Build / Guarded / YOLO）下，Native 与 Antigravity 会话操作原生应用（如计算器/记事本）均免逐次确认弹窗：首次调用自动懒起唯一单例 `serve` + `mcp`，后台静默完成不抢焦点且显示虚拟光标；聊天框均渲染为原生 CUA 卡片（无 raw MCP JSON，回复不吐内部黑话）。
- [ ] 在 Intent 模式下，主会话（Native / Antigravity）不直接调 `apps` / `computer`，而是派发执行 Worker（只弹一次 Worker 派发确认卡），获批后 Worker 内部完成整套「看 + 操 + 验」免审批直跑。
- [ ] 长列表窗口测试 `scroll_until`：1 轮自动翻页并在命中或触底时停止，返回带新鲜 `element_token` 的高清截图与翻页卡片摘要；翻页中途点「停止」立即截断。
- [ ] 操作一个需前台的应用/遮挡区域：收到 `background_unavailable` 后不原地死循环，按原版规则换语义元素或以 `delivery_mode: "foreground"` / `foreground_fallback: true` 完成并自动恢复原前台。
- [ ] 多步批处理中途点击聊天框「停止」：动作立即截断，不再继续执行剩余步骤。
- [ ] 静置超过 3 分钟：任务管理器确认 `cua-driver.exe` 彻底退出（0 MB）；在同一老会话里再次要求操作原生应用，透明重拉并成功执行，不报连接断开。

### 3. MiniSkydive 独立可选扩展与独立画笔 3 分钟回收
- [ ] 「设置 → MiniSkydive」一键安装并开启 → `Alt+Shift+Space` 唤出横栏 → 打字与 LIVE 语音（SenseVoice 懒启无 WinError 1225）+ 物理 `Esc` 急停 + 开着 `Alt+D` 画笔圈选被 MiniSkydive 实时看见均正常；隐藏超过保活时间后 Python 进程与浮条渲染进程均彻底消失；关闭总开关立刻清进程与快捷键；卸载清空目录且重启保持未安装态。
- [ ] 按 `Alt+D` 打开画笔再关闭：3 分钟内再按秒出；静置超过 3 分钟后渲染进程数回落（已 `destroy()`），再次按 `Alt+D` 正常重建可用。

### 4. Antigravity 与侧边栏浏览器浑然一体
- [ ] 右侧边栏打开 `http://localhost:<port>`，向 Antigravity 发“右边页面主标题是什么”：无需贴 URL 即可直接知道当前页面；聊天用户气泡只显示原话。
- [ ] 让 Antigravity 调试本地前端页面：自动调用 `zcode_browser_open` 滑出侧边栏 IAB（不碰 `cua_driver`），连续打开同域名 URL 复用同一 Tab（不叠新 `<webview>`），`zcode_browser_ax` 批处理一步到位，聊天框全部渲染为原生浏览器卡片。
- [ ] 把「默认浏览器」设为未连接的 Chrome：Antigravity 明确报错并指引设置页，不静默切 IAB。

### 5. 退出零残留
- [ ] 在 MiniSkydive、`cua-driver`、SenseVoice、画笔均处于活跃或热保活状态时退出 Zeno：2.5 秒内干净退出，任务管理器 0 `cua-driver.exe`、0 `python.exe`、0 孤儿 `sherpa-onnx` 进程。
