import { describe, expect, it, vi } from "vitest";
import {
  InspectGeneratedImageInputSchema,
  formatInspectGeneratedImageModelContent,
  inspectGeneratedImageToolEntry,
} from "../src/tool/handlers/inspect-generated-image.js";
import { createToolResultDisplay } from "../src/tool/executor/result-display.js";
import type { ImageInspectResult } from "@zcode/shared";

function makeResult(overrides: Partial<ImageInspectResult> = {}): ImageInspectResult {
  return {
    ok: true,
    images: [{ id: "img_1", status: "inspected", prompt: "cube" }],
    deletedIds: [],
    compositeBase64: "aGVsbG8=",
    compositeMimeType: "image/jpeg",
    compositeWidth: 1024,
    compositeHeight: 1024,
    summary: "Inspected 1 image",
    ...overrides,
  };
}

function makeContext(supportsImage: boolean, port: unknown) {
  return {
    sessionId: "sess-1",
    turnId: "turn-1",
    traceId: "trace-1",
    toolCallId: "tc-inspect-1",
    abortSignal: new AbortController().signal,
    workingDirectory: "/workspace",
    workspaceRoot: "/workspace",
    imageGenerationPort: port,
    model: { properties: { inputFormat: { supportsImage } } },
  } as never;
}

describe("InspectGeneratedImage", () => {
  it("declares read-only zero-approval contract and validates 1-4 image ids", () => {
    expect(inspectGeneratedImageToolEntry.metadata.readOnly).toBe(true);
    expect(inspectGeneratedImageToolEntry.metadata.needsApproval).toBe(false);
    expect(inspectGeneratedImageToolEntry.permission?.sideEffectScope).toBe("none");
    expect(InspectGeneratedImageInputSchema.safeParse({ image_ids: [] }).success).toBe(false);
    expect(InspectGeneratedImageInputSchema.safeParse({ image_ids: ["a", "b", "c", "d"] }).success).toBe(true);
    expect(InspectGeneratedImageInputSchema.safeParse({ image_ids: ["a", "b", "c", "d", "e"] }).success).toBe(false);
  });

  it("returns a single composite image block for visual models and pure text for text-only models", async () => {
    const port = { generate: vi.fn(), inspect: vi.fn(async () => makeResult()) };
    const visualOut = await inspectGeneratedImageToolEntry.handler(
      { image_ids: ["img_1"], max_edge: 800 },
      makeContext(true, port),
    );
    expect(visualOut).toMatchObject({ ok: true, compositeBase64: "aGVsbG8=" });
    expect(port.inspect).toHaveBeenCalledWith(
      expect.objectContaining({ imageIds: ["img_1"], maxEdge: 800 }),
      expect.anything(),
    );
    const visualContent = formatInspectGeneratedImageModelContent(visualOut);
    expect(Array.isArray(visualContent)).toBe(true);
    expect((visualContent as Array<{ type: string }>).map((b) => b.type)).toEqual(["text", "image"]);

    const textOut = await inspectGeneratedImageToolEntry.handler(
      { image_ids: ["img_1"] },
      makeContext(false, port),
    );
    expect((textOut as ImageInspectResult).compositeBase64).toBeUndefined();
    expect((textOut as ImageInspectResult).summary).toContain("does not accept image input");
    expect(typeof formatInspectGeneratedImageModelContent(textOut)).toBe("string");
  });

  it("surfaces deleted image info without rewriting history and exposes metadata-only UI display", async () => {
    const deletedResult = makeResult({
      ok: false,
      deletedIds: ["img_gone"],
      images: [{ id: "img_gone", status: "deleted", prompt: "old" }],
      compositeBase64: null,
      compositeMimeType: null,
      error: "image_deleted_from_gallery",
      errorCode: "image_deleted_from_gallery",
    });
    const port = { generate: vi.fn(), inspect: vi.fn(async () => deletedResult) };
    const out = (await inspectGeneratedImageToolEntry.handler(
      { image_ids: ["img_gone"] },
      makeContext(true, port),
    )) as ImageInspectResult;
    expect(out.deletedIds).toEqual(["img_gone"]);
    expect(typeof formatInspectGeneratedImageModelContent(out)).toBe("string");
    expect(createToolResultDisplay("InspectGeneratedImage", out)).toMatchObject({
      kind: "image_gallery",
      tool: "inspect",
      ok: false,
    });
  });
});
