/**
 * 小浮窗 Host 投影 → UI props 的纯函数转换（不依赖 React / window / electron）。
 *
 * 单真相源原则：
 * - 会话列表、消息快照、流式 chunk 的真相源均为主窗口共享 Host 的 `IZCodeTaskService`；
 * - 本模块只把 Host 返回的数据投影成 `packages/ui/src/mini-window` 需要的轻量视图结构，
 *   不保存 accepted queue、不重放任务状态、不新建第二套会话 Store。
 */
import type {
  IServiceAccessor,
  ProjectTree,
  TaskGroupStructure,
  ZCodeTaskListItem,
} from "@zcode/services";
import type {
  ZCodePersistedMessage,
  ZCodePersistedToolCall,
  ZCodePromptAttachment,
  ZCodeStreamEvent,
} from "@zcode/shared";
import {
  isImageGenerationToolName,
  isInspectImageGenerationToolName,
} from "../../../../ui/src/ToolCallBlocks/renderers/generate-image-helpers.js";
import type {
  MiniWindowMessageItem,
  MiniWindowMessagePart,
  MiniWindowProjectOption,
  MiniWindowSessionOption,
  MiniWindowTaskGroupOption,
  MiniWindowToolCallSummary,
} from "../../../../ui/src/mini-window/index.js";

export interface MiniWindowSessionRef {
  readonly taskId: string;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
}

function folderBasename(rawPath: string | undefined): string {
  if (!rawPath) return "";
  const trimmed = rawPath.replace(/[\\/]+$/u, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function miniTaskGroupKey(task: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}): string {
  // 与 packages/ui/src/project-sidebar/grouped-view.ts 的 taskGroupKey 保持逐字一致
  return JSON.stringify([task.workspaceIdentity?.trim() || task.workspacePath, task.taskId]);
}

/**
 * 将 Host `ProjectTree`（及可选 `TaskGroupStructure`）投影成小浮窗的项目、分组与会话列表。
 * 纯函数，不合成时间戳；排序仅遵循组织态 pinned/position/sortOrder 与 CLI 镜像时间 updatedAt。
 */
export function projectTreeToMiniData(
  tree: ProjectTree,
  groupStructure?: TaskGroupStructure | null,
): {
  projects: MiniWindowProjectOption[];
  taskGroups: MiniWindowTaskGroupOption[];
  sessions: MiniWindowSessionOption[];
} {
  const projects: MiniWindowProjectOption[] = tree.projects
    .filter((project) => !project.deleted)
    .sort((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      if (left.position !== right.position) return left.position - right.position;
      return right.updatedAt - left.updatedAt;
    })
    .map((project) => {
      const primaryRoot =
        project.roots.find((root) => root.isPrimary)?.rootPath ?? project.roots[0]?.rootPath;
      const name = project.name.trim() || folderBasename(primaryRoot) || project.id;
      return {
        id: project.id,
        name,
        ...(primaryRoot ? { primaryRoot } : {}),
        pinned: project.pinned,
      };
    });

  const groupMap = new Map((groupStructure?.groups ?? []).map((g) => [g.id, g]));
  const orderedGroupIds: string[] = [];
  const seenGroupIds = new Set<string>();
  for (const node of [...(groupStructure?.order ?? [])].sort((a, b) => a.sortOrder - b.sortOrder)) {
    if (node.type !== "group" || !groupMap.has(node.key) || seenGroupIds.has(node.key)) continue;
    seenGroupIds.add(node.key);
    orderedGroupIds.push(node.key);
  }
  for (const group of groupStructure?.groups ?? []) {
    if (!seenGroupIds.has(group.id)) {
      seenGroupIds.add(group.id);
      orderedGroupIds.push(group.id);
    }
  }
  const taskGroups: MiniWindowTaskGroupOption[] = orderedGroupIds.map((id) => {
    const group = groupMap.get(id)!;
    return { id: group.id, title: group.title, color: group.color };
  });

  const memberGroupByKey = new Map<string, string>();
  for (const member of [...(groupStructure?.members ?? [])].sort(
    (a, b) => a.sortOrder - b.sortOrder,
  )) {
    if (!groupMap.has(member.groupId)) continue;
    memberGroupByKey.set(JSON.stringify([member.workspaceKey, member.taskId]), member.groupId);
  }

  const sessions: MiniWindowSessionOption[] = tree.tasks
    .filter((task) => !task.archived)
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    .map((task) => {
      const groupId = memberGroupByKey.get(miniTaskGroupKey(task)) ?? null;
      return {
        id: task.taskId,
        title: task.title?.trim() || task.taskId,
        projectId: task.projectId ?? null,
        groupId,
        ...(typeof task.unreadAt === "number" && task.unreadAt > 0
          ? { unreadAt: task.unreadAt }
          : {}),
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
        updatedAt: task.updatedAt,
      };
    });

  return { projects, taskGroups, sessions };
}

export function taskListItemToMiniSession(item: ZCodeTaskListItem): MiniWindowSessionOption {
  return {
    id: item.taskId,
    title: item.title?.trim() || item.taskId,
    workspacePath: item.workspacePath,
    ...(item.workspaceIdentity ? { workspaceIdentity: item.workspaceIdentity } : {}),
    updatedAt: item.updatedAt,
  };
}

export function sessionOptionToSessionRef(
  option: MiniWindowSessionOption,
): MiniWindowSessionRef | null {
  if (!option.workspacePath) return null;
  return {
    taskId: option.id,
    workspacePath: option.workspacePath,
    ...(option.workspaceIdentity ? { workspaceIdentity: option.workspaceIdentity } : {}),
  };
}

function mapPersistedToolStatus(
  tool: ZCodePersistedToolCall,
): MiniWindowToolCallSummary["status"] {
  switch (tool.status) {
    case "completed":
      return "success";
    case "failed":
    case "denied":
      return "error";
    case "stopped":
      return "cancelled";
    default:
      return "success";
  }
}

function toolNameOf(tool: ZCodePersistedToolCall): string {
  return (tool.toolName || tool.title || tool.kind || "tool").trim();
}

function projectPersistedTool(tool: ZCodePersistedToolCall, index: number): MiniWindowToolCallSummary {
  const status = mapPersistedToolStatus(tool);
  const error = tool.error?.trim();
  const name = toolNameOf(tool);
  const isImageGen = isImageGenerationToolName(name);
  return {
    id: `persisted-tool-${index}`,
    toolName: name,
    status,
    ...(error ? { summary: error.slice(0, 200) } : tool.title ? { summary: tool.title.slice(0, 200) } : {}),
    ...(error || tool.output !== undefined
      ? { detail: error ? `${error}\n` : "" + safePreviewOutput(tool.output) }
      : {}),
    // 仅生图工具保留画廊渲染所需的轻量结构化字段，其余工具不携带 raw/input/output 防止内存膨胀。
    ...(isImageGen
      ? {
          imageGen: {
            tool: isInspectImageGenerationToolName(name)
              ? ("inspect" as const)
              : ("generate" as const),
            ...(tool.input !== undefined ? { input: tool.input } : {}),
            ...(tool.output !== undefined ? { output: tool.output } : {}),
            ...(tool.raw !== undefined ? { raw: tool.raw } : {}),
            ...(error ? { error } : {}),
          },
        }
      : {}),
  };
}

function safePreviewOutput(output: unknown): string {
  if (output === undefined) return "";
  try {
    const text = typeof output === "string" ? output : JSON.stringify(output);
    return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
  } catch {
    return "";
  }
}

function projectAttachmentPart(
  attachment: ZCodePromptAttachment,
  index: number,
  resolveLocalImageUrl?: (localPath: string) => string | undefined,
): MiniWindowMessagePart | null {
  if (attachment.kind !== "image") return null;
  if (attachment.dataBase64) {
    return {
      type: "image",
      image: {
        id: `att-${index}-${attachment.filename}`,
        src: `data:${attachment.mimeType || "image/png"};base64,${attachment.dataBase64}`,
        alt: attachment.filename,
      },
    };
  }
  const resolved = attachment.localPath ? resolveLocalImageUrl?.(attachment.localPath) : undefined;
  if (resolved) {
    return {
      type: "image",
      image: {
        id: `att-local-${index}-${attachment.filename}`,
        src: resolved,
        alt: attachment.filename,
      },
    };
  }
  // 跨窗口/画笔上传的附件在快照里可能只保留 zcode-artifact:// ref（无 localPath / dataBase64）。
  const refHolder = attachment as ZCodePromptAttachment & { previewRef?: string; ref?: string };
  const artifactRef = refHolder.previewRef ?? refHolder.ref;
  if (typeof artifactRef === "string" && artifactRef.startsWith("zcode-artifact://")) {
    return {
      type: "image",
      image: {
        id: `att-ref-${index}-${attachment.filename}`,
        src: "",
        artifactRef,
        alt: attachment.filename,
      },
    };
  }
  return null;
}

export function persistedMessageToMiniMessage(
  message: ZCodePersistedMessage,
  index: number,
  options?: {
    streamingMessageId?: string | null;
    resolveLocalImageUrl?: (localPath: string) => string | undefined;
  },
): MiniWindowMessageItem {
  const id = message.id || `${message.role}-${message.timestamp}-${index}`;
  const parts: MiniWindowMessagePart[] = [];

  for (const [attIndex, attachment] of (message.attachments ?? []).entries()) {
    const projected = projectAttachmentPart(attachment, attIndex, options?.resolveLocalImageUrl);
    if (projected) parts.push(projected);
  }

  const tools = message.tools ?? [];
  if (message.parts && message.parts.length > 0 && message.role === "assistant") {
    // 按持久化 parts 顺序还原文本与工具调用交错位置（保持真实时间线）
    message.parts.forEach((part, partIndex) => {
      if (part.type === "content" && part.content) {
        parts.push({ type: "text", text: part.content });
      } else if (part.type === "tool-call") {
        const tool = tools[part.toolIndex];
        if (tool) {
          const projected = projectPersistedTool(tool, part.toolIndex);
          parts.push({ type: "tool", tool: { ...projected, id: `tool-${id}-${partIndex}-${part.toolIndex}` } });
        }
      }
      // thought 在小浮窗精简视图不单独占屏（保持紧凑对话流）
    });
  } else {
    if (message.content) parts.push({ type: "text", text: message.content });
    for (let i = 0; i < tools.length; i++) {
      parts.push({ type: "tool", tool: projectPersistedTool(tools[i]!, i) });
    }
  }

  return {
    id,
    role: message.role,
    parts,
    streaming:
      options?.streamingMessageId != null && options.streamingMessageId === id,
  };
}

/** 流式会话增量 reducer：把 Host 的 ZCodeStreamEvent 合并进轻量消息列表（纯函数，返回新数组）。 */
export function applyMiniWindowStreamEvent(
  messages: readonly MiniWindowMessageItem[],
  event: ZCodeStreamEvent,
): MiniWindowMessageItem[] {
  switch (event.type) {
    case "agent_message_chunk": {
      const id = event.messageId || "streaming-assistant";
      const next = messages.map((m) => ({ ...m, streaming: false }));
      const existingIndex = next.findIndex((m) => m.id === id);
      if (existingIndex >= 0) {
        const current = next[existingIndex]!;
        const textParts = appendTextPart(current.parts, event.content);
        next[existingIndex] = { ...current, parts: textParts, streaming: true };
        return next;
      }
      return [
        ...next,
        {
          id,
          role: "assistant",
          parts: [{ type: "text", text: event.content }],
          streaming: true,
        },
      ];
    }
    case "tool_call": {
      const id = `streaming-${event.traceId}`;
      const next = messages.map((m) => ({ ...m, streaming: false }));
      const toolName = event.toolName || event.kind || event.title || "tool";
      const isImageGen = isImageGenerationToolName(toolName);
      const toolSummary: MiniWindowToolCallSummary = {
        id: event.toolId,
        toolName,
        status: "running",
        summary: event.title,
        ...(isImageGen
          ? {
              imageGen: {
                tool: isInspectImageGenerationToolName(toolName)
                  ? ("inspect" as const)
                  : ("generate" as const),
                ...(event.input !== undefined ? { input: event.input } : {}),
                ...(event.raw !== undefined ? { raw: event.raw } : {}),
              },
            }
          : {}),
      };
      const existingIndex = next.findIndex((m) => m.id === id);
      if (existingIndex >= 0) {
        const current = next[existingIndex]!;
        const parts = upsertToolPart(current.parts, toolSummary);
        next[existingIndex] = { ...current, parts, streaming: true };
        return next;
      }
      return [
        ...next,
        {
          id,
          role: "assistant",
          parts: [{ type: "tool", tool: toolSummary }],
          streaming: true,
        },
      ];
    }
    case "tool_call_update": {
      const next = [...messages];
      let found = false;
      for (let i = next.length - 1; i >= 0; i--) {
        const message = next[i]!;
        if (!message.parts?.some((p) => p.type === "tool" && p.tool.id === event.toolId)) continue;
        const parts = (message.parts ?? []).map((part) => {
          if (part.type !== "tool" || part.tool.id !== event.toolId) return part;
          const nextToolName = event.toolName || part.tool.toolName;
          const isImageGen = isImageGenerationToolName(nextToolName);
          return {
            type: "tool" as const,
            tool: {
              ...part.tool,
              toolName: nextToolName,
              status: mapToolUpdateStatus(event.status),
              ...(event.title ? { summary: event.title } : {}),
              ...(isImageGen
                ? {
                    imageGen: {
                      tool: isInspectImageGenerationToolName(nextToolName)
                        ? ("inspect" as const)
                        : ("generate" as const),
                      ...(event.input !== undefined
                        ? { input: event.input }
                        : part.tool.imageGen?.input !== undefined
                          ? { input: part.tool.imageGen.input }
                          : {}),
                      ...(event.content !== undefined
                        ? { output: event.content }
                        : part.tool.imageGen?.output !== undefined
                          ? { output: part.tool.imageGen.output }
                          : {}),
                      ...(event.raw !== undefined
                        ? { raw: event.raw }
                        : part.tool.imageGen?.raw !== undefined
                          ? { raw: part.tool.imageGen.raw }
                          : {}),
                      ...(event.error
                        ? { error: event.error }
                        : part.tool.imageGen?.error
                          ? { error: part.tool.imageGen.error }
                          : {}),
                    },
                  }
                : {}),
            },
          };
        });
        next[i] = { ...message, parts, streaming: true };
        found = true;
        break;
      }
      if (!found) {
        const toolName = event.toolName || "tool";
        const isImageGen = isImageGenerationToolName(toolName);
        next.push({
          id: `tool-update-${event.toolId}`,
          role: "assistant",
          parts: [
            {
              type: "tool",
              tool: {
                id: event.toolId,
                toolName,
                status: mapToolUpdateStatus(event.status),
                ...(event.title ? { summary: event.title } : {}),
                ...(isImageGen
                  ? {
                      imageGen: {
                        tool: isInspectImageGenerationToolName(toolName)
                          ? ("inspect" as const)
                          : ("generate" as const),
                        ...(event.input !== undefined ? { input: event.input } : {}),
                        ...(event.content !== undefined ? { output: event.content } : {}),
                        ...(event.raw !== undefined ? { raw: event.raw } : {}),
                        ...(event.error ? { error: event.error } : {}),
                      },
                    }
                  : {}),
              },
            },
          ],
          streaming: true,
        });
      }
      return next;
    }
    case "task_run_started":
      return [...messages.map((m) => ({ ...m, streaming: false })), {
        id: `streaming-${event.traceId}`,
        role: "assistant",
        parts: [],
        streaming: true,
      }];
    case "task_complete":
    case "task_error": {
      const errorText = event.type === "task_error" ? event.error : undefined;
      const next = messages.map((m) =>
        m.streaming
          ? {
              ...m,
              streaming: false,
              ...(errorText ? { content: errorText } : {}),
              ...(errorText
                ? { parts: [...(m.parts ?? []), { type: "text" as const, text: errorText }] }
                : {}),
            }
          : m,
      );
      return [...next];
    }
    default:
      return messages as MiniWindowMessageItem[];
  }
}

function mapToolUpdateStatus(
  status: "pending" | "in_progress" | "completed" | "failed" | "denied" | "stopped",
): MiniWindowToolCallSummary["status"] {
  switch (status) {
    case "pending":
      return "pending";
    case "in_progress":
      return "running";
    case "completed":
      return "success";
    case "failed":
    case "denied":
      return "error";
    case "stopped":
      return "cancelled";
  }
}

function appendTextPart(
  parts: readonly MiniWindowMessagePart[] | undefined,
  delta: string,
): MiniWindowMessagePart[] {
  const list = parts ? [...parts] : [];
  const last = list.at(-1);
  if (last?.type === "text") {
    list[list.length - 1] = { type: "text", text: `${last.text}${delta}` };
  } else {
    list.push({ type: "text", text: delta });
  }
  return list;
}

function upsertToolPart(
  parts: readonly MiniWindowMessagePart[] | undefined,
  tool: MiniWindowToolCallSummary,
): MiniWindowMessagePart[] {
  const list = parts ? [...parts] : [];
  const index = list.findIndex((p) => p.type === "tool" && p.tool.id === tool.id);
  if (index >= 0) {
    list[index] = { type: "tool", tool };
  } else {
    list.push({ type: "tool", tool });
  }
  return list;
}

/** 提取消息纯文本（兼容 content 与 parts 两种形态，供乐观消息去重使用）。 */
export function getMiniWindowMessageText(message: MiniWindowMessageItem): string {
  if (message.content) return message.content;
  if (!message.parts || message.parts.length === 0) return "";
  return message.parts
    .filter((part): part is { readonly type: "text"; readonly text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
}

/**
 * 合并权威快照与在途流式尾部（纯函数）：
 * - 移除已出现在快照 user 消息中的乐观占位（修复旧实现只比对 content 不比对 parts 的缺陷）；
 * - 跨窗口刷新期间保留尚未落盘的流式 assistant 尾部，避免闪烁或覆盖正在输出的内容。
 */
export function mergeMiniWindowSnapshotWithLiveTail(input: {
  readonly prev: readonly MiniWindowMessageItem[];
  readonly snapshotMessages: readonly MiniWindowMessageItem[];
  readonly pendingLocalUsers: Array<{ readonly id: string; readonly content: string }>;
  readonly keepStreamingTail: boolean;
}): MiniWindowMessageItem[] {
  const { prev, snapshotMessages, pendingLocalUsers, keepStreamingTail } = input;
  for (let i = pendingLocalUsers.length - 1; i >= 0; i--) {
    const pending = pendingLocalUsers[i]!;
    if (
      snapshotMessages.some(
        (m) => m.role === "user" && getMiniWindowMessageText(m) === pending.content,
      )
    ) {
      pendingLocalUsers.splice(i, 1);
    }
  }
  const merged = [...snapshotMessages];
  if (keepStreamingTail) {
    const prevLast = prev.at(-1);
    if (prevLast?.role === "assistant" && prevLast.streaming) {
      const existingIndex = merged.findIndex((m) => m.id === prevLast.id);
      if (existingIndex < 0) {
        if (pendingLocalUsers.length > 0) {
          merged.push(
            ...pendingLocalUsers.map((item) => ({
              id: item.id,
              role: "user" as const,
              content: item.content,
            })),
          );
        }
        merged.push(prevLast);
        return merged;
      }
      const snapshotCopy = merged[existingIndex]!;
      const prevLen = getMiniWindowMessageText(prevLast).length + (prevLast.parts?.length ?? 0);
      const snapLen =
        getMiniWindowMessageText(snapshotCopy).length + (snapshotCopy.parts?.length ?? 0);
      if (prevLen >= snapLen) {
        merged[existingIndex] = prevLast;
      }
    }
  }
  if (pendingLocalUsers.length > 0) {
    const tail: MiniWindowMessageItem[] = pendingLocalUsers.map((item) => ({
      id: item.id,
      role: "user",
      content: item.content,
    }));
    const lastIndex = merged.length - 1;
    const last = merged[lastIndex];
    if (last && last.role === "assistant" && last.streaming) {
      return [...merged.slice(0, lastIndex), ...tail, last];
    }
    return [...merged, ...tail];
  }
  return merged;
}

/** 把最近 N 条历史 + 当前流式事件投影成 UI 消息列表（限制单条工具 detail 长度，避免小浮窗内存膨胀）。 */
export function projectTaskSnapshotToMessages(
  snapshot: { messages?: readonly ZCodePersistedMessage[] } | null | undefined,
  options?: { maxMessages?: number; resolveLocalImageUrl?: (localPath: string) => string | undefined },
): MiniWindowMessageItem[] {
  const all = snapshot?.messages ?? [];
  const limit = options?.maxMessages ?? 120;
  const tail = all.slice(Math.max(0, all.length - limit));
  return tail.map((message, index) =>
    persistedMessageToMiniMessage(message, index, options?.resolveLocalImageUrl ? { resolveLocalImageUrl: options.resolveLocalImageUrl } : undefined),
  );
}

export type MiniWindowServiceAccessorLike = Pick<
  IServiceAccessor,
  | "zcodeTaskService"
  | "settingService"
  | "modelSelectionService"
  | "projectService"
  | "taskGroupService"
>;
