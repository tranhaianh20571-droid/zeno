import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import type { BashCommandInvocation } from "./bash-command-parser.js";
import {
  isGitRuntimeContextUnsafe,
  type BashReadonlyRuntimeContext,
} from "./bash-git-runtime-safety.js";
import {
  GIT_GLOBAL_DANGEROUS_FLAGS,
  GIT_GLOBAL_NO_VALUE_FLAGS,
  GIT_READONLY_SUBCOMMAND_POLICIES,
} from "./bash-readonly-policy-commands.js";
import type { BashReadonlyCommandPolicy } from "./bash-readonly-policy-types.js";
import { isExactReadonlyArgv } from "./bash-readonly-policy-argv-direct.js";
import { findDisallowedPolicyArgument } from "./bash-readonly-policy-argv-flags.js";

import { isUnsafeWindowsUncPath } from "./bash-readonly-policy-argv-io.js";

export function isGitReadOnlyCommand(argv: readonly string[]): boolean {
  return evaluateGitReadonlyArgv(argv) === true;
}

export function evaluateGitReadonlyArgv(
  argv: readonly string[],
  words?: BashCommandInvocation["words"],
  context?: BashReadonlyRuntimeContext,
): boolean | string {
  if (isExactReadonlyArgv(argv)) return true;
  const parsed = normalizeGitArgv(argv);
  if (!parsed) return false;
  const { normalized, directories } = parsed;
  if (directories.length > 0 && !words) return false;
  let cwd = context?.workingDirectory ?? process.cwd();
  for (const { value, index } of directories) {
    const word = words?.[index];
    if (!word || word.dynamic || word.hasUnquotedGlob) return argv[index] || "-C";
    const target = resolveGitDirectory(cwd, value);
    if (!target || isGitRuntimeContextUnsafe({ ...context, workingDirectory: target }))
      return value;
    cwd = target;
  }

  for (const [commandPrefix, policy] of sortedGitPolicies()) {
    const prefixWords = commandPrefix.split(" ");
    if (!prefixWords.every((word, index) => normalized[index] === word)) continue;
    if (
      policy.additionalCommandIsDangerousCallback?.(
        commandPrefix,
        normalized.slice(prefixWords.length),
      )
    )
      return false;
    const disallowed = findDisallowedPolicyArgument(normalized, policy, "git", prefixWords.length);
    // diff --output 会直接写文件，仍按既有写操作归因。
    if (commandPrefix.startsWith("git diff") && disallowed === "--output") return false;
    return disallowed ?? true;
  }

  return false;
}

function normalizeGitArgv(
  argv: readonly string[],
): { normalized: string[]; directories: Array<{ value: string; index: number }> } | undefined {
  const directories: Array<{ value: string; index: number }> = [];
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index];
    if (!word) return undefined;
    if (GIT_GLOBAL_NO_VALUE_FLAGS.has(word)) continue;
    if (word.startsWith("-C")) {
      const value = word === "-C" ? argv[++index] : word.slice(2);
      if (value === undefined) return undefined;
      directories.push({ value, index });
      continue;
    }
    if (word.startsWith("-")) return undefined;
    return { normalized: ["git", ...argv.slice(index)], directories };
  }
  return undefined;
}

function resolveGitDirectory(cwd: string, value: string): string | undefined {
  // -C 连续生效；只验证起始或最终目录会漏掉中间仓库。拒绝 Windows 上含糊的盘符相对路径
  // 和 MSYS /x/... 路径；它们可能被 shell / Git 解释成与 node:path 不同的实际目录。
  if (!value.trim() || value.startsWith("-") || value.startsWith("~") || /^[\\/]{2}/.test(value))
    return undefined;
  const windowsPath = value.replaceAll("\\", "/");
  if (/^[a-z]:(?:$|[^/])/i.test(windowsPath)) return undefined;
  if (process.platform === "win32" && windowsPath.startsWith("/")) return undefined;
  const target = resolve(cwd, value);
  if (isUnsafeWindowsUncPath(target)) return undefined;
  try {
    const actual = realpathSync.native(isAbsolute(value) ? value : `${cwd}${sep}${value}`);
    // 用真实目录检查祖先；仅沿符号链接的字面路径向上会漏掉目标所在的裸仓库。
    return !isUnsafeWindowsUncPath(actual) &&
      actual === realpathSync.native(target) &&
      statSync(actual).isDirectory()
      ? actual
      : undefined;
  } catch {
    return undefined;
  }
}

export function hasDangerousGitGlobalOption(argv: readonly string[]): boolean {
  // 只看子命令之前的全局参数区。子命令之后的 -c/-C 是子命令自己的参数
  // （git grep -c 计数、git diff/blame -C 找复制），由各子命令的安全参数表判定。
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index];
    if (!word) continue;
    if (hasDangerousGitGlobalOptionWord(word)) return true;
    if (word === "-C") {
      index += 1;
      continue;
    }
    if (!word.startsWith("-")) return false;
  }
  return false;
}

function hasDangerousGitGlobalOptionWord(word: string): boolean {
  if (word.startsWith("-c") && word.length > 2 && word[2] !== "-") return true;
  if (GIT_GLOBAL_DANGEROUS_FLAGS.has(word)) return true;
  return [...GIT_GLOBAL_DANGEROUS_FLAGS].some((flag) => word.startsWith(`${flag}=`));
}

let gitPoliciesByLength: Array<[string, BashReadonlyCommandPolicy]> | undefined;

function sortedGitPolicies(): Array<[string, BashReadonlyCommandPolicy]> {
  gitPoliciesByLength ??= [...GIT_READONLY_SUBCOMMAND_POLICIES.entries()].sort((left, right) => {
    return right[0].split(" ").length - left[0].split(" ").length;
  });
  return gitPoliciesByLength;
}
