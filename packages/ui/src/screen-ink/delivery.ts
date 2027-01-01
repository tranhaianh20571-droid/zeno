/**
 * 画笔「当前对话」投递纯控制器（工单 04 Track F，spec §2.5.1）。
 *
 * 纯函数依赖注入设计，结构上不接收 `cuaDriverService` / `cuaBrainService` / `cuaSteerService`，
 * 保证纯提问路径 0 调用任何 CUA 服务：
 * 1. 解析目标会话（当前活跃会话，或草稿态新建会话）；
 * 2. 通过 `uploadComposite` 上传合图得到 `zcode-artifact://` ref（不把 base64 常驻 store）；
 * 3. 发送标准多模态 `user` 消息（`text` = 完整 `<screen_annotation>` + 指令，`attachments` 只带 ref）；
 * 4. 若入口来自全局快捷键 `Alt+D`（或后台标记）则调用 `revealMiniWindowForBackgroundReply`，
 *    由 Main 判断主窗是否在前台决定是否真正弹小浮窗（Track H）。
 */
import {
  parseRemoteWorkspaceIdentity,
  type ScreenInkEntrySourceKind,
  type ScreenInkOverlayEvent,
  type ScreenInkStagedDraftSnapshot,
  type ZCodePromptAttachment,
} from "@zcode/shared";

import {
  serializeChatComposerAttachment,
  type ChatComposerAttachment,
} from "../lib/chatAttachments.js";

export type ScreenInkSendOverlayEvent = Extract<ScreenInkOverlayEvent, { kind: "send" }>;

export interface ScreenInkDeliveryAttachment {
  ref: string;
  fileName: string;
  mime: string;
  bytes: number;
}

export interface ScreenInkDeliveryTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  activeSessionId: string | null;
}

export interface ScreenInkDeliveryDeps {
  uploadComposite(input: {
    sessionId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    dataBase64: string;
    mime: "image/png" | "image/jpeg";
    fileName?: string;
  }): Promise<{ ref: string; bytes: number }>;
  uploadAttachment?(input: {
    sessionId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    attachment: ZCodePromptAttachment;
  }): Promise<ScreenInkDeliveryAttachment | null>;
  createSession(input: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<string | null>;
  sendText(input: {
    sessionId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    text: string;
    attachment?: ScreenInkDeliveryAttachment;
    attachments?: ScreenInkDeliveryAttachment[];
    planEnabled?: boolean;
  }): Promise<boolean>;
  setActiveSession?(input: {
    workspacePath: string;
    workspaceIdentity?: string;
    sessionId: string;
  }): void;
  revealMiniWindowForBackgroundReply?(options: {
    sessionId?: string;
    workspacePath?: string;
    reason?: string;
  }): Promise<unknown>;
}

export interface ScreenInkDeliveryResult {
  ok: boolean;
  sessionId?: string;
  artifactRef?: string;
  artifactRefs?: string[];
  sentStageIds?: string[];
  error?: string;
  revealRequested?: boolean;
}

export function base64DecodedByteLength(dataBase64: string): number {
  if (!dataBase64) return 0;
  const padding = dataBase64.endsWith("==") ? 2 : dataBase64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((dataBase64.length * 3) / 4) - padding);
}

/**
 * 投递暂存的多张画笔截图 + 分段文本到当前/指定会话（主窗与小浮屏共用唯一投递逻辑）：
 * - 按顺序上传全部暂存合图得到 `zcode-artifact://` refs（文件名 `screen-annotation-1.png`…）；
 * - 以单条多模态 V4 `sendText` 发出，返回 `sentStageIds` 供调用方幂等清理暂存缓冲。
 */
export async function deliverStagedScreenInkToCurrentChat(
  input: {
    readonly snapshot: ScreenInkStagedDraftSnapshot;
    readonly files?: readonly ChatComposerAttachment[];
    readonly text: string;
    readonly entrySource: ScreenInkEntrySourceKind;
    readonly planEnabled?: boolean;
  },
  target: ScreenInkDeliveryTarget,
  deps: ScreenInkDeliveryDeps,
): Promise<ScreenInkDeliveryResult> {
  const entries = input.snapshot.entries;
  if (!entries.length && !input.files?.length && !input.text.trim()) {
    return { ok: false, error: "no_staged_items" };
  }
  if (!target.workspacePath.trim()) return { ok: false, error: "no_workspace" };

  let sessionId = target.activeSessionId?.trim() || "";
  if (!sessionId) {
    const created = await deps.createSession({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    });
    if (!created) return { ok: false, error: "create_session_failed" };
    sessionId = created;
    deps.setActiveSession?.({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      sessionId,
    });
  }

  const attachments: ScreenInkDeliveryAttachment[] = [];
  // 纯文字暂存条目只参与文本拼接，不携带合图；图片编号仅统计带图标注条目。
  const annotationEntries = entries.filter((entry) => entry.kind !== "text" && entry.composite);
  for (let index = 0; index < annotationEntries.length; index += 1) {
    const entry = annotationEntries[index]!;
    const composite = entry.composite!;
    const fileName = `screen-annotation-${index + 1}.png`;
    const uploaded = await deps.uploadComposite({
      sessionId,
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      dataBase64: composite.dataBase64,
      mime: composite.mime,
      fileName,
    });
    if (!uploaded.ref.startsWith("zcode-artifact://")) {
      return { ok: false, sessionId, error: "invalid_artifact_ref" };
    }
    attachments.push({
      ref: uploaded.ref,
      fileName,
      mime: composite.mime,
      bytes:
        typeof uploaded.bytes === "number" && uploaded.bytes > 0
          ? uploaded.bytes
          : base64DecodedByteLength(composite.dataBase64),
    });
  }

  const targetIsRemote = !!parseRemoteWorkspaceIdentity(target.workspaceIdentity ?? "");
  for (const file of input.files ?? []) {
    // 本机路径不可直接交给远端模型；经同一事务发送文件字节。
    const attachment = await serializeChatComposerAttachment(
      targetIsRemote ? { ...file, localPath: undefined } : file,
      { inlineBinaryFile: true },
    );
    const uploaded = await deps.uploadAttachment?.({
      sessionId,
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      attachment,
    });
    if (!uploaded) return { ok: false, sessionId, error: "attachment_upload_failed" };
    attachments.push(uploaded);
  }

  const finalText = input.text.trim() ? input.text : input.snapshot.formattedText;
  const sent = await deps.sendText({
    sessionId,
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    text: finalText,
    ...(attachments[0] ? { attachment: attachments[0] } : {}),
    attachments,
    ...(input.planEnabled !== undefined ? { planEnabled: input.planEnabled } : {}),
  });
  const artifactRefs = attachments.map((item) => item.ref);
  if (!sent) {
    return {
      ok: false,
      sessionId,
      artifactRef: artifactRefs[0],
      artifactRefs,
      error: "send_text_rejected",
    };
  }

  let revealRequested = false;
  if (input.entrySource === "alt-d" && deps.revealMiniWindowForBackgroundReply) {
    revealRequested = true;
    await deps
      .revealMiniWindowForBackgroundReply({
        sessionId,
        workspacePath: target.workspacePath,
        reason: "screen-ink-current-chat",
      })
      .catch(() => undefined);
  }

  return {
    ok: true,
    sessionId,
    artifactRef: artifactRefs[0],
    artifactRefs,
    sentStageIds: entries.map((entry) => entry.stageId),
    revealRequested,
  };
}

export async function deliverScreenInkToCurrentChat(
  event: ScreenInkSendOverlayEvent,
  target: ScreenInkDeliveryTarget,
  deps: ScreenInkDeliveryDeps,
): Promise<ScreenInkDeliveryResult> {
  if (event.target !== "current-chat") {
    return { ok: false, error: "not_current_chat_target" };
  }
  if (!target.workspacePath.trim()) {
    return { ok: false, error: "no_workspace" };
  }

  let sessionId = target.activeSessionId?.trim() || "";
  if (!sessionId) {
    const created = await deps.createSession({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    });
    if (!created) return { ok: false, error: "create_session_failed" };
    sessionId = created;
    deps.setActiveSession?.({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      sessionId,
    });
  }

  const uploaded = await deps.uploadComposite({
    sessionId,
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    dataBase64: event.composite.dataBase64,
    mime: event.composite.mime,
  });
  if (!uploaded.ref.startsWith("zcode-artifact://")) {
    return { ok: false, error: "invalid_artifact_ref" };
  }

  const attachment = {
    ref: uploaded.ref,
    fileName: "screen-annotation.png",
    mime: event.composite.mime,
    bytes:
      typeof uploaded.bytes === "number" && uploaded.bytes > 0
        ? uploaded.bytes
        : base64DecodedByteLength(event.composite.dataBase64),
  };

  const sent = await deps.sendText({
    sessionId,
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    text: event.payloadText,
    attachment,
  });
  if (!sent) {
    return { ok: false, sessionId, artifactRef: uploaded.ref, error: "send_text_rejected" };
  }

  let revealRequested = false;
  if (event.entrySource === "alt-d" && deps.revealMiniWindowForBackgroundReply) {
    // 后台/快捷键入口：请求后台回复联动（Main 判断主窗是否在前台可见，前台不弹小浮窗）。
    revealRequested = true;
    await deps
      .revealMiniWindowForBackgroundReply({
        sessionId,
        workspacePath: target.workspacePath,
        reason: "screen-ink-current-chat",
      })
      .catch(() => undefined);
  }

  return { ok: true, sessionId, artifactRef: uploaded.ref, revealRequested };
}
