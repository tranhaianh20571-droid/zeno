import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CUA_SHORTCUT_DEFAULTS,
  DESKTOP_VOICE_INPUT_SIGNAL_CHANNEL,
  DESKTOP_VOICE_STATE_BROADCAST_CHANNEL,
  InternalChannels,
  type CuaToolInstallProgress,
} from "@zcode/shared";
import { LOCAL_SENSEVOICE_WIN32_X64_MANIFEST } from "@zcode/services/node";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@zcode/services/node", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zcode/services/node")>();
  return {
    ...actual,
    terminateProcessTreeAndWait: vi.fn(async () => ({ remainingPids: [] })),
  };
});

import {
  BUILTIN_SENSEVOICE_MANIFESTS,
  CuaToolInstaller,
  createDefaultCuaToolManifestRegistry,
  resolveCuaToolRootDir,
  resolveInstalledLocalSenseVoiceRuntime,
} from "../src/main/cuaToolInstaller.js";
import { LocalSenseVoiceProcessManager } from "../src/main/localSenseVoiceProcessManager.js";
import { createScreenInkOverlayController } from "../src/main/screenInkOverlay.js";
import type {
  ScreenInkOverlayWindowLike,
  ScreenInkSteerPort,
} from "../src/main/screenInkOverlayTypes.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function streamBufferResponse(buffer: Buffer): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(buffer);
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-length": String(buffer.byteLength) },
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("CUA Local Runtime Wave 2：cuaToolInstaller + sensevoice manifest", () => {
  it("默认注册表已登记 Track B LOCAL_SENSEVOICE_WIN32_X64_MANIFEST 且多构件 SHA-256 校验通过", async () => {
    const registry = createDefaultCuaToolManifestRegistry();
    const resolved = registry.resolve("sensevoice", "win32", "x64");
    expect(resolved).toBeDefined();
    expect(resolved?.version).toBe(LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.manifestVersion);
    expect(BUILTIN_SENSEVOICE_MANIFESTS).toHaveLength(1);
    expect(resolved?.bundleArtifacts).toHaveLength(3);

    let dataBaseDir = await makeTempDir("zcode-sv-install-a-");
    const runtimePayload = Buffer.from("fake-sherpa-runtime");
    const modelPayload = Buffer.from("fake-sensevoice-model");
    const vadPayload = Buffer.from("fake-silero-vad");

    // 克隆默认注册表条目并替换测试 SHA-256，验证真实多构件安装/落盘/解析流程。
    const baseManifest = resolved!;
    const testManifest = {
      ...baseManifest,
      sha256: sha256Hex(runtimePayload),
      bundleArtifacts: [
        {
          ...baseManifest.bundleArtifacts![0]!,
          sha256: sha256Hex(runtimePayload),
          expectedSizeBytes: runtimePayload.byteLength,
        },
        {
          ...baseManifest.bundleArtifacts![1]!,
          sha256: sha256Hex(modelPayload),
          expectedSizeBytes: modelPayload.byteLength,
        },
        {
          ...baseManifest.bundleArtifacts![2]!,
          sha256: sha256Hex(vadPayload),
          expectedSizeBytes: vadPayload.byteLength,
        },
      ],
    };
    registry.register(testManifest);

    const progressEvents: CuaToolInstallProgress[] = [];
    const installer = new CuaToolInstaller({
      // 验证动态 getter 跟随 bootstrap setDataBaseDir。
      dataBaseDir: () => dataBaseDir,
      serviceAuthorityMode: "desktop-local",
      platform: "win32",
      arch: "x64",
      manifestRegistry: registry,
      onProgress: (event) => progressEvents.push(event),
      fetch: vi.fn(async (input) => {
        const url = String(input);
        if (url.includes("sherpa-onnx-v2.0.4")) return streamBufferResponse(runtimePayload);
        if (url.includes("sense-voice")) return streamBufferResponse(modelPayload);
        return streamBufferResponse(vadPayload);
      }),
      extractArchive: async ({ destDir, format, executableName }) => {
        await mkdir(destDir, { recursive: true });
        if (format === "raw") {
          await writeFile(join(destDir, executableName), vadPayload);
          return;
        }
        if (destDir.endsWith("runtime")) {
          const root = join(destDir, LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.artifacts.runtime.archiveRootDir!, "bin");
          await mkdir(root, { recursive: true });
          for (const rel of LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.artifacts.runtime.expectedFiles) {
            await writeFile(join(destDir, LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.artifacts.runtime.archiveRootDir!, rel), "bin");
          }
          return;
        }
        const modelRoot = join(destDir, LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.artifacts.model.archiveRootDir!);
        await mkdir(modelRoot, { recursive: true });
        await writeFile(join(modelRoot, "model.int8.onnx"), "model");
        await writeFile(join(modelRoot, "tokens.txt"), "tokens");
      },
    });

    const result = await installer.install("sensevoice");
    expect(result).toMatchObject({
      toolId: "sensevoice",
      installed: true,
      phase: "ready",
      version: LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.manifestVersion,
    });
    expect(progressEvents.at(-1)?.phase).toBe("ready");
    expect(progressEvents.at(-1)?.percent).toBe(100);

    const runtimePaths = resolveInstalledLocalSenseVoiceRuntime(dataBaseDir);
    expect(runtimePaths).not.toBeNull();
    expect(runtimePaths?.executablePath).toContain("sherpa-onnx-offline-websocket-server.exe");
    expect(runtimePaths?.modelPath).toContain("model.int8.onnx");
    expect(runtimePaths?.tokensPath).toContain("tokens.txt");
    expect(runtimePaths?.vadModelPath).toContain("silero_vad.int8.onnx");
    const notice = await readFile(join(resolveCuaToolRootDir(dataBaseDir, "sensevoice"), "NOTICE.txt"), "utf8");
    expect(notice).toContain("Apache License 2.0");

    // 卸载前先终止运行中的 LocalSenseVoiceProcessManager，再清理目录。
    const terminateSpy = vi.fn(async () => undefined);
    const manager = new LocalSenseVoiceProcessManager({
      serviceAuthorityMode: "desktop-local",
      tmpDir: dataBaseDir,
      resolveRuntime: () => resolveInstalledLocalSenseVoiceRuntime(dataBaseDir),
      allocatePort: async () => 45678,
      generateToken: () => "integration-secret-token",
      waitForReady: async () => undefined,
      spawn: (() => {
        const child = new EventEmitter() as EventEmitter & {
          pid: number;
          exitCode: number | null;
          killed: boolean;
          stdout: EventEmitter;
          stderr: EventEmitter;
        };
        child.pid = 7777;
        child.exitCode = null;
        child.killed = false;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        return child;
      }) as never,
      terminateProcessTree: terminateSpy,
    });
    const endpoint = await manager.ensureStarted("s1");
    expect(endpoint.url).toBe("ws://127.0.0.1:45678");
    await manager.prepareForUninstall();
    expect(terminateSpy).toHaveBeenCalledTimes(1);
    await installer.uninstall("sensevoice");
    await expect(stat(resolveCuaToolRootDir(dataBaseDir, "sensevoice"))).rejects.toThrow();

    // 切换 dataBaseDir 后旧目录不污染新目录。
    dataBaseDir = await makeTempDir("zcode-sv-install-b-");
    expect(resolveInstalledLocalSenseVoiceRuntime(dataBaseDir)).toBeNull();
  });

  it("多构件中任一子包 SHA-256 不匹配立即拒绝并清理 .staging", async () => {
    const dataBaseDir = await makeTempDir("zcode-sv-bad-sha-");
    const registry = createDefaultCuaToolManifestRegistry();
    const baseManifest = registry.resolve("sensevoice", "win32", "x64")!;
    const ok = Buffer.from("ok");
    const bad = Buffer.from("tampered");
    registry.register({
      ...baseManifest,
      sha256: sha256Hex(ok),
      bundleArtifacts: [
        { ...baseManifest.bundleArtifacts![0]!, sha256: sha256Hex(ok), expectedSizeBytes: ok.byteLength },
        { ...baseManifest.bundleArtifacts![1]!, sha256: "f".repeat(64), expectedSizeBytes: bad.byteLength },
        { ...baseManifest.bundleArtifacts![2]!, sha256: sha256Hex(ok), expectedSizeBytes: ok.byteLength },
      ],
    });
    const installer = new CuaToolInstaller({
      dataBaseDir,
      serviceAuthorityMode: "desktop-local",
      platform: "win32",
      arch: "x64",
      manifestRegistry: registry,
      fetch: vi.fn(async (input) =>
        streamBufferResponse(String(input).includes("sense-voice") ? bad : ok),
      ),
      extractArchive: async ({ destDir }) => {
        await mkdir(destDir, { recursive: true });
        const root = join(destDir, LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.artifacts.runtime.archiveRootDir!);
        for (const rel of LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.artifacts.runtime.expectedFiles) {
          await mkdir(join(root, rel, ".."), { recursive: true });
          await writeFile(join(root, rel), "x");
        }
      },
    });
    const failed = await installer.install("sensevoice");
    expect(failed.installed).toBe(false);
    expect(failed.phase).toBe("error");
    expect(failed.error).toContain("SHA-256");
    await expect(
      readdir(join(resolveCuaToolRootDir(dataBaseDir, "sensevoice"), ".staging")),
    ).resolves.toEqual([]);
  });
});

describe("CUA Local Runtime Wave 2：全局 voiceCommand 快捷键与实时画笔喂帧 IPC", () => {
  function setupOverlayHarness(options?: {
    voiceCommandShortcut?: string;
    occupiedShortcuts?: Set<string>;
    activeTask?: { taskId: string; targetApp: string } | null;
  }) {
    const tempDir = join(tmpdir(), `zcode-live-ink-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    tempDirs.push(tempDir);
    const shortcutHandlers = new Map<string, () => void>();
    const occupied = options?.occupiedShortcuts ?? new Set<string>();
    const ipcHandles = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const ipcListeners = new Map<string, (event: unknown, payload: unknown) => void>();
    const pushedSnapshots: unknown[] = [];
    const clearedTasks: Array<string | undefined> = [];
    const broadcasts: Array<{ channel: string; payload: unknown }> = [];
    let currentShortcutSettings = {
      miniWindow: CUA_SHORTCUT_DEFAULTS.miniWindow,
      screenInk: CUA_SHORTCUT_DEFAULTS.screenInk,
      inkPalette: CUA_SHORTCUT_DEFAULTS.inkPalette,
      voiceCommand: options?.voiceCommandShortcut ?? CUA_SHORTCUT_DEFAULTS.voiceCommand,
    };

    let penWindow: ScreenInkOverlayWindowLike | null = null;
    const makeWindow = (id: number): ScreenInkOverlayWindowLike => {
      let destroyed = false;
      const closedListeners: Array<() => void> = [];
      return {
        webContents: {
          id,
          send: vi.fn(),
          postMessage: vi.fn(),
          isDestroyed: () => destroyed,
        },
        isDestroyed: () => destroyed,
        isVisible: () => true,
        isFocused: () => true,
        setBounds: vi.fn(),
        setContentProtection: vi.fn(),
        setOpacity: vi.fn(),
        setAlwaysOnTop: vi.fn(),
        show: vi.fn(),
        showInactive: vi.fn(),
        focus: vi.fn(),
        moveTop: vi.fn(),
        hide: vi.fn(),
        destroy: () => {
          destroyed = true;
          for (const listener of closedListeners) listener();
        },
        loadURL: vi.fn(async () => undefined),
        loadFile: vi.fn(async () => undefined),
        on: (_event, listener) => {
          closedListeners.push(listener);
        },
      };
    };

    const mainWindow = makeWindow(100);
    const steer: ScreenInkSteerPort = {
      steer: vi.fn(async () => ({ ok: true, status: "accepted" })),
      softPause: vi.fn(async () => ({ ok: true, status: "accepted" })),
      getQueueStatus: vi.fn(async () => ({
        active: options?.activeTask ?? null,
        queued: [],
        queuedCount: 0,
      })),
      pushLiveInkSnapshot: vi.fn(async (snapshot) => {
        pushedSnapshots.push(snapshot);
      }),
      clearLiveInkSnapshot: vi.fn(async (taskId) => {
        clearedTasks.push(taskId);
      }),
    };
    const cuaOverlay = {
      notifyInkWindowOpened: vi.fn(),
      notifyInkWindowClosed: vi.fn(),
      notifyInkStroke: vi.fn(),
      notifyVoiceSpeaking: vi.fn(),
      beforeCapture: vi.fn(() => true),
      afterCapture: vi.fn(),
      handleCursorEvent: vi.fn(),
      handleTaskProgress: vi.fn(),
      getState: vi.fn(() => ({ foregroundActive: false, contentProtectionEffective: true })),
    };
    const fakeHost = { postMessage: vi.fn() };
    const controller = createScreenInkOverlayController({
      platform: "win32",
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
      screen: {
        getPrimaryDisplay: () => ({
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          scaleFactor: 1,
        }),
      },
      globalShortcut: {
        register: (acc, cb) => {
          if (occupied.has(acc)) return false;
          shortcutHandlers.set(acc, cb);
          return true;
        },
        unregister: (acc) => {
          shortcutHandlers.delete(acc);
        },
        isRegistered: (acc) => shortcutHandlers.has(acc),
      },
      desktopCapturer: {
        getSources: vi.fn(async () => []),
      },
      createWindow: () => {
        penWindow = makeWindow(200);
        return penWindow;
      },
      createMessageChannel: () => ({
        port1: { close: vi.fn() },
        port2: { close: vi.fn() },
      }),
      cuaOverlay,
      getSettings: async () => ({
        cuaShortcuts: currentShortcutSettings,
      }),
      getLocale: () => "zh-CN",
      getPreloadPath: () => "preload.js",
      getRendererDevUrl: () => undefined,
      getRendererHtmlPath: () => "index.html",
      getMainApplicationWindows: () => [mainWindow],
      getWindowHost: () => ({ process: fakeHost, webContentsId: mainWindow.webContents.id }),
      createSteerClient: () => ({
        steer,
        broadcast: {
          onMessage: () => ({ dispose: vi.fn() }),
          send: async (message) => {
            broadcasts.push({ channel: message.channel, payload: message.payload });
          },
        },
        dispose: vi.fn(),
      }),
      getTempDir: () => tempDir,
      delay: async () => undefined,
    });

    controller.registerIpc({
      handle: (channel: string, listener: (event: unknown, payload: unknown) => unknown) => {
        ipcHandles.set(channel, listener);
      },
      on: (channel: string, listener: (event: unknown, payload: unknown) => void) => {
        ipcListeners.set(channel, listener);
      },
    } as never);

    return {
      controller,
      shortcutHandlers,
      occupied,
      ipcHandles,
      ipcListeners,
      pushedSnapshots,
      clearedTasks,
      broadcasts,
      cuaOverlay,
      steer,
      tempDir,
      getPenWindow: () => penWindow,
      setVoiceCommandShortcut: (acc: string) => {
        currentShortcutSettings = { ...currentShortcutSettings, voiceCommand: acc };
      },
    };
  }

  it("注册 Alt+Shift+Space 冲突优雅降级；触发切换桌面语音指挥态并同步广播", async () => {
    const h = setupOverlayHarness({
      activeTask: { taskId: "task-1", targetApp: "Notepad" },
    });
    await h.controller.refreshShortcut();
    expect(h.shortcutHandlers.has("Alt+D")).toBe(true);
    expect(h.shortcutHandlers.has("Alt+Shift+Space")).toBe(true);

    // 新键被占用时保留原键，不抛错。
    h.occupied.add("Ctrl+Alt+V");
    h.setVoiceCommandShortcut("Ctrl+Alt+V");
    await h.controller.refreshShortcut();
    expect(h.shortcutHandlers.has("Alt+Shift+Space")).toBe(true);
    expect(h.shortcutHandlers.has("Ctrl+Alt+V")).toBe(false);

    // 触发开启桌面语音指挥态。
    h.shortcutHandlers.get("Alt+Shift+Space")!();
    await vi.waitFor(() => expect(h.controller.isDesktopVoiceActive()).toBe(true));
    expect(h.cuaOverlay.notifyVoiceSpeaking).toHaveBeenCalledWith(true);
    expect(h.broadcasts).toEqual([
      { channel: DESKTOP_VOICE_INPUT_SIGNAL_CHANNEL, payload: { active: true } },
      { channel: DESKTOP_VOICE_STATE_BROADCAST_CHANNEL, payload: { speaking: true } },
    ]);
    expect(h.steer.getQueueStatus).toHaveBeenCalled();

    // dispose 注销全部全局快捷键。
    h.controller.dispose();
    expect(h.shortcutHandlers.size).toBe(0);
  });

  it("ScreenInkSubmitLiveFrame：校验 sender、普通 Alt+D 0 触发、纠偏/语音态落盘并推送最新 inkRevision", async () => {
    const h = setupOverlayHarness({
      activeTask: { taskId: "task-live", targetApp: "Edge" },
    });
    const opened = await h.controller.open({ source: "alt-d" });
    expect(opened.opened).toBe(true);
    const handler = h.ipcHandles.get(InternalChannels.ScreenInkSubmitLiveFrame)!;
    const jpegBytes = Buffer.from("fake-jpeg-frame");

    // 非画笔窗口 sender 直接拒绝。
    const forbidden = await handler(
      { sender: { id: 999 } },
      {
        sessionId: opened.sessionId,
        inkRevision: 1,
        dataBase64: jpegBytes.toString("base64"),
        mime: "image/jpeg",
        width: 1280,
        height: 720,
        screenDip: { width: 1920, height: 1080 },
        annotationBlock: "<screen_annotation/>",
      },
    );
    expect(forbidden).toMatchObject({ ok: false, error: "forbidden" });

    // 普通 Alt+D 静态提问态（desktopVoiceActive=false）：0 推送、0 落盘。
    const ignored = await handler(
      { sender: { id: h.getPenWindow()!.webContents.id } },
      {
        sessionId: opened.sessionId,
        inkRevision: 1,
        dataBase64: jpegBytes.toString("base64"),
        mime: "image/jpeg",
        width: 1280,
        height: 720,
        screenDip: { width: 1920, height: 1080 },
        annotationBlock: "<screen_annotation/>",
      },
    );
    expect(ignored).toMatchObject({ ok: false, status: "ignored", error: "not_live_ink_mode" });
    expect(h.pushedSnapshots).toHaveLength(0);

    // 进入桌面语音指挥态后允许实时喂帧并落盘到 zcode-cua-frames。
    h.controller.setDesktopVoiceActive(true);
    const accepted = (await handler(
      { sender: { id: h.getPenWindow()!.webContents.id } },
      {
        sessionId: opened.sessionId,
        inkRevision: 2,
        dataBase64: jpegBytes.toString("base64"),
        mime: "image/jpeg",
        width: 1280,
        height: 720,
        screenDip: { width: 1920, height: 1080 },
        annotationBlock: "<screen_annotation>#1</screen_annotation>",
      },
    )) as { ok: boolean; status: string; imagePath?: string };
    expect(accepted).toMatchObject({ ok: true, status: "accepted", inkRevision: 2 });
    expect(accepted.imagePath).toContain("zcode-cua-frames");
    expect(await readFile(accepted.imagePath!)).toEqual(jpegBytes);
    expect(h.pushedSnapshots).toHaveLength(1);
    expect(h.pushedSnapshots[0]).toMatchObject({
      taskId: "task-live",
      inkRevision: 2,
      imagePath: accepted.imagePath,
    });

    // 重复或更低 inkRevision 直接忽略。
    const dup = await handler(
      { sender: { id: h.getPenWindow()!.webContents.id } },
      {
        sessionId: opened.sessionId,
        inkRevision: 2,
        dataBase64: jpegBytes.toString("base64"),
        mime: "image/jpeg",
        width: 1280,
        height: 720,
        screenDip: { width: 1920, height: 1080 },
        annotationBlock: "<screen_annotation>#1</screen_annotation>",
      },
    );
    expect(dup).toMatchObject({ ok: false, status: "ignored" });
    expect(h.pushedSnapshots).toHaveLength(1);

    // 关闭画笔时通知 Host 清理 pendingLiveInkSnapshot。
    await h.controller.close("user_close");
    expect(h.clearedTasks).toContain("task-live");
  });
});
