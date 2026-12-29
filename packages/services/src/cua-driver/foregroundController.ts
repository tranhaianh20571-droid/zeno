// 前台授权与条件恢复纯控制器：授权绑定 taskId + 动作/步骤；恢复三条件/长文本不恢复/排水与节拍/用户让权。
import type {
  CuaForegroundGrant,
  CuaForegroundGrantRequest,
  CuaPoint,
} from "@zcode/shared";

export const FOREGROUND_KEYBOARD_DRAIN_MS = 120;
export const FOREGROUND_TEXT_CHAR_INTERVAL_MS = 4;
export const FOREGROUND_TEXT_DRAIN_PER_CHAR_MS = 20;
export const FOREGROUND_LONG_TEXT_UTF16_THRESHOLD = 50;
export const FOREGROUND_USER_YIELD_MOUSE_DISTANCE_PX = 24;
export const FOREGROUND_GRANT_DEFAULT_TTL_MS = 60_000;

export type CuaForegroundGrantValidation =
  | { readonly ok: true; readonly grant: CuaForegroundGrant }
  | {
      readonly ok: false;
      readonly reason:
        | "missing"
        | "unknown"
        | "task_mismatch"
        | "action_mismatch"
        | "step_mismatch"
        | "expired"
        | "consumed"
        | "revoked";
    };

export interface CuaForegroundGrantControllerOptions {
  now?: () => number;
  idFactory?: () => string;
  defaultTtlMs?: number;
}

/** 前台授权登记表：只能由权限层签发，绑定 taskId + actionKey + stepIndex，不可复用给其他任务。 */
export class CuaForegroundGrantController {
  private readonly grants = new Map<string, CuaForegroundGrant>();
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly defaultTtlMs: number;

  constructor(options: CuaForegroundGrantControllerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? (() => `fg_${Math.random().toString(36).slice(2)}_${Date.now()}`);
    this.defaultTtlMs = options.defaultTtlMs ?? FOREGROUND_GRANT_DEFAULT_TTL_MS;
  }

  issue(request: CuaForegroundGrantRequest): CuaForegroundGrant {
    const issuedAt = this.now();
    const ttlMs = request.ttlMs ?? this.defaultTtlMs;
    const grant: CuaForegroundGrant = {
      grantId: this.idFactory(),
      taskId: request.taskId,
      actionKey: request.actionKey,
      stepIndex: request.stepIndex,
      reason: request.reason,
      issuedAt,
      expiresAt: issuedAt + ttlMs,
    };
    this.grants.set(grant.grantId, grant);
    return grant;
  }

  validate(input: {
    grantId: string | undefined;
    taskId: string | undefined;
    actionKey: string;
    stepIndex: number;
  }): CuaForegroundGrantValidation {
    if (!input.grantId) return { ok: false, reason: "missing" };
    const grant = this.grants.get(input.grantId);
    if (!grant) return { ok: false, reason: "unknown" };
    if (grant.revokedAt !== undefined) return { ok: false, reason: "revoked" };
    if (grant.consumedAt !== undefined) return { ok: false, reason: "consumed" };
    if (grant.expiresAt !== undefined && this.now() > grant.expiresAt) {
      return { ok: false, reason: "expired" };
    }
    if (!input.taskId || grant.taskId !== input.taskId) return { ok: false, reason: "task_mismatch" };
    if (grant.actionKey !== input.actionKey) return { ok: false, reason: "action_mismatch" };
    if (grant.stepIndex !== input.stepIndex) return { ok: false, reason: "step_mismatch" };
    return { ok: true, grant };
  }

  consume(grantId: string): CuaForegroundGrant | undefined {
    const grant = this.grants.get(grantId);
    if (!grant || grant.consumedAt !== undefined || grant.revokedAt !== undefined) return undefined;
    const consumed: CuaForegroundGrant = { ...grant, consumedAt: this.now() };
    this.grants.set(grantId, consumed);
    return consumed;
  }

  revoke(grantId: string): void {
    const grant = this.grants.get(grantId);
    if (!grant) return;
    this.grants.set(grantId, { ...grant, revokedAt: this.now() });
  }

  revokeTask(taskId: string): void {
    const revokedAt = this.now();
    for (const [grantId, grant] of this.grants) {
      if (grant.taskId === taskId) this.grants.set(grantId, { ...grant, revokedAt });
    }
  }

  prune(): void {
    const now = this.now();
    for (const [grantId, grant] of this.grants) {
      if (grant.expiresAt !== undefined && now > grant.expiresAt) this.grants.delete(grantId);
    }
  }
}

/** 文本排水时长：max(120, n×20)ms（n 为 UTF-16 长度）。 */
export function computeTextDrainMs(text: string): number {
  return Math.max(
    FOREGROUND_KEYBOARD_DRAIN_MS,
    text.length * FOREGROUND_TEXT_DRAIN_PER_CHAR_MS,
  );
}

/** 键盘动作排水时长（固定 120ms）。 */
export function computeKeyboardDrainMs(): number {
  return FOREGROUND_KEYBOARD_DRAIN_MS;
}

/** >50 个 UTF-16 单位的长文本完成后不恢复原前台窗口。 */
export function isLongTextWithoutRestore(textOrLength: string | number): boolean {
  const length = typeof textOrLength === "number" ? textOrLength : textOrLength.length;
  return length > FOREGROUND_LONG_TEXT_UTF16_THRESHOLD;
}

export interface CuaRestoreEvaluationInput {
  /** 动作开始前的原前台窗口 HWND。 */
  previousHwnd: number | null | undefined;
  /** 本次前台动作的目标窗口 HWND（精确 HWND gate，同 PID 兄弟窗不算命中）。 */
  targetHwnd: number;
  /** 目标根窗口 HWND（restore 时用于排除 prev == targetRoot）。 */
  targetRootHwnd: number;
  /** 此刻实际前台窗口 HWND。 */
  currentForegroundHwnd: number | null | undefined;
  /** 本次输入文本的 UTF-16 长度（键盘/文本动作）。 */
  textLengthUtf16?: number;
  /** 用户切窗或移动物理鼠标 >24px 已让权。 */
  userYielded?: boolean;
}

/**
 * 条件恢复三条件：
 * 1. prev 有效（存在且 > 0）；
 * 2. prev ≠ 目标根窗；
 * 3. 此刻前台仍 == 目标根窗（精确 HWND 比较）。
 * 另加：用户已让权不恢复；>50 UTF-16 长文本不恢复。
 */
export function shouldRestorePreviousForeground(input: CuaRestoreEvaluationInput): boolean {
  if (input.userYielded === true) return false;
  if (input.textLengthUtf16 !== undefined && isLongTextWithoutRestore(input.textLengthUtf16)) {
    return false;
  }
  const previous = input.previousHwnd;
  if (previous === null || previous === undefined || previous <= 0) return false;
  if (previous === input.targetRootHwnd) return false;
  if (input.currentForegroundHwnd !== input.targetHwnd) return false;
  return true;
}

/** 用户移动物理鼠标超过 24px → 立刻让权。 */
export function hasUserMovedMouseBeyondYieldThreshold(
  origin: CuaPoint,
  current: CuaPoint,
  thresholdPx: number = FOREGROUND_USER_YIELD_MOUSE_DISTANCE_PX,
): boolean {
  const dx = current.x - origin.x;
  const dy = current.y - origin.y;
  return Math.hypot(dx, dy) > thresholdPx;
}

export interface CuaForegroundActionSession {
  readonly previousHwnd: number | null;
  readonly targetHwnd: number;
  readonly targetRootHwnd: number;
  readonly mouseOrigin: CuaPoint | undefined;
  readonly startedAt: number;
  windowSwitched: boolean;
  mouseYielded: boolean;
}

export function createForegroundActionSession(input: {
  previousHwnd: number | null;
  targetHwnd: number;
  targetRootHwnd: number;
  mouseOrigin?: CuaPoint;
  startedAt?: number;
}): CuaForegroundActionSession {
  return {
    previousHwnd: input.previousHwnd,
    targetHwnd: input.targetHwnd,
    targetRootHwnd: input.targetRootHwnd,
    mouseOrigin: input.mouseOrigin,
    startedAt: input.startedAt ?? 0,
    windowSwitched: false,
    mouseYielded: false,
  };
}

/**
 * 前台动作进行中监测：用户切窗（此刻前台 != 目标根窗）或移动物理鼠标 >24px 立刻让权。
 * 返回 true 表示已让权，调用方必须立即停止后续前台输入并跳过恢复。
 */
export function evaluateForegroundYield(
  session: CuaForegroundActionSession,
  observation: { currentForegroundHwnd: number | null | undefined; currentMouse?: CuaPoint },
): boolean {
  if (session.windowSwitched || session.mouseYielded) return true;
  if (
    observation.currentForegroundHwnd !== session.targetRootHwnd &&
    observation.currentForegroundHwnd !== session.targetHwnd
  ) {
    session.windowSwitched = true;
    return true;
  }
  if (
    session.mouseOrigin &&
    observation.currentMouse &&
    hasUserMovedMouseBeyondYieldThreshold(session.mouseOrigin, observation.currentMouse)
  ) {
    session.mouseYielded = true;
    return true;
  }
  return false;
}

/** 按字符 4ms 节拍注入文本（返回每字符延迟，供调用方调度；纯函数便于测试）。 */
export function buildTextInjectionSchedule(text: string): {
  readonly charCount: number;
  readonly charIntervalMs: number;
  readonly drainMs: number;
  readonly restoreAllowed: boolean;
} {
  return {
    charCount: text.length,
    charIntervalMs: FOREGROUND_TEXT_CHAR_INTERVAL_MS,
    drainMs: computeTextDrainMs(text),
    restoreAllowed: !isLongTextWithoutRestore(text),
  };
}
