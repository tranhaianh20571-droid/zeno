// ============================================================
// Intent 文件修改总卡执行器（原生 RequestDocEdit 与外部 zcode_request_doc_edit 唯一共享实现）
// ============================================================
//
// 规则来源：docs/specs/intent-doc-edit-gate-and-remove-experiments.md §2.3 / §3.2 / §4.1。
// - 预检任一失败直接返回可恢复结果，零弹窗零副作用；
// - 磁盘客观动作由 lstat/stat 计算（create / modify / delete），绝不轻信模型口述；
// - 弹唯一总卡（ruleId: mode.intent.docEdit, approvalMode: user-once, optionsPolicy: doc-edit-batch），
//   服务端对 approvedDocPaths 做严格子集二次校验；
// - 获批 delete 项由 Core 直接 fileSystemPort.removeFile 物理删除（不进白名单、不开 Shell 删白名单）；
// - 获批 create/modify 项累加写入主 runtime 纯内存 intentApprovedDocPaths。

import {
  REQUEST_DOC_EDIT_MAX_FILES,
  SessionEventType,
  REQUEST_DOC_EDIT_TOOL_NAME,
  isFileSystemPortError,
  type ExternalTurnDocEditHost,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type PermissionRuleset,
  type RequestDocEditFileOperation,
  type RequestDocEditInput,
  type RequestDocEditOutput,
  type ToolCallId,
  type TraceContext,
} from "@zcode/contracts";
import type { PermissionDocEditContext } from "@zcode/shared/zcode-protocol-v4";
import {
  collectFileMutationDenySubjects,
  matchesFileMutationDenyContent,
  normalizeIntentApprovedDocPathKey,
  validateIntentDocEditTarget,
  type ValidateIntentDocEditTargetResult,
} from "../../permission/doc-edit-policy.js";
import {
  isIntentFileMutationToolName,
  isIntentGovernanceContext,
} from "../../permission/plan-mode-policy.js";
import { loadExternalProjectRules } from "../helpers/external-permission.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  addRuntimeIntentApprovedDocPaths,
  addRuntimePendingContinuationDocEditGrant,
  captureRuntimeIntentTaskDocEditDecision,
  getRuntimeExternalApprovalLifetime,
  getRuntimeIntentApprovedDocPaths,
  isRuntimeIntentTaskDocEditContinuationAuthorized,
  readDeferredApprovalDenialFeedback,
  readRuntimeExecutionState,
  waitForRuntimeApproval,
  type RuntimeDeferredApprovalContext,
} from "../execution-state.js";
import { notifyDeferredExternalApproval } from "./external-turn-worker-shared.js";

export const INTENT_DOC_EDIT_RULE_ID = "mode.intent.docEdit";
const DOC_EDIT_TOOL_NAME = REQUEST_DOC_EDIT_TOOL_NAME;

type ValidatedDocEditTarget = Omit<Extract<ValidateIntentDocEditTargetResult, { ok: true }>, "ok">;

interface CandidateDocEditItem extends ValidatedDocEditTarget {
  /** 项目 deny 还需要匹配模型原始写法。 */
  rawPath: string;
  operation: RequestDocEditFileOperation;
  summary: string;
  details?: string;
}

interface DocEditPrecheckResult {
  ok: true;
  reason: string;
  workspaceRoot: string;
  items: CandidateDocEditItem[];
  byDeclaredKey: Map<string, CandidateDocEditItem>;
}

function readTrimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function rejected(message: string): RequestDocEditOutput {
  return { status: "rejected", message };
}

/** 声明或真实落点命中任一文件工具的项目 deny，整卡拒绝，不让符号链接改变规则。 */
function findDeniedDocPath(
  projectRules: PermissionRuleset | null | undefined,
  candidate: ValidatedDocEditTarget,
  rawPath: string,
  workingDirectory: string,
  workspaceRoot: string,
): string | undefined {
  const denyRules = projectRules?.deny;
  if (!denyRules?.length) return undefined;
  const subjects = collectFileMutationDenySubjects(
    rawPath,
    workingDirectory,
    workspaceRoot,
    candidate,
  );
  for (const { toolName, ruleContent } of denyRules) {
    if (
      toolName !== "*" &&
      toolName !== DOC_EDIT_TOOL_NAME &&
      !isIntentFileMutationToolName(toolName)
    )
      continue;
    if (
      ruleContent &&
      !subjects.some((subject) => matchesFileMutationDenyContent(subject, ruleContent))
    )
      continue;
    const resolved = candidate.realTargetPath
      ? ` (real target: "${candidate.realTargetPath}")`
      : "";
    return `File "${candidate.displayPath}"${resolved} is blocked by a project deny rule. Change or remove the deny rule before editing this file.`;
  }
  return undefined;
}

function parseDocEditInput(input: unknown): RequestDocEditInput | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  if (typeof record.reason !== "string" || record.reason.trim().length === 0) return undefined;
  if (!Array.isArray(record.files) || record.files.length === 0) return undefined;
  const files: RequestDocEditInput["files"] = [];
  for (const entry of record.files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const item = entry as Record<string, unknown>;
    if (typeof item.path !== "string" || item.path.trim().length === 0) return undefined;
    if (typeof item.summary !== "string" || item.summary.trim().length === 0) return undefined;
    if (item.operation !== "upsert" && item.operation !== "delete") return undefined;
    if (item.details !== undefined && typeof item.details !== "string") return undefined;
    files.push({
      path: item.path,
      operation: item.operation,
      summary: item.summary,
      ...(typeof item.details === "string" ? { details: item.details } : {}),
    });
  }
  return { reason: record.reason, files };
}

function precheckDocEditRequest(
  input: RequestDocEditInput,
  context: { workingDirectory: string; workspaceRoot: string },
): DocEditPrecheckResult | { ok: false; output: RequestDocEditOutput } {
  const reason = readTrimmed(input.reason);
  if (reason.length === 0) {
    return { ok: false, output: rejected("RequestDocEdit requires a non-empty reason.") };
  }
  const files = Array.isArray(input.files) ? input.files : [];
  if (files.length === 0 || files.length > REQUEST_DOC_EDIT_MAX_FILES) {
    return {
      ok: false,
      output: rejected(
        `RequestDocEdit requires 1-${REQUEST_DOC_EDIT_MAX_FILES} files (got ${files.length}).`,
      ),
    };
  }
  const items: CandidateDocEditItem[] = [];
  const byDeclaredKey = new Map<string, CandidateDocEditItem>();
  const realMutationKeys = new Set<string>();
  for (const file of files) {
    const rawPath = file?.path;
    const summary = readTrimmed(file?.summary);
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      return { ok: false, output: rejected("Every file entry requires a non-empty path.") };
    }
    if (summary.length === 0) {
      return {
        ok: false,
        output: rejected(`File "${rawPath}" requires a non-empty summary.`),
      };
    }
    const operation: RequestDocEditFileOperation =
      file.operation === "delete" ? "delete" : "upsert";
    if (file.operation !== "upsert" && file.operation !== "delete") {
      return {
        ok: false,
        output: rejected(`File "${rawPath}" has an invalid operation.`),
      };
    }
    const validated = validateIntentDocEditTarget({
      rawPath,
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
      operation,
    });
    if (!validated.ok) {
      return {
        ok: false,
        output: rejected(`Invalid RequestDocEdit target "${rawPath}": ${validated.reason}`),
      };
    }
    if (
      byDeclaredKey.has(validated.declaredPathKey) ||
      (!validated.symlinkUnlinkOnly && realMutationKeys.has(validated.realPathKey))
    ) {
      return {
        ok: false,
        output: rejected(`Duplicate RequestDocEdit target "${validated.displayPath}".`),
      };
    }
    const details = typeof file.details === "string" ? file.details.trim() : "";
    const candidate: CandidateDocEditItem = {
      ...validated,
      rawPath,
      operation,
      summary,
      ...(details.length > 0 ? { details } : {}),
    };
    if (!candidate.symlinkUnlinkOnly) realMutationKeys.add(candidate.realPathKey);
    byDeclaredKey.set(candidate.declaredPathKey, candidate);
    items.push(candidate);
  }
  return { ok: true, reason, workspaceRoot: context.workspaceRoot, items, byDeclaredKey };
}

function buildDocEditContext(precheck: DocEditPrecheckResult): PermissionDocEditContext {
  return {
    reason: precheck.reason,
    workspaceRoot: precheck.workspaceRoot,
    items: precheck.items.map((item) => ({
      path: item.declaredPath,
      displayPath: item.displayPath,
      action: item.actualAction,
      summary: item.summary,
      ...(item.details ? { details: item.details } : {}),
      ...(item.outsideWorkspace ? { outsideWorkspace: true } : {}),
      ...(item.isSymbolicLink ? { isSymbolicLink: true } : {}),
      ...(item.realTargetPath ? { realTargetPath: item.realTargetPath } : {}),
      ...(item.symlinkUnlinkOnly ? { symlinkUnlinkOnly: true } : {}),
      ...(item.isSecurityConfig ? { isSecurityConfig: true } : {}),
    })),
  };
}

function filterApprovedPaths(
  approvedDocPaths: readonly string[] | undefined,
  precheck: DocEditPrecheckResult,
): CandidateDocEditItem[] {
  // 缺省 approvedDocPaths（旧客户端/单文件直接点允许）视为批准本次全部候选；
  // 若提供则严格过滤为本次候选子集，伪造的集合外路径直接丢弃。
  if (approvedDocPaths === undefined) return [...precheck.items];
  const byRealKey = new Map<string, CandidateDocEditItem | null>();
  for (const item of precheck.items) {
    // 旧客户端的真实路径仅在无歧义时回退匹配，不能批准共用同一真实落点的另一个链接。
    byRealKey.set(item.realPathKey, byRealKey.has(item.realPathKey) ? null : item);
  }
  const selected = new Set<CandidateDocEditItem>();
  for (const raw of approvedDocPaths) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const key = normalizeIntentApprovedDocPathKey(raw);
    const match = precheck.byDeclaredKey.get(key) ?? byRealKey.get(key);
    if (match) selected.add(match);
  }
  return [...selected];
}

async function deleteApprovedDocuments(
  runtime: AgentRuntimeInternal,
  workspaceRoot: string,
  workingDirectory: string,
  items: readonly CandidateDocEditItem[],
  traceContext: TraceContext,
  abortSignal?: AbortSignal,
): Promise<{
  deletedPaths: string[];
  failedDeletes: Array<{ path: string; message: string }>;
  rejectedPaths: string[];
}> {
  const deletedPaths: string[] = [];
  const failedDeletes: Array<{ path: string; message: string }> = [];
  const rejectedPaths: string[] = [];
  const fileSystemPort = runtime.fileSystemPort;
  for (const item of items) {
    abortSignal?.throwIfAborted();
    let projectRules: PermissionRuleset | null;
    try {
      projectRules = await loadExternalProjectRules(runtime, { failClosed: true });
    } catch {
      failedDeletes.push({
        path: item.displayPath,
        message: "Project deny rules could not be checked.",
      });
      continue;
    }
    abortSignal?.throwIfAborted();
    // 按原声明路径复核，否则批准后联接点换向时仍会误删旧落点。
    const revalidated = validateIntentDocEditTarget({
      rawPath: item.declaredPath,
      workingDirectory,
      workspaceRoot,
      operation: "delete",
    });
    if (!revalidated.ok) {
      // 批准后已被外部删除：按幂等 already_absent 处理，不崩溃。
      if (revalidated.reason === "Delete target does not exist.") {
        deletedPaths.push(item.displayPath);
        continue;
      }
      rejectedPaths.push(item.displayPath);
      continue;
    }
    if (
      revalidated.realPathKey !== item.realPathKey ||
      revalidated.symlinkUnlinkOnly !== item.symlinkUnlinkOnly ||
      revalidated.unlinkParentPathKey !== item.unlinkParentPathKey ||
      (item.symlinkUnlinkOnly && revalidated.realTargetPath !== item.realTargetPath)
    ) {
      rejectedPaths.push(item.displayPath);
      continue;
    }
    const denial = findDeniedDocPath(
      projectRules,
      revalidated,
      item.rawPath,
      workingDirectory,
      workspaceRoot,
    );
    if (denial) {
      failedDeletes.push({ path: item.displayPath, message: denial });
      continue;
    }
    if (!fileSystemPort) {
      failedDeletes.push({
        path: item.displayPath,
        message: "File system port is not available to delete the file.",
      });
      continue;
    }
    try {
      // 叶子链接只解除目录项；祖先联接点内的普通文件删除复核过的真实落点。
      await fileSystemPort.removeFile(
        {
          missingOk: true,
          path: item.symlinkUnlinkOnly ? item.declaredPath : revalidated.normalizedPath,
          trace: traceContext,
        },
        abortSignal ? { signal: abortSignal } : undefined,
      );
      deletedPaths.push(item.displayPath);
    } catch (error) {
      if (isFileSystemPortError(error) && error.code === "not_found") {
        deletedPaths.push(item.displayPath);
        continue;
      }
      failedDeletes.push({
        path: item.displayPath,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { deletedPaths, failedDeletes, rejectedPaths };
}

function emitDocEditEvent(
  runtime: AgentRuntimeInternal,
  type: typeof SessionEventType.PermissionRequested | typeof SessionEventType.PermissionResolved,
  payload: Record<string, unknown>,
  traceContext: TraceContext,
): Promise<void> {
  const event = runtime.createEvent(type, payload, traceContext);
  return runtime.appendEvent(event, traceContext);
}

/**
 * 原生 RequestDocEdit 与 Antigravity zcode_request_doc_edit 的唯一 Core 执行实现。
 */
export async function requestDocEditForRuntime(
  runtime: AgentRuntimeInternal,
  input: RequestDocEditInput,
  options: {
    toolCallId?: string;
    traceContext: TraceContext;
    abortSignal?: AbortSignal;
    /** 外部执行器工具调用的展示名（缺省 RequestDocEdit）。 */
    toolName?: string;
    external?: { signal?: AbortSignal };
  },
): Promise<RequestDocEditOutput> {
  const traceContext = options.traceContext;
  const state = readRuntimeExecutionState(runtime);
  if (
    !isIntentGovernanceContext({
      mode: runtime.getMode(),
      planEnabled: runtime.getPlanEnabled(),
      governanceMode: state.governanceMode,
    })
  ) {
    return {
      status: "unavailable",
      message:
        "RequestDocEdit is only available in Intent mode. In Native mode, edit files directly with Write/Edit according to the session execution policy.",
    };
  }
  if (runtime.config.taskType === "subagent_child") {
    return {
      status: "unavailable",
      message: "RequestDocEdit is not available inside subagents.",
    };
  }
  const lifetimeSignal = getRuntimeExternalApprovalLifetime(runtime);
  const recordDecision = captureRuntimeIntentTaskDocEditDecision(runtime);
  const turnApprovalSignal = options.abortSignal
    ? AbortSignal.any([options.abortSignal, lifetimeSignal])
    : lifetimeSignal;
  const abortSignal = options.external?.signal
    ? AbortSignal.any([turnApprovalSignal, options.external.signal])
    : turnApprovalSignal;
  const workingDirectory = runtime.workingDirectory;
  const workspaceRoot = runtime.workspaceRoot;
  let projectRules: PermissionRuleset | null;
  try {
    projectRules = await loadExternalProjectRules(runtime, { failClosed: true });
  } catch {
    return rejected("Project deny rules could not be checked; no files were changed.");
  }
  const precheck = precheckDocEditRequest(input, { workingDirectory, workspaceRoot });
  if (!precheck.ok) return precheck.output;
  for (const item of precheck.items) {
    const denial = findDeniedDocPath(
      projectRules,
      item,
      item.rawPath,
      workingDirectory,
      workspaceRoot,
    );
    if (denial) return rejected(denial);
  }

  const toolName = options.toolName ?? DOC_EDIT_TOOL_NAME;
  if (abortSignal.aborted || runtime.shuttingDown) {
    const error = abortSignal.reason ?? new Error("Session runtime closed");
    if (!options.external) throw error;
    return { status: "denied", message: error instanceof Error ? error.message : String(error) };
  }
  // 续期仅免弹，不绕过以上预检和双路径 deny，也不授予未申报目标。
  if (
    isRuntimeIntentTaskDocEditContinuationAuthorized(runtime) &&
    precheck.items.every(
      (item) =>
        item.operation === "upsert" &&
        !item.outsideWorkspace &&
        !item.isSymbolicLink &&
        !item.isSecurityConfig,
    )
  ) {
    const approvedUpsertPaths = precheck.items.map((item) => item.displayPath);
    addRuntimeIntentApprovedDocPaths(
      runtime,
      precheck.items.map((item) => item.realPathKey),
    );
    runtime.logger?.info("Automatically approved Intent task continuation file edits", {
      event: "runtime.intent.doc_edit.continuation_approved",
      sessionId: runtime.sessionId,
      turnId: traceContext.turnId,
      toolCallId: options.toolCallId,
      toolName,
      branchGeneration: runtime.branchGeneration,
      fileCount: approvedUpsertPaths.length,
    });
    return {
      status: "approved",
      message:
        "Automatically approved regular workspace upserts for the already approved Intent task. Use Write/Edit only on the approved upsert paths for the rest of this turn.",
      approvedUpsertPaths,
      deletedPaths: [],
      rejectedPaths: [],
    };
  }

  const toolCallId = (options.toolCallId ?? `req_doc_edit_${crypto.randomUUID()}`) as ToolCallId;
  const requestId = `perm_${crypto.randomUUID()}`;
  const docEdit = buildDocEditContext(precheck);
  const request: PermissionBrokerRequest = {
    approvalMode: "user-once",
    docEdit,
    input,
    mode: runtime.getMode(),
    optionsPolicy: "doc-edit-batch",
    reason: `Intent mode requires batch approval before changing ${precheck.items.length} file${precheck.items.length === 1 ? "" : "s"}`,
    requestedAt: new Date(),
    requestId,
    riskLevel: "medium",
    ruleId: INTENT_DOC_EDIT_RULE_ID,
    reasonCode: "intentDocEdit",
    sessionId: runtime.sessionId,
    sideEffectScope: "workspace",
    suggestedPermissionUpdates: [],
    toolCallId,
    toolName,
    traceId: traceContext.traceId,
    ...(traceContext.turnId ? { turnId: traceContext.turnId } : {}),
  };

  const applyDecision = async (
    result: PermissionBrokerResult,
    deferred?: RuntimeDeferredApprovalContext,
  ): Promise<RequestDocEditOutput> => {
    if (result.decision !== "allow" && result.decision !== "modify") {
      const feedback = readTrimmed(result.reason);
      return {
        status: "denied",
        message:
          "The user denied the file edit batch. Do not repeat the same RequestDocEdit in this turn without a new user message; adjust based on the feedback or continue in chat.",
        deletedPaths: [],
        approvedUpsertPaths: [],
        rejectedPaths: precheck.items.map((item) => item.displayPath),
        ...(feedback ? { feedback } : {}),
      };
    }

    const selected = filterApprovedPaths(result.approvedDocPaths, precheck);
    if (selected.length === 0) {
      const feedback = readTrimmed(result.reason);
      return {
        status: "denied",
        message:
          "No file was selected in the batch approval card; nothing was deleted or approved for editing.",
        deletedPaths: [],
        approvedUpsertPaths: [],
        rejectedPaths: precheck.items.map((item) => item.displayPath),
        ...(feedback ? { feedback } : {}),
      };
    }

    const deleteItems = selected.filter((item) => item.operation === "delete");
    const upsertItems = selected.filter((item) => item.operation === "upsert");
    // HTTP 取消只撤回待批的卡，不把已获批的同步删除绑到已结束的 HTTP 连接。
    const deletion = await deleteApprovedDocuments(
      runtime,
      workspaceRoot,
      workingDirectory,
      deleteItems,
      traceContext,
      deferred?.signal ?? turnApprovalSignal,
    );

    const approvedUpsertKeys = upsertItems.map((item) => item.realPathKey);
    // 删除跨异步 I/O：期间若被回退、切模式或普通新轮取代，不再授权或唤醒。
    if (lifetimeSignal.aborted || (deferred && !deferred.isCurrent())) {
      return rejected("File approval is no longer current.");
    }
    if (approvedUpsertKeys.length > 0) {
      if (deferred) {
        addRuntimePendingContinuationDocEditGrant(runtime, {
          branchGeneration: deferred.branchGeneration,
          approvedUpsertKeys,
        });
      } else {
        addRuntimeIntentApprovedDocPaths(runtime, approvedUpsertKeys);
      }
    }
    const selectedKeys = new Set(selected.map((item) => item.declaredPathKey));
    const rejectedPaths = [
      ...precheck.items
        .filter((item) => !selectedKeys.has(item.declaredPathKey))
        .map((item) => item.displayPath),
      ...deletion.rejectedPaths,
    ];
    const approvedUpsertPaths = upsertItems.map((item) => item.displayPath);
    const status =
      rejectedPaths.length > 0 || deletion.failedDeletes.length > 0
        ? "partially_approved"
        : "approved";
    const feedback = readTrimmed(result.reason);
    const messageParts = [
      `File edit batch ${status}: ${deletion.deletedPaths.length} deleted, ${approvedUpsertPaths.length} approved for editing.`,
      approvedUpsertPaths.length > 0
        ? deferred
          ? "Continue now with Write/Edit on the approved upsert paths in this background continuation only; other files still require a new RequestDocEdit."
          : "You may now use Write/Edit on the approved upsert paths for the rest of this turn; other files still require a new RequestDocEdit."
        : "",
      deletion.failedDeletes.length > 0
        ? `Some deletions failed: ${deletion.failedDeletes.map((item) => item.path).join(", ")}.`
        : "",
    ].filter(Boolean);
    return {
      status,
      message: messageParts.join(" "),
      deletedPaths: deletion.deletedPaths,
      ...(deletion.failedDeletes.length > 0 ? { failedDeletes: deletion.failedDeletes } : {}),
      approvedUpsertPaths,
      rejectedPaths,
      ...(feedback ? { feedback } : {}),
    };
  };

  try {
    const result = await waitForRuntimeApproval(runtime, {
      request,
      requestedPayload: {
        requestId,
        toolCallId,
        toolName,
        riskLevel: request.riskLevel,
        reason: request.reason,
        input,
        approvalMode: request.approvalMode,
        optionsPolicy: request.optionsPolicy,
        ruleId: request.ruleId,
        reasonCode: request.reasonCode,
        docEdit,
        suggestedPermissionUpdates: [],
      },
      emitEvent: (type, payload) => emitDocEditEvent(runtime, type, payload, traceContext),
      turnSignal: options.abortSignal,
      requestSignal: options.external?.signal,
      lifetimeSignal,
      onDecision: (result) =>
        recordDecision(result, filterApprovedPaths(result.approvedDocPaths, precheck).length > 0),
      onDeferred: options.external
        ? async (result, context) => {
            const notify = (output: RequestDocEditOutput) =>
              notifyDeferredExternalApproval(runtime, {
                taskId: `deferred_doc_edit_${requestId}`,
                toolName,
                traceContext,
                output,
              });
            if (result.decision === "allow" || result.decision === "modify") {
              const output = await applyDecision(result, context);
              if (context.isCurrent()) notify(output);
              return;
            }
            const feedback = readDeferredApprovalDenialFeedback(result);
            if (feedback)
              notify({
                status: "denied",
                message: "The user denied the file edit batch.",
                feedback,
              });
          }
        : undefined,
    });
    if ("status" in result) return result;
    abortSignal?.throwIfAborted();
    return await applyDecision(result);
  } catch (error) {
    if (!options.external) throw error;
    return { status: "denied", message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 权限确认窗前的只读展示上下文（供 PermissionService 能力解析）：仅 Intent 主会话且
 * RequestDocEdit 入参合法时按磁盘状态算出客观动作；任一预检失败返回 undefined（由 handler 返回可恢复结果）。
 */
export function resolveRuntimeDocEditContext(
  runtime: AgentRuntimeInternal,
  input: unknown,
  toolName?: string,
): PermissionDocEditContext | undefined {
  if (toolName !== undefined && toolName !== DOC_EDIT_TOOL_NAME) return undefined;
  if (runtime.config.taskType === "subagent_child") return undefined;
  const state = readRuntimeExecutionState(runtime);
  if (
    !isIntentGovernanceContext({
      mode: runtime.getMode(),
      planEnabled: runtime.getPlanEnabled(),
      governanceMode: state.governanceMode,
    })
  ) {
    return undefined;
  }
  const parsed = parseDocEditInput(input);
  if (!parsed) return undefined;
  const precheck = precheckDocEditRequest(parsed, {
    workingDirectory: runtime.workingDirectory,
    workspaceRoot: runtime.workspaceRoot,
  });
  if (!precheck.ok) return undefined;
  return buildDocEditContext(precheck);
}

/** 供外部执行器（Antigravity zcode-host）经 ExternalTurnHost.docEdit 调用同一 Core 总卡实现。 */
export function createExternalTurnDocEditHost(
  runtime: AgentRuntimeInternal,
  options: { traceContext: TraceContext; abortSignal?: AbortSignal },
): ExternalTurnDocEditHost {
  return {
    requestDocEdit: (input, approvalOptions) =>
      requestDocEditForRuntime(runtime, input, {
        traceContext: options.traceContext,
        abortSignal: options.abortSignal,
        toolName: "zcode_request_doc_edit",
        external: approvalOptions ?? {},
      }),
  };
}

/** 只读快照：当前主 runtime 的已批准文件路径（供外部执行器透传评估）。 */
export function readRuntimeIntentApprovedDocPaths(
  runtime: AgentRuntimeInternal,
): readonly string[] {
  return getRuntimeIntentApprovedDocPaths(runtime);
}
