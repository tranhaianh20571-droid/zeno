import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { BrowserCommand } from "@zcode/shared";

export type OpenRemoteTcpChannel = (port: number) => Promise<Duplex>;

export interface SshBrowserPortForwarder {
  rewriteCommand(
    scope: {
      readonly remoteSessionId?: string;
      readonly workspacePath?: string;
      readonly workspaceIdentity?: string;
    },
    command: BrowserCommand,
  ): Promise<BrowserCommand>;
  disposeScope(remoteSessionId: string): Promise<void>;
  disposeAll(): Promise<void>;
}

interface ForwardEntry {
  readonly localPort: number;
  readonly server: Server;
  readonly sockets: Set<Socket>;
  close(): Promise<void>;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "127.0.0.1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(normalized)
  );
}

function parseLoopbackUrl(rawUrl: string): { readonly url: URL; readonly remotePort: number } | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!isLoopbackHostname(url.hostname)) return null;
  const rawPort = url.port || (url.protocol === "https:" ? "443" : "80");
  const remotePort = Number(rawPort);
  if (!Number.isInteger(remotePort) || remotePort <= 0 || remotePort > 65_535) return null;
  return { url, remotePort };
}

function rewriteUrlPort(parsed: URL, localPort: number): string {
  const rewritten = new URL(parsed.toString());
  rewritten.hostname = "127.0.0.1";
  rewritten.port = String(localPort);
  return rewritten.toString();
}

async function startLoopbackForward(
  remotePort: number,
  openRemoteChannel: OpenRemoteTcpChannel,
): Promise<ForwardEntry> {
  const sockets = new Set<Socket>();
  const server = createServer((clientSocket) => {
    sockets.add(clientSocket);
    let remoteChannel: Duplex | undefined;
    const cleanup = () => {
      sockets.delete(clientSocket);
      clientSocket.destroy();
      remoteChannel?.destroy();
    };
    clientSocket.on("error", cleanup);
    clientSocket.on("close", cleanup);
    void openRemoteChannel(remotePort).then(
      (channel) => {
        if (clientSocket.destroyed) {
          channel.destroy();
          return;
        }
        remoteChannel = channel;
        channel.on("error", cleanup);
        channel.on("close", cleanup);
        clientSocket.pipe(channel);
        channel.pipe(clientSocket);
      },
      () => cleanup(),
    );
  });
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const localPort = (server.address() as AddressInfo).port;
  let closing: Promise<void> | undefined;
  return {
    localPort,
    server,
    sockets,
    close() {
      closing ??= (async () => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        if (!server.listening) return;
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      })();
      return closing;
    },
  };
}

/**
 * 为 SSH 远端会话的 Browser Use 提供按需 loopback 端口转发：
 * 仅在 `remoteSessionId` 存在、目标连接暴露 `openRemoteTcpChannel` 且 URL 指向 loopback 时，
 * 在本机 127.0.0.1:0 懒建隧道并改写 navigate / waitForURL 地址，随远端会话释放一并回收。
 */
export function createSshBrowserPortForwarder(deps: {
  resolveChannelOpener(scope: {
    readonly remoteSessionId: string;
    readonly workspacePath: string;
    readonly workspaceIdentity: string;
  }): OpenRemoteTcpChannel | undefined;
  onError?: (error: unknown, context: { remoteSessionId: string; remotePort: number }) => void;
}): SshBrowserPortForwarder {
  const byScope = new Map<string, Map<number, Promise<ForwardEntry>>>();

  const ensureLocalPort = async (
    scope: {
      readonly remoteSessionId: string;
      readonly workspacePath: string;
      readonly workspaceIdentity: string;
    },
    remotePort: number,
  ): Promise<number | undefined> => {
    const opener = deps.resolveChannelOpener(scope);
    if (!opener) return undefined;
    let ports = byScope.get(scope.remoteSessionId);
    if (!ports) {
      ports = new Map();
      byScope.set(scope.remoteSessionId, ports);
    }
    let pending = ports.get(remotePort);
    if (!pending) {
      pending = startLoopbackForward(remotePort, opener).catch((error) => {
        ports?.delete(remotePort);
        if (ports && ports.size === 0) byScope.delete(scope.remoteSessionId);
        throw error;
      });
      ports.set(remotePort, pending);
    }
    try {
      return (await pending).localPort;
    } catch (error) {
      deps.onError?.(error, { remoteSessionId: scope.remoteSessionId, remotePort });
      return undefined;
    }
  };

  return {
    async rewriteCommand(scope, command) {
      if (!scope.remoteSessionId || !scope.workspaceIdentity?.trim() || !scope.workspacePath) {
        return command;
      }
      const rawUrl =
        command.method === "navigate"
          ? command.url
          : command.method === "playwright" && command.action.name === "waitForURL"
            ? command.action.url
            : undefined;
      if (!rawUrl) return command;
      const parsed = parseLoopbackUrl(rawUrl);
      if (!parsed) return command;
      const localPort = await ensureLocalPort(
        {
          remoteSessionId: scope.remoteSessionId,
          workspacePath: scope.workspacePath,
          workspaceIdentity: scope.workspaceIdentity,
        },
        parsed.remotePort,
      );
      if (localPort === undefined) return command;
      const rewritten = rewriteUrlPort(parsed.url, localPort);
      if (command.method === "navigate") {
        return { ...command, url: rewritten };
      }
      if (command.method === "playwright" && command.action.name === "waitForURL") {
        return { ...command, action: { ...command.action, url: rewritten } };
      }
      return command;
    },

    async disposeScope(remoteSessionId) {
      const ports = byScope.get(remoteSessionId);
      if (!ports) return;
      byScope.delete(remoteSessionId);
      const entries = await Promise.allSettled(ports.values());
      await Promise.allSettled(
        entries.flatMap((entry) => (entry.status === "fulfilled" ? [entry.value.close()] : [])),
      );
    },

    async disposeAll() {
      const ids = [...byScope.keys()];
      await Promise.allSettled(ids.map((id) => this.disposeScope(id)));
    },
  };
}
