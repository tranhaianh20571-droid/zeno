// CLI 侧 CuaModelPort 实现（Host TS 快慢脑经 interaction/cuaModel 调到这里）：
// 复用 adapters/src/model 的 AI SDK 适配器、provider 凭据/OAuth、cacheControl 断点、thinking 映射、
// 媒体预算、重试与代理；API Key 绝不返回 Host 或落日志。
import { readFile } from "node:fs/promises";
import type { ModelToolChoice } from "@zcode/contracts";
import type {
  ModelInputMessage,
  ModelMessageContentBlock,
  ModelSelection,
  ModelToolCall,
  ModelToolContract,
  TraceContext,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { createRuntimeModel } from "./runtime-model.js";
import { createChildTraceContext } from "../deps.js";

export interface CuaModelInputPart {
  type: "text" | "image";
  text?: string;
  mediaType?: string;
  dataBase64?: string;
  artifactId?: string;
  path?: string;
}

export interface CuaModelInputMessage {
  role: "user" | "assistant" | "system";
  content: CuaModelInputPart[];
}

export interface CuaModelInputTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface CuaModelOutputToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface GenerateCuaModelInput {
  selection: ModelSelection;
  system?: string;
  messages: CuaModelInputMessage[];
  tools?: CuaModelInputTool[];
  toolChoice?: ModelToolChoice;
  stream?: boolean;
  maxOutputTokens: number;
  temperature?: number;
  responseFormat?: "text" | "json_object";
  purpose?: "fast" | "reflect";
}

export interface GenerateCuaModelResult {
  text: string;
  toolCalls?: CuaModelOutputToolCall[];
  finishReason: string;
  usage: {
    promptTokens: number;
    cachedTokens?: number;
    completionTokens: number;
  };
}

export class CuaModelTemperatureRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CuaModelTemperatureRejectedError";
  }
}

async function readImageDataUrl(part: CuaModelInputPart): Promise<string | undefined> {
  const mediaType = part.mediaType ?? "image/png";
  if (part.dataBase64) return `data:${mediaType};base64,${part.dataBase64}`;
  if (part.path) {
    try {
      const buffer = await readFile(part.path);
      return `data:${mediaType};base64,${buffer.toString("base64")}`;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** 严格消息规范化：system 单份置顶；user/assistant 保持顺序；图片走 dataUrl（媒体预算由适配器统一执行）。 */
export async function buildCuaModelMessages(
  input: Pick<GenerateCuaModelInput, "system" | "messages">,
): Promise<ModelInputMessage[]> {
  const messages: ModelInputMessage[] = [];
  if (input.system) {
    messages.push({ role: "system", content: input.system, cacheControl: { type: "ephemeral" } });
  }
  for (const message of input.messages) {
    if (message.role === "system") {
      messages.push({ role: "system", content: message.content.map((part) => part.text ?? "").join("\n") });
      continue;
    }
    const blocks: ModelMessageContentBlock[] = [];
    for (const part of message.content) {
      if (part.type === "text") {
        if (part.text) blocks.push({ type: "text", text: part.text });
      } else {
        const dataUrl = await readImageDataUrl(part);
        if (dataUrl && part.mediaType) {
          blocks.push({ type: "image", mediaType: part.mediaType, dataUrl });
        }
      }
    }
    if (blocks.length === 0) blocks.push({ type: "text", text: "" });
    messages.push({ role: message.role, content: blocks });
  }
  // 缓存断点：最后一条 user 消息附 ephemeral cacheControl（tools → system → messages 层级由适配器注入）。
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === "user") {
      messages[index] = { ...messages[index]!, cacheControl: { type: "ephemeral" } };
      break;
    }
  }
  return messages;
}

export async function generateCuaModel(
  this: AgentRuntimeInternal,
  input: GenerateCuaModelInput,
  options?: { abortSignal?: AbortSignal; traceContext?: TraceContext },
): Promise<GenerateCuaModelResult> {
  const baseModel = createRuntimeModel(this, { selection: input.selection, scope: "workspace" });
  const reasoningLevels = baseModel.optionSpecs.reasoningLevel.values;
  // 快慢脑默认同 effort（云端保前缀缓存）：fast/reflect 都用最低公开档位；本地端点差异由 Host 策略决定后
  // 经 reasoningLevel 档位表达（当前协议统一最低档，不破缓存）。
  const reasoningLevel = reasoningLevels[0];
  // 根因（2026-12-28）：reflect 的 responseFormat="json_object" 此前无条件映射为 responseJsonSchema，
  // 而自定义 OpenAI 兼容模型（如 new-provider-2/gpt-6.2-sol）properties.supportsJsonSchemaOutput=false，
  // 适配器直接抛 "Model does not support structured output"，导致每次 System 2 反思都失败。
  // 修复：仅模型声明支持结构化输出时传 responseJsonSchema；否则依靠 system prompt 的
  // "strict JSON only" 约束 + brain 侧宽松 JSON 提取（parseReflectDecision/extractJsonObject）。
  const useJsonSchemaOutput =
    input.responseFormat === "json_object" && baseModel.properties.supportsJsonSchemaOutput === true;
  const maxOutputTokens = Math.min(
    Math.max(1, input.maxOutputTokens),
    baseModel.optionSpecs.maxOutputTokens.max,
  );
  const model = baseModel.bind({
    maxOutputTokens,
    ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
  });
  const messages = await buildCuaModelMessages(input);
  const tools: ModelToolContract[] | undefined =
    input.tools && input.tools.length > 0
      ? input.tools.map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema,
        }))
      : undefined;
  const traceContext = options?.traceContext ?? this.rootTraceContext;
  const modelTraceContext = createChildTraceContext(traceContext, {
    attributes: {
      model: `${model.providerId}/${model.modelId}`,
      querySource: `cua_${input.purpose ?? "fast"}`,
    },
  });
  void modelTraceContext;
  const requestPayload = {
    messages,
    ...(tools ? { tools } : {}),
    ...(tools && input.toolChoice ? { toolChoice: input.toolChoice } : {}),
    abortSignal: options?.abortSignal ?? AbortSignal.timeout(120_000),
    // 有原生 tools 时不再同时强制 responseJsonSchema，避免部分 OpenAI 兼容网关冲突或拒收。
    ...(!tools && useJsonSchemaOutput ? { responseJsonSchema: { type: "object" } } : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    options: {
      maxOutputTokens,
      ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
    },
  };
  try {
    if (input.stream === true) {
      // fast 阶段按 policy.stream 真正走 streamText，降低首字节等待并收集完整 text + toolCalls。
      let text = "";
      let finishReason = "stop";
      const toolCalls: CuaModelOutputToolCall[] = [];
      let promptTokens = 0;
      let cachedTokens: number | undefined;
      let completionTokens = 0;
      for await (const event of model.streamText(requestPayload)) {
        if (event.type === "text_delta") {
          text += event.text;
        } else if (event.type === "tool_call") {
          const call: ModelToolCall = event.toolCall;
          toolCalls.push({ id: call.id, name: call.name, input: call.input });
        } else if (event.type === "finish") {
          finishReason = event.finishReason ?? "stop";
          const usage = event.usage ?? {};
          promptTokens =
            usage.inputTokens ?? (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
          cachedTokens = usage.cacheReadTokens;
          completionTokens = usage.outputTokens ?? 0;
        } else if (event.type === "error") {
          throw event.error instanceof Error ? event.error : new Error(String(event.error));
        }
      }
      return {
        text,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        finishReason,
        usage: {
          promptTokens,
          ...(cachedTokens !== undefined ? { cachedTokens } : {}),
          completionTokens,
        },
      };
    }
    const result = await model.generateText(requestPayload);
    const usage = result.usage ?? {};
    const promptTokens =
      usage.inputTokens ?? (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    const cachedTokens = usage.cacheReadTokens;
    const toolCalls: CuaModelOutputToolCall[] = (result.toolCalls ?? []).map((call) => ({
      id: call.id,
      name: call.name,
      input: call.input,
    }));
    return {
      text: result.text ?? "",
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      finishReason: result.finishReason ?? "stop",
      usage: {
        promptTokens,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
        completionTokens: usage.outputTokens ?? 0,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/temperature/iu.test(message) && /(unsupported|not supported|invalid|not allowed)/iu.test(message)) {
      throw new CuaModelTemperatureRejectedError(message);
    }
    throw error;
  }
}
