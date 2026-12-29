import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Jimp, JimpMime } from "jimp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_IMAGE_GENERATION_SETTINGS,
  type AppSettings,
  type ImageGenerateParams,
  type ImageGenerationSettings,
} from "@zcode/shared";
import { createImageGenerationService } from "../src/image-generation/service.js";
import { inspectImageBinary } from "../src/image-generation/imageFormat.js";

async function makePng(width = 8, height = 6): Promise<Buffer> {
  const image = new Jimp({ width, height, color: 0xff3366ff });
  return await image.getBuffer(JimpMime.png);
}

/** 构造最小合法 GIF89a（2 色全局色表 + 指定帧数 + trailer），仅用于魔数/帧数/无损保留测试。 */
function makeTestGif(frameCount = 2, width = 4, height = 4): Buffer {
  const parts: number[] = [];
  parts.push(...Buffer.from("GIF89a", "ascii"));
  parts.push(width & 0xff, (width >> 8) & 0xff, height & 0xff, (height >> 8) & 0xff);
  parts.push(0x80, 0x00, 0x00); // GCT flag, size 2 colors
  parts.push(0x00, 0x00, 0x00, 0xff, 0xff, 0xff); // black, white
  for (let frame = 0; frame < frameCount; frame += 1) {
    parts.push(0x2c, 0, 0, 0, 0, width & 0xff, 0, height & 0xff, 0, 0x00);
    parts.push(0x02, 0x02, 0x44, 0x01, 0x00); // LZW min code size + sub-block + terminator
  }
  parts.push(0x3b);
  return Buffer.from(parts);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeSettingService(initial?: Partial<ImageGenerationSettings>) {
  let settings: AppSettings = {
    recentProjects: [],
    locale: "zh-CN",
    imageGeneration: { ...DEFAULT_IMAGE_GENERATION_SETTINGS, ...initial },
  } as AppSettings;
  return {
    get: vi.fn(async () => settings),
    update: vi.fn(async (patch: Partial<AppSettings>) => {
      settings = { ...settings, ...patch };
    }),
    read: () => settings,
  };
}

function generateParams(
  requests: ImageGenerateParams["requests"],
  overrides: Partial<ImageGenerateParams> = {},
): ImageGenerateParams {
  return {
    sessionId: "session-1",
    workspaceKey: "workspace-key-1",
    workspacePath: "/workspace",
    projectId: "project-1",
    requests,
    ...overrides,
  };
}

describe("image generation service", () => {
  let dataDir: string;
  const disposers: Array<() => void> = [];

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "zcode-image-gen-"));
  });

  afterEach(async () => {
    while (disposers.length > 0) disposers.pop()!();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("images-api: sends n=1 without response_format, stores original + thumbnail and indexes metadata", async () => {
    const png = await makePng(64, 32);
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
      jsonResponse({ data: [{ b64_json: png.toString("base64"), revised_prompt: "revised" }] }),
    );
    const settings = makeSettingService({ enabled: true, apiKey: "sk-secret-key-123456" });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      now: () => 1_700_000_000_000,
      idGenerator: () => "abcd1234-0000-4000-8000-000000000001",
    });
    disposers.push(() => service.dispose());

    const result = await service.generate(
      generateParams([{ prompt: "a red cube", label: "Cube", quality: "high", size: "1024x1024" }]),
    );
    expect(result.ok).toBe(true);
    expect(result.images).toHaveLength(1);
    const image = result.images[0]!;
    expect(image.status).toBe("succeeded");
    expect(image.id).toBe("img_abcd12340000400080000000");
    expect(image.format).toBe("png");
    expect(image.mimeType).toBe("image/png");
    expect(image.width).toBe(64);
    expect(image.height).toBe(32);
    expect(image.aspectRatio).toBe("2:1");
    expect(image.revisedPrompt).toBe("revised");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/images/generations");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.n).toBe(1);
    expect(body.model).toBe("gpt-image-2.6-sunburst");
    expect(body.size).toBe("1024x1024");
    expect(body.quality).toBe("high");
    expect(body.output_format).toBe("png");
    expect("response_format" in body).toBe(false);
    expect("frame_count" in body).toBe(false);
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer sk-secret-key-123456",
    );

    const root = join(dataDir, ".zcode", "v2", "generated-images");
    const original = await readFile(join(root, "originals", `${image.id}.png`));
    expect(original.equals(png)).toBe(true);
    const thumb = await readFile(join(root, "thumbs", `${image.id}.webp`));
    expect(thumb.byteLength).toBeGreaterThan(0);

    const stats = await service.getGalleryStats();
    expect(stats.totalCount).toBe(1);
    expect(stats.staticCount).toBe(1);
    expect(stats.gifCount).toBe(0);
    expect(stats.totalBytes).toBe(png.byteLength);

    const list = await service.listGallery({ formatFilter: "static", search: "cube" });
    expect(list.total).toBe(1);
    expect(list.items[0]?.label).toBe("Cube");
    expect(list.items[0]?.prompt).toBe("a red cube");

    const readOriginal = await service.readImage({ imageId: image.id, variant: "original" });
    expect(readOriginal.status).toBe("ok");
    expect(readOriginal.mimeType).toBe("image/png");
    expect(Buffer.from(readOriginal.dataBase64!, "base64").equals(png)).toBe(true);
    const readThumb = await service.readImage({ imageId: image.id, variant: "thumb" });
    expect(readThumb.status).toBe("ok");
    expect(readThumb.mimeType).toBe("image/webp");
  });

  it("downloads temporary url immediately with the same proxy fetch and never persists the url", async () => {
    const png = await makePng();
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input).includes("/images/generations")) {
        return jsonResponse({ data: [{ url: "https://temp.example/image.png" }] });
      }
      return new Response(png, { status: 200, headers: { "Content-Type": "image/png" } });
    });
    const settings = makeSettingService({ enabled: true, apiKey: "sk-test-123456789" });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      idGenerator: () => "url-download-0001",
    });
    disposers.push(() => service.dispose());
    const result = await service.generate(generateParams([{ prompt: "url image" }]));
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]![0])).toBe("https://temp.example/image.png");
    const meta = await service.getImageMeta!(result.images[0]!.id!);
    expect(JSON.stringify(meta)).not.toContain("temp.example");
  });

  it("images-api edits: uses multipart with magic-sniffed reference mime and fails fast for gif+reference", async () => {
    const png = await makePng(12, 12);
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      expect(init?.body).toBeInstanceOf(FormData);
      return jsonResponse({ data: [{ b64_json: png.toString("base64") }] });
    });
    const settings = makeSettingService({ enabled: true, apiKey: "sk-edit-123456789" });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      idGenerator: () => "edit-0001",
    });
    disposers.push(() => service.dispose());

    const referencePath = join(dataDir, "reference.png");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(referencePath, png);

    const result = await service.generate(
      generateParams([{ prompt: "make it blue", referenceImage: referencePath }]),
    );
    expect(result.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/images/edits");
    const form = init.body as FormData;
    expect(form.get("prompt")).toBe("make it blue");
    expect(form.get("n")).toBe("1");
    expect("response_format" in form).toBe(false);
    const imagePart = form.get("image") as File;
    expect(imagePart.type).toBe("image/png");

    const gifFail = await service.generate(
      generateParams([
        { prompt: "animate", outputFormat: "gif", referenceImage: referencePath },
        { prompt: "fine static edit", referenceImage: referencePath },
      ]),
    );
    expect(gifFail.ok).toBe(true);
    expect(gifFail.images[0]?.status).toBe("failed");
    expect(gifFail.images[0]?.errorCode).toBe("gif_with_reference_unsupported");
    expect(gifFail.images[1]?.status).toBe("succeeded");
    // 只为合法的第二项发出了 1 次 edits 请求，GIF+reference 从未发请求。
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gpt-image-2.6 gif: passes gif params, keeps original gif bytes untouched and skips jimp thumbnail", async () => {
    const gif = makeTestGif(3, 4, 4);
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
      jsonResponse({ data: [{ b64_json: gif.toString("base64") }] }),
    );
    const settings = makeSettingService({ enabled: true, apiKey: "sk-gif-123456789" });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      idGenerator: () => "gif-0001",
    });
    disposers.push(() => service.dispose());
    const result = await service.generate(
      generateParams([
        {
          prompt: "looping star",
          outputFormat: "gif",
          frameCount: 8,
          frameDurationMs: 150,
        },
      ]),
    );
    expect(result.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/images/generations");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.output_format).toBe("gif");
    expect(body.frame_count).toBe(8);
    expect(body.frame_duration_ms).toBe(150);
    expect("response_format" in body).toBe(false);

    const image = result.images[0]!;
    expect(image.format).toBe("gif");
    expect(image.isAnimated).toBe(true);
    expect(image.frameCount).toBe(3);
    expect(image.frameDurationMs).toBe(150);

    const root = join(dataDir, ".zcode", "v2", "generated-images");
    const original = await readFile(join(root, "originals", `${image.id}.gif`));
    expect(original.equals(gif)).toBe(true);
    await expect(stat(join(root, "thumbs", `${image.id}.webp`))).rejects.toThrow();

    const list = await service.listGallery({ formatFilter: "gif" });
    expect(list.total).toBe(1);
    const stats = await service.getGalleryStats();
    expect(stats.gifCount).toBe(1);
    expect(stats.staticCount).toBe(0);

    const readThumb = await service.readImage({ imageId: image.id!, variant: "thumb" });
    expect(readThumb.status).toBe("ok");
    // GIF 无缩略图时回退原动图字节，绝不压平。
    expect(readThumb.mimeType).toBe("image/gif");
    expect(Buffer.from(readThumb.dataBase64!, "base64").equals(gif)).toBe(true);
  });

  it("gif testGenerate warns when upstream returns png and never writes to gallery", async () => {
    const png = await makePng(16, 16);
    const gif = makeTestGif(2, 4, 4);
    let mode: "png" | "gif" = "png";
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        data: [{ b64_json: (mode === "png" ? png : gif).toString("base64") }],
      }),
    );
    const settings = makeSettingService({ enabled: true, apiKey: "sk-probe-123456789" });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });
    disposers.push(() => service.dispose());

    const wrong = await service.testGenerate({ mode: "gif" });
    expect(wrong.ok).toBe(false);
    expect(wrong.errorCode).toBe("gif_output_unsupported");
    expect(wrong.format).toBe("png");
    expect(wrong.error).toContain("PNG");
    const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as Record<
      string,
      unknown
    >;
    expect(body.output_format).toBe("gif");
    expect(body.frame_count).toBe(4);
    expect(body.frame_duration_ms).toBe(250);
    expect(body.size).toBe("512x512");
    expect(body.quality).toBe("low");

    mode = "gif";
    const right = await service.testGenerate({ mode: "gif" });
    expect(right.ok).toBe(true);
    expect(right.format).toBe("gif");
    expect(right.mimeType).toBe("image/gif");
    expect(right.isAnimated).toBe(true);
    expect(right.dataUrl?.startsWith("data:image/gif;base64,")).toBe(true);

    mode = "png";
    const staticProbe = await service.testGenerate({ mode: "static" });
    expect(staticProbe.ok).toBe(true);

    const stats = await service.getGalleryStats();
    expect(stats.totalCount).toBe(0);
    const root = join(dataDir, ".zcode", "v2", "generated-images");
    expect(await readdir(join(root, "originals"))).toEqual([]);
    expect(await readdir(join(root, "thumbs"))).toEqual([]);
  });

  it("runs up to 4 requests concurrently with n=1 and preserves partial success", async () => {
    const png = await makePng();
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      const body = JSON.parse(String(init?.body)) as { prompt: string };
      if (body.prompt.includes("reject")) {
        return jsonResponse({ error: { message: "content policy" } }, 400);
      }
      return jsonResponse({ data: [{ b64_json: png.toString("base64") }] });
    });
    const settings = makeSettingService({ enabled: true, apiKey: "sk-batch-123456789" });
    let seq = 0;
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      idGenerator: () => `batch-${++seq}`,
    });
    disposers.push(() => service.dispose());
    const result = await service.generate(
      generateParams([
        { prompt: "one" },
        { prompt: "reject me" },
        { prompt: "three" },
        { prompt: "four" },
      ]),
    );
    expect(result.ok).toBe(true);
    expect(result.images.map((image) => image.status)).toEqual([
      "succeeded",
      "failed",
      "succeeded",
      "succeeded",
    ]);
    expect(result.images[1]?.error).toContain("content policy");
    expect(maxInFlight).toBe(4);
    for (const call of fetchMock.mock.calls) {
      const body = JSON.parse(String((call[1] as RequestInit).body)) as { n: number };
      expect(body.n).toBe(1);
    }
  });

  it("propagates AbortSignal and never retries on timeout", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(
      (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
          controller.abort();
        }),
    );
    const settings = makeSettingService({ enabled: true, apiKey: "sk-abort-123456789" });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });
    disposers.push(() => service.dispose());
    const result = await service.generate(generateParams([{ prompt: "abort me" }]), {
      signal: controller.signal,
    });
    expect(result.ok).toBe(false);
    expect(result.images[0]?.status).toBe("failed");
    expect(result.images[0]?.errorCode).toBe("image_generation_aborted");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("chat-completions: extracts image_url blocks / markdown links and sends reference image blocks", async () => {
    const png = await makePng();
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: Array<{ type: string; image_url?: { url: string } }> }>;
      };
      expect(Array.isArray(body.messages[0]!.content)).toBe(true);
      return jsonResponse({
        choices: [
          {
            message: {
              content: [
                { type: "text", text: "done" },
                {
                  type: "image_url",
                  image_url: { url: `data:image/png;base64,${png.toString("base64")}` },
                },
              ],
            },
          },
        ],
      });
    });
    const settings = makeSettingService({
      enabled: true,
      apiKey: "sk-chat-123456789",
      protocolMode: "chat-completions",
    });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      idGenerator: () => "chat-0001",
    });
    disposers.push(() => service.dispose());
    const referencePath = join(dataDir, "ref.png");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(referencePath, png);

    const result = await service.generate(
      generateParams([{ prompt: "paint", referenceImage: referencePath }]),
    );
    expect(result.ok).toBe(true);
    expect(result.images[0]?.format).toBe("png");
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    const body = JSON.parse(String(init.body)) as {
      messages: Array<{ content: Array<{ type: string; image_url?: { url: string } }> }>;
    };
    const imageBlock = body.messages[0]!.content.find((part) => part.type === "image_url");
    expect(imageBlock?.image_url?.url.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("testConnection reports model match, auth failure and /models fallback hint", async () => {
    const settings = makeSettingService({ enabled: true, apiKey: "sk-conn-123456789" });
    let response: Response = jsonResponse({ data: [{ id: "gpt-image-2.6-sunburst" }] });
    const fetchMock = vi.fn(async () => response);
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });
    disposers.push(() => service.dispose());

    const ok = await service.testConnection({});
    expect(ok.ok).toBe(true);
    expect(ok.modelFound).toBe(true);
    expect(ok.availableModelsCount).toBe(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://api.openai.com/v1/models");

    response = jsonResponse({ error: { message: "invalid key" } }, 401);
    const unauthorized = await service.testConnection({});
    expect(unauthorized.ok).toBe(false);
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.error).toContain("Authentication failed");

    response = new Response("not found", { status: 404 });
    const missing = await service.testConnection({});
    expect(missing.ok).toBe(false);
    expect(missing.fallbackToProbeHint).toBe(true);
    expect(missing.error).toContain("/models");

    // 草稿配置可覆盖未保存表单，空 Key 回退已存 Key。
    response = jsonResponse({ data: [{ id: "gpt-image-2.6-flare" }] });
    const draft = await service.testConnection({
      draftConfig: { baseUrl: "https://proxy.example/v1/", defaultModel: "gpt-image-2.6-flare" },
    });
    expect(draft.ok).toBe(true);
    expect(draft.modelFound).toBe(true);
    expect(String(fetchMock.mock.calls.at(-1)![0])).toBe("https://proxy.example/v1/models");
    expect(
      ((fetchMock.mock.calls.at(-1)![1] as RequestInit).headers as Record<string, string>)
        .Authorization,
    ).toBe("Bearer sk-conn-123456789");
  });

  it("config masking: never returns plaintext key, preserves key when omitted and supports clear", async () => {
    const settings = makeSettingService();
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: (async () => jsonResponse({})) as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });
    disposers.push(() => service.dispose());
    const initial = await service.getConfig();
    expect(initial.hasApiKey).toBe(false);
    expect(initial.apiKeyMasked).toBe("");
    expect(initial.apiKey).toBe("");

    const saved = await service.updateConfig({
      enabled: true,
      baseUrl: "https://api.example.com/v1///",
      apiKey: "sk-super-secret-987654321",
    });
    expect(saved.hasApiKey).toBe(true);
    expect(saved.apiKeyMasked).toBe("sk-…4321");
    // v4.3.0: 与模型配置页一致，本机设置页密码框回显 apiKey 供点小眼睛查看及直接覆盖。
    expect(saved.apiKey).toBe("sk-super-secret-987654321");
    expect(saved.baseUrl).toBe("https://api.example.com/v1");

    const kept = await service.updateConfig({ defaultModels: ["my-custom-image-model", "backup-model"] });
    expect(kept.hasApiKey).toBe(true);
    expect(kept.defaultModels).toEqual(["my-custom-image-model", "backup-model"]);
    expect(kept.defaultModel).toBe("my-custom-image-model");
    expect(settings.read().imageGeneration?.defaultModel).toBe("my-custom-image-model");
    expect(settings.read().imageGeneration?.apiKey).toBe("sk-super-secret-987654321");

    const cleared = await service.updateConfig({ clearApiKey: true });
    expect(cleared.hasApiKey).toBe(false);
    expect(settings.read().imageGeneration?.apiKey).toBe("");
  });

  it("gallery delete/clear removes disk files, frees bytes and inspect handles deleted images", async () => {
    const png = await makePng(40, 40);
    const fetchMock = vi.fn(async () =>
      jsonResponse({ data: [{ b64_json: png.toString("base64") }] }),
    );
    const settings = makeSettingService({ enabled: true, apiKey: "sk-gallery-123456789" });
    let seq = 0;
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      idGenerator: () => `gal-${++seq}`,
    });
    disposers.push(() => service.dispose());
    const generated = await service.generate(
      generateParams(
        [{ prompt: "first image", label: "alpha" }, { prompt: "second image" }],
        { projectId: "project-a" },
      ),
    );
    expect(generated.images.every((image) => image.status === "succeeded")).toBe(true);
    const [first, second] = generated.images.map((image) => image.id!);

    const other = await service.generate(
      generateParams([{ prompt: "other project" }], {
        projectId: "project-b",
        workspaceKey: "workspace-b",
      }),
    );
    expect(other.ok).toBe(true);

    // 2 张静态图合成 Contact Sheet
    const inspected = await service.inspectImages({
      sessionId: "session-1",
      workspaceKey: "workspace-key-1",
      workspacePath: "/workspace",
      imageIds: [first!, second!],
    });
    expect(inspected.ok).toBe(true);
    expect(inspected.compositeBase64).toBeTruthy();
    expect(inspected.compositeMimeType).toBe("image/jpeg");
    expect(inspected.compositeWidth).toBe(1024);
    expect(inspected.compositeHeight).toBe(1024);
    expect(inspected.summary).toContain(first!);

    const single = await service.inspectImages({
      sessionId: "session-1",
      workspaceKey: "workspace-key-1",
      workspacePath: "/workspace",
      imageIds: [first!],
    });
    expect(single.ok).toBe(true);
    expect(single.compositeWidth).toBe(40);

    const root = join(dataDir, ".zcode", "v2", "generated-images");
    const originalPath = join(root, "originals", `${first}.png`);
    const thumbPath = join(root, "thumbs", `${first}.webp`);
    const beforeOriginal = await stat(originalPath);
    const beforeThumb = await stat(thumbPath);

    const deleted = await service.deleteImages({ imageIds: [first!] });
    expect(deleted.deletedCount).toBe(1);
    expect(deleted.freedBytes).toBe(beforeOriginal.size + beforeThumb.size);
    await expect(stat(originalPath)).rejects.toThrow();
    await expect(stat(thumbPath)).rejects.toThrow();

    const readDeleted = await service.readImage({ imageId: first!, variant: "original" });
    expect(readDeleted.status).not.toBe("ok");
    expect(readDeleted.errorCode).toBe("image_deleted_from_gallery");

    const inspectDeleted = await service.inspectImages({
      sessionId: "session-1",
      workspaceKey: "workspace-key-1",
      workspacePath: "/workspace",
      imageIds: [first!, second!],
    });
    expect(inspectDeleted.deletedIds).toEqual([first]);
    expect(inspectDeleted.ok).toBe(true);
    expect(inspectDeleted.images[0]?.status).toBe("deleted");
    expect(inspectDeleted.images[0]?.error).toContain("image_deleted_from_gallery");

    const allDeletedInspect = await service.inspectImages({
      sessionId: "session-1",
      workspaceKey: "workspace-key-1",
      workspacePath: "/workspace",
      imageIds: [first!],
    });
    expect(allDeletedInspect.ok).toBe(false);
    expect(allDeletedInspect.errorCode).toBe("image_deleted_from_gallery");

    const cleared = await service.clearProjectImages({ projectId: "project-a" });
    expect(cleared.deletedCount).toBe(1);
    expect(cleared.freedBytes).toBeGreaterThan(0);
    const remaining = await service.listGallery({});
    expect(remaining.total).toBe(1);
    expect(remaining.items[0]?.projectId).toBe("project-b");

    const exported = await service.exportImageToPath({
      imageId: other.images[0]!.id!,
      targetPath: "out/copy.png",
      workspacePath: dataDir,
    });
    expect(exported.ok).toBe(true);
    const exportedBytes = await readFile(join(dataDir, "out", "copy.png"));
    expect(exportedBytes.equals(png)).toBe(true);
  });

  it("parses real image dimensions and frame counts from magic bytes", async () => {
    const png = await makePng(123, 45);
    const info = inspectImageBinary(png);
    expect(info).toMatchObject({ format: "png", width: 123, height: 45, isAnimated: false });
    const gif = makeTestGif(4, 7, 9);
    const gifInfo = inspectImageBinary(gif);
    expect(gifInfo).toMatchObject({
      format: "gif",
      width: 7,
      height: 9,
      isAnimated: true,
      frameCount: 4,
    });
  });

  it("rejects save_to paths escaping the workspace while allowing safe relative targets", async () => {
    const png = await makePng(32, 32);
    const fetchMock = vi.fn(async () =>
      jsonResponse({ data: [{ b64_json: png.toString("base64") }] }),
    );
    const settings = makeSettingService({ enabled: true, apiKey: "sk-save-to-key" });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });
    disposers.push(() => service.dispose());

    const escaped = await service.generate(
      generateParams(
        [{ prompt: "escape", saveTo: "../outside.png" }],
        { workspacePath: join(dataDir, "ws") },
      ),
    );
    // 图片库主落盘成功，越界 save_to 被拒绝写入并返回说明。
    expect(escaped.images[0]?.status).toBe("succeeded");
    expect(escaped.images[0]?.savedWorkspacePath).toBeNull();

    const safe = await service.generate(
      generateParams(
        [{ prompt: "safe", saveTo: "assets/pic.png" }],
        { workspacePath: join(dataDir, "ws") },
      ),
    );
    expect(safe.images[0]?.savedWorkspacePath).toContain(join("assets", "pic.png"));
    const written = await readFile(join(dataDir, "ws", "assets", "pic.png"));
    expect(written.equals(png)).toBe(true);
  });

  it("emits cross-window broadcast messages on generate and delete, with onItemSettled per slot", async () => {
    const png = await makePng(16, 16);
    const fetchMock = vi.fn(async () =>
      jsonResponse({ data: [{ b64_json: png.toString("base64") }] }),
    );
    const messages: Array<{ channel: string }> = [];
    const broadcastService = {
      send: vi.fn(async (msg: { channel: string }) => {
        messages.push(msg);
      }),
    };
    const settings = makeSettingService({ enabled: true, apiKey: "sk-broadcast-key" });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      broadcastService: broadcastService as never,
      idGenerator: (() => {
        let n = 0;
        return () => `bcast-${++n}`;
      })(),
    });
    disposers.push(() => service.dispose());

    const settled: Array<{ index: number; id: string | null }> = [];
    const result = await service.generate(
      generateParams([{ prompt: "one" }, { prompt: "two" }]),
      { onItemSettled: (item, index) => settled.push({ index, id: item.id }) },
    );
    expect(result.ok).toBe(true);
    expect(settled).toHaveLength(2);
    expect(new Set(settled.map((s) => s.index))).toEqual(new Set([0, 1]));
    expect(messages.filter((m) => m.channel === "image-generation:gallery-changed").length).toBeGreaterThanOrEqual(2);

    await service.deleteImages({ imageIds: [result.images[0]!.id!] });
    expect(messages.filter((m) => m.channel === "image-generation:gallery-changed").length).toBeGreaterThanOrEqual(3);
  });

  it("never flattens animated GIF originals and keeps thumb reads safe for GIF", async () => {
    const gif = makeTestGif(5, 20, 10);
    const fetchMock = vi.fn(async () =>
      jsonResponse({ data: [{ b64_json: gif.toString("base64") }] }),
    );
    const settings = makeSettingService({ enabled: true, apiKey: "sk-gif-key" });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });
    disposers.push(() => service.dispose());

    const gen = await service.generate(
      generateParams([{ prompt: "anim", outputFormat: "gif", frameCount: 5, frameDurationMs: 120 }]),
    );
    const id = gen.images[0]!.id!;
    const readOriginal = await service.readImage({ imageId: id, variant: "original" });
    expect(readOriginal.mimeType).toBe("image/gif");
    const bytes = Buffer.from(readOriginal.dataBase64!, "base64");
    expect(bytes.equals(gif)).toBe(true);
    // thumb 读取对 GIF 回退原动图字节，绝不返回静态首帧缩略图。
    const readThumb = await service.readImage({ imageId: id, variant: "thumb" });
    expect(readThumb.mimeType).toBe("image/gif");

    const inspected = await service.inspectImages({
      sessionId: "session-1",
      workspaceKey: "workspace-key-1",
      workspacePath: "/workspace",
      imageIds: [id],
    });
    expect(inspected.ok).toBe(true);
    expect(inspected.summary).toContain("frame_count=5");
  });

  it("defaults to no size in request body, accepts gif default format with default frame params, and ignores legacy defaultSize", async () => {
    const gif = makeTestGif(9, 8, 8);
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.body instanceof FormData) {
        bodies.push({ output_format: String(init.body.get("output_format") ?? "") });
      } else {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      }
      return jsonResponse({ data: [{ b64_json: gif.toString("base64") }] });
    });
    const settings = makeSettingService({
      enabled: true,
      apiKey: "sk-default-gif-key",
      defaultOutputFormat: "gif",
      defaultQuality: "high",
    });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      idGenerator: (() => {
        let seq = 0;
        return () => `default-gif-${++seq}`;
      })(),
    });
    disposers.push(() => service.dispose());

    const result = await service.generate(generateParams([{ prompt: "default gif star" }]));
    expect(result.ok).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.output_format).toBe("gif");
    expect(bodies[0]!.frame_count).toBe(9);
    expect(bodies[0]!.frame_duration_ms).toBe(200);
    expect(bodies[0]!.quality).toBe("high");
    expect("size" in bodies[0]!).toBe(false);

    // 旧客户端传 defaultSize 被忽略不报错、不落盘；默认 GIF + 参考图未显式指定静态格式时前置拒绝。
    const updated = await service.updateConfig({ defaultSize: "4096x4096", defaultQuality: "max" });
    expect(updated.defaultQuality).toBe("max");
    expect("defaultSize" in updated).toBe(false);
    expect("defaultSize" in (settings.read().imageGeneration ?? {})).toBe(false);
    expect(updated.defaultModels).toEqual(["gpt-image-2.6-sunburst"]);

    const refPath = join(dataDir, "ref-for-gif.png");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(refPath, await makePng());
    const editWithDefaultGif = await service.generate(
      generateParams([{ prompt: "edit ref", referenceImage: refPath }]),
    );
    expect(editWithDefaultGif.images[0]?.status).toBe("failed");
    expect(editWithDefaultGif.images[0]?.errorCode).toBe("gif_with_reference_unsupported");
    // 显式指定静态格式则正常走 edits。
    const editStatic = await service.generate(
      generateParams([
        { prompt: "edit ref static", referenceImage: refPath, outputFormat: "png" },
      ]),
    );
    // fetchMock 返回 GIF 字节但本次请求格式为 png（不强制格式比对，非 gif 的 outputFormat 不拦截）
    expect(editStatic.images[0]?.status).toBe("succeeded");
  });

  it("falls back across defaultModels only on model/channel routing errors and records actual model", async () => {
    const png = await makePng(32, 32);
    const triedModels: string[] = [];
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      triedModels.push(body.model);
      if (body.model === "primary-missing") {
        return jsonResponse(
          { error: { code: "model_not_found", message: "no such model" } },
          503,
        );
      }
      if (body.model === "secondary-no-channel") {
        return jsonResponse(
          { error: { code: "no_available_channel", message: "当前模型暂无可用服务" } },
          503,
        );
      }
      return jsonResponse({ data: [{ b64_json: png.toString("base64") }] });
    });
    const settings = makeSettingService({
      enabled: true,
      apiKey: "sk-fallback-key",
      defaultModels: ["primary-missing", "secondary-no-channel", "third-working"],
    });
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      idGenerator: () => "fallback-0001",
    });
    disposers.push(() => service.dispose());

    const result = await service.generate(generateParams([{ prompt: "fallback cat" }]));
    expect(result.ok).toBe(true);
    expect(triedModels).toEqual(["primary-missing", "secondary-no-channel", "third-working"]);
    expect(result.images[0]?.model).toBe("third-working");
    expect(result.images[0]?.fallbackFrom).toEqual(["primary-missing", "secondary-no-channel"]);
    const meta = await service.getImageMeta!(result.images[0]!.id!);
    expect(meta?.model).toBe("third-working");
  });

  it("does NOT fall back on auth, rate-limit, bad-request, timeout, or 200 non-GIF responses", async () => {
    const png = await makePng();
    const nonFallbackStatuses: Array<{ status: number; code?: string }> = [
      { status: 401 },
      { status: 403 },
      { status: 429 },
      { status: 400 },
    ];
    for (const [i, scenario] of nonFallbackStatuses.entries()) {
      const calls: string[] = [];
      const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { model: string };
        calls.push(body.model);
        return jsonResponse(
          {
            error: {
              ...(scenario.code ? { code: scenario.code } : {}),
              message: `http ${scenario.status} failure`,
            },
          },
          scenario.status,
        );
      });
      const settings = makeSettingService({
        enabled: true,
        apiKey: "sk-no-fallback",
        defaultModels: [`model-a-${i}`, `model-b-${i}`],
      });
      const service = createImageGenerationService({
        settingService: settings,
        networkFetch: fetchMock as unknown as typeof fetch,
        resolveDataBaseDir: () => dataDir,
        idGenerator: () => `nf-${i}`,
      });
      disposers.push(() => service.dispose());
      const result = await service.generate(generateParams([{ prompt: "nf" }]));
      expect(result.ok).toBe(false);
      expect(calls).toEqual([`model-a-${i}`]);
    }

    // 200 但返回 PNG 而非请求的 GIF：上游已出图（可能已扣费），绝不换模型重发。
    const gifCalls: string[] = [];
    const gifFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      gifCalls.push(body.model);
      return jsonResponse({ data: [{ b64_json: png.toString("base64") }] });
    });
    const gifService = createImageGenerationService({
      settingService: makeSettingService({
        enabled: true,
        apiKey: "sk-gif-nf",
        defaultModels: ["gif-primary", "gif-secondary"],
      }),
      networkFetch: gifFetch as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      idGenerator: () => "gif-nf",
    });
    disposers.push(() => gifService.dispose());
    const gifResult = await gifService.generate(
      generateParams([{ prompt: "anim", outputFormat: "gif" }]),
    );
    expect(gifResult.ok).toBe(false);
    expect(gifCalls).toEqual(["gif-primary"]);

    // 超时不回退（即便后面还有候选模型）。
    let timeoutCalls = 0;
    const timeoutService = createImageGenerationService({
      settingService: makeSettingService({
        enabled: true,
        apiKey: "sk-to-nf",
        defaultModels: ["slow-primary", "fast-backup"],
      }),
      networkFetch: ((async (_input: unknown, init?: RequestInit) => {
        timeoutCalls += 1;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 60);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(init.signal?.reason ?? new DOMException("aborted", "TimeoutError"));
            },
            { once: true },
          );
        });
        return jsonResponse({ data: [{ b64_json: png.toString("base64") }] });
      }) as unknown as typeof fetch),
      resolveDataBaseDir: () => dataDir,
      timeoutMs: 20,
    });
    disposers.push(() => timeoutService.dispose());
    const timeoutResult = await timeoutService.generate(generateParams([{ prompt: "slow" }]));
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.images[0]?.errorCode).toBe("image_generation_timeout");
    expect(timeoutCalls).toBe(1);
  });

  it("legacy string-only setting.json with defaultSize migrates cleanly to defaultModels and ignores defaultSize", async () => {
    const png = await makePng();
    const fetchMock = vi.fn(async () =>
      jsonResponse({ data: [{ b64_json: png.toString("base64") }] }),
    );
    let stored: Record<string, unknown> = {
      enabled: true,
      baseUrl: "https://legacy.example/v1/",
      apiKey: "sk-legacy-123",
      defaultModel: "legacy-only-model",
      defaultSize: "1024x1536",
      protocolMode: "images-api",
      defaultQuality: "auto",
      defaultOutputFormat: "png",
    };
    const settings = {
      get: vi.fn(async () => ({ imageGeneration: stored }) as unknown as AppSettings),
      update: vi.fn(async (patch: Partial<AppSettings>) => {
        stored = patch.imageGeneration as unknown as Record<string, unknown>;
      }),
    };
    const service = createImageGenerationService({
      settingService: settings,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      idGenerator: () => "legacy-0001",
    });
    disposers.push(() => service.dispose());

    const config = await service.getConfig();
    expect(config.defaultModels).toEqual(["legacy-only-model"]);
    expect(config.defaultModel).toBe("legacy-only-model");
    expect("defaultSize" in config).toBe(false);

    const result = await service.generate(generateParams([{ prompt: "legacy" }]));
    expect(result.ok).toBe(true);
    const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as Record<
      string,
      unknown
    >;
    expect(body.model).toBe("legacy-only-model");
    // 旧配置里的 defaultSize 不再透传给上游（避免与质量档位误搭配）。
    expect("size" in body).toBe(false);

    // testConnection 命中列表中任一默认模型即视为 modelFound。
    const modelsFetch = vi.fn(async () => jsonResponse({ data: [{ id: "second-backup" }] }));
    const multiService = createImageGenerationService({
      settingService: makeSettingService({
        apiKey: "sk-conn-multi",
        defaultModels: ["primary", "second-backup"],
      }),
      networkFetch: modelsFetch as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });
    disposers.push(() => multiService.dispose());
    const conn = await multiService.testConnection({});
    expect(conn.ok).toBe(true);
    expect(conn.modelFound).toBe(true);
    expect(conn.foundModels).toEqual(["second-backup"]);
  });

  it("v4.2.1: protects configured quality unless overrideQuality=true, passes transparent background (non-jpeg), and sends multi-ref image[]", async () => {
    const png = await makePng(32, 32);
    const refA = await makePng(16, 16);
    const refB = await makePng(20, 20);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let idSeq = 0;
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return jsonResponse({ data: [{ b64_json: png.toString("base64") }] });
    });
    const service = createImageGenerationService({
      settingService: makeSettingService({
        enabled: true,
        apiKey: "sk-v421-test",
        defaultQuality: "max",
      }),
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      idGenerator: () => `v421a00${++idSeq}-0000-4000-8000-000000000000`,
    });
    disposers.push(() => service.dispose());

    // 默认画质 max，模型惯性传 high 且未设 overrideQuality → 强制保留 max；同时传 transparentBackground=true → background="transparent"
    const res1 = await service.generate(
      generateParams([
        { prompt: "badge", quality: "high", transparentBackground: true, outputFormat: "png" },
        { prompt: "explicit", quality: "low", overrideQuality: true, transparentBackground: true, outputFormat: "jpeg" },
      ]),
    );
    expect(res1.ok).toBe(true);
    const bodies = calls.map((call) => JSON.parse(String(call.init.body)) as Record<string, unknown>);
    const badgeBody = bodies.find((b) => b.prompt === "badge")!;
    const explicitBody = bodies.find((b) => b.prompt === "explicit")!;
    expect(badgeBody.quality).toBe("max");
    expect(badgeBody.background).toBe("transparent");
    expect(explicitBody.quality).toBe("low");
    expect("background" in explicitBody).toBe(false);

    // 2 张参考图走 /images/edits multipart 的 image[] 字段
    const idA = res1.images[0]!.id!;
    const idB = res1.images[1]!.id!;
    void refA;
    void refB;
    const prevLen = calls.length;
    const resMulti = await service.generate(
      generateParams([{ prompt: "merge two refs", referenceImages: [idA, idB] }]),
    );
    expect(resMulti.ok).toBe(true);
    const multiCall = calls[prevLen]!;
    expect(multiCall.url).toBe("https://api.openai.com/v1/images/edits");
    const form = multiCall.init.body as FormData;
    expect(form.getAll("image[]")).toHaveLength(2);
    expect(form.get("image")).toBeNull();
  });
});
