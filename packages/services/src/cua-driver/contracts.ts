// Host CUA 驱动服务与调度器的契约（描述符 + 接口）。
import type {
  CuaAppsRequest,
  CuaAppsResult,
  CuaBringToFrontRequest,
  CuaBringToFrontResult,
  CuaCaptureWindowRequest,
  CuaCaptureWindowResult,
  CuaDriverDoctorResult,
  CuaForegroundGrant,
  CuaForegroundGrantRequest,
  CuaGetWindowStateRequest,
  CuaGetWindowStateResult,
  CuaOcclusionCheckRequest,
  CuaOcclusionCheckResult,
  CuaPoint,
  CuaRunStepsRequest,
  CuaRunStepsResult,
  CuaValueReadbackRequest,
  CuaValueReadbackResult,
} from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { CuaOcclusionSnapshot } from "./occlusion.js";

/** 调度器契约（类型别名与下方描述符常量同名合并）。 */
export type ICuaDesktopScheduler = import("./scheduler.js").ICuaDesktopScheduler;

/**
 * Host 侧 cua-driver 传输抽象：真实实现经 Desktop Main 持有的私有 pipe 连接；
 * 测试注入 fake transport。所有方法返回共享协议定义的结构化结果。
 */
export interface CuaDriverTransport {
  connect?(): Promise<void>;
  close?(): Promise<void>;
  doctor(): Promise<CuaDriverDoctorResult>;
  listApps(request: CuaAppsRequest): Promise<CuaAppsResult>;
  /** 把指定窗口恢复并置前（多窗口切换目标用）。 */
  bringToFront?(request: CuaBringToFrontRequest): Promise<CuaBringToFrontResult>;
  getWindowState(request: CuaGetWindowStateRequest): Promise<CuaGetWindowStateResult>;
  runSteps(request: CuaRunStepsRequest): Promise<CuaRunStepsResult>;
  captureWindow(request: CuaCaptureWindowRequest): Promise<CuaCaptureWindowResult>;
  valueReadback(request: CuaValueReadbackRequest): Promise<CuaValueReadbackResult>;
  /** 当前窗口 Z-order（从上到下），用于目标点遮挡查询。 */
  getZOrder(): Promise<CuaOcclusionSnapshot>;
  getForegroundWindow?(): Promise<number | null>;
  getCursorPosition?(): Promise<CuaPoint | null>;
}

export interface ICuaDriverService {
  /** 探活：仅 desktop-local 且 cuaEnabled 时可用；关闭/远端返回结构化不可用结果。 */
  doctor(): Promise<CuaDriverDoctorResult>;
  getWindowState(request: CuaGetWindowStateRequest): Promise<CuaGetWindowStateResult>;
  runSteps(request: CuaRunStepsRequest): Promise<CuaRunStepsResult>;
  captureWindow(request: CuaCaptureWindowRequest): Promise<CuaCaptureWindowResult>;
  valueReadback(request: CuaValueReadbackRequest): Promise<CuaValueReadbackResult>;
  /** 目标点遮挡查询（排除自身 overlay / 小浮窗 / 画笔窗口；结果缓存到动作结束）。 */
  checkOcclusion(request: CuaOcclusionCheckRequest): Promise<CuaOcclusionCheckResult>;
  listApps(request: CuaAppsRequest): Promise<CuaAppsResult>;
  /** 把指定窗口恢复并置前（上游 bring_to_front；用于多窗口目标切换）。 */
  bringToFront?(request: CuaBringToFrontRequest): Promise<CuaBringToFrontResult>;
  /** 动作结束：清空遮挡缓存并释放本动作的前台授权。 */
  endAction(): Promise<void>;
  /** 权限层签发前台授权（绑定 taskId + 动作/步骤）。 */
  requestForegroundGrant(request: CuaForegroundGrantRequest): CuaForegroundGrant;
  revokeForegroundGrants(taskId: string): void;
}

export const ICuaDriverService = createServiceDescriptor<ICuaDriverService>("cua-driver");

export const ICuaDesktopScheduler =
  createServiceDescriptor<ICuaDesktopScheduler>("cua-desktop-scheduler");
