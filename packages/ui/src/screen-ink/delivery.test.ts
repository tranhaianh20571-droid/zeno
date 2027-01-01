import { describe, expect, it, vi } from "vitest";
import {
  buildStagedScreenInkText,
  isMainWindowInBackgroundState,
  mergeComposerTextWithScreenInkSegment,
} from "@zcode/shared";
import type { ScreenInkDeliveryDeps, ScreenInkSendOverlayEvent } from "./delivery.js";
import { deliverScreenInkToCurrentChat, deliverStagedScreenInkToCurrentChat } from "./delivery.js";

function makeEvent(overrides: Partial<ScreenInkSendOverlayEvent> = {}): ScreenInkSendOverlayEvent {
  return {
    kind: "send",
    sessionId: "ink-session-1",
    target: "current-chat",
    cuaTaskId: null,
    entrySource: "alt-d",
    payloadText:
      '<screen_annotation>\n用户屏幕标注（1920×1080）：\n</screen_annotation>\n\n用户指令："改颜色"',
    annotationBlock: "<screen_annotation>\n...</screen_annotation>",
    instruction: "改颜色",
    composite: {
      dataBase64: "aGVsbG8=",
      mime: "image/png",
      width: 1920,
      height: 1080,
      screenDip: { width: 1920, height: 1080 },
    },
    commandId: "cmd-1",
    ...overrides,
  };
}

describe("deliverScreenInkToCurrentChat 纯发送控制器", () => {
  it("上传合图为 zcode-artifact:// 附件后发送多模态 user 消息，sendText 不携带 base64", async () => {
    const deps = {
      uploadComposite: vi.fn(async () => ({ ref: "zcode-artifact://s1/art-1", bytes: 5 })),
      createSession: vi.fn(async () => "should-not-be-called"),
      sendText: vi.fn(async (_input: Parameters<ScreenInkDeliveryDeps["sendText"]>[0]) => true),
      revealMiniWindowForBackgroundReply: vi.fn(async () => ({ revealed: false })),
      cuaDriverService: { runSteps: vi.fn() },
      cuaBrainService: { runTask: vi.fn() },
    };
    const res = await deliverScreenInkToCurrentChat(
      makeEvent(),
      { workspacePath: "G:\\proj", activeSessionId: "sess-1" },
      deps,
    );
    expect(res.ok).toBe(true);
    expect(res.sessionId).toBe("sess-1");
    expect(deps.createSession).not.toHaveBeenCalled();
    expect(deps.sendText).toHaveBeenCalledTimes(1);
    const sendArg = deps.sendText.mock.calls[0]![0];
    expect(sendArg.sessionId).toBe("sess-1");
    expect(sendArg.attachment).toEqual({
      ref: "zcode-artifact://s1/art-1",
      fileName: "screen-annotation.png",
      mime: "image/png",
      bytes: 5,
    });
    expect(JSON.stringify(sendArg)).not.toContain("aGVsbG8=");
    expect(deps.cuaDriverService.runSteps).not.toHaveBeenCalled();
    expect(deps.cuaBrainService.runTask).not.toHaveBeenCalled();
  });

  it("Alt+D 入口后台回复联动调用 revealMiniWindowForBackgroundReply；correction-bar 入口不调用", async () => {
    const reveal = vi.fn(async () => ({ revealed: true }));
    const deps = {
      uploadComposite: vi.fn(async () => ({ ref: "zcode-artifact://s1/a", bytes: 5 })),
      createSession: vi.fn(async () => "new-sess"),
      sendText: vi.fn(async (_input: Parameters<ScreenInkDeliveryDeps["sendText"]>[0]) => true),
      revealMiniWindowForBackgroundReply: reveal,
    };
    const altD = await deliverScreenInkToCurrentChat(
      makeEvent({ entrySource: "alt-d" }),
      { workspacePath: "G:\\proj", activeSessionId: "sess-1" },
      deps,
    );
    expect(altD.revealRequested).toBe(true);
    expect(reveal).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "sess-1", workspacePath: "G:\\proj" }),
    );

    reveal.mockClear();
    const bar = await deliverScreenInkToCurrentChat(
      makeEvent({ entrySource: "correction-bar" }),
      { workspacePath: "G:\\proj", activeSessionId: "sess-1" },
      deps,
    );
    expect(bar.revealRequested).toBe(false);
    expect(reveal).not.toHaveBeenCalled();
  });

  it("草稿态（activeSessionId 为空）先建会话并设为当前对话，再上传附件与 sendText", async () => {
    const order: string[] = [];
    const deps = {
      createSession: vi.fn(async () => {
        order.push("create");
        return "sess-new";
      }),
      setActiveSession: vi.fn(() => {
        order.push("setActive");
      }),
      uploadComposite: vi.fn(async () => {
        order.push("upload");
        return { ref: "zcode-artifact://sess-new/pic", bytes: 100 };
      }),
      sendText: vi.fn(async (_input: { sessionId: string }) => {
        order.push("send");
        return true;
      }),
    };
    const res = await deliverScreenInkToCurrentChat(
      makeEvent(),
      { workspacePath: "G:\\proj", workspaceIdentity: "ws-id", activeSessionId: null },
      deps,
    );
    expect(res.ok).toBe(true);
    expect(order).toEqual(["create", "setActive", "upload", "send"]);
    expect(deps.sendText.mock.calls[0]![0]).toMatchObject({
      sessionId: "sess-new",
      workspacePath: "G:\\proj",
      workspaceIdentity: "ws-id",
    });
  });

  it("非 zcode-artifact:// 引用或 sendText 被拒时不报错抛出，返回结构化失败", async () => {
    const badRef = await deliverScreenInkToCurrentChat(
      makeEvent(),
      { workspacePath: "G:\\proj", activeSessionId: "s" },
      {
        createSession: vi.fn(),
        uploadComposite: vi.fn(async () => ({ ref: "file:///tmp/x.png", bytes: 1 })),
        sendText: vi.fn(async (_input: Parameters<ScreenInkDeliveryDeps["sendText"]>[0]) => true),
      },
    );
    expect(badRef.ok).toBe(false);
    expect(badRef.error).toBe("invalid_artifact_ref");

    const rejected = await deliverScreenInkToCurrentChat(
      makeEvent(),
      { workspacePath: "G:\\proj", activeSessionId: "s" },
      {
        createSession: vi.fn(),
        uploadComposite: vi.fn(async () => ({ ref: "zcode-artifact://s/1", bytes: 1 })),
        sendText: vi.fn(async () => false),
      },
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toBe("send_text_rejected");
  });

  it("buildStagedScreenInkText、mergeComposerTextWithScreenInkSegment 与多图暂存发送", async () => {
    expect(isMainWindowInBackgroundState({ visible: true, minimized: false, focused: true })).toBe(
      false,
    );
    expect(isMainWindowInBackgroundState({ visible: true, minimized: false, focused: false })).toBe(
      true,
    );
    expect(
      isMainWindowInBackgroundState({
        visible: true,
        minimized: false,
        focused: false,
        fullyOccluded: false,
      }),
    ).toBe(false);
    expect(
      isMainWindowInBackgroundState({
        visible: true,
        minimized: false,
        focused: false,
        fullyOccluded: true,
      }),
    ).toBe(true);
    expect(isMainWindowInBackgroundState({ visible: true, minimized: true, focused: true })).toBe(
      true,
    );
    expect(
      isMainWindowInBackgroundState({ visible: false, minimized: false, focused: false }),
    ).toBe(true);

    const seg1 = buildStagedScreenInkText([
      {
        index: 1,
        annotationBlock: "<screen_annotation>A</screen_annotation>",
        instruction: "第一处",
      },
    ]);
    expect(seg1).toContain("1 张全屏合成标注图");
    expect(seg1).toContain("--- 截图标注 #1 ---");

    const seg2 = buildStagedScreenInkText([
      {
        index: 1,
        annotationBlock: "<screen_annotation>A</screen_annotation>",
        instruction: "第一处",
      },
      {
        index: 2,
        annotationBlock: "<screen_annotation>B</screen_annotation>",
        instruction: "第二处",
      },
    ]);
    expect(seg2).toContain("2 张全屏合成标注图");
    expect(seg2).toContain("--- 截图标注 #2 ---");

    const withNote = mergeComposerTextWithScreenInkSegment({
      currentText: "先看这里",
      previousSegment: "",
      nextSegment: seg1,
    });
    expect(withNote).toBe(`先看这里\n\n${seg1}`);
    const updated = mergeComposerTextWithScreenInkSegment({
      currentText: withNote,
      previousSegment: seg1,
      nextSegment: seg2,
    });
    expect(updated).toBe(`先看这里\n\n${seg2}`);
    expect(
      mergeComposerTextWithScreenInkSegment({
        currentText: updated,
        previousSegment: seg2,
        nextSegment: "",
      }),
    ).toBe("先看这里");

    const sendText = vi.fn(async () => true);
    const uploadComposite = vi.fn(async (input: { fileName?: string }) => ({
      ref: `zcode-artifact://s1/${input.fileName}`,
      bytes: 5,
    }));
    const stagedResult = await deliverStagedScreenInkToCurrentChat(
      {
        snapshot: {
          revision: 2,
          formattedText: seg2,
          entries: [
            {
              stageId: "st-1",
              commandId: "c-1",
              index: 1,
              createdAt: 1,
              entrySource: "alt-d",
              annotationBlock: "<screen_annotation>A</screen_annotation>",
              instruction: "第一处",
              composite: {
                dataBase64: "aGVsbG8=",
                mime: "image/png",
                width: 1920,
                height: 1080,
                screenDip: { width: 1920, height: 1080 },
              },
            },
            {
              stageId: "st-2",
              commandId: "c-2",
              index: 2,
              createdAt: 2,
              entrySource: "alt-d",
              annotationBlock: "<screen_annotation>B</screen_annotation>",
              instruction: "第二处",
              composite: {
                dataBase64: "d29ybGQ=",
                mime: "image/png",
                width: 1920,
                height: 1080,
                screenDip: { width: 1920, height: 1080 },
              },
            },
          ],
        },
        text: updated,
        entrySource: "alt-d",
      },
      { workspacePath: "G:\\proj", activeSessionId: "s1" },
      { createSession: vi.fn(), uploadComposite, sendText },
    );
    expect(stagedResult.ok).toBe(true);
    expect(stagedResult.sentStageIds).toEqual(["st-1", "st-2"]);
    expect(stagedResult.artifactRefs).toEqual([
      "zcode-artifact://s1/screen-annotation-1.png",
      "zcode-artifact://s1/screen-annotation-2.png",
    ]);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(
      (
        sendText.mock.calls[0] as unknown as Array<{ attachments?: Array<{ fileName: string }> }>
      )[0]?.attachments?.map((a) => a.fileName),
    ).toEqual(["screen-annotation-1.png", "screen-annotation-2.png"]);
  });
});

describe("画笔浮条正文与已有附件投递", () => {
  it("跳过空草稿；纯文本和本地附件均不经过合图上传", async () => {
    const createSession = vi.fn(async () => "created");
    const uploadComposite = vi.fn();
    const uploadAttachment = vi.fn<NonNullable<ScreenInkDeliveryDeps["uploadAttachment"]>>(
      async ({ attachment }) => ({
        ref: attachment.localPath!,
        fileName: attachment.filename,
        mime: attachment.mimeType,
        bytes: 1,
      }),
    );
    const sendText = vi.fn<ScreenInkDeliveryDeps["sendText"]>(async () => true);
    const deps = { createSession, uploadComposite, uploadAttachment, sendText };
    const target = { workspacePath: "/workspace", activeSessionId: "existing" };
    const draft = {
      snapshot: { revision: 0, entries: [], formattedText: "" },
      entrySource: "alt-d" as const,
    };
    expect(
      await deliverStagedScreenInkToCurrentChat({ ...draft, text: " " }, target, deps),
    ).toMatchObject({ ok: false });
    expect(sendText).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    await deliverStagedScreenInkToCurrentChat({ ...draft, text: "纯文本" }, target, deps);
    expect(sendText).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: "纯文本", attachments: [] }),
    );
    const files = [
      {
        id: "video",
        filename: "clip.mp4",
        mimeType: "video/mp4",
        sizeBytes: 1,
        localPath: "/clip.mp4",
      },
      {
        id: "file",
        filename: "source.ts",
        mimeType: "text/plain",
        sizeBytes: 1,
        localPath: "/source.ts",
      },
    ];
    await deliverStagedScreenInkToCurrentChat({ ...draft, text: "带附件", files }, target, deps);
    expect(sendText).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: "带附件",
        attachments: [
          expect.objectContaining({ ref: "/clip.mp4", mime: "video/mp4" }),
          expect.objectContaining({ ref: "/source.ts", mime: "text/plain" }),
        ],
      }),
    );
    expect(uploadComposite).not.toHaveBeenCalled();
  });

  it("纯文字暂存条目仅做简洁 --- 隔断且不计入图片编号与合图上传", async () => {
    expect(
      buildStagedScreenInkText([{ kind: "text", index: 0, instruction: "只补充一句文字说明" }]),
    ).toBe("只补充一句文字说明");
    const textOnly = buildStagedScreenInkText([
      { kind: "text", index: 0, instruction: "第一段" },
      { kind: "text", index: 0, instruction: "第二段" },
    ]);
    expect(textOnly).toBe("第一段\n\n---\n\n第二段");
    expect(textOnly).not.toContain("[Image:");
    expect(textOnly).not.toContain("<screen_annotation>");

    const mixed = buildStagedScreenInkText([
      { kind: "text", index: 0, instruction: "先看说明" },
      {
        index: 1,
        annotationBlock: "<screen_annotation>A</screen_annotation>",
        instruction: "改深色",
      },
      { kind: "text", index: 0, instruction: "最后补充" },
    ]);
    expect(mixed).toContain("[Image: 1 张全屏合成标注图");
    expect(mixed).toContain("--- 截图标注 #1 ---");
    expect(mixed).not.toContain("截图标注 #2");
    expect(mixed).toContain("先看说明");
    expect(mixed).toContain("最后补充");

    const uploadComposite = vi.fn(async (input: { fileName?: string }) => ({
      ref: `zcode-artifact://s1/${input.fileName}`,
      bytes: 5,
    }));
    const sendText = vi.fn<ScreenInkDeliveryDeps["sendText"]>(async () => true);
    const result = await deliverStagedScreenInkToCurrentChat(
      {
        snapshot: {
          revision: 3,
          formattedText: mixed,
          entries: [
            {
              kind: "text",
              stageId: "text-1",
              commandId: "c-text-1",
              index: 0,
              createdAt: 1,
              entrySource: "alt-d",
              instruction: "先看说明",
            },
            {
              stageId: "ann-1",
              commandId: "c-ann-1",
              index: 1,
              createdAt: 2,
              entrySource: "alt-d",
              annotationBlock: "<screen_annotation>A</screen_annotation>",
              instruction: "改深色",
              composite: {
                dataBase64: "aGVsbG8=",
                mime: "image/png",
                width: 1920,
                height: 1080,
                screenDip: { width: 1920, height: 1080 },
              },
            },
            {
              kind: "text",
              stageId: "text-2",
              commandId: "c-text-2",
              index: 0,
              createdAt: 3,
              entrySource: "alt-d",
              instruction: "最后补充",
            },
          ],
        },
        text: mixed,
        entrySource: "alt-d",
      },
      { workspacePath: "/workspace", activeSessionId: "existing" },
      { createSession: vi.fn(), uploadComposite, sendText },
    );
    expect(result.ok).toBe(true);
    expect(result.sentStageIds).toEqual(["text-1", "ann-1", "text-2"]);
    expect(result.artifactRefs).toEqual(["zcode-artifact://s1/screen-annotation-1.png"]);
    expect(uploadComposite).toHaveBeenCalledTimes(1);
    expect(uploadComposite.mock.calls[0]![0]).toMatchObject({
      fileName: "screen-annotation-1.png",
      dataBase64: "aGVsbG8=",
    });
    expect(sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: mixed,
        attachments: [expect.objectContaining({ fileName: "screen-annotation-1.png" })],
      }),
    );
  });
});
