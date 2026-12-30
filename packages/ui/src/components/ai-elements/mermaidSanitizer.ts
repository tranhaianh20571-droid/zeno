/**
 * 仅在 Mermaid 首次渲染抛错时执行的纯本地容错修复器（< 0.1ms、0 token、0 缓存影响）。
 * 修复 AI 最常见的流程图语法笔误：未加引号且含 <br/> / 斜杠 / 括号 / 冒号的节点或边标签，以及未闭合 <br。
 */
const NEEDS_QUOTING_PATTERN = /<br\s*\/?>|[/:;（）()[\]{}]/;

function escapeQuotedMermaidLabel(raw: string): string {
  return raw.replace(/<br\s*\/?>/gi, "<br/>").replace(/"/g, "#quot;").trim();
}

function fixEdgeLabels(line: string): string {
  return line.replace(/\|([^|"]+)\|/g, (full, label: string) => {
    const trimmed = label.trim();
    if (!trimmed || !NEEDS_QUOTING_PATTERN.test(trimmed)) return full;
    return `|"${escapeQuotedMermaidLabel(trimmed)}"|`;
  });
}

function fixNodeLabels(line: string): string {
  // 跳过注释、样式指令与 subgraph 标题以外的常见语法行。
  const trimmed = line.trim();
  if (
    !trimmed ||
    trimmed.startsWith("%%") ||
    /^(?:classDef|class|style|linkStyle|click)\b/.test(trimmed)
  ) {
    return line;
  }

  // 修复未闭合的 `<br`（例如 `B[2. 构建模拟器<br`）。
  let out = line.replace(/<br(?![a-zA-Z0-9_/])/gi, "<br/>").replace(/<br\s*>/gi, "<br/>");

  // 修复矩形节点 `ID[label]` 中未加双引号但含特殊字符的文本。
  out = out.replace(/(\b[A-Za-z0-9_]+)\[([^\]"]+)\]/g, (full, id: string, label: string) => {
    if (!NEEDS_QUOTING_PATTERN.test(label)) return full;
    return `${id}["${escapeQuotedMermaidLabel(label)}"]`;
  });

  // 修复圆角节点 `ID(label)` 中未加双引号但含 `<br/>` 或 `/` 的文本（跳过 `((...))` 圆形）。
  out = out.replace(
    /(\b[A-Za-z0-9_]+)\(([^()"[\]{}]+)\)/g,
    (full, id: string, label: string) => {
      if (!/<br\s*\/?>|\//.test(label)) return full;
      return `${id}("${escapeQuotedMermaidLabel(label)}")`;
    },
  );

  // 修复菱形节点 `ID{label}` 中未加双引号但含特殊字符的文本。
  out = out.replace(/(\b[A-Za-z0-9_]+)\{([^}"]+)\}/g, (full, id: string, label: string) => {
    if (!NEEDS_QUOTING_PATTERN.test(label)) return full;
    return `${id}{"${escapeQuotedMermaidLabel(label)}"}`;
  });

  return fixEdgeLabels(out);
}

export function sanitizeMermaidCode(code: string): string {
  const lines = code.split(/\r?\n/);
  const first = lines[0]?.trim() ?? "";
  // 仅对 flowchart / graph 做节点标签兜底包裹，避免误改 sequenceDiagram / erDiagram 等语法。
  if (!/^(?:flowchart|graph)\b/i.test(first)) {
    return code.replace(/<br\s*>/gi, "<br/>");
  }
  return lines.map((line, index) => (index === 0 ? line : fixNodeLabels(line))).join("\n");
}
