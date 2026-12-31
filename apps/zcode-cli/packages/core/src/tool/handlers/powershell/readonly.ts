import type { PermissionIntentCommandRunConfirmReason } from "@zcode/shared/zcode-protocol-v4";
import { classifyArgvNonReadOnly } from "../bash-semantics.js";
import {
  isGitRuntimeContextUnsafe,
  type BashReadonlyRuntimeContext,
} from "../bash-git-runtime-safety.js";
import type { BashCommandInvocation } from "../bash-command-parser.js";
import { evaluateBashReadonlyPolicy, hasKnownBashWriteOption } from "../bash-readonly-policy.js";
import {
  tokenizePowerShellCommand,
  type PowerShellLexFailure,
  type PowerShellToken,
} from "./tokenizer.js";

/**
 * PowerShell 只读判定（纯函数，不拉起 PowerShell 进程，fail-closed）：
 * 认不出的语法、动态展开、成员调用、非白名单 cmdlet 一律非只读；外部裸程序按 PowerShell 词法分词后
 * 复用现有 argv 级只读策略与 git 运行环境检查。只读布尔与 confirmReason 来自同一次词法+语法分析。
 */

export interface PowerShellReadOnlyAssessment {
  readOnly: boolean;
  confirmReason?: PermissionIntentCommandRunConfirmReason;
}

/** cmdlet 白名单（含别名，全部小写索引）：canonical 用于统一分流 Where-Object 等特别约束。 */
const READONLY_CMDLET_ALIASES: ReadonlyMap<string, string> = new Map(
  (
    [
      ["get-childitem", "gci", "ls", "dir"],
      ["get-content", "gc", "cat", "type"],
      ["get-item", "gi"],
      ["get-itemproperty", "gp"],
      ["get-itempropertyvalue", "gpv"],
      ["get-acl"],
      ["get-location", "gl", "pwd"],
      ["get-date"],
      ["get-timezone", "gtz"],
      ["get-culture"],
      ["get-uiculture"],
      ["get-host"],
      ["get-psdrive", "gdr"],
      ["get-volume"],
      ["get-alias", "gal"],
      ["get-history", "h", "ghy"],
      ["get-command", "gcm"],
      ["get-member", "gm"],
      ["get-help"],
      ["get-filehash"],
      ["get-process", "gps"],
      ["get-nettcpconnection"],
      ["get-netipaddress"],
      ["get-netroute"],
      ["get-netudpendpoint"],
      ["get-service", "gsv"],
      ["get-module", "gmo"],
      ["get-ciminstance"],
      ["group-object", "group"],
      ["get-unique", "gu"],
      ["convertfrom-csv"],
      ["convertto-csv"],
      ["convertto-json"],
      ["convertfrom-json"],
      ["split-path"],
      ["join-path"],
      ["compare-object"],
      ["test-path"],
      ["test-json"],
      ["resolve-path"],
      ["select-string", "sls"],
      ["select-object", "select"],
      ["where-object", "where", "?"],
      ["sort-object", "sort"],
      ["measure-object", "measure"],
      ["format-table", "ft"],
      ["format-list", "fl"],
      ["format-wide", "fw"],
      ["format-custom", "fc"],
      ["out-string"],
      ["write-output", "echo", "write"],
    ] as const
  ).flatMap((group) => {
    const canonical = group[0];
    return group.map((alias) => [alias, canonical] as const);
  }),
);

// 同一 cmdlet 在不同 PowerShell 版本中可能支持远程参数；不能仅凭动词 Get 判为本地查询。
const LOCAL_ONLY_CMDLETS = new Set([
  "get-nettcpconnection",
  "get-netipaddress",
  "get-netroute",
  "get-netudpendpoint",
  "get-service",
  "get-module",
  "get-ciminstance",
  "get-process",
  "get-volume",
]);
const REMOTE_CMDLET_PARAMETERS = ["computername", "cimsession", "pssession", "credential"];
const NON_TERMINAL_HELP_PARAMETERS = ["online", "showwindow"];
const TEST_JSON_SCHEMA_PARAMETERS = ["schema", "schemafile", "fetchexternalreference"];
const NON_LOCAL_ARGUMENT_RE = /^(?:[^:]+::)?(?:[\\/]{2}|[a-z][\w+.-]*:\/\/)/i;

function hasParameterPrefix(token: PowerShellToken, parameters: readonly string[]): boolean {
  const name = /^--?([^:,\s]+)/.exec(token.value.toLowerCase())?.[1];
  return name !== undefined && parameters.some((parameter) => parameter.startsWith(name));
}

const REMOVE_ITEM_NAMES = new Set([
  "remove-item",
  "rm",
  "ri",
  "del",
  "erase",
  "rd",
  "rmdir",
  "remove-itemproperty",
  "clear-item",
]);
const PS_WRITE_NAMES = new Set([
  "set-content",
  "add-content",
  "out-file",
  "new-item",
  "ni",
  "copy-item",
  "cp",
  "cpi",
  "move-item",
  "mv",
  "mi",
  "rename-item",
  "ren",
  "rni",
  "set-item",
  "si",
  "set-itemproperty",
  "sp",
  "new-itemproperty",
  "mkdir",
  "md",
  "clear-content",
  "clc",
  "stop-process",
  "spps",
  "kill",
  "set-variable",
  "sv",
]);
const PS_SCRIPT_NAMES = new Set([
  "foreach-object",
  "%",
  "invoke-expression",
  "iex",
  "invoke-command",
  "icm",
  "start-process",
  "saps",
  "start-job",
  "sajb",
]);
const PS_INSTALL_NAMES = new Set([
  "install-module",
  "install-package",
  "install-script",
  "save-module",
  "save-package",
  "update-module",
]);
const PS_LOCATION_NAMES = new Set([
  "set-location",
  "cd",
  "sl",
  "chdir",
  "pushd",
  "push-location",
  "popd",
  "pop-location",
]);

const WHERE_COMPARISON_OPERATORS = new Set(
  [
    "eq",
    "ne",
    "gt",
    "ge",
    "lt",
    "le",
    "like",
    "notlike",
    "match",
    "notmatch",
    "contains",
    "notcontains",
    "in",
    "notin",
  ].flatMap((operator) => [`-${operator}`, `-i${operator}`, `-c${operator}`]),
);

type SyntaxFailure = PermissionIntentCommandRunConfirmReason;

function failure(kind: SyntaxFailure["kind"], segment?: string): SyntaxFailure {
  return segment && segment.length > 0 ? { kind, segment } : { kind };
}

export function analyzePowerShellCommand(
  command: string,
  context?: BashReadonlyRuntimeContext,
): PowerShellReadOnlyAssessment {
  if (!command || command.trim().length === 0) {
    return { readOnly: false, confirmReason: failure("unknown_command") };
  }
  const lex = tokenizePowerShellCommand(command);
  if (lex.unclosedQuote) {
    return {
      readOnly: false,
      confirmReason: failure("unsupported_syntax", lex.unclosedQuote),
    };
  }
  if (lex.forbidden.length > 0) {
    const residual = filterSafePowerShellFailures(command, lex.tokens, lex.forbidden);
    if (residual.length > 0) {
      const first = residual[0]!;
      return { readOnly: false, confirmReason: failure(first.kind, first.segment) };
    }
  }

  const { groups: statements } = splitTopLevelTokens(lex.tokens, (token) => token.kind === "sep");
  if (statements.length === 0) {
    return { readOnly: false, confirmReason: failure("unknown_command") };
  }

  for (const statement of statements) {
    // && / || 仅在顶层分隔完整管道，空段必须报出相邻的连接符。
    const { groups: chain, separators } = splitTopLevelTokens(
      statement,
      (token) =>
        (token.kind === "call" && token.value === "&&") ||
        (token.kind === "pipe" && token.value === "||"),
      false,
    );
    for (const [index, segment] of chain.entries()) {
      const issue =
        segment.length === 0
          ? failure("unsupported_syntax", (separators[index] ?? separators[index - 1])?.value)
          : evaluatePipelineSlice(segment, command, context);
      if (issue) return { readOnly: false, confirmReason: issue };
    }
  }
  return { readOnly: true };
}

export function isPowerShellReadOnlyCommand(
  command: string,
  context?: BashReadonlyRuntimeContext,
): boolean {
  return analyzePowerShellCommand(command, context).readOnly;
}

/** 仅按当前括号深度 0 的分隔符切分，且丢弃纯空段（`;` 或换行产生的空语句合法忽略）。 */
function splitTopLevelTokens(
  tokens: readonly PowerShellToken[],
  isSeparator: (token: PowerShellToken) => boolean,
  dropEmpty = true,
): { groups: PowerShellToken[][]; separators: PowerShellToken[] } {
  const groups: PowerShellToken[][] = [];
  const separators: PowerShellToken[] = [];
  let current: PowerShellToken[] = [];
  let depth = 0;
  const flush = () => {
    if (current.length > 0 || !dropEmpty) groups.push(current);
    current = [];
  };
  for (const token of tokens) {
    if (token.kind === "lparen") depth++;
    if (token.kind === "rparen") depth = Math.max(0, depth - 1);
    if (depth === 0 && isSeparator(token)) {
      separators.push(token);
      flush();
      continue;
    }
    current.push(token);
  }
  flush();
  return { groups, separators };
}

function hasNestedTokenKind(
  tokens: readonly PowerShellToken[],
  kind: PowerShellToken["kind"],
): boolean {
  return tokens.some((token) => token.kind === kind);
}

function evaluatePipelineSlice(
  tokens: readonly PowerShellToken[],
  source: string,
  context: BashReadonlyRuntimeContext | undefined,
): SyntaxFailure | undefined {
  // 一个只读管道内部不允许语句分隔（`;` / 换行）或调用运算符（`&`）——括号里也只能是一个只读管道。
  if (tokens.length === 0 || hasNestedTokenKind(tokens, "sep")) {
    return failure("unsupported_syntax", ";");
  }
  const call = tokens.find((token) => token.kind === "call");
  if (call) return failure("unsupported_syntax", call.value);
  const pipeTokens = tokens.filter((token) => token.kind === "pipe");
  if (pipeTokens.some((token) => token.value === "||")) {
    return failure("unsupported_syntax", "||");
  }
  const { groups: stages } = splitTopLevelTokens(tokens, (token) => token.kind === "pipe", false);
  for (const stage of stages) {
    if (stage.length === 0) return failure("unsupported_syntax", "|");
    const issue = evaluateStageSlice(stage, source, context);
    if (issue) return issue;
  }
  return undefined;
}

function findMatchingParen(tokens: readonly PowerShellToken[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i++) {
    if (tokens[i]!.kind === "lparen") depth++;
    else if (tokens[i]!.kind === "rparen") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function evaluateStageSlice(
  stage: readonly PowerShellToken[],
  source: string,
  context: BashReadonlyRuntimeContext | undefined,
): SyntaxFailure | undefined {
  const first = stage[0]!;

  // 形式一：整段就是一个括号包裹的只读管道，如 (Get-Location)；后面不能再接其它调用参数。
  if (first.kind === "lparen") {
    const closeIndex = findMatchingParen(stage, 0);
    if (closeIndex < 0 || closeIndex !== stage.length - 1) {
      return failure("unsupported_syntax", "(");
    }
    const inner = stage.slice(1, closeIndex);
    if (inner.length === 0) return failure("unsupported_syntax", "()");
    return evaluatePipelineSlice(inner, source, context);
  }

  if (first.kind === "safe_redirect") return failure("unsupported_syntax", first.raw);
  if (first.kind !== "word" || first.value.length === 0 || first.value.startsWith("-")) {
    return failure("unknown_command", first.raw || first.value);
  }

  const argTokens = stage.slice(1);
  // 参数中的每个 `(...)` 必须是平衡、无多语句且内部为只读管道的子表达式；同时收集顶层 word 参数。
  const argWordTokens: PowerShellToken[] = [];
  let hasParenArg = false;
  for (let i = 0; i < argTokens.length; i++) {
    const token = argTokens[i]!;
    if (token.kind === "safe_redirect") continue;
    if (token.kind === "lparen") {
      hasParenArg = true;
      const closeIndex = findMatchingParen(argTokens, i);
      if (closeIndex < 0) return failure("unsupported_syntax", "(");
      const inner = argTokens.slice(i + 1, closeIndex);
      if (inner.length === 0) return failure("unsupported_syntax", "()");
      const innerIssue = evaluatePipelineSlice(inner, source, context);
      if (innerIssue) return innerIssue;
      i = closeIndex;
      continue;
    }
    if (token.kind === "op" && token.value === "{") {
      const closeIndex = findMatchingBrace(argTokens, i);
      if (closeIndex < 0) return failure("unsupported_syntax", "{");
      const blockTokens = argTokens.slice(i + 1, closeIndex);
      const canonical = READONLY_CMDLET_ALIASES.get(first.value.toLowerCase());
      if (canonical !== "where-object" || !isSafeWhereObjectScriptBlock(blockTokens)) {
        return failure("script", "{");
      }
      // 合法的纯字面量 Where-Object { ... } 脚本块，直接标记已通过并跳过块内 token。
      i = closeIndex;
      argWordTokens.push({
        ...token,
        kind: "word",
        value: "__safe_where_block__",
        raw: source.slice(token.start, argTokens[closeIndex]!.end),
        end: argTokens[closeIndex]!.end,
      });
      continue;
    }
    if (token.kind !== "word") {
      return failure("unsupported_syntax", token.raw || token.value);
    }
    argWordTokens.push(token);
  }

  const lowerName = first.value.toLowerCase();
  const canonicalCmdlet = READONLY_CMDLET_ALIASES.get(lowerName);
  if (canonicalCmdlet) {
    if (LOCAL_ONLY_CMDLETS.has(canonicalCmdlet)) {
      const remote = argWordTokens.find((token) =>
        hasParameterPrefix(token, REMOTE_CMDLET_PARAMETERS),
      );
      if (remote) return failure("unsupported_syntax", remote.raw);
    }
    if (canonicalCmdlet === "get-help" || canonicalCmdlet === "test-json") {
      // -Online / -ShowWindow 会打开浏览器或 GUI；旧版 JSON schema 可隐式解析外部引用。
      // 只接受可静态核验的本地终端帮助和 JSON 语法检查；两者均拒绝显式远程路径。
      const restrictedParameters =
        canonicalCmdlet === "get-help" ? NON_TERMINAL_HELP_PARAMETERS : TEST_JSON_SCHEMA_PARAMETERS;
      const restricted = argWordTokens.find(
        (token) =>
          token.dynamic ||
          hasParameterPrefix(token, restrictedParameters) ||
          NON_LOCAL_ARGUMENT_RE.test(token.value.replace(/^--?[^:,\s]+:/, "").trimStart()),
      );
      if (restricted) return failure("unsupported_syntax", restricted.raw);
      if (hasParenArg) return failure("unsupported_syntax", "(");
    }
    if (
      canonicalCmdlet === "where-object" &&
      !argWordTokens.some((word) => word.value === "__safe_where_block__") &&
      !isWhereObjectAttributeComparison(argWordTokens)
    ) {
      return failure("unsupported_syntax", first.value);
    }
    return undefined;
  }

  // 非白名单 PowerShell cmdlet / 别名：给出精准分类（delete / write / script / install 等）。
  if (REMOVE_ITEM_NAMES.has(lowerName)) return failure("delete", first.value);
  if (PS_SCRIPT_NAMES.has(lowerName)) return failure("script", first.value);
  if (PS_INSTALL_NAMES.has(lowerName)) return failure("install", first.value);
  if (PS_WRITE_NAMES.has(lowerName)) return failure("write", first.value);
  if (PS_LOCATION_NAMES.has(lowerName)) return failure("unknown_command", first.value);

  // PowerShell Verb-Noun 形式的未白名单 cmdlet 一律按未知命令拒绝，不落入 POSIX 外部程序 argv 策略。
  if (/^[a-z]+-[a-z][\w-]*$/i.test(first.value)) {
    return failure("unknown_command", first.value);
  }

  // 外部程序：必须是裸程序名（禁止 `.\foo.exe` 工作区同名程序、脚本文件、参数中夹带括号子表达式）。
  if (
    first.value.includes("\\") ||
    first.value.includes("/") ||
    first.value.startsWith(".") ||
    hasParenArg
  ) {
    return failure(
      /\.(?:ps1|bat|cmd|psm1)$/i.test(first.value) || hasParenArg ? "script" : "unknown_command",
      first.value,
    );
  }
  if (/\.(?:ps1|psm1|bat|cmd|vbs)$/i.test(first.value)) {
    return failure("script", first.value);
  }

  const programName = lowerName.endsWith(".exe") ? lowerName.slice(0, -4) : lowerName;
  if (!programName || PS_LOCATION_NAMES.has(programName)) {
    return failure("unknown_command", first.value);
  }

  if (
    [
      "git",
      "systeminfo",
      "ipconfig",
      "tasklist",
      "npm",
      "pnpm",
      "pip",
      "pip3",
      "reg",
      "rg",
    ].includes(programName)
  ) {
    // Windows PowerShell 5.1 可将未转义的双引号交给 Win32 CommandLineToArgvW，导致参数分裂；
    // 单引号不是该解析器的分隔符，允许作为参数字面量。动态求值与成对双引号仍拒绝。
    const restricted = argWordTokens.find(
      (token) => token.dynamic || token.raw.includes('""') || token.value.includes('"'),
    );
    if (restricted) return failure("unsupported_syntax", restricted.raw);
  }

  const allWordTokens = [first, ...argWordTokens];
  const words = allWordTokens.map((token) => ({
    value: token.value,
    dynamic: token.dynamic,
    hasUnquotedGlob: token.hasUnquotedGlob,
    start: token.start,
    end: token.end,
  }));
  const argv = [programName, ...argWordTokens.map((token) => token.value)];
  const lastToken = allWordTokens[allWordTokens.length - 1]!;
  const invocation: BashCommandInvocation = {
    words,
    argv,
    commandText: source.slice(first.start, lastToken.end),
    envAssignments: [],
    hasAssignmentPrefix: false,
    hasDynamicWords: false,
    hasRedirects: false,
    name: programName,
    redirects: [],
  };

  if (hasKnownBashWriteOption(invocation)) {
    return classifyArgvNonReadOnly(argv, true);
  }
  const policy = evaluateBashReadonlyPolicy(invocation, context);
  if (typeof policy === "string") return failure("unsupported_syntax", policy);
  if (policy !== true) return classifyArgvNonReadOnly(argv, false);
  // git 运行环境检查：不可信 .git / 裸仓库指示目录下不自动判只读（与原生 bash 同源）。
  if (programName === "git" && isGitRuntimeContextUnsafe(context)) {
    return failure("unknown_command", first.value);
  }
  return undefined;
}

const SAFE_ENV_READ_PREFIX_RE = /^\$env:[A-Za-z_][A-Za-z0-9_]*/i;
const SAFE_WHERE_PROPERTY_RE = /^\$(?:_|PSItem)(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/i;
const SAFE_WHERE_LITERAL_TOKENS = new Set(["$true", "$false", "$null"]);
const SAFE_WHERE_LOGICAL_OPERATORS = new Set(["-and", "-or"]);
const SAFE_WHERE_MAX_CLAUSES = 4;

function findMatchingBrace(tokens: readonly PowerShellToken[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === "op" && token.value === "{") depth++;
    else if (token.kind === "op" && token.value === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isSafeWhereLiteralToken(token: PowerShellToken): boolean {
  if (token.kind !== "word") return false;
  // 检查整个原词，而不是只看起止引号，避免把中间夹有赋值的拼接误作字面量。
  if (/^'(?:[^']|'')*'$/.test(token.raw)) return true;
  if (/^"(?:[^"]|"")*"$/.test(token.raw) && !token.dynamic) return true;
  if (/^-?\d+(?:\.\d+)?$/.test(token.raw)) return true;
  if (SAFE_WHERE_LITERAL_TOKENS.has(token.raw.toLowerCase())) return true;
  return false;
}

/**
 * 仅允许 1–4 条属性比较或布尔子句（以 -and / -or 连接）。
 * ! 只允许紧贴布尔目标；-not 则作为独立前缀，不允许叠加取反。
 * 拒绝嵌套脚本块、括号、管道、分号、方法调用与任何赋值或动态求值。
 */
function isSafeWhereObjectScriptBlock(blockTokens: readonly PowerShellToken[]): boolean {
  if (blockTokens.length === 0 || blockTokens.some((token) => token.kind !== "word")) {
    return false;
  }
  let index = 0;
  for (let clauses = 0; clauses < SAFE_WHERE_MAX_CLAUSES; clauses++) {
    const hasNot = blockTokens[index]?.raw.toLowerCase() === "-not";
    if (hasNot) index++;
    const left = blockTokens[index++]?.raw;
    if (left === undefined) return false;
    const hasBang = left.startsWith("!");
    if (hasBang && hasNot) return false;
    if (!SAFE_WHERE_PROPERTY_RE.test(hasBang ? left.slice(1) : left)) return false;

    const op = blockTokens[index]?.raw.toLowerCase();
    if (op !== undefined && WHERE_COMPARISON_OPERATORS.has(op)) {
      const right = blockTokens[index + 1];
      if (hasBang || !right || !isSafeWhereLiteralToken(right)) return false;
      index += 2;
    }
    if (index === blockTokens.length) return true;
    if (!SAFE_WHERE_LOGICAL_OPERATORS.has(blockTokens[index++]!.raw.toLowerCase())) return false;
  }
  return false;
}

/**
 * 收集受控放行区间：
 * 1) 白名单只读 cmdlet 后的安全纯字面量 Where-Object { ... } 脚本块（仅放行其花括号与块内 $_ / $PSItem / $true / $false / $null）。
 * 2) 处于非命令位置、非赋值、非成员/下标调用的纯 $env:<IDENT> 读取（如 "$env:APPDATA\foo"）。
 * 其它任何禁用字符原样保留 fail-closed。
 */
function filterSafePowerShellFailures(
  source: string,
  tokens: readonly PowerShellToken[],
  failures: readonly PowerShellLexFailure[],
): PowerShellLexFailure[] {
  const safeWhereRanges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== "word") continue;
    const isStageHead =
      i === 0 ||
      tokens[i - 1]?.kind === "sep" ||
      tokens[i - 1]?.kind === "pipe" ||
      tokens[i - 1]?.kind === "call" ||
      tokens[i - 1]?.kind === "lparen";
    if (!isStageHead) continue;
    if (READONLY_CMDLET_ALIASES.get(token.value.toLowerCase()) !== "where-object") continue;
    let openIndex = i + 1;
    while (tokens[openIndex]?.kind === "safe_redirect") openIndex++;
    const openToken = tokens[openIndex];
    if (!openToken || openToken.kind !== "op" || openToken.value !== "{") continue;
    const closeIndex = findMatchingBrace(tokens, openIndex);
    if (closeIndex < 0) continue;
    const blockTokens = tokens.slice(openIndex + 1, closeIndex);
    // 整个块先通过文法验证，才放行块内 $_ / !$_.Property 等形式的 $。
    if (isSafeWhereObjectScriptBlock(blockTokens)) {
      safeWhereRanges.push({ start: openToken.start, end: tokens[closeIndex]!.end });
      i = closeIndex;
    }
  }

  const isInSafeWhereRange = (offset: number): boolean =>
    safeWhereRanges.some((range) => offset >= range.start && offset < range.end);

  const isSafeEnvReadFailure = (failureItem: PowerShellLexFailure): boolean => {
    if (
      failureItem.kind !== "script" ||
      failureItem.segment !== "$" ||
      failureItem.start === undefined
    ) {
      return false;
    }
    const slice = source.slice(failureItem.start);
    const match = SAFE_ENV_READ_PREFIX_RE.exec(slice);
    if (!match) return false;
    const endOffset = failureItem.start + match[0].length;
    const nextChar = source[endOffset];
    // 拒绝下标、方法/属性调用与紧邻赋值（$env:FOO[0] / $env:FOO.Length / $env:FOO=1）。
    if (nextChar === "." || nextChar === "(" || nextChar === "[" || nextChar === "=") {
      return false;
    }
    // 禁止 $env:FOO 作为命令名或赋值左侧（$env:FOO = 1）。
    const tokenIndex = tokens.findIndex(
      (token) => failureItem.start! >= token.start && failureItem.start! < token.end,
    );
    if (tokenIndex < 0) return false;
    const hostToken = tokens[tokenIndex]!;
    if (hostToken.kind !== "word") return false;
    const isStageHead =
      tokenIndex === 0 ||
      tokens[tokenIndex - 1]?.kind === "sep" ||
      tokens[tokenIndex - 1]?.kind === "pipe" ||
      tokens[tokenIndex - 1]?.kind === "call" ||
      tokens[tokenIndex - 1]?.kind === "lparen";
    if (isStageHead) return false;
    const nextToken = tokens[tokenIndex + 1];
    if (nextToken?.kind === "word" && nextToken.value.startsWith("=")) return false;
    return true;
  };

  return failures.filter((item) => {
    if (item.start !== undefined && isInSafeWhereRange(item.start)) {
      return !(
        item.kind === "script" &&
        (item.segment === "{" || item.segment === "}" || item.segment === "$")
      );
    }
    if (isSafeEnvReadFailure(item)) return false;
    return true;
  });
}

/**
 * Where-Object / where / ? 支持属性比较写法（如 `Where-Object Length -gt 10` 或 `-Property Name -EQ foo`）
 * 以及经过安全白名单核验的纯字面量脚本块（`{ $_.Name -notmatch 'foo' }`）。
 */
function isWhereObjectAttributeComparison(words: readonly PowerShellToken[]): boolean {
  if (words.length === 0) return false;
  const lowerValues = words.map((word) => word.value.toLowerCase());
  const hasComparison = lowerValues.some((value) => WHERE_COMPARISON_OPERATORS.has(value));
  if (hasComparison) return true;
  return lowerValues.includes("-property") && words.length >= 2;
}
