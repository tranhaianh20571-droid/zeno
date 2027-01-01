import { createMathPlugin } from "@streamdown/math";
import remarkParse from "remark-parse";
import { defaultRemarkPlugins } from "streamdown";
import { unified } from "unified";

const CJK_PUNCTUATION_RE = new RegExp("[\\u3000-\\u303f\\uff00-\\uffef]", "u");
const CJK_LETTER_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CODE_FENCE_RE = /^[\s>]*(`{3,}|~{3,})/u;
const INDENTED_CODE_RE = /^(?: {4}|\t)/u;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s/u;
const URL_START_RE = /https?:\/\/|www\./giu;
const GFM_TRAILING_PUNCTUATION = new Set(["?", "!", ".", ",", ":", "*", "_", "~"]);
const EMPHASIS_MARKERS = new Set(["*", "_", "~"]);
const WWW_PREVIOUS_CHARS = new Set(["*", "_", "~", "("]);

function isCjkBoundary(text: string, index: number): boolean {
  const char = text.charAt(index);
  if (CJK_PUNCTUATION_RE.test(char)) {
    return true;
  }
  return CJK_LETTER_RE.test(char) && index > 0 && EMPHASIS_MARKERS.has(text.charAt(index - 1));
}

function getCodeFence(line: string): { marker: string; length: number } | null {
  const sequence = CODE_FENCE_RE.exec(line)?.[1];
  return sequence ? { marker: sequence.charAt(0), length: sequence.length } : null;
}

function canStartBareUrl(text: string, start: number, isWww: boolean): boolean {
  if (start === 0) {
    return true;
  }
  const previous = text.charAt(start - 1);
  if (/\s/u.test(previous)) {
    return true;
  }
  if (isWww) {
    return (
      WWW_PREVIOUS_CHARS.has(previous) && !(previous === "(" && text.charAt(start - 2) === "]")
    );
  }
  if (/[A-Za-z0-9<"'=/]/u.test(previous)) {
    return false;
  }
  return !(previous === "(" && text.charAt(start - 2) === "]");
}

function trimGfmTrailingPunctuation(url: string): string {
  let end = url.length;
  while (end > 0) {
    const char = url.charAt(end - 1);
    if (GFM_TRAILING_PUNCTUATION.has(char)) {
      end--;
      continue;
    }
    if (char === ")") {
      const body = url.slice(0, end);
      const opens = body.split("(").length - 1;
      const closes = body.split(")").length - 1;
      if (closes > opens) {
        end--;
        continue;
      }
    }
    break;
  }
  return url.slice(0, end);
}

function isInsideLinkLabel(text: string, index: number): boolean {
  let depth = 0;
  for (let cursor = 0; cursor < index; cursor++) {
    const char = text.charAt(cursor);
    if (char === "\\") {
      cursor++;
    } else if (char === "[") {
      depth++;
    } else if (char === "]" && depth > 0) {
      depth--;
    }
  }
  return depth > 0;
}

/*
 * Bugfix：GFM 裸 URL 只在 ASCII 空白或 `<` 处结束，全角标点和中文不算边界。
 * `**https://a.site**（说明` 会把收尾的 `**（说明` 吞进 URL，开头的 `**` 失去配对后按原文显示；
 * @streamdown/cjk 只能在 AST 上按中文标点切开链接，已经被吞掉的强调符恢复不了。
 * 所以在解析前按中文边界确定 URL 结尾，裁掉 GFM 规定的尾部标点后改写成 `<url>`，
 * 让强调符在解析期正常配对。只改写真正被中文边界截断的 URL，其余文本保持原样。
 *
 * Bugfix：最初只用行首最多 3 个空格的 fence 判断代码区，列表内缩进的 fence、引用块 `>` 内的 fence
 * 和 4 空格缩进代码块都被当成正文改写，代码里出现字面量 `<url>`。fence 行允许任意空白和 `>` 前缀，
 * 非列表项的 4 空格缩进行整行跳过；跨行 inline code 仍按行处理，属于已知限制。
 */
function normalizeCjkBareUrlsInText(text: string): string {
  let output = "";
  let cursor = 0;
  let scanFrom = 0;

  for (const match of text.matchAll(URL_START_RE)) {
    const start = match.index;
    if (start < scanFrom) {
      continue;
    }
    const isWww = match[0].toLowerCase() === "www.";
    if (!canStartBareUrl(text, start, isWww) || isInsideLinkLabel(text, start)) {
      continue;
    }

    let end = start + match[0].length;
    while (end < text.length && !/\s/u.test(text.charAt(end)) && text.charAt(end) !== "<") {
      if (isCjkBoundary(text, end)) {
        break;
      }
      end++;
    }
    scanFrom = end;
    if (end >= text.length || !isCjkBoundary(text, end)) {
      continue;
    }

    const url = trimGfmTrailingPunctuation(text.slice(start, end));
    if (url.length <= match[0].length || url.includes(">")) {
      continue;
    }

    output += text.slice(cursor, start);
    output += isWww ? `[${url}](http://${url})` : `<${url}>`;
    cursor = start + url.length;
  }

  return output + text.slice(cursor);
}

function normalizeCjkBareUrlsOutsideInlineCode(line: string): string {
  let output = "";
  let cursor = 0;

  while (cursor < line.length) {
    const codeStart = line.indexOf("`", cursor);
    if (codeStart === -1) {
      output += normalizeCjkBareUrlsInText(line.slice(cursor));
      break;
    }

    output += normalizeCjkBareUrlsInText(line.slice(cursor, codeStart));

    let codeMarkerEnd = codeStart + 1;
    while (line[codeMarkerEnd] === "`") {
      codeMarkerEnd++;
    }
    const codeMarker = line.slice(codeStart, codeMarkerEnd);
    const codeEnd = line.indexOf(codeMarker, codeMarkerEnd);
    if (codeEnd === -1) {
      output += line.slice(codeStart);
      break;
    }

    output += line.slice(codeStart, codeEnd + codeMarker.length);
    cursor = codeEnd + codeMarker.length;
  }

  return output;
}

export function normalizeMarkdownCjkBareUrls(markdown: string): string {
  if (!/https?:\/\/|www\./iu.test(markdown)) {
    return markdown;
  }

  let output = "";
  let cursor = 0;
  let activeFence: { marker: string; length: number } | null = null;

  while (cursor < markdown.length) {
    const newlineIndex = markdown.indexOf("\n", cursor);
    const lineEnd = newlineIndex === -1 ? markdown.length : newlineIndex;
    const line = markdown.slice(cursor, lineEnd);
    const newline = newlineIndex === -1 ? "" : "\n";
    const fence = getCodeFence(line);

    if (activeFence) {
      output += line + newline;
      if (fence && fence.marker === activeFence.marker && fence.length >= activeFence.length) {
        activeFence = null;
      }
    } else if (fence) {
      output += line + newline;
      activeFence = fence;
    } else if (INDENTED_CODE_RE.test(line) && !LIST_ITEM_RE.test(line)) {
      output += line + newline;
    } else {
      output += normalizeCjkBareUrlsOutsideInlineCode(line) + newline;
    }

    cursor = lineEnd + newline.length;
  }

  return output;
}

// @streamdown/math 默认不解析 `$...$` 行内公式，聊天消息需要兼容常见 Markdown/LaTeX 输出。
export const messageMathPlugin = createMathPlugin({ singleDollarTextMath: true });

const latexBoundaryParser = unified()
  .use(remarkParse)
  .use(Object.values(defaultRemarkPlugins))
  .use([messageMathPlugin.remarkPlugin]);
const latexTokenPattern = /(?<!\\)(?:\\\\)*(?:\\([()[\]])|(?<!\$)\$(?!\$))/g;
const latexMathSyntaxPattern = /\\[A-Za-z]+|[{}^_=+\-*/<>|()[\]∇∂∫∑√∞≈≠≤≥±×÷α-ωΑ-Ω]/u;
const latexVariablePattern = /^[A-Za-z]\d{0,2}$/;
const newlinePattern = /\r\n?|\n/;
const taskListPrefixPattern = /\[[ xX]\][ \t]+$/;

type MarkdownSourceNode = {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MarkdownSourceNode[];
};
type SourceRange = { start: number; end: number };
type LatexEdit = SourceRange & { replacement: string };

function getSourceRange(node: MarkdownSourceNode): SourceRange | undefined {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? undefined : { start, end };
}

function collectInlineExemptions(node: MarkdownSourceNode, ranges: SourceRange[]): void {
  const range = getSourceRange(node);
  if (!range) return;

  if (["inlineCode", "inlineMath", "image", "imageReference", "html"].includes(node.type)) {
    ranges.push(range);
    return;
  }

  node.children?.forEach((child) => collectInlineExemptions(child, ranges));
  if (node.type === "link" || node.type === "linkReference") {
    const labelEnd = node.children?.at(-1)?.position?.end.offset ?? range.start;
    ranges.push({ start: labelEnd, end: range.end });
  }
}

function getSourceLineStart(markdown: string, offset: number): number {
  return (
    Math.max(markdown.lastIndexOf("\n", offset - 1), markdown.lastIndexOf("\r", offset - 1)) + 1
  );
}

function stripQuotePrefixes(line: string, depth: number): string {
  for (let index = 0; index < depth; index++) {
    const prefix = /^[ \t]*>[ \t]?/.exec(line)?.[0];
    if (!prefix) break;
    line = line.slice(prefix.length);
  }
  return line;
}

function createDisplayMathEdit(
  markdown: string,
  paragraphStart: number,
  start: number,
  end: number,
  newline: string,
): LatexEdit | undefined {
  if (/^(?:\(|\[|\\\[)/.test(markdown.slice(end))) return;
  if (markdown.slice(start - 2, start) === "\\]") return;

  const content = markdown.slice(start + 2, end - 2);
  const rows = content.split(newlinePattern);
  const linePrefix = markdown.slice(getSourceLineStart(markdown, paragraphStart), paragraphStart);
  // 列表标记只出现在首行；新增的围栏、公式行和尾随正文须用等宽的列表续行缩进。
  const prefix = linePrefix
    .replace(taskListPrefixPattern, "")
    .replace(/(?:[-+*]|\d{1,9}[.)])(?=[ \t])/g, (marker) => " ".repeat(marker.length));
  const quoteDepth = prefix.split(">").length - 1;
  const startsLine = !stripQuotePrefixes(
    markdown.slice(Math.max(paragraphStart, getSourceLineStart(markdown, start)), start),
    quoteDepth,
  ).trim();
  const endsLine = /^[ \t]*(?:\r\n?|\n|$)/.test(markdown.slice(end));
  const continuation = (row: string) =>
    row.startsWith(prefix) ? row : prefix + stripQuotePrefixes(row, quoteDepth).trimStart();
  const body = rows
    .map((row, index) => (index === 0 ? row : stripQuotePrefixes(row, quoteDepth)))
    .join("\n")
    .trim();
  if (!latexMathSyntaxPattern.test(body) && !(startsLine && endsLine && /^[A-Za-z]$/.test(body))) {
    return;
  }

  const firstRow = rows.shift()?.trim();
  const lastRow = rows.pop();
  const closingLine = lastRow !== undefined && !stripQuotePrefixes(lastRow, quoteDepth).trim();
  // 单行 `$$ ... $$` 仍被 remark-math 识别为 inlineMath，展示公式的围栏必须单独成行。
  // 任务标记仍需有正文才能被 GFM 识别，用不可见注释保留任务标记后另起围栏。
  const afterTaskMarker = start === paragraphStart && taskListPrefixPattern.test(linePrefix);
  const replacement = [
    ...(afterTaskMarker ? ["<!-- -->"] : startsLine ? [] : [""]),
    (startsLine && !afterTaskMarker ? "" : prefix) + "$$",
    ...(firstRow ? [prefix + firstRow] : []),
    ...rows.map(continuation),
    ...(lastRow !== undefined && !closingLine ? [continuation(lastRow)] : []),
    (closingLine ? continuation(lastRow) : prefix) + "$$",
    ...(endsLine ? [] : [prefix]),
  ].join(newline);
  if (!endsLine) end += /^[ \t]*/.exec(markdown.slice(end))?.[0].length ?? 0;
  return { start, end, replacement };
}

function collectLatexTextEdits(
  markdown: string,
  blocks: MarkdownSourceNode[],
  edits: LatexEdit[],
  newline: string,
): void {
  const firstBlock = blocks[0];
  const lastBlock = blocks[blocks.length - 1];
  if (!firstBlock || !lastBlock) return;
  const first = getSourceRange(firstBlock);
  const last = getSourceRange(lastBlock);
  if (!first || !last) return;

  const exemptions: SourceRange[] = [];
  blocks.forEach((node) => collectInlineExemptions(node, exemptions));
  const firstEditIndex = edits.length;
  const inlineParagraphs = new Set<number>();
  const literalDollars: { index: number; paragraphStart: number }[] = [];
  const isParagraph = firstBlock.type === "paragraph";
  let paragraphIndex = 0;
  let exemptionIndex = 0;
  let opening: { index: number; paragraphStart: number; delimiter: string } | undefined;
  for (const match of markdown.slice(first.start, last.end).matchAll(latexTokenPattern)) {
    const delimiter = match[1];
    const end = first.start + match.index + match[0].length;
    const index = end - (delimiter ? 2 : 1);
    while ((exemptions[exemptionIndex]?.end ?? Infinity) <= index) exemptionIndex++;
    const exemption = exemptions[exemptionIndex];
    if (exemption && exemption.start < end) {
      opening = undefined;
      continue;
    }
    while ((blocks[paragraphIndex + 1]?.position?.start.offset ?? Infinity) <= index) {
      paragraphIndex++;
    }
    const paragraphStart = blocks[paragraphIndex]?.position?.start.offset ?? first.start;
    if (!delimiter) {
      literalDollars.push({ index, paragraphStart });
      continue;
    }
    if (delimiter === "(" || delimiter === "[") {
      opening = { index, paragraphStart, delimiter };
      continue;
    }
    if (!opening || delimiter !== (opening.delimiter === "(" ? ")" : "]")) continue;
    const { index: start, paragraphStart: openingParagraphStart } = opening;
    opening = undefined;
    if ((exemptions[exemptionIndex - 1]?.end ?? -1) > start) continue;

    if (delimiter === ")") {
      const body = markdown.slice(start + 2, index).trim();
      if (
        !newlinePattern.test(markdown.slice(start, end)) &&
        (latexMathSyntaxPattern.test(body) || latexVariablePattern.test(body))
      ) {
        // 相邻公式需要不可见的边界，避免生成的美元符与前一个数学围栏合并。
        const previous = edits.at(-1);
        const before =
          markdown[start - 1] === "$" ||
          (previous?.end === start && previous.replacement.endsWith("$"))
            ? "<!-- -->"
            : "";
        const after = markdown[end] === "$" ? "<!-- -->" : "";
        const dollarCount = [...body.matchAll(/\$+/g)].reduce(
          (length, run) => Math.max(length, run[0].length + 1),
          1,
        );
        const fence = "$".repeat(dollarCount);
        edits.push({ start, end, replacement: `${before}${fence}${body}${fence}${after}` });
        inlineParagraphs.add(openingParagraphStart);
      }
    } else if (isParagraph) {
      const edit = createDisplayMathEdit(markdown, openingParagraphStart, start, end, newline);
      if (edit) edits.push(edit);
    }
  }

  // 新增的 `$` 可能和同段价格/环境变量里原本未配对的 `$` 错配；只保护这些字面美元符。
  let editIndex = firstEditIndex;
  const lastEditIndex = edits.length;
  for (const { index, paragraphStart } of literalDollars) {
    if (!inlineParagraphs.has(paragraphStart)) continue;
    while (editIndex < lastEditIndex && (edits[editIndex]?.end ?? Infinity) <= index) editIndex++;
    const nextEdit = edits[editIndex];
    if (editIndex === lastEditIndex || (nextEdit !== undefined && index < nextEdit.start)) {
      edits.push({ start: index, end: index + 1, replacement: "\\$" });
    }
  }
}

function collectLatexEdits(
  markdown: string,
  node: MarkdownSourceNode,
  edits: LatexEdit[],
  newline: string,
): void {
  const children = node.children ?? [];
  for (let index = 0; index < children.length; index++) {
    const child = children[index];
    if (!child) continue;
    if (child.type === "paragraph") {
      const blocks: MarkdownSourceNode[] = [child];
      // 展示公式可以包含空行，但不能越过代码、其他块或 Markdown 容器边界。
      while (children[index + 1]?.type === "paragraph") {
        const nextChild = children[++index];
        if (nextChild) blocks.push(nextChild);
      }
      collectLatexTextEdits(markdown, blocks, edits, newline);
    } else if (child.type === "heading" || child.type === "tableCell") {
      collectLatexTextEdits(markdown, [child], edits, newline);
    } else {
      collectLatexEdits(markdown, child, edits, newline);
    }
  }
}

export function normalizeLatexBracketMath(markdown: string): string {
  if (
    !(markdown.includes("\\(") && markdown.includes("\\)")) &&
    !(markdown.includes("\\[") && markdown.includes("\\]"))
  ) {
    return markdown;
  }

  // CommonMark 会先吞掉 `\(`/`\[` 的反斜杠，而 @streamdown/math / remark-math 只识别 `$`。
  // 用同一套解析器的源位置跳过代码、链接目标和已有公式，再改写原文，避免二次拼装 Markdown。
  const edits: LatexEdit[] = [];
  const newline = markdown.match(newlinePattern)?.[0] ?? "\n";
  collectLatexEdits(markdown, latexBoundaryParser.parse(markdown), edits, newline);
  edits.sort((left, right) => left.start - right.start);
  let output = "";
  let cursor = 0;
  for (const { start, end, replacement } of edits) {
    output += markdown.slice(cursor, start) + replacement;
    cursor = end;
  }
  return output + markdown.slice(cursor);
}
