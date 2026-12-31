import { createServer, type Server } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BrowserGuestManager,
  type BrowserGuestExecutionContext,
  type BrowserGuestManagerResidencyOptions,
} from "../src/main/browserView/browserGuestManager.js";

// 该模块只在顶层直接依赖 electron 的 webContents.fromId（WebFrameMain 为纯类型导入）。
// 用可寻址的 fake guest 替换，真实驱动 attachGuest / endTurn / did-fail-load 状态机。
const guests = new Map<number, FakeGuest>();
vi.mock("electron", () => ({
  webContents: {
    fromId: (id: number) => guests.get(id),
  },
}));

type Listener = (...args: unknown[]) => void;

class FakeDebugger {
  attached = false;
  readonly sendCommand = vi.fn(async (_method: string): Promise<unknown> => ({}));
  private readonly messageListeners = new Set<
    (event: unknown, method: string, params: unknown) => void
  >();

  isAttached(): boolean {
    return this.attached;
  }
  attach(): void {
    this.attached = true;
  }
  detach(): void {
    this.attached = false;
  }
  on(_event: "message", listener: (event: unknown, method: string, params: unknown) => void): void {
    this.messageListeners.add(listener);
  }
  removeListener(
    _event: "message",
    listener: (event: unknown, method: string, params: unknown) => void,
  ): void {
    this.messageListeners.delete(listener);
  }
}

class FakeGuest {
  readonly debugger = new FakeDebugger();
  readonly loadURL = vi.fn(async () => {});
  readonly capturePage = vi.fn(async () => ({ toPNG: () => Buffer.alloc(0) }));
  readonly executeJavaScript = vi.fn(async () => null);
  destroyed = false;
  closeCalls = 0;
  private url: string;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(
    readonly id: number,
    url: string,
  ) {
    this.url = url;
  }

  setUrl(url: string): void {
    this.url = url;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }
  getType(): string {
    return "webview";
  }
  getZoomFactor(): number {
    return 1;
  }
  setZoomFactor(): void {}
  getURL(): string {
    return this.url;
  }
  getTitle(): string {
    return "page";
  }
  reload(): void {}
  stop(): void {}
  sendInputEvent(): void {}
  on(event: string, listener: Listener): void {
    const set = this.listeners.get(event) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(event, set);
  }
  removeListener(event: string, listener: Listener): void {
    this.listeners.get(event)?.delete(listener);
  }
  once(event: "destroyed", listener: () => void): void {
    this.on(event, listener);
  }
  emit(event: string, ...args: unknown[]): void {
    // 监听器（如 destroyed 回调）会在执行中 removeListener 修改同一个 Set，先取快照再遍历。
    const snapshot = Array.from(this.listeners.get(event) ?? []);
    for (const listener of snapshot) listener(...args);
  }
  close(): void {
    this.closeCalls += 1;
    this.destroyed = true;
    this.emit("destroyed");
  }
  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}

type ManagerOptions = {
  onOpenTabRequested?: (
    tabId: string,
    owner: BrowserGuestExecutionContext,
    options?: { reveal?: boolean },
  ) => void;
  onCloseTabRequested?: (tabId: string, owner?: BrowserGuestExecutionContext) => void;
  residency?: BrowserGuestManagerResidencyOptions;
};

// 生产路径里 turnEnded 命令携带的上下文与 tab owner 同 scope。legacy tab 的 owner 带 internal legacy 标记，
// 手写上下文会与它不同 scope 而让清理循环整体跳过，所以统一从 manager 取回真实 owner 再结束 turn。
function endTurnOf(manager: BrowserGuestManager, tabId: string): void {
  const owner = manager.getTabOwner(tabId);
  expect(owner).not.toBeNull();
  manager.endTurn(owner!);
}

// 真实监听一个随机本机端口：turnEnded 的探活是真实 connect，只有 ECONNREFUSED 才关页，
// 活服务必须保留，所以不能用假 socket 代替。
async function listenLoopback(): Promise<{ server: Server; url: string }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no loopback port");
  return { server, url: `http://127.0.0.1:${address.port}/` };
}

async function refusedLoopbackUrl(): Promise<string> {
  const { server, url } = await listenLoopback();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return url;
}

// Electron did-fail-load 参数顺序：event, errorCode, errorDescription, validatedURL, isMainFrame。
function emitConnectionRefused(guest: FakeGuest, url: string): void {
  guest.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", url, true);
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (condition()) return;
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("BrowserGuestManager loopback failure auto close", () => {
  let managers: BrowserGuestManager[];
  let servers: Server[];
  let nextGuestId: number;

  beforeEach(() => {
    guests.clear();
    managers = [];
    servers = [];
    nextGuestId = 100;
  });

  afterEach(async () => {
    for (const manager of managers) manager.disposeAll();
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function listen(): Promise<string> {
    const { server, url } = await listenLoopback();
    servers.push(server);
    return url;
  }

  function createManager(options: ManagerOptions = {}): BrowserGuestManager {
    const manager = new BrowserGuestManager(
      undefined,
      5_000,
      options.onCloseTabRequested,
      options.onOpenTabRequested,
      undefined,
      undefined,
      undefined,
      undefined,
      options.residency ?? {},
    );
    managers.push(manager);
    return manager;
  }

  function registerGuest(url: string): FakeGuest {
    const guest = new FakeGuest(nextGuestId++, url);
    guests.set(guest.id, guest);
    return guest;
  }

  function attachAgentTab(
    manager: BrowserGuestManager,
    tabId: string,
    url: string,
    active = false,
  ) {
    const guest = registerGuest(url);
    const result = manager.attachGuest(tabId, guest.id, { active });
    expect(result.ok).toBe(true);
    return guest;
  }

  function attachUserTab(manager: BrowserGuestManager, tabId: string, url: string) {
    const guest = registerGuest(url);
    const result = manager.attachGuest(tabId, guest.id, {
      workspaceKey: "ws-a",
      sessionId: "session-user",
      windowId: 1,
    });
    expect(result.ok).toBe(true);
    return guest;
  }

  describe("requestGuestRebind", () => {
    it("passes reveal:false and keeps the owner when an agent guest is destroyed", () => {
      const onOpenTabRequested = vi.fn();
      const manager = createManager({ onOpenTabRequested });
      const guest = attachAgentTab(manager, "agent-tab", "http://127.0.0.1:4100/");
      const ownerBefore = manager.getTabOwner("agent-tab");

      guest.destroyed = true;
      guest.emit("destroyed");

      expect(onOpenTabRequested).toHaveBeenCalledTimes(1);
      const [tabId, owner, revealOptions] = onOpenTabRequested.mock.calls[0]!;
      expect(tabId).toBe("agent-tab");
      expect(owner).toEqual(ownerBefore);
      // Ready 是 Browser Use 事件而非用户意图；reveal:false 让 renderer 只恢复隐藏 shell，不激活侧栏。
      expect(revealOptions).toEqual({ reveal: false });
    });

    it("never requests rebind for user owned tabs", () => {
      const onOpenTabRequested = vi.fn();
      const manager = createManager({ onOpenTabRequested });
      const guest = attachUserTab(manager, "user-tab", "http://127.0.0.1:4200/");

      guest.destroyed = true;
      guest.emit("destroyed");

      expect(onOpenTabRequested).not.toHaveBeenCalled();
    });
  });

  describe("did-fail-load -102", () => {
    it("closes an inactive agent loopback tab immediately", async () => {
      const url = await refusedLoopbackUrl();
      const onCloseTabRequested = vi.fn();
      const manager = createManager({ onCloseTabRequested });
      const guest = attachAgentTab(manager, "dead-tab", url);

      emitConnectionRefused(guest, url);

      await waitFor(() => manager.getTabOwner("dead-tab") === null);
      expect(guest.closeCalls).toBe(1);
      expect(onCloseTabRequested).toHaveBeenCalledTimes(1);
      expect(onCloseTabRequested.mock.calls[0]![0]).toBe("dead-tab");
    });

    it("keeps a user owned loopback tab", () => {
      const manager = createManager();
      const url = "http://127.0.0.1:4201/";
      const guest = attachUserTab(manager, "user-tab", url);

      emitConnectionRefused(guest, url);

      expect(manager.getTabOwner("user-tab")).not.toBeNull();
      expect(guest.closeCalls).toBe(0);
    });

    it("keeps a non-loopback agent tab", () => {
      const manager = createManager();
      const guest = attachAgentTab(manager, "remote-tab", "https://example.com/");

      emitConnectionRefused(guest, "https://example.com/");

      expect(manager.getTabOwner("remote-tab")).not.toBeNull();
      expect(guest.closeCalls).toBe(0);
    });

    it("keeps an active agent loopback tab while the turn is still running", () => {
      const manager = createManager();
      const url = "http://127.0.0.1:4202/";
      const guest = attachAgentTab(manager, "active-tab", url, true);

      emitConnectionRefused(guest, url);

      // 活跃页的 -102 可能只是 Agent 刚启动服务时的首次竞争；只有 turnEnded 的探活才能收口。
      expect(manager.getTabOwner("active-tab")).not.toBeNull();
      expect(guest.closeCalls).toBe(0);
    });

    it("keeps the tab while an agent command is dispatched on it", async () => {
      const manager = createManager();
      const url = "http://127.0.0.1:4203/";
      const guest = attachAgentTab(manager, "busy-tab", url);
      const pendingDialog = Promise.withResolvers<unknown>();
      guest.debugger.sendCommand.mockImplementation((method: string) =>
        method === "Page.handleJavaScriptDialog" ? pendingDialog.promise : Promise.resolve({}),
      );
      // handleDialog 是唯一不依赖 CDP 回包就标记 dispatched 的轻量在途命令。
      const execution = manager.execute("busy-tab", { method: "handleDialog", accept: true });
      await waitFor(() =>
        guest.debugger.sendCommand.mock.calls.some(([m]) => m === "Page.handleJavaScriptDialog"),
      );

      emitConnectionRefused(guest, url);

      expect(manager.getTabOwner("busy-tab")).not.toBeNull();
      expect(guest.closeCalls).toBe(0);

      pendingDialog.resolve({});
      await execution;
    });

    it("clears the failure flag once the page loads successfully", async () => {
      const manager = createManager();
      const url = "http://127.0.0.1:4204/";
      // 活跃 tab 命中 -102 不会立即关闭，这样才有机会观察失败标记被后续加载清掉。
      const guest = attachAgentTab(manager, "flaky-tab", url, true);
      emitConnectionRefused(guest, url);
      expect(manager.getTabOwner("flaky-tab")).not.toBeNull();
      expect(guest.closeCalls).toBe(0);

      // 模拟 Agent 随后启动了服务并加载成功：did-stop-loading 把 cachedUrl 推进到真实活端口，
      // did-finish-load / did-navigate 清掉 -102 标记；否则下次 turnEnded 仍会把它当成死页关掉。
      const liveUrl = await listen();
      guest.setUrl(liveUrl);
      guest.emit("did-stop-loading");
      guest.emit("did-finish-load");
      endTurnOf(manager, "flaky-tab");
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(manager.getTabOwner("flaky-tab")).not.toBeNull();
      expect(guest.closeCalls).toBe(0);
    });

    it("closes an active agent tab at turn end when the service is still dead", async () => {
      const manager = createManager();
      const deadUrl = await refusedLoopbackUrl();
      const guest = attachAgentTab(manager, "active-dead-tab", deadUrl, true);
      emitConnectionRefused(guest, deadUrl);
      expect(manager.getTabOwner("active-dead-tab")).not.toBeNull();

      endTurnOf(manager, "active-dead-tab");

      await waitFor(() => manager.getTabOwner("active-dead-tab") === null);
      expect(guest.closeCalls).toBe(1);
    });
  });

  describe("turnEnded", () => {
    it("closes agent loopback tabs whose port refuses the connection", async () => {
      const manager = createManager();
      const deadUrl = await refusedLoopbackUrl();
      attachAgentTab(manager, "stale-tab", deadUrl);

      endTurnOf(manager, "stale-tab");

      await waitFor(() => manager.getTabOwner("stale-tab") === null);
    });

    it("keeps agent loopback tabs backed by a live service", async () => {
      const manager = createManager();
      const liveUrl = await listen();
      attachAgentTab(manager, "live-tab", liveUrl);

      endTurnOf(manager, "live-tab");
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(manager.getTabOwner("live-tab")).not.toBeNull();
    });

    it("keeps user owned loopback tabs even when the port is dead", async () => {
      const manager = createManager();
      const deadUrl = await refusedLoopbackUrl();
      const guest = attachUserTab(manager, "user-tab", deadUrl);

      // 用与 user tab 同 scope 的上下文结束 turn：isUserOwnedTab 必须优先于 loopback 清理。
      endTurnOf(manager, "user-tab");
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(manager.getTabOwner("user-tab")).not.toBeNull();
      expect(guest.closeCalls).toBe(0);
    });

    it("keeps agent tabs that never pointed at loopback", async () => {
      const manager = createManager();
      attachAgentTab(manager, "remote-tab", "https://example.com/");

      endTurnOf(manager, "remote-tab");
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(manager.getTabOwner("remote-tab")).not.toBeNull();
    });

    it("closes a refused tab immediately at turn end without waiting for the probe", async () => {
      const manager = createManager();
      const url = "http://127.0.0.1:4205/";
      const guest = attachAgentTab(manager, "known-dead-tab", url);
      // 命中 -102 时因为 tab 处于活跃态而未关闭；turnEnded 直接复用已确认的失败标记。
      emitConnectionRefused(guest, url);
      expect(manager.getTabOwner("known-dead-tab")).not.toBeNull();

      endTurnOf(manager, "known-dead-tab");

      await waitFor(() => manager.getTabOwner("known-dead-tab") === null);
      expect(guest.closeCalls).toBe(1);
    });
  });

  describe("listener hygiene", () => {
    it("removes the loopback listeners when the tab closes", async () => {
      const manager = createManager();
      const url = await refusedLoopbackUrl();
      const guest = attachAgentTab(manager, "cleanup-tab", url);
      expect(guest.listenerCount("did-fail-load")).toBe(1);

      emitConnectionRefused(guest, url);
      await waitFor(() => manager.getTabOwner("cleanup-tab") === null);

      expect(guest.listenerCount("did-fail-load")).toBe(0);
      expect(guest.listenerCount("did-finish-load")).toBe(0);
      expect(guest.listenerCount("did-navigate")).toBe(0);
    });
  });
});
