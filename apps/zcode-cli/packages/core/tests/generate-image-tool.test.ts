import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ImageGenerateResult } from "@zcode/shared";
import {
  formatGenerateImageModelContent,
  GenerateImageInputSchema,
  generateImageToolEntry,
} from "../src/tool/handlers/generate-image.js";
import { createImageGenerationDisplay } from "../src/tool/executor/image-generation-display.js";
import { createToolResultDisplay } from "../src/tool/executor/result-display.js";
import { evaluateExternalPermission } from "../src/runtime/helpers/external-permission.js";
import {
  PermissionService,
} from "../src/permission/service.js";

const workspace = mkdtempSync(join(tmpdir(), "zcode-gen-image-test-"));

describe("GenerateImage", () => {
  it("keeps model content as compact append-only JSON without image bytes", () => {
    const result: ImageGenerateResult = {
      ok: true,
      images: [
        {
          id: "img_1234abcd",
          status: "succeeded",
          label: "cover",
          format: "png",
          mimeType: "image/png",
          width: 1024,
          height: 1024,
          bytes: 1234,
          prompt: "A red cube",
          revisedPrompt: "A detailed red cube",
        },
      ],
    };
    const content = formatGenerateImageModelContent(result);
    expect(typeof content).toBe("string");
    expect(content).toContain("img_1234abcd");
    expect(content).toContain("displayedInline");
    expect(content).not.toContain("data:image");
    expect(content).not.toContain("b64_json");
    expect(content.length).toBeLessThan(2_000);
  });

  it("exposes full metadata on the UI-only image_gallery display without putting base64 in modelContent", () => {
    const output: ImageGenerateResult = {
      ok: true,
      images: [
        {
          id: "img_1",
          status: "succeeded",
          format: "gif",
          mimeType: "image/gif",
          isAnimated: true,
          frameCount: 8,
          frameDurationMs: 150,
          width: 512,
          height: 512,
          prompt: "spinning icon",
        },
      ],
    };
    const display = createToolResultDisplay("GenerateImage", output);
    expect(display).toMatchObject({
      kind: "image_gallery",
      tool: "generate",
      ok: true,
      total: 1,
      images: [{ slot: 0, id: "img_1", format: "gif", isAnimated: true, frameCount: 8 }],
    });
    const modelContent = formatGenerateImageModelContent(output) as string;
    expect(modelContent).not.toContain("image_gallery");
    expect(modelContent).not.toContain("base64");
    expect(createImageGenerationDisplay("bad") ?? undefined).toBeUndefined();
  });

  it("validates one to four requests and exposes the native tool contract", () => {
    expect(GenerateImageInputSchema.safeParse({ requests: [{ prompt: "one" }] }).success).toBe(true);
    expect(GenerateImageInputSchema.safeParse({ requests: [] }).success).toBe(false);
    expect(
      GenerateImageInputSchema.safeParse({
        requests: Array.from({ length: 5 }, () => ({ prompt: "x" })),
      }).success,
    ).toBe(false);
    expect(generateImageToolEntry.metadata.name).toBe("GenerateImage");
    expect(generateImageToolEntry.metadata.needsApproval).toBe(false);
    expect(generateImageToolEntry.permission?.sideEffectScope).toBe("network");
    // 验收修订（Spec §2.8）：字段名与顺序保持不变；文案明确 size 为期望值、默认格式可为 GIF。
    const props = (generateImageToolEntry.inputSchema as { properties: Record<string, { items: { properties: Record<string, { description?: string }> } }> })
      .properties.requests.items.properties;
    expect(Object.keys(props)).toEqual([
      "prompt",
      "label",
      "size",
      "aspect_ratio",
      "output_format",
      "frame_count",
      "frame_duration_ms",
      "quality",
      "override_quality",
      "transparent_background",
      "purpose",
      "complexity",
      "reference_image",
      "reference_images",
      "save_to",
    ]);
    expect(props.size?.description).toContain("Requested output size hint");
    expect(props.size?.description).not.toContain("4K (up to 4096x4096)");
    expect(props.output_format?.description).toContain("configured default");
    expect(props.quality?.description).toContain("gpt-image-2.6-sunburst");
  });

  it("carries model fallback info in display and model text while preserving actual dimensions", () => {
    const result: ImageGenerateResult = {
      ok: true,
      images: [
        {
          id: "img_fb",
          status: "succeeded",
          format: "png",
          mimeType: "image/png",
          width: 1254,
          height: 1254,
          prompt: "cat",
          model: "backup-model",
          fallbackFrom: ["primary-missing"],
        },
      ],
    };
    const modelContent = String(formatGenerateImageModelContent(result));
    expect(modelContent).toContain("1254x1254");
    expect(modelContent).toContain("backup-model");
    expect(modelContent).toContain("primary-missing");
    const display = createToolResultDisplay("GenerateImage", result) as { images: Array<{ model?: string | null; fallbackFrom?: string[] }> };
    expect(display.images[0]?.model).toBe("backup-model");
    expect(display.images[0]?.fallbackFrom).toEqual(["primary-missing"]);
  });

  it("invokes the imageGenerationPort with normalized requests and emits cumulative imageSlots progress", async () => {
    const emitted: Array<{ imageSlots?: Array<{ slot: number; id: string | null }> }> = [];
    const port = {
      generate: vi.fn(
        async (_input: unknown, options?: { onItemSettled?: (item: ImageGenerateResult["images"][number], index: number) => void }) => {
          // 模拟第 2 张先完成：进度槽位必须带原 slot 索引。
          options?.onItemSettled?.({ id: "img_b", status: "succeeded", prompt: "second" }, 1);
          options?.onItemSettled?.({ id: "img_a", status: "succeeded", prompt: "first" }, 0);
          return {
            ok: true,
            images: [
              { id: "img_a", status: "succeeded", prompt: "first" },
              { id: "img_b", status: "succeeded", prompt: "second" },
            ],
          } satisfies ImageGenerateResult;
        },
      ),
      inspect: vi.fn(),
    };
    const result = await generateImageToolEntry.handler(
      { requests: [{ prompt: "first", aspect_ratio: "16:9" }, { prompt: "second", output_format: "gif", frame_count: 4 }] },
      {
        sessionId: "sess-1",
        turnId: "turn-1",
        traceId: "trace-1",
        toolCallId: "tc-1",
        abortSignal: new AbortController().signal,
        workingDirectory: workspace,
        workspaceRoot: workspace,
        imageGenerationPort: port,
        emitEvent: async (event) => {
          emitted.push((event.payload as { imageSlots?: Array<{ slot: number; id: string | null }> }));
        },
      } as never,
    );
    expect(result).toMatchObject({ ok: true });
    expect(port.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-1",
        requests: [
          expect.objectContaining({ prompt: "first", aspectRatio: "16:9" }),
          expect.objectContaining({ prompt: "second", outputFormat: "gif", frameCount: 4 }),
        ],
      }),
      expect.anything(),
    );
    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.imageSlots?.map((item) => `${item.slot}:${item.id}`)).toEqual(["0:img_a", "1:img_b"]);
  });

  it("allows gallery-only generation without approval and hard-denies save_to in Intent mode", () => {
    const service = new PermissionService();
    const cap = generateImageToolEntry.permission;
    const intentAllow = service.checkPermission(
      { toolName: "GenerateImage", mode: "build", governanceMode: "intent", input: { requests: [{ prompt: "cat" }] } },
      { permission: cap, needsApproval: false, readOnly: false, destructive: false, riskLevel: "low", sideEffectScope: "network" },
    );
    expect(intentAllow).toMatchObject({ allowed: true, decision: "allow", ruleId: "mode.intent.imageGeneration" });

    const intentDeny = service.checkPermission(
      { toolName: "GenerateImage", mode: "build", governanceMode: "intent", input: { requests: [{ prompt: "cat", save_to: "out/cat.png" }] } },
      { permission: cap, needsApproval: false, readOnly: false, destructive: false, riskLevel: "low", sideEffectScope: "network" },
    );
    expect(intentDeny).toMatchObject({ allowed: false, decision: "deny", ruleId: "mode.intent.workspaceBinaryWriteDisallowed" });

    const nativeAllow = service.checkPermission(
      { toolName: "GenerateImage", mode: "build", governanceMode: "native", input: { requests: [{ prompt: "cat" }] } },
      { permission: cap, needsApproval: false, readOnly: false, destructive: false, riskLevel: "low", sideEffectScope: "network" },
    );
    expect(nativeAllow).toMatchObject({ allowed: true, ruleId: "tool.imageGeneration.preapproved" });

    const extAllow = evaluateExternalPermission({
      mode: "intent",
      governanceMode: "intent",
      toolName: "GenerateImage",
      input: { requests: [{ prompt: "cat" }] },
      kind: "other",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(extAllow).toMatchObject({ outcome: "allow", ruleId: "mode.intent.imageGeneration" });

    const extDeny = evaluateExternalPermission({
      mode: "intent",
      governanceMode: "intent",
      toolName: "GenerateImage",
      input: { requests: [{ prompt: "cat", save_to: "out/cat.png" }] },
      kind: "other",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(extDeny).toMatchObject({
      outcome: "deny",
      ruleId: "mode.intent.workspaceBinaryWriteDisallowed",
    });

    const extSaveAllowedInNative = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "native",
      toolName: "GenerateImage",
      input: { requests: [{ prompt: "cat", save_to: "out/cat.png" }] },
      kind: "other",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(extSaveAllowedInNative).toMatchObject({
      outcome: "ask",
      ruleId: "tool.imageGeneration.saveToWorkspace",
    });
  });
});

