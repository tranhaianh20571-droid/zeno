# Zeno

<div align="center">
  <img src="public/logo/icons/1024x1024.png" alt="Zeno" width="128" height="128" />
</div>

<p align="center">
  <strong>Moving AI coding from turn-based text &amp; flat ReAct to<br/>Multimodal Intent Input &times; Dual-Plane Intent / Worker ReAct &times; Contract-Gated Delegation</strong>
</p>

<p align="center">
  <a href="README.md">简体中文</a> | English
</p>

---

## Why Zeno?

Built on [zai-org/ZCode](https://github.com/zai-org/ZCode) (`v4.2.0`, Apache-2.0), **Zeno** is a Desktop, Web, and CLI AI workbench redesigned around two paradigm-level problems:

1. **Architecture: Flat single-loop ReAct mixes intent alignment with side effects.**
   Casual discussion turns into unrequested edits, humans get stuck approving dozens of atomic tool calls, and reasoning is locked to the same model as execution.
2. **Input bandwidth: Pure text forces humans to serialize space, vision, time, and interaction into prose.**
   Typing "move the third button on the top right a bit left" or "check what is wrong in this popup" loses information on both ends.

Zeno raises the abstraction level of human-agent collaboration on both fronts: **widening intent expression with spatial, voice, GUI, and direct-manipulation inputs, while separating discussion from execution with a dual-plane Intent / Worker core.**

---

## Direction 1: Dual-Plane Intent / Worker Architecture

Zeno keeps ReAct (`Thought → Action → Observation`) intact inside atomic execution, but changes **the axis along which the system is split**:

| Dimension | Classic Flat ReAct | Classic Plan-and-Execute | **Zeno Intent / Worker Dual Plane** |
| --- | --- | --- | --- |
| **Split axis** | None (intent & execution share one loop) | **Time** (plan once, then execute blindly) | **Authority & abstraction plane** (both planes stay live) |
| **Discussion safety** | Easily slips into modifying code | Relies on upfront plan accuracy | **Zero silent edits during discussion**; code & config changes must be delegated to Workers |
| **Human-in-the-loop** | Per-tool micro-approvals (`Edit` / `Bash`) | Upfront plan approval | **Semantic contract level**: Doc Edit Batch Card (`why + files + summary`) & Worker Dispatch Card (`role + goal + criteria + model`) |
| **Model topology** | Single model end-to-end | Usually one model | **Heterogeneous separation of duties**: Intent coordinator, writable Worker, read-only Explorer (`Explore`), independent reviewer (`read_only` Worker) |
| **Steering & review** | Interrupt and restart | Hard to steer mid-flight | 1-hop direct Worker steering, event-driven completion wake-up, on-demand Worktree `diff / merge / rework / discard` |

- **Document Edit Gate (`RequestDocEdit` / `zcode_request_doc_edit`)**: In Intent mode, changing pure workspace docs (`.md` / `.mdx` / `.txt` / `.mmd` / `.mermaid`) requires a single batch proposal explaining `why` and per-file changes. Users can selectively approve subsets; approved deletions are executed safely by Core, and unapproved direct writes are denied and routed back to the card.
- **Cross-Model Parallel Workers & Independent Review**: The Intent plane (including **Google Antigravity ACP**) can dispatch multiple native API models as execution `worker`s in one merged confirmation card, each with its own role prompt, acceptance criteria, and model. Dispatching `read_only: true` Workers for cross-model code review requires zero approval.
- **On-Demand Managed Worktree Isolation**: Defaults to shared-directory parallelism. When concurrent writes risk overlapping files or need isolated verification / comparison, the model explicitly opts into `isolation: "worktree"` using static guidelines (no global force-isolation toggle). Isolated Workers share a consistent dirty baseline and land net changes back via `diff / merge / rework / discard`.

---

## Direction 2: Multimodal Input & Symmetric Interaction Loop

In Zeno, multimodality is not just "extra attachment formats"—it gives humans **four complementary languages** to express intent, paired with symmetric multimodal outputs:

### Multimodal Input

| Input Modality | Architectural Problem Solved |
| --- | --- |
| **Spatial Annotation (Standalone Screen Ink `Alt+X`)** | **Deixis & grounding**: Circle regions directly on screen, add `#1` callouts, and send a clean composited screenshot straight to the current chat—no verbal position descriptions needed. Fully decoupled from desktop control, with quick color swatches and background mini-window (`Alt+Space`) integration |
| **Live Voice (Composer ASR + optional MiniSkydive)** | **Temporal continuity**: Real-time streaming dictation in the Composer (official / OpenAI-compatible / offline `SenseVoice-Small int8`), plus the optional **MiniSkydive** companion (`Alt+Shift+Space` / `Alt+Shift+H`) with continuous listening, VAD, and barge-in |
| **Hybrid GUI Perception (optional `trycua/cua-driver` v0.88.0)** | **Direct reality grounding**: Pairs incremental accessibility-tree diffs and query projections with native-resolution / cropped screenshots bound to a `capture_id`, keeping web pages in Browser Use (IAB) |
| **Interactive State Feedback (Gen UI `widget state`)** | **Direct manipulation back into chat**: Adjusting sliders, toggles, and options in an interactive view feeds structured state back into the next turn as separate context instead of forcing typed descriptions |
| **Native Image & Document Passthrough** | Supports image attachments and PDF capability projection; **Antigravity ACP** natively forwards `image` content blocks so screen-ink composites and screenshots reach the model directly |

### Symmetric Multimodal Output

- **Native Interactive Views (Gen UI / `::visualize`)**: Executable, tweakable, step-through HTML views isolated per project—ideal for simulations, parameter exploration, and UI previews.
- **Native Image & Animated GIF Generation (`GenerateImage` / `InspectGeneratedImage`)**: Supports standard Images API and Chat-compatible protocols (including **GPT-Image-2.6** animated GIFs), displaying inline galleries from an isolated managed image library without polluting Git, with on-demand visual inspection.
- **Audio/Video Previews**: Streaming local/remote preview cards for assistant-referenced media, plus optional MiniSkydive TTS (off by default).

> When multimodal input meets Dual-Plane Intent / Worker: circling a UI bug and saying "this looks off" won't trigger blind edits—the Intent plane aligns semantics first, proposes a doc or interactive view, and delegates execution only once the contract is approved.

---

## Additional Capabilities

- **Google Antigravity ACP (`agy acp`) Multi-Account Engine**: Standalone runtime discovery and one-click upgrade, zero-form isolated multi-account sign-in (Personal / Business OAuth, Gemini API Key, Agent Platform), plan tier badges, 5h/7d quota matrix, and seamless same-session model/thinking switching (Zeno SQLite as single source of truth with cross-protocol reasoning strip).
- **Automatic Ecosystem Sync**: Zeno Skills, Commands, standard / legacy SSE MCP servers, protocol-driven UI plugins, and Hooks sync automatically to Antigravity while honoring Workspace Hook Trust.
- **Fully Managed `claude-mem` Long-Term Memory**: Loopback connection to an isolated local Worker (default Chinese distillation, built-in SQLite multilingual semantic search, resident lifecycle tied to Zeno, end-to-end self-test button, and one-click managed Bun upgrade on Windows) shared across Native and Antigravity sessions.
- **Independent Product Identity & Portable Data**: Identity `dev.zeno.app` (`Zeno.exe` / `Zeno.app` / `zeno`), completely isolated from upstream ZCode installation and data directories while retaining official BigModel / Z.ai OAuth compatibility.

---

## Quick Start

### Option 1: Install the Windows Installer

Download the latest `Zeno-<version>-win-<arch>.exe` from **[GitHub Releases](https://github.com/tranhaianh20571-droid/zcode-antigravity/releases)** and run it.

> First-run note: community-built installers are not code-signed; if Windows SmartScreen appears, choose **More info → Run anyway**.

#### Portable Data & On-Demand Runtimes

- Any chosen install directory (e.g. `D:\` or `D:\Apps`) automatically appends `\Zeno`;
- Business data (settings, credentials, session DB, Antigravity runtime, `claude-mem`) defaults to `<installDir>\data\.zcode\` and Electron data to `<installDir>\data\electron\`; read-only locations fall back to `~/.zeno` and `%APPDATA%\Zeno`;
- Development builds stay isolated in `~/.zeno-dev` and `%APPDATA%\Zeno Dev`;
- Heavy external runtimes (`agy.exe`, `claude-mem` / Bun, `cua-driver`, `MiniSkydive` Python venv, `SenseVoice-Small int8`) are **downloaded on demand** rather than bloating the installer.

#### Default Shortcuts

| Shortcut | Action |
| --- | --- |
| `Alt+X` | Open standalone Screen Ink overlay (circle / annotate / send clean capture to current chat) |
| `Alt+Space` | Toggle background mini-window |
| `Alt+Shift+Space` | Summon MiniSkydive desktop companion (when enabled in Settings) |
| `Alt+Shift+H` | Toggle MiniSkydive feedback bar (when enabled in Settings) |
| `Ctrl+Shift+D` | Composer voice dictation (customizable in Settings) |

---

### Option 2: Build from Source

Prerequisites: Git, Node.js **24.14.0+** (see [mise.toml](mise.toml)), pnpm **10.33.2** (plus CMake and Visual Studio 2022 C++ Build Tools for Windows `.exe` builds).

```bash
git clone https://github.com/tranhaianh20571-droid/zcode-antigravity.git
cd zcode-antigravity

pnpm bootstrap
pnpm dev:desktop
```

Build the Windows x64 installer (output written to `packages/desktop/dist/`):

```powershell
$env:ZCODE_ENV = "production"
pnpm bundle:desktop -- --os win --arch x64
```

Common verification commands:

```bash
NODE_OPTIONS="--max-old-space-size=4096" pnpm typecheck
pnpm lint
pnpm --dir apps/zcode-cli lint
pnpm architecture:check --changed
pnpm run test:architecture
```

---

## Architecture Overview

```text
Multimodal Input: Text │ Images/PDF │ Screen Ink (Alt+X) │ Live Voice │ GUI (cua-driver) │ Gen UI State
                                                  │
                                                  ▼
               Zeno Desktop / Web / Mobile (V4 ProductProjection + Symmetric Multimodal Output)
                                                  │
            Intent Plane (alignment / Doc Edit Gate / delegation contract / independent review)
                          │                               │
                          ▼                               ▼
           Native LLM / Antigravity ACP          Execution Plane (native Workers)
        (same-session switch · SQLite SoT)      (autonomous ReAct · on-demand Worktree)
```

> Internal identifiers such as `@zcode/*`, `ZCODE_*`, `zcode-host`, `apps/zcode-cli`, and official OAuth config (`zcode://oauth/callback`, `appId: "zcode"`) remain unchanged as implementation details or external contracts; user-visible branding uses **Zeno**.

---

## License & Attribution

- Derived from [zai-org/ZCode](https://github.com/zai-org/ZCode) (`v4.2.0`) under the **Apache License 2.0** — see [LICENSE](LICENSE), [NOTICE.md](NOTICE.md), and [third-party/README.md](third-party/README.md).
- Desktop control integrates `trycua/cua` (MIT core driver; AGPL perception is never loaded) and `MiG-NJU/MiniSkydive` (Apache-2.0).
- Community open-source project; not affiliated with Google or Zhipu / Z.ai. Please comply with each provider's Terms of Service.
