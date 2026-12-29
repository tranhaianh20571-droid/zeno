import { describe, expect, it, vi } from "vitest";
import { generateCuaModel } from "../src/runtime/methods/cua-model.js";

function fakeRuntime(options: {
  generateText: ReturnType<typeof vi.fn>;
  streamText?: ReturnType<typeof vi.fn>;
  supportsJsonSchemaOutput: boolean;
}) {
  const baseModel = {
    providerId: "provider-1",
    modelId: "model-1",
    properties: { supportsJsonSchemaOutput: options.supportsJsonSchemaOutput },
    optionSpecs: {
      reasoningLevel: { values: ["disabled", "low"] },
      maxOutputTokens: { max: 8_192 },
    },
    options: {},
    bind: vi.fn((bound?: { reasoningLevel?: string; maxOutputTokens?: number }) => ({
      ...baseModel,
      options: { ...(bound ?? {}) },
      generateText: options.generateText,
      ...(options.streamText ? { streamText: options.streamText } : {}),
    })),
    generateText: options.generateText,
    ...(options.streamText ? { streamText: options.streamText } : {}),
  };
  return {
    modelFactory: () => baseModel,
    config: { taskType: "interactive" },
    rootTraceContext: { traceId: "trace-cua" },
  } as never;
}

const baseInput = {
  selection: {
    providerId: "provider-1",
    modelId: "model-1",
    options: { reasoningLevel: "disabled" },
  },
  messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "observe" }] }],
  maxOutputTokens: 6144,
  purpose: "reflect" as const,
};

describe("CLI generateCuaModel 结构化输出能力降级", () => {
  it("模型不支持 structured output 时 json_object 不传 responseJsonSchema，依赖文本 JSON 约束", async () => {
    const generateText = vi.fn(async () => ({
      text: '{"task_completed":true,"should_continue":false,"next_action_plan":"done"}',
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 5 },
    }));
    const runtime = fakeRuntime({ generateText, supportsJsonSchemaOutput: false });
    const result = await generateCuaModel.call(runtime, {
      ...baseInput,
      responseFormat: "json_object",
    });
    expect(result.text).toContain("task_completed");
    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        options: { maxOutputTokens: 6144, reasoningLevel: "disabled" },
      }),
    );
    const request = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(request).not.toHaveProperty("responseJsonSchema");
  });

  it("模型声明支持 structured output 时 json_object 仍传 responseJsonSchema", async () => {
    const generateText = vi.fn(async () => ({
      text: '{"task_completed":false,"should_continue":true,"next_action_plan":"next"}',
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 5 },
    }));
    const runtime = fakeRuntime({ generateText, supportsJsonSchemaOutput: true });
    await generateCuaModel.call(runtime, {
      ...baseInput,
      responseFormat: "json_object",
    });
    const request = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(request.responseJsonSchema).toEqual({ type: "object" });
  });

  it("stream=true 且携带 tools 时走 streamText 并汇聚 toolCalls/usage，同时省略 responseJsonSchema", async () => {
    const generateText = vi.fn();
    const streamText = vi.fn(async function* () {
      yield { type: "text_delta", text: "" };
      yield {
        type: "tool_call",
        toolCall: { id: "tc_1", name: "run_steps", input: { steps: [{ kind: "open_url", url: "https://www.bilibili.com" }] } },
      };
      yield {
        type: "finish",
        finishReason: "tool-calls",
        usage: { inputTokens: 120, cacheReadTokens: 80, outputTokens: 20 },
      };
    });
    const runtime = fakeRuntime({ generateText, streamText, supportsJsonSchemaOutput: true });
    const result = await generateCuaModel.call(runtime, {
      ...baseInput,
      purpose: "fast",
      stream: true,
      responseFormat: "json_object",
      toolChoice: "required",
      tools: [
        {
          name: "run_steps",
          description: "Run desktop steps",
          inputSchema: { type: "object", properties: { steps: { type: "array" } } },
        },
      ],
    });
    expect(generateText).not.toHaveBeenCalled();
    expect(streamText).toHaveBeenCalledTimes(1);
    const req = streamText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(req.toolChoice).toBe("required");
    expect(req).not.toHaveProperty("responseJsonSchema");
    expect(result.toolCalls).toEqual([
      {
        id: "tc_1",
        name: "run_steps",
        input: { steps: [{ kind: "open_url", url: "https://www.bilibili.com" }] },
      },
    ]);
    expect(result.usage).toEqual({ promptTokens: 120, cachedTokens: 80, completionTokens: 20 });
  });
});
