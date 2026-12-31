/**
 * 小浮窗顶部精简栏（纯展示）：
 * - 容器 `app-region: drag` 支持拖动窗口；内部按钮/下拉均 `app-region: no-drag`；
 * - 下拉内提供 ZCode 主侧栏同款 4 种视图切换（按项目 / 按分组 / 最近更新 / 按未读），
 *   固定区全部 `shrink-0`、列表区独立 `min-h-0 flex-1 overflow-y-auto`，避免小窗下挤压遮挡。
 */
import { useMemo, useState } from "react";
import {
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  FolderInput,
  FolderPlus,
  Hash,
  Maximize2,
  MessageSquare,
  Pin,
  PinOff,
  Plus,
  X,
} from "lucide-react";
import { Button } from "../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { Input } from "../components/ui/input.js";
import { cn } from "../components/lib/utils.js";
import { buildMiniWindowSessionView } from "./sessionFilter.js";
import type {
  MiniWindowLabels,
  MiniWindowMoveSessionResult,
  MiniWindowProjectOption,
  MiniWindowSessionOption,
  MiniWindowSessionViewMode,
  MiniWindowTaskGroupOption,
} from "./types.js";

export interface MiniWindowTopBarProps {
  readonly sessions: readonly MiniWindowSessionOption[];
  readonly activeSessionId?: string | null;
  readonly projects?: readonly MiniWindowProjectOption[];
  readonly draftProjectName?: string;
  readonly taskGroups?: readonly MiniWindowTaskGroupOption[];
  readonly sessionViewMode?: MiniWindowSessionViewMode;
  readonly pinned: boolean;
  readonly labels: MiniWindowLabels;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onSessionViewModeChange?: (mode: MiniWindowSessionViewMode) => void;
  readonly onNewSession?: (projectId?: string | null) => void | Promise<void>;
  readonly onAddProjectDirectory?: () => void | Promise<void>;
  readonly onMoveSessionToProject?: (input: {
    sessionId: string;
    projectId: string;
    addMissingRoot?: boolean;
  }) => Promise<MiniWindowMoveSessionResult>;
  readonly onTogglePinned: () => void;
  readonly onExpandToMain: () => void;
  readonly onDismiss: () => void;
}

interface PendingRootConfirm {
  readonly sessionId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly workspacePath: string;
}

const VIEW_MODE_ORDER: readonly MiniWindowSessionViewMode[] = [
  "project",
  "group",
  "recent",
  "unread",
];

function ViewModeIcon({
  mode,
  className,
}: {
  mode: MiniWindowSessionViewMode;
  className?: string;
}) {
  switch (mode) {
    case "project":
      return <Folder className={className} aria-hidden="true" />;
    case "group":
      return <Hash className={className} aria-hidden="true" />;
    case "recent":
      return <Clock className={className} aria-hidden="true" />;
    case "unread":
      return <Bell className={className} aria-hidden="true" />;
  }
}

function viewModeLabel(mode: MiniWindowSessionViewMode, labels: MiniWindowLabels): string {
  switch (mode) {
    case "project":
      return labels.viewByProjectLabel;
    case "group":
      return labels.viewByGroupLabel;
    case "recent":
      return labels.viewRecentlyUpdatedLabel;
    case "unread":
      return labels.viewUnreadLabel;
  }
}

export function MiniWindowTopBar({
  sessions,
  activeSessionId,
  projects,
  draftProjectName,
  taskGroups,
  sessionViewMode,
  pinned,
  labels,
  onSelectSession,
  onSessionViewModeChange,
  onNewSession,
  onAddProjectDirectory,
  onMoveSessionToProject,
  onTogglePinned,
  onExpandToMain,
  onDismiss,
}: MiniWindowTopBarProps) {
  const [open, setOpen] = useState(false);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [localViewMode, setLocalViewMode] = useState<MiniWindowSessionViewMode>(
    sessionViewMode ?? "project",
  );
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingRootConfirm, setPendingRootConfirm] = useState<PendingRootConfirm | null>(null);

  const hasProjectUi = Boolean(
    (projects && projects.length > 0) ||
    (taskGroups && taskGroups.length > 0) ||
    onSessionViewModeChange ||
    onNewSession ||
    onAddProjectDirectory,
  );
  const effectiveViewMode: MiniWindowSessionViewMode = onSessionViewModeChange
    ? (sessionViewMode ?? "project")
    : localViewMode;

  const setViewMode = (next: MiniWindowSessionViewMode) => {
    if (onSessionViewModeChange) onSessionViewModeChange(next);
    else setLocalViewMode(next);
    setViewMenuOpen(false);
  };

  const toggleCollapsed = (key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const projectById = useMemo(() => {
    const map = new Map<string, MiniWindowProjectOption>();
    for (const project of projects ?? []) map.set(project.id, project);
    return map;
  }, [projects]);

  const viewData = useMemo(
    () =>
      buildMiniWindowSessionView({
        sessions,
        projects: projects ?? [],
        taskGroups: taskGroups ?? [],
        query,
        viewMode: hasProjectUi ? effectiveViewMode : "recent",
        unassignedProjectLabel: labels.projectUngroupedLabel,
        ungroupedGroupLabel: labels.ungroupedGroupLabel,
      }),
    [
      effectiveViewMode,
      hasProjectUi,
      labels.projectUngroupedLabel,
      labels.ungroupedGroupLabel,
      projects,
      query,
      sessions,
      taskGroups,
    ],
  );

  const activeSession =
    sessions.find((item) => item.id === activeSessionId) ?? sessions[0] ?? undefined;

  const activeProject = activeSession?.projectId
    ? projectById.get(activeSession.projectId)
    : undefined;
  const activeProjectLabel =
    draftProjectName ??
    (hasProjectUi
      ? (activeProject?.name ?? (activeSession ? labels.projectUngroupedLabel : undefined))
      : undefined);

  const handleMoveToProject = async (targetProject: MiniWindowProjectOption) => {
    if (!activeSession || !onMoveSessionToProject) return;
    const result = await onMoveSessionToProject({
      sessionId: activeSession.id,
      projectId: targetProject.id,
    });
    if (!result.ok && "needsRootConfirmation" in result && result.needsRootConfirmation) {
      setPendingRootConfirm({
        sessionId: activeSession.id,
        projectId: targetProject.id,
        projectName: targetProject.name,
        workspacePath: result.workspacePath,
      });
    }
  };

  const confirmAddRootAndMove = async () => {
    const pending = pendingRootConfirm;
    setPendingRootConfirm(null);
    if (!pending || !onMoveSessionToProject) return;
    await onMoveSessionToProject({
      sessionId: pending.sessionId,
      projectId: pending.projectId,
      addMissingRoot: true,
    });
  };

  const triggerTitle = [
    activeProjectLabel,
    activeSession?.title ??
      (draftProjectName ? labels.projectNewSessionLabel : labels.sessionPlaceholder),
    activeSession?.workspacePath,
  ]
    .filter(Boolean)
    .join(" · ");

  const moveCandidates =
    activeSession && projects
      ? projects.filter((project) => project.id !== activeSession.projectId)
      : [];

  const renderSessionRow = (
    session: MiniWindowSessionOption,
    options?: { indent?: boolean; showProjectBadge?: boolean },
  ) => {
    const selected = session.id === activeSession?.id;
    const unread = typeof session.unreadAt === "number" && session.unreadAt > 0;
    const projectName =
      options?.showProjectBadge && session.projectId
        ? projectById.get(session.projectId)?.name
        : undefined;
    return (
      <DropdownMenuItem
        key={session.id}
        data-testid={`mini-window-session-item-${session.id}`}
        className={cn(
          "gap-1.5 rounded-md py-1.5 pr-2 text-ui-caption",
          options?.indent ? "pl-5" : "pl-2",
        )}
        onSelect={() => onSelectSession(session.id)}
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {selected ? (
            <Check className="size-3 text-foreground" aria-hidden="true" />
          ) : unread ? (
            <span className="size-1.5 rounded-full bg-brand" aria-hidden="true" />
          ) : null}
        </span>
        <span className="min-w-0 flex-1 truncate" title={session.title}>
          {session.title}
        </span>
        {projectName ? (
          <span className="max-w-20 shrink-0 truncate text-ui-xs text-foreground-subtlest">
            {projectName}
          </span>
        ) : null}
      </DropdownMenuItem>
    );
  };

  return (
    <div className="shrink-0">
      <header
        data-slot="mini-window-top-bar"
        data-testid="mini-window-top-bar"
        aria-label={labels.dragHandleLabel}
        className="flex h-10 shrink-0 items-center gap-1 border-b border-border bg-header px-2 text-foreground select-none [app-region:drag]"
      >
        <DropdownMenu
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) {
              setQuery("");
              setViewMenuOpen(false);
            }
          }}
        >
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={labels.sessionSwitcherLabel}
              title={triggerTitle}
              data-testid="mini-window-session-trigger"
              className="flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-transparent px-2 text-left [@media(max-width:300px)]:flex-1 [@media(max-width:300px)]:gap-1 [@media(max-width:300px)]:px-1 text-ui-caption text-foreground transition-colors hover:bg-hover focus-visible:ring-1 focus-visible:ring-ring/40 focus-visible:outline-none [app-region:no-drag]"
            >
              {activeProjectLabel ? (
                <>
                  <Folder className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
                  <span
                    data-testid="mini-window-active-project"
                    className="max-w-24 shrink-0 truncate text-ui-xs text-foreground-subtle [@media(max-width:300px)]:max-w-12"
                  >
                    {activeProjectLabel}
                  </span>
                  <span className="shrink-0 text-ui-xs text-foreground-subtlest" aria-hidden="true">
                    /
                  </span>
                </>
              ) : (
                <MessageSquare
                  className="size-3.5 shrink-0 text-foreground-subtle"
                  aria-hidden="true"
                />
              )}
              <span className="min-w-0 flex-1 truncate">
                {activeSession?.title ??
                  (draftProjectName ? labels.projectNewSessionLabel : labels.sessionPlaceholder)}
              </span>
              <ChevronDown className="size-3 shrink-0 text-foreground-subtle" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={4}
            className="flex max-h-(--radix-dropdown-menu-content-available-height) w-72 max-w-(--radix-dropdown-menu-content-available-width) flex-col gap-1 overflow-hidden p-1.5 [app-region:no-drag]"
          >
            {/* 头部标题 + 四视图切换入口（shrink-0，绝不被滚动区挤压） */}
            <div className="flex shrink-0 items-center justify-between gap-2 px-1 py-0.5">
              <span className="text-ui-xs font-medium text-foreground-subtle">
                {labels.sessionSwitcherLabel}
              </span>
              {hasProjectUi ? (
                <button
                  type="button"
                  data-testid="mini-window-view-mode-trigger"
                  aria-expanded={viewMenuOpen}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setViewMenuOpen((prev) => !prev);
                  }}
                  className={cn(
                    "flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-ui-xs transition-colors",
                    viewMenuOpen
                      ? "bg-selected text-foreground"
                      : "text-foreground-subtle hover:bg-hover hover:text-foreground",
                  )}
                >
                  <ViewModeIcon mode={effectiveViewMode} className="size-3 shrink-0" />
                  <span>{viewModeLabel(effectiveViewMode, labels)}</span>
                  <ChevronDown
                    className={cn(
                      "size-3 shrink-0 transition-transform",
                      viewMenuOpen && "rotate-180",
                    )}
                    aria-hidden="true"
                  />
                </button>
              ) : null}
            </div>

            {/* 对齐 ZCode 主侧栏的 4 种垂直视图切换菜单（无横向滚动，绝不遮挡） */}
            {hasProjectUi && viewMenuOpen ? (
              <div
                data-testid="mini-window-view-mode-menu"
                className="flex shrink-0 flex-col gap-0.5 rounded-md border border-border bg-surface p-1"
              >
                {VIEW_MODE_ORDER.map((mode) => {
                  const selected = effectiveViewMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      data-testid={`mini-window-view-mode-${mode}`}
                      aria-pressed={selected}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        setViewMode(mode);
                      }}
                      className={cn(
                        "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-ui-caption transition-colors",
                        selected ? "bg-selected text-foreground" : "text-foreground hover:bg-hover",
                      )}
                    >
                      <ViewModeIcon
                        mode={mode}
                        className="size-3.5 shrink-0 text-foreground-subtle"
                      />
                      <span className="flex-1 truncate">{viewModeLabel(mode, labels)}</span>
                      {selected ? (
                        <Check
                          className="size-3.5 shrink-0 text-foreground-subtle"
                          aria-hidden="true"
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}

            <div className="shrink-0 px-0.5" onKeyDown={(event) => event.stopPropagation()}>
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={labels.sessionSearchPlaceholder}
                aria-label={labels.sessionSearchPlaceholder}
                className="h-7 rounded-md bg-input text-ui-caption"
              />
            </div>

            <DropdownMenuSeparator className="my-0 shrink-0" />

            {/* 独立滚动列表区（min-h-0 flex-1，确保固定头尾永不挤压变形） */}
            <div className="min-h-0 flex-1 overflow-y-auto py-0.5">
              {hasProjectUi &&
              (effectiveViewMode === "project" || effectiveViewMode === "group") ? (
                viewData.sections.length === 0 ? (
                  <div className="px-2 py-3 text-center text-ui-caption text-foreground-subtle">
                    {labels.noSessions}
                  </div>
                ) : (
                  viewData.sections.map((section) => {
                    const collapsed = collapsedKeys.has(section.key);
                    return (
                      <div key={section.key} className="mb-1 last:mb-0">
                        <div className="flex items-center gap-1 rounded-md px-1 py-0.5 hover:bg-hover">
                          <button
                            type="button"
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              toggleCollapsed(section.key);
                            }}
                            className="flex min-w-0 flex-1 items-center gap-1 py-0.5 text-left text-ui-xs text-foreground-subtle"
                          >
                            {collapsed ? (
                              <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
                            ) : (
                              <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
                            )}
                            {section.kind === "group" ? (
                              <Hash className="size-3 shrink-0" aria-hidden="true" />
                            ) : (
                              <Folder className="size-3 shrink-0" aria-hidden="true" />
                            )}
                            <span className="min-w-0 flex-1 truncate">{section.title}</span>
                            <span className="shrink-0 text-ui-xs text-foreground-subtlest">
                              {section.sessions.length}
                            </span>
                          </button>
                          {section.kind === "project" && section.projectId && onNewSession ? (
                            <button
                              type="button"
                              aria-label={`${labels.projectNewSessionLabel} · ${section.title}`}
                              title={`${labels.projectNewSessionLabel} · ${section.title}`}
                              data-testid={`mini-window-new-session-project-${section.projectId}`}
                              onClick={(event) => {
                                event.preventDefault();
                                event.stopPropagation();
                                setOpen(false);
                                void onNewSession(section.projectId);
                              }}
                              className="flex size-5 shrink-0 items-center justify-center rounded text-foreground-subtle hover:bg-surface hover:text-foreground"
                            >
                              <Plus className="size-3" aria-hidden="true" />
                            </button>
                          ) : null}
                        </div>
                        {!collapsed ? (
                          section.sessions.length === 0 ? (
                            <div className="py-1 pl-6 text-ui-xs text-foreground-subtlest">
                              {labels.noSessions}
                            </div>
                          ) : (
                            section.sessions.map((session) =>
                              renderSessionRow(session, { indent: true }),
                            )
                          )
                        ) : null}
                      </div>
                    );
                  })
                )
              ) : viewData.flatSessions.length === 0 ? (
                <div className="px-2 py-3 text-center text-ui-caption text-foreground-subtle">
                  {effectiveViewMode === "unread" ? labels.noUnreadSessions : labels.noSessions}
                </div>
              ) : (
                viewData.flatSessions.map((session) =>
                  renderSessionRow(session, { showProjectBadge: hasProjectUi }),
                )
              )}
            </div>

            {onNewSession ||
            onAddProjectDirectory ||
            (onMoveSessionToProject && moveCandidates.length > 0) ? (
              <div className="shrink-0">
                <DropdownMenuSeparator className="my-0 mb-1" />
                {onNewSession ? (
                  <DropdownMenuItem
                    data-testid="mini-window-new-session-item"
                    className="gap-2 rounded-md px-2 py-1.5 text-ui-caption"
                    onSelect={() => void onNewSession(activeSession?.projectId ?? null)}
                  >
                    <Plus className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">
                      {labels.projectNewSessionLabel}
                      {activeProject ? ` · ${activeProject.name}` : ""}
                    </span>
                  </DropdownMenuItem>
                ) : null}
                {onMoveSessionToProject && activeSession && moveCandidates.length > 0 ? (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger
                      data-testid="mini-window-move-session-trigger"
                      className="gap-2 rounded-md px-2 py-1.5 text-ui-caption"
                    >
                      <FolderInput
                        className="size-3.5 shrink-0 text-foreground-subtle"
                        aria-hidden="true"
                      />
                      <span className="truncate">{labels.projectMoveSessionLabel}</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="w-48 p-1 [app-region:no-drag]">
                      {moveCandidates.map((project) => (
                        <DropdownMenuItem
                          key={project.id}
                          data-testid={`mini-window-move-to-${project.id}`}
                          className="rounded-md px-2 py-1.5 text-ui-caption"
                          onSelect={() => void handleMoveToProject(project)}
                        >
                          <span className="truncate">{project.name}</span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                ) : null}
                {onAddProjectDirectory ? (
                  <DropdownMenuItem
                    data-testid="mini-window-add-project-item"
                    className="gap-2 rounded-md px-2 py-1.5 text-ui-caption"
                    onSelect={() => void onAddProjectDirectory()}
                  >
                    <FolderPlus
                      className="size-3.5 shrink-0 text-foreground-subtle"
                      aria-hidden="true"
                    />
                    <span className="truncate">{labels.projectAddDirectoryLabel}</span>
                  </DropdownMenuItem>
                ) : null}
              </div>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>

        <div className="ml-auto flex shrink-0 items-center gap-0.5 [app-region:no-drag]">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="mini-window-pin-button"
            aria-label={pinned ? labels.pinOnLabel : labels.pinOffLabel}
            aria-pressed={pinned}
            title={pinned ? labels.pinOnLabel : labels.pinOffLabel}
            className={cn(
              "size-7 rounded-md text-foreground-subtle hover:text-foreground",
              pinned && "bg-accent text-foreground",
            )}
            onClick={onTogglePinned}
          >
            {pinned ? (
              <Pin className="size-3.5" aria-hidden="true" />
            ) : (
              <PinOff className="size-3.5" aria-hidden="true" />
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="mini-window-expand-button"
            aria-label={labels.expandToMainLabel}
            title={labels.expandToMainLabel}
            className="size-7 rounded-md text-foreground-subtle hover:text-foreground"
            onClick={onExpandToMain}
          >
            <Maximize2 className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="mini-window-dismiss-button"
            aria-label={labels.dismissLabel}
            title={labels.dismissLabel}
            className="size-7 rounded-md text-foreground-subtle hover:bg-hover hover:text-foreground"
            onClick={onDismiss}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </header>

      {pendingRootConfirm ? (
        <div
          data-testid="mini-window-root-confirm"
          className="flex flex-col gap-1.5 border-b border-border bg-surface px-2.5 py-2 text-ui-xs text-foreground [app-region:no-drag]"
        >
          <div className="min-w-0 truncate">
            {labels.projectConfirmAddRootTitle}{" "}
            <span
              className="font-mono text-foreground-subtle"
              title={pendingRootConfirm.workspacePath}
            >
              {pendingRootConfirm.workspacePath}
            </span>
          </div>
          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 rounded-md px-2 text-ui-xs"
              onClick={() => setPendingRootConfirm(null)}
            >
              {labels.projectCancelLabel}
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="mini-window-root-confirm-accept"
              className="h-6 rounded-md px-2 text-ui-xs"
              onClick={() => void confirmAddRootAndMove()}
            >
              {labels.projectConfirmLabel}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
