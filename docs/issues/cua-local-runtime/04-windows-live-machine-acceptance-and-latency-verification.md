# 04: Windows 真机端到端闭环验收与延迟体感验证

Status: ready-for-human
Spec: [docs/specs/cua-local-runtime-and-realtime-voice-ink.md](../../specs/cua-local-runtime-and-realtime-voice-ink.md)
Blocked by: [01-cua-driver-upstream-protocol-alignment-and-one-click-install.md](./01-cua-driver-upstream-protocol-alignment-and-one-click-install.md), [02-local-sensevoice-sherpa-onnx-one-click-install-and-daemon.md](./02-local-sensevoice-sherpa-onnx-one-click-install-and-daemon.md), [03-default-low-latency-voice-command-and-live-ink-streaming.md](./03-default-low-latency-voice-command-and-live-ink-streaming.md)

## 目标

在真实 Windows 桌面环境下端到端验收 `cua-driver.exe` 一键安装、`SenseVoice-Small int8` 本地离线语音一键安装、默认低延迟「边说边画」指挥、后台优先操控与小浮窗任务条四按钮联动，并记录真实首字/首步延迟与稳定性证据，避免仅停留在 mock 单测。

## 真机验收清单

1. **`cua-driver.exe` 一键下载与诊断**：
   - 清理本机 `{dataBaseDir}/.zcode/tools/cua-driver/` 后打开 **设置 → 电脑控制**：驱动诊断明确显示「未安装」而非 `ENOENT \\.\pipe\...`；
   - 点击「一键下载安装」：观察进度条、可取消重试；装完自动显示「驱动可用 + 版本 + UIA/WGC 能力」，确认无 AGPL `cua-perception` 加载且 `NOTICE.txt` 存在；
   - 3 分钟空闲后任务管理器确认 `cua-driver.exe` 自动退出释放；退出 Zeno 时确认无残留孤儿进程。
2. **后台优先真实软件操控与小浮窗任务条**：
   - 在主窗发指令：`用电脑操作打开记事本，等待 10 秒后输入 hello`；
   - 核实后台 UIA/`PostMessage` 不抢主窗焦点、目标窗口被遮挡时虚拟光标按红线 0ms 隐藏（不穿墙）；
   - 按 `Alt+Space` 打开小浮窗，验证顶部 CUA 任务条依次点击 `[暂停]` → `[继续]` → `[画笔纠偏]` → `[停止]` 全部真实生效，且任务管理器无第二个 Local Host。
3. **`SenseVoice-Small int8` 可选一键下载与离线识别**：
   - 在 **设置 → 电脑控制 → 语音输入服务** 切换为 `本地离线（SenseVoice-Small）`，点击「一键下载」并验收进度、取消与装完即用；
   - 断网或退出官方账号状态下，分别在主输入框、小浮窗与画笔内点击麦克风说话，确认实时出字流畅、零 API Key 需求、切回「官方」或空闲 3 分钟后本地进程自动回收、点击「卸载清理」释放磁盘。
4. **默认低延迟「边说边画」实时喂帧与改口打断**：
   - 在 **设置 → 键盘快捷键 → 全局与画笔快捷键** 核对 `Alt+Space` / `Alt+D` / `B` / `Alt+Shift+Space`（桌面语音指挥）均可自定义且立即生效；
   - 触发桌面语音指挥并同步在屏幕画圈，边说「点我圈出来的这个按钮」，核实未手动点发送前实时标注帧已进入执行大脑并开始执行；中途改口「算了，改为往下滚动」核实 0ms 软取消旧步骤并转向；
   - 说包含「删除 / 发送 / 付款」的句子，确认在说完 `final` 与授权前绝不误触发不可逆动作；
   - 普通无 CUA 时的 `Alt+D` 静态提问确认 0 启动 `cua-driver` 与 `cuaBrainService`。
5. **实测指标记录**：
   - 在本文件 `## Comments` 中记录本机实测的：① 本地 `SenseVoice` 首字 partial 延迟；② 零 LLM 快路径响应耗时；③ System 1 首步操作耗时；④ 发现的兼容性或误触发问题清单。
