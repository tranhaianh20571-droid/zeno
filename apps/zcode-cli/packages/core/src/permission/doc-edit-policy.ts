// Intent 文件总卡与执行权限共用的路径判定，不持有审批状态。
import { lstatSync, readlinkSync, statSync } from "node:fs";
import nodePath from "node:path";
import {
  extractFileMutationTargets,
  isContainedWithin,
  isIntentFileMutationToolName,
  normalizeAbsolutePath,
  resolveRealPathWithMissingTail,
  type PlanArtifactRuntimeScope,
} from "./plan-mode-policy.js";
import { matchesPermissionRuleContent } from "./rule-matching.js";

export const INTENT_DOC_EDIT_ALLOWED_EXTENSIONS = [
  ".md",
  ".mdx",
  ".txt",
  ".mmd",
  ".mermaid",
] as const;
export const INTENT_DOC_EDIT_MAX_FILES = 20;
export const INTENT_FILE_EDIT_APPROVAL_REQUIRED_MESSAGE =
  "Intent mode requires a file edit batch approval card before writing. Call RequestDocEdit (native) or zcode_request_doc_edit (Antigravity), then edit only approved files.";
export const INTENT_DIRECT_FILE_MUTATION_DENIED_MESSAGE =
  "Intent mode denies unapproved file writes. Use the session Gen UI output directory for interactive previews, the RequestDocEdit / zcode_request_doc_edit batch approval card for standalone or targeted file edits, or an execution Worker for large or multi-file engineering changes.";
export const INTENT_DOC_EDIT_ALLOWED_EXTENSION_SET: ReadonlySet<string> = new Set(
  INTENT_DOC_EDIT_ALLOWED_EXTENSIONS,
);

export type IntentDocEditActualAction = "create" | "modify" | "delete";
export type IntentDocEditOperation = "upsert" | "delete";

export function isIntentDocEditAllowedExtension(filePath: string): boolean {
  return INTENT_DOC_EDIT_ALLOWED_EXTENSION_SET.has(nodePath.extname(filePath).toLowerCase());
}

/** Windows 路径键统一小写，避免大小写差异绕过精确匹配。 */
export function normalizeIntentApprovedDocPathKey(path: string): string {
  const normalized = nodePath.normalize(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isIntentSecurityConfigPath(path: string): boolean {
  const segments = path.toLowerCase().split(/[\\/]/);
  const name = segments.pop() ?? "";
  return (
    name === ".mcp.json" ||
    segments.includes(".git") ||
    ((segments.includes(".zcode") || segments.includes(".claude")) &&
      /^(?:settings.*\.json|permissions.*\.json|hooks\.json|mcp\.json)$/.test(name))
  );
}

export interface ValidateIntentDocEditTargetInput {
  rawPath: string;
  workingDirectory: string;
  workspaceRoot: string;
  operation: IntentDocEditOperation;
}

interface IntentDocEditTarget {
  declaredPath: string;
  declaredPathKey: string;
  normalizedPath: string;
  realPathKey: string;
  displayPath: string;
  actualAction: IntentDocEditActualAction;
  outsideWorkspace: boolean;
  isSymbolicLink: boolean;
  realTargetPath?: string;
  symlinkUnlinkOnly: boolean;
  isSecurityConfig: boolean;
  /** 解除链接时操作的是目录项，须同时复核它所在的真实父目录。 */
  unlinkParentPathKey?: string;
}

export type ValidateIntentDocEditTargetResult =
  | ({ ok: true } & IntentDocEditTarget)
  | { ok: false; reason: string };

function isNotFoundError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined | null)?.code === "ENOENT";
}

function toPosixPath(path: string): string {
  return path.split(nodePath.sep).join("/");
}

function resolveFileMutationPath(rawPath: string, workingDirectory: string): string | undefined {
  if (!rawPath.trim() || rawPath.includes("\0")) return undefined;
  return nodePath.isAbsolute(rawPath)
    ? nodePath.normalize(rawPath)
    : nodePath.isAbsolute(workingDirectory)
      ? nodePath.resolve(workingDirectory, rawPath)
      : undefined;
}

function resolveDeclaredPath(rawPath: string, workingDirectory: string): string | undefined {
  const normalized = resolveFileMutationPath(rawPath, workingDirectory);
  if (!normalized || !nodePath.isAbsolute(normalized)) return undefined;
  if (process.platform === "win32") {
    const root = nodePath.parse(normalized).root;
    // 盘符相对/隐式盘符、设备命名空间和 NTFS 数据流不是明确的常规文件路径。
    if (
      root === "\\" ||
      /^\\\\[?.]\\/.test(root) ||
      /^[a-z]:[^\\/]/i.test(rawPath) ||
      normalized
        .slice(root.length)
        .split("\\")
        .some(
          (segment) =>
            /[:]|[. ]$/.test(segment) ||
            /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(segment),
        )
    )
      return undefined;
  }
  return normalized;
}

function resolveDanglingLinkTarget(declaredPath: string, realParent: string): string | undefined {
  try {
    const target = nodePath.resolve(realParent, readlinkSync(declaredPath));
    return resolveRealPathWithMissingTail(target) ?? target;
  } catch {
    return undefined;
  }
}

/** 项目 deny 同时匹配工具原始入参与声明路径、真实落点；不存在的尾部也要解析祖先联接点。 */
export function collectFileMutationDenySubjects(
  rawPath: string,
  workingDirectory: string,
  workspaceRoot: string,
  inspected?: Pick<IntentDocEditTarget, "declaredPath" | "normalizedPath" | "realTargetPath">,
): string[] {
  const subjects = new Set<string>();
  const add = (path: string) => {
    subjects.add(path);
    subjects.add(path.replaceAll("\\", "/"));
    subjects.add(path.replace(/[\\/]/g, nodePath.sep));
  };
  if (rawPath.length > 0) add(rawPath);
  const declaredPath =
    inspected?.declaredPath ?? resolveFileMutationPath(rawPath, workingDirectory);
  if (!declaredPath) return [...subjects];
  add(declaredPath);
  if (nodePath.isAbsolute(workspaceRoot) && isContainedWithin(workspaceRoot, declaredPath)) {
    add(nodePath.relative(workspaceRoot, declaredPath));
  }
  // 已复核的删除目标直接使用同一次查盘结果，避免匹配规则时又读到另一个落点。
  const realTarget = inspected
    ? nodePath.normalize(inspected.realTargetPath ?? inspected.normalizedPath)
    : resolveRealPathWithMissingTail(declaredPath);
  if (realTarget) {
    add(realTarget);
    const workspaceReal = nodePath.isAbsolute(workspaceRoot)
      ? resolveRealPathWithMissingTail(workspaceRoot)
      : undefined;
    if (workspaceReal && isContainedWithin(workspaceReal, realTarget)) {
      add(nodePath.relative(workspaceReal, realTarget));
    }
  }
  return [...subjects];
}

export function matchesFileMutationDenyContent(subject: string, ruleContent: string): boolean {
  return process.platform === "win32"
    ? matchesPermissionRuleContent(subject.toLowerCase(), ruleContent.toLowerCase())
    : matchesPermissionRuleContent(subject, ruleContent);
}

export function validateIntentDocEditTarget(
  input: ValidateIntentDocEditTargetInput,
): ValidateIntentDocEditTargetResult {
  const rawPath = typeof input.rawPath === "string" ? input.rawPath : "";
  if (!rawPath.trim()) return { ok: false, reason: "File path must be a non-empty string." };
  if (rawPath.includes("\0"))
    return { ok: false, reason: "File path must not contain null bytes." };
  const workingDirectory = normalizeAbsolutePath(input.workingDirectory);
  const workspaceRoot = normalizeAbsolutePath(input.workspaceRoot);
  if (!workingDirectory || !workspaceRoot) {
    return { ok: false, reason: "Workspace root or working directory cannot be resolved." };
  }
  const workspaceReal = resolveRealPathWithMissingTail(workspaceRoot);
  if (!workspaceReal) return { ok: false, reason: "Workspace root cannot be resolved." };
  const declaredPath = resolveDeclaredPath(rawPath, workingDirectory);
  if (!declaredPath) return { ok: false, reason: "Target path cannot be resolved safely." };
  const declaredPathKey = normalizeIntentApprovedDocPathKey(declaredPath);
  const directoryTarget = { ok: false, reason: "Target path is a directory, not a file." } as const;
  if (declaredPathKey === normalizeIntentApprovedDocPathKey(workspaceRoot)) return directoryTarget;

  let exists = false;
  let leafIsSymbolicLink = false;
  try {
    const targetStat = lstatSync(declaredPath);
    exists = true;
    if (targetStat.isDirectory()) return directoryTarget;
    leafIsSymbolicLink = targetStat.isSymbolicLink();
    if (!leafIsSymbolicLink && !targetStat.isFile()) {
      return { ok: false, reason: "Target path is not a regular file." };
    }
  } catch (error) {
    if (!isNotFoundError(error)) return { ok: false, reason: "Target path cannot be inspected." };
  }
  if (input.operation === "delete" && !exists) {
    return { ok: false, reason: "Delete target does not exist." };
  }

  const symlinkUnlinkOnly = input.operation === "delete" && leafIsSymbolicLink;
  let normalizedPath = resolveRealPathWithMissingTail(declaredPath);
  let targetForMetadata = normalizedPath;
  let unlinkParentPathKey: string | undefined;
  if (leafIsSymbolicLink) {
    const realParent = symlinkUnlinkOnly
      ? resolveRealPathWithMissingTail(nodePath.dirname(declaredPath))
      : undefined;
    if (symlinkUnlinkOnly && !realParent) {
      return { ok: false, reason: "Target symbolic link parent cannot be resolved safely." };
    }
    if (realParent) unlinkParentPathKey = normalizeIntentApprovedDocPathKey(realParent);
    try {
      const targetStat = statSync(declaredPath);
      if (targetStat.isDirectory()) return directoryTarget;
      if (!targetStat.isFile()) return { ok: false, reason: "Target path is not a regular file." };
    } catch (error) {
      // 只有确定悬空的叶子链接可解除；循环链接或其他解析错误仍拒绝。
      if (!realParent || !isNotFoundError(error)) {
        return { ok: false, reason: "Target symbolic link cannot be resolved to a file." };
      }
      normalizedPath = declaredPath;
      targetForMetadata = resolveDanglingLinkTarget(declaredPath, realParent);
    }
  }
  if (!normalizedPath) return { ok: false, reason: "Target path cannot be resolved safely." };
  const realPathKey = normalizeIntentApprovedDocPathKey(normalizedPath);
  if (realPathKey === normalizeIntentApprovedDocPathKey(workspaceReal)) return directoryTarget;

  const declaredWithinWorkspace = isContainedWithin(workspaceRoot, declaredPath);
  const displayPath = declaredWithinWorkspace
    ? nodePath.relative(workspaceRoot, declaredPath)
    : declaredPath;
  // 先换成真实工作区前缀，避免 /var 或工作区联接点使普通文件被误标为符号链接。
  const rebasedPath = declaredWithinWorkspace
    ? nodePath.resolve(workspaceReal, displayPath)
    : declaredPath;
  const isSymbolicLink =
    leafIsSymbolicLink || normalizeIntentApprovedDocPathKey(rebasedPath) !== realPathKey;
  const metadataPath = targetForMetadata ?? (symlinkUnlinkOnly ? rebasedPath : normalizedPath);
  return {
    ok: true,
    declaredPath,
    declaredPathKey,
    normalizedPath,
    realPathKey,
    displayPath: toPosixPath(displayPath),
    actualAction: input.operation === "delete" ? "delete" : exists ? "modify" : "create",
    outsideWorkspace: !isContainedWithin(workspaceReal, metadataPath),
    isSymbolicLink,
    ...(isSymbolicLink && targetForMetadata
      ? { realTargetPath: toPosixPath(targetForMetadata) }
      : {}),
    symlinkUnlinkOnly,
    isSecurityConfig:
      isIntentSecurityConfigPath(declaredPath) || isIntentSecurityConfigPath(metadataPath),
    ...(unlinkParentPathKey ? { unlinkParentPathKey } : {}),
  };
}

export type IntentDocMutationClassification = "approved" | "approval_required" | "not_doc";

export interface ClassifyIntentDocMutationInput {
  toolName: string;
  input: unknown;
  workingDirectory: string;
  workspaceRoot: string;
  /** 本轮已批准文件路径集合（规范化 realPathKey）。 */
  approvedDocPathKeys?: ReadonlySet<string> | readonly string[];
  runtimeScope?: PlanArtifactRuntimeScope;
}

/** 先匹配本轮授权；仅未获批目标保留旧文档扩展名拒绝码分流。 */
export function classifyIntentDocMutation(
  input: ClassifyIntentDocMutationInput,
): IntentDocMutationClassification {
  if (!isIntentFileMutationToolName(input.toolName) || input.runtimeScope === "subagent")
    return "not_doc";
  const targets = extractFileMutationTargets(input.toolName, input.input);
  if (!targets?.length) return "not_doc";
  const approved = new Set(input.approvedDocPathKeys ?? []);
  let allApproved = true;
  for (const target of targets) {
    const validated = validateIntentDocEditTarget({
      rawPath: target,
      workingDirectory: input.workingDirectory,
      workspaceRoot: input.workspaceRoot,
      operation: "upsert",
    });
    if (!validated.ok) return "not_doc";
    if (approved.has(validated.realPathKey)) continue;
    if (validated.outsideWorkspace || !isIntentDocEditAllowedExtension(validated.normalizedPath)) {
      return "not_doc";
    }
    allApproved = false;
  }
  return allApproved ? "approved" : "approval_required";
}
