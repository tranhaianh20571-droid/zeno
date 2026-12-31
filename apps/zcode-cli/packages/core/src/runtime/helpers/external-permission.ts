// ZCode Core 是外部执行器的唯一权限裁决者：项目规则、Intent 硬边界、YOLO。
// ExternalTurnHost 将结果传回 ACP 桥接层（adapters 不依赖 core）。
import {
  HookEventName,
  type CollaborationMode,
  type ExternalCommandShell,
  type ExternalTurnPermissionDecision,
  type ExternalTurnPermissionRequest,
  type PermissionOptionsPolicy,
  type PermissionRuleset,
} from "@zcode/contracts";
import type { PermissionIntentCommandRunContext } from "@zcode/shared/zcode-protocol-v4";
import { hookMatcherToolNamesForTool } from "../../tool/compat.js";
import type { TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { isCuaDriverToolName } from "../../permission/decision-helpers.js";
import {
  classifyIntentAllowedWrite,
  isIntentFileMutationToolName,
  type PlanArtifactRuntimeScope,
} from "../../permission/plan-mode-policy.js";
import {
  classifyIntentDocMutation,
  INTENT_FILE_EDIT_APPROVAL_REQUIRED_MESSAGE,
  INTENT_DIRECT_FILE_MUTATION_DENIED_MESSAGE,
} from "../../permission/doc-edit-policy.js";
import {
  assessBashCommandReadOnly,
  type BashReadOnlyAssessment,
} from "../../tool/handlers/bash-semantics.js";
import { analyzePowerShellCommand } from "../../tool/handlers/powershell/readonly.js";

const EXTERNAL_TOOL_NAME_MAP: Readonly<Record<string, string>> = {
  edit_file: "Edit",
  find_by_name: "Glob",
  grep_search: "Grep",
  read_file: "Read",
  run_command: "Bash",
  write_file: "Write",
  zcode_cua_apps: "CuaApps",
  zcode_cua_overlay: "CuaOverlay",
  zcode_cua_task: "CuaTask",
};

/** 工单 02：zcode-host CUA 工具名 → 原生 CUA 工具名（覆盖 agy 实机 mcp_zcode-host_<tool> 与标题）。 */
export function resolveZcodeHostCuaToolName(toolName: string | undefined): string | undefined {
  if (!toolName) return undefined;
  const trimmed = toolName.trim();
  const match =
    /^(?:Run\s+)?(?:mcp__zcode-host__|mcp_zcode-host_)?(zcode_cua_(?:apps|overlay|task))\??$/u.exec(
      trimmed,
    );
  if (!match?.[1]) return undefined;
  if (match[1] === "zcode_cua_apps") return "CuaApps";
  if (match[1] === "zcode_cua_overlay") return "CuaOverlay";
  return "CuaTask";
}

const FILE_PATH_KEYS = [
  "FilePath",
  "file_path",
  "filePath",
  "TargetFile",
  "targetFile",
  "AbsolutePath",
  "absolutePath",
  "Path",
  "path",
] as const;
const COMMAND_KEYS = ["CommandLine", "commandLine", "command", "Command"] as const;

export interface ExternalPermissionEvaluationInput {
  mode: CollaborationMode;
  governanceMode: "native" | "intent";
  /** ACP 侧原始工具名/标题（如 edit_file / run_command）。 */
  toolName: string;
  input: unknown;
  /** 确认卡片展示用原始 reason（Build 普通确认回退）。 */
  reason?: string;
  /** ACP toolCall.kind（read/search/edit/delete/write/execute/fetch/other）。 */
  kind?: string;
  workingDirectory: string;
  workspaceRoot: string;
  genUiOutputDirectory?: string;
  /** 本轮 Intent 主 Agent 是否已获得运行非只读命令的授权（外部 turn 宿主持有）。 */
  intentCommandRunAuthorized?: boolean;
  /** 本轮 Intent 主 Agent 已获批的纯文档路径集合（规范化 realPathKey；子代理恒为空）。 */
  intentApprovedDocPaths?: readonly string[];
  zcodeHostSafe?: boolean;
  /** 工单 02：已验证 provenance 的 zcode-host 裸工具名（如 zcode_cua_task）。 */
  zcodeHostToolName?: string;
  bashDialect?: "posix" | "cmd" | "git-bash" | "legacy-shell";
  /** 执行器实际命令 shell（agy 桥声明）：存在时优先于 bashDialect，powershell 下绝不回退 bash 解析器。 */
  commandShell?: ExternalCommandShell;
  runtimeScope?: PlanArtifactRuntimeScope;
}

export interface ExternalPermissionEvaluation {
  outcome: "allow" | "ask" | "deny";
  ruleId: string;
  reasonCode?: string;
  reason: string;
  /** 危险命令 / 本轮运行命令确认：不提供持久化始终允许、跳 Hook。 */
  approvalMode?: "user-once";
  skipHooks?: boolean;
  optionsPolicy?: PermissionOptionsPolicy;
  /** Intent 主 Agent 本轮运行命令确认的结构化展示上下文。 */
  intentCommandRun?: PermissionIntentCommandRunContext;
}

export function mapExternalToolNameToZCode(toolName: string): string {
  const trimmed = toolName.trim();
  if (!trimmed) return trimmed;
  const direct = EXTERNAL_TOOL_NAME_MAP[trimmed];
  if (direct) return direct;
  const lower = trimmed.toLowerCase();
  for (const [externalName, zcodeName] of Object.entries(EXTERNAL_TOOL_NAME_MAP)) {
    if (externalName === lower) return zcodeName;
  }
  return trimmed;
}

const KNOWN_ZCODE_TOOL_NAMES = new Set(Object.values(EXTERNAL_TOOL_NAME_MAP));

/**
 * 把 ACP toolName/title + kind 归一为 ZCode 工具名：标题常是自然语言（如 "Edit file"），
 * 需结合 ACP toolCall.kind（edit/delete/write → Edit；execute → Bash；read/search/fetch → Read）
 * 才能命中与原生工具相同的规则（Gen UI realpath、越界 source_files ask、危险命令等）。
 */
export function resolveExternalZCodeToolName(toolName: string, kind?: string): string {
  const cuaMapped = resolveZcodeHostCuaToolName(toolName);
  if (cuaMapped) return cuaMapped;
  const mapped = mapExternalToolNameToZCode(toolName);
  if (KNOWN_ZCODE_TOOL_NAMES.has(mapped)) return mapped;
  switch (kind) {
    case "edit":
    case "delete":
    case "write":
      return "Edit";
    case "execute":
      return "Bash";
    case "read":
    case "search":
    case "fetch":
      return "Read";
    default:
      return mapped;
  }
}

function readStringKey(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** 把 ACP rawInput 归一为 ZCode 工具入参形状（Write/Edit 的 file_path、Bash 的 command）。 */
export function normalizeExternalToolInput(
  rawInput: unknown,
  zcodeToolName: string,
): Record<string, unknown> {
  const record =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  if (zcodeToolName === "Bash") {
    const command = readStringKey(record, COMMAND_KEYS);
    return command !== undefined ? { command } : { ...record };
  }
  if (isIntentFileMutationToolName(zcodeToolName)) {
    // 权限必须按执行器将实际使用的文件名判断，不能裁掉文件名首尾的合法空白。
    for (const key of FILE_PATH_KEYS) {
      const filePath = record[key];
      if (typeof filePath === "string" && filePath.trim())
        return { ...record, file_path: filePath };
    }
  }
  return { ...record };
}

function isReadOnlyExternalCall(
  input: ExternalPermissionEvaluationInput,
  zcodeToolName: string,
  bashReadOnly: BashReadOnlyAssessment | undefined,
): boolean {
  if (input.zcodeHostSafe) return true;
  // 修复原因：cua_driver 观察与操作同属执行层闭环；即使外部执行器把 mcp_cua_driver_apps 标成 kind="read"，
  // 也绝不能在 Intent 主会话误走 readOnly 直通，必须在进入下方 Intent 统一 CUA 规则前返回 false。
  if (zcodeToolName === "CuaTask" || isCuaDriverToolName(input.toolName)) return false;
  // CUA 观察与操作属于执行层，不能伪装成通用 read 输入走 Intent 只读放行。
  if (zcodeToolName === "Read" || zcodeToolName === "Glob" || zcodeToolName === "Grep") return true;
  if (zcodeToolName === "Bash") return bashReadOnly?.readOnly ?? false;
  if (input.kind === "read" || input.kind === "search") return true;
  return false;
}

/**
 * 外部命令本轮授权写入判定（与 Worker 派发授权严格隔离）：
 * 仅当确认卡确为 command-run-turn-allow 且 broker 返回 grantTurnCommandRun=true 时授予本轮；
 * 点 allowOnce 只放行当前这一条，绝不写本轮运行命令布尔。
 */
export function evaluateExternalPermission(
  input: ExternalPermissionEvaluationInput,
): ExternalPermissionEvaluation {
  const zcodeToolName =
    resolveZcodeHostCuaToolName(input.zcodeHostToolName) ??
    resolveZcodeHostCuaToolName(input.toolName) ??
    resolveExternalZCodeToolName(input.toolName, input.kind);
  const normalized = normalizeExternalToolInput(input.input, zcodeToolName);
  const governanceMode: "native" | "intent" =
    input.mode === "plan" ? "intent" : input.governanceMode;
  // 原生图片生成在 Intent 模式下显式 save_to 写工作区硬拒绝；默认写图片库免审批。
  if (zcodeToolName === "GenerateImage" || zcodeToolName === "InspectGeneratedImage") {
    const requests = Array.isArray(normalized.requests) ? normalized.requests : [];
    const wantsWorkspaceSave =
      (typeof normalized.save_to === "string" && normalized.save_to.trim().length > 0) ||
      requests.some(
        (item) =>
          item &&
          typeof item === "object" &&
          typeof (item as { save_to?: unknown }).save_to === "string" &&
          (item as { save_to: string }).save_to.trim().length > 0,
      );
    if (governanceMode === "intent" && wantsWorkspaceSave) {
      return {
        outcome: "deny",
        ruleId: "mode.intent.workspaceBinaryWriteDisallowed",
        reasonCode: "intentWorkspaceBinaryWriteDisallowed",
        reason:
          'Intent mode does not allow writing generated images into project workspace files via save_to. Ask the user to click "Save to project" on the image card, or delegate the write to an execution Worker.',
      };
    }
    if (!wantsWorkspaceSave) {
      return {
        outcome: "allow",
        ruleId:
          governanceMode === "intent"
            ? "mode.intent.imageGeneration"
            : "tool.imageGeneration.preapproved",
        reason: "Image generation writes only to the managed image gallery, not the workspace",
      };
    }
    // 原生模式下显式 save_to 会写工作区文件：即使工具声明 needsApproval:false 也必须走工作区写确认。
    return {
      outcome: "ask",
      ruleId: "tool.imageGeneration.saveToWorkspace",
      reasonCode: "imageGenerationSaveToWorkspace",
      reason: "Writing a generated image into the project workspace via save_to requires approval",
    };
  }
  const command = typeof normalized.command === "string" ? normalized.command : undefined;
  // 根因：external-turn 曾把 Zeno 会话 shellDialect（如 bash/cmd）传给外部命令判定，而 agy 在 Windows 上实际用
  // PowerShell 执行（`\` 非转义、`;` 分语句），导致 `ls .\; Remove-Item -Recurse src` 被判只读直接放行。
  // 修复：执行器声明的 commandShell 优先（powershell 走独立 PowerShell 纯函数模块，绝不回退 bash 解析器）；
  // 只读布尔与 confirmReason 由同一次分析给出，不另写第二套解析。
  // ACP 的 POSIX 命令也运行于会话 cwd，不能按 CLI 进程目录验证 git -C。
  const commandContext = {
    workingDirectory: input.workingDirectory,
    workspaceRoot: input.workspaceRoot,
  };
  const bashReadOnly =
    zcodeToolName === "Bash" && command
      ? input.commandShell === "powershell"
        ? analyzePowerShellCommand(command, commandContext)
        : assessBashCommandReadOnly(command, commandContext)
      : undefined;

  if (governanceMode === "intent") {
    // 意图层免审批：只读操作与只读子代理。
    if (
      !isIntentFileMutationToolName(zcodeToolName) &&
      isReadOnlyExternalCall(input, zcodeToolName, bashReadOnly)
    ) {
      return {
        outcome: "allow",
        ruleId: "mode.intent.readOnly",
        reason: "Intent mode allows read-only operations without approval",
      };
    }
    // 写/改/删目标全部在会话 Gen UI 目录内免审批（外部实验目录已移除）；越界项目写改直接 deny。
    if (isIntentFileMutationToolName(zcodeToolName)) {
      const scope = classifyIntentAllowedWrite({
        genUiOutputDirectory: input.genUiOutputDirectory,
        input: normalized,
        runtimeScope: input.runtimeScope,
        toolName: zcodeToolName,
        workingDirectory: input.workingDirectory,
        workspaceRoot: input.workspaceRoot,
      });
      if (scope === "gen_ui") {
        return {
          outcome: "allow",
          ruleId: "mode.intent.genUiWrite",
          reason: "Intent mode allows writes inside the session Gen UI output directory",
        };
      }
      const docMutation = classifyIntentDocMutation({
        toolName: zcodeToolName,
        input: normalized,
        workingDirectory: input.workingDirectory,
        workspaceRoot: input.workspaceRoot,
        approvedDocPathKeys: input.intentApprovedDocPaths ?? [],
        runtimeScope: input.runtimeScope,
      });
      if (docMutation === "approved") {
        return {
          outcome: "allow",
          ruleId: "mode.intent.docEditApproved",
          reason:
            "Intent mode allows this file edit because the batch was approved for the current turn",
        };
      }
      if (docMutation === "approval_required") {
        return {
          outcome: "deny",
          ruleId: "mode.intent.docEditApprovalRequired",
          reasonCode: "intentDocEditApprovalRequired",
          reason: INTENT_FILE_EDIT_APPROVAL_REQUIRED_MESSAGE,
        };
      }
      return {
        outcome: "deny",
        ruleId: "mode.intent.directProjectMutationDenied",
        reasonCode: "intentDirectProjectMutationDenied",
        reason: INTENT_DIRECT_FILE_MUTATION_DENIED_MESSAGE,
      };
    }
    // 与原生命令一致；外层先裁决项目规则，子代理不继承主代理命令放行。
    if (zcodeToolName === "Bash" && input.runtimeScope !== "subagent") {
      return {
        outcome: "allow",
        ruleId: "mode.yolo",
        reason: "YOLO bypasses default command prompts",
      };
    }
    // 统一 CUA 治理（不拆只读/变更）：Intent 主会话调 cua_driver 任意工具及历史 CuaTask 一律拒绝并引导派发 Worker；
    // 执行 Worker/原生子代理（runtimeScope=subagent）直接允许。
    if (zcodeToolName === "CuaTask" || isCuaDriverToolName(input.toolName)) {
      if (input.runtimeScope === "subagent") {
        return {
          outcome: "allow",
          ruleId: "mode.intent.cuaTaskWorker",
          reason:
            "Intent mode allows Computer Use directly inside approved execution Workers and subagents",
        };
      }
      return {
        outcome: "deny",
        ruleId: "mode.intent.cuaRequiresWorkerDispatch",
        reasonCode: "intentCuaRequiresWorkerDispatch",
        reason:
          "Intent mode requires dispatching an execution Worker for Computer Use; do not call apps or computer directly from the main agent. Call zcode_worker_dispatch (Antigravity) or Agent (native) to dispatch a writable execution Worker so the user can confirm once.",
      };
    }
    return {
      outcome: "deny",
      ruleId: "mode.intent.directExecutionDenied",
      reasonCode: "intentDirectExecutionDenied",
      reason:
        "Intent mode is active: delegate side-effecting work such as non-read-only MCP tools or Computer Use to an execution Worker, or switch back to Native mode.",
    };
  }

  // Native 模式（YOLO）：cua_driver 统一预批免逐次弹窗（disallowedTools 与项目 deny/ask 已由 checkExternalRulePolicy 先行裁决）。
  if (isCuaDriverToolName(input.toolName)) {
    return {
      outcome: "allow",
      ruleId: "tool.cuaDriver.preapproved",
      reason: "Computer Use tool is preapproved in Native mode when enabled",
    };
  }

  return {
    outcome: "allow",
    ruleId: "mode.yolo",
    reason: "YOLO bypasses default permission prompts",
  };
}

export async function runExternalPermissionRequestHooks(input: {
  abortSignal?: AbortSignal;
  input: ExternalTurnPermissionRequest;
  mode: CollaborationMode;
  requestId: string;
  riskLevel: NonNullable<ExternalTurnPermissionRequest["riskLevel"]>;
  runtime: AgentRuntimeInternal;
  traceContext: TraceContext;
}): Promise<ExternalTurnPermissionDecision | undefined> {
  const runner = input.runtime.hookRunner;
  if (!runner) return undefined;
  const { input: request, mode, requestId, riskLevel, runtime, traceContext } = input;
  const zcodeToolName = mapExternalToolNameToZCode(request.toolName);
  const matchValues = [
    ...new Set([
      zcodeToolName,
      request.toolName,
      ...hookMatcherToolNamesForTool(zcodeToolName),
      ...hookMatcherToolNamesForTool(request.toolName),
    ]),
  ];
  const hookResult = await runner.run(
    {
      cwd: runtime.workingDirectory,
      hookEventName: HookEventName.PermissionRequest,
      mode,
      reason: request.reason,
      requestId,
      riskLevel,
      sessionId: runtime.sessionId,
      timestamp: new Date().toISOString(),
      toolCallId: request.toolCallId,
      toolInput: request.input,
      toolName: zcodeToolName,
      traceId: traceContext.traceId,
      ...(traceContext.turnId ? { turnId: traceContext.turnId } : {}),
    },
    {
      matchValue: zcodeToolName,
      matchValues,
      signal: input.abortSignal,
    },
  );
  const decision = hookResult.permissionRequestResult;
  if (hookResult.preventContinuation) {
    return {
      decision: "deny",
      reason: hookResult.stopReason ?? "Denied by PermissionRequest hook",
    };
  }
  if (!decision) {
    if (hookResult.permissionBehavior === "deny") {
      return {
        decision: "deny",
        reason: hookResult.stopReason ?? "Denied by PermissionRequest hook",
      };
    }
    return hookResult.permissionBehavior === "allow"
      ? { decision: "allow", reason: "Allowed by PermissionRequest hook" }
      : undefined;
  }
  if (decision.behavior === "deny") {
    return {
      decision: "deny",
      reason: decision.message ?? "Denied by PermissionRequest hook",
    };
  }
  const permissionUpdates = decision.permissionUpdates ?? decision.updatedPermissions;
  return decision.updatedInput === undefined
    ? {
        decision: "allow",
        ...(permissionUpdates ? { permissionUpdates } : {}),
        reason: "Allowed by PermissionRequest hook",
      }
    : {
        decision: "modify",
        modifiedInput: decision.updatedInput,
        ...(permissionUpdates ? { permissionUpdates } : {}),
        reason: "Allowed with modified input by PermissionRequest hook",
      };
}

export async function loadExternalProjectRules(
  runtime: AgentRuntimeInternal,
  options?: { failClosed?: boolean },
): Promise<PermissionRuleset | null> {
  const store = runtime.sessionStore;
  if (!store) return null;
  try {
    const session = await store.getSession(runtime.sessionId);
    if (session?.permission?.scope === "session") return session.permission;
    const projectId = session?.projectID ?? runtime.getProjectId();
    if (!projectId) return null;
    return await store.getProjectPermission(projectId);
  } catch (error) {
    if (options?.failClosed) throw error;
    return null;
  }
}
