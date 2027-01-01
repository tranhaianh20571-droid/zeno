# 统一悬浮画笔对话条、静默定格标注与单轮任务计时重置

Status: ready-for-human

> 2027-01-01 进度备注：开发实施票 01–06 已全部完成并通过主工作区全量类型检查、Lint、架构门禁、陈旧文案检查与工程测试；仅剩票 07（Windows 真机交互手感、性能与打包验收）待人工核验。

## Problem Statement

用户在桌面端使用 Zeno 的独立单屏画笔、后台小浮窗与上下文统计小圆圈时，面临五类彼此交织的核心痛点：

1. **画笔标注悬浮弹出层时焦点冲突**：当用户想用画笔圈画上下文小圆圈弹窗、网页下拉菜单、右键菜单或 Tooltip 等瞬态浮层时，切入画笔会夺取焦点并中断底层鼠标悬停，导致悬浮层瞬间消失；留在鼠标穿透态又无法落笔，且容易误点底层网页或应用控件。
2. **两套独立辅助窗口割裂且模型切换失效**：后台小浮窗与画笔底条分为两个独立置顶窗口，不仅多占一个渲染进程与额外内存，界面上还重复出现两套入口；同时独立小浮窗仍沿用旧版会话模型切换接口且报错后在已关闭菜单内静默回滚，导致用户在小浮窗切换模型或思考强度没有实际效果。
3. **顶部常驻调色栏遮挡画面且交互不够顺手**：唤出画笔时屏幕上方默认弹出较长的调色工具条，遮挡阅读与标注区域；用户希望在画笔/定格态直接于空白处右键弹出紧凑工具与颜色选单，且不劫持外部第三方软件的普通右键。
4. **空白画布仍强制附带全屏截图**：当用户已完成前几张标注图暂存、只想在底部条补充一段纯文字说明时，发送仍会无条件抓取一张无批注的全屏截图附带发出，污染消息并浪费视觉 Token；而用户确实想在无批注时发当前屏幕图时，又缺少所见即所得的可控入口。
5. **上下文小圆圈的「模型用时 / 工具用时」整会话无限累加**：长会话运行几十上百轮后，模型用时与工具用时累加至数万秒，失去观察单次任务耗时的参考价值；用户希望任务完成后保持展示本次耗时，待下一次新任务开始时自动从零重新计时。

## Solution

将独立的后台小浮窗彻底退役并融入唯一辅助悬浮窗，打造「**收起时为美观克制的两层胶囊输入条、向上一键展开为 Zeno 内部同源会话抽屉、按 `Alt+X` 静默定格画面进入全屏画笔**」的一体化悬浮工作台，同时将上下文小圆圈的模型/工具用时收口为单轮重置口径，并完成提示词、内置技能、设置页、快捷键与 10 套多语言的端到端兼容：

- **静默定格底图（沿用 `Alt+X`）**：隐藏态按 `Alt+X` 时，主进程保持穿透且不抢焦，先抓取当前原屏帧，再铺为画布底层背景进入画笔态。可见态按 `Alt+X` 立即解冻并热保活隐藏；在鼠标态不隐藏续画使用底条画笔按钮或穿透态中键。
- **目标会话记忆**：显式选择由悬浮窗带 `openSequence` 上报 Main，Main 记忆跨隐藏和空闲回收而保留；下次 `Alt+X` 唤出按完整 workspace 身份查询 Host 会话元数据，只有明确不存在或未选过才回退主窗默认目标，暂时不可验证不覆盖记忆。
- **隐藏顶部大调色条 + 右键快捷选单 + 穿透态可选中键**：进入画笔默认不弹出上方长调色栏；画笔/定格态单击画布空白处右键即在光标旁弹出紧凑选单（鼠标/画笔/标签/橡皮、4 快捷色、撤销/重做/清空、切实时画布与精细调色）；穿透态不劫持第三方应用普通右键，而是提供可开关的「鼠标中键」静默定格并呼出同一快捷选单，兼顾纯鼠标单手操作。
- **所见即所得按需发图**：画布有笔迹或标签时按 `Enter` / 发送自动合成标注图（有定格底图直接复用，零二次抓屏）；画布空白时默认只发纯文字与附件区已有内容，绝不强抓空白全屏图；底部条提供 **📷 截当前屏** 图标按钮，一键将干净当前屏（或当前定格帧）放入可见附件缩略条，点击可居中放大确认、点 `×` 可随时移除。
- **统一悬浮条 + 向上展开的 Zeno 会话抽屉**：退役独立小浮窗窗口与第二个辅助渲染进程。收起态保留目标会话选择器（含悬停摘要预览、新建与切换会话）与克制美观的两层胶囊，支持粘贴/拖拽/选择上传图片、视频与任意文件，支持 `Native`/`Intent` 模式切换、直连 V4 模型配置协议切换模型与思考强度，以及上下文小圆圈；点击展开或按 `Alt+Space` 从胶囊正上方平滑拉起完整 Zeno 同源 V4 会话抽屉（完整复用 `ConversationRowView` + `GenUiMessageResponse`，支持普通 Markdown/代码/Mermaid/LaTeX、图片/视频/文件渲染与居中大图预览、**`::visualize` Gen UI 交互沙盒视图**、工具卡、流式输出与停止、**全套 V4 权限与问答审批卡**及在主窗打开）。隐藏（`Alt+X` / `×` / 双击 `Esc`）为热保活隐藏而非立刻销毁，主进程记住隐藏前最后选定的目标会话与抽屉展开记忆；再次按 `Alt+X` 或 `Alt+Space` 唤出时严格恢复隐藏前目标会话，**不受 Zeno 主窗口期间切换会话或项目的影响**。
- **单次任务重置计时**：主窗口、子代理侧栏与统一悬浮条共用的上下文小圆圈保留「模型用时」与「工具用时」，改为展示最新一次非控制轮次的任务耗时——任务进行中从 0 实时递增，完成后保持展示，下一次新任务开始时自动从 0 重新计时。

## User Stories

1. As a desktop user annotating a hover popover or dropdown menu, I want pressing `Alt+X` to silently freeze the current screen before the overlay takes focus, so that the transient popup stays visible on screen while I draw without accidentally clicking underlying webpages.
2. As a desktop user finishing or cancelling an annotation, I want exiting draw mode, unfreezing, or completing a stage/send action to immediately discard the frozen frame and return to normal live screen interaction, so that I do not get stuck on a stale screen or waste memory.
3. As a desktop user annotating a live changing screen (such as a video or animation), I want an action inside the brush quick menu to switch from frozen backdrop to live transparent canvas without leaving draw mode, so that both frozen popups and live screens are supported.
4. As a desktop user entering draw mode, I want the large top palette toolbar to stay hidden by default, so that the top of my screen remains clean and unobstructed.
5. As a desktop user drawing on screen, I want right-clicking any blank area of the canvas to pop up a compact tool and color menu right at my cursor (Mouse, Pen, Label, Eraser, 4 quick colors, Undo/Redo, Clear, Live/Freeze toggle, and Detailed Palette), so that I can switch tools effortlessly with minimal mouse travel.
6. As a desktop user in mouse pass-through mode browsing external apps (such as Chrome, VS Code, or WeChat), I want normal right-clicks to remain 100% untouched by Zeno, so that Zeno never interferes with native context menus.
7. As a desktop user who prefers mouse-only switching while the floating bar is visible in pass-through mode, I want an optional middle-mouse-button trigger (configurable in Screen Ink settings) to silently freeze the screen and pop up the quick brush menu at my cursor, so that I can enter drawing without touching the keyboard.
8. As a desktop user sending a follow-up text message after staging screenshots, I want an empty canvas to send text and existing attachments only without capturing a blank full-screen screenshot, so that I do not attach useless images or waste vision tokens.
9. As a desktop user who wants AI to see my current screen without drawing any marks, I want a dedicated one-click capture-screen button (`📷`) on the floating bar that adds the clean current screen (or active frozen frame) into the visible attachment thumbnail strip, so that I can preview, zoom, remove, or send it with full certainty.
10. As a desktop user reviewing staged screenshots or uploaded images in the floating bar, I want clicking any image thumbnail to open a centered zoomable lightbox preview and clicking its remove icon to delete only that item, so that I can inspect attachments before sending.
11. As a desktop user working outside the main Zeno window, I want a single unified floating bar instead of both a separate mini-window and a separate ink bar, so that my desktop stays tidy and uses fewer processes and less memory.
12. As a desktop user using the unified floating bar while collapsed, I want it to remain visually refined and uncluttered with a clean two-row capsule that keeps the target session picker (with hover message preview, session switching, and new session creation), single-line input, file/image/video upload (`+`, paste, drag-and-drop), `📷` capture-screen, voice, send/stop, `Native`/`Intent` toggle, model + reasoning-effort selector, context usage ring, brush entry, and expand-drawer toggle.
13. As a desktop user wanting to read replies or inspect full conversation context without opening the main window, I want clicking expand or pressing `Alt+Space` to smoothly reveal a Zeno-native conversation drawer directly above the floating bar showing messages, rendered images/videos/files with zoom preview, tool cards, streaming output, stop control, and approval cards, so that it feels consistent with Zeno's main session experience.
14. As a desktop user switching models or reasoning effort from the unified floating bar, I want changes to dispatch through the authoritative V4 model-config command path and stay bi-directionally synchronized with the main window and active/draft session, so that switching models actually takes effect and never silently snaps back.
15. As a desktop user drawing while the conversation drawer is expanded, I want entering draw/freeze mode to temporarily tuck the drawer away without losing its session state or scroll position, so that the drawer never blocks my screen annotation and restores seamlessly afterward.
16. As a desktop user dragging the floating bar by its 6-dot drag handle, I want dragging to preserve my current mouse/pen tool state and never accidentally trigger pen strokes, so that repositioning the bar feels predictable.
17. As a desktop user checking session performance in the context usage ring (across main window, subagent side pane, and unified floating bar), I want Model Time and Tool Time to reflect the latest single task turn—holding the completed duration after a task finishes and automatically resetting to 0 when the next task starts—while keeping Average TTFT, Output Speed, Cache Hit Rate, Context Capacity, and Turn/Step counts intact.
18. As a desktop user configuring settings and shortcuts, I want obsolete standalone mini-window toggles and outdated shortcut descriptions removed or updated cleanly across General, Screen Ink, Shortcuts, Settings Search, and all 10 supported locales while preserving backward compatibility with existing saved settings files, so that settings accurately reflect what Zeno actually provides.
19. As an AI agent operating inside Zeno (both Native and Antigravity engines), I want system prompts, bundled skills, and repository instructions to accurately describe the unified Screen Ink floating conversation bar and current single-YOLO/Intent governance without referencing the retired standalone mini-window or removed execution policies, so that guidance given to users is never stale or contradictory.

## Implementation Decisions

### 1. 单一辅助悬浮窗架构与状态所有权（退役独立小浮窗）

- **唯一进程与连接边界**：物理退役独立的后台小浮窗窗口控制器与独立小浮窗渲染入口，桌面端最多同时存在 **1 个辅助悬浮窗 Renderer 进程**，经单条 Host `AttachServicePort` 共享主窗口 Local Host 会话投影与服务；严禁新建独立 Local Host、CLI 或常驻后台守护进程。关闭并闲置 3 分钟后销毁窗口与端口，回归 0 进程、0 MB 占用。
- **状态唯一所有者划分**：
  - **Desktop Main（统一悬浮窗控制器）**：唯一拥有悬浮窗实例生命周期、窗口双形态几何与位置记忆、全屏/局部模式切换、鼠标穿透管理器、静默定格抓屏、全局快捷键（`Alt+X` / `Alt+Space`）、中键上升沿检测、多图暂存草稿箱、以及向主窗广播悬浮层可见性（用于侧边栏全视图浮动输入框互斥隐藏）。
  - **主窗口 Local Host**：唯一拥有会话列表、消息投影、V4 模型与思考强度配置、治理模式（`Native` / `Intent`）、附件存储与审批交互；统一悬浮窗只作为第二个客户端投影和命令入口，不维护第二套权威会话配置。
  - **统一悬浮窗 Renderer**：仅拥有局部 UI 状态（抽屉展开/收起、画笔文档与撤销栈、当前定格背景显示引用、右键快捷菜单锚点、未提交输入框草稿与待发送本地附件、大图灯箱状态）。

```mermaid
stateDiagram-v2
    [*] --> Hidden
    Hidden --> MouseCollapsed: 外部触发显示底条（恢复记住的目标会话）
    Hidden --> MouseExpanded: Alt+Space（唤出并展开记住的目标会话抽屉）
    Hidden --> DrawFrozen: Alt+X（先静默抓原屏帧，再展全屏开画；锁定隐藏前目标会话）

    MouseCollapsed --> MouseExpanded: 点击展开 ▲ / Alt+Space
    MouseExpanded --> MouseCollapsed: 点击收起 ▼ / Alt+Space

    MouseCollapsed --> DrawFrozen: 点击底条 ✏️ 画笔 / 穿透态中键（静默抓屏后开画）
    MouseExpanded --> DrawFrozen: 点击底条 ✏️ 画笔（暂收抽屉不卸载 + 静默抓屏）

    DrawFrozen --> DrawLive: 右键菜单「切实时画布」（清定格帧留画笔态）
    DrawLive --> DrawFrozen: 右键菜单「定格画面」（静默抓屏）

    DrawFrozen --> MouseCollapsed: 暂存/发送完成 / 右键切鼠标 / Esc（解冻清帧；若隐藏前未展开）
    DrawFrozen --> MouseExpanded: 暂存/发送完成 / 右键切鼠标 / Esc（解冻清帧并恢复隐藏前/画前展开的抽屉）
    DrawLive --> MouseCollapsed: 暂存/发送完成 / 右键切鼠标 / Esc
    DrawLive --> MouseExpanded: 暂存/发送完成 / 右键切鼠标 / Esc

    DrawFrozen --> Hidden: Alt+X（解冻清帧并隐藏热保活，记住当前目标会话与抽屉意图）
    DrawLive --> Hidden: Alt+X（隐藏热保活，记住当前目标会话与抽屉意图）
    MouseCollapsed --> Hidden: Alt+X / 双击 Esc / 关闭按钮 × / 3 分钟空闲销毁
    MouseExpanded --> Hidden: Alt+X / 双击 Esc / 关闭按钮 ×（记住抽屉展开态与目标会话）
```

- **隐藏热保活与目标会话独立记忆（2027-01-01 锁死口径）**：
  - 底条目标会话选择器与上方拉起的会话抽屉共用唯一一份目标会话状态（`lastSelectedTargetSession`），由 Desktop Main 持有记忆（跨热保活隐藏及 3 分钟空闲销毁均保持，直到应用重启或该会话已删除）；
  - 仅在「首次启动从未在悬浮条主动选择过会话」或「上次记住的会话已不存在」时，才回退对齐 Zeno 主窗口当前会话（主窗在草稿态则对齐当前工作区草稿）；
  - 一旦隐藏（`Alt+X` / `×` / 双击 `Esc`），即便用户随后在 Zeno 主窗口切去了其他会话或项目，再按 `Alt+X` 或 `Alt+Space` 唤出悬浮层时，**必须严格回到刚才隐藏之前正在使用的那个目标会话与抽屉展开/草稿上下文**，绝不被主窗口的当前会话强行覆盖。
  - `Alt+X` 始终保持纯粹的「显隐切换」手感：隐藏态按 `Alt+X` 静默定格进入画笔（若隐藏前抽屉是展开的，画图期间暂收，退出画笔切回鼠标时自动恢复展开）；可见态（无论画笔态还是鼠标态）再按 `Alt+X` 立即解冻并隐藏热保活。鼠标态不隐藏、继续画一笔时使用穿透态鼠标中键或点击底条 `✏️` 按钮。

### 2. 双形态窗口几何策略（路线 A）与弹出层包络安全

- **平时局部窗口（`MouseCollapsed` / `MouseExpanded`）**：非画笔态且未打开全屏灯箱时，窗口按实际内容包络动态收缩为置顶无边框局部窗口（收起态为紧凑两层胶囊尺寸，展开态为可拖拽调整宽高并持久化的抽屉+底条包围盒），平时 **< 5 MB GPU 纹理、0 透明穿透误差、拖拽文件上传与中文 IME 100% 原生**。
- **瞬时全屏形态（`DrawFrozen` / `DrawLive` / 全屏大图灯箱）**：进入画笔/定格态或点击缩略图打开居中放大灯箱时，瞬时扩展窗口至主屏工作区/全屏边界；退出画笔或关闭灯箱后立刻恢复局部窗口几何并释放全屏缓冲。
- **局部窗口内弹出层防裁剪**：收起态打开会话下拉列表、模型与思考强度菜单或上下文小圆圈卡片时，若当前局部窗口高度不足以容纳弹层，主进程在弹层打开期间按需向上临时扩展窗口透明安全区并仅对交互元素保留命中，关闭弹层后自动缩回，确保视觉无裁切且不误拦底层操作。
- **画笔切回鼠标立刻释放并归还焦点（滚轮无需先点屏即可滚动，2027-01-01 补充）**：
  - 根因：此前画笔切回鼠标态仅设 `setIgnoreMouseEvents(true, { forward: true })`，但全屏透明窗仍占着 OS 前景焦点且未调用 `blur()`，导致 Windows 下直接滚动鼠标滚轮被透明窗吞掉或无法路由到底层网页/应用，必须先点一下屏幕把焦点切走后滚轮才生效。
  - 修复规则：在画笔聚焦 `penWindow.focus()` 前，Windows 侧通过既有按需加载的 `user32.dll`（`GetForegroundWindow`）记录进入画笔前的外部原前台窗口句柄；从画笔态切回鼠标态（或隐藏）时，在按路线 A 收缩为局部窗口的同时，显式调用 `penWindow.blur()` 并在 Windows 上将前台焦点归还给仍有效且可见的原前台窗口（绝不在用户主动点击悬浮条输入框时错误失焦），确保切回鼠标后无需先点击屏幕、鼠标滚轮立即可滚动底层页面与应用。

### 3. `Alt+X` 静默定格底图、右键快捷菜单与穿透态鼠标中键

- **静默定格严格时序**：
  1. 触发瞬间（隐藏态的 `Alt+X`、鼠标态的底条画笔按钮或中键，或画笔态的重新定格），在**绝不抢占前台焦点、绝不关闭穿透**的前提下，若悬浮窗自身可见则先短暂开启内容保护排除自身，调用现有主屏抓图通道抓取当前帧；
  2. `触发 → Main 抓屏并恢复内容保护 → Renderer 铺设底图并回执帧 ID → Main 退出穿透、显示/聚焦 →（中键）Renderer 在光标旁打开菜单`。Main 持有在途帧和帧 ID，仅在画布订阅后传递图片；渲染层持有可撤销的显示引用。关闭或切回鼠标会作废在途帧，过期回执不改变窗口状态，抓屏失败保持原模式。
  3. 携带定格底图提交标注时，直接用「定格底图 + 笔迹/标签层」合成输出，跳过二次抓屏；
  4. 解冻、切回鼠标、切换实时画布或关闭窗口时，同步撤销 Object URL / 清空字符串引用，保证位图内存即时归零。
- **默认隐藏顶部大调色条 + 右键快捷菜单**：
  - 顶部横条工具栏默认不渲染（`showTopToolbar` 默认 `false`），保留单键 `B`（及右键菜单内「精细调色…」项）按需唤出精细画笔粗细/荧光笔/自定义色板面板；
  - 画笔/定格态下在任意空白画布区域单击右键（或中键），在光标旁（自动视口夹紧）弹出紧凑快捷选单，包含：工具切换（鼠标/画笔/标签 `T`/橡皮）、4 个快捷色圆点（复用持久化快捷色配置）、画布操作（撤销/重做/清空/切实时画布或重新定格/精细调色）；点击任一项立即生效并收起，单击外部或按 `Esc` 立即收起。
- **穿透态鼠标中键（零全局低级钩子）**：
  - 绝不劫持外部第三方应用普通右键，也不安装全局 `WH_MOUSE_LL` 低级鼠标钩子；
  - 新增持久化设置项 `cuaInkMiddleClickToggle`（布尔值，默认 `true`，归入「设置 → 画笔」）；
  - 当该开关开启且悬浮窗处于可见鼠标穿透态时，Windows 侧通过现有按需加载的 Win32 绑定复用穿透态轮询检测鼠标中键上升沿（悬浮窗隐藏或关闭时零轮询）：命中上升沿后，主进程先静默抓取当前原屏帧作为定格底图，再展开画笔层并在当前光标位置直接弹出同一套快捷选单；非 Windows 平台或关闭开关时静默禁用，不影响画笔快捷键与底条按钮。

### 4. 所见即所得按需发图规则、键盘 `Enter` 统一暂存/连按发送与鼠标双按钮

- **键盘 `Enter` 统一规则（单按暂存 / 400ms 连按两次发送全部内容，零误发空白全屏图）**：
  - **有屏幕标注（存在笔迹或标签，无论输入框有无文字）**：按 1 下 `Enter` 合成标注图 + `<screen_annotation>` + 文字说明放入暂存区（有定格底图直接复用，零二次抓屏；按 `cuaInkAutoClearAfterSend` 自动清屏并在 400ms 窗口后回鼠标态）；400ms 内连按 2 下 `Enter` 等待首次暂存确认后，把**全部暂存区内容与附件（含所有标注图、纯文字暂存段、📷 截屏图及上传/粘贴/拖放的图片、视频与任意文件）**一次性发送（即使开启自动清屏使第 2 下时画布已空，仍由第 2 下直接命中连按发送，绝不会变成按 3 下）；
  - **有文字、无屏幕标注**：按 1 下 `Enter` 放入暂存区并清空当前输入框，400ms 内连按 2 下 `Enter` 等待暂存落定后把全部暂存区与附件内容一起发出；**无标注时绝不抓屏、不发图，也不套 `[Image: ...]` / `<screen_annotation>` 带图大格式**，而是写入「纯文字暂存条目」，在拼接发送文本时仅做简洁隔断（如 `---` 分隔线 + 原始文字，且不计入图片张数与 `#1` 编号；当暂存区 0 张图时省略 `[Image: ...]` 头，单条纯文字直接输出原文，多条用 `---` 隔断）；
  - **无文字、无屏幕标注（输入框为空且画布空白）**：按 1 下 `Enter` 不发送（仅开启 400ms 连按窗口）；400ms 内连按 2 下 `Enter` 时，若暂存区 / 附件区 / 文字框存在此前暂存的任意内容（含标注图、纯文字段、📷 截屏图、图片/视频/文件），则一次性全部发出（零额外抓屏）；若全部区域均为空，则**静默不发**（不抓屏、不报错、不跳转状态）；
  - **无标注主动发全屏图**：输入条保留独立 **📷 截全屏** 图标按钮，点击时若存在定格底图则直接采用该定格帧，否则静默抓取当前干净主屏，作为普通图片缩略图加入输入条上方的可见附件预览条。
- **鼠标操作拆分（免双击，简洁美观、主次分明）**：
  - 鼠标点击不再复用单一按钮的双击手势，而是在输入主行右侧拆为两个统一尺寸、遵守 `DESIGN.md` 的紧凑图标按钮（不堆砌文字标签，提供清晰 Tooltip 与 `aria-label`）：
    1. **「放到暂存」轻图标次按钮**（次级透明样式，如 `ArrowDownToLine` / `ListPlus`，Tooltip「放到暂存（Enter）」）：有屏幕标注时合图暂存；有文字无标注时简单 `---` 隔断纯文字暂存（不抓屏不发图）；当前既无标注又无新输入文字时置灰禁用（📷 截屏图与上传的图片/视频/文件本身已在附件条中）；
    2. **「直接发送」实心圆角主按钮**（`↑`，运行中切换为 `■` 停止，Tooltip「直接发送（双击 Enter）」）：**单击 1 下直接发送**——若当前画布有标注或输入框有文字，先按同规则（有标注合图 / 纯文字简单隔断不发图）合并进本次提交，再连同暂存区全部已有条目与全部图片/视频/文件一次性发出；若当前为空但暂存区/附件区有内容，单击直接发出；全部为空时置灰禁用、点击不发。
- **统一附件与暂存模型**：将画笔暂存标注图、纯文字暂存分段（紧凑文字胶囊展示摘要，支持单项 `×` 移除）、📷 截全屏图，以及用户通过 `+` 按钮、剪贴板粘贴或系统拖放加入的**图片、视频与任意文件**统一呈现在悬浮条上方的紧凑预览条中；`ScreenInkStagedDraftEntry` 通过可选 `kind?: "annotation" | "text"`（默认 `"annotation"` 向后兼容）区分带图标注与纯文字分段（纯文字条目不携 `composite` 与 `<screen_annotation>`，投递时仅参与文本拼接）；图片点击打开居中缩放灯箱预览（复用既有 `ImagePreviewDialog`），视频与文档展示清晰紧凑文件胶囊，所有条目支持单项 `×` 移除。视频能力读取目标会话模型和 Host 模型目录；不支持时预先说明视频内容会被模型请求省略，但像主窗一样保留消息中的附件引用，最终能力裁决仍由原 V4 投递链路负责。
- **提交与清理边界**：Main 继续唯一持有共享暂存草稿快照（含带图标注与纯文字分段）；悬浮 Renderer 持有当前未暂存正文、📷 手动截屏和本地待发文件。连续两次 `Enter` 或点击「直接发送」主按钮时，合并当前正文/标注 + Main 暂存快照 + 全部本地图片/视频/文件，经既有 Desktop Host attachment 和 V4 附件管线得到接受回执后才按 ID 清理已提交条目，失败保留草稿；手动截图使用静默抓屏，不改变当前模式；跨唤出序号的抓图结果不追加到新上下文。

  ```text
  Enter×1 / 点「放到暂存」─ 有批注 → 定格帧或主屏 → 合图 + <screen_annotation> → Main 暂存 ACK
                        ├─ 有文字无批注 → 不抓屏不发图、简洁 --- 隔断纯文字 → Main 暂存 ACK
                        └─ 空画布空输入 → Enter×1 仅开 400ms 窗口 / 鼠标按钮禁用
  Enter×2 (400ms) / 点「直接发送 ↑」─ 等待在途暂存或合并当前内容 + Main 暂存快照 + 全部本地图/视频/文件
                                    → 全空则静默不发；非空则走同一 Host V4 提交 → ACK → 按 ID 清理
  📷 截全屏 / 选择 / 粘贴 / 拖放 → Renderer 本地附件条（一并随 Enter×2 或直接发送发出）
  ```

### 5. 美观克制的统一悬浮条、上方 Zeno 会话抽屉与 V4 协议收口

- **美观与克制原则（遵守 `DESIGN.md` 与 `text-ui-*` 体系）**：避免堆砌信息与喧宾夺主，采用与 Zeno 主输入框同视觉语言的两层圆角半透明卡片：
  - **第一行（输入主行）**：`[⋮⋮ 6点拖拽手柄（拖拽不切工具态）]` `[💬 目标会话选择器 v（保留当前会话标题、悬停摘要预览、项目/分组/最近更新筛选与新建会话）]` `[弹性单行输入区]` `[📷 截全屏]` `[🎤 语音]` `[放到暂存（轻图标次按钮）]` `[直接发送 ↑ / 停止 ■（实心主按钮）]`；
  - **第二行（28px 轻量控制栏）**：左侧 `[+ 上传附件]` `[Intent / Native 切换]` `[✏️ 画笔入口]`；右侧 `[上下文小圆圈]` `[模型 · 思考强度选择器]` `[▲ 展开 / ▼ 收起会话抽屉]`；
  - 宽度收窄时按优先级优雅折叠次要文字标签（保留图标与 `title`/`aria-label`），确保关键操作零裁切、零横向滚动条。
- **上方展开 Zeno 会话抽屉**：**强制复用主窗同源的 V4 消息流与交互审批组件**（绝不降级为简化纯文本/精简 Markdown 渲染器）：
  - 消息流渲染：复用 `ConversationRowView` + `GenUiMessageResponse`（完整支持虚拟滚动、Markdown/代码、Mermaid、LaTeX 公式、图片/视频/文件气泡与居中大图灯箱预览、**完整的 `::visualize` Gen UI 交互沙盒视图与事件回传**、工具执行卡、思考折叠、流式生成与停止）；
  - 权限与问答审批：复用主窗同源的全套 V4 交互审批组件（命令运行确认卡、纯文档修改总卡、Worker 批量派发确认卡、`AskUserQuestion` 多选问答卡），用户在拉起的抽屉内即可直接点选批准/允许本轮/拒绝/回答，结果实时同步主窗；
  - 顶栏轻操作：在主窗打开、拖拽边缘调宽高、置顶图钉、关闭；展开态与收起态共享同一目标会话实例，切画笔时仅视觉折叠隐藏抽屉、绝不卸载状态。
- **彻底修复切换模型失效**：废弃旧小浮窗调用的 legacy 模型切换路径，统一复用主窗 V4 权威命令 `switchModelConfig`（携带 `provider`、`model`、`thought`）与 `switchCollaborationMode`，并持续订阅 V4 会话配置投影，确保悬浮条与主窗在已有会话、冷会话与新建草稿态下均双向实时同步，切换失败时在可见位置给出明确轻提示而非藏在已关闭菜单内静默回滚。

### 6. 上下文小圆圈「模型用时 / 工具用时」单轮重置

- 上下文小圆圈在主窗口、子代理侧栏与统一悬浮条三处继续保留「模型用时」和「工具用时」展示项，但前端聚合逻辑从“跨会话全部轮次累加”改为“取**最新一次非 `controlOnly` 任务轮次**的 `modelDurationMs`、`modelDurationEstimated` 与 `toolDurationMs`”。
- 规则细节：
  - 任务进行中：随本轮运行实时从 0 递增（扣除审批/交互等待与并行工具并集规则保持不变）；
  - 任务结束后：保持显示该次已完成任务的耗时，不被后续 `controlOnly` 控制轮清零；
  - 下一次新任务开始时：自动切换为新一轮的实时耗时（即从 0 重新计时）；
  - 平均缓存命中率、上下文容量、平均首字（TTFT）、输出速度与轮数/步数保持现有会话级口径不变；底层存储表与协议字段零变更。

### 7. 全链路兼容收口（提示词 / 技能 / 设置页 / 快捷键 / 多语言 / 收缩迁移）

- **提示词兼容**：同步更新原生 Desktop 环境上下文与 Antigravity Host 静态提示词片段，准确表述「统一悬浮画笔与对话条（`Settings → Screen Ink`）」且不触发 Computer Use，保持工具 Schema 零变更以保护 Prompt Cache。
- **内置技能与 AI 介绍文档兼容**：同步更新配置引导技能（`zcode-configuration-guide`）与仓库指令文档（`AGENTS.md`），移除已过时的“自动弹出独立小浮窗”和旧多策略（`Build / Guarded`）表述，统一对齐单一 `YOLO` 策略、统一文件编辑总卡与统一悬浮画笔对话条。
- **设置页、快捷键与多语言兼容**：
  - **设置 Schema 向后兼容**：保留旧配置键的宽容解析（不因用户旧 `settings.json` 中存在历史小浮窗字段而报错）；
  - **通用设置页**：移除已退役的「后台小浮窗开关」设置行与搜索索引条目；
  - **画笔设置页**：补充「穿透态鼠标中键呼出画笔快捷菜单」开关，更新帮助说明以准确覆盖静默定格、右键快捷选单、📷 按需抓屏与上方会话抽屉；**快捷键配置统一收口到「设置 → 键盘快捷键」**，画笔设置页不另建独立快捷键编辑器（仅提供直达「键盘快捷键」的轻提示/跳转）；
  - **快捷键设置页（全量统一且均可配置）**：在「设置 → 键盘快捷键」统一纳管并支持录制修改/重置/搜索全部悬浮画笔与对话条快捷键——将原小浮窗快捷键更新为「唤出 / 展开悬浮对话（默认 `Alt+Space`）」、画笔快捷键更新为「静默定格并显隐悬浮画笔（默认 `Alt+X`）」、桌面语音指挥（默认 `Alt+Shift+Space`）、清空当前画布笔迹（`cuaShortcuts.inkClear`）、**以及精细调色面板开关（`cuaShortcuts.inkPalette`，默认 `B`）**；移除已不适用的旧独立小浮窗文案，更新内置画笔快捷键只读说明（含右键快捷选单、按需发图、双击 `Esc` 隐藏热保活）；
  - **多语言与架构边界**：全量同步 10 套语言包词条，并按 **expand–contract（先扩展统一悬浮窗与迁移设置/入口，再收缩移除旧独立小浮窗窗口与废弃代码）** 分票实施，确保每张票合入后全仓类型、Lint、架构与受影响工程测试全部通过。

### 8. v4.8.1 真机交互稳定性、双向零闪烁、清晰实底、项目控制面板与全功能接线补强（2027-01-01）

针对 v4.8.0 真机实测暴露的局部窗点穿、展开/切换闪烁、抽屉低对比黑字、模式图标反直觉、新建会话缺项目选择面板以及抽屉交互断点，本节补充并锁定以下强制行为：

- **4 态窗口与穿透解耦（根治点穿与 1px DPI 抖动）**：
  - 将 `mousePassThroughManager` 的「窗口点击穿透（`hitTestPassThrough`）」与「鼠标态后台守护（窗外中键采样、前窗 HWND 采样、双击 `Esc` 隐藏）」解耦：
    - **普通局部窗（`!drawing && !lightbox && !popup`：收起胶囊 / 展开抽屉）**：锁定 `setIgnoreMouseEvents(false)`，胶囊与抽屉本体 100% 永远可点、零 25ms 命中盲区；后台轻量轮询**继续保留**，仅在光标位于局部窗口边界之外时采样 Windows 中键触发静默定格并持续记录 `lastExternalForeground`，同时保留双击 `Esc` 隐藏。
    - **局部弹层安全区（`popup === true`）**：窗口向上扩展透明安全区防裁剪时，仅对窗口内空白透明区域启用 `chromeRects` 穿透。
  - `syncSurface()` **绝不再因 `setBounds` 调用 `clearChromeRects()`**；以 Main 自身维护的 `lastAppliedBounds` 比较是否需要调用 `setBounds`，杜绝 Windows 分数 DPI 下 `getBounds()` ±1px 舍入导致的反复缩窗/清零死循环；`ScreenInkSurfaceChanged` 携带递增版本或在 surface 变化时驱动 Renderer 刷新 `lastRegions` 强制重报。
  - `OVERLAY_POPUP_SELECTOR` 补齐 `[data-slot="popover-content"]`、`[data-slot="select-content"]`；`MutationObserver` 增补 `data-ink-chrome` 属性监听，并跳过处于 `inert` 的隐藏抽屉子树内部变更（避免后台流式输出造成无谓测量空转）。
  - 附件居中灯箱（`lightbox`）退出缩回局部窗走同一不清空 `chromeRects` 的 `syncSurface()` 路径。
- **悬浮横栏移开鼠标零闪烁（`compactSurface` 上下文圆圈点击开关与缩窗去抖，2027-01-01 补强）**：
  - 悬浮横栏（`compactSurface === true`）中的上下文小圆圈 `<ChatContextUsage>`（`◯`）底层 `<Context>` 默认 `HoverCard openDelay={0} closeDelay={0}` 会导致鼠标移出横栏扫过 `◯` 时瞬间触发 `580×88 ↔ 640×560` 扩缩窗与半截卡片闪烁；在 `compactSurface === true` 下将 `◯` 改为**点击展开 / 点击或外部点击、`Esc` 关闭**（不响应悬停自动打开），彻底消除移开鼠标误触闪屏，且点击查看时完整展示统计卡片不被截断；**主大窗（`compactSurface !== true`）保持原有悬停秒开体验完全不变**。
  - `useScreenInkSurfaceEnvelope`（`screenInkOverlayBridge.ts`）在 `popup` 从 `true` 降回 `false` 时增加短去抖（`120ms`）后再通知 Main 缩窗，避免弹层切换或关闭过渡瞬间窗口反复弹跳；`createScreenInkPlacement`（`screenInkOverlayOperations.ts`）在抽屉已展开且当前宽度已足够容纳浮层时避免无谓将 `580` 强制扩宽到 `640` 造成横向抖动。
- **清晰实底外观与主窗同源主题**：
  - 抽屉 `<section>` 改为 **100% 不透明实底 `bg-background` + 显式 `text-foreground` + 清晰边框与阴影**，消除底层高对比文字透出与深色主题下 Markdown 正文继承纯黑色 `#000000` 缺陷；胶囊提升为实底/高不透明度 **`bg-popover` + `text-popover-foreground`**，窗口根容器补上 `text-foreground`。
  - 移除 `screen-ink-overlay.tsx` 误读 `settingService.get().theme ?? "system"` 覆盖主题的逻辑，画笔窗口主题严格由与主窗同源的 `StoreProvider`（`localStorage("zcode-theme")` + `broadcastService`）唯一驱动。
- **画笔 ↔ 鼠标双向零闪烁与展开一步到位**：
  - **消除 DWM 表面重建闪屏**：当 MiniSkydive 未启用时，画笔窗口创建即**常驻 `setContentProtection(true)`**，抓原屏与 📷 截屏均不再在 `false ↔ true` 间反复切换（零 35ms 等待、零 Windows DWM 表面重建闪屏）；仅当用户开启 MiniSkydive 时保留原有按需切换兼容。
  - **独立记录 `capsuleHeight`、去掉抽屉高度过渡动画**：Main 单独追踪收起态胶囊高度（不被抽屉高度污染），展开/收起及画笔→鼠标回到展开态时直接按 `expanded ? capsuleHeight + drawerHeight + 6 : capsuleHeight` **单次 `setBounds` 一步到位**，移除抽屉外层 `transition-[height]`，消灭 150ms 10 连 `setBounds` 卡顿。
  - **方向 A（隐藏 / 鼠标 → 进入画笔）**：隐藏态按 `Alt+X` 抓完原屏后保持隐藏，先 `setBounds(全屏)` 并同时下发全屏 `surface` 与 `frame`，Renderer 等 **`img.decode()` + 双 `requestAnimationFrame`** 确认全屏 1:1 像素提交到 GPU 帧缓冲后再回执 `painted`，Main 随后一次性 `show()` + `focus()`；可见态点 `✎` 或窗外中键时同步扩全屏并配对全屏 `surface + frame`，杜绝定格图压进小窗变形和胶囊瞬移左下角；已可见/已置顶窗口不重复调冗余 `show()` / `setAlwaysOnTop()`。
  - **方向 B（画笔 → 切回鼠标）**：先通知清除定格图并同步落位局部 `surface`，再单次 `setBounds(最终局部窗)` + `blur()` + 归还 `priorForeground`（确保滚轮立即生效），已可见窗口不再冗余调 `showInactive()`；Main 以 `drawing` 作为唯一模式事实源，`freeze.start(!drawing)` 直接以 `!drawing` 判定，且 `SetScreenInkMousePassThrough` 被拒时立即回发权威 `ScreenInkMouseModeChanged` 强制对齐 Renderer。
- **模式按钮直观化与常驻抽屉切换**：
  - 画笔切换按钮改为**固定显示画笔图标 `✎`**：画笔态高亮主色（`bg-primary/15 text-primary`），鼠标态中性默认，Tooltip 明确标示当前模式与点击动作，不再反直觉在画笔态显示鼠标图标。
  - `^` / `v` 展开收起按钮在画笔态与鼠标态**始终显示**；画笔态点击 `^` 自动解冻退出画笔并一步展开抽屉（与 `Alt+Space` 行为一致）。
  - **上方会话抽屉右上角 `×` 仅收起上方抽屉**：点击抽屉顶栏右上角 `×` 只收起上方抽屉、保留下方胶囊常驻（`aria-label` / `title` 对齐「收起会话抽屉」）；下方胶囊右下角 `×` 保持关闭整个悬浮条（热保活隐藏）。
- **新建会话「控制项目的面板」**：
  - 点击 `+` 新建会话（以及处于草稿态 `sessionId === null` 发出首条消息前），提供与主窗口 `ProjectComposerMenu` 同风格的**项目控制面板**：支持搜索项目、切换本地已有项目（带 `✓` 当前项勾选）、创建/打开项目文件夹、以及「不在项目中工作」（调用 `projectService.prepareSession({})` 走默认无项目目录）；发出首条消息生成正式 `sessionId` 后锁定归属项目。
- **抽屉完整可用的 V4 排队队列、消息编辑/回退与链接打通**：
  - `buildSessionBottomDock` 在 `externalComposer` 模式下，队列非空时直接在抽屉底部渲染主窗同源 `<ConversationQueuePanel>`（紧贴胶囊上方），**拖拽排序、`↑ 立即` 插队、删除、恢复、编辑 `✎` 全部真实可用**；
  - 运行态下当输入区/附件区有可发内容（`canSend === true`）时，**同时显示 `■` 停止按钮与 `↑` 发送（排队）按钮**，鼠标点 `↑` 与连按两次 `Enter` 均可顺畅连续排队；
  - 通过 `externalComposer` 补齐编辑/回填闭环：点击排队项 `✎`、历史用户消息「编辑」或「回退」、以及草稿推荐卡片插字时，均能把正文回填进胶囊输入框并聚焦，编辑态在胶囊上方展示「正在编辑排队消息 / 历史消息 · 取消」条，按 `Enter` 或点 `↑` 走 `commitEdit` 保存提交，点取消或按 `Esc` 释放编辑锁并恢复原草稿；
  - 抽屉内 `<SessionPane>` 补齐 `onOpenBrowserUrl`（外部浏览器打开）、`onOpenFileLink`（系统关联打开），以及紧凑抽屉无法承载侧栏的「子代理详情 / 代码查看器」入口点击自动回主窗打开当前会话（`open-main`），确保所有可见可点元素均有真实闭环。

## Testing Decisions

好测试只验证对用户与调用方可见的**外部行为契约**（输入事件、窗口状态迁移、协议下发、渲染可见结果与持久状态），不耦合内部私有 helper 或 DOM 实现细节。遵循本仓库已退役 App 业务单测的策略，**不新增独立 App 业务单测**，全部复用以下 **3 个现有最高层测试 Seams**：

1. **桌面主进程控制器 Seam**（复用既有主进程悬浮画笔工程测试套件，通过依赖注入的窗口、截屏、快捷键与 IPC 端口验证）：
   - `Alt+X` 静默定格严格先于取消穿透与聚焦执行，退出/解冻后定格帧被清除；
   - `Alt+Space` 在唯一辅助窗内唤出并切换抽屉展开/收起，绝不创建第二个独立小浮窗实例，保持单条 Host `AttachServicePort` 与 3 分钟空闲销毁；
   - 穿透态中键上升沿在开关启用时触发静默定格并推送光标处快捷菜单事件，关闭开关时不触发，且绝不拦截普通右键；
   - 悬浮层可见性聚合广播正确驱动全视图浮动输入框互斥隐藏，旧小浮窗设置字段向后兼容不崩溃。
2. **统一悬浮条、画布与上下文计时 UI 集成 Seam**（复用既有画笔 UI 集成工程测试套件与快捷键绑定工程测试套件）：
   - 进入画笔默认不展示顶部调色条；画笔/定格态右键画布空白处弹出紧凑快捷选单，切换鼠标/画笔/标签/橡皮/快捷色/清空/切实时画布均产生预期外部行为并关闭选单；
   - 画布有批注按 `Enter`/发送产出标注合图；画布空白按 `Enter`/发送仅发纯文本与已有附件且零截屏调用；点击 📷 将当前屏（或定格帧）加入附件缩略条，点击缩略图打开居中放大预览、点击 `×` 仅删该项；
   - 两层胶囊保留目标会话选择器、图片/视频/文件附件接入、向上展开/收起会话抽屉、经 V4 `switchModelConfig` 完成模型与思考强度切换（且失败时可见反馈不静默吞错）；
   - 上下文小圆圈在多轮对话快照下，「模型用时 / 工具用时」完成一轮后保持该轮数值，新一轮启动后重置为新一轮实时计时，`controlOnly` 轮不误清零。
3. **CLI / Antigravity 提示词契约 Seam**（复用既有核心提示词契约与 Antigravity 宿主护栏 CLI Vitest 套件）：
   - 原生与 Antigravity 静态系统提示词同步反映统一悬浮画笔对话条，无工具 Schema 漂移或冗余字段。

**常规仓库门禁与如实标注的真机验收项**：
- 每次交付必须实跑 `pnpm typecheck`、CLI 全包 `typecheck`、`pnpm lint`（重点复核 React Hooks 诊断）、`pnpm architecture:check --changed`、`pnpm run docs:stale-phrases:check` 与受影响工程测试。
- 以下涉及真实 Windows 桌面合成器与外部进程的体验列为打包后 Windows 真机人工验收项（不以 mock 代替声明）：真实 DWM `setContentProtection` 排除自身抓屏无闪烁、外部软件（Chrome/VS Code）悬浮弹窗静默定格效果、真实 `koffi` 中键触发手感、多显示器/高 DPI 缩放下局部窗与全屏切换、以及受本机插件预热目录限制暂无法离线跑通的桌面 Electron WDIO E2E。

## Out of Scope

- 不修改外部第三方软件（Chrome、VS Code、微信等）内部自绘右键菜单，也不引入全局 `WH_MOUSE_LL` 低级鼠标钩子。
- 不绕过 Windows DRM / `WDA_EXCLUDEFROMCAPTURE` 硬件防截屏保护去抓取受保护窗口。
- 不调整底层 CLI / SQLite `model_usage` 数据库 Schema 或删除原有耗时统计列（单轮重置纯在前端消费层实现）。
- 不改变 MiniSkydive 独立可选扩展（Python 进程管理、LIVE 语音、`Alt+Shift+Space`）及 `cua_driver` MCP 工具协议。
- 不改变模型自身的视觉/视频多模态支持能力（不支持视频的模型继续沿用主窗统一校验与提示）。

## Further Notes

- **性能与资源预算（相对 v4.7.0 净优化）**：
  - **进程数**：辅助 Renderer 进程从 2 个（小浮窗 + 画笔）降至 **1 个**（净 -1），Host attachment 从 2 条降至 **1 条**，0 新增 Host/CLI 进程；闲置 3 分钟销毁后归 0。
  - **内存占用**：移除独立小浮窗 Renderer 省约 90–150 MB；按需懒挂会话抽屉与虚拟列表在收起态净省约 80–130 MB，展开态净省约 40–80 MB；定格底图仅在定格画图期间短暂驻留（1080p ~8 MB / 4K ~32 MB），解冻即刻释放。
  - **GPU 与 CPU**：双形态路线 A 使平时局部窗口显存 < 5 MB；移除旧小浮窗 5 秒定时轮询改为事件/展开按需刷新；隐藏态 0 轮询唤醒。
  - **Token 消耗**：系统侧 **绝对 0 额外 Token**，Prompt Cache 零破坏；空白画布不再强抓全屏图反而直接减少无用视觉 Token 消耗。
- **取代关系**：本规格取代 [miniskydive-optional-extension.md](./miniskydive-optional-extension.md) 中关于独立后台小浮窗（`zcodeMiniWindow`）及旧默认顶部画笔调色条的条款；MiniSkydive 可选扩展与应用退出 2.5 秒强清理条款继续由原规格维护。
