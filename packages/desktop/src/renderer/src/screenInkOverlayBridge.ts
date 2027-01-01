import { useEffect } from "react";
import type { IPlatformService, ScreenInkSurfaceCommand } from "@zcode/shared";
/**
 * 画笔窗口专用 preload 桥（window.zcodeScreenInkOverlay）的轻量封装，仅供画笔窗口挂载层调用。
 * 业务 UI 组件（packages/ui/src/screen-ink/**）不接触此桥，只通过 IPlatformService / useServices 访问能力。
 */
import {
  InternalChannels,
  type ScreenInkFreezeCommand,
  type ScreenInkFreezeEvent,
  type ScreenInkOperationResult,
  type ScreenInkSendResultRequest,
  type ScreenInkSendStagedRequest,
  type ScreenInkSessionContext,
  type ScreenInkStepToolEvent,
  type ScreenInkTargetSession,
} from "@zcode/shared";

export interface PenOverlayBridge {
  getContext(): Promise<ScreenInkSessionContext | null>;
  selectTarget(target: ScreenInkTargetSession, openSequence: number): void;
  onContext(cb: (session: ScreenInkSessionContext) => void): () => void;
  onDesktopVoiceCommand?(cb: (payload: { active: boolean }) => void): () => void;
  surfaceCommand(
    command: import("@zcode/shared").ScreenInkSurfaceCommand,
    openSequence: number,
  ): void;
  onSurface(callback: (state: import("@zcode/shared").ScreenInkSurfaceState) => void): () => void;
  freezeCommand(command: ScreenInkFreezeCommand): Promise<void>;
  onFreezeChanged(cb: (event: ScreenInkFreezeEvent) => void): () => void;
  onMouseModeChanged?(cb: (payload: { active: boolean }) => void): () => void;
  onStepTool?(cb: (payload: ScreenInkStepToolEvent) => void): () => void;
  onPanelModeChanged?(cb: (payload: { mode: "pen" | "status" }) => void): () => void;
  submitText?(payload: { sessionId: string; text: string }): Promise<ScreenInkOperationResult>;
  abortTask?(payload: { sessionId: string; taskId?: string }): Promise<ScreenInkOperationResult>;
  setCompactPanel?(payload: {
    sessionId: string;
    compact: boolean;
    rect?: { x: number; y: number; width: number; height: number };
  }): Promise<{ ok: boolean }>;
  capturePrimaryScreen(
    sessionId: string,
    silent?: boolean,
  ): Promise<{
    ok: boolean;
    dataBase64?: string;
    width?: number;
    height?: number;
    error?: string;
  }>;
  submitComposite(payload: ScreenInkSendResultRequest): Promise<ScreenInkOperationResult>;
  sendStagedRequest?(payload?: ScreenInkSendStagedRequest): Promise<ScreenInkOperationResult>;
  requestClose(payload: { sessionId?: string; reason?: string }): Promise<void>;
  notifyStroke(sessionId: string): void;
  notifyVoiceSpeaking(sessionId: string, speaking: boolean): void;
  notifyCorrectionRequest?(sessionId: string, cuaTaskId?: string): void;
}

export function getPenOverlayBridge(): PenOverlayBridge | null {
  return typeof window !== "undefined" ? (window.zcodeScreenInkOverlay ?? null) : null;
}

/** 持续监听 Main 经 InternalChannels.ScreenInkServicePort 投递的主窗口 Host MessagePort（支持切换 Host 时替换并关闭旧端口）。 */
export function onPenHostPort(cb: (port: MessagePort) => void): () => void {
  const onMessage = (event: MessageEvent) => {
    if (event.source !== window) return;
    if (event.data?.type !== InternalChannels.ScreenInkServicePort) return;
    const port = event.ports[0];
    if (port) cb(port);
  };
  window.addEventListener("message", onMessage);
  return () => window.removeEventListener("message", onMessage);
}

/** 等待 Main 经 InternalChannels.ScreenInkServicePort 投递的首条主窗口 Host MessagePort。 */
export function waitForPenHostPort(timeoutMs = 15000): Promise<MessagePort | null> {
  return new Promise((resolve) => {
    let settled = false;
    let dispose = () => {};
    const finish = (port: MessagePort | null) => {
      if (settled) return;
      settled = true;
      dispose();
      window.clearTimeout(timer);
      resolve(port);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    dispose = onPenHostPort((port) => finish(port));
  });
}

export function extractScreenInkFolderName(rawPath: string | undefined): string {
  if (!rawPath) return "";
  const trimmed = rawPath.replace(/[\\/]+$/u, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

export function buildScreenInkTargetKey(
  target:
    | { workspaceIdentity?: string; workspacePath: string; sessionId: string | null }
    | null
    | undefined,
): string {
  if (!target) return "__none__";
  return `${target.workspaceIdentity?.trim() || target.workspacePath}::${target.sessionId ?? "__draft__"}`;
}

function cleanScreenInkPreviewText(raw: string, isZh: boolean): string {
  const collapsed = raw
    .replace(/<screen_annotation>[\s\S]*?<\/screen_annotation>/gi, " ")
    .replace(/\[Image:\s*[^\]]*\]/gi, " ")
    .replace(/^(?:用户指令(?:\s*[（(][^）)]*[）)])?\s*[:：]?)\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed) return collapsed.slice(0, 140);
  if (/<screen_annotation>|\[Image:/i.test(raw)) {
    return isZh ? "[屏幕标注截图]" : "[Annotated screenshot]";
  }
  return "";
}

export function extractLastScreenInkMessagePreview(snapshot: unknown, isZh: boolean): string {
  const messages = (
    snapshot as {
      messages?: Array<{
        role?: string;
        content?: string;
        parts?: Array<{ type?: string; content?: string }>;
      }>;
    } | null
  )?.messages;
  if (!Array.isArray(messages) || messages.length === 0) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    const direct = typeof msg.content === "string" ? msg.content.trim() : "";
    if (direct) {
      const cleaned = cleanScreenInkPreviewText(direct, isZh);
      if (cleaned) return cleaned;
    }
    if (Array.isArray(msg.parts)) {
      const partText = msg.parts
        .filter((p) => p?.type === "content" && typeof p.content === "string")
        .map((p) => p.content!.trim())
        .filter(Boolean)
        .join(" ");
      if (partText) {
        const cleaned = cleanScreenInkPreviewText(partText, isZh);
        if (cleaned) return cleaned;
      }
    }
  }
  return "";
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

const OVERLAY_POPUP_SELECTOR =
  '[data-ink-popup], [data-slot="dropdown-menu-content"], [data-slot="dropdown-menu-sub-content"], [data-slot="hover-card-content"], [data-testid="composer-model-panel"]';

/** 只上报内容包络和真实命中区；屏幕坐标、窗口位置与伸缩由 Main 计算。 */
export function useScreenInkSurfaceEnvelope(
  send: (command: ScreenInkSurfaceCommand) => void,
  reportRegions: IPlatformService["setScreenInkMouseChromeRegions"],
  openSequence: number | undefined,
  attachmentPreviewOpen: boolean,
) {
  useEffect(() => {
    if (openSequence === undefined) return;
    let frame = 0;
    let lastEnvelope = "";
    let lastRegions = "";
    const resize = new ResizeObserver(schedule);
    let observed: HTMLElement | null = null;
    const report = () => {
      frame = 0;
      const capsule = document.querySelector<HTMLElement>("[data-ink-envelope]");
      if (capsule !== observed) {
        resize.disconnect();
        observed = capsule;
        if (observed) resize.observe(observed);
      }
      if (!capsule) return;
      const popups = [...document.querySelectorAll<HTMLElement>(OVERLAY_POPUP_SELECTOR)].filter(
        (item) => item.dataset.state !== "closed" && !item.closest("[inert]"),
      );
      const lightbox =
        attachmentPreviewOpen ||
        !!document.querySelector('[data-slot="dialog-overlay"][data-state="open"]');
      const height = Math.ceil(capsule.getBoundingClientRect().height) + 8;
      // 收起态局部窗只有胶囊高度；打开会话/模型菜单或上下文悬浮卡片时向上扩展透明安全区防裁剪，
      // 菜单在扩窗之前可能被 Radix 限制高度；预留上浮包络后交回其原生碰撞定位。

      const desired = Math.max(height, popups.length ? 560 : 0);
      const envelopeKey = `${desired}:${lightbox}:${popups.length > 0}`;
      if (envelopeKey !== lastEnvelope) {
        lastEnvelope = envelopeKey;
        send({ kind: "envelope", height: desired, lightbox, popup: popups.length > 0 });
      }
      const chrome = [
        ...document.querySelectorAll<HTMLElement>('[data-ink-chrome="true"]'),
        ...popups,
      ];
      const rects = chrome
        .filter((element) => !element.closest("[inert]"))
        .map((element) => {
          const { x, y, width, height: h } = element.getBoundingClientRect();
          return { x, y, width, height: h };
        })
        .filter((rect) => rect.width > 0 && rect.height > 0);
      const regionsKey = JSON.stringify(rects);
      if (regionsKey !== lastRegions) {
        lastRegions = regionsKey;
        void reportRegions?.(rects).catch(() => undefined);
      }
    };
    function schedule() {
      if (!frame) frame = requestAnimationFrame(report);
    }
    const mutation = new MutationObserver(schedule);
    mutation.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["style", "data-state", "inert"],
    });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      mutation.disconnect();
      resize.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [attachmentPreviewOpen, openSequence, reportRegions, send]);
}
