import { z } from "zod";
import { normalizeExecutionPermissionMode } from "./app-runtime-preferences.js";

/** 保留旧会话和协议的反序列化兼容；执行策略由 resolveExecutionState 归一。 */
export const executionPermissionModeSchema = z.enum([
  "build",
  "edit",
  "yolo",
  "guarded",
  "auto",
  "plan",
]);
/** 会话入口治理模式：native = 原生模式；intent = 意图层 + 执行层。 */
export const governanceModeSchema = z.enum(["native", "intent"]);
export type GovernanceMode = z.infer<typeof governanceModeSchema>;

export const executionStateSchema = z.object({
  mode: executionPermissionModeSchema,
  /**
   * 兼容旧投影读取方的派生镜像：governanceMode === "intent"。
   * 新写入方以 governanceMode 为权威；旧调用方仍可写 planEnabled 触发 intent 切换。
   */
  planEnabled: z.boolean(),
  /** 会话当前入口治理模式（权威）。缺失时由 planEnabled 派生兼容旧记录。 */
  governanceMode: governanceModeSchema.optional(),
});
export type ExecutionState = z.infer<typeof executionStateSchema>;

/** 归一后的执行状态：governanceMode 始终有值，planEnabled 与其保持派生一致。 */
export interface ResolvedExecutionState {
  mode: ReturnType<typeof normalizeExecutionPermissionMode>;
  planEnabled: boolean;
  governanceMode: GovernanceMode;
}

/**
 * 在接纳边界固定旧请求语义，不能在队列消费时按当前配置重新解释。
 * 兼容规则：
 * - 旧 `mode: "plan"` 映射为 `governanceMode: "intent"`（不污染执行权限模式）；
 * - `planEnabled: true` 映射为 `governanceMode: "intent"`，`planEnabled: false` 映射为 `"native"`；
 * - 显式 `governanceMode` 优先于 `planEnabled`。
 */
export function resolveExecutionState(
  input: { mode?: string; planEnabled?: boolean; governanceMode?: string },
  current: {
    mode: ExecutionState["mode"];
    planEnabled: boolean;
    governanceMode?: GovernanceMode;
  } = {
    mode: normalizeExecutionPermissionMode(),
    planEnabled: false,
    governanceMode: "native",
  },
): ResolvedExecutionState {
  const currentGovernance: GovernanceMode =
    current.governanceMode ?? (current.planEnabled ? "intent" : "native");
  const mode = executionPermissionModeSchema.safeParse(input.mode);
  const explicitGovernance = governanceModeSchema.safeParse(input.governanceMode);
  let governanceMode: GovernanceMode;
  if (explicitGovernance.success) {
    governanceMode = explicitGovernance.data;
  } else if (input.planEnabled !== undefined) {
    governanceMode = input.planEnabled ? "intent" : "native";
  } else if (input.mode === "plan") {
    governanceMode = "intent";
  } else if (mode.success) {
    governanceMode = "native";
  } else {
    governanceMode = currentGovernance;
  }
  return {
    mode: normalizeExecutionPermissionMode(),
    planEnabled: governanceMode === "intent",
    governanceMode,
  };
}
