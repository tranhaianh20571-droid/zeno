/**
 * MiniSkydive 与窗口 Local Host 的专用 RPC attachment 桥（Main 侧）。
 *
 * 设计依据：MiniSkydive 已从主 Agent CuaTask 队列解绑，Main 只通过 Host 暴露的独立
 * `mini-skydive` 频道（IMiniSkydiveService）请求「内存态模型/API Key 配置注入」与「横栏 WS 不可用时的
 * 提交/停止兜底」，不再复用 `cua-steer` 或订阅 `CUA_RUNTIME_STATE_BROADCAST_CHANNEL`。
 */
import { ChannelClient, MessagePortProtocol, ProxyChannel } from "@zcode/rpc";
import { HostMessageTypes } from "@zcode/shared";
import { wrapMessagePortMain } from "./screenInkOverlayTypes.js";

export interface MiniSkydiveHostClient {
  syncConfig(): Promise<void>;
  submitPrompt(text: string): Promise<{ ok: boolean; error?: string }>;
  stopTask(): Promise<{ ok: boolean; error?: string }>;
}

export interface MiniSkydiveHostTarget {
  postMessage(message: unknown, transfer?: unknown[]): boolean | void;
}

export function createMiniSkydiveHostAttachmentBridge(deps: {
  resolveHost: () => { process: MiniSkydiveHostTarget } | null;
  createMessageChannel: () => { port1: unknown; port2: unknown };
  logger?: { warn?(message: string, ...args: unknown[]): void };
}) {
  let current: {
    host: MiniSkydiveHostTarget;
    attachmentId: string;
    client: MiniSkydiveHostClient;
    dispose: () => void;
  } | null = null;

  const detach = (): void => {
    const entry = current;
    if (!entry) return;
    current = null;
    try {
      entry.dispose();
    } catch {
      // ignore
    }
    try {
      entry.host.postMessage({
        type: HostMessageTypes.DetachServicePort,
        attachmentId: entry.attachmentId,
      });
    } catch {
      // ignore
    }
  };

  const ensure = (): MiniSkydiveHostClient | null => {
    const target = deps.resolveHost();
    if (!target) return null;
    if (current && current.host === target.process) return current.client;
    detach();
    const { port1, port2 } = deps.createMessageChannel();
    const attachmentId = `miniskydive-host-${Math.random().toString(36).slice(2)}`;
    try {
      target.process.postMessage(
        {
          type: HostMessageTypes.AttachServicePort,
          requestId: `${attachmentId}-req`,
          attachmentId,
          clientMode: "desktop-continuous",
          scope: { kind: "local" },
        },
        [port2],
      );
      const protocol = new MessagePortProtocol(wrapMessagePortMain(port1));
      const channelClient = new ChannelClient(protocol);
      const client = ProxyChannel.toService<MiniSkydiveHostClient>(
        channelClient.getChannel("mini-skydive"),
      );
      current = {
        host: target.process,
        attachmentId,
        client,
        dispose: () => {
          channelClient.dispose();
          protocol.disconnect();
          try {
            (port1 as { close?: () => void } | null)?.close?.();
          } catch {
            // ignore
          }
        },
      };
      return client;
    } catch (error) {
      deps.logger?.warn?.("[miniskydive] attach Host mini-skydive channel failed", error);
      try {
        (port1 as { close?: () => void } | null)?.close?.();
      } catch {
        // ignore
      }
      return null;
    }
  };

  return {
    ensure,
    detach,
    syncConfig: async (): Promise<void> => {
      await ensure()?.syncConfig();
    },
    submitPrompt: async (text: string): Promise<{ ok: boolean; error?: string }> => {
      const client = ensure();
      if (!client) return { ok: false, error: "No desktop-local Host available for MiniSkydive" };
      return client.submitPrompt(text);
    },
    stopTask: async (): Promise<void> => {
      await ensure()?.stopTask().catch(() => undefined);
    },
  };
}
