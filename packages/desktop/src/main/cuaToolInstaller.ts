/* eslint-disable max-lines -- 统一按需工具安装器集中持有 manifest 注册、安全解压（zip/tar.gz/tar.bz2）与原子安装状态机，避免拆碎单写所有权。 */
// 通用按需原生工具安装器（供 cua-driver 与 sensevoice 共用）：
// 托管目录 {dataBaseDir}/.zcode/tools/<toolId>/（versions/<version>/、installed.json、NOTICE.txt、.staging/<attemptId>/）；
// 全依赖注入（不 import electron / main/index.ts），支持动态代理（含自定义 CA）、流式进度、AbortSignal 全阶段取消、
// 强制 SHA-256 校验、原子切换与旧版本清理、单工具并发互斥、仅 desktop-local 放行。
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { rootCertificates } from "node:tls";
import {
  LOCAL_SENSEVOICE_WIN32_X64_MANIFEST,
  type LocalSenseVoiceManifest,
  type LocalSenseVoiceResolvedRuntime,
} from "@zcode/services/node";
import type { CuaToolId, CuaToolInstallProgress, CuaToolInstallStatus } from "@zcode/shared";
import * as tar from "tar";
import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";
import yauzl from "yauzl";
import { ensureCuaManagedCapabilityFiles } from "./cuaCapabilityManifest.js";
import {
  clearCuaDriverCaches,
  probeCuaDriverToolsSchema,
  writeCuaToolsSchemaCache,
} from "./cuaToolsSchemaCache.js";

export {
  clearCuaDriverCaches,
  probeCuaDriverToolsSchema,
  readCuaToolsSchemaCache,
  resolveCuaToolsSchemaCachePath,
  type CuaToolSchemaEntry,
  type CuaToolsSchemaCacheRecord,
} from "./cuaToolsSchemaCache.js";

export const CUA_TOOL_DESKTOP_LOCAL_AUTHORITY = "desktop-local";
const TOOLS_DIR_SEGMENTS = [".zcode", "tools"] as const;
const INSTALLED_MANIFEST_FILE = "installed.json";
const NOTICE_FILE = "NOTICE.txt";
const VERSIONS_DIR = "versions";
const STAGING_DIR = ".staging";
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const FORBIDDEN_LICENSE_PATTERN = /\bagpl\b|omniparser|cua-perception/iu;
const PROGRESS_THROTTLE_MS = 100;

export type CuaToolArchiveFormat = "zip" | "tar.gz" | "tar.bz2" | "raw";

/** 多构件工具包中的单个子产物规格（供 sensevoice 的 runtime + model + vad 原子安装复用）。 */
export interface CuaToolBundleArtifactSpec {
  readonly id: string;
  readonly url: string;
  readonly sha256: string;
  readonly maxBytes: number;
  readonly expectedSizeBytes?: number;
  readonly format: CuaToolArchiveFormat;
  readonly rawFileName?: string;
  readonly archiveRootDir?: string | null;
  readonly targetSubdir: string;
  readonly expectedFiles: readonly string[];
}

export interface CuaToolArtifactManifest {
  readonly toolId: CuaToolId;
  readonly version: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly url: string;
  readonly sha256: string;
  readonly maxBytes: number;
  readonly format: CuaToolArchiveFormat;
  readonly executableName: string;
  readonly license: string;
  readonly noticeText: string;
  readonly sourceTag?: string;
  readonly expectedSizeBytes?: number;
  readonly bundleArtifacts?: readonly CuaToolBundleArtifactSpec[];
  readonly expectedFiles?: readonly string[];
}

export interface CuaToolInstalledRecord {
  readonly toolId: CuaToolId;
  readonly version: string;
  readonly installDir: string;
  readonly executablePath: string;
  readonly modelPath?: string;
  readonly tokensPath?: string;
  readonly vadModelPath?: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly license: string;
  readonly noticePath: string;
  readonly sourceUrl: string;
  readonly installedAt: number;
}

export interface CuaToolNetworkOptions {
  readonly httpProxy?: string;
  readonly noProxy?: string;
  readonly caCertPath?: string;
}

export interface CuaToolInstallerLogger {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface CuaToolInstallerOptions {
  readonly dataBaseDir: string | (() => string);
  readonly serviceAuthorityMode: string;
  readonly isRemote?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  /** 动态代理设置（Zeno 设置 > 环境变量 > 系统代理 + 自定义 CA）；仅在未注入 fetch 时使用。 */
  readonly resolveNetworkOptions?: (signal?: AbortSignal) => Promise<CuaToolNetworkOptions>;
  /** 注入自定义 fetch（测试用）；缺省走内置动态代理 + 自定义 CA fetch。 */
  readonly fetch?: typeof globalThis.fetch;
  readonly extractArchive?: (input: {
    archivePath: string;
    destDir: string;
    format: CuaToolArchiveFormat;
    executableName: string;
    maxExtractedBytes: number;
    signal: AbortSignal;
  }) => Promise<void>;
  readonly manifestRegistry?: CuaToolManifestRegistry;
  readonly now?: () => number;
  readonly randomId?: () => string;
  readonly onProgress?: (progress: CuaToolInstallProgress) => void;
  /** cua-driver 安装完成后的尽力探活实现（测试可注入桩）；缺省走真实 MCP initialize + tools/list 探活。 */
  readonly probeToolsSchema?: (executablePath: string, manifestPath: string) => Promise<unknown>;
  /** 设为 false 可关闭安装后自动探活（默认 true，失败只 warn 不影响安装成功）。 */
  readonly autoProbeSchemaOnInstall?: boolean;
  readonly logger?: CuaToolInstallerLogger;
}

// ============================================================================
// 内置纯 MIT trycua/cua（cua-driver-rs-v0.88.0）manifest（不含 AGPL cua-perception）
// 校验和与字节数取自官方 SHA256SUMS 与 release-manifest.json
// ============================================================================

export const CUA_DRIVER_PINNED_VERSION = "0.88.0";
export const CUA_DRIVER_PINNED_TAG = "cua-driver-rs-v0.88.0";
const CUA_DRIVER_RELEASE_BASE = `https://github.com/trycua/cua/releases/download/${CUA_DRIVER_PINNED_TAG}`;
const CUA_DRIVER_MAX_BYTES = 128 * 1024 * 1024;

export const CUA_DRIVER_MIT_NOTICE = [
  `cua-driver ${CUA_DRIVER_PINNED_VERSION} (${CUA_DRIVER_PINNED_TAG})`,
  "Source: https://github.com/trycua/cua",
  "Compliance note: slim CLI binary only; AGPL cua-perception / OmniParser is NOT included or loaded.",
  "",
  "MIT License",
  "Copyright (c) 2025 Cua AI, Inc.",
  "",
  "Permission is hereby granted, free of charge, to any person obtaining a copy",
  'of this software and associated documentation files (the "Software"), to deal',
  "in the Software without restriction, including without limitation the rights",
  "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
  "copies of the Software, and to permit persons to whom the Software is",
  "furnished to do so, subject to the following conditions:",
  "The above copyright notice and this permission notice shall be included in all",
  "copies or substantial portions of the Software.",
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.',
  "",
].join("\n");

const driverEntry = (
  platform: NodeJS.Platform,
  arch: string,
  suffix: string,
  sha256: string,
  expectedSizeBytes: number,
  format: CuaToolArchiveFormat,
  executableName: string,
): CuaToolArtifactManifest => ({
  toolId: "cua-driver",
  version: CUA_DRIVER_PINNED_VERSION,
  sourceTag: CUA_DRIVER_PINNED_TAG,
  platform,
  arch,
  url: `${CUA_DRIVER_RELEASE_BASE}/cua-driver-rs-${CUA_DRIVER_PINNED_VERSION}-${suffix}`,
  sha256,
  expectedSizeBytes,
  maxBytes: CUA_DRIVER_MAX_BYTES,
  format,
  executableName,
  license: "MIT",
  noticeText: CUA_DRIVER_MIT_NOTICE,
});

export const BUILTIN_CUA_DRIVER_MANIFESTS: readonly CuaToolArtifactManifest[] = [
  driverEntry("win32", "x64", "windows-x86_64-cli.zip", "f8b7e3d8b24c6bf86170fd83817f2be95e351d75ef622765fbfa6d88cab41ccd", 17_224_215, "zip", "cua-driver.exe"),
  driverEntry("win32", "arm64", "windows-arm64-cli.zip", "64776427ddd778aecb83d24ea27837e04fb11c6627aae1a4f836c013045177b1", 16_261_619, "zip", "cua-driver.exe"),
  driverEntry("darwin", "arm64", "darwin-arm64-cli.tar.gz", "6411e781dc6ca0f25d23bc390610c2813b2fbd092f3fa565f815a659618caec0", 10_708_888, "tar.gz", "cua-driver"),
  driverEntry("darwin", "x64", "darwin-x86_64-cli.tar.gz", "245880a378b6994fc452dc735bb279d93679fa73d8334d50b2111c15e665a7df", 11_713_522, "tar.gz", "cua-driver"),
  driverEntry("linux", "x64", "linux-x86_64-cli.tar.gz", "5b397253b1a5ee42c0b3639007bc6ceb57dc354e30d8a7af28c37e40e73f7ac8", 13_799_388, "tar.gz", "cua-driver"),
  driverEntry("linux", "arm64", "linux-arm64-cli.tar.gz", "7befdf6f183463fee8f8576133021778fa2a5cf1325b037d045525934d68d0f9", 13_063_544, "tar.gz", "cua-driver"),
];

// ============================================================================
// 内置原生零 Python 本地语音（sherpa-onnx + SenseVoice-Small int8 + Silero VAD）manifest
// 来源：Track B packages/services/src/voice-input/localSenseVoiceManifest.ts
// ============================================================================

export function buildLocalSenseVoiceToolManifest(
  manifest: LocalSenseVoiceManifest,
): CuaToolArtifactManifest {
  const { runtime, model, vad } = manifest.artifacts;
  return {
    toolId: manifest.toolId,
    version: manifest.manifestVersion,
    sourceTag: runtime.version,
    platform: manifest.platform,
    arch: manifest.arch,
    url: runtime.downloadUrl,
    sha256: runtime.sha256,
    maxBytes: runtime.maxArchiveBytes,
    expectedSizeBytes: manifest.totalDownloadBytes,
    format: runtime.archiveFormat,
    executableName: basename(manifest.primaryExecutable),
    license: `${runtime.license} / ${model.license} / ${vad.license}`,
    noticeText: manifest.noticeText,
    bundleArtifacts: [
      {
        id: runtime.id,
        url: runtime.downloadUrl,
        sha256: runtime.sha256,
        maxBytes: runtime.maxArchiveBytes,
        expectedSizeBytes: runtime.archiveBytes,
        format: runtime.archiveFormat,
        archiveRootDir: runtime.archiveRootDir,
        targetSubdir: "runtime",
        expectedFiles: runtime.expectedFiles,
      },
      {
        id: model.id,
        url: model.downloadUrl,
        sha256: model.sha256,
        maxBytes: model.maxArchiveBytes,
        expectedSizeBytes: model.archiveBytes,
        format: model.archiveFormat,
        archiveRootDir: model.archiveRootDir,
        targetSubdir: "model",
        expectedFiles: model.expectedFiles,
      },
      {
        id: vad.id,
        url: vad.downloadUrl,
        sha256: vad.sha256,
        maxBytes: vad.maxArchiveBytes,
        expectedSizeBytes: vad.archiveBytes,
        format: vad.archiveFormat,
        rawFileName: vad.name,
        archiveRootDir: vad.archiveRootDir,
        targetSubdir: "vad",
        expectedFiles: vad.expectedFiles,
      },
    ],
  };
}

export const BUILTIN_SENSEVOICE_MANIFESTS: readonly CuaToolArtifactManifest[] = [
  buildLocalSenseVoiceToolManifest(LOCAL_SENSEVOICE_WIN32_X64_MANIFEST),
];

// ============================================================================
// 清单注册表（默认同时登记纯 MIT cua-driver 与 Track B sensevoice manifest）
// ============================================================================

export class CuaToolManifestRegistry {
  private readonly entries = new Map<string, CuaToolArtifactManifest>();

  constructor(initial: readonly CuaToolArtifactManifest[] = []) {
    for (const entry of initial) this.register(entry);
  }

  private key(toolId: CuaToolId, platform: NodeJS.Platform, arch: string): string {
    return `${toolId}:${platform}:${arch}`;
  }

  register(manifest: CuaToolArtifactManifest): void {
    validateManifest(manifest);
    this.entries.set(this.key(manifest.toolId, manifest.platform, manifest.arch), manifest);
  }

  resolve(toolId: CuaToolId, platform: NodeJS.Platform, arch: string): CuaToolArtifactManifest | undefined {
    return this.entries.get(this.key(toolId, platform, arch));
  }
}

export const createDefaultCuaToolManifestRegistry = () =>
  new CuaToolManifestRegistry([...BUILTIN_CUA_DRIVER_MANIFESTS, ...BUILTIN_SENSEVOICE_MANIFESTS]);

const sharedManifestRegistry = createDefaultCuaToolManifestRegistry();

/** 供 Wave 2（工单 02）在不改动安装器核心的前提下注册 sensevoice manifest。 */
export function registerCuaToolManifest(manifest: CuaToolArtifactManifest): void {
  sharedManifestRegistry.register(manifest);
}

export function resolveCuaToolManifest(
  toolId: CuaToolId,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): CuaToolArtifactManifest | undefined {
  return sharedManifestRegistry.resolve(toolId, platform, arch);
}

// ============================================================================
// 动态代理 + 自定义 CA fetch（每次请求重读代理配置，不静默回退直连）
// ============================================================================

function formatDownloadError(error: unknown): string {
  // 根因：Node/undici 网络失败常把真实原因（ConnectTimeoutError/ECONNREFUSED/TLS）藏在 error.cause，
  // 只取 error.message 会向用户暴露无法排查的裸 "fetch failed"。
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current != null && !seen.has(current); depth += 1) {
    seen.add(current);
    const text =
      current instanceof Error
        ? `${current.name && current.name !== "Error" && current.name !== "TypeError" ? `${current.name}: ` : ""}${current.message}`
        : String(current);
    const trimmed = text.trim();
    if (trimmed && !parts.includes(trimmed)) {
      parts.push(trimmed);
    }
    current =
      typeof current === "object" && "cause" in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return (parts.join(" ← ") || "unknown error").slice(0, 1024);
}

function normalizeProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function shouldBypassProxy(url: URL, noProxyRaw: string | undefined): boolean {
  if (!noProxyRaw?.trim()) return false;
  const host = url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  for (const rawRule of noProxyRaw.split(",")) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*") return true;
    const [ruleHost, rulePort] = rule.includes(":") && !rule.startsWith("[") ? rule.split(":") : [rule, ""];
    if (rulePort && rulePort !== port) continue;
    const normalized = (ruleHost ?? "").replace(/^\./, "");
    if (normalized && (host === normalized || host.endsWith(`.${normalized}`))) return true;
  }
  return false;
}

function createToolDynamicProxyFetch(
  resolveNetworkOptions?: (signal?: AbortSignal) => Promise<CuaToolNetworkOptions>,
) {
  const dispatchers: Dispatcher[] = [];
  const fetchWithProxy: typeof globalThis.fetch = async (input, init) => {
    const targetUrl = new URL(input instanceof Request ? input.url : String(input));
    const configured = (await resolveNetworkOptions?.(init?.signal ?? undefined)) ?? {};
    const rawProxy =
      configured.httpProxy ??
      process.env.HTTPS_PROXY ??
      process.env.https_proxy ??
      process.env.HTTP_PROXY ??
      process.env.http_proxy ??
      process.env.ALL_PROXY ??
      process.env.all_proxy;
    const noProxy = configured.noProxy ?? process.env.NO_PROXY ?? process.env.no_proxy;
    const caCertPath = (
      configured.caCertPath ??
      process.env.ZCODE_AGENT_CA_CERT ??
      process.env.NODE_EXTRA_CA_CERTS
    )?.trim();
    const proxyUrl = shouldBypassProxy(targetUrl, noProxy) ? undefined : normalizeProxyUrl(rawProxy);
    if (proxyUrl && !/^https?:\/\//iu.test(proxyUrl)) {
      throw new Error(`Unsupported proxy protocol for tool download: ${proxyUrl}`);
    }
    if (!proxyUrl && !caCertPath) return await globalThis.fetch(input, init);
    const customCa = caCertPath ? await readFile(caCertPath, "utf8") : undefined;
    const ca = customCa ? [...rootCertificates, customCa] : undefined;
    const dispatcher = proxyUrl
      ? new ProxyAgent({
          uri: proxyUrl,
          ...(ca ? { proxyTls: { ca }, requestTls: { ca } } : {}),
        })
      : new Agent({ connect: ca ? { ca } : undefined });
    dispatchers.push(dispatcher);
    const response = await undiciFetch(targetUrl.href, {
      method: init?.method,
      headers: init?.headers as never,
      signal: init?.signal ?? undefined,
      dispatcher,
    });
    return response as unknown as Response;
  };
  return {
    fetch: fetchWithProxy,
    async dispose() {
      await Promise.allSettled(dispatchers.splice(0).map((d) => d.destroy()));
    },
  };
}

// ============================================================================
// 路径、安全与解压辅助
// ============================================================================

export const resolveCuaToolRootDir = (dataBaseDir: string, toolId: CuaToolId): string =>
  join(dataBaseDir, ...TOOLS_DIR_SEGMENTS, toolId);

export const resolveCuaToolInstalledManifestPath = (dataBaseDir: string, toolId: CuaToolId): string =>
  join(resolveCuaToolRootDir(dataBaseDir, toolId), INSTALLED_MANIFEST_FILE);

function validateManifest(manifest: CuaToolArtifactManifest): void {
  if (!SAFE_VERSION_PATTERN.test(manifest.version)) {
    throw new Error(`Invalid tool manifest version: ${manifest.version}`);
  }
  if (!SHA256_HEX_PATTERN.test(manifest.sha256.toLowerCase())) {
    throw new Error(`Tool manifest for ${manifest.toolId} must provide a valid 64-hex SHA-256`);
  }
  if (!Number.isFinite(manifest.maxBytes) || manifest.maxBytes <= 0) {
    throw new Error(`Tool manifest for ${manifest.toolId} must specify positive maxBytes`);
  }
  if (FORBIDDEN_LICENSE_PATTERN.test(manifest.license) || FORBIDDEN_LICENSE_PATTERN.test(manifest.url)) {
    throw new Error(`Refusing manifest for ${manifest.toolId}: AGPL / cua-perception / OmniParser is forbidden`);
  }
  const parsed = new URL(manifest.url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported manifest URL protocol: ${parsed.protocol}`);
  }
  if (manifest.bundleArtifacts) {
    for (const artifact of manifest.bundleArtifacts) {
      if (!SHA256_HEX_PATTERN.test(artifact.sha256.toLowerCase())) {
        throw new Error(`Bundle artifact ${artifact.id} for ${manifest.toolId} must provide a valid 64-hex SHA-256`);
      }
      if (!Number.isFinite(artifact.maxBytes) || artifact.maxBytes <= 0) {
        throw new Error(`Bundle artifact ${artifact.id} for ${manifest.toolId} must specify positive maxBytes`);
      }
      if (FORBIDDEN_LICENSE_PATTERN.test(artifact.url) || FORBIDDEN_LICENSE_PATTERN.test(artifact.id)) {
        throw new Error(`Refusing bundle artifact ${artifact.id} for ${manifest.toolId}: AGPL / cua-perception / OmniParser is forbidden`);
      }
      if (!artifact.targetSubdir || artifact.targetSubdir.includes("..") || isAbsolute(artifact.targetSubdir)) {
        throw new Error(`Unsafe targetSubdir for bundle artifact ${artifact.id}`);
      }
      const artifactUrl = new URL(artifact.url);
      if (artifactUrl.protocol !== "https:" && artifactUrl.protocol !== "http:") {
        throw new Error(`Unsupported bundle artifact URL protocol: ${artifactUrl.protocol}`);
      }
    }
  }
}

function isPathInside(parentDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidatePath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function safeResolveArchiveEntry(destDir: string, entryPath: string): string {
  const normalized = entryPath.replaceAll("\\", "/");
  if (normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) {
    throw new Error(`Unsafe archive entry path: ${entryPath}`);
  }
  const resolved = resolve(destDir, normalized);
  if (!isPathInside(destDir, resolved)) {
    throw new Error(`Archive entry escapes target directory: ${entryPath}`);
  }
  return resolved;
}

const createAbortError = () =>
  Object.assign(new Error("CUA tool installation cancelled"), { name: "AbortError" });
const isAbortError = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
const throwIfAborted = (signal: AbortSignal) => {
  if (signal.aborted) throw createAbortError();
};
const computePercent = (done: number, total: number) =>
  total <= 0 ? 0 : Math.max(0, Math.min(100, Math.round((done / total) * 100)));

async function writeAtomicFile(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, content, "utf8");
  try {
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function extractZipSafely(
  archivePath: string,
  destDir: string,
  maxExtractedBytes: number,
  signal: AbortSignal,
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    let totalExtracted = 0;
    let zipfileRef: yauzl.ZipFile | undefined;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      try {
        zipfileRef?.close();
      } catch {
        // ignore
      }
      rejectPromise(error);
    };
    const onAbort = () => fail(createAbortError());
    if (signal.aborted) return rejectPromise(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    yauzl.open(archivePath, { lazyEntries: true, autoClose: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) return fail(openErr ?? new Error("Failed to open zip archive"));
      zipfileRef = zipfile;
      zipfile.on("error", fail);
      zipfile.on("end", () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolvePromise();
      });
      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (settled) return;
        if (signal.aborted) return fail(createAbortError());
        if (((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000) {
          return fail(new Error(`Refusing symlink entry in archive: ${entry.fileName}`));
        }
        let targetPath: string;
        try {
          targetPath = safeResolveArchiveEntry(destDir, entry.fileName);
        } catch (error) {
          return fail(error);
        }
        if (entry.fileName.endsWith("/")) {
          void mkdir(targetPath, { recursive: true }).then(() => zipfile.readEntry(), fail);
          return;
        }
        totalExtracted += entry.uncompressedSize;
        if (totalExtracted > maxExtractedBytes) {
          return fail(new Error("Archive uncompressed size exceeds allowed safety limit"));
        }
        void mkdir(dirname(targetPath), { recursive: true }).then(() => {
          zipfile.openReadStream(entry, (streamErr, readStream) => {
            if (streamErr || !readStream) {
              return fail(streamErr ?? new Error(`Failed to read zip entry: ${entry.fileName}`));
            }
            const writeStream = createWriteStream(targetPath);
            let entryBytes = 0;
            readStream.on("data", (chunk: Buffer) => {
              entryBytes += chunk.byteLength;
              if (signal.aborted) {
                readStream.destroy(createAbortError());
                writeStream.destroy(createAbortError());
              } else if (entryBytes > entry.uncompressedSize + 1024 * 1024) {
                const err = new Error("Zip entry stream exceeded declared size");
                readStream.destroy(err);
                writeStream.destroy(err);
              }
            });
            void pipeline(readStream, writeStream).then(() => zipfile.readEntry(), fail);
          });
        }, fail);
      });
      zipfile.readEntry();
    });
  });
}

async function extractTarGzSafely(
  archivePath: string,
  destDir: string,
  maxExtractedBytes: number,
  signal: AbortSignal,
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  throwIfAborted(signal);
  let totalExtracted = 0;
  let filterError: Error | undefined;
  await tar.extract({
    file: archivePath,
    cwd: destDir,
    preserveOwner: false,
    strict: true,
    filter: (entryPath, entry) => {
      if (filterError) return false;
      if (signal.aborted) {
        filterError = createAbortError();
        return false;
      }
      if ("type" in entry && (entry.type === "SymbolicLink" || entry.type === "Link")) {
        filterError = new Error(`Refusing link entry in archive: ${entryPath}`);
        return false;
      }
      try {
        safeResolveArchiveEntry(destDir, entryPath);
      } catch (error) {
        filterError = error instanceof Error ? error : new Error(String(error));
        return false;
      }
      if ("size" in entry && typeof entry.size === "number") {
        totalExtracted += entry.size;
        if (totalExtracted > maxExtractedBytes) {
          filterError = new Error("Archive uncompressed size exceeds allowed safety limit");
          return false;
        }
      }
      return true;
    },
  });
  if (filterError) throw filterError;
  throwIfAborted(signal);
}

/**
 * 解析可靠的 bsdtar 可执行路径：
 * Windows 上 PATH 常优先命中 Git/MSYS 的 GNU tar（把 `C:\...` 盘符 `C:` 当远程主机报 `Cannot connect to C: resolve failed`，
 * 且 `-j` 依赖外部 `bzip2.exe`）；Windows 自带 `System32\tar.exe`（libarchive bsdtar）内置 bz2 库并原生支持盘符路径。
 */
function resolveTarExecutable(): string {
  if (process.platform === "win32") {
    const systemRoot = process.env["SystemRoot"] || process.env["WINDIR"] || "C:\\Windows";
    const bsdtar = join(systemRoot, "System32", "tar.exe");
    if (existsSync(bsdtar)) return bsdtar;
  }
  return "tar";
}

async function runTarCommand(args: string[], signal: AbortSignal): Promise<string> {
  const executable = resolveTarExecutable();
  // 非 Windows 平台若仍用 GNU tar，强制加 --force-local 避免 C: 盘符误判；放在 -f 前确保生效。
  const finalArgs =
    executable !== "tar" || !args.some((a) => /^[A-Za-z]:/u.test(a))
      ? args
      : args.includes("--force-local")
        ? args
        : ["--force-local", ...args];
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    execFile(
      executable,
      finalArgs,
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, signal },
      (error, stdout, stderr) => {
        if (error) {
          if (signal.aborted) {
            rejectPromise(createAbortError());
            return;
          }
          rejectPromise(
            new Error(`tar ${args[0]} failed: ${stderr?.trim() || error.message}`),
          );
          return;
        }
        resolvePromise(stdout);
      },
    );
  });
}

async function extractTarBz2Safely(
  archivePath: string,
  destDir: string,
  maxExtractedBytes: number,
  signal: AbortSignal,
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  throwIfAborted(signal);
  // 解压前先用 -tvjf 校验条目类型、路径穿越与总体积上限，拒绝符号链接/硬链接与越界路径。
  const listing = await runTarCommand(["-tvjf", archivePath], signal);
  let totalExtracted = 0;
  for (const rawLine of listing.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const mode = line[0] ?? "";
    if (mode === "l" || mode === "h" || mode === "b" || mode === "c") {
      throw new Error(`Refusing unsafe tar.bz2 entry type: ${line}`);
    }
    const linkArrow = line.indexOf(" -> ");
    const cleanLine = linkArrow >= 0 ? line.slice(0, linkArrow) : line;
    const tokens = cleanLine.split(/\s+/u);
    const sizeToken = tokens.length >= 5 ? Number(tokens[4]) : NaN;
    if (Number.isFinite(sizeToken) && sizeToken > 0) {
      totalExtracted += sizeToken;
      if (totalExtracted > maxExtractedBytes) {
        throw new Error("Archive uncompressed size exceeds allowed safety limit");
      }
    }
    // bsdtar -tvjf 输出格式：perms links owner group size month day time path
    const entryMatch = /^\S+\s+\d+\s+\S+\s+\S+\s+\d+\s+\S+\s+\d+\s+\S+\s+(.+)$/u.exec(cleanLine);
    const entryPath = entryMatch?.[1]?.trim();
    if (entryPath && entryPath !== "." && entryPath !== "./") {
      safeResolveArchiveEntry(destDir, entryPath);
    }
  }
  throwIfAborted(signal);
  await runTarCommand(["-xjf", archivePath, "-C", destDir], signal);
  throwIfAborted(signal);
}

async function resolveExpectedFilePath(
  baseDir: string,
  archiveRootDir: string | null | undefined,
  relPath: string,
): Promise<string | undefined> {
  const candidates = archiveRootDir
    ? [join(baseDir, archiveRootDir, relPath), join(baseDir, relPath)]
    : [join(baseDir, relPath)];
  for (const candidate of candidates) {
    if (!isPathInside(baseDir, candidate)) continue;
    const info = await stat(candidate).catch(() => null);
    if (info?.isFile()) return candidate;
  }
  return undefined;
}

/** 解析 `{dataBaseDir}/.zcode/tools/sensevoice/` 下已校验的托管运行时与模型路径（防路径穿越）。 */
export function resolveInstalledLocalSenseVoiceRuntime(
  dataBaseDir: string,
  options?: {
    existsSync?: (path: string) => boolean;
    readFileSync?: (path: string) => string;
  },
): LocalSenseVoiceResolvedRuntime | null {
  const exists = options?.existsSync ?? existsSync;
  const read = options?.readFileSync ?? ((path: string) => readFileSync(path, "utf8"));
  const toolRoot = resolveCuaToolRootDir(dataBaseDir, "sensevoice");
  const versionsDir = join(toolRoot, VERSIONS_DIR);
  const manifestPath = resolveCuaToolInstalledManifestPath(dataBaseDir, "sensevoice");
  if (!exists(manifestPath)) return null;
  try {
    const raw = JSON.parse(read(manifestPath)) as Partial<CuaToolInstalledRecord>;
    if (
      raw.toolId !== "sensevoice" ||
      typeof raw.version !== "string" ||
      !SAFE_VERSION_PATTERN.test(raw.version) ||
      typeof raw.executablePath !== "string" ||
      typeof raw.modelPath !== "string" ||
      typeof raw.tokensPath !== "string"
    ) {
      return null;
    }
    if (
      !isPathInside(versionsDir, raw.executablePath) ||
      !isPathInside(versionsDir, raw.modelPath) ||
      !isPathInside(versionsDir, raw.tokensPath) ||
      (raw.vadModelPath !== undefined && !isPathInside(versionsDir, raw.vadModelPath))
    ) {
      return null;
    }
    if (!exists(raw.executablePath) || !exists(raw.modelPath) || !exists(raw.tokensPath)) {
      return null;
    }
    if (raw.vadModelPath !== undefined && !exists(raw.vadModelPath)) {
      return null;
    }
    return {
      version: raw.version,
      executablePath: raw.executablePath,
      modelPath: raw.modelPath,
      tokensPath: raw.tokensPath,
      ...(raw.vadModelPath ? { vadModelPath: raw.vadModelPath } : {}),
    };
  } catch {
    return null;
  }
}

async function findExecutableRecursive(rootDir: string, executableName: string): Promise<string | undefined> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase() === executableName.toLowerCase()) {
      return join(rootDir, entry.name);
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const nested = await findExecutableRecursive(join(rootDir, entry.name), executableName);
    if (nested) return nested;
  }
  return undefined;
}

async function computeDirectorySize(rootDir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(rootDir, { withFileTypes: true })) {
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) total += await computeDirectorySize(full);
    else if (entry.isFile()) total += (await stat(full)).size;
  }
  return total;
}

// ============================================================================
// CuaToolInstaller
// ============================================================================

interface ActiveInstall {
  readonly controller: AbortController;
  readonly promise: Promise<CuaToolInstallStatus>;
}

export class CuaToolInstaller {
  private readonly getDataBaseDir: () => string;
  private readonly authorityMode: string;
  private readonly isRemote: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly manifestRegistry: CuaToolManifestRegistry;
  private readonly now: () => number;
  private readonly randomId: () => string;
  private readonly onProgress?: (progress: CuaToolInstallProgress) => void;
  private readonly logger?: CuaToolInstallerLogger;
  private readonly activeInstalls = new Map<CuaToolId, ActiveInstall>();
  private readonly lastProgressByTool = new Map<CuaToolId, CuaToolInstallProgress>();

  constructor(private readonly options: CuaToolInstallerOptions) {
    this.getDataBaseDir =
      typeof options.dataBaseDir === "function"
        ? options.dataBaseDir
        : () => options.dataBaseDir as string;
    this.authorityMode = options.serviceAuthorityMode;
    this.isRemote = options.isRemote === true;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.manifestRegistry = options.manifestRegistry ?? sharedManifestRegistry;
    this.now = options.now ?? Date.now;
    this.randomId = options.randomId ?? randomUUID;
    this.onProgress = options.onProgress;
    this.logger = options.logger;
  }

  private currentDataBaseDir(): string {
    return this.getDataBaseDir();
  }

  isLocalAuthority(): boolean {
    return this.authorityMode === CUA_TOOL_DESKTOP_LOCAL_AUTHORITY && !this.isRemote;
  }

  isInstalling(toolId: CuaToolId): boolean {
    return this.activeInstalls.has(toolId);
  }

  private emitProgress(progress: CuaToolInstallProgress): void {
    this.lastProgressByTool.set(progress.toolId, progress);
    this.onProgress?.(progress);
  }

  private async readInstalledRecord(toolId: CuaToolId): Promise<CuaToolInstalledRecord | null> {
    const dataBaseDir = this.currentDataBaseDir();
    const toolRoot = resolveCuaToolRootDir(dataBaseDir, toolId);
    const versionsDir = join(toolRoot, VERSIONS_DIR);
    try {
      const raw = JSON.parse(
        await readFile(resolveCuaToolInstalledManifestPath(dataBaseDir, toolId), "utf8"),
      ) as Partial<CuaToolInstalledRecord>;
      if (
        raw.toolId !== toolId ||
        typeof raw.version !== "string" ||
        !SAFE_VERSION_PATTERN.test(raw.version) ||
        typeof raw.installDir !== "string" ||
        typeof raw.executablePath !== "string" ||
        !isPathInside(versionsDir, raw.installDir) ||
        !isPathInside(versionsDir, raw.executablePath)
      ) {
        return null;
      }
      await stat(raw.executablePath);
      return {
        toolId,
        version: raw.version,
        installDir: raw.installDir,
        executablePath: raw.executablePath,
        ...(typeof raw.modelPath === "string" ? { modelPath: raw.modelPath } : {}),
        ...(typeof raw.tokensPath === "string" ? { tokensPath: raw.tokensPath } : {}),
        ...(typeof raw.vadModelPath === "string" ? { vadModelPath: raw.vadModelPath } : {}),
        sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : 0,
        sha256: typeof raw.sha256 === "string" ? raw.sha256 : "",
        license: typeof raw.license === "string" ? raw.license : "",
        noticePath: typeof raw.noticePath === "string" ? raw.noticePath : join(toolRoot, NOTICE_FILE),
        sourceUrl: typeof raw.sourceUrl === "string" ? raw.sourceUrl : "",
        installedAt: typeof raw.installedAt === "number" ? raw.installedAt : 0,
      };
    } catch {
      return null;
    }
  }

  async getStatus(toolId: CuaToolId): Promise<CuaToolInstallStatus> {
    if (!this.isLocalAuthority()) {
      return {
        toolId,
        installed: false,
        phase: "idle",
        authority: "remote-fail-closed",
        error: "Tool installation is only available in desktop-local authority",
      };
    }
    const record = await this.readInstalledRecord(toolId);
    const progress = this.lastProgressByTool.get(toolId);
    const phase = this.activeInstalls.has(toolId)
      ? (progress?.phase ?? "downloading")
      : record
        ? "ready"
        : progress?.phase === "error" || progress?.phase === "cancelled"
          ? progress.phase
          : "idle";
    if (!record) {
      return {
        toolId,
        installed: false,
        phase,
        ...(progress ? { progress } : {}),
        authority: "desktop-local",
        ...(progress?.phase === "error" && progress.message ? { error: progress.message } : {}),
      };
    }
    return {
      toolId,
      installed: true,
      version: record.version,
      installDir: record.installDir,
      executablePath: record.executablePath,
      sizeBytes: record.sizeBytes,
      noticePath: record.noticePath,
      license: record.license,
      phase,
      ...(progress ? { progress } : {}),
      authority: "desktop-local",
      installedAt: record.installedAt,
    };
  }

  /** 单工具并发互斥：重复调用合并到同一在途 Promise，不重复并行下载。 */
  install(toolId: CuaToolId): Promise<CuaToolInstallStatus> {
    if (!this.isLocalAuthority()) {
      return Promise.resolve({
        toolId,
        installed: false,
        phase: "error",
        authority: "remote-fail-closed",
        error: "Tool installation is only available in desktop-local authority",
      });
    }
    const existing = this.activeInstalls.get(toolId);
    if (existing) return existing.promise;
    const controller = new AbortController();
    const promise = this.runInstall(toolId, controller.signal).finally(() => {
      if (this.activeInstalls.get(toolId)?.controller === controller) {
        this.activeInstalls.delete(toolId);
      }
    });
    this.activeInstalls.set(toolId, { controller, promise });
    return promise;
  }

  async cancel(toolId: CuaToolId): Promise<boolean> {
    const active = this.activeInstalls.get(toolId);
    if (!active) return false;
    active.controller.abort();
    await active.promise.catch(() => undefined);
    return true;
  }

  async uninstall(toolId: CuaToolId): Promise<CuaToolInstallStatus> {
    if (!this.isLocalAuthority()) {
      return {
        toolId,
        installed: false,
        phase: "error",
        authority: "remote-fail-closed",
        error: "Tool uninstall is only available in desktop-local authority",
      };
    }
    if (this.activeInstalls.has(toolId)) await this.cancel(toolId);
    const dataBaseDir = this.currentDataBaseDir();
    if (toolId === "cua-driver") await clearCuaDriverCaches(dataBaseDir);
    await rm(resolveCuaToolRootDir(dataBaseDir, toolId), { recursive: true, force: true });
    this.emitProgress({ toolId, phase: "idle", downloadedBytes: 0, totalBytes: 0, percent: 0 });
    this.logger?.info?.("[cua-tool-installer] uninstalled", { toolId });
    return { toolId, installed: false, phase: "idle", authority: "desktop-local" };
  }

  async dispose(): Promise<void> {
    const toolIds = Array.from(this.activeInstalls.keys());
    await Promise.allSettled(toolIds.map((toolId) => this.cancel(toolId)));
  }

  private async downloadAndVerifyArtifact(input: {
    toolId: CuaToolId;
    url: string;
    sha256: string;
    maxBytes: number;
    archivePath: string;
    fetchImpl: typeof globalThis.fetch;
    downloadedOffset: number;
    getTotalBytes: () => number;
    onContentLength: (length: number) => void;
    onDownloadedUpdate: (totalDownloaded: number) => void;
    signal: AbortSignal;
  }): Promise<number> {
    const response = await input.fetchImpl(input.url, { signal: input.signal });
    if (!response.ok || !response.body) throw new Error(`Download failed with HTTP ${response.status}`);
    const headerLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(headerLength) && headerLength > 0) {
      if (headerLength > input.maxBytes) {
        throw new Error(`Download size ${headerLength} exceeds safety limit ${input.maxBytes}`);
      }
      input.onContentLength(headerLength);
    }

    let artifactDownloaded = 0;
    const hasher = createHash("sha256");
    const fileStream = createWriteStream(input.archivePath);
    const nodeReadable = Readable.fromWeb(response.body as never);
    let lastEmitAt = 0;
    const onAbort = () => {
      nodeReadable.destroy(createAbortError());
      fileStream.destroy(createAbortError());
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    try {
      nodeReadable.on("data", (chunk: Buffer) => {
        artifactDownloaded += chunk.byteLength;
        if (artifactDownloaded > input.maxBytes) {
          const err = new Error(`Downloaded bytes exceeded safety limit ${input.maxBytes}`);
          nodeReadable.destroy(err);
          fileStream.destroy(err);
          return;
        }
        hasher.update(chunk);
        const totalDownloaded = input.downloadedOffset + artifactDownloaded;
        input.onDownloadedUpdate(totalDownloaded);
        const totalBytes = input.getTotalBytes();
        const nowTs = this.now();
        if (nowTs - lastEmitAt >= PROGRESS_THROTTLE_MS || (totalBytes > 0 && totalDownloaded >= totalBytes)) {
          lastEmitAt = nowTs;
          this.emitProgress({
            toolId: input.toolId,
            phase: "downloading",
            downloadedBytes: totalDownloaded,
            totalBytes,
            percent: computePercent(totalDownloaded, totalBytes),
          });
        }
      });
      await pipeline(nodeReadable, fileStream);
    } finally {
      input.signal.removeEventListener("abort", onAbort);
    }

    throwIfAborted(input.signal);
    if (artifactDownloaded === 0) throw new Error("Downloaded file is empty");
    const totalDownloaded = input.downloadedOffset + artifactDownloaded;
    input.onDownloadedUpdate(totalDownloaded);
    const totalBytes = Math.max(input.getTotalBytes(), totalDownloaded);
    this.emitProgress({
      toolId: input.toolId,
      phase: "verifying",
      downloadedBytes: totalDownloaded,
      totalBytes,
      percent: computePercent(totalDownloaded, totalBytes),
    });
    const actualSha256 = hasher.digest("hex").toLowerCase();
    if (actualSha256 !== input.sha256.toLowerCase()) {
      throw new Error(`SHA-256 verification failed: expected ${input.sha256.toLowerCase()}, got ${actualSha256}`);
    }
    return artifactDownloaded;
  }

  private async extractSingleArtifact(input: {
    archivePath: string;
    destDir: string;
    format: CuaToolArchiveFormat;
    executableName: string;
    maxExtractedBytes: number;
    signal: AbortSignal;
  }): Promise<void> {
    if (this.options.extractArchive) {
      await this.options.extractArchive(input);
    } else if (input.format === "raw") {
      await mkdir(input.destDir, { recursive: true });
      await copyFile(input.archivePath, join(input.destDir, input.executableName));
    } else if (input.format === "zip") {
      await extractZipSafely(input.archivePath, input.destDir, input.maxExtractedBytes, input.signal);
    } else if (input.format === "tar.bz2") {
      await extractTarBz2Safely(input.archivePath, input.destDir, input.maxExtractedBytes, input.signal);
    } else {
      await extractTarGzSafely(input.archivePath, input.destDir, input.maxExtractedBytes, input.signal);
    }
  }

  private async runInstall(toolId: CuaToolId, signal: AbortSignal): Promise<CuaToolInstallStatus> {
    const manifest = this.manifestRegistry.resolve(toolId, this.platform, this.arch);
    if (!manifest) {
      const error = `No manifest available for ${toolId} on ${this.platform}-${this.arch}`;
      this.emitProgress({ toolId, phase: "error", downloadedBytes: 0, totalBytes: 0, percent: 0, message: error });
      return { toolId, installed: false, phase: "error", authority: "desktop-local", error };
    }
    const dataBaseDir = this.currentDataBaseDir();
    const toolRoot = resolveCuaToolRootDir(dataBaseDir, toolId);
    const versionsDir = join(toolRoot, VERSIONS_DIR);
    const stagingAttemptDir = join(toolRoot, STAGING_DIR, this.randomId());
    const extractedDir = join(stagingAttemptDir, "extracted");
    const targetVersionDir = join(versionsDir, manifest.version);
    const backupDir = join(stagingAttemptDir, "backup");
    let totalBytes = manifest.expectedSizeBytes ?? 0;
    let downloadedBytes = 0;
    const proxyHandle = this.options.fetch ? undefined : createToolDynamicProxyFetch(this.options.resolveNetworkOptions);
    const fetchImpl = this.options.fetch ?? proxyHandle!.fetch;

    try {
      validateManifest(manifest);
      throwIfAborted(signal);
      await mkdir(stagingAttemptDir, { recursive: true });
      await mkdir(versionsDir, { recursive: true });
      this.emitProgress({ toolId, phase: "downloading", downloadedBytes: 0, totalBytes, percent: 0 });

      let relativeExec: string | undefined;
      let relativeModel: string | undefined;
      let relativeTokens: string | undefined;
      let relativeVadModel: string | undefined;

      if (manifest.bundleArtifacts && manifest.bundleArtifacts.length > 0) {
        const expectedSum = manifest.bundleArtifacts.reduce(
          (acc, item) => acc + (item.expectedSizeBytes ?? 0),
          0,
        );
        if (expectedSum > 0) totalBytes = expectedSum;
        let completedOffset = 0;
        for (const artifact of manifest.bundleArtifacts) {
          const artifactArchivePath = join(stagingAttemptDir, `${artifact.id}.pkg`);
          const artifactDestDir = join(extractedDir, artifact.targetSubdir);
          const knownOtherExpected = expectedSum - (artifact.expectedSizeBytes ?? 0);
          const bytes = await this.downloadAndVerifyArtifact({
            toolId,
            url: artifact.url,
            sha256: artifact.sha256,
            maxBytes: artifact.maxBytes,
            archivePath: artifactArchivePath,
            fetchImpl,
            downloadedOffset: completedOffset,
            getTotalBytes: () => totalBytes,
            onContentLength: (length) => {
              if (expectedSum > 0) totalBytes = Math.max(totalBytes, knownOtherExpected + length);
              else totalBytes = Math.max(totalBytes, completedOffset + length);
            },
            onDownloadedUpdate: (nextTotal) => {
              downloadedBytes = nextTotal;
            },
            signal,
          });
          completedOffset += bytes;
          downloadedBytes = completedOffset;
          if (totalBytes < downloadedBytes) totalBytes = downloadedBytes;

          throwIfAborted(signal);
          this.emitProgress({
            toolId,
            phase: "extracting",
            downloadedBytes,
            totalBytes,
            percent: computePercent(downloadedBytes, totalBytes),
          });
          await this.extractSingleArtifact({
            archivePath: artifactArchivePath,
            destDir: artifactDestDir,
            format: artifact.format,
            executableName: artifact.rawFileName ?? manifest.executableName,
            maxExtractedBytes: artifact.maxBytes * 4,
            signal,
          });
          throwIfAborted(signal);
          for (const relExpected of artifact.expectedFiles) {
            const resolvedFile = await resolveExpectedFilePath(
              artifactDestDir,
              artifact.archiveRootDir,
              relExpected,
            );
            if (!resolvedFile) {
              throw new Error(`Expected artifact file ${relExpected} not found in ${artifact.id}`);
            }
            const relFromExtracted = relative(extractedDir, resolvedFile);
            if (!relFromExtracted || relFromExtracted.startsWith("..") || isAbsolute(relFromExtracted)) {
              throw new Error(`Artifact path escaped staging directory: ${relExpected}`);
            }
            if (relExpected.endsWith(`/${manifest.executableName}`) || relExpected === manifest.executableName) {
              relativeExec = relFromExtracted;
            } else if (relExpected.endsWith("model.int8.onnx")) {
              relativeModel = relFromExtracted;
            } else if (relExpected.endsWith("tokens.txt")) {
              relativeTokens = relFromExtracted;
            } else if (relExpected.endsWith("silero_vad.int8.onnx")) {
              relativeVadModel = relFromExtracted;
            }
          }
        }
        if (!relativeExec) {
          const fallbackExec = await findExecutableRecursive(extractedDir, manifest.executableName);
          if (!fallbackExec) {
            throw new Error(`Expected executable ${manifest.executableName} not found in bundle`);
          }
          relativeExec = relative(extractedDir, fallbackExec);
        }
        if (this.platform !== "win32") {
          await chmod(join(extractedDir, relativeExec), 0o755).catch(() => undefined);
        }
      } else {
        const archivePath = join(stagingAttemptDir, "download.pkg");
        const bytes = await this.downloadAndVerifyArtifact({
          toolId,
          url: manifest.url,
          sha256: manifest.sha256,
          maxBytes: manifest.maxBytes,
          archivePath,
          fetchImpl,
          downloadedOffset: 0,
          getTotalBytes: () => totalBytes,
          onContentLength: (length) => {
            totalBytes = length;
          },
          onDownloadedUpdate: (nextTotal) => {
            downloadedBytes = nextTotal;
          },
          signal,
        });
        downloadedBytes = bytes;
        if (totalBytes <= 0) totalBytes = downloadedBytes;

        throwIfAborted(signal);
        this.emitProgress({
          toolId,
          phase: "extracting",
          downloadedBytes,
          totalBytes,
          percent: computePercent(downloadedBytes, totalBytes),
        });
        await this.extractSingleArtifact({
          archivePath,
          destDir: extractedDir,
          format: manifest.format,
          executableName: manifest.executableName,
          maxExtractedBytes: manifest.maxBytes * 4,
          signal,
        });

        throwIfAborted(signal);
        const stagedExecutable = await findExecutableRecursive(extractedDir, manifest.executableName);
        if (!stagedExecutable) throw new Error(`Expected executable ${manifest.executableName} not found in archive`);
        if (this.platform !== "win32") await chmod(stagedExecutable, 0o755).catch(() => undefined);
        relativeExec = relative(extractedDir, stagedExecutable);
        if (!relativeExec || relativeExec.startsWith("..") || isAbsolute(relativeExec)) {
          throw new Error("Executable path escaped staging directory");
        }
      }

      // 原子切换 versions/<version>/（同版本重装先移至 backup，失败回滚）。
      throwIfAborted(signal);
      let movedBackup = false;
      try {
        if (await stat(targetVersionDir).catch(() => null)) {
          await rename(targetVersionDir, backupDir);
          movedBackup = true;
        }
        await rename(extractedDir, targetVersionDir);
      } catch (error) {
        if (movedBackup) await rename(backupDir, targetVersionDir).catch(() => undefined);
        throw error;
      }

      const noticePath = join(toolRoot, NOTICE_FILE);
      const sizeBytes = await computeDirectorySize(targetVersionDir);
      const installedAt = this.now();
      await writeAtomicFile(noticePath, manifest.noticeText);
      const record: CuaToolInstalledRecord = {
        toolId,
        version: manifest.version,
        installDir: targetVersionDir,
        executablePath: join(targetVersionDir, relativeExec),
        ...(relativeModel ? { modelPath: join(targetVersionDir, relativeModel) } : {}),
        ...(relativeTokens ? { tokensPath: join(targetVersionDir, relativeTokens) } : {}),
        ...(relativeVadModel ? { vadModelPath: join(targetVersionDir, relativeVadModel) } : {}),
        sizeBytes,
        sha256: manifest.sha256.toLowerCase(),
        license: manifest.license,
        noticePath,
        sourceUrl: manifest.url,
        installedAt,
      };
      await writeAtomicFile(resolveCuaToolInstalledManifestPath(dataBaseDir, toolId), JSON.stringify(record, null, 2));

      // 清理旧版本目录（失败不阻断已提交的新版本）。
      for (const entry of await readdir(versionsDir, { withFileTypes: true }).catch(() => [])) {
        if (entry.name !== manifest.version) {
          await rm(join(versionsDir, entry.name), { recursive: true, force: true }).catch(() => undefined);
        }
      }

      const readyProgress: CuaToolInstallProgress = { toolId, phase: "ready", downloadedBytes, totalBytes, percent: 100 };
      this.emitProgress(readyProgress);
      this.logger?.info?.("[cua-tool-installer] installed", { toolId, version: manifest.version, sizeBytes });
      // cua-driver 安装成功后尽力写 tools-schema-cache.json：失败只记 warn（首次读缓存时会重试），
      // 绝不把已下载校验通过的二进制标记为安装失败。
      if (toolId === "cua-driver" && this.options.autoProbeSchemaOnInstall !== false) {
        try {
          const managed = await ensureCuaManagedCapabilityFiles(dataBaseDir);
          const probe = this.options.probeToolsSchema;
          if (probe) {
            await probe(record.executablePath, managed.manifestPath);
          } else {
            const probed = await probeCuaDriverToolsSchema(record.executablePath, managed.manifestPath, {
              policyPath: managed.policyPath,
              version: manifest.version,
              logger: this.logger,
            });
            await writeCuaToolsSchemaCache(dataBaseDir, probed);
          }
        } catch (error) {
          this.logger?.warn?.("[cua-tool-installer] schema probe deferred to first cache read", {
            toolId,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return {
        toolId,
        installed: true,
        version: record.version,
        installDir: record.installDir,
        executablePath: record.executablePath,
        sizeBytes: record.sizeBytes,
        noticePath: record.noticePath,
        license: record.license,
        phase: "ready",
        progress: readyProgress,
        authority: "desktop-local",
        installedAt,
      };
    } catch (error) {
      if (isAbortError(error) || signal.aborted) {
        const cancelled: CuaToolInstallProgress = {
          toolId,
          phase: "cancelled",
          downloadedBytes,
          totalBytes,
          percent: computePercent(downloadedBytes, totalBytes),
          message: "cancelled",
        };
        this.emitProgress(cancelled);
        return { toolId, installed: false, phase: "cancelled", progress: cancelled, authority: "desktop-local" };
      }
      const message = formatDownloadError(error);
      const errProgress: CuaToolInstallProgress = {
        toolId,
        phase: "error",
        downloadedBytes,
        totalBytes,
        percent: computePercent(downloadedBytes, totalBytes),
        message,
      };
      this.emitProgress(errProgress);
      this.logger?.warn?.("[cua-tool-installer] install failed", { toolId, message });
      return { toolId, installed: false, phase: "error", progress: errProgress, authority: "desktop-local", error: message };
    } finally {
      await rm(stagingAttemptDir, { recursive: true, force: true }).catch(() => undefined);
      await proxyHandle?.dispose().catch(() => undefined);
    }
  }
}

export function createCuaToolInstaller(options: CuaToolInstallerOptions): CuaToolInstaller {
  return new CuaToolInstaller(options);
}

export function isManagedCuaToolPath(dataBaseDir: string, toolId: CuaToolId, candidatePath: string): boolean {
  const versionsDir = resolve(join(resolveCuaToolRootDir(dataBaseDir, toolId), VERSIONS_DIR));
  return resolve(candidatePath).startsWith(`${versionsDir}${sep}`);
}
