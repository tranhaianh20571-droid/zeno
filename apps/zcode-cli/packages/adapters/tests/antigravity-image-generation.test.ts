import { describe, expect, it, vi } from "vitest";
import { ZCODE_HOST_IMAGE_GEN_TOOL_NAMES, ZCODE_HOST_SAFE_TOOL_NAMES } from "../src/antigravity/zcode-host-mcp-server.js";
import { buildZcodeHostImageGenTools } from "../src/antigravity/zcode-host-image-gen-tools.js";
import { isZcodeHostImmediateAcpAllow } from "../src/antigravity/zcode-host-permission-policy.js";
import { buildAntigravitySystemPromptAppend } from "../src/antigravity/system-prompt-append.js";

describe("Antigravity image generation bridge", () => {
  it("registers image tools in the safe zcode-host set", () => {
    expect(ZCODE_HOST_IMAGE_GEN_TOOL_NAMES).toEqual([
      "zcode_generate_image",
      "zcode_inspect_generated_image",
    ]);
    expect(ZCODE_HOST_SAFE_TOOL_NAMES).toEqual(expect.arrayContaining(ZCODE_HOST_IMAGE_GEN_TOOL_NAMES));
  });

  it("keeps the image guidance in the static system prompt append", async () => {
    const prompt = await buildAntigravitySystemPromptAppend({
      env: {},
      instructionFiles: [],
      platform: "win32",
      workingDirectory: "C:/workspace/project",
      workspaceRoot: "C:/workspace/project",
      governanceMode: "native",
      collaborationMode: "guarded",
    });
    expect(prompt).toContain("GenerateImage");
    expect(prompt).toContain("GIF");
    expect(prompt).toContain("displayed inline");
    expect(prompt).toContain("`size` is a requested hint");
  });

  it("exposes size-hint and default-format guidance on zcode_generate_image without changing schema keys", () => {
    const tools = buildZcodeHostImageGenTools({
      imageGenerationPort: { generate: vi.fn(), inspect: vi.fn() },
      sessionId: "sess-agy",
      governanceMode: "native",
    } as never);
    const genTool = tools.find((tool) => tool.name === "zcode_generate_image")!;
    expect(genTool.description).toContain("user's configured default format");
    expect(genTool.description).toContain("`size` is a requested hint only");
    const itemProps = Object.keys(
      (genTool.inputSchema as { properties: { requests: { items: { properties: Record<string, unknown> } } } })
        .properties.requests.items.properties,
    );
    expect(itemProps).toEqual([
      "aspect_ratio",
      "complexity",
      "frame_count",
      "frame_duration_ms",
      "label",
      "output_format",
      "override_quality",
      "prompt",
      "purpose",
      "quality",
      "reference_image",
      "reference_images",
      "save_to",
      "size",
      "transparent_background",
    ]);
  });

  it("bridges zcode_generate_image to the imageGenerationPort with zero image blocks in model text", async () => {
    const port = {
      generate: vi.fn(async () => ({
        ok: true,
        images: [
          { id: "img_agy_1", status: "succeeded", format: "gif", isAnimated: true, frameCount: 6, prompt: "pulse" },
        ],
      })),
      inspect: vi.fn(async () => ({
        ok: true,
        images: [{ id: "img_agy_1", status: "inspected" }],
        deletedIds: [],
        compositeBase64: "aGVsbG8=",
        compositeMimeType: "image/jpeg",
        summary: "Inspected 1 image",
      })),
    };
    const tools = buildZcodeHostImageGenTools({
      imageGenerationPort: port,
      sessionId: "sess-agy",
      governanceMode: "native",
    } as never);
    const genTool = tools.find((tool) => tool.name === "zcode_generate_image")!;
    const inspectTool = tools.find((tool) => tool.name === "zcode_inspect_generated_image")!;

    const genOut = await genTool.execute({
      requests: [{ prompt: "pulse", output_format: "gif", frame_count: 6 }],
    });
    expect(genOut.isError).toBeFalsy();
    expect(genOut.images).toBeUndefined();
    expect(genOut.text).toContain("img_agy_1");
    expect(port.generate).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "sess-agy", requests: [{ prompt: "pulse", outputFormat: "gif", frameCount: 6 }] }),
    );
    const verifiedGen = { isZcodeHostRequest: true, verified: true, safe: true, toolName: "zcode_generate_image", source: "direct" as const };
    expect(isZcodeHostImmediateAcpAllow(verifiedGen, ["zcode_generate_image"])).toBe(true);
    expect(isZcodeHostImmediateAcpAllow({ ...verifiedGen, verified: false }, ["zcode_generate_image"])).toBe(false);

    const inspectOut = await inspectTool.execute({ image_ids: ["img_agy_1"] });
    expect(inspectOut.images).toHaveLength(1);

    const intentTools = buildZcodeHostImageGenTools({
      imageGenerationPort: port,
      sessionId: "sess-agy",
      governanceMode: "intent",
    } as never);
    const denied = await intentTools[0]!.execute({
      requests: [{ prompt: "pulse", save_to: "out/pulse.png" }],
    });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("Intent mode");
  });
});
