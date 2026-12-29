/**
 * 画笔窗口专用 preload 桥（window.zcodeScreenInkOverlay）的轻量封装，仅供画笔窗口挂载层调用。
 * 业务 UI 组件（packages/ui/src/screen-ink/**）不接触此桥，只通过 IPlatformService / useServices 访问能力。
 */
import {
  InternalChannels,
  type ScreenInkOperationResult,
  type ScreenInkSendResultRequest,
  type ScreenInkSendStagedRequest,
  type ScreenInkSessionContext,
  type ScreenInkStepToolEvent,
} from "@zcode/shared";

export interface PenOverlayBridge {
  getContext(): Promise<ScreenInkSessionContext | null>;
  onContext(cb: (session: ScreenInkSessionContext) => void): () => void;
  onDesktopVoiceCommand?(cb: (payload: { active: boolean }) => void): () => void;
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
  capturePrimaryScreen(sessionId: string): Promise<{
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
  target: { workspaceIdentity?: string; workspacePath: string; sessionId: string | null } | null | undefined,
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
