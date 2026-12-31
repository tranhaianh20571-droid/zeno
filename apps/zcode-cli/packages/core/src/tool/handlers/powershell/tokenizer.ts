import type { CommandRunConfirmReasonKind } from "@zcode/shared/zcode-protocol-v4";

/**
 * PowerShell 纯词法分析（不拉起任何 powershell 进程）：
 * - `\` 是普通字符（不作转义）；引号外 `;`、换行与顶层 `&&`/`||` 分隔语句；`|` 是管道。
 * - 单引号内按字面量处理（`''` 为字面单引号）；双引号内保留字面标点，只拒绝 `$`、反引号与 `--%`。
 * - 引号外继续检查脚本、调用与重定向等运算符；危险判定仍拿完整 token 流扫描。
 * - Unicode 弯引号与长短横线（U+2013–U+2015、U+2018–U+201F）全串（含单引号内）拒绝；中文路径不在这些码点内。
 */

export const MAX_POWERSHELL_COMMAND_LENGTH = 10_000;

const UNICODE_SMART_PUNCTUATION_RE = /[\u2013-\u2015\u2018-\u201F]/;

export type PowerShellTokenKind =
  | "word"
  | "sep"
  | "pipe"
  | "call"
  | "lparen"
  | "rparen"
  | "op"
  | "safe_redirect";

export interface PowerShellToken {
  kind: PowerShellTokenKind;
  /** word 为去引号后的解码值；运算符为原文符号。 */
  value: string;
  /** 原始源码切片（用于展示 segment 与偏移定位）。 */
  raw: string;
  start: number;
  end: number;
  hasUnquotedGlob: boolean;
  hasUnquotedComma: boolean;
  /** 词内含 $、反引号等动态求值成分（危险判定按 dynamic 保守处理）。 */
  dynamic: boolean;
}

export interface PowerShellLexFailure {
  kind: CommandRunConfirmReasonKind;
  segment?: string;
  /** 禁用字符在原命令串中的起始偏移（供 readonly 层对受控 $env: / Where-Object 块做精确放行核验）。 */
  start?: number;
}

export interface PowerShellLexResult {
  tokens: PowerShellToken[];
  forbidden: PowerShellLexFailure[];
  unclosedQuote: "'" | '"' | undefined;
  unbalancedParens: boolean;
}

const DYNAMIC_SCRIPT_CHARS = new Set(["$", "{", "}", "[", "]"]);
const SAFE_STDERR_REDIRECT_RE = /^2>(?:&1|[ \t]*\$null)(?=$|[ \t\f\v;|&)\r\n])/i;
const SCOPED_PACKAGE_WORD_RE =
  /^@[a-z0-9_][a-z0-9_.-]*\/[a-z0-9_][a-z0-9_.-]*(?=$|[ \t\f\v;|&)\r\n])/i;

export function hasForbiddenUnicodeSmartPunctuation(source: string): string | undefined {
  const match = UNICODE_SMART_PUNCTUATION_RE.exec(source);
  return match ? match[0] : undefined;
}

export function tokenizePowerShellCommand(source: string): PowerShellLexResult {
  const tokens: PowerShellToken[] = [];
  const forbidden: PowerShellLexFailure[] = [];
  let unclosedQuote: "'" | '"' | undefined;
  let unbalancedParens = false;
  let depth = 0;

  if (source.length > MAX_POWERSHELL_COMMAND_LENGTH) {
    return {
      tokens,
      forbidden: [{ kind: "unsupported_syntax" }],
      unclosedQuote: undefined,
      unbalancedParens: false,
    };
  }

  const smart = hasForbiddenUnicodeSmartPunctuation(source);
  if (smart !== undefined) {
    forbidden.push({ kind: "unsupported_syntax", segment: smart });
  }

  let quote: "'" | '"' | undefined;
  let value = "";
  let start = -1;
  let hasUnquotedGlob = false;
  let hasUnquotedComma = false;
  let dynamic = false;
  let sawTokenPart = false;

  const flushWord = (end: number) => {
    if (!sawTokenPart || start < 0) {
      value = "";
      start = -1;
      hasUnquotedGlob = false;
      hasUnquotedComma = false;
      dynamic = false;
      sawTokenPart = false;
      return;
    }
    tokens.push({
      kind: "word",
      value,
      raw: source.slice(start, end),
      start,
      end,
      hasUnquotedGlob,
      hasUnquotedComma,
      dynamic,
    });
    value = "";
    start = -1;
    hasUnquotedGlob = false;
    hasUnquotedComma = false;
    dynamic = false;
    sawTokenPart = false;
  };

  const beginPart = (index: number) => {
    if (start < 0) start = index;
    sawTokenPart = true;
  };

  const pushToken = (
    kind: PowerShellTokenKind,
    text: string,
    index: number,
    length = text.length,
  ) => {
    flushWord(index);
    tokens.push({
      kind,
      value: text,
      raw: source.slice(index, index + length),
      start: index,
      end: index + length,
      hasUnquotedGlob: false,
      hasUnquotedComma: false,
      dynamic: false,
    });
  };

  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;

    // ── 单引号字符串：只认单引号本身（'' 折叠为字面 '），其余一律字面量 ──
    if (quote === "'") {
      if (c === "'") {
        if (source[i + 1] === "'") {
          value += "'";
          i++;
        } else {
          quote = undefined;
        }
      } else {
        value += c;
      }
      continue;
    }

    // 双引号中的正则与标点只是字面量；原先按引号外语法拒绝，导致只读搜索误弹审批。
    if (quote === '"') {
      if (c === '"') {
        quote = undefined;
        continue;
      }
      if (c === "-" && source.startsWith("--%", i)) {
        forbidden.push({ kind: "unsupported_syntax", segment: "--%" });
        value += "--%";
        i += 2;
        continue;
      }
      if (c === "`") {
        forbidden.push({ kind: "unsupported_syntax", segment: "`" });
        dynamic = true;
        const next = source[i + 1];
        if (next === undefined) {
          value += "`";
          break;
        }
        value += next;
        i++;
        continue;
      }
      if (c === "$") {
        forbidden.push({ kind: "script", segment: c, start: i });
        dynamic = true;
      }
      value += c;
      continue;
    }

    // ── 引号外 ──
    if (c === "'") {
      beginPart(i);
      quote = "'";
      continue;
    }
    if (c === '"') {
      beginPart(i);
      quote = '"';
      continue;
    }
    if (c === "\r" || c === "\n") {
      if (c === "\r" && source[i + 1] === "\n") {
        pushToken("sep", "\n", i, 2);
        i++;
      } else {
        pushToken("sep", "\n", i, 1);
      }
      continue;
    }
    if (c === " " || c === "\t" || c === "\f" || c === "\v") {
      flushWord(i);
      continue;
    }
    if (c === ";") {
      pushToken("sep", ";", i, 1);
      continue;
    }
    // 仅独立、完整的 stderr 丢弃/合并不会写文件；其它形态仍走禁止重定向路径。
    if (c === "2" && !sawTokenPart) {
      const redirect = SAFE_STDERR_REDIRECT_RE.exec(source.slice(i))?.[0];
      if (redirect) {
        pushToken("safe_redirect", redirect, i);
        i += redirect.length - 1;
        continue;
      }
    }
    if (c === "|") {
      if (source[i + 1] === "|") {
        pushToken("pipe", "||", i, 2);
        i++;
      } else {
        pushToken("pipe", "|", i, 1);
      }
      continue;
    }
    if (c === "(") {
      depth++;
      pushToken("lparen", "(", i, 1);
      continue;
    }
    if (c === ")") {
      depth--;
      if (depth < 0) {
        depth = 0;
        unbalancedParens = true;
      }
      pushToken("rparen", ")", i, 1);
      // 右括号后（允许水平空白，点号后也允许空白）不得接成员访问或方法调用：如 (Get-Item src).Delete()。
      const after = source.slice(i + 1).match(/^[ \t]*\.[ \t]*[A-Za-z_]?[\w-]*/);
      if (after) {
        forbidden.push({ kind: "script", segment: after[0].trim() || "." });
      }
      continue;
    }
    // 词中的 # 不开启注释；先追加字面量，避免误拒 C# 或吞掉其后的真实语句。
    if (c === "<" && source[i + 1] === "#") {
      forbidden.push({ kind: "unsupported_syntax", segment: "<#" });
      if (sawTokenPart) {
        value += "<#";
        i++;
        continue;
      }
      const close = source.indexOf("#>", i + 2);
      i = close < 0 ? source.length : close + 1;
      continue;
    }
    if (c === "<" || c === ">") {
      const text = source[i + 1] === c ? c + c : c;
      pushToken("op", text, i, text.length);
      forbidden.push({ kind: c === ">" ? "write" : "unsupported_syntax", segment: text });
      i += text.length - 1;
      continue;
    }
    if (c === "&") {
      const text = source[i + 1] === "&" ? "&&" : "&";
      pushToken("call", text, i, text.length);
      if (text === "&") forbidden.push({ kind: "script", segment: text });
      i += text.length - 1;
      continue;
    }
    if (c === "#") {
      if (sawTokenPart) {
        value += c;
        continue;
      }
      forbidden.push({ kind: "unsupported_syntax", segment: "#" });
      const newline = source.slice(i + 1).search(/[\r\n]/);
      i = newline < 0 ? source.length : i + newline;
      continue;
    }
    if (c === "-" && source.startsWith("--%", i)) {
      forbidden.push({ kind: "unsupported_syntax", segment: "--%" });
      if (sawTokenPart) {
        value += "--%";
        i += 2;
        continue;
      }
      // --% 只作用到换行或管道符为止，`| Remove-Item` 仍会执行。
      const stop = source.slice(i + 3).search(/[\r\n|]/);
      i = stop < 0 ? source.length : i + 2 + stop;
      continue;
    }
    if (c === "`") {
      forbidden.push({ kind: "unsupported_syntax", segment: "`" });
      beginPart(i);
      dynamic = true;
      const next = source[i + 1];
      if (next === undefined) {
        value += "`";
        break;
      }
      value += next === "\n" || next === "\r" ? "" : next;
      if (next === "\r" && source[i + 2] === "\n") i++;
      i++;
      continue;
    }
    if (DYNAMIC_SCRIPT_CHARS.has(c)) {
      forbidden.push({ kind: "script", segment: c, start: i });
      if (c === "{" || c === "}") {
        pushToken("op", c, i, 1);
        continue;
      }
      beginPart(i);
      if (c === "[") hasUnquotedGlob = true;
      value += c;
      dynamic = true;
      continue;
    }
    if (c === ":" && source[i + 1] === ":") {
      pushToken("op", "::", i, 2);
      forbidden.push({ kind: "script", segment: "::" });
      i++;
      continue;
    }
    if (c === "@") {
      // 只有词首 @ 才引入 splatting / here-string；包路径和 user@host 不触发求值。
      if (sawTokenPart) {
        value += c;
        continue;
      }
      // 完整的 @scope/package 是普通参数，不是 @变量；其它词首 @ 仍拒绝。
      if (SCOPED_PACKAGE_WORD_RE.test(source.slice(i))) {
        beginPart(i);
        value += c;
        continue;
      }
      forbidden.push({ kind: "unsupported_syntax", segment: "@" });
      beginPart(i);
      const mark = source[i + 1];
      // here-string 整体是一个参数值：内部的引号若按普通引号配对，会把后续语句吞进字符串。
      if ((mark === "'" || mark === '"') && /^[ \t]*\r?\n/.test(source.slice(i + 2))) {
        const close = source.indexOf(`\n${mark}@`, i + 2);
        // 未闭合是 PowerShell 解析错误；沿用未闭合引号的处理。
        if (close < 0) unclosedQuote = mark;
        const body = source.slice(i + 2, close < 0 ? source.length : close);
        value += body;
        if (mark === '"' && /[$`]/.test(body)) dynamic = true;
        i = close < 0 ? source.length : close + 2;
        continue;
      }
      value += c;
      dynamic = true;
      continue;
    }

    // 普通词内字符（含 `\`、中文、盘符冒号、路径与参数前缀 `-` 等）。
    beginPart(i);
    if (c === "*" || c === "?") hasUnquotedGlob = true;
    if (c === ",") hasUnquotedComma = true;
    value += c;
  }

  flushWord(source.length);
  if (quote !== undefined) unclosedQuote = quote;
  if (depth !== 0) unbalancedParens = true;
  if (unbalancedParens) {
    forbidden.push({ kind: "unsupported_syntax", segment: "(" });
  }

  return { tokens, forbidden, unclosedQuote, unbalancedParens };
}
