/**
 * 原生零 Python 本地离线语音（sherpa-onnx + SenseVoice-Small int8 + Silero VAD int8）
 * 固定版本下载清单（纯结构与校验常量，无 IO，不依赖 Track A 尚未落盘的 shared 导出）。
 *
 * 合规与来源核验（2026-12-27 实测上游 GitHub Release expanded_assets 与 HTTP HEAD Content-Length）：
 * - 运行时：k2-fsa/sherpa-onnx v2.0.4（Apache-2.0），win-x64-shared-MT-Release-no-tts
 *   （静态 CRT /MT 免装 VC++ Redistributable，无 TTS 体积裁剪，无 Python/PyTorch/CUDA 依赖）；
 * - 语音模型：SenseVoice-Small int8 2025-09-09（代码 MIT，权重为 FunASR Model Open Source License v1.1，
 *   允许商用、量化与端侧集成，须保留署名与模型名 SenseVoiceSmall）；
 * - 轻量 VAD：snakers4/silero-vad silero_vad.int8.onnx（MIT，2025-07-11）；
 * - 严禁包含任何 Python 依赖或 AGPL 组件（如 cua-perception / OmniParser）。
 *
 * Wave 2 Track D 接入 cuaToolInstaller 时可直接消费本清单与 verifyLocalSenseVoiceManifestIntegrity。
 */

export const LOCAL_SENSEVOICE_TOOL_ID = "sensevoice" as const;
export const LOCAL_SENSEVOICE_SHERPA_ONNX_VERSION = "v2.0.4" as const;
export const LOCAL_SENSEVOICE_MODEL_VERSION = "2025-09-09" as const;
export const LOCAL_SENSEVOICE_VAD_VERSION = "silero-vad-int8-2025-07-11" as const;
export const LOCAL_SENSEVOICE_MANIFEST_VERSION =
  "sherpa-onnx-v2.0.4+sense-voice-2025-09-09+silero-vad-int8" as const;

export const LOCAL_SENSEVOICE_DEFAULT_LANGUAGE = "auto" as const;
export const LOCAL_SENSEVOICE_SUPPORTED_LANGUAGES = [
  "auto",
  "zh",
  "en",
  "ja",
  "ko",
  "yue",
] as const;

export type LocalSenseVoiceLanguage =
  (typeof LOCAL_SENSEVOICE_SUPPORTED_LANGUAGES)[number];

export type LocalSenseVoicePlatform = "win32";
export type LocalSenseVoiceArch = "x64";
export type LocalSenseVoiceArchiveFormat = "tar.bz2" | "raw";

export type LocalSenseVoiceLicenseId =
  | "Apache-2.0"
  | "MIT"
  | "FunASR-Model-License-1.1";

export interface LocalSenseVoiceArtifact {
  readonly id: "runtime" | "model" | "vad";
  readonly name: string;
  readonly version: string;
  readonly archiveFormat: LocalSenseVoiceArchiveFormat;
  readonly downloadUrl: string;
  /** 上游 HTTP HEAD Content-Length 实测精确字节数 */
  readonly archiveBytes: number;
  /** 安装器字节上限（含安全余量，用于防异常/被篡改响应） */
  readonly maxArchiveBytes: number;
  /** 解压后体积估算（字节；未将大包下载进仓库实测解压） */
  readonly estimatedExtractedBytes: number;
  /** GitHub Release expanded_assets 核验的 64 位小写 SHA-256 摘要 */
  readonly sha256: string;
  /** 解压根目录（archiveFormat === "raw" 时为 null） */
  readonly archiveRootDir: string | null;
  /** 安装器校验必须存在的相对文件路径（相对于各组件安装目录） */
  readonly expectedFiles: readonly string[];
  readonly license: LocalSenseVoiceLicenseId;
  readonly sourceUrl: string;
}

export interface LocalSenseVoiceUpstreamProtocolNotes {
  readonly sherpaOnnxTag: string;
  /**
   * v2.0.4 C++ offline-websocket-server 实测差异说明（避免 Wave 2 误用不存在的参数）：
   * - `OfflineWebsocketServer::Run(port)` 在 v2.0.4 绑定 0.0.0.0（`--host` 在 master 分支合入）；
   * - 原生 C++ WS 服务不校验 Bearer Token；
   * - `offline-websocket-server` 入站为 8 字节头 `[int32 sample_rate, int32 expected_byte_size]` + float32 PCM，
   *   出站为 OfflineRecognitionResult JSON（无 is_final 字段）；
   * - `online-websocket-server` 入站为 float32 PCM + 文本 `"Done"`，出站为 OnlineRecognizerResult JSON + `"Done!"`。
   * 因此 Wave 2 接线时应由本机 127.0.0.1 轻桥接/适配层承接 Bearer Token 校验、PCM16 转换与 VAD 分段伪流式 partial。
   */
  readonly offlineServerHasHostFlag: boolean;
  readonly nativeBearerAuthSupported: boolean;
  readonly offlineServerAudioFormat: "header8-f32le";
  readonly onlineServerAudioFormat: "raw-f32le";
  readonly targetBridgeProtocol: "sensevoice-ws";
}

export interface LocalSenseVoiceManifest {
  readonly toolId: typeof LOCAL_SENSEVOICE_TOOL_ID;
  readonly manifestVersion: string;
  readonly platform: LocalSenseVoicePlatform;
  readonly arch: LocalSenseVoiceArch;
  readonly pythonRequired: false;
  readonly agplComponentsIncluded: false;
  readonly defaultLanguage: LocalSenseVoiceLanguage;
  readonly supportedLanguages: readonly LocalSenseVoiceLanguage[];
  readonly artifacts: {
    readonly runtime: LocalSenseVoiceArtifact;
    readonly model: LocalSenseVoiceArtifact;
    readonly vad: LocalSenseVoiceArtifact;
  };
  readonly totalDownloadBytes: number;
  readonly estimatedExtractedBytes: number;
  readonly primaryExecutable: string;
  readonly noticeFileName: string;
  readonly noticeText: string;
  readonly upstreamProtocolNotes: LocalSenseVoiceUpstreamProtocolNotes;
}

/** 供 Wave 2 Track D 安装器与守护进程共享的纯路径结构 */
export interface LocalSenseVoiceResolvedRuntime {
  readonly version: string;
  readonly executablePath: string;
  readonly modelPath: string;
  readonly tokensPath: string;
  readonly vadModelPath?: string;
}

export const LOCAL_SENSEVOICE_NOTICE_TEXT = [
  "ZCode Local Offline Voice (SenseVoice-Small int8) - Third-Party Notices",
  "",
  "This optional local runtime contains NO Python dependency and NO AGPL components",
  "(AGPL cua-perception / OmniParser is never downloaded, bundled, or loaded).",
  "",
  "1. sherpa-onnx (v2.0.4)",
  "   Repository: https://github.com/k2-fsa/sherpa-onnx",
  "   License: Apache License 2.0",
  "   Copyright (c) Xiaomi Corporation and sherpa-onnx contributors.",
  "   Bundled runtime dependencies (per upstream sherpa-onnx distribution):",
  "   - ONNX Runtime (MIT License, Copyright (c) Microsoft Corporation)",
  "   - Asio (Boost Software License 1.0)",
  "   - websocketpp (BSD 3-Clause License)",
  "",
  "2. SenseVoiceSmall (INT8 ONNX, 2025-09-09)",
  "   Upstream Model: FunAudioLLM / SenseVoiceSmall (FunASR, Alibaba Group)",
  "   Packaged archive: csukuangfj / k2-fsa/sherpa-onnx asr-models",
  "   Code License: MIT License",
  "   Model Weights License: FunASR Model Open Source License Agreement v1.1",
  "   (Permits commercial use, quantization, and on-device embedding with attribution",
  "   to SenseVoiceSmall by FunAudioLLM / FunASR, Alibaba Group.)",
  "",
  "3. Silero VAD (silero_vad.int8.onnx, 2025-07-11)",
  "   Repository: https://github.com/snakers4/silero-vad",
  "   License: MIT License",
  "   Copyright (c) Silero Team",
  "",
].join("\n");

const WIN32_X64_RUNTIME: LocalSenseVoiceArtifact = Object.freeze({
  id: "runtime",
  name: "sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-no-tts.tar.bz2",
  version: LOCAL_SENSEVOICE_SHERPA_ONNX_VERSION,
  archiveFormat: "tar.bz2",
  downloadUrl:
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-no-tts.tar.bz2",
  archiveBytes: 32_427_158,
  maxArchiveBytes: 48 * 1024 * 1024,
  // 估算值：压缩包 30.9 MB，解压含 WS 服务、VAD CLI、c-api 与 onnxruntime DLL，未将二进制落入仓库解压。
  estimatedExtractedBytes: 120 * 1024 * 1024,
  sha256: "156c0bc9d11c2e487988af145b1884e52b407930e4fbe5f0ff16fb65c7a639a8",
  archiveRootDir: "sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-no-tts",
  // 实测 v2.0.4 win-x64-shared-MT-Release-no-tts.tar.bz2 包内布局核验：
  // sherpa-onnx-c-api.dll 位于 lib/（不是 bin/），且 no-tts 精简包不含 vad-with-offline-asr.exe；
  // 运行 offline-websocket-server.exe 只需 bin/ 下的 onnxruntime.dll（--help 实测可独立运行）。
  expectedFiles: Object.freeze([
    "bin/sherpa-onnx-offline-websocket-server.exe",
    "bin/sherpa-onnx-online-websocket-server.exe",
    "bin/onnxruntime.dll",
    "bin/onnxruntime_providers_shared.dll",
  ]),
  license: "Apache-2.0",
  sourceUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.4",
});

const SENSEVOICE_SMALL_INT8_MODEL: LocalSenseVoiceArtifact = Object.freeze({
  id: "model",
  name: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
  version: LOCAL_SENSEVOICE_MODEL_VERSION,
  archiveFormat: "tar.bz2",
  downloadUrl:
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
  archiveBytes: 165_783_878,
  maxArchiveBytes: 220 * 1024 * 1024,
  // 估算值：model.int8.onnx 约 237 MB + tokens.txt，可选 test_wavs/ 无需保留。
  estimatedExtractedBytes: 255 * 1024 * 1024,
  sha256: "7305f7905bfcf77fa0b39388a313f3da35c68d971661a65475b56fb2162c8e63",
  archiveRootDir: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
  // 经 HuggingFace 镜像 csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09 API 核验。
  expectedFiles: Object.freeze(["model.int8.onnx", "tokens.txt"]),
  license: "FunASR-Model-License-1.1",
  sourceUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models",
});

const SILERO_VAD_INT8_MODEL: LocalSenseVoiceArtifact = Object.freeze({
  id: "vad",
  name: "silero_vad.int8.onnx",
  version: LOCAL_SENSEVOICE_VAD_VERSION,
  archiveFormat: "raw",
  downloadUrl:
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.int8.onnx",
  archiveBytes: 212_860,
  maxArchiveBytes: 1 * 1024 * 1024,
  estimatedExtractedBytes: 212_860,
  sha256: "c36d490aff5ab924ca6c7aeec4d8f6bd3d22db6fa17611b9c5b17eae58ac3a20",
  archiveRootDir: null,
  expectedFiles: Object.freeze(["silero_vad.int8.onnx"]),
  license: "MIT",
  sourceUrl: "https://github.com/snakers4/silero-vad",
});

export const LOCAL_SENSEVOICE_WIN32_X64_MANIFEST: LocalSenseVoiceManifest =
  Object.freeze({
    toolId: LOCAL_SENSEVOICE_TOOL_ID,
    manifestVersion: LOCAL_SENSEVOICE_MANIFEST_VERSION,
    platform: "win32",
    arch: "x64",
    pythonRequired: false,
    agplComponentsIncluded: false,
    defaultLanguage: LOCAL_SENSEVOICE_DEFAULT_LANGUAGE,
    supportedLanguages: Object.freeze([...LOCAL_SENSEVOICE_SUPPORTED_LANGUAGES]),
    artifacts: Object.freeze({
      runtime: WIN32_X64_RUNTIME,
      model: SENSEVOICE_SMALL_INT8_MODEL,
      vad: SILERO_VAD_INT8_MODEL,
    }),
    totalDownloadBytes:
      WIN32_X64_RUNTIME.archiveBytes +
      SENSEVOICE_SMALL_INT8_MODEL.archiveBytes +
      SILERO_VAD_INT8_MODEL.archiveBytes,
    estimatedExtractedBytes:
      WIN32_X64_RUNTIME.estimatedExtractedBytes +
      SENSEVOICE_SMALL_INT8_MODEL.estimatedExtractedBytes +
      SILERO_VAD_INT8_MODEL.estimatedExtractedBytes,
    primaryExecutable: "bin/sherpa-onnx-offline-websocket-server.exe",
    noticeFileName: "NOTICE.txt",
    noticeText: LOCAL_SENSEVOICE_NOTICE_TEXT,
    upstreamProtocolNotes: Object.freeze({
      sherpaOnnxTag: LOCAL_SENSEVOICE_SHERPA_ONNX_VERSION,
      offlineServerHasHostFlag: false,
      nativeBearerAuthSupported: false,
      offlineServerAudioFormat: "header8-f32le",
      onlineServerAudioFormat: "raw-f32le",
      targetBridgeProtocol: "sensevoice-ws",
    }),
  });

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** 按平台/架构返回已锁定 SHA-256 的清单；未核验平台返回 null（fail-closed）。 */
export function getLocalSenseVoiceManifest(
  platform: string,
  arch: string,
): LocalSenseVoiceManifest | null {
  if (platform === "win32" && arch === "x64") {
    return LOCAL_SENSEVOICE_WIN32_X64_MANIFEST;
  }
  return null;
}

/** 汇总所有必须落盘的相对文件清单（供安装器校验与回归测试复用）。 */
export function collectLocalSenseVoiceExpectedFiles(
  manifest: LocalSenseVoiceManifest,
): readonly string[] {
  return [
    ...manifest.artifacts.runtime.expectedFiles,
    ...manifest.artifacts.model.expectedFiles,
    ...manifest.artifacts.vad.expectedFiles,
  ];
}

function isSafeRelativePath(filePath: string): boolean {
  if (!filePath || filePath.startsWith("/") || filePath.includes("\\")) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(filePath)) return false;
  const segments = filePath.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/**
 * 校验清单结构与合规不变量（纯函数，无 IO）：
 * - HTTPS 下载地址、64 位小写 SHA-256、合理字节上限；
 * - 无路径穿越、无 Python/AGPL 声明违规、包含 NOTICE 版权归属。
 */
export function verifyLocalSenseVoiceManifestIntegrity(
  manifest: LocalSenseVoiceManifest,
): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (manifest.pythonRequired !== false) {
    errors.push("pythonRequired must be false");
  }
  if (manifest.agplComponentsIncluded !== false) {
    errors.push("agplComponentsIncluded must be false");
  }
  if (!manifest.noticeText.trim()) {
    errors.push("noticeText must not be empty");
  }
  const artifacts = [
    manifest.artifacts.runtime,
    manifest.artifacts.model,
    manifest.artifacts.vad,
  ];
  let sumDownload = 0;
  let sumExtracted = 0;
  for (const artifact of artifacts) {
    if (!artifact.downloadUrl.startsWith("https://")) {
      errors.push(`${artifact.id}: downloadUrl must use https://`);
    }
    if (!SHA256_HEX_PATTERN.test(artifact.sha256)) {
      errors.push(`${artifact.id}: sha256 must be 64 lowercase hex chars`);
    }
    if (artifact.archiveBytes <= 0 || artifact.maxArchiveBytes < artifact.archiveBytes) {
      errors.push(`${artifact.id}: invalid archiveBytes / maxArchiveBytes`);
    }
    if (artifact.estimatedExtractedBytes <= 0) {
      errors.push(`${artifact.id}: estimatedExtractedBytes must be positive`);
    }
    if (artifact.expectedFiles.length === 0) {
      errors.push(`${artifact.id}: expectedFiles must not be empty`);
    }
    for (const file of artifact.expectedFiles) {
      if (!isSafeRelativePath(file)) {
        errors.push(`${artifact.id}: unsafe expectedFiles entry "${file}"`);
      }
    }
    if (/(python|pytorch|cuda|omni[-_]?parser|cua[-_]?perception)/i.test(artifact.name)) {
      errors.push(`${artifact.id}: forbidden dependency in artifact name`);
    }
    sumDownload += artifact.archiveBytes;
    sumExtracted += artifact.estimatedExtractedBytes;
  }
  if (manifest.totalDownloadBytes !== sumDownload) {
    errors.push("totalDownloadBytes does not match sum of artifact archiveBytes");
  }
  if (manifest.estimatedExtractedBytes !== sumExtracted) {
    errors.push("estimatedExtractedBytes does not match sum of artifacts");
  }
  if (!manifest.artifacts.runtime.expectedFiles.includes(manifest.primaryExecutable)) {
    errors.push("primaryExecutable must be present in runtime.expectedFiles");
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
