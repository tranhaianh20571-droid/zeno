import { describe, expect, it } from "vitest";
import {
  applySenseVoiceSnapshot,
  parseSenseVoiceWsEvent,
  parseSherpaOnnxWsEvent,
  stripSenseVoiceTags,
} from "./asrProtocol.js";
import {
  LOCAL_SENSEVOICE_WIN32_X64_MANIFEST,
  collectLocalSenseVoiceExpectedFiles,
  getLocalSenseVoiceManifest,
  verifyLocalSenseVoiceManifestIntegrity,
} from "./localSenseVoiceManifest.js";

describe("sherpa-onnx / SenseVoice-Small WS 协议解析", () => {
  it("解析 OnlineRecognizerResult::AsJsonString() partial、endpoint final 与 EOF 帧", () => {
    const partialFrame = JSON.stringify({
      text: "打开浏",
      tokens: ["打", "开", "浏"],
      timestamps: [0.0, 0.16, 0.32],
      ys_probs: [],
      lm_probs: [],
      context_scores: [],
      segment: 0,
      words: [],
      num_trailing_blanks: 0,
      start_time: 0.0,
      is_final: false,
      is_eof: false,
    });
    expect(parseSherpaOnnxWsEvent(partialFrame)).toEqual({
      type: "snapshot",
      text: "打开浏",
      final: false,
      isEof: false,
      segment: 0,
      startTime: 0,
    });
    expect(parseSenseVoiceWsEvent(partialFrame)).toEqual({
      type: "snapshot",
      text: "打开浏",
      final: false,
    });

    const endpointFrame = JSON.stringify({
      text: "打开浏览器",
      tokens: ["打", "开", "浏", "览", "器"],
      timestamps: [0.0, 0.16, 0.32, 0.48, 0.64],
      segment: 1,
      start_time: 0.0,
      is_final: true,
      is_eof: false,
    });
    expect(parseSherpaOnnxWsEvent(endpointFrame)).toEqual({
      type: "snapshot",
      text: "打开浏览器",
      final: true,
      isEof: false,
      segment: 1,
      startTime: 0,
    });

    const eofFrame = JSON.stringify({
      text: "打开设置",
      segment: 2,
      start_time: 2.1,
      is_final: false,
      is_eof: true,
    });
    expect(parseSherpaOnnxWsEvent(eofFrame)).toMatchObject({
      type: "snapshot",
      text: "打开设置",
      final: true,
      isEof: true,
      segment: 2,
    });
    expect(parseSenseVoiceWsEvent(eofFrame)).toEqual({
      type: "snapshot",
      text: "打开设置",
      final: true,
    });
  });

  it("控制帧 Done! / Done 不得被误判为识别文本", () => {
    expect(parseSherpaOnnxWsEvent("Done!")).toEqual({ type: "done" });
    expect(parseSherpaOnnxWsEvent("  Done  ")).toEqual({ type: "done" });
    expect(parseSenseVoiceWsEvent("Done!")).toEqual({ type: "ignore" });
    expect(parseSenseVoiceWsEvent("Done")).toEqual({ type: "ignore" });
    expect(applySenseVoiceSnapshot("保留当前整句", parseSherpaOnnxWsEvent("Done!"))).toBe(
      "保留当前整句",
    );
  });

  it("解析 OfflineRecognitionResult::AsJsonString()（SenseVoice-Small 无 is_final 字段）", () => {
    const offlineFrame = JSON.stringify({
      lang: "<|zh|>",
      lang_probs: [{ lang: "<|zh|>", prob: 0.998123 }],
      emotion: "<|NEUTRAL|>",
      event: "<|Speech|>",
      text: "<|zh|><|NEUTRAL|><|Speech|><|withitn|>帮我打开计算器。",
      timestamps: [0.0, 0.24],
      durations: [0.12, 0.14],
      tokens: ["帮", "我"],
      ys_log_probs: [-0.01, -0.02],
      words: [],
    });
    expect(parseSherpaOnnxWsEvent(offlineFrame)).toEqual({
      type: "snapshot",
      text: "帮我打开计算器。",
      final: true,
      isEof: false,
      lang: "<|zh|>",
      emotion: "<|NEUTRAL|>",
      event: "<|Speech|>",
    });
    expect(parseSenseVoiceWsEvent(offlineFrame)).toEqual({
      type: "snapshot",
      text: "帮我打开计算器。",
      final: true,
    });

    // 若本地伪流式桥接器显式标 is_final: false，即使带 Offline 字段也保持 partial 语义。
    const simulatedPartial = JSON.stringify({
      lang: "<|zh|>",
      emotion: "<|NEUTRAL|>",
      event: "<|Speech|>",
      text: "帮我打开",
      tokens: ["帮", "我", "打", "开"],
      is_final: false,
    });
    expect(parseSherpaOnnxWsEvent(simulatedPartial)).toMatchObject({
      type: "snapshot",
      text: "帮我打开",
      final: false,
    });
    expect(parseSenseVoiceWsEvent(simulatedPartial)).toEqual({
      type: "snapshot",
      text: "帮我打开",
      final: false,
    });
  });

  it("严格保持「整句快照替换、不追加」不变量（含改口回退、缩短、重复与空快照）", () => {
    const frames = [
      JSON.stringify({ text: "打开", is_final: false, is_eof: false }),
      JSON.stringify({ text: "打开记事", is_final: false, is_eof: false }),
      JSON.stringify({ text: "打开计算器", is_final: false, is_eof: false }),
      JSON.stringify({ text: "打开计算器", is_final: false, is_eof: false }),
      JSON.stringify({ text: "算了", is_final: false, is_eof: false }),
      JSON.stringify({ text: "", is_final: false, is_eof: false }),
      JSON.stringify({ text: "打开设置页面。", is_final: true, is_eof: true }),
    ];
    let current = "";
    const history: string[] = [];
    for (const frame of frames) {
      current = applySenseVoiceSnapshot(current, parseSherpaOnnxWsEvent(frame));
      history.push(current);
    }
    expect(history).toEqual([
      "打开",
      "打开记事",
      "打开计算器",
      "打开计算器",
      "算了",
      "",
      "打开设置页面。",
    ]);

    // parseSherpaOnnxWsEvent 绝不接受 delta 增量拼接。
    const deltaFrame = JSON.stringify({ delta: "追加片段" });
    expect(parseSherpaOnnxWsEvent(deltaFrame)).toEqual({ type: "ignore" });
    expect(applySenseVoiceSnapshot("整句快照", parseSherpaOnnxWsEvent(deltaFrame))).toBe(
      "整句快照",
    );
  });

  it("清理 SenseVoice 元标签且不误伤普通文本或 HTML 标签", () => {
    expect(stripSenseVoiceTags("<|zh|><|NEUTRAL|><|Speech|><|withitn|>你好世界。")).toBe(
      "你好世界。",
    );
    expect(stripSenseVoiceTags("<|nospeech|>")).toBe("");
    expect(stripSenseVoiceTags("把 <div> 居中")).toBe("把 <div> 居中");
  });

  it("处理错误帧、空白帧与最简非 JSON 文本回退", () => {
    expect(parseSherpaOnnxWsEvent("   ")).toEqual({ type: "ignore" });
    expect(
      parseSherpaOnnxWsEvent(
        JSON.stringify({ type: "error", error: { code: "unauthorized", message: "bad token" } }),
      ),
    ).toEqual({
      type: "error",
      code: "unauthorized",
      message: "bad token",
    });
    expect(parseSherpaOnnxWsEvent("<|zh|>纯文本快照")).toEqual({
      type: "snapshot",
      text: "纯文本快照",
      final: false,
      isEof: false,
    });
  });
});

describe("localSenseVoiceManifest 清单校验", () => {
  it("win32-x64 清单满足 SHA-256、零 Python、零 AGPL 与 NOTICE 完整性", () => {
    const manifest = getLocalSenseVoiceManifest("win32", "x64");
    expect(manifest).toBe(LOCAL_SENSEVOICE_WIN32_X64_MANIFEST);
    expect(verifyLocalSenseVoiceManifestIntegrity(LOCAL_SENSEVOICE_WIN32_X64_MANIFEST)).toEqual({
      ok: true,
    });
    expect(getLocalSenseVoiceManifest("linux", "arm64")).toBeNull();

    const expectedFiles = collectLocalSenseVoiceExpectedFiles(LOCAL_SENSEVOICE_WIN32_X64_MANIFEST);
    expect(expectedFiles).toContain("bin/sherpa-onnx-offline-websocket-server.exe");
    expect(expectedFiles).toContain("model.int8.onnx");
    expect(expectedFiles).toContain("tokens.txt");
    expect(expectedFiles).toContain("silero_vad.int8.onnx");
    expect(LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.noticeText).toContain("Apache License 2.0");
    expect(LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.noticeText).toContain("FunASR Model Open Source License");
    expect(LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.noticeText).toContain("Silero VAD");
    expect(LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.noticeText).toContain("NO AGPL");
  });

  it("检测清单篡改（非 HTTPS、非法 SHA-256、路径穿越）", () => {
    const tampered = {
      ...LOCAL_SENSEVOICE_WIN32_X64_MANIFEST,
      artifacts: {
        ...LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.artifacts,
        vad: {
          ...LOCAL_SENSEVOICE_WIN32_X64_MANIFEST.artifacts.vad,
          downloadUrl: "http://insecure.example/silero_vad.int8.onnx",
          sha256: "not-a-sha256",
          expectedFiles: ["../escape.onnx"],
        },
      },
    };
    const result = verifyLocalSenseVoiceManifestIntegrity(tampered);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.includes("https://"))).toBe(true);
      expect(result.errors.some((e) => e.includes("sha256"))).toBe(true);
      expect(result.errors.some((e) => e.includes("unsafe expectedFiles"))).toBe(true);
    }
  });
});
