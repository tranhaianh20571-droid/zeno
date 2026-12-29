// v4 ToolCallRow → 旧 ToolCallBlocks 输入形态（TaskChatToolCallTreeNode）适配。
// 纯函数：ToolCallBlock 及其 renderers（execute/read/edit/...）吃的是旧 ZCode Agent 的
// TaskChatToolCall 形态；v4 row 自包含，字段一一映射即可，不需要看别的行。
import { buildZCodeStreamingToolInputPreview } from "@zcode/shared";
import type { ToolCallRow } from "@zcode/shared/zcode-protocol-v4";
import type { TaskChatToolCallTreeNode } from "@/lib/toolCallTree.js";
import { normalizeWrappedErrorText } from "@/lib/toolError.js";

// v4 status → 旧 ChatToolCall.status（mapToolStatus 的输入词表：
// pending/in_progress/completed/failed/stopped）。
// pendingApproval 视为 pending：审批中输入已定，展示为待执行。
const STATUS_MAP: Record<ToolCallRow["status"], string> = {
  inputStreaming: "pending",
  pendingApproval: "pending",
  running: "in_progress",
  success: "completed",
  error: "failed",
  cancelled: "stopped",
};

interface ResolvedToolInputPreview {
  input: unknown;
  inputPreviewComplete?: boolean;
  streamingRawInputLength?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEmptyPlainRecord(value: unknown): boolean {
  return isPlainRecord(value) && Object.keys(value).length === 0;
}

/**
 * Antigravity zcode-host 延迟工具网关（zcode_tool_search / zcode_call_tool）向原生规范工具名的唯一映射表。
 * 修复原因：SQLite 历史与协议事件需保留原始 mcp__zcode-host__zcode_call_tool（供插件跳过记忆与历史兼容），
 * 若 UI 不在单一 V4 投影边界解包，20 个延迟能力会全部退化为通用 MCP 插头 JSON 卡，且丢失定时任务轮尾卡与会话卡。
 */
const ZCODE_DEFERRED_TOOL_TO_NATIVE_NAME: Readonly<Record<string, string>> = {
  zcode_search_plugins: "SearchPlugins",
  zcode_suggest_plugin_install: "SuggestPluginInstall",
  zcode_cron_list: "CronList",
  zcode_cron_create: "CronCreate",
  zcode_cron_update: "CronUpdate",
  zcode_cron_delete: "CronDelete",
  zcode_cron_pause_self: "CronPauseSelf",
  zcode_session_list: "ListSessions",
  zcode_session_read: "ReadSession",
  zcode_session_create: "CreateSession",
  zcode_session_fork: "ForkSession",
  zcode_session_send: "SendToSession",
  zcode_session_wait: "WaitSessions",
  zcode_session_interrupt: "InterruptSession",
  zcode_session_rename: "RenameSession",
  zcode_project_list: "ListProjects",
  zcode_session_open: "OpenSession",
  zcode_session_archive: "SetSessionArchived",
  zcode_session_pin: "SetSessionPinned",
  zcode_read_topic_resource: "ReadTopicResource",
};

function extractZcodeHostShortToolName(toolName: string): string | null {
  const normalized = toolName.trim().toLowerCase().replace(/-/gu, "_");
  if (normalized.startsWith("mcp__zcode_host__")) {
    return normalized.slice("mcp__zcode_host__".length) || null;
  }
  if (normalized.startsWith("mcp_zcode_host_")) {
    return normalized.slice("mcp_zcode_host_".length) || null;
  }
  if (normalized === "zcode_tool_search" || normalized === "zcode_call_tool") {
    return normalized;
  }
  return null;
}

function unwrapMcpTextContentOutput(outputText: string | undefined): string | undefined {
  if (!outputText) return outputText;
  const trimmed = outputText.trim();
  if (!trimmed.startsWith("{")) return outputText;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isPlainRecord(parsed) || !Array.isArray(parsed.content) || parsed.content.length === 0) {
      return outputText;
    }
    const texts: string[] = [];
    for (const block of parsed.content) {
      if (!isPlainRecord(block) || block.type !== "text" || typeof block.text !== "string") {
        return outputText;
      }
      texts.push(block.text);
    }
    return texts.join("\n");
  } catch {
    return outputText;
  }
}

function resolveZcodeDeferredToolProjection(
  rowToolName: string,
  input: unknown,
): { readonly unwrapped: boolean; readonly toolName: string; readonly input: unknown } {
  const shortName = extractZcodeHostShortToolName(rowToolName);
  if (!shortName) {
    return { unwrapped: false, toolName: rowToolName, input };
  }
  if (shortName === "zcode_tool_search") {
    return { unwrapped: true, toolName: "ToolSearch", input };
  }
  if (shortName === "zcode_call_tool") {
    if (isPlainRecord(input) && typeof input.name === "string") {
      const nativeName = ZCODE_DEFERRED_TOOL_TO_NATIVE_NAME[input.name.trim().toLowerCase()];
      if (nativeName) {
        return {
          unwrapped: true,
          toolName: nativeName,
          input: isPlainRecord(input.arguments) ? input.arguments : {},
        };
      }
    }
    return { unwrapped: false, toolName: rowToolName, input };
  }
  const directNativeName = ZCODE_DEFERRED_TOOL_TO_NATIVE_NAME[shortName];
  if (directNativeName) {
    return { unwrapped: true, toolName: directNativeName, input };
  }
  return { unwrapped: false, toolName: rowToolName, input };
}

/** input 缺席时，用 v4 inputText 还原完整或流式半截工具参数预览。 */
function resolveToolInputPreview(row: ToolCallRow): ResolvedToolInputPreview {
  if (row.input !== undefined) {
    return {
      input: row.input,
      inputPreviewComplete: true,
      ...(row.inputText.length > 0 ? { streamingRawInputLength: row.inputText.length } : {}),
    };
  }
  if (!row.inputText) {
    return { input: undefined };
  }
  const preview = buildZCodeStreamingToolInputPreview(row.inputText);
  return {
    input: isEmptyPlainRecord(preview.input) ? undefined : preview.input,
    inputPreviewComplete: preview.complete,
    streamingRawInputLength: row.inputText.length,
  };
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveV4ToolErrorText(row: ToolCallRow): string | undefined {
  if (row.status !== "error") {
    return undefined;
  }

  const directMessage = readNonEmptyString(row.error?.message);
  if (directMessage) {
    return directMessage;
  }

  const outputText = readNonEmptyString(row.output?.text);
  if (outputText) {
    return normalizeWrappedErrorText(outputText);
  }

  return readNonEmptyString(row.error?.code);
}

export function toolCallRowToLegacyNode(row: ToolCallRow): TaskChatToolCallTreeNode {
  const legacyStatus = STATUS_MAP[row.status];
  const errorText = resolveV4ToolErrorText(row);
  const inputPreview = resolveToolInputPreview(row);
  const deferredProjection = resolveZcodeDeferredToolProjection(row.toolName, inputPreview.input);
  const effectiveToolName = deferredProjection.toolName;
  const effectiveInput = deferredProjection.input;
  const effectiveOutput = deferredProjection.unwrapped
    ? unwrapMcpTextContentOutput(row.output?.text)
    : row.output?.text;
  // CUA 等结构化展示事实位于 output.display；顶层 display 仅是旧 Node REPL 图片通道。
  // 优先读取 canonical output，同时保留旧快照和 Browser 轮尾截图的兼容路径。
  const display = row.output?.display ?? row.display;
  // CUA v1 历史 display 会重复保存 input；工具调用行已经持有唯一输入，桥接时丢弃旧副本。
  // 已解包为原生能力的 zcode-host 延迟工具同时剥离 mcp_tool 展示壳，避免被 McpToolCallBlock 再次劫持。
  const legacyDisplay =
    deferredProjection.unwrapped && display?.kind === "mcp_tool"
      ? undefined
      : display?.kind === "cua"
        ? (({ input: _legacyInput, ...rest }) => rest)(display)
        : display;
  return {
    toolCall: {
      toolId: row.toolCallId,
      toolName: effectiveToolName,
      // kind 兼容旧聚合分类：v4 下没有旧 ZCode Agent 快照形态，直接用固定工具名。
      kind: effectiveToolName,
      input: effectiveInput,
      status: legacyStatus,
      output: effectiveOutput,
      // V4 ToolCallRow 没有 legacy taskNotification raw；background Agent
      // 的终态摘要只落在 output。Agent renderer 读取 content 展示活动结果，因此在
      // Agent/Task 行显式桥接，避免失败详情虽已投影却仍只显示一张空卡。
      ...((effectiveToolName === "Agent" || effectiveToolName === "Task") && effectiveOutput
        ? { content: effectiveOutput }
        : {}),
      // v4 row 是自包含投影，部分 provider 只把工具失败正文塞进 output，
      // 不补回 legacy error 会让 ToolOutput 看不到失败原因，只剩一张空的 failed 摘要。
      error: errorText,
      raw: {
        error: row.error,
        rawOutput: effectiveOutput,
        outputPreview: row.outputPreview,
        outputTruncated: row.output?.truncated,
        status: legacyStatus,
        toolCallId: row.toolCallId,
        toolName: effectiveToolName,
        ...(deferredProjection.unwrapped ? { originalToolName: row.toolName } : {}),
        v4Status: row.status,
        ...(row.cuaApp ? { cuaApp: row.cuaApp } : {}),
        ...(legacyDisplay ? { display: legacyDisplay } : {}),
        // R7：运行中进度（MCP notifications/progress）供 McpToolCallBlock 头部进度条消费。
        ...(row.progress ? { progress: row.progress } : {}),
        inputPreviewComplete: inputPreview.inputPreviewComplete,
        streamingRawInputLength: inputPreview.streamingRawInputLength,
      },
      startedAt: typeof row.startedAt === "number" ? row.startedAt : undefined,
    },
    // subagent 不内嵌 child rows；v4 工具行没有子树，嵌套工具在旧形态里也
    // 由独立 row（subagent/toolCall）表达。
    childToolCalls: [],
  };
}
