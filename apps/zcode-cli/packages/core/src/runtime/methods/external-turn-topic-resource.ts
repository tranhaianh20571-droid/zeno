// External Turn 群聊/IM 话题附件宿主桥接：
// 直接复用 Core readTopicResourceFromSession，保持 botGroupSource 授权与托管落盘唯一实现。
import type { ExternalTurnTopicResourceHost, SessionId } from "@zcode/contracts";
import { ReadTopicResourceInputSchema } from "../../tool/topic-resource/contract.js";
import { readTopicResourceFromSession } from "../../tool/topic-resource/reader.js";
import type { ToolExecutionContext } from "../../tool/types.js";
import type { TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

export interface ExternalTurnTopicResourceHostOptions {
  readonly traceContext: TraceContext;
  readonly abortSignal?: AbortSignal;
}

export function createExternalTurnTopicResourceHost(
  runtime: AgentRuntimeInternal,
  options: ExternalTurnTopicResourceHostOptions,
): ExternalTurnTopicResourceHost | undefined {
  if (!runtime.topicResourcePort) return undefined;
  return {
    async read(rawInput, callOptions) {
      if (!runtime.sessionStore) {
        return { ok: false, error: "SessionStorePort is not configured for ReadTopicResource." };
      }
      if (!runtime.topicResourcePort || !runtime.artifactStore) {
        return { ok: false, error: "Topic attachment retrieval is unavailable on this runtime." };
      }
      let parsed;
      try {
        parsed = ReadTopicResourceInputSchema.parse(rawInput);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      try {
        const messages = await runtime.sessionStore.messages({
          sessionID: runtime.sessionId as SessionId,
        });
        const signal = callOptions?.signal ?? options.abortSignal ?? new AbortController().signal;
        const toolContext = {
          sessionId: runtime.sessionId,
          turnId: options.traceContext.turnId ?? "",
          traceId: options.traceContext.traceId,
          toolCallId: callOptions?.toolCallId ?? `zcode_read_topic_resource_${crypto.randomUUID()}`,
          abortSignal: signal,
          traceContext: options.traceContext,
          topicResourcePort: runtime.topicResourcePort,
          artifactStore: runtime.artifactStore,
          sessionStore: runtime.sessionStore,
        } as unknown as ToolExecutionContext;
        const data = await readTopicResourceFromSession(messages, parsed, toolContext);
        return { ok: true, data };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
