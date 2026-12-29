import { describe, expect, it, vi } from "vitest";
import {
  CuaOcclusionEvaluator,
  isTargetPointVisible,
  type CuaOcclusionSnapshot,
} from "../src/cua-driver/occlusion.js";
import {
  dipRectToPhysicalRect,
  dipToPhysicalPoint,
  dpiToScaleFactor,
  isPointInPhysicalRect,
  physicalToDipPoint,
  physicalRectToDipRect,
} from "../src/cua-driver/dip.js";
import {
  CuaForegroundGrantController,
  buildTextInjectionSchedule,
  computeKeyboardDrainMs,
  computeTextDrainMs,
  createForegroundActionSession,
  evaluateForegroundYield,
  hasUserMovedMouseBeyondYieldThreshold,
  isLongTextWithoutRestore,
  shouldRestorePreviousForeground,
} from "../src/cua-driver/foregroundController.js";
import {
  classifyValueReadback,
  consumeActionResult,
  shouldAutoReplayActionResult,
} from "../src/cua-driver/actionResult.js";
import {
  CUA_DRAG_DWELL_MS,
  CUA_DRAG_STEP_INTERVAL_MS,
  CUA_DRAG_STEPS,
  CUA_UIPI_REFUSED_ERROR_CODE,
  WM_CHAR,
  WM_VSCROLL,
  isUipiBlocked,
  planWindowStepDelivery,
  type CuaDeliveryContext,
} from "../src/cua-driver/windowsDeliveryPolicy.js";
import {
  blendPremultipliedPixel,
  compositePremultipliedLayers,
  createFrameBinding,
  isDecorationWindow,
  resolvePopupOwnership,
  revalidateFrameBinding,
  synthesizeAppFrameSurface,
  type CuaWindowSurfaceDescriptor,
} from "../src/cua-driver/appFrameSurface.js";
import { applyWindowStateQuery, computeTreeDelta } from "../src/cua-driver/treeState.js";
import type { CuaWindowStep } from "@zcode/shared";

describe("DIP ↔ 物理像素换算", () => {
  it("支持 Per-Monitor DPI v2 缩放与负坐标虚拟桌面", () => {
    const context = { scaleFactor: dpiToScaleFactor(144), originX: -1920, originY: -200 };
    expect(context.scaleFactor).toBe(1.5);
    expect(dipToPhysicalPoint({ x: 100, y: 50 }, context)).toEqual({ x: -1770, y: -125 });
    expect(physicalToDipPoint({ x: -1770, y: -125 }, context)).toEqual({ x: 100, y: 50 });
    const physicalRect = dipRectToPhysicalRect(
      { left: 0, top: 0, right: 200, bottom: 100 },
      context,
    );
    expect(physicalRect).toEqual({ left: -1920, top: -200, right: -1620, bottom: -50 });
    expect(physicalRectToDipRect(physicalRect, context)).toEqual({
      left: 0,
      top: 0,
      right: 200,
      bottom: 100,
    });
    expect(isPointInPhysicalRect({ x: -1700, y: -100 }, physicalRect)).toBe(true);
    expect(isPointInPhysicalRect({ x: -1620, y: -100 }, physicalRect)).toBe(false);
  });
});

describe("目标点遮挡查询", () => {
  const snapshot: CuaOcclusionSnapshot = {
    windows: [
      { hwnd: 10, bounds: { left: 0, top: 0, right: 100, bottom: 100 }, role: "overlay" },
      { hwnd: 20, bounds: { left: 0, top: 0, right: 100, bottom: 100 }, role: "normal" },
      { hwnd: 30, bounds: { left: 200, top: 200, right: 400, bottom: 400 }, role: "normal" },
      { hwnd: 40, bounds: { left: 250, top: 250, right: 300, bottom: 300 }, role: "normal" },
      { hwnd: 50, bounds: { left: 500, top: 500, right: 600, bottom: 600 }, role: "normal" },
    ],
  };

  it("高 z 序普通窗口覆盖 → occluded；无覆盖 → visible；排除自身 overlay 后仍可见", () => {
    expect(
      isTargetPointVisible({ targetHwnd: 50, screenX: 550, screenY: 550 }, snapshot, 1),
    ).toMatchObject({ visible: true, reason: "visible", targetHwnd: 50 });
    // 目标 30 被上方的 20 覆盖（排除自身 overlay 后）→ occluded；目标 40 被上方的 30 覆盖。
    expect(
      isTargetPointVisible(
        { targetHwnd: 30, screenX: 50, screenY: 50, excludeRoles: ["overlay"] },
        snapshot,
        1,
      ),
    ).toMatchObject({ visible: false, reason: "occluded", occludingHwnd: 20 });
    expect(
      isTargetPointVisible({ targetHwnd: 40, screenX: 260, screenY: 260 }, snapshot, 1),
    ).toMatchObject({ visible: false, reason: "occluded", occludingHwnd: 30 });
    // 目标 20 被 overlay(10) 覆盖但排除 overlay → visible。
    expect(
      isTargetPointVisible(
        { targetHwnd: 20, screenX: 50, screenY: 50, excludeRoles: ["overlay"] },
        snapshot,
        1,
      ),
    ).toMatchObject({ visible: true, reason: "visible" });
    // 未排除 overlay 时 overlay 视为遮挡。
    expect(
      isTargetPointVisible({ targetHwnd: 20, screenX: 50, screenY: 50 }, snapshot, 1),
    ).toMatchObject({ visible: false, reason: "occluded", occludingHwnd: 10 });
    expect(
      isTargetPointVisible({ targetHwnd: 999, screenX: 1, screenY: 1 }, snapshot, 1),
    ).toMatchObject({ visible: false, reason: "no_target" });
  });

  it("排除小浮窗与画笔窗口：excludeHwnds / excludeRoles 均不构成遮挡", () => {
    const withSelfWindows: CuaOcclusionSnapshot = {
      windows: [
        { hwnd: 1, bounds: { left: 0, top: 0, right: 500, bottom: 500 }, role: "miniWindow" },
        { hwnd: 2, bounds: { left: 0, top: 0, right: 500, bottom: 500 }, role: "inkWindow" },
        { hwnd: 3, bounds: { left: 0, top: 0, right: 500, bottom: 500 }, role: "normal" },
      ],
    };
    expect(
      isTargetPointVisible(
        {
          targetHwnd: 3,
          screenX: 100,
          screenY: 100,
          excludeRoles: ["miniWindow", "inkWindow"],
        },
        withSelfWindows,
        1,
      ),
    ).toMatchObject({ visible: true, reason: "visible" });
    expect(
      isTargetPointVisible(
        { targetHwnd: 3, screenX: 100, screenY: 100, excludeHwnds: [1, 2] },
        withSelfWindows,
        1,
      ),
    ).toMatchObject({ visible: true, reason: "visible" });
  });

  it("结果缓存到动作结束；不确定态 300ms 宽限；endAction 清空缓存", async () => {
    let now = 1_000;
    const loadSnapshot = vi.fn(async () => snapshot);
    const evaluator = new CuaOcclusionEvaluator({ loadSnapshot, now: () => now });
    const request = { targetHwnd: 50, screenX: 550, screenY: 550 };
    await evaluator.check(request);
    await evaluator.check(request);
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
    evaluator.endAction();
    await evaluator.check(request);
    expect(loadSnapshot).toHaveBeenCalledTimes(2);

    const failing = new CuaOcclusionEvaluator({
      loadSnapshot: async () => {
        throw new Error("probe failed");
      },
      now: () => now,
    });
    const uncertain = await failing.check(request);
    expect(uncertain).toMatchObject({ visible: false, reason: "uncertain", graceUntil: 1_300 });
    now = 1_200;
    expect(await failing.check(request)).toMatchObject({ visible: false, reason: "uncertain" });
    now = 1_301;
    expect(await failing.check(request)).toMatchObject({ visible: false, reason: "uncertain" });
  });
});

describe("前台授权与条件恢复纯控制器", () => {
  it("授权绑定 taskId + 动作/步骤，不可复用给其他任务", () => {
    let now = 10_000;
    let id = 0;
    const controller = new CuaForegroundGrantController({ now: () => now, idFactory: () => `g${++id}` });
    const grant = controller.issue({
      taskId: "task-1",
      actionKey: "click:42",
      stepIndex: 2,
      reason: "action_confirm",
      ttlMs: 5_000,
    });
    expect(grant).toMatchObject({ grantId: "g1", taskId: "task-1", actionKey: "click:42", stepIndex: 2 });
    expect(
      controller.validate({ grantId: "g1", taskId: "task-1", actionKey: "click:42", stepIndex: 2 }),
    ).toMatchObject({ ok: true });
    expect(
      controller.validate({ grantId: "g1", taskId: "task-2", actionKey: "click:42", stepIndex: 2 }),
    ).toEqual({ ok: false, reason: "task_mismatch" });
    expect(
      controller.validate({ grantId: "g1", taskId: "task-1", actionKey: "click:43", stepIndex: 2 }),
    ).toEqual({ ok: false, reason: "action_mismatch" });
    expect(
      controller.validate({ grantId: "g1", taskId: "task-1", actionKey: "click:42", stepIndex: 1 }),
    ).toEqual({ ok: false, reason: "step_mismatch" });
    expect(
      controller.validate({ grantId: undefined, taskId: "task-1", actionKey: "click:42", stepIndex: 2 }),
    ).toEqual({ ok: false, reason: "missing" });
    expect(controller.consume("g1")).toMatchObject({ consumedAt: 10_000 });
    expect(
      controller.validate({ grantId: "g1", taskId: "task-1", actionKey: "click:42", stepIndex: 2 }),
    ).toEqual({ ok: false, reason: "consumed" });

    const expired = controller.issue({ taskId: "task-1", actionKey: "a", stepIndex: 0, reason: "user_confirmed", ttlMs: 100 });
    now = 10_101;
    expect(
      controller.validate({ grantId: expired.grantId, taskId: "task-1", actionKey: "a", stepIndex: 0 }),
    ).toEqual({ ok: false, reason: "expired" });

    const revoked = controller.issue({ taskId: "task-3", actionKey: "b", stepIndex: 0, reason: "worker_dispatch" });
    controller.revokeTask("task-3");
    expect(
      controller.validate({ grantId: revoked.grantId, taskId: "task-3", actionKey: "b", stepIndex: 0 }),
    ).toEqual({ ok: false, reason: "revoked" });
  });

  it("恢复三条件、长文本不恢复、排水与节拍常量", () => {
    const base = {
      previousHwnd: 111,
      targetHwnd: 222,
      targetRootHwnd: 222,
      currentForegroundHwnd: 222,
    };
    expect(shouldRestorePreviousForeground(base)).toBe(true);
    expect(shouldRestorePreviousForeground({ ...base, previousHwnd: null })).toBe(false);
    expect(shouldRestorePreviousForeground({ ...base, previousHwnd: 0 })).toBe(false);
    expect(shouldRestorePreviousForeground({ ...base, previousHwnd: 222 })).toBe(false);
    expect(shouldRestorePreviousForeground({ ...base, currentForegroundHwnd: 333 })).toBe(false);
    expect(shouldRestorePreviousForeground({ ...base, userYielded: true })).toBe(false);
    expect(shouldRestorePreviousForeground({ ...base, textLengthUtf16: 50 })).toBe(true);
    expect(shouldRestorePreviousForeground({ ...base, textLengthUtf16: 51 })).toBe(false);
    expect(isLongTextWithoutRestore("a".repeat(50))).toBe(false);
    expect(isLongTextWithoutRestore("a".repeat(51))).toBe(true);

    expect(computeKeyboardDrainMs()).toBe(120);
    expect(computeTextDrainMs("hello")).toBe(120);
    expect(computeTextDrainMs("a".repeat(10))).toBe(200);
    const schedule = buildTextInjectionSchedule("a".repeat(60));
    expect(schedule).toEqual({
      charCount: 60,
      charIntervalMs: 4,
      drainMs: 1_200,
      restoreAllowed: false,
    });
  });

  it("用户切窗或移动物理鼠标 >24px 立刻让权", () => {
    const session = createForegroundActionSession({
      previousHwnd: 1,
      targetHwnd: 222,
      targetRootHwnd: 222,
      mouseOrigin: { x: 100, y: 100 },
    });
    expect(evaluateForegroundYield(session, { currentForegroundHwnd: 222, currentMouse: { x: 120, y: 100 } })).toBe(false);
    expect(hasUserMovedMouseBeyondYieldThreshold({ x: 100, y: 100 }, { x: 125, y: 100 })).toBe(true);
    expect(evaluateForegroundYield(session, { currentForegroundHwnd: 222, currentMouse: { x: 125, y: 100 } })).toBe(true);
    expect(session.mouseYielded).toBe(true);

    const windowSession = createForegroundActionSession({
      previousHwnd: 1,
      targetHwnd: 222,
      targetRootHwnd: 222,
    });
    expect(evaluateForegroundYield(windowSession, { currentForegroundHwnd: 999 })).toBe(true);
    expect(windowSession.windowSwitched).toBe(true);
  });
});

describe("ActionResult 严格消费与 value_readback", () => {
  it("set_value/replace 需 after===requested；type/insert 需 changed+contains；ValuePattern→TextPattern 回退", () => {
    expect(
      classifyValueReadback({ action: "set_value", requested: "hello", after: "hello", before: "old" }),
    ).toMatchObject({ verified: true, match: "replaced", source: "value_pattern" });
    expect(
      classifyValueReadback({ action: "set_value", requested: "hello", after: "hell", before: "old" }),
    ).toMatchObject({ verified: false, match: "mismatch" });
    expect(
      classifyValueReadback({ action: "type", insertionMode: "insert", requested: " world", before: "hello", after: "hello world" }),
    ).toMatchObject({ verified: true, match: "inserted" });
    expect(
      classifyValueReadback({ action: "type", insertionMode: "insert", requested: "x", before: "hello", after: "hello" }),
    ).toMatchObject({ verified: false, match: "unchanged" });
    expect(
      classifyValueReadback({
        action: "set_value",
        requested: "hello",
        after: "wrong",
        textPatternAfter: "hello",
      }),
    ).toMatchObject({ verified: true, source: "text_pattern", match: "replaced" });
  });

  it("Chromium echo 降级并 400ms 延迟发布", () => {
    const readback = classifyValueReadback({
      action: "type",
      requested: "abc",
      chromiumEcho: true,
      after: "xabc",
    });
    expect(readback).toMatchObject({
      verified: true,
      source: "chromium_echo",
      match: "contains",
      degraded: true,
      delayedPublishMs: 400,
    });
  });

  it("非 confirmed 一律停止推进；possiblySent 绝不自动重放", () => {
    expect(consumeActionResult({ status: "confirmed", deliveryMode: "background", path: "uia", possiblySent: false })).toEqual({
      confirmed: true,
      canContinue: true,
      mustNotReplay: false,
      reason: "confirmed",
    });
    for (const status of ["pending", "unverifiable", "suspected_noop", "refused"] as const) {
      const result = { status, deliveryMode: "background" as const, path: "uia" as const, possiblySent: false };
      expect(consumeActionResult(result)).toMatchObject({ confirmed: false, canContinue: false, mustNotReplay: true });
      expect(shouldAutoReplayActionResult(result)).toBe(false);
    }
    const possiblySent = {
      status: "confirmed" as const,
      deliveryMode: "foreground" as const,
      path: "foreground_send_input" as const,
      possiblySent: true,
    };
    expect(consumeActionResult(possiblySent)).toMatchObject({ mustNotReplay: true });
    expect(shouldAutoReplayActionResult(possiblySent)).toBe(false);
  });
});

describe("Windows 后台优先不作弊派发策略", () => {
  const baseContext: CuaDeliveryContext = {
    requestedMode: "background",
    sourceIntegrity: "medium",
    targetIntegrity: "medium",
    framework: "win32",
  };
  const click: CuaWindowStep = { kind: "click", x: 10, y: 10 };

  it("UIPI 不可达直接 refused（不激活不 SendInput）", () => {
    expect(isUipiBlocked("medium", "high")).toBe(true);
    const plan = planWindowStepDelivery(click, { ...baseContext, targetIntegrity: "high" });
    expect(plan.kind).toBe("refused");
    if (plan.kind === "refused") {
      expect(plan.error.code).toBe(CUA_UIPI_REFUSED_ERROR_CODE);
      expect(plan.actionResult).toMatchObject({ status: "refused", possiblySent: false, escalated: false });
    }
  });

  it("显式 foreground 必须携带 foregroundGrant；无授权 refused，有授权返回 SendInput 计划", () => {
    const foregroundStep: CuaWindowStep = { kind: "type", text: "hi", deliveryMode: "foreground" };
    const refused = planWindowStepDelivery(foregroundStep, { ...baseContext, requestedMode: "foreground" });
    expect(refused.kind).toBe("refused");
    if (refused.kind === "refused") {
      expect(refused.error.code).toBe("foreground_grant_required");
    }
    const plan = planWindowStepDelivery(foregroundStep, {
      ...baseContext,
      requestedMode: "foreground",
      foregroundGrant: {
        grantId: "g1",
        taskId: "t1",
        actionKey: "step:0",
        stepIndex: 0,
        reason: "action_confirm",
        issuedAt: 1,
      },
    });
    expect(plan).toMatchObject({
      kind: "foreground_send_input",
      keyboardDrainMs: 120,
      charIntervalMs: 4,
      longTextNoRestore: false,
    });
  });

  it("Chromium 普通左键中心 PostMessage 特例遮挡可达；键盘/文本/滚轮后台不可用且不自动升级", () => {
    const chromium = { ...baseContext, framework: "chromium" as const, occluded: true };
    expect(planWindowStepDelivery(click, chromium)).toMatchObject({
      kind: "post_message",
      specialCase: "chromium_center_click",
    });
    const keyboard = planWindowStepDelivery({ kind: "type", text: "x" }, chromium);
    expect(keyboard.kind).toBe("background_unavailable");
    if (keyboard.kind === "background_unavailable") {
      expect(keyboard.backgroundUnavailable.canRequestForeground).toBe(true);
      expect(keyboard.actionResult.escalated).toBe(false);
      expect(keyboard.actionResult.status).toBe("refused");
    }
  });

  it("UIA 语义通道只用元素声明 action；无 UIA peer 的 Canvas/终端不可用", () => {
    expect(
      planWindowStepDelivery(
        { kind: "invoke", elementToken: "s:1" },
        { ...baseContext, element: { hasUiaPeer: true, supportsInvoke: true } },
      ),
    ).toMatchObject({ kind: "uia", action: "invoke" });
    expect(
      planWindowStepDelivery(
        { kind: "toggle", elementToken: "s:1" },
        { ...baseContext, element: { hasUiaPeer: true, supportsToggle: false } },
      ).kind,
    ).toBe("background_unavailable");
    expect(
      planWindowStepDelivery(
        { kind: "click", x: 1, y: 1 },
        { ...baseContext, framework: "canvas", element: { hasUiaPeer: false } },
      ),
    ).toMatchObject({ kind: "background_unavailable", backgroundUnavailable: { reason: "no_uia_peer" } });
  });

  it("UWP/WinUI3 坐标点击走 UIA 窗口域 hit-test；GTK 保守不可用；WinForms TrackBar 拖拽丢弃", () => {
    expect(
      planWindowStepDelivery(click, { ...baseContext, framework: "uwp" }),
    ).toMatchObject({ kind: "uia_hit_test", path: "uia" });
    expect(
      planWindowStepDelivery(click, { ...baseContext, framework: "gtk" }),
    ).toMatchObject({ kind: "background_unavailable", backgroundUnavailable: { reason: "gtk_click_conservative" } });
    expect(
      planWindowStepDelivery(
        { kind: "drag", x: 1, y: 1, toX: 50, toY: 50 },
        { ...baseContext, framework: "winforms", element: { isTrackBar: true } },
      ),
    ).toMatchObject({ kind: "background_unavailable", backgroundUnavailable: { reason: "winforms_trackbar_drag" } });
  });

  it("scroll 仅 WPF/WinUI3 根窗 WM_VSCROLL/WM_HSCROLL 可达；VCL 键盘丢但 WM_CHAR 文本可用", () => {
    expect(
      planWindowStepDelivery({ kind: "scroll", deltaY: -120 }, { ...baseContext, framework: "wpf", isRootWindow: true }),
    ).toMatchObject({ kind: "post_message", message: "WM_VSCROLL" });
    expect(WM_VSCROLL).toBe(0x0115);
    expect(
      planWindowStepDelivery({ kind: "scroll", deltaY: -120 }, { ...baseContext, framework: "wpf", isRootWindow: false }),
    ).toMatchObject({ kind: "background_unavailable", backgroundUnavailable: { reason: "scroll_requires_root_window" } });
    expect(
      planWindowStepDelivery({ kind: "scroll", deltaY: -120 }, { ...baseContext, framework: "win32" }),
    ).toMatchObject({ kind: "background_unavailable", backgroundUnavailable: { reason: "wheel_post_message_unavailable" } });
    expect(
      planWindowStepDelivery({ kind: "press", keys: ["Enter"] }, { ...baseContext, framework: "vcl" }),
    ).toMatchObject({ kind: "background_unavailable", backgroundUnavailable: { reason: "vcl_keyboard_dropped" } });
    expect(
      planWindowStepDelivery({ kind: "type", text: "abc" }, { ...baseContext, framework: "vcl" }),
    ).toMatchObject({ kind: "post_message", message: "WM_CHAR" });
    expect(WM_CHAR).toBe(0x0102);
  });

  it("焦点 shield 激活时 single-flight 不重放；drag 节拍常量 35ms/12 步/25ms", () => {
    expect(
      planWindowStepDelivery(click, { ...baseContext, focusShieldActive: true }),
    ).toMatchObject({ kind: "background_unavailable", backgroundUnavailable: { reason: "focus_shield_active" } });
    expect([CUA_DRAG_DWELL_MS, CUA_DRAG_STEPS, CUA_DRAG_STEP_INTERVAL_MS]).toEqual([35, 12, 25]);
    expect(planWindowStepDelivery({ kind: "drag", x: 1, y: 1 }, baseContext)).toMatchObject({
      kind: "post_message",
      message: "WM_MOUSEMOVE",
    });
  });
});

describe("App-frame surface D1–D8 合成与 frame 绑定", () => {
  const root: CuaWindowSurfaceDescriptor = {
    hwnd: 100,
    rootHwnd: 100,
    pid: 500,
    executable: "C:\\Apps\\demo.exe",
    className: "DemoMain",
    bounds: { left: 0, top: 0, right: 800, bottom: 600 },
    visible: true,
    zIndex: 0,
  };

  it("弹层归属：owner 链/菜单态/UIA 链/操作关联 → 收编；跨 PID 对话框独立观察；同 exe 未证明 → 候选", () => {
    const owned: CuaWindowSurfaceDescriptor = { ...root, hwnd: 101, ownerHwnd: 100, zIndex: 2 };
    const menu: CuaWindowSurfaceDescriptor = { ...root, hwnd: 102, className: "#32768", isMenu: true, zIndex: 3 };
    const viaUia: CuaWindowSurfaceDescriptor = { ...root, hwnd: 103, uiaChainRootHwnd: 100, zIndex: 1 };
    const crossPidDialog: CuaWindowSurfaceDescriptor = { ...root, hwnd: 104, pid: 999, isDialog: true };
    const candidate: CuaWindowSurfaceDescriptor = { ...root, hwnd: 105, executable: "c:\\apps\\DEMO.exe" };
    const decoration: CuaWindowSurfaceDescriptor = { ...root, hwnd: 106, className: "SysShadow" };
    const shadow: CuaWindowSurfaceDescriptor = { ...root, hwnd: 107, className: "tooltips_class32" };
    expect(resolvePopupOwnership(root, owned)).toBe("owned_popup");
    expect(resolvePopupOwnership(root, menu)).toBe("menu_popup");
    expect(resolvePopupOwnership(root, viaUia)).toBe("owned_popup");
    expect(resolvePopupOwnership(root, crossPidDialog)).toBe("independent_dialog");
    expect(resolvePopupOwnership(root, candidate)).toBe("candidate");
    expect(isDecorationWindow(decoration)).toBe(true);
    expect(isDecorationWindow(shadow)).toBe(true);

    const synthesis = synthesizeAppFrameSurface({
      root,
      windows: [owned, menu, viaUia, crossPidDialog, candidate, decoration, shadow],
    });
    expect(synthesis.layers.map((layer) => layer.hwnd)).toEqual([100, 103, 101, 102]);
    expect(synthesis.captureSurfaces.map((surface) => surface.source)).toEqual([
      "wgc_root",
      "wgc_popup",
      "wgc_popup",
      "wgc_popup",
    ]);
    expect(synthesis.candidates.map((window) => window.hwnd)).toEqual([105]);
    expect(synthesis.independentDialogs.map((window) => window.hwnd)).toEqual([104]);
    expect(synthesis.decorations.map((window) => window.hwnd)).toEqual([106, 107]);
    expect(synthesis.compositeBounds).toEqual({ left: 0, top: 0, right: 800, bottom: 600 });
  });

  it("预乘 alpha 按 z 序合成并限根边界裁剪", () => {
    const blended = blendPremultipliedPixel([0, 0, 255, 255], [255, 0, 0, 128]);
    expect(blended[3]).toBe(255);
    expect(blended[0]).toBeGreaterThan(100);
    expect(blended[2]).toBeGreaterThan(100);
    const bitmap = compositePremultipliedLayers(
      { left: 0, top: 0, right: 2, bottom: 2 },
      [
        {
          hwnd: 100,
          offsetX: 0,
          offsetY: 0,
          width: 2,
          height: 2,
          pixels: new Uint8ClampedArray([
            0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255,
          ]),
        },
        {
          hwnd: 101,
          offsetX: 1,
          offsetY: 1,
          width: 2,
          height: 2,
          // 覆盖到 (2,2) 之外的部分被裁剪。
          pixels: new Uint8ClampedArray([
            255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255,
          ]),
        },
      ],
    );
    expect(bitmap.width).toBe(2);
    expect(bitmap.height).toBe(2);
    const cornerIndex = (1 * 2 + 1) * 4;
    expect(Array.from(bitmap.pixels.slice(cornerIndex, cornerIndex + 4))).toEqual([255, 0, 0, 255]);
    const topLeft = Array.from(bitmap.pixels.slice(0, 4));
    expect(topLeft).toEqual([0, 0, 255, 255]);
  });

  it("frame_id 内部绑定与投前重验（代际/引用/关系/bounds/DPI）", () => {
    const binding = createFrameBinding({
      pid: 500,
      windowId: 100,
      generation: 2,
      dpiScale: 1.5,
      physicalBounds: { left: 0, top: 0, right: 800, bottom: 600 },
      virtualDesktopOrigin: { x: 0, y: 0 },
    });
    expect(binding.frameId).toContain("500");
    const valid = {
      current: binding,
      generation: 2,
      windowRefAlive: true,
      relationshipValid: true,
      physicalBounds: { left: 0, top: 0, right: 800, bottom: 600 },
      dpiScale: 1.5,
    };
    expect(revalidateFrameBinding(valid)).toEqual({ ok: true });
    expect(revalidateFrameBinding({ ...valid, generation: 3 })).toEqual({ ok: false, reason: "generation_changed" });
    expect(revalidateFrameBinding({ ...valid, windowRefAlive: false })).toEqual({ ok: false, reason: "window_ref_lost" });
    expect(revalidateFrameBinding({ ...valid, relationshipValid: false })).toEqual({ ok: false, reason: "relationship_changed" });
    expect(
      revalidateFrameBinding({ ...valid, physicalBounds: { left: 0, top: 0, right: 801, bottom: 600 } }),
    ).toEqual({ ok: false, reason: "bounds_changed" });
    expect(revalidateFrameBinding({ ...valid, dpiScale: 2 })).toEqual({ ok: false, reason: "dpi_changed" });
  });
});

describe("get_window_state query/since 真 delta 与补齐", () => {
  const first = {
    stateId: "s1",
    nodes: ["[1] Button OK", "[2] Edit Name", "[3] Text Hello"],
    staticGuidance: "Use element tokens",
  };
  const second = {
    stateId: "s2",
    nodes: ["[1] Button OK", "[2] Edit Name", "[4] Text World"],
    staticGuidance: "Use element tokens",
  };

  it("since=latest 返回真实 delta，静态指导不重复；首次返回完整树", () => {
    const firstResult = applyWindowStateQuery({ current: first, since: "latest" });
    expect(firstResult.delta.isDelta).toBe(false);
    expect(firstResult.delta.staticGuidance).toBe("Use element tokens");
    expect(firstResult.treeMarkdown).toContain("[1] Button OK");

    const deltaResult = applyWindowStateQuery({ previous: first, current: second, since: "latest" });
    expect(deltaResult.delta).toMatchObject({
      stateId: "s2",
      isDelta: true,
      added: ["[4] Text World"],
      unchangedCount: 2,
    });
    expect(deltaResult.delta.staticGuidance).toBeUndefined();
    expect(computeTreeDelta(first, second).removed).toEqual(["[3] Text Hello"]);
  });

  it("query 命中只返回匹配节点；未命中回退完整树；最小化窗口树仍可用", () => {
    const matched = applyWindowStateQuery({ current: first, query: "edit" });
    expect(matched.queryMatched).toBe(true);
    expect(matched.fallbackFullTree).toBe(false);
    expect(matched.treeMarkdown).toBe("[2] Edit Name");

    const miss = applyWindowStateQuery({ current: first, query: "not-found" });
    expect(miss.queryMatched).toBe(false);
    expect(miss.fallbackFullTree).toBe(true);
    expect(miss.treeMarkdown).toContain("[1] Button OK");

    const minimized = applyWindowStateQuery({
      current: { ...first, minimized: true },
      since: "latest",
    });
    expect(minimized.minimized).toBe(true);
    expect(minimized.treeMarkdown).toContain("[2] Edit Name");
  });
});
