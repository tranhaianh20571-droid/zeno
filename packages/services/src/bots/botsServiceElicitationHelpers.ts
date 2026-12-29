import { createOutbound, isRecord, msg, normalizeText, resolveOptionByValue } from "./botsServiceHelpers.js";
import { createHash } from "node:crypto";
import {
  BOT_ELICITATION_CUSTOM_OPTION_ID,
  BOT_ELICITATION_FORM_VALUE_PREFIX,
  BOT_ELICITATION_SKIP_OPTION_ID,
  BOT_ELICITATION_SUBMIT_OPTION_ID,
} from "./botsServiceTypes.js";
import { getActorContextKey } from "./botsServiceDomainHelpers.js";
import type {
  BotActor,
  BotOutboundMessage,
  BotPendingElicitation,
  Locale,
  SelectionPrompt,
  ZCodeElicitationQuestion,
  ZCodeElicitationRequest,
  ZCodeStreamEvent,
} from "@zcode/shared";

export function normalizeBotElicitationQuestions(
  event: Extract<ZCodeStreamEvent, { type: "elicitation_request" }>,
  locale: Locale | undefined,
): ZCodeElicitationQuestion[] {
  const schema = isRecord(event.schema) ? event.schema : null;
  const isPlanApproval = schema?.interaction === "plan_approval";
  if (isPlanApproval) {
    return [
      {
        question: msg(locale, "planApprovalTitle"),
        header: msg(locale, "planApprovalHeader"),
        options: [
          {
            value: "approve",
            label: msg(locale, "planApprovalApprove"),
            description: msg(locale, "planApprovalApproveDescription"),
          },
        ],
      },
    ];
  }
  const sourceQuestions =
    event.questions && event.questions.length > 0
      ? event.questions
      : [
          {
            question: event.message,
            header: event.header ?? event.message,
            options: event.options,
            ...(event.multiSelect ? { multiSelect: true } : {}),
          },
        ];
  return sourceQuestions.map((question) => ({
    question: question.question,
    header: question.header || question.question,
    options: question.options.map((option) => ({
      value: option.value,
      label: option.label || option.value,
      description: option.description,
    })),
    ...(question.multiSelect ? { multiSelect: true } : {}),
  }));
}

export function readBotElicitationRenderContext(
  event: Extract<ZCodeStreamEvent, { type: "elicitation_request" }>,
): BotPendingElicitation["renderContext"] {
  const schema = isRecord(event.schema) ? event.schema : null;
  if (
    schema?.interaction !== "plan_approval" ||
    typeof schema.plan !== "string" ||
    !schema.plan.trim()
  ) {
    return undefined;
  }
  return { kind: "plan_approval", plan: schema.plan.trim() };
}

export function createPendingElicitationSchema(
  pending: BotPendingElicitation,
): Record<string, unknown> | undefined {
  return pending.renderContext?.kind === "plan_approval"
    ? { interaction: "plan_approval", plan: pending.renderContext.plan }
    : undefined;
}

export function getElicitationAnswerKey(questionIndex: number): string {
  return String(questionIndex);
}

export function readElicitationAnswerValues(
  pending: BotPendingElicitation,
  questionIndex: number,
): string[] {
  return pending.answers[getElicitationAnswerKey(questionIndex)] ?? [];
}

export function getPendingElicitationSelectionToken(pending: BotPendingElicitation): string {
  return createHash("sha256")
    .update(
      [pending.taskId, pending.runId, pending.requestId, pending.currentQuestionIndex].join("::"),
    )
    .digest("hex")
    .slice(0, 12);
}

export function getPendingElicitationSkipOptionId(pending: BotPendingElicitation): string {
  return `${BOT_ELICITATION_SKIP_OPTION_ID}:${getPendingElicitationSelectionToken(pending)}`;
}

export function parseElicitationResponseValue(value: string): {
  token?: string;
  value: string;
} {
  const trimmed = value.trim();
  const [maybeToken, ...rest] = trimmed.split(/\s+/u);
  if (maybeToken && rest.length > 0 && /^[a-f0-9]{12}$/iu.test(maybeToken)) {
    return { token: maybeToken.toLowerCase(), value: rest.join(" ") };
  }
  return { value: trimmed };
}

export function parseElicitationFormValues(value: string): string[] | null {
  if (!value.startsWith(BOT_ELICITATION_FORM_VALUE_PREFIX)) {
    return null;
  }
  const encoded = value.slice(BOT_ELICITATION_FORM_VALUE_PREFIX.length);
  try {
    const parsed = JSON.parse(decodeURIComponent(encoded)) as unknown;
    const values = Array.isArray(parsed) ? parsed : [parsed];
    return values.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
  } catch {
    return [];
  }
}

export function mergeElicitationFormValues(
  question: ZCodeElicitationQuestion,
  selectedValues: readonly string[],
  formValues: readonly string[],
): string[] {
  const customValues = formValues.filter(Boolean);
  if (!question.multiSelect) {
    return customValues.length > 0 ? customValues.slice(0, 1) : selectedValues.slice(0, 1);
  }
  const merged: string[] = [];
  for (const value of [...selectedValues, ...customValues]) {
    if (!value || merged.includes(value)) {
      continue;
    }
    merged.push(value);
  }
  return merged;
}

export function toggleElicitationCustomAnswerExpanded(
  pending: BotPendingElicitation,
): BotPendingElicitation {
  const current = new Set(pending.expandedCustomAnswerQuestionIndexes ?? []);
  if (current.has(pending.currentQuestionIndex)) {
    current.delete(pending.currentQuestionIndex);
  } else {
    current.add(pending.currentQuestionIndex);
  }
  return {
    ...pending,
    expandedCustomAnswerQuestionIndexes: [...current].sort((left, right) => left - right),
  };
}

export function resolveElicitationQuestionValue(
  question: ZCodeElicitationQuestion,
  value: string,
  options: { includeSubmit?: boolean } = {},
): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  const normalized = normalizeText(trimmed);
  if (
    question.multiSelect &&
    options.includeSubmit !== false &&
    ["submit", "done", "完成", "提交", BOT_ELICITATION_SUBMIT_OPTION_ID].includes(normalized)
  ) {
    return BOT_ELICITATION_SUBMIT_OPTION_ID;
  }
  const option = resolveOptionByValue(
    question.options.map((item) => ({ id: item.value, label: item.label })),
    trimmed,
  );
  if (option) {
    return option.id;
  }
  const index = Number.parseInt(trimmed, 10);
  if (
    question.multiSelect &&
    options.includeSubmit !== false &&
    /^[1-9]\d*$/u.test(trimmed) &&
    index === question.options.length + 1
  ) {
    return BOT_ELICITATION_SUBMIT_OPTION_ID;
  }
  return trimmed;
}

export function isPendingElicitationOwnedByActor(
  pending: BotPendingElicitation,
  actor: BotActor,
): boolean {
  return (
    !pending.actorKey ||
    pending.actorKey === getActorContextKey(actor) ||
    (actor.chatType === "group" &&
      pending.actorKey.startsWith(`${actor.botId}::${actor.provider}::${actor.chatId}::`))
  );
}

export function buildBotElicitationContent(
  pending: BotPendingElicitation,
  answers: BotPendingElicitation["answers"] = pending.answers,
): Record<string, unknown> {
  // 修复原因：Bot 与桌面共用“缺少 key 表示跳过”的问答契约；未答题不能写成
  // 空字符串，否则 Agent 会把它误判为用户提供的偏好。
  const answerEntries = pending.questions.flatMap((question, index) => {
    const values = answers[getElicitationAnswerKey(index)] ?? [];
    const text = values.join(", ").trim();
    return text ? [[question.question, text]] : [];
  });
  const content: Record<string, unknown> = {
    answers: Object.fromEntries(answerEntries),
  };
  pending.questions.forEach((question, index) => {
    const values = answers[getElicitationAnswerKey(index)] ?? [];
    if (values.length > 0) {
      content[`answer_${index}`] = question.multiSelect ? values : values[0];
    }
  });
  if (pending.questions.length === 1) {
    const values = answers[getElicitationAnswerKey(0)] ?? [];
    if (values.length > 0) {
      content.answer = pending.questions[0]?.multiSelect ? values : values[0];
    }
  }
  return content;
}

export function createBotElicitationRequestSnapshot(
  pending: BotPendingElicitation,
): ZCodeElicitationRequest {
  const currentQuestion = pending.questions[pending.currentQuestionIndex] ?? pending.questions[0];
  const answerDrafts = Object.fromEntries(
    Object.entries(pending.answers).map(([index, values]) => [`answer_${index}`, values]),
  );
  return {
    type: "elicitation_request",
    taskId: pending.taskId,
    traceId: pending.runId,
    requestId: pending.requestId,
    ...(pending.origin ? { origin: pending.origin } : {}),
    message: currentQuestion?.question ?? "",
    header: currentQuestion?.header,
    options: currentQuestion?.options ?? [],
    ...(currentQuestion?.multiSelect ? { multiSelect: true } : {}),
    questions: pending.questions,
    currentQuestionIndex: pending.currentQuestionIndex,
    answerDrafts,
    ...(createPendingElicitationSchema(pending)
      ? { schema: createPendingElicitationSchema(pending) }
      : {}),
  };
}

export function formatBotElicitationTitle(
  pending: BotPendingElicitation,
  locale: Locale | undefined,
): string {
  const question = pending.questions[pending.currentQuestionIndex];
  if (!question) {
    return pending.requestId;
  }
  const isCustomAnswerExpanded =
    pending.expandedCustomAnswerQuestionIndexes?.includes(pending.currentQuestionIndex) === true;
  if (pending.renderContext?.kind === "plan_approval") {
    // Bugfix: Feishu 卡片能直接消费 schema.plan，但 Telegram/微信只渲染 message.text。
    // 在共享出站标题中投影完整计划，确保所有纯文本渠道都保留审批上下文。
    return [
      pending.renderContext.plan,
      "------",
      msg(locale, "planApprovalTitle"),
      isCustomAnswerExpanded ? msg(locale, "elicitationCustomPlaceholder") : null,
    ]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join("\n\n");
  }
  const parts = [
    pending.questions.length > 1
      ? `${pending.currentQuestionIndex + 1}/${pending.questions.length}`
      : null,
    question.header && question.header !== question.question ? question.header : null,
    question.question,
    question.multiSelect ? msg(locale, "elicitationMultiSelectHint") : null,
    isCustomAnswerExpanded ? msg(locale, "elicitationCustomPlaceholder") : null,
    msg(locale, "elicitationTextHint"),
  ].filter((part): part is string => typeof part === "string" && part.length > 0);
  return parts.join("\n");
}

export function createBotElicitationSelection(
  pending: BotPendingElicitation,
  locale: Locale | undefined,
): SelectionPrompt {
  const question = pending.questions[pending.currentQuestionIndex];
  const selectedValues = new Set(
    readElicitationAnswerValues(pending, pending.currentQuestionIndex),
  );
  const options: SelectionPrompt["options"] =
    question?.options.map((option) => ({
      id: option.value,
      label: question.multiSelect
        ? `${selectedValues.has(option.value) ? "[x]" : "[ ]"} ${option.label}`
        : option.label,
      // Plan approval 的说明属于语义元数据；纯文本渠道只展示批准/自定义两个动作，
      // 避免把“退出计划模式”展开成额外正文，保持与 Feishu 卡片一致。
      description:
        pending.renderContext?.kind === "plan_approval" ? undefined : option.description,
    })) ?? [];
  if (pending.renderContext?.kind === "plan_approval") {
    // Bugfix: Feishu provider 会自行补自定义回答表单，但 Telegram/微信依赖共享 selection。
    // Plan approval 必须在这里补入口，避免非卡片渠道只能批准、无法提交修改意见。
    options.push({
      id: BOT_ELICITATION_CUSTOM_OPTION_ID,
      label: msg(locale, "elicitationCustomOption"),
    });
  }
  if (question?.multiSelect) {
    options.push({
      id: BOT_ELICITATION_SUBMIT_OPTION_ID,
      label: msg(locale, "elicitationSubmitOption"),
    });
  } else if (question) {
    options.push({
      id: getPendingElicitationSkipOptionId(pending),
      label: msg(locale, "elicitationSkipOption"),
    });
  }
  return {
    id: `elicitation-${pending.requestId}-${pending.currentQuestionIndex}`,
    token: getPendingElicitationSelectionToken(pending),
    title: formatBotElicitationTitle(pending, locale),
    action: "elicitation.respond",
    options,
  };
}

export function createCompletedElicitationOutbound(
  actor: BotActor,
  pending: BotPendingElicitation,
  locale: Locale | undefined,
  action: "accept" | "decline" | "cancel",
): BotOutboundMessage {
  const status = action === "cancel" ? "cancelled" : "completed";
  return createOutbound(
    actor,
    msg(locale, action === "accept" ? "elicitationSubmitted" : "elicitationCancelled"),
    undefined,
    {
      locale,
      elicitation: {
        requestId: pending.requestId,
        taskId: pending.taskId,
        runId: pending.runId,
        currentQuestionIndex: Math.max(0, pending.questions.length - 1),
        questions: pending.questions,
        answers: pending.answers,
        status,
        ...(createPendingElicitationSchema(pending)
          ? { schema: createPendingElicitationSchema(pending) }
          : {}),
      },
    },
  );
}
