/**
 * 会话下拉列表纯过滤/分组/去重逻辑（不依赖 React）。
 */
import type {
  MiniWindowProjectFilter,
  MiniWindowProjectOption,
  MiniWindowSessionOption,
  MiniWindowSessionViewMode,
  MiniWindowTaskGroupOption,
} from "./types.js";

export interface MiniWindowSessionSection {
  readonly key: string;
  readonly kind: "project" | "group" | "unassigned";
  /** 项目 ID（仅 kind === "project" 时可用于在该项目新建会话）。 */
  readonly projectId?: string;
  readonly title: string;
  readonly sessions: MiniWindowSessionOption[];
}

export function filterMiniWindowSessions(
  sessions: readonly MiniWindowSessionOption[],
  query: string,
  limit = 50,
  projectFilter?: MiniWindowProjectFilter,
): MiniWindowSessionOption[] {
  const normalizedQuery = query.trim().toLowerCase();
  const seen = new Set<string>();
  const deduped: MiniWindowSessionOption[] = [];
  for (const session of sessions) {
    const id = session.id.trim();
    if (!id || seen.has(id)) continue;
    if (projectFilter && projectFilter !== "all") {
      if (projectFilter === "ungrouped") {
        if (session.projectId) continue;
      } else if (session.projectId !== projectFilter) {
        continue;
      }
    }
    seen.add(id);
    const title = session.title.trim() || id;
    const workspace = session.workspacePath ?? "";
    if (
      normalizedQuery &&
      !title.toLowerCase().includes(normalizedQuery) &&
      !workspace.toLowerCase().includes(normalizedQuery)
    ) {
      continue;
    }
    deduped.push({ ...session, id, title });
  }
  return deduped.slice(0, limit);
}

/**
 * 按 ZCode 主侧栏同款 4 种视图模式组织会话：
 * - project：按项目分组（保留无会话的空项目方便直接新建；未归类放末尾）
 * - group：按任务分组（未分组放末尾）
 * - recent：按 CLI updatedAt 降序平铺
 * - unread：仅展示 unreadAt > 0 的会话（按 unreadAt → updatedAt 降序）
 */
export function buildMiniWindowSessionView(input: {
  readonly sessions: readonly MiniWindowSessionOption[];
  readonly projects: readonly MiniWindowProjectOption[];
  readonly taskGroups: readonly MiniWindowTaskGroupOption[];
  readonly query: string;
  readonly viewMode: MiniWindowSessionViewMode;
  readonly unassignedProjectLabel: string;
  readonly ungroupedGroupLabel: string;
  readonly limit?: number;
}): {
  readonly sections: MiniWindowSessionSection[];
  readonly flatSessions: MiniWindowSessionOption[];
} {
  const filtered = filterMiniWindowSessions(input.sessions, input.query, input.limit ?? 100);
  const byUpdatedDesc = [...filtered].sort(
    (left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0),
  );

  if (input.viewMode === "recent") {
    return { sections: [], flatSessions: byUpdatedDesc };
  }

  if (input.viewMode === "unread") {
    const unread = byUpdatedDesc
      .filter((session) => typeof session.unreadAt === "number" && session.unreadAt > 0)
      .sort((left, right) => {
        const diff = (right.unreadAt ?? 0) - (left.unreadAt ?? 0);
        return diff !== 0 ? diff : (right.updatedAt ?? 0) - (left.updatedAt ?? 0);
      });
    return { sections: [], flatSessions: unread };
  }

  if (input.viewMode === "project") {
    const normalizedQuery = input.query.trim().toLowerCase();
    const byProject = new Map<string, MiniWindowSessionOption[]>();
    const unassigned: MiniWindowSessionOption[] = [];
    const knownIds = new Set(input.projects.map((p) => p.id));

    for (const session of byUpdatedDesc) {
      if (session.projectId && knownIds.has(session.projectId)) {
        const list = byProject.get(session.projectId) ?? [];
        list.push(session);
        byProject.set(session.projectId, list);
      } else {
        unassigned.push(session);
      }
    }

    const sections: MiniWindowSessionSection[] = [];
    for (const project of input.projects) {
      const items = byProject.get(project.id) ?? [];
      if (
        normalizedQuery &&
        items.length === 0 &&
        !project.name.toLowerCase().includes(normalizedQuery)
      ) {
        continue;
      }
      sections.push({
        key: `project:${project.id}`,
        kind: "project",
        projectId: project.id,
        title: project.name,
        sessions: items,
      });
    }
    if (unassigned.length > 0) {
      sections.push({
        key: "project:__unassigned__",
        kind: "unassigned",
        title: input.unassignedProjectLabel,
        sessions: unassigned,
      });
    }
    return { sections, flatSessions: byUpdatedDesc };
  }

  // viewMode === "group"
  const normalizedQuery = input.query.trim().toLowerCase();
  const byGroup = new Map<string, MiniWindowSessionOption[]>();
  const ungrouped: MiniWindowSessionOption[] = [];
  const knownGroupIds = new Set(input.taskGroups.map((g) => g.id));

  for (const session of byUpdatedDesc) {
    if (session.groupId && knownGroupIds.has(session.groupId)) {
      const list = byGroup.get(session.groupId) ?? [];
      list.push(session);
      byGroup.set(session.groupId, list);
    } else {
      ungrouped.push(session);
    }
  }

  const sections: MiniWindowSessionSection[] = [];
  for (const group of input.taskGroups) {
    const items = byGroup.get(group.id) ?? [];
    if (
      normalizedQuery &&
      items.length === 0 &&
      !group.title.toLowerCase().includes(normalizedQuery)
    ) {
      continue;
    }
    sections.push({
      key: `group:${group.id}`,
      kind: "group",
      title: group.title,
      sessions: items,
    });
  }
  if (ungrouped.length > 0) {
    sections.push({
      key: "group:__ungrouped__",
      kind: "unassigned",
      title: input.ungroupedGroupLabel,
      sessions: ungrouped,
    });
  }
  return { sections, flatSessions: byUpdatedDesc };
}
