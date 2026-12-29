import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CuaToolInstallProgress } from "@zcode/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import yazl from "yazl";
import {
  BUILTIN_CUA_DRIVER_MANIFESTS,
  CUA_DRIVER_PINNED_TAG,
  CUA_DRIVER_PINNED_VERSION,
  CuaToolInstaller,
  CuaToolManifestRegistry,
  resolveCuaToolInstalledManifestPath,
  resolveCuaToolRootDir,
  type CuaToolArtifactManifest,
} from "../src/main/cuaToolInstaller.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-cua-tool-installer-"));
  tempDirs.push(dir);
  return dir;
}

async function buildZipBuffer(entries: Array<{ name: string; content: Buffer | string }>): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const zip = new yazl.ZipFile();
    const chunks: Buffer[] = [];
    zip.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on("error", reject);
    zip.outputStream.on("end", () => resolve(Buffer.concat(chunks)));
    for (const entry of entries) {
      zip.addBuffer(
        Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8"),
        entry.name,
      );
    }
    zip.end();
  });
}

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function makeStreamingResponse(
  buffer: Buffer,
  options: { chunkSize?: number; delayMs?: number; contentLength?: number; status?: number } = {},
): Response {
  const chunkSize = options.chunkSize ?? Math.max(1, Math.ceil(buffer.byteLength / 3));
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let offset = 0; offset < buffer.byteLength; offset += chunkSize) {
        if (options.delayMs) {
          await new Promise((r) => setTimeout(r, options.delayMs));
        }
        controller.enqueue(buffer.subarray(offset, offset + chunkSize));
      }
      controller.close();
    },
  });
  const headers = new Headers();
  headers.set("content-length", String(options.contentLength ?? buffer.byteLength));
  return new Response(stream, { status: options.status ?? 200, headers });
}

function makeTestManifest(overrides: Partial<CuaToolArtifactManifest> & { sha256: string }): CuaToolArtifactManifest {
  return {
    toolId: "cua-driver",
    version: "0.87.0",
    platform: "win32",
    arch: "x64",
    url: "https://example.invalid/cua-driver.zip",
    maxBytes: 1024 * 1024,
    format: "zip",
    executableName: "cua-driver.exe",
    license: "MIT",
    noticeText: "MIT License\nCopyright (c) 2025 Cua AI, Inc.\n",
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("BUILTIN_CUA_DRIVER_MANIFESTS", () => {
  it("固定 trycua/cua 纯 MIT cua-driver-rs-v0.88.0，含合法 SHA-256 且不含 AGPL", () => {
    const winX64 = BUILTIN_CUA_DRIVER_MANIFESTS.find(
      (entry) => entry.platform === "win32" && entry.arch === "x64",
    );
    expect(winX64).toBeDefined();
    expect(winX64?.version).toBe(CUA_DRIVER_PINNED_VERSION);
    expect(winX64?.version).toBe("0.88.0");
    expect(winX64?.sourceTag).toBe(CUA_DRIVER_PINNED_TAG);
    expect(winX64?.sourceTag).toBe("cua-driver-rs-v0.88.0");
    expect(winX64?.license).toBe("MIT");
    expect(winX64?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(winX64?.url).toContain("windows-x86_64-cli.zip");
    expect(winX64?.url.toLowerCase()).not.toContain("perception");
    expect(winX64?.url.toLowerCase()).not.toContain("omniparser");
  });

  it("注册表拒绝 AGPL / cua-perception manifest，支持注册 sensevoice manifest", () => {
    const registry = new CuaToolManifestRegistry();
    expect(() =>
      registry.register(
        makeTestManifest({
          sha256: "a".repeat(64),
          license: "AGPL-3.0",
        }),
      ),
    ).toThrow(/AGPL/i);

    expect(() =>
      registry.register(
        makeTestManifest({
          sha256: "a".repeat(64),
          url: "https://example.invalid/cua-perception-win.zip",
        }),
      ),
    ).toThrow(/cua-perception/i);

    registry.register({
      toolId: "sensevoice",
      version: "1.0.0",
      platform: "win32",
      arch: "x64",
      url: "https://example.invalid/sensevoice.tar.gz",
      sha256: "b".repeat(64),
      maxBytes: 256 * 1024 * 1024,
      format: "tar.gz",
      executableName: "sensevoice-server.exe",
      license: "Apache-2.0",
      noticeText: "Apache-2.0\n",
    });
    expect(registry.resolve("sensevoice", "win32", "x64")?.version).toBe("1.0.0");
  });
});

describe("CuaToolInstaller", () => {
  it("正常流式下载 + 进度事件 + SHA-256 通过 + 原子切换 + NOTICE.txt + 升级后清理旧版本", async () => {
    const dataBaseDir = await makeTempDir();
    const zipV1 = await buildZipBuffer([
      { name: "cua-driver-v1/cua-driver.exe", content: "binary-v1-content" },
    ]);
    const zipV2 = await buildZipBuffer([
      { name: "cua-driver-v2/cua-driver.exe", content: "binary-v2-content-longer" },
    ]);
    const registry = new CuaToolManifestRegistry([
      makeTestManifest({ version: "0.86.0", sha256: sha256Hex(zipV1), expectedSizeBytes: zipV1.byteLength }),
    ]);
    const events: CuaToolInstallProgress[] = [];
    let currentPayload = zipV1;
    let tick = 1_000;
    const installer = new CuaToolInstaller({
      dataBaseDir,
      serviceAuthorityMode: "desktop-local",
      platform: "win32",
      arch: "x64",
      manifestRegistry: registry,
      now: () => (tick += 200),
      fetch: vi.fn(async () => makeStreamingResponse(currentPayload, { chunkSize: 16 })),
      onProgress: (event) => events.push(event),
    });

    const installedV1 = await installer.install("cua-driver");
    expect(installedV1).toMatchObject({
      toolId: "cua-driver",
      installed: true,
      version: "0.86.0",
      phase: "ready",
      license: "MIT",
      authority: "desktop-local",
    });
    const phases = events.map((e) => e.phase);
    expect(phases).toContain("downloading");
    expect(phases).toContain("verifying");
    expect(phases).toContain("extracting");
    expect(phases.at(-1)).toBe("ready");
    expect(events.at(-1)?.percent).toBe(100);

    const toolRoot = resolveCuaToolRootDir(dataBaseDir, "cua-driver");
    const notice = await readFile(join(toolRoot, "NOTICE.txt"), "utf8");
    expect(notice).toContain("MIT License");
    const manifestJson = JSON.parse(
      await readFile(resolveCuaToolInstalledManifestPath(dataBaseDir, "cua-driver"), "utf8"),
    ) as { version: string; sha256: string; executablePath: string };
    expect(manifestJson.version).toBe("0.86.0");
    expect(manifestJson.sha256).toBe(sha256Hex(zipV1));
    expect(await readFile(manifestJson.executablePath, "utf8")).toBe("binary-v1-content");
    await expect(readdir(join(toolRoot, ".staging"))).resolves.toEqual([]);

    // 升级到 0.87.0：原子切换并清理旧版本 0.86.0。
    currentPayload = zipV2;
    registry.register(
      makeTestManifest({ version: "0.87.0", sha256: sha256Hex(zipV2), expectedSizeBytes: zipV2.byteLength }),
    );
    const installedV2 = await installer.install("cua-driver");
    expect(installedV2).toMatchObject({ installed: true, version: "0.87.0", phase: "ready" });
    await expect(readdir(join(toolRoot, "versions"))).resolves.toEqual(["0.87.0"]);
    await expect(readdir(join(toolRoot, ".staging"))).resolves.toEqual([]);
    const status = await installer.getStatus("cua-driver");
    expect(status).toMatchObject({ installed: true, version: "0.87.0", phase: "ready" });
  });

  it("SHA-256 不匹配拒绝安装并清理 .staging，保留既有版本", async () => {
    const dataBaseDir = await makeTempDir();
    const goodZip = await buildZipBuffer([{ name: "cua-driver.exe", content: "good-binary" }]);
    const badZip = await buildZipBuffer([{ name: "cua-driver.exe", content: "tampered-binary" }]);
    const registry = new CuaToolManifestRegistry([
      makeTestManifest({ version: "0.86.0", sha256: sha256Hex(goodZip) }),
    ]);
    let payload = goodZip;
    const installer = new CuaToolInstaller({
      dataBaseDir,
      serviceAuthorityMode: "desktop-local",
      platform: "win32",
      arch: "x64",
      manifestRegistry: registry,
      fetch: vi.fn(async () => makeStreamingResponse(payload)),
    });
    expect((await installer.install("cua-driver")).installed).toBe(true);

    payload = badZip;
    registry.register(makeTestManifest({ version: "0.87.0", sha256: "f".repeat(64) }));
    const failed = await installer.install("cua-driver");
    expect(failed.installed).toBe(false);
    expect(failed.phase).toBe("error");
    expect(failed.error).toContain("SHA-256");

    const toolRoot = resolveCuaToolRootDir(dataBaseDir, "cua-driver");
    await expect(readdir(join(toolRoot, "versions"))).resolves.toEqual(["0.86.0"]);
    await expect(readdir(join(toolRoot, ".staging"))).resolves.toEqual([]);
  });

  it("超过 maxBytes 上限在流式阶段拒绝并清理 .staging", async () => {
    const dataBaseDir = await makeTempDir();
    const bigPayload = Buffer.alloc(1024, 0x41);
    const registry = new CuaToolManifestRegistry([
      makeTestManifest({ sha256: sha256Hex(bigPayload), maxBytes: 256 }),
    ]);
    const installer = new CuaToolInstaller({
      dataBaseDir,
      serviceAuthorityMode: "desktop-local",
      platform: "win32",
      arch: "x64",
      manifestRegistry: registry,
      fetch: vi.fn(async () =>
        makeStreamingResponse(bigPayload, { chunkSize: 128, contentLength: 100 }),
      ),
    });

    const result = await installer.install("cua-driver");
    expect(result.installed).toBe(false);
    expect(result.phase).toBe("error");
    expect(result.error).toMatch(/safety limit/i);
    const toolRoot = resolveCuaToolRootDir(dataBaseDir, "cua-driver");
    await expect(readdir(join(toolRoot, ".staging"))).resolves.toEqual([]);
  });

  it("下载中途取消立即中止并清理 .staging", async () => {
    const dataBaseDir = await makeTempDir();
    const payload = Buffer.alloc(64, 0x42);
    const registry = new CuaToolManifestRegistry([
      makeTestManifest({ sha256: sha256Hex(payload) }),
    ]);
    let sawSignalAbort = false;
    const events: CuaToolInstallProgress[] = [];
    const installer = new CuaToolInstaller({
      dataBaseDir,
      serviceAuthorityMode: "desktop-local",
      platform: "win32",
      arch: "x64",
      manifestRegistry: registry,
      onProgress: (event) => events.push(event),
      fetch: vi.fn(async (_url, init) => {
        const signal = init?.signal as AbortSignal;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload.subarray(0, 8));
            signal.addEventListener(
              "abort",
              () => {
                sawSignalAbort = true;
                controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
              },
              { once: true },
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(payload.byteLength) },
        });
      }),
    });

    const installPromise = installer.install("cua-driver");
    await new Promise((r) => setTimeout(r, 20));
    expect(installer.isInstalling("cua-driver")).toBe(true);
    const cancelled = await installer.cancel("cua-driver");
    expect(cancelled).toBe(true);
    const result = await installPromise;
    expect(sawSignalAbort).toBe(true);
    expect(result.installed).toBe(false);
    expect(result.phase).toBe("cancelled");
    expect(events.at(-1)?.phase).toBe("cancelled");
    const toolRoot = resolveCuaToolRootDir(dataBaseDir, "cua-driver");
    await expect(readdir(join(toolRoot, ".staging"))).resolves.toEqual([]);
  });

  it("并发重复点击互斥：只发起一次下载并共享结果", async () => {
    const dataBaseDir = await makeTempDir();
    const zip = await buildZipBuffer([{ name: "cua-driver.exe", content: "single-flight" }]);
    const registry = new CuaToolManifestRegistry([
      makeTestManifest({ sha256: sha256Hex(zip) }),
    ]);
    const fetchMock = vi.fn(async () => makeStreamingResponse(zip, { chunkSize: 16, delayMs: 10 }));
    const installer = new CuaToolInstaller({
      dataBaseDir,
      serviceAuthorityMode: "desktop-local",
      platform: "win32",
      arch: "x64",
      manifestRegistry: registry,
      fetch: fetchMock,
    });

    const [a, b, c] = await Promise.all([
      installer.install("cua-driver"),
      installer.install("cua-driver"),
      installer.install("cua-driver"),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a.installed).toBe(true);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });

  it("拒绝 zip-slip 路径穿越归档条目且不写入目标目录外", async () => {
    const dataBaseDir = await makeTempDir();
    // yazl 主动拦截 ".."，先用等长安全名打包再替换本地/中心目录头中的文件名以构造真实 zip-slip 样本。
    const baseZip = await buildZipBuffer([
      { name: "aa/escaped.txt", content: "evil" },
      { name: "cua-driver.exe", content: "fake" },
    ]);
    const evilZip = Buffer.from(baseZip);
    const placeholder = Buffer.from("aa/escaped.txt", "utf8");
    const malicious = Buffer.from("../escaped.txt", "utf8");
    let idx = evilZip.indexOf(placeholder);
    while (idx >= 0) {
      malicious.copy(evilZip, idx);
      idx = evilZip.indexOf(placeholder, idx + malicious.length);
    }
    const registry = new CuaToolManifestRegistry([
      makeTestManifest({ sha256: sha256Hex(evilZip) }),
    ]);
    const installer = new CuaToolInstaller({
      dataBaseDir,
      serviceAuthorityMode: "desktop-local",
      platform: "win32",
      arch: "x64",
      manifestRegistry: registry,
      fetch: vi.fn(async () => makeStreamingResponse(evilZip)),
    });
    const result = await installer.install("cua-driver");
    expect(result.installed).toBe(false);
    expect(result.phase).toBe("error");
    expect(result.error).toMatch(/escapes|Unsafe|invalid relative path/i);
    await expect(stat(join(dataBaseDir, ".zcode", "tools", "cua-driver", "escaped.txt"))).rejects.toThrow();
    await expect(readdir(join(dataBaseDir, ".zcode", "tools", "cua-driver", ".staging"))).resolves.toEqual([]);
  });

  it("非 desktop-local / 远端恒 fail-closed，不触网不落盘", async () => {
    const dataBaseDir = await makeTempDir();
    const fetchMock = vi.fn();
    for (const options of [
      { serviceAuthorityMode: "desktop-attached-remote" },
      { serviceAuthorityMode: "standalone-server" },
      { serviceAuthorityMode: "desktop-local", isRemote: true },
    ]) {
      const installer = new CuaToolInstaller({
        dataBaseDir,
        platform: "win32",
        arch: "x64",
        fetch: fetchMock,
        ...options,
      });
      const status = await installer.getStatus("cua-driver");
      expect(status).toMatchObject({
        installed: false,
        authority: "remote-fail-closed",
      });
      const install = await installer.install("cua-driver");
      expect(install).toMatchObject({
        installed: false,
        phase: "error",
        authority: "remote-fail-closed",
      });
      const uninstall = await installer.uninstall("cua-driver");
      expect(uninstall).toMatchObject({
        installed: false,
        phase: "error",
        authority: "remote-fail-closed",
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(stat(resolveCuaToolRootDir(dataBaseDir, "cua-driver"))).rejects.toThrow();
  });

  it("卸载彻底清理 versions/、installed.json 与 NOTICE.txt", async () => {
    const dataBaseDir = await makeTempDir();
    const zip = await buildZipBuffer([{ name: "cua-driver.exe", content: "to-remove" }]);
    const registry = new CuaToolManifestRegistry([
      makeTestManifest({ sha256: sha256Hex(zip) }),
    ]);
    const installer = new CuaToolInstaller({
      dataBaseDir,
      serviceAuthorityMode: "desktop-local",
      platform: "win32",
      arch: "x64",
      manifestRegistry: registry,
      fetch: vi.fn(async () => makeStreamingResponse(zip)),
    });
    expect((await installer.install("cua-driver")).installed).toBe(true);
    const removed = await installer.uninstall("cua-driver");
    expect(removed).toMatchObject({ installed: false, phase: "idle", authority: "desktop-local" });
    await expect(stat(resolveCuaToolRootDir(dataBaseDir, "cua-driver"))).rejects.toThrow();
  });
});

describe("工单 02：tools-schema-cache.json 缓存、探活与卸载清理", () => {
  const fakeTools = [
    { name: "apps", description: "apps", inputSchema: { type: "object" } },
    { name: "computer", description: "computer", inputSchema: { type: "object" } },
  ];

  it("ensureCuaManagedCapabilityFiles 写出 17 核心桌面工具 policy.yaml，buildCuaMcpProcessEnv 不注入限制资源的 capabilities.yaml", async () => {
    const { CUA_DRIVER_ALLOWED_TOOL_NAMES } = await import("@zcode/shared");
    const {
      buildCuaMcpProcessEnv,
      ensureCuaManagedCapabilityFiles,
      computeCuaCapabilityManifestHash,
    } = await import("../src/main/cuaCapabilityManifest.js");
    const dataBaseDir = await makeTempDir();
    const a = await ensureCuaManagedCapabilityFiles(dataBaseDir);
    const b = await ensureCuaManagedCapabilityFiles(dataBaseDir);
    expect(a.manifestPath).toBe(b.manifestPath);
    expect(a.manifestHash).toBe(b.manifestHash);
    const manifest = await readFile(a.manifestPath, "utf8");
    const policy = await readFile(a.policyPath, "utf8");
    expect(manifest).toContain("version: 3");
    expect(manifest).not.toMatch(/^mode:|^ask:/mu);
    expect(policy).not.toContain("browser_cdp");
    expect(policy).not.toContain("parse_visual_regions");
    const policyTools = [...policy.matchAll(/^\s*-\s*(\S+)\s*$/gmu)].map((m) => m[1]);
    expect(policyTools).toEqual(CUA_DRIVER_ALLOWED_TOOL_NAMES);
    expect(policyTools).toHaveLength(22);
    expect(policyTools).toContain("clipboard_write");
    expect(policyTools).toContain("set_window_frame");
    expect(policyTools).toContain("set_agent_cursor");
    expect(policyTools).toContain("get_agent_cursor_state");
    expect(policyTools).toContain("end_session");
    expect(policyTools).not.toContain("kill_app");
    expect(computeCuaCapabilityManifestHash(manifest, policy)).toBe(a.manifestHash);

    const mcpEnv = buildCuaMcpProcessEnv({
      policyPath: a.policyPath,
      baseEnv: {
        CUA_PERCEPTION_BIN: "C:/agpl/perception.exe",
        CUA_DRIVER_EMBEDDED: "1",
        CUA_DRIVER_MCP_ENVELOPES: "1",
        CUA_DRIVER_CAPABILITY_MANIFEST_FILE: a.manifestPath,
        CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED: "1",
      },
    });
    expect(mcpEnv["CUA_DRIVER_PERMISSION_MODE"]).toBe("standard");
    expect(mcpEnv["CUA_DRIVER_POLICY_FILE"]).toBe(a.policyPath);
    expect(mcpEnv["CUA_DRIVER_CAPABILITY_MANIFEST_FILE"]).toBeUndefined();
    expect(mcpEnv["CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED"]).toBeUndefined();
    expect(mcpEnv["CUA_DRIVER_EMBEDDED"]).toBeUndefined();
    expect(mcpEnv["CUA_DRIVER_MCP_ENVELOPES"]).toBeUndefined();
    expect(mcpEnv["CUA_PERCEPTION_BIN"]).toBeUndefined();
  });

  it("probeCuaDriverToolsSchema 使用 mcp --legacy-mcp 探活并仅保留 17 个 Option C 核心工具", async () => {
    const { EventEmitter } = await import("node:events");
    const { Writable } = await import("node:stream");
    const { ensureCuaManagedCapabilityFiles } = await import("../src/main/cuaCapabilityManifest.js");
    const { probeCuaDriverToolsSchema } = await import("../src/main/cuaToolsSchemaCache.js");
    const dataBaseDir = await makeTempDir();
    const managed = await ensureCuaManagedCapabilityFiles(dataBaseDir);

    const makeFakeSpawn = (tools: unknown[]) =>
      vi.fn((_exe: string, _args: string[], _opts: unknown) => {
        const child = new EventEmitter() as EventEmitter & {
          pid: number;
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
          stdout: EventEmitter;
          stderr: EventEmitter;
          stdin: Writable;
          kill: () => boolean;
        };
        child.pid = 99999;
        child.exitCode = null;
        child.signalCode = null;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {
          child.signalCode = "SIGKILL";
          child.emit("exit", null, "SIGKILL");
          return true;
        };
        child.stdin = new Writable({
          write(chunk, _enc, cb) {
            for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
              const msg = JSON.parse(line) as { id?: number; method?: string };
              if (msg.method === "initialize") {
                queueMicrotask(() =>
                  child.stdout.emit(
                    "data",
                    `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { version: "0.87.0" } } })}\n`,
                  ),
                );
              } else if (msg.method === "tools/list") {
                queueMicrotask(() =>
                  child.stdout.emit(
                    "data",
                    `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } })}\n`,
                  ),
                );
              }
            }
            cb();
          },
        });
        return child as never;
      });

    const okSpawn = makeFakeSpawn([
      { name: "list_apps", description: "List apps", inputSchema: { type: "object" } },
      { name: "click", description: "Click", inputSchema: { type: "object" } },
      { name: "clipboard_write", description: "Write clipboard", inputSchema: { type: "object" } },
      { name: "set_window_frame", description: "Set frame", inputSchema: { type: "object" } },
      { name: "end_session", description: "Internal only", inputSchema: { type: "object" } },
      { name: "kill_app", description: "Filtered out", inputSchema: { type: "object" } },
    ]);
    const probed = await probeCuaDriverToolsSchema("C:/fake/cua-driver.exe", managed.manifestPath, {
      policyPath: managed.policyPath,
      version: "0.88.0",
      spawnImpl: okSpawn as never,
    });
    expect(okSpawn).toHaveBeenCalledTimes(1);
    expect(okSpawn.mock.calls[0]![1]).toEqual(["mcp", "--legacy-mcp"]);
    const spawnEnv = (okSpawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }).env;
    expect(spawnEnv["CUA_DRIVER_POLICY_FILE"]).toBe(managed.policyPath);
    expect(spawnEnv["CUA_DRIVER_CAPABILITY_MANIFEST_FILE"]).toBeUndefined();
    expect(spawnEnv["CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED"]).toBeUndefined();
    expect(probed.tools.map((t) => t.name)).toEqual(["list_apps", "click", "clipboard_write", "set_window_frame"]);

    const forbiddenSpawn = makeFakeSpawn([
      { name: "list_apps", description: "List apps", inputSchema: { type: "object" } },
      { name: "browser_cdp", description: "forbidden", inputSchema: { type: "object" } },
    ]);
    await expect(
      probeCuaDriverToolsSchema("C:/fake/cua-driver.exe", managed.manifestPath, {
        policyPath: managed.policyPath,
        spawnImpl: forbiddenSpawn as never,
      }),
    ).rejects.toThrow(/forbidden tool/i);
  });

  it("install 后尽力探活写缓存（失败仅 warn 不影响安装成功），uninstall 清理缓存与 capabilities.yaml", async () => {
    const { readFile: rf } = await import("node:fs/promises");
    const { resolveCuaToolsSchemaCachePath, clearCuaDriverCaches } = await import("../src/main/cuaToolsSchemaCache.js");
    const dataBaseDir = await makeTempDir();
    const zip = await buildZipBuffer([{ name: "cua-driver.exe", content: "fake-cua-binary" }]);
    const registry = new CuaToolManifestRegistry([makeTestManifest({ sha256: sha256Hex(zip) })]);
    const warnings: unknown[] = [];
    const failingInstaller = new CuaToolInstaller({
      dataBaseDir,
      serviceAuthorityMode: "desktop-local",
      platform: "win32",
      arch: "x64",
      manifestRegistry: registry,
      fetch: vi.fn(async () => makeStreamingResponse(zip)),
      probeToolsSchema: vi.fn(async () => {
        throw new Error("probe boom");
      }),
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
    });
    const result = await failingInstaller.install("cua-driver");
    expect(result.installed).toBe(true);
    expect(warnings.length).toBe(1);

    // 注入成功探活：写入合法缓存文件，验证卸载同步清除
    const cachePath = resolveCuaToolsSchemaCachePath(dataBaseDir);
    const { writeFile: wf, mkdir: mk } = await import("node:fs/promises");
    await mk(join(dataBaseDir, ".zcode", "tools", "cua-driver"), { recursive: true });
    await wf(cachePath, JSON.stringify({
      binaryPath: result.executablePath,
      version: result.version,
      manifestHash: "hash",
      cachedAt: Date.now(),
      tools: fakeTools,
    }));
    await expect(rf(cachePath, "utf8")).resolves.toContain("computer");

    await clearCuaDriverCaches(dataBaseDir);
    await expect(stat(cachePath)).rejects.toThrow();
    const removed = await failingInstaller.uninstall("cua-driver");
    expect(removed.installed).toBe(false);
    await expect(stat(resolveCuaToolRootDir(dataBaseDir, "cua-driver"))).rejects.toThrow();
  });
});
