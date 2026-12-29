// ActionResult 严格消费与 value_readback 读回判定。
import type {
  CuaActionResult,
  CuaActionResultStatus,
  CuaValueReadback,
  CuaValueReadbackSource,
} from "@zcode/shared";

export const CUA_CHROMIUM_ECHO_DELAYED_PUBLISH_MS = 400;

export interface CuaValueReadbackClassificationInput {
  readonly action: "type" | "set_value";
  readonly requested: string;
  readonly before?: string;
  /** ValuePattern 写后读回值。 */
  readonly after?: string;
  /** ValuePattern 不可用/不匹配时的 TextPattern 回退读回值。 */
  readonly textPatternAfter?: string;
  readonly source?: CuaValueReadbackSource;
  readonly insertionMode?: "replace" | "insert";
  /** Chromium 只回显文本节点，按降级处理并延迟发布。 */
  readonly chromiumEcho?: boolean;
  readonly delayedPublishMs?: number;
}

function matchForReplace(after: string | undefined, requested: string): {
  match: CuaValueReadback["match"];
  verified: boolean;
} {
  if (after === undefined) return { match: "none", verified: false };
  if (after === requested) return { match: "replaced", verified: true };
  return { match: "mismatch", verified: false };
}

function matchForInsert(
  after: string | undefined,
  before: string | undefined,
  requested: string,
): { match: CuaValueReadback["match"]; verified: boolean } {
  if (after === undefined) return { match: "none", verified: false };
  if (after === before) return { match: "unchanged", verified: false };
  if (after.includes(requested)) return { match: "inserted", verified: true };
  return { match: "mismatch", verified: false };
}

/**
 * 写前/写后读回：
 * - set_value/replace：after === requested 才算 replaced；
 * - type/insert：写后 changed 且 contains(requested) 才算 inserted；
 * - ValuePattern 不可用或不匹配时回退 TextPattern；
 * - Chromium echo 降级为 degraded + 400ms 延迟发布。
 */
export function classifyValueReadback(input: CuaValueReadbackClassificationInput): CuaValueReadback {
  const insertionMode = input.insertionMode ?? (input.action === "set_value" ? "replace" : "replace");
  const primarySource: CuaValueReadbackSource =
    input.source ?? (input.action === "set_value" ? "value_pattern" : "value_pattern");
  const evaluate = (after: string | undefined, before?: string) =>
    insertionMode === "insert"
      ? matchForInsert(after, before ?? input.before, input.requested)
      : matchForReplace(after, input.requested);

  if (input.chromiumEcho === true) {
    const after = input.after;
    const contains = after !== undefined && after.includes(input.requested);
    return {
      verified: contains,
      source: "chromium_echo",
      match: contains ? "contains" : after === undefined ? "none" : "mismatch",
      ...(input.before !== undefined ? { before: truncateReadback(input.before) } : {}),
      ...(after !== undefined ? { after: truncateReadback(after) } : {}),
      requested: truncateReadback(input.requested),
      delayedPublishMs: input.delayedPublishMs ?? CUA_CHROMIUM_ECHO_DELAYED_PUBLISH_MS,
      degraded: true,
    };
  }

  let source = primarySource;
  let after = input.after;
  let outcome = evaluate(after);
  if (!outcome.verified && input.textPatternAfter !== undefined) {
    source = "text_pattern";
    after = input.textPatternAfter;
    outcome = evaluate(after);
  }
  return {
    verified: outcome.verified,
    source,
    match: outcome.match,
    ...(input.before !== undefined ? { before: truncateReadback(input.before) } : {}),
    ...(after !== undefined ? { after: truncateReadback(after) } : {}),
    requested: truncateReadback(input.requested),
    ...(input.delayedPublishMs !== undefined ? { delayedPublishMs: input.delayedPublishMs } : {}),
  };
}

function truncateReadback(value: string): string {
  return value.length > 4096 ? value.slice(0, 4096) : value;
}

export type CuaActionResultConsumption = {
  /** 动作是否可视为成功确认（仅 confirmed）。 */
  readonly confirmed: boolean;
  /** 调用方是否可以继续下一步。 */
  readonly canContinue: boolean;
  /** 已发送或状态不确定：调用方绝不可自动重放同一动作。 */
  readonly mustNotReplay: boolean;
  /** 结构化停止/继续依据。 */
  readonly reason:
    | "confirmed"
    | "pending"
    | "unverifiable"
    | "suspected_noop"
    | "refused"
    | "possibly_sent";
};

/**
 * 严格消费 ActionResult：
 * - confirmed 才可继续；
 * - pending / unverifiable / suspected_noop / refused 一律停止推进，且绝不自动重放；
 * - possiblySent=true 同样绝不自动重放（即使状态标成 confirmed 也不允许重放）。
 */
export function consumeActionResult(result: CuaActionResult): CuaActionResultConsumption {
  if (result.possiblySent) {
    return {
      confirmed: result.status === "confirmed",
      canContinue: result.status === "confirmed",
      mustNotReplay: true,
      reason: result.status === "confirmed" ? "confirmed" : "possibly_sent",
    };
  }
  switch (result.status) {
    case "confirmed":
      return { confirmed: true, canContinue: true, mustNotReplay: false, reason: "confirmed" };
    case "pending":
      return { confirmed: false, canContinue: false, mustNotReplay: true, reason: "pending" };
    case "unverifiable":
      return { confirmed: false, canContinue: false, mustNotReplay: true, reason: "unverifiable" };
    case "suspected_noop":
      return { confirmed: false, canContinue: false, mustNotReplay: true, reason: "suspected_noop" };
    case "refused":
      return { confirmed: false, canContinue: false, mustNotReplay: true, reason: "refused" };
  }
}

/** 任何状态下都不允许自动重放：possibly_sent 与非 confirmed 结果都返回 false。 */
export function shouldAutoReplayActionResult(_result: CuaActionResult): boolean {
  return false;
}

export function isTerminalActionResultStatus(status: CuaActionResultStatus): boolean {
  return status === "confirmed" || status === "refused" || status === "suspected_noop";
}
