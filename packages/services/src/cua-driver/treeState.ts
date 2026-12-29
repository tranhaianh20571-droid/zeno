// get_window_state query/since 真 delta 或补齐：静态指导不重复、query 未命中回退完整树、最小化窗口树仍可用。
import type { CuaTreeDelta } from "@zcode/shared";

export interface CuaTreeSnapshot {
  readonly stateId: string;
  /** 规范化后的树节点行（每行一个可比较的节点描述）。 */
  readonly nodes: readonly string[];
  readonly staticGuidance?: string;
  readonly minimized?: boolean;
}

export interface CuaWindowStateQueryInput {
  readonly previous?: CuaTreeSnapshot;
  readonly current: CuaTreeSnapshot;
  readonly query?: string;
  readonly since?: "latest" | "none";
  readonly generateStateId?: boolean;
}

export interface CuaWindowStateQueryOutput {
  readonly stateId: string;
  readonly treeMarkdown: string;
  readonly delta: CuaTreeDelta;
  readonly queryMatched: boolean;
  readonly fallbackFullTree: boolean;
  readonly minimized: boolean;
}

function countLines(nodes: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const node of nodes) counts.set(node, (counts.get(node) ?? 0) + 1);
  return counts;
}

/** 计算真实树 delta：同一元素 token（如 `[N]`）文本变化记 changed；新增/消失记 added/removed。 */
export function computeTreeDelta(
  previous: CuaTreeSnapshot,
  current: CuaTreeSnapshot,
): { added: string[]; removed: string[]; changed: string[]; unchangedCount: number } {
  const tokenPattern = /^(\[[^\]]+\]|[^\s]+:)\s*(.*)$/;
  const parse = (nodes: readonly string[]) => {
    const keyed = new Map<string, string>();
    const plain: string[] = [];
    for (const node of nodes) {
      const match = tokenPattern.exec(node);
      if (match) keyed.set(match[1]!, node);
      else plain.push(node);
    }
    return { keyed, plain };
  };
  const prevParsed = parse(previous.nodes);
  const currParsed = parse(current.nodes);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  let unchangedCount = 0;

  for (const [token, currNode] of currParsed.keyed) {
    const prevNode = prevParsed.keyed.get(token);
    if (prevNode === undefined) added.push(currNode);
    else if (prevNode === currNode) unchangedCount += 1;
    else changed.push(`${prevNode} => ${currNode}`);
  }
  for (const [token, prevNode] of prevParsed.keyed) {
    if (!currParsed.keyed.has(token)) removed.push(prevNode);
  }

  // 无 token 的普通行按多重集合比较。
  const prevCounts = countLines(prevParsed.plain);
  const currCounts = countLines(currParsed.plain);
  for (const [node, count] of currCounts) {
    const prevCount = prevCounts.get(node) ?? 0;
    const matched = Math.min(prevCount, count);
    unchangedCount += matched;
    for (let i = matched; i < count; i += 1) added.push(node);
  }
  for (const [node, count] of prevCounts) {
    const currCount = currCounts.get(node) ?? 0;
    if (currCount < count) {
      for (let i = currCount; i < count; i += 1) removed.push(node);
    }
  }
  return { added, removed, changed, unchangedCount };
}

function filterNodes(nodes: readonly string[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...nodes];
  return nodes.filter((node) => node.toLowerCase().includes(needle));
}

/**
 * 处理 get_window_state 的 query / since：
 * - `since:"latest"` 且存在 previous：返回真实 delta（added/removed/changed），静态指导只在首次/变化时附带；
 * - 没有 previous 或 `since:"none"`：返回完整树；
 * - `query` 命中：只返回匹配节点（queryMatched=true）；未命中：回退完整树（fallbackFullTree=true）；
 * - 最小化窗口：树仍可返回（minimized=true），不依赖截图。
 */
export function applyWindowStateQuery(input: CuaWindowStateQueryInput): CuaWindowStateQueryOutput {
  const { previous, current, query, since } = input;
  const minimized = current.minimized === true;
  const wantDelta = since === "latest" && previous !== undefined;
  const stateId = current.stateId;
  const staticGuidanceChanged =
    current.staticGuidance !== undefined &&
    (!wantDelta || previous?.staticGuidance !== current.staticGuidance);
  const staticGuidance = staticGuidanceChanged ? current.staticGuidance : undefined;

  const trimmedQuery = query?.trim();
  if (trimmedQuery) {
    const matched = filterNodes(current.nodes, trimmedQuery);
    if (matched.length > 0) {
      const markdown = matched.join("\n");
      return {
        stateId,
        treeMarkdown: markdown,
        delta: {
          stateId,
          isDelta: false,
          added: matched,
          removed: [],
          changed: [],
          unchangedCount: 0,
          ...(staticGuidance ? { staticGuidance } : {}),
        },
        queryMatched: true,
        fallbackFullTree: false,
        minimized,
      };
    }
    // query 未命中目标：回退完整树。
    return buildFullTreeResult(current, stateId, staticGuidance, {
      queryMatched: false,
      fallbackFullTree: true,
      minimized,
      ...(wantDelta && previous
        ? { previousDelta: computeTreeDelta(previous, current) }
        : {}),
    });
  }

  if (wantDelta && previous) {
    const diff = computeTreeDelta(previous, current);
    const delta: CuaTreeDelta = {
      stateId,
      isDelta: true,
      added: diff.added,
      removed: diff.removed,
      changed: diff.changed,
      unchangedCount: diff.unchangedCount,
      ...(staticGuidance ? { staticGuidance } : {}),
    };
    const treeMarkdown = buildDeltaMarkdown(delta);
    return {
      stateId,
      treeMarkdown,
      delta,
      queryMatched: true,
      fallbackFullTree: false,
      minimized,
    };
  }

  return buildFullTreeResult(current, stateId, staticGuidance, {
    queryMatched: true,
    fallbackFullTree: false,
    minimized,
  });
}

function buildFullTreeResult(
  current: CuaTreeSnapshot,
  stateId: string,
  staticGuidance: string | undefined,
  flags: {
    queryMatched: boolean;
    fallbackFullTree: boolean;
    minimized: boolean;
    previousDelta?: { added: string[]; removed: string[]; changed: string[]; unchangedCount: number };
  },
): CuaWindowStateQueryOutput {
  const treeMarkdown = current.nodes.join("\n");
  const delta: CuaTreeDelta = {
    stateId,
    isDelta: false,
    added: [...current.nodes],
    removed: [],
    changed: [],
    unchangedCount: 0,
    ...(staticGuidance ? { staticGuidance } : {}),
  };
  return {
    stateId,
    treeMarkdown,
    delta,
    queryMatched: flags.queryMatched,
    fallbackFullTree: flags.fallbackFullTree,
    minimized: flags.minimized,
  };
}

function buildDeltaMarkdown(delta: CuaTreeDelta): string {
  const lines: string[] = [];
  if (delta.added.length > 0) {
    lines.push("## Added", ...delta.added.map((node) => `+ ${node}`));
  }
  if (delta.removed.length > 0) {
    lines.push("## Removed", ...delta.removed.map((node) => `- ${node}`));
  }
  if (delta.changed.length > 0) {
    lines.push("## Changed", ...delta.changed.map((node) => `~ ${node}`));
  }
  if (lines.length === 0) lines.push("(no changes)");
  return lines.join("\n");
}
