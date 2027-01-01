import {
  legacySyntheticRuntimeMetadata,
  systemReminderRuntimeMetadata,
  todoReminderRuntimeMetadata,
  isRuntimeAttachmentEntry,
  type RuntimeMessageEntry,
  type RuntimeMessageMetadata,
} from "../../agent/message-history.js";
import type {
  CollaborationMode,
  OutputStylePromptConfig,
  SessionTaskType,
  SyntheticUserMessageSource,
  TodoItem,
} from "../deps.js";
import { ASK_USER_QUESTION_TOOL_NAME, EXIT_PLAN_MODE_TOOL_NAME } from "@zcode/contracts";
import { formatGenUiPathForPrompt } from "@zcode/shared/gen-ui";
import { isUserTurnInput } from "./provider-entry-origins.js";

export const RUNTIME_MODE_REMINDER_CONFIG = Object.freeze({
  TURNS_BETWEEN_ATTACHMENTS: 5,
  FULL_REMINDER_EVERY_N_ATTACHMENTS: 5,
});

/** 主会话 Intent 模式（意图层 + 执行层）轮内提醒（缓存安全：只走尾部 system-reminder，不改冻结的 system[0..2]）。 */
const INTENT_REMINDER_HEADING = "## Intent mode (intent layer)";

const INTENT_PRE_EXECUTION_GUIDANCE = [
  "After bounded read-only investigation confirms the root cause, briefly report the root cause, scope, key changes, and verification plan. For a new independent task or a major decision, architecture, or scope change, wait for explicit user confirmation unless the current user message explicitly authorizes proceeding with the agreed plan; a follow-up note is not by itself approval to start a new task.",
  "Once the user has approved execution for the current task in this session, keep moving smoothly through routine detail additions, small patches, technical rework, and ticket status updates without stopping for confirmation; deletes, outside-workspace paths, symbolic links, and security configuration changes still require an approval card. Stop and align with the user in only two cases: (1) starting a brand-new independent task or a major decision, architecture, or scope change; (2) discovering mid-task that the original request cannot be completed as asked (for example Worker-reported field or protocol conflicts, platform hard limits, or having to downgrade a feature or degrade existing behavior) — never quietly lower the spec or let a Worker bypass an unresolved conflict.",
  "When reporting a proposal, a conflict, or a pre-card summary, choose the clearest structured format for the content instead of defaulting to one format: Markdown tables for comparisons, checklists, and impact lists; Mermaid diagrams for architecture, dependencies, call chains, state machines, sequences, and topology; ::visualize for interaction walkthroughs, UI previews, and multi-dimensional trade-offs; concise bullets for simple conclusions. Once the user explicitly confirms execution, first write a visible reply in the same turn before calling RequestDocEdit or dispatching a writable Worker through Agent, covering target files or Worker responsibilities, core changes, and verification plan, then call the tool in that same turn. Never open an approval card without the summary, and never claim an approval card is ready or a Worker was dispatched without a tool call.",
].join(" ");
const INTENT_FILE_EDIT_GUIDANCE =
  "Use RequestDocEdit to declare a batch for documents, standalone .html deliverables, configs, and small targeted file edits (1–20 paths with an overall reason, operations, and summaries). The first request requires a card; once the user has approved a file batch or a writable Worker dispatch in this Intent session, follow-up regular workspace upserts within the approved task are automatically approved without another card, including routine detail additions, small patches, test fixes, and ticket status updates. Deletes, outside-workspace paths, symbolic links, and security configuration changes still require a card. Align with the user first only for a new task, a major decision, architecture, or scope change, or when the original request can no longer be met as asked. Prefer a writable Worker through Agent for large or multi-file engineering changes. After approval, send rework, retesting, or continuation messages directly to that Worker via SendMessage when product, plan, and scope decisions are unchanged; align with the user first for a decision change or an unresolved conflict. If a project deny rule matches, change or remove the deny rule first.";
const INTENT_PARALLEL_DISPATCH_GUIDANCE =
  "Split independent work across Workers proactively: when a task separates cleanly into two or more independent tracks with clear file boundaries (for example Desktop/UI vs CLI, frontend vs backend, or disjoint modules), dispatch multiple Workers in parallel in the same turn with multiple Agent calls instead of stacking unrelated work onto one serial Worker. Omit isolation when file scopes are strictly disjoint so Workers share the workspace and its installed dependencies; pass isolation: 'worktree' when Workers may touch shared files, types, or entrypoints or need independent builds and tests. Keep tiny edits, targeted doc batches, or tightly coupled work in one state machine or file cluster on a single Worker to avoid needless merge conflicts.";
const INTENT_NO_TRIAL_WRITES_GUIDANCE =
  "Never probe with trial Write, Edit, MultiEdit, or ApplyPatch calls: outside the session Gen UI directory, write only after RequestDocEdit approves the target. If the user declines a Worker for broader direct edits, ask them to switch to Native mode instead of trying an unapproved write.";
const SUBAGENT_LANGUAGE_GUIDANCE =
  "When dispatching a subagent or Worker, write its role, task summary, and prompt in the user's own conversation language. Ask for its final report and command summaries in the same language.";

function buildIntentFullReminderBody(genUiDir: string | undefined): string {
  const genUiLines = genUiDir
    ? [
        `- Session Gen UI output directory: ${formatGenUiPathForPrompt(genUiDir)}. Writes, edits, and deletes inside it are allowed without approval.`,
      ]
    : ["- Writes, edits, and deletes inside the session Gen UI output directory need no approval."];
  return [
    INTENT_REMINDER_HEADING,
    "You are in Intent mode: the main agent explores and aligns with the user; approved file batches, Gen UI previews, and writable Workers follow the rules below. During discussion, write nothing silently to disk.",
    "- The composer switches between Native (the main agent acts directly) and Intent (the main agent is the intent layer). Both use the YOLO execution policy.",
    ...genUiLines,
    "- Read-only tools and read-only subagents (Explore) run without approval.",
    `- ${INTENT_FILE_EDIT_GUIDANCE}`,
    "- Edit only approved upsert files for the rest of this turn; Zeno removes approved delete files directly, never through shell commands. If the user denies or partially approves, do not repeat the same RequestDocEdit in this turn without a new message; continue only with approved items or adjust based on feedback.",
    `- ${INTENT_PRE_EXECUTION_GUIDANCE}`,
    `- ${INTENT_PARALLEL_DISPATCH_GUIDANCE}`,
    `- ${SUBAGENT_LANGUAGE_GUIDANCE}`,
    `- ${INTENT_NO_TRIAL_WRITES_GUIDANCE}`,
    "- YOLO allows main-agent diagnostics, checks, and acceptance reruns without a default command prompt. Explicit tool and project permission rules still apply. Never use commands to modify project files.",
    "- ExitPlanMode shows a non-blocking card and ends your turn for two cases only: (1) a planning skill with a review_gate; (2) a user who explicitly asks to review a complete plan card in the conversation without writing a repository .md file. Do not call ExitPlanMode right after RequestDocEdit has already written a workspace .md document.",
    "- Worktree isolation (Intent built-in writable Worker only): If a writable Worker is already running in the shared workspace and a new independent task arrives, dispatch it in parallel with isolation: 'worktree' instead of waiting. Uncommitted changes do not block isolation: the Host automatically carries the dirty baseline without touching git stash or the staging area, prefers reusing a warm slot, and supports a 3-way merge after completion without a second approval prompt. Never request isolation for read-only work.",
    "- Accepting Worker output: writable Workers run routine typecheck/lint/targeted tests themselves and report real commands and results. Review their diffs with read-only tools (Read, Grep, Glob, read-only git diff/status, or WorkerWorktree diff), dispatch a read_only Worker for independent cross-model review when needed, send rework via SendMessage when below bar, or merge when it meets the bar. If a Worker reports a field/protocol conflict, platform limit, or that the original request cannot be met without downgrading behavior, pause and align with the user before continuing. Re-run full verification yourself only when needed.",
  ].join("\n");
}

function buildIntentSparseReminderBody(genUiDir: string | undefined): string {
  const genUiPart = genUiDir
    ? ` Session Gen UI output directory: ${formatGenUiPathForPrompt(genUiDir)}; writes, edits, and deletes inside it need no approval.`
    : " Writes, edits, and deletes inside the session Gen UI output directory need no approval.";
  return `Intent mode is still active. Read-only work needs no approval.${genUiPart} ${INTENT_FILE_EDIT_GUIDANCE} ${INTENT_NO_TRIAL_WRITES_GUIDANCE} After a denial or partial approval, do not repeat the same RequestDocEdit in this turn without a new user message. ${INTENT_PRE_EXECUTION_GUIDANCE} ${INTENT_PARALLEL_DISPATCH_GUIDANCE} ${SUBAGENT_LANGUAGE_GUIDANCE} The composer switches between Native and Intent; both use YOLO. Use ExitPlanMode only for review_gate planning skills or a conversation-only plan card as a non-blocking card, not right after RequestDocEdit wrote a repository .md. YOLO allows diagnostics and checks without default prompts, subject to explicit tool and project rules; never use commands to modify project files. Workers run routine verification themselves; review their diffs read-only and re-run full checks only when needed.`;
}

/** 子会话的只读提醒：只保留只读约束，不含主会话 Intent 流程与目录信息。 */
const SUBAGENT_READONLY_REMINDER =
  "You are running in a read-only subagent session. Only take read-only actions, and answer the delegated query comprehensively.";

const INTENT_MODE_EXIT_REMINDER = [
  "## Switched to Native mode",
  "",
  "You are now in Native mode. Follow the YOLO execution policy directly; no intent-layer restriction applies.",
];

export const TODO_REMINDER_CONFIG = Object.freeze({
  TURNS_SINCE_WRITE: 10,
  TURNS_BETWEEN_REMINDERS: 10,
});

// 静默提醒按时间判定，所有模型相同，每段不设上限（meta-user-context.md「Silent-turn reminder」）。
const SILENT_TURN_REMINDER_MS = 60_000;
const SILENT_TURN_REMINDER_BODY =
  "The user hasn't heard from you in a while. As you continue, keep them updated when there's something to tell — a finding, a change of plan.";
// 只有空白或这些占位文字的 assistant 文本不算与用户沟通。
const SILENT_TURN_PLACEHOLDER_TEXTS: ReadonlySet<string> = new Set([
  "(no content)",
  "No response requested.",
]);

function isVisibleAssistantText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && !SILENT_TURN_PLACEHOLDER_TEXTS.has(trimmed);
}

/**
 * 最近一次提醒之后至少一次静默响应，且距锚点满 60 秒时返回提醒正文。锚点是倒扫时遇到的第一个
 * 静默提醒、有效沟通的响应或用户轮次（三者中最新的一个），找到就停；锚点没有时间时不发。
 * nowMs 是收集时的时钟。
 */
export function buildSilentTurnReminderBody(
  entries: readonly RuntimeMessageEntry[],
  nowMs: number,
): string | null {
  let silentTurns = 0;
  let anchor: RuntimeMessageEntry | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.metadata?.source === "silent_turn_reminder") {
      anchor = entry;
      break;
    }
    if (isRuntimeAttachmentEntry(entry)) continue;
    const { message } = entry;
    // 新的用户轮次结束静默段：新轮通知、中断标记与 compact summary 也算。
    // 中途输入（user_steer 等，含旧版本存下的立即发送）不算，不结束静默段，也不改锚点。
    if (isUserTurnInput(entry)) {
      anchor = entry;
      break;
    }
    if (message.role !== "assistant") continue;
    const communicated =
      typeof message.content === "string"
        ? isVisibleAssistantText(message.content)
        : message.content.some(
            (block) => block.type === "text" && isVisibleAssistantText(block.text),
          );
    if (
      communicated ||
      message.toolCalls?.some(
        (call) =>
          call.name === ASK_USER_QUESTION_TOOL_NAME || call.name === EXIT_PLAN_MODE_TOOL_NAME,
      )
    ) {
      anchor = entry;
      break;
    }
    // 每个已提交 assistant entry 是一次模型响应；工具数量和工具结果都不增加轮次。
    silentTurns++;
  }
  if (silentTurns === 0 || anchor?.time === undefined) return null;
  return nowMs - anchor.time >= SILENT_TURN_REMINDER_MS ? SILENT_TURN_REMINDER_BODY : null;
}

export interface TodoReminderTurnCounts {
  turnsSinceLastTodoWrite: number;
  turnsSinceLastReminder: number;
}

export function buildDateChangeReminderBody(currentDate: string): string {
  return `The date has changed. Today's date is now ${currentDate}. No need to announce the new date — the user's own clock shows it.`;
}

export function runtimeMetadataForSyntheticUserMessageSource(
  source: SyntheticUserMessageSource,
): RuntimeMessageMetadata {
  if (
    source === "background_task" ||
    source === "subagent_message" ||
    source === "shared_context"
  ) {
    return legacySyntheticRuntimeMetadata();
  }
  if (source === "subagent") {
    return systemReminderRuntimeMetadata("queued_system_notification");
  }
  if (source === "todo_reminder") {
    return todoReminderRuntimeMetadata();
  }
  if (source === "goal_state_change") {
    return systemReminderRuntimeMetadata("goal_state_change");
  }
  if (source === "agent_listing_delta") {
    return systemReminderRuntimeMetadata(source);
  }
  if (source === "plugin_reference") {
    return systemReminderRuntimeMetadata("plugin_reference");
  }
  if (source === "selection_side_chat") {
    return systemReminderRuntimeMetadata("selection_side_chat");
  }
  if (source === "bot_topic_context") return systemReminderRuntimeMetadata("bot_topic_context");
  if (source === "goal-continuation") {
    return systemReminderRuntimeMetadata("target_continuation");
  }
  return systemReminderRuntimeMetadata("rewind_notice");
}

export function getTodoReminderTurnCounts(
  entries: readonly RuntimeMessageEntry[],
): TodoReminderTurnCounts {
  let assistantTurnsAfterCurrentEntry = 0;
  let turnsSinceLastTodoWrite: number | undefined;
  let turnsSinceLastReminder: number | undefined;

  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (turnsSinceLastReminder === undefined && entry.metadata?.source === "todo_reminder") {
      turnsSinceLastReminder = assistantTurnsAfterCurrentEntry;
    }
    if (turnsSinceLastTodoWrite !== undefined && turnsSinceLastReminder !== undefined) {
      break;
    }

    if (isRuntimeAttachmentEntry(entry)) continue;
    if (entry.message.role !== "assistant") continue;
    // 思考块会单独进入历史；只跳过纯思考，避免提前触发提醒，也不漏计带工具调用的消息。
    if (
      Array.isArray(entry.message.content) &&
      entry.message.content.every((block) => block.type === "reasoning") &&
      !entry.message.toolCalls?.length
    ) {
      continue;
    }

    if (
      turnsSinceLastTodoWrite === undefined &&
      entry.message.toolCalls?.some((toolCall) => toolCall.name === "TodoWrite")
    ) {
      turnsSinceLastTodoWrite = assistantTurnsAfterCurrentEntry;
    }
    assistantTurnsAfterCurrentEntry++;
    if (turnsSinceLastTodoWrite !== undefined && turnsSinceLastReminder !== undefined) {
      break;
    }
  }

  return {
    turnsSinceLastReminder: turnsSinceLastReminder ?? assistantTurnsAfterCurrentEntry,
    turnsSinceLastTodoWrite: turnsSinceLastTodoWrite ?? assistantTurnsAfterCurrentEntry,
  };
}

export function shouldBuildTodoReminder(entries: readonly RuntimeMessageEntry[]): boolean {
  const counts = getTodoReminderTurnCounts(entries);
  return (
    counts.turnsSinceLastTodoWrite >= TODO_REMINDER_CONFIG.TURNS_SINCE_WRITE &&
    counts.turnsSinceLastReminder >= TODO_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS
  );
}

export function buildTodoReminderBody(todos: readonly TodoItem[]): string {
  const lines = [
    "The TodoWrite tool hasn't been used recently. If you're working on tasks that would benefit from tracking progress, consider using the TodoWrite tool to track progress. Also consider cleaning up the todo list if has become stale and no longer matches what you are working on. Only use it if it's relevant to the current work. This is just a gentle reminder - ignore if not applicable.",
    "",
  ];
  if (todos.length > 0) {
    const currentTodos = `[${formatTodoListForReminder(todos).join("\n")}]`;
    lines.push("", "Here are the existing contents of your todo list:", "", currentTodos);
  }
  return lines.join("\n");
}

/**
 * Intent 模式提醒按会话类型选择正文；轮内收集与 compact 后重发共用，避免一处漏掉子会话。
 * tools 传本轮可见工具，用来判断子会话能否用 AskUserQuestion。
 */
export function buildRuntimeModeReminderBodyForTask(
  entries: readonly RuntimeMessageEntry[],
  input: {
    mode: CollaborationMode;
    planEnabled: boolean;
    governanceMode?: "native" | "intent";
    genUiOutputDirectory?: string;
    taskType: SessionTaskType | undefined;
    tools: readonly { name: string }[];
  },
): string | null {
  return buildRuntimeModeReminderBody(
    entries,
    input.mode,
    input.planEnabled,
    input.taskType === "subagent_child"
      ? {
          askUserQuestionAvailable: input.tools.some(
            (tool) => tool.name === ASK_USER_QUESTION_TOOL_NAME,
          ),
        }
      : undefined,
    {
      governanceMode: input.governanceMode,
      genUiOutputDirectory: input.genUiOutputDirectory,
    },
  );
}

export function buildRuntimeModeReminderBody(
  entries: readonly RuntimeMessageEntry[],
  mode: CollaborationMode,
  planEnabled = mode === "plan",
  /** 子会话传入：只发精简只读提醒；askUserQuestionAvailable 表示子会话能看到 AskUserQuestion。 */
  subagent?: { askUserQuestionAvailable: boolean },
  options?: {
    governanceMode?: "native" | "intent";
    genUiOutputDirectory?: string;
  },
): string | null {
  const intentMode =
    options?.governanceMode !== undefined ? options.governanceMode === "intent" : planEnabled;
  if (!intentMode) return null;

  const { foundRuntimeModeReminder, humanTurnsSinceReminder } =
    getRuntimeModeReminderTurnCount(entries);
  if (
    foundRuntimeModeReminder &&
    humanTurnsSinceReminder < RUNTIME_MODE_REMINDER_CONFIG.TURNS_BETWEEN_ATTACHMENTS
  ) {
    return null;
  }

  // 修复原因：子会话继承父会话 Intent 后曾收到主会话的 Intent 提醒，被要求再派生 Explore、只能以
  // AskUserQuestion 或 ExitPlanMode 收尾，而子会话没有 ExitPlanMode，也不能再派生子 agent。
  if (subagent) return buildSubagentReadOnlyReminder(subagent.askUserQuestionAvailable);

  const nextReminderCount = countRuntimeModeReminders(entries) + 1;
  return nextReminderCount % RUNTIME_MODE_REMINDER_CONFIG.FULL_REMINDER_EVERY_N_ATTACHMENTS === 1
    ? buildIntentFullReminderBody(options?.genUiOutputDirectory)
    : buildIntentSparseReminderBody(options?.genUiOutputDirectory);
}

function buildSubagentReadOnlyReminder(askUserQuestionAvailable: boolean): string {
  return [
    SUBAGENT_READONLY_REMINDER,
    ...(askUserQuestionAvailable
      ? [
          `If you need clarification, use the ${ASK_USER_QUESTION_TOOL_NAME} tool and ask all of your clarifying questions before proceeding.`,
        ]
      : []),
  ].join("\n\n");
}

export function buildPlanModeExitReminderBody(): string {
  return INTENT_MODE_EXIT_REMINDER.join("\n");
}

/** 当前计划段（最近一次退出之后）里是否已有完整的 Intent 提醒。 */
export function hasFullRuntimeModeReminder(entries: readonly RuntimeMessageEntry[]): boolean {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.metadata?.source === "plan_mode_exit") return false;
    if (
      isRuntimeAttachmentEntry(entry) &&
      entry.metadata.source === "runtime_mode" &&
      entry.content.startsWith(INTENT_REMINDER_HEADING)
    ) {
      return true;
    }
  }
  return false;
}

export const OUTPUT_STYLE_RESET_REMINDER =
  "The output style was reset to the default. Respond in your usual style.";

/** output style 指令正文；prompt 为空白时视为未设置。 */
export function buildOutputStyleInstructionsBody(
  outputStyle: OutputStylePromptConfig | undefined,
): string | null {
  const activePrompt = outputStyle?.prompt.trim();
  if (!outputStyle || !activePrompt) return null;
  return `# Output Style: ${outputStyle.name}\n${activePrompt}`;
}

export function buildRuntimeOutputStyleReminderBody(
  outputStyle: OutputStylePromptConfig | undefined,
): string | null {
  const activePrompt = outputStyle?.prompt.trim();
  if (!outputStyle || !activePrompt) {
    return null;
  }

  return `${outputStyle.name} output style is active. Remember to follow the specific guidelines for this style.`;
}

/** 回复语言设置被清空时的清除公告；与 output style 的重置同一形态。 */
export const LANGUAGE_CLEARED_REMINDER =
  "The language preference was cleared. Match the user's language.";

const LANGUAGE_REMINDER_HEAD = "# Language\nAlways respond in ";

/**
 * 回复语言公告正文；language 是用户在设置里输入的原文（docs/i18n/agent-reply-language.md）。
 * 插入前转义：用户输入不能破坏 <system-reminder> 标签，也不能换行插入额外的段落。
 */
export function buildLanguageReminderBody(language: string): string {
  return languageReminderBody(escapeLanguage(language));
}

/**
 * 由公告正文找回（已转义的）语言。语言在正文里出现三次，模板其余部分固定，所以能由长度反推；
 * 再用它重建正文，逐字相等才算。附件 metadata 只有来源名，不另存语言。不是公告正文时返回 undefined。
 */
export function languageOfReminderBody(body: string): string | undefined {
  const languageLength = (body.length - languageReminderBody("").length) / 3;
  if (!Number.isInteger(languageLength) || languageLength <= 0) return undefined;
  const start = LANGUAGE_REMINDER_HEAD.length;
  const language = body.slice(start, start + languageLength);
  return languageReminderBody(language) === body ? language : undefined;
}

// & < > 转命名实体，控制字符（\p{Cc} 即 U+0000–U+001F、U+007F–U+009F）与 U+2028/2029 转数字实体；引号不转。
function escapeLanguage(language: string): string {
  return language
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\p{Cc}\u2028\u2029]/gu, (char) => `&#${char.charCodeAt(0)};`);
}

function languageReminderBody(language: string): string {
  return [
    `${LANGUAGE_REMINDER_HEAD}${language}. Use ${language} for all explanations, comments, and communications with the user. Technical terms and code identifiers should remain in their original form.`,
    `Maintain full orthographic correctness for ${language}, including all required diacritical marks, accents, and special characters. Never substitute accented characters with their ASCII equivalents (e.g., never write "nao" for "não", "fur" for "für", or "loeschen" for "löschen").`,
  ].join("\n");
}

function formatTodoListForReminder(todos: readonly TodoItem[]): string[] {
  return todos.map((todo, index) => `${index + 1}. [${todo.status}] ${todo.content}`);
}

function getRuntimeModeReminderTurnCount(entries: readonly RuntimeMessageEntry[]): {
  foundRuntimeModeReminder: boolean;
  humanTurnsSinceReminder: number;
} {
  let humanTurnsSinceReminder = 0;
  // 修复原因：轮首收集时本轮 prompt 已在历史里，直接计入会让提醒比应有的早一轮。
  // 本轮 prompt 在模型回应之前不计入，工具批次之后的收集才计入。
  let skipUnansweredPrompt = true;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    // 退出前的间隔不属于新一段计划模式，否则立即重进会缺失完整提醒。
    if (entry.metadata?.source === "plan_mode_exit") break;
    if (entry.metadata?.source === "runtime_mode") {
      return { foundRuntimeModeReminder: true, humanTurnsSinceReminder };
    }
    if (isRuntimeAttachmentEntry(entry)) continue;
    if (entry.message.role === "assistant") skipUnansweredPrompt = false;
    // 修复原因：中途 steer 也带 real_user 来源，算成用户轮次会让提醒发得过早；
    // 中途输入不计入。新轮通知、中断标记与 compact summary 计入，与静默段同一判定。
    if (isUserTurnInput(entry)) {
      if (skipUnansweredPrompt) skipUnansweredPrompt = false;
      else humanTurnsSinceReminder++;
    }
  }
  return { foundRuntimeModeReminder: false, humanTurnsSinceReminder };
}

function countRuntimeModeReminders(entries: readonly RuntimeMessageEntry[]): number {
  let count = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const source = entries[index]!.metadata?.source;
    // 完整／简短周期也必须在同一个退出边界重置，不能沿用旧周期。
    if (source === "plan_mode_exit") break;
    if (source === "runtime_mode") count++;
  }
  return count;
}
