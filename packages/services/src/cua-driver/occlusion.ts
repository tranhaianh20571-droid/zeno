// 目标点遮挡查询：基于 cua-driver Z-order/bounds 同源窗口列表，排除自身 overlay / 小浮窗 / 画笔窗口。
import type { CuaOcclusionCheckRequest, CuaOcclusionCheckResult } from "@zcode/shared";
import { isPointInPhysicalRect } from "./dip.js";
import type { CuaPhysicalRect } from "@zcode/shared";

export type CuaWindowRole = "overlay" | "miniWindow" | "inkWindow" | "normal";

/** Z-order 条目：数组顺序按 z 序从上到下（索引 0 最上层）。 */
export interface CuaWindowZOrderEntry {
  readonly hwnd: number;
  readonly pid?: number;
  readonly bounds: CuaPhysicalRect;
  readonly visible?: boolean;
  readonly minimized?: boolean;
  readonly className?: string;
  readonly role?: CuaWindowRole;
}

export interface CuaOcclusionSnapshot {
  /** 从上到下（最顶层在前）的窗口列表。 */
  readonly windows: readonly CuaWindowZOrderEntry[];
}

export const CUA_OCCLUSION_UNCERTAIN_GRACE_MS = 300;

function isExcluded(entry: CuaWindowZOrderEntry, request: CuaOcclusionCheckRequest): boolean {
  if (request.excludeHwnds?.includes(entry.hwnd)) return true;
  if (entry.role && entry.role !== "normal" && request.excludeRoles?.includes(entry.role)) {
    return true;
  }
  return false;
}

/**
 * 纯函数遮挡判定：
 * - 目标不存在 → no_target；
 * - 目标点被更高 z 序、可见且未最小化的普通窗口覆盖 → occluded；
 * - 覆盖窗口是排除的自身 overlay / 小浮窗 / 画笔 → 不视为遮挡；
 * - 目标点只被排除角色窗口命中，且目标本身不可见/最小化 → uncertain。
 */
export function isTargetPointVisible(
  request: CuaOcclusionCheckRequest,
  snapshot: CuaOcclusionSnapshot,
  now: number = Date.now(),
): CuaOcclusionCheckResult {
  const { targetHwnd, screenX, screenY } = request;
  const targetIndex = snapshot.windows.findIndex((entry) => entry.hwnd === targetHwnd);
  if (targetIndex < 0) {
    return {
      visible: false,
      reason: "no_target",
      targetHwnd,
      checkedAt: now,
    };
  }
  const target = snapshot.windows[targetIndex]!;
  if (target.minimized === true) {
    return {
      visible: false,
      reason: "uncertain",
      targetHwnd,
      graceUntil: now + CUA_OCCLUSION_UNCERTAIN_GRACE_MS,
      checkedAt: now,
    };
  }
  const point = { x: screenX, y: screenY };
  for (let index = 0; index < targetIndex; index += 1) {
    const entry = snapshot.windows[index]!;
    if (entry.visible === false || entry.minimized === true) continue;
    if (!isPointInPhysicalRect(point, entry.bounds)) continue;
    if (isExcluded(entry, request)) continue;
    return {
      visible: false,
      reason: "occluded",
      targetHwnd,
      occludingHwnd: entry.hwnd,
      checkedAt: now,
    };
  }
  // 目标自身被排除角色覆盖（例如我们自己的 overlay 位于目标上方）不构成遮挡。
  return {
    visible: true,
    reason: "visible",
    targetHwnd,
    checkedAt: now,
  };
}

/** 若命中点是自身排除窗口，返回对应排除原因（供调用方诊断，不改变可见性判定）。 */
export function classifyExcludedSelfWindow(
  request: CuaOcclusionCheckRequest,
  snapshot: CuaOcclusionSnapshot,
): "excluded_self_overlay" | "excluded_mini_window" | "excluded_ink_window" | undefined {
  const point = { x: request.screenX, y: request.screenY };
  for (const entry of snapshot.windows) {
    if (!isPointInPhysicalRect(point, entry.bounds)) continue;
    if (entry.visible === false || entry.minimized === true) continue;
    const excludedByHwnd = request.excludeHwnds?.includes(entry.hwnd) === true;
    const excludedByRole =
      entry.role !== undefined &&
      entry.role !== "normal" &&
      request.excludeRoles?.includes(entry.role) === true;
    if (!excludedByHwnd && !excludedByRole) continue;
    if (entry.role === "miniWindow") return "excluded_mini_window";
    if (entry.role === "inkWindow") return "excluded_ink_window";
    return "excluded_self_overlay";
  }
  return undefined;
}

export interface CuaOcclusionEvaluatorOptions {
  /** 读取当前窗口 Z-order 快照；失败/缺失按不确定态处理。 */
  loadSnapshot: (request: CuaOcclusionCheckRequest) => Promise<CuaOcclusionSnapshot | undefined>;
  now?: () => number;
  /** 不确定态宽限（默认 300ms）。 */
  uncertainGraceMs?: number;
}

/**
 * 带缓存的遮挡查询：
 * - 结果缓存到动作结束（`endAction()` 清空），避免逐动作重复查 Z-order（目标 < 0.5ms）；
 * - 不确定态（快照读取失败/目标缺失）在 300ms 宽限内返回 uncertain，宽限后按不可见处理。
 */
export class CuaOcclusionEvaluator {
  private readonly cache = new Map<string, CuaOcclusionCheckResult>();
  private readonly now: () => number;
  private readonly uncertainGraceMs: number;

  constructor(private readonly options: CuaOcclusionEvaluatorOptions) {
    this.now = options.now ?? Date.now;
    this.uncertainGraceMs = options.uncertainGraceMs ?? CUA_OCCLUSION_UNCERTAIN_GRACE_MS;
  }

  async check(request: CuaOcclusionCheckRequest): Promise<CuaOcclusionCheckResult> {
    const key = this.cacheKey(request);
    const cached = this.cache.get(key);
    const now = this.now();
    if (cached) {
      if (cached.reason !== "uncertain") return cached;
      if (cached.graceUntil !== undefined && now < cached.graceUntil) return cached;
      // 宽限已过：不确定态按不可见（fail-closed）处理，避免把输入投到不可见目标。
      return {
        visible: false,
        reason: "uncertain",
        ...(cached.targetHwnd !== undefined ? { targetHwnd: cached.targetHwnd } : {}),
        checkedAt: now,
      };
    }
    let snapshot: CuaOcclusionSnapshot | undefined;
    try {
      snapshot = await this.options.loadSnapshot(request);
    } catch {
      snapshot = undefined;
    }
    const result = snapshot
      ? isTargetPointVisible(request, snapshot, now)
      : {
          visible: false,
          reason: "uncertain" as const,
          targetHwnd: request.targetHwnd,
          graceUntil: now + this.uncertainGraceMs,
          checkedAt: now,
        };
    const normalized: CuaOcclusionCheckResult =
      result.reason === "uncertain" && result.graceUntil === undefined
        ? { ...result, graceUntil: now + this.uncertainGraceMs }
        : result;
    this.cache.set(key, normalized);
    return normalized;
  }

  /** 动作结束：清空缓存，下一次动作重新探测。 */
  endAction(): void {
    this.cache.clear();
  }

  private cacheKey(request: CuaOcclusionCheckRequest): string {
    const excludes = [...(request.excludeHwnds ?? [])].sort((a, b) => a - b).join(",");
    const roles = [...(request.excludeRoles ?? [])].sort().join(",");
    return `${request.targetHwnd}:${request.screenX}:${request.screenY}:${excludes}:${roles}`;
  }
}
