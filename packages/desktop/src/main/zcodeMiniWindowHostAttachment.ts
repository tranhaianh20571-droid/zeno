/**
 * 小浮窗挂载主窗口 Host 的适配器（Track G，未接线，Track H 注入真实 child / MessageChannelMain / webContents）。
 *
 * 关键协议事实（来自 preload/index.ts 与 host/index.ts）：
 * - Main 向主窗口 Host utilityProcess 发 HostMessageTypes.AttachServicePort，transfer port2；
 *   Host 收到后若数据库尚未 ready 会暂存到 pendingStartupAttachments，ready 后才 expose；
 * - Main 向 mini renderer webContents 投递 InternalChannels.ServicePort，payload 只需满足
 *   databaseStartupPortPayloadSchema（含 databaseStartupId），preload 会原样转发给 window.postMessage；
 * - 因此若通过通用 preload（window.zcode）加载小浮窗，renderer 端也必须像主窗口一样接收
 *   InternalChannels.ServicePort；若用专用 preload 则监听自定义 channel 亦可（由 rendererMessage 注入）。
 * - 释放时向 Host 发 HostMessageTypes.DetachServicePort + attachmentId 并关闭 port1。
 */
import { HostMessageTypes, InternalChannels } from "@zcode/shared";
import type {
  MiniWindowHostAttachmentHandle,
  MiniWindowWebContentsLike,
  MiniWindowAttachToHost,
} from "./zcodeMiniWindowTypes.js";

export interface MiniWindowMessagePortMainLike {
  close(): void;
  postMessage?(message: unknown): void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface MiniWindowMessageChannelLike {
  readonly port1: MiniWindowMessagePortMainLike;
  readonly port2: MiniWindowMessagePortMainLike;
}

export interface MiniWindowHostProcessLike {
  postMessage(message: unknown, transfer?: unknown[]): boolean | void;
}

export interface MiniWindowRendererTargetRef {
  readonly webContents: MiniWindowWebContentsLike;
}

export interface CreateMiniWindowAttachToHostOptions {
  readonly createMessageChannel: () => MiniWindowMessageChannelLike;
  /**
   * 返回主窗口 Host utilityProcess 及其 databaseStartupId；
   * 主窗口 Host 不存在（已退出/尚未创建）时返回 null（控制器会保留窗口并允许下次重试）。
   */
  readonly getMainHost: () => {
    process: MiniWindowHostProcessLike;
    databaseStartupId: string;
  } | null;
  /** 投递到 mini renderer 的 IPC channel，默认使用既有 InternalChannels.ServicePort（复用现有 preload 转发）。 */
  readonly rendererChannel?: string;
  readonly onRendererChannelPayload?: (input: {
    databaseStartupId: string;
    attachmentId: string;
  }) => Record<string, unknown>;
  readonly logger?: {
    info?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
  };
}

export function createMiniWindowAttachToHost(
  options: CreateMiniWindowAttachToHostOptions,
): MiniWindowAttachToHost {
  return (params) => {
    const host = options.getMainHost();
    if (!host) {
      throw new Error(
        `[mini-window] main window Host unavailable for attachmentId=${params.attachmentId}`,
      );
    }

    const { port1, port2 } = options.createMessageChannel();
    try {
      host.process.postMessage(
        {
          type: HostMessageTypes.AttachServicePort,
          requestId: params.requestId,
          attachmentId: params.attachmentId,
          clientMode: params.clientMode,
          scope: { kind: "local" },
        },
        [port2],
      );

      const payload = options.onRendererChannelPayload
        ? options.onRendererChannelPayload({
            databaseStartupId: host.databaseStartupId,
            attachmentId: params.attachmentId,
          })
        : {
            // 关键：复用 preload/index.ts 的 InternalChannels.ServicePort 通道时，
            // preload 用 databaseStartupPortPayloadSchema（.strict()，仅含 databaseStartupId）校验；
            // 默认 payload 绝不能多塞 attachmentId，否则 preload 会判定不合法并 port.close()。
            databaseStartupId: host.databaseStartupId,
          };
      params.webContents.postMessage(
        options.rendererChannel ?? InternalChannels.ServicePort,
        payload,
        [port1],
      );
    } catch (error) {
      try {
        port1.close();
      } catch {
        // 忽略关闭失败
      }
      throw error;
    }

    let detached = false;
    return {
      attachmentId: params.attachmentId,
      detach: () => {
        if (detached) return;
        detached = true;
        try {
          host.process.postMessage({
            type: HostMessageTypes.DetachServicePort,
            attachmentId: params.attachmentId,
          });
        } catch (error) {
          options.logger?.warn?.(
            `[mini-window] failed to send DetachServicePort for ${params.attachmentId}`,
            error,
          );
        }
        try {
          port1.close();
        } catch (error) {
          options.logger?.warn?.(
            `[mini-window] failed to close mini window attachment port ${params.attachmentId}`,
            error,
          );
        }
      },
    } satisfies MiniWindowHostAttachmentHandle;
  };
}
