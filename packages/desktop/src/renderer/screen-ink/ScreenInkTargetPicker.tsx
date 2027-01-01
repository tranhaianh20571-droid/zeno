/* eslint-disable max-lines -- 目标会话选择器与新建会话的项目控制面板共享同一组项目/会话查询与免裁剪弹层状态，拆分会打散共享缓存所有权。 */
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import {
  CheckIcon,
  ChevronUp,
  Clock3,
  FolderIcon,
  FolderPlus,
  LayersIcon,
  MessageSquare,
  Plus,
  SearchIcon,
} from "lucide-react";
import type { IServiceAccessor } from "@zcode/services";
import type { ScreenInkTargetSession } from "@zcode/shared";
import { cn } from "../../../../ui/src/components/lib/utils.js";
import { useOptionalPlatform } from "../../../../ui/src/hooks/usePlatform.js";
import { useZCodeIntl } from "../../../../ui/src/i18n/IntlProvider.js";
import { taskGroupTitleMessageId } from "../../../../ui/src/project-sidebar/grouped-view.js";
import {
  buildScreenInkTargetKey,
  extractLastScreenInkMessagePreview,
  extractScreenInkFolderName,
} from "../src/screenInkOverlayBridge.js";

type PickerViewMode = "recent" | "project" | "group";

interface ScreenInkTargetPickerOption {
  readonly target: ScreenInkTargetSession;
  readonly projectName?: string;
  readonly groupId?: string | null;
  readonly groupTitle?: string;
  readonly updatedAt?: number;
}

interface ScreenInkProjectOption {
  readonly id: string;
  readonly name: string;
  readonly workspacePath?: string;
}

type PickerRow =
  | { readonly type: "header"; readonly key: string; readonly title: string }
  | { readonly type: "option"; readonly key: string; readonly option: ScreenInkTargetPickerOption };

const UNGROUPED_KEY = "__ungrouped__";

export function ScreenInkTargetPicker(props: {
  readonly servicesReady: IServiceAccessor | null;
  readonly value: ScreenInkTargetSession | null;
  readonly defaultTarget: ScreenInkTargetSession | null;
  readonly onChange: (next: ScreenInkTargetSession | null) => void;
  readonly isZh?: boolean;
}): JSX.Element {
  const { servicesReady, value, defaultTarget, onChange } = props;
  const platform = useOptionalPlatform();
  const { intl, locale } = useZCodeIntl();
  const isZh = locale.toLowerCase().startsWith("zh");
  const t = useCallback(
    (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values),
    [intl],
  );
  const [open, setOpen] = useState(false);
  const [projectPanelOpen, setProjectPanelOpen] = useState(false);
  const [projectQuery, setProjectQuery] = useState("");
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<PickerViewMode>("recent");
  const [sessions, setSessions] = useState<ScreenInkTargetPickerOption[]>([]);
  const [projects, setProjects] = useState<ScreenInkProjectOption[]>([]);
  const [creating, setCreating] = useState(false);
  const [hoveredState, setHoveredState] = useState<{
    key: string;
    anchorTop: number;
    menuLeft: number;
    menuRight: number;
  } | null>(null);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [loadingPreviews, setLoadingPreviews] = useState<Record<string, boolean>>({});
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const previewInFlightRef = useRef(new Set<string>());
  const previewTimerRef = useRef<number | null>(null);

  const clearPreviewTimer = useCallback(() => {
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearPreviewTimer(), [clearPreviewTimer]);

  const resolveGroupTitle = useCallback(
    (group: { id: string; title: string }) => {
      const messageId = taskGroupTitleMessageId(group);
      if (!messageId) return group.title.trim() || group.id;
      try {
        const localized = t(messageId);
        return localized && localized !== messageId ? localized : group.title;
      } catch {
        return group.title;
      }
    },
    [t],
  );

  const refreshSessions = useCallback(async () => {
    if (!servicesReady) return;
    try {
      if (servicesReady.projectService) {
        const [treeResult, groupResult] = await Promise.allSettled([
          servicesReady.projectService.readTree({
            includeDeleted: false,
            includeDeletedTasks: false,
          }),
          servicesReady.taskGroupService
            ? servicesReady.taskGroupService.read()
            : Promise.resolve(null),
        ]);
        if (treeResult.status !== "fulfilled") return;
        const tree = treeResult.value;
        const groupStructure = groupResult.status === "fulfilled" ? groupResult.value : null;
        const projectNameById = new Map<string, string>();
        const projectOptions: ScreenInkProjectOption[] = [];
        for (const project of tree.projects) {
          if (project.deleted) continue;
          const primaryRoot =
            project.roots.find((root) => root.isPrimary)?.rootPath ?? project.roots[0]?.rootPath;
          const name = project.name.trim() || extractScreenInkFolderName(primaryRoot) || project.id;
          projectNameById.set(project.id, name);
          projectOptions.push({
            id: project.id,
            name,
            ...(primaryRoot ? { workspacePath: primaryRoot } : {}),
          });
        }
        const groupMap = new Map(
          (groupStructure?.groups ?? []).map((group) => [
            group.id,
            { id: group.id, title: resolveGroupTitle(group) },
          ]),
        );
        const memberGroupByKey = new Map<string, string>();
        for (const member of groupStructure?.members ?? []) {
          if (!groupMap.has(member.groupId)) continue;
          memberGroupByKey.set(
            JSON.stringify([member.workspaceKey, member.taskId]),
            member.groupId,
          );
        }
        // 与主侧栏「最近更新」(timeline) 一致：按 updatedAt 倒序排列并附带所属项目/分组信息。
        const items = tree.tasks
          .filter((task) => !task.archived)
          .sort(
            (a, b) =>
              (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0) ||
              b.taskId.localeCompare(a.taskId),
          )
          .slice(0, 50)
          .map((task): ScreenInkTargetPickerOption => {
            const projectName =
              (task.projectId ? projectNameById.get(task.projectId) : undefined) ||
              extractScreenInkFolderName(task.workspacePath) ||
              undefined;
            const workspaceKey = task.workspaceIdentity?.trim() || task.workspacePath;
            const groupId =
              memberGroupByKey.get(JSON.stringify([workspaceKey, task.taskId])) ?? null;
            const groupTitle = groupId ? groupMap.get(groupId)?.title : undefined;
            return {
              target: {
                sessionId: task.taskId,
                workspacePath: task.workspacePath,
                ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
                title: task.title?.trim() || task.taskId,
                ...(task.projectId ? { projectId: task.projectId } : {}),
              },
              ...(projectName ? { projectName } : {}),
              groupId,
              ...(groupTitle ? { groupTitle } : {}),
              updatedAt: task.updatedAt ?? task.createdAt ?? 0,
            };
          });
        setProjects(projectOptions);
        setSessions(items);
        return;
      }
      const list = await servicesReady.zcodeTaskService.listTaskList({
        kind: "timeline",
        workspaceScopes: "host",
        sortBy: "updated",
        limit: 50,
      });
      setProjects([]);
      setSessions(
        list.items
          .slice()
          .sort(
            (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.taskId.localeCompare(a.taskId),
          )
          .map((item) => {
            const projectName = extractScreenInkFolderName(item.workspacePath) || undefined;
            return {
              target: {
                sessionId: item.taskId,
                workspacePath: item.workspacePath,
                ...(item.workspaceIdentity ? { workspaceIdentity: item.workspaceIdentity } : {}),
                title: item.title?.trim() || item.taskId,
              },
              ...(projectName ? { projectName } : {}),
              updatedAt: item.updatedAt,
            };
          }),
      );
    } catch {
      // 拉取失败保留已有选项
    }
  }, [resolveGroupTitle, servicesReady]);

  const anyMenuOpen = open || projectPanelOpen;
  useEffect(() => {
    if (!anyMenuOpen) {
      clearPreviewTimer();
      setHoveredState(null);
      return;
    }
    void refreshSessions();
    const handleOutside = (event: PointerEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        clearPreviewTimer();
        setOpen(false);
        setProjectPanelOpen(false);
        setHoveredState(null);
      }
    };
    window.addEventListener("pointerdown", handleOutside, true);
    return () => window.removeEventListener("pointerdown", handleOutside, true);
  }, [anyMenuOpen, clearPreviewTimer, refreshSessions]);

  const loadPreview = useCallback(
    (target: ScreenInkTargetSession) => {
      if (!target.sessionId || !servicesReady) return;
      const key = buildScreenInkTargetKey(target);
      if (previews[key] !== undefined || previewInFlightRef.current.has(key)) return;
      previewInFlightRef.current.add(key);
      setLoadingPreviews((prev) => ({ ...prev, [key]: true }));
      void servicesReady.zcodeTaskService
        .getTaskSnapshot({
          taskId: target.sessionId,
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          clientMode: "desktop-continuous",
          messageLimit: 8,
        })
        .then((snapshot) => {
          const text = extractLastScreenInkMessagePreview(snapshot, isZh);
          setPreviews((prev) => ({
            ...prev,
            [key]: text || t("screenInk.target.previewEmpty"),
          }));
        })
        .catch(() => {
          setPreviews((prev) => ({
            ...prev,
            [key]: t("screenInk.target.previewUnavailable"),
          }));
        })
        .finally(() => {
          previewInFlightRef.current.delete(key);
          setLoadingPreviews((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
        });
    },
    [isZh, previews, servicesReady, t],
  );

  const scheduleLoadPreview = useCallback(
    (target: ScreenInkTargetSession) => {
      clearPreviewTimer();
      const key = buildScreenInkTargetKey(target);
      if (!target.sessionId || previews[key] !== undefined || previewInFlightRef.current.has(key)) {
        return;
      }
      // 180ms 悬浮防抖，避免鼠标扫过列表时连续触发 getTaskSnapshot / session/resume。
      previewTimerRef.current = window.setTimeout(() => {
        previewTimerRef.current = null;
        loadPreview(target);
      }, 180);
    },
    [clearPreviewTimer, loadPreview, previews],
  );

  const options = useMemo(() => {
    const projectNameByKey = new Map<string, string>();
    for (const item of sessions) {
      if (item.projectName) {
        projectNameByKey.set(buildScreenInkTargetKey(item.target), item.projectName);
      }
    }
    const merged: ScreenInkTargetPickerOption[] = [];
    const seen = new Set<string>();
    const pushUnique = (
      target: ScreenInkTargetSession | null | undefined,
      extra?: Pick<
        ScreenInkTargetPickerOption,
        "projectName" | "groupId" | "groupTitle" | "updatedAt"
      >,
    ) => {
      if (!target) return;
      const key = buildScreenInkTargetKey(target);
      if (seen.has(key)) return;
      seen.add(key);
      const projectName =
        extra?.projectName ||
        projectNameByKey.get(key) ||
        extractScreenInkFolderName(target.workspacePath) ||
        undefined;
      merged.push({
        target,
        ...(projectName ? { projectName } : {}),
        ...(extra?.groupId !== undefined ? { groupId: extra.groupId } : {}),
        ...(extra?.groupTitle ? { groupTitle: extra.groupTitle } : {}),
        ...(extra?.updatedAt !== undefined ? { updatedAt: extra.updatedAt } : {}),
      });
    };
    // 当前默认显示的会话（含辅助会话/草稿）置顶；其余严格保持「最近更新」顺序，不因选中旧会话打乱排序。
    pushUnique(defaultTarget);
    for (const item of sessions) pushUnique(item.target, item);
    pushUnique(value);
    return merged;
  }, [defaultTarget, sessions, value]);

  const rows = useMemo<PickerRow[]>(() => {
    if (viewMode === "recent") {
      return options.map((option) => ({
        type: "option",
        key: buildScreenInkTargetKey(option.target),
        option,
      }));
    }
    const groupMap = new Map<string, { title: string; items: ScreenInkTargetPickerOption[] }>();
    for (const option of options) {
      const groupKey =
        viewMode === "project"
          ? (option.projectName ?? UNGROUPED_KEY)
          : (option.groupId ?? UNGROUPED_KEY);
      const title =
        viewMode === "project"
          ? (option.projectName ?? t("screenInk.target.groupUngrouped"))
          : (option.groupTitle ?? t("screenInk.target.groupUngrouped"));
      const existing = groupMap.get(groupKey) ?? { title, items: [] };
      existing.items.push(option);
      groupMap.set(groupKey, existing);
    }
    const orderedGroups = [...groupMap.entries()].sort(([, left], [, right]) => {
      if (left.title === right.title) return 0;
      const ungroupedTitle = t("screenInk.target.groupUngrouped");
      if (left.title === ungroupedTitle) return 1;
      if (right.title === ungroupedTitle) return -1;
      return left.title.localeCompare(right.title);
    });
    const nextRows: PickerRow[] = [];
    for (const [groupKey, group] of orderedGroups) {
      nextRows.push({
        type: "header",
        key: `header:${viewMode}:${groupKey}`,
        title: group.title,
      });
      for (const option of group.items) {
        nextRows.push({
          type: "option",
          key: buildScreenInkTargetKey(option.target),
          option,
        });
      }
    }
    return nextRows;
  }, [options, t, viewMode]);

  const active = value ?? defaultTarget;
  const activeLabel = active
    ? active.title?.trim() ||
      (active.sessionId ? active.sessionId.slice(0, 14) : t("screenInk.target.newChat"))
    : t("screenInk.target.placeholder");
  const draftTarget = active && active.sessionId === null ? active : null;
  const isDraftTarget = draftTarget !== null;
  const wasDraftTargetRef = useRef(isDraftTarget);
  useEffect(() => {
    // 首条消息晋升正式 sessionId 后自动收起项目面板并锁定归属项目。
    if (wasDraftTargetRef.current && !isDraftTarget) setProjectPanelOpen(false);
    wasDraftTargetRef.current = isDraftTarget;
  }, [isDraftTarget]);
  const selectedProject = draftTarget
    ? (draftTarget.projectId
        ? projects.find((project) => project.id === draftTarget.projectId)
        : undefined) ??
      projects.find((project) => project.workspacePath === draftTarget.workspacePath)
    : undefined;
  const workOutsideChecked = Boolean(draftTarget && !draftTarget.projectId && !selectedProject);
  const draftProjectLabel =
    selectedProject?.name ??
    (draftTarget
      ? extractScreenInkFolderName(draftTarget.workspacePath) || t("chat.empty.selectProject")
      : "");
  const filteredProjects = useMemo(() => {
    const query = projectQuery.trim().toLowerCase();
    if (!query) return projects;
    return projects.filter(
      (project) =>
        project.name.toLowerCase().includes(query) ||
        (project.workspacePath ?? "").toLowerCase().includes(query),
    );
  }, [projectQuery, projects]);

  const enterDraftTarget = useCallback(
    (input: { workspacePath: string; workspaceIdentity?: string; projectId?: string }) => {
      if (!input.workspacePath) return;
      onChange({
        sessionId: null,
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        title: t("screenInk.target.newChat"),
      });
    },
    [onChange, t],
  );

  const handlePickProject = useCallback(
    async (project: ScreenInkProjectOption) => {
      if (projectBusy) return;
      setProjectError(null);
      setProjectBusy(true);
      try {
        let workspacePath = project.workspacePath ?? "";
        let workspaceIdentity: string | undefined;
        let projectId: string | undefined = project.id;
        if (servicesReady?.projectService) {
          try {
            const directories = await servicesReady.projectService.prepareSession({
              projectId: project.id,
            });
            workspacePath = directories.workspacePath || workspacePath;
            workspaceIdentity = directories.workspaceIdentity ?? undefined;
            projectId = directories.projectId ?? projectId;
          } catch {
            // 保留项目主目录作为草稿工作区
          }
        }
        if (!workspacePath) return;
        enterDraftTarget({ workspacePath, workspaceIdentity, projectId });
        setProjectPanelOpen(false);
        setProjectQuery("");
      } finally {
        setProjectBusy(false);
      }
    },
    [enterDraftTarget, projectBusy, servicesReady?.projectService],
  );

  const handlePickProjectFolder = useCallback(async () => {
    if (projectBusy || !platform) return;
    setProjectError(null);
    setProjectBusy(true);
    try {
      const selectedPath = await platform.selectDirectory();
      if (!selectedPath) return;
      let workspacePath = selectedPath;
      let workspaceIdentity: string | undefined;
      let projectId: string | undefined;
      const projectService = servicesReady?.projectService;
      if (projectService) {
        const saved = await projectService.saveProject({
          roots: [selectedPath],
          primaryRoot: selectedPath,
          reuseExistingRoot: true,
        });
        projectId = saved.id;
        try {
          const directories = await projectService.prepareSession({ projectId: saved.id });
          workspacePath = directories.workspacePath || workspacePath;
          workspaceIdentity = directories.workspaceIdentity ?? undefined;
          projectId = directories.projectId ?? projectId;
        } catch {
          // 项目目录已保存，直接以选中目录作为草稿工作区
        }
      }
      enterDraftTarget({ workspacePath, workspaceIdentity, projectId });
      setProjectPanelOpen(false);
      setProjectQuery("");
      void refreshSessions();
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : String(error));
    } finally {
      setProjectBusy(false);
    }
  }, [enterDraftTarget, platform, projectBusy, refreshSessions, servicesReady?.projectService]);

  const handleWorkOutsideProject = useCallback(async () => {
    if (projectBusy) return;
    setProjectError(null);
    setProjectBusy(true);
    try {
      let workspacePath = "";
      let workspaceIdentity: string | undefined;
      if (servicesReady?.projectService) {
        try {
          const directories = await servicesReady.projectService.prepareSession({});
          workspacePath = directories.workspacePath || "";
          workspaceIdentity = directories.workspaceIdentity ?? undefined;
        } catch {
          // fallback 到当前草稿/默认工作区
        }
      }
      if (!workspacePath) {
        workspacePath =
          draftTarget?.workspacePath ?? defaultTarget?.workspacePath ?? active?.workspacePath ?? "";
        workspaceIdentity =
          defaultTarget?.workspaceIdentity ?? active?.workspaceIdentity ?? workspaceIdentity;
      }
      if (!workspacePath) return;
      enterDraftTarget({ workspacePath, workspaceIdentity });
      setProjectPanelOpen(false);
      setProjectQuery("");
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : String(error));
    } finally {
      setProjectBusy(false);
    }
  }, [
    active?.workspaceIdentity,
    active?.workspacePath,
    defaultTarget?.workspaceIdentity,
    defaultTarget?.workspacePath,
    draftTarget?.workspacePath,
    enterDraftTarget,
    projectBusy,
    servicesReady?.projectService,
  ]);

  const handleCreateNewChat = useCallback(async () => {
    if (creating) return;
    setCreating(true);
    try {
      let workspacePath =
        active?.workspacePath ??
        defaultTarget?.workspacePath ??
        projects.find((project) => project.workspacePath)?.workspacePath ??
        sessions.find((item) => item.target.workspacePath)?.target.workspacePath;
      let workspaceIdentity = active?.workspaceIdentity ?? defaultTarget?.workspaceIdentity;
      let projectId = active?.projectId ?? defaultTarget?.projectId;
      if (servicesReady?.projectService) {
        const project = projectId
          ? projects.find((item) => item.id === projectId)
          : !workspacePath
            ? projects.find((item) => item.workspacePath)
            : undefined;
        if (project?.id || !workspacePath) {
          try {
            const directories = await servicesReady.projectService.prepareSession(
              project?.id ? { projectId: project.id } : {},
            );
            workspacePath = directories.workspacePath || workspacePath;
            workspaceIdentity = directories.workspaceIdentity ?? workspaceIdentity;
            projectId = directories.projectId ?? projectId;
          } catch {
            // 保留已有工作区路径作为草稿目标
          }
        }
      }
      if (!workspacePath) return;
      onChange({
        sessionId: null,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        title: t("screenInk.target.newChat"),
        ...(projectId ? { projectId } : {}),
      });
      clearPreviewTimer();
      setHoveredState(null);
      setOpen(false);
      // 点击 + 新建会话后立即展示「控制项目的面板」，发出首条消息前可随时切换项目。
      setProjectQuery("");
      setProjectError(null);
      setProjectPanelOpen(true);
    } finally {
      setCreating(false);
    }
  }, [
    active?.projectId,
    active?.workspaceIdentity,
    active?.workspacePath,
    clearPreviewTimer,
    creating,
    defaultTarget?.projectId,
    defaultTarget?.workspaceIdentity,
    defaultTarget?.workspacePath,
    onChange,
    projects,
    servicesReady?.projectService,
    sessions,
    t,
  ]);

  const hoveredKey = hoveredState?.key ?? null;
  const hoveredItem = hoveredKey
    ? (options.find((item) => buildScreenInkTargetKey(item.target) === hoveredKey)?.target ?? null)
    : null;
  const hoveredPreview = hoveredKey ? previews[hoveredKey] : undefined;
  const hoveredLoading = hoveredKey ? loadingPreviews[hoveredKey] === true : false;
  const bubbleWidthPx = 256;
  const bubbleGapPx = 8;
  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 720;
  const bubbleLeft = hoveredState
    ? hoveredState.menuRight + bubbleGapPx + bubbleWidthPx <= viewportWidth - 8
      ? hoveredState.menuRight + bubbleGapPx
      : Math.max(8, hoveredState.menuLeft - bubbleGapPx - bubbleWidthPx)
    : 0;
  const bubbleTop = hoveredState
    ? Math.min(Math.max(8, hoveredState.anchorTop - 2), Math.max(8, viewportHeight - 120))
    : 0;

  const viewButtons: Array<{ mode: PickerViewMode; label: string; icon: JSX.Element }> = [
    {
      mode: "recent",
      label: t("screenInk.target.viewRecent"),
      icon: <Clock3 className="size-3" aria-hidden="true" />,
    },
    {
      mode: "project",
      label: t("screenInk.target.viewProject"),
      icon: <FolderIcon className="size-3" aria-hidden="true" />,
    },
    {
      mode: "group",
      label: t("screenInk.target.viewGroup"),
      icon: <LayersIcon className="size-3" aria-hidden="true" />,
    },
  ];

  return (
    <div
      ref={wrapperRef}
      className="relative flex min-w-0 shrink items-center"
      data-ink-chrome="true"
    >
      <button
        type="button"
        data-testid="screen-ink-target-picker-trigger"
        title={t("screenInk.target.placeholder")}
        aria-label={t("screenInk.target.placeholder")}
        onClick={() => {
          setProjectPanelOpen(false);
          setOpen((prev) => {
            if (prev) {
              clearPreviewTimer();
              setHoveredState(null);
            }
            return !prev;
          });
        }}
        className="inline-flex h-8 max-w-32 min-w-0 shrink cursor-pointer items-center gap-1 rounded-lg border border-border/80 bg-surface px-1.5 text-ui-sm text-foreground transition-colors hover:bg-hover @sm:max-w-44 @sm:px-2"
      >
        <MessageSquare className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
        {active?.isSideChat ? (
          <span className="shrink-0 rounded-sm bg-accent px-1 text-ui-xs text-foreground">
            {t("screenInk.target.side")}
          </span>
        ) : null}
        <span className="hidden min-w-0 flex-1 truncate text-left @sm:inline">{activeLabel}</span>
        <ChevronUp
          className={cn(
            "size-3 shrink-0 text-foreground-subtle transition-transform",
            !open && "rotate-180",
          )}
          aria-hidden="true"
        />
      </button>
      {draftTarget ? (
        <button
          type="button"
          data-testid="screen-ink-project-panel-trigger"
          title={t("chat.empty.workspaceMenu")}
          aria-label={t("chat.empty.workspaceMenu")}
          aria-expanded={projectPanelOpen}
          onClick={() => {
            setOpen(false);
            clearPreviewTimer();
            setHoveredState(null);
            setProjectError(null);
            setProjectPanelOpen((prev) => !prev);
          }}
          className="ml-0.5 inline-flex h-8 max-w-24 min-w-0 shrink cursor-pointer items-center gap-1 rounded-lg border border-border/80 bg-surface px-1.5 text-ui-sm text-foreground transition-colors hover:bg-hover @sm:max-w-32 @sm:px-2"
        >
          <FolderIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
          <span className="hidden min-w-0 flex-1 truncate text-left @sm:inline">
            {draftProjectLabel}
          </span>
          <ChevronUp
            className={cn(
              "size-3 shrink-0 text-foreground-subtle transition-transform",
              !projectPanelOpen && "rotate-180",
            )}
            aria-hidden="true"
          />
        </button>
      ) : null}

      {projectPanelOpen && draftTarget ? (
        <div
          data-ink-popup="true"
          role="menu"
          data-testid="screen-ink-project-panel"
          data-ink-chrome="true"
          className="absolute bottom-full left-0 z-50 mb-2 flex w-80 max-w-[calc(100vw-2.5rem)] flex-col rounded-lg border border-popover-border bg-menu p-0 text-popover-foreground shadow-lg"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div data-slot="command-input-wrapper" className="shrink-0 border-b border-border p-1">
            <div className="flex h-8 items-center gap-1.5 rounded-md px-2 focus-within:border-input-border-focused">
              <input
                data-slot="command-input"
                type="text"
                value={projectQuery}
                placeholder={t("chat.empty.workspaceSearchPlaceholder")}
                aria-label={t("chat.empty.workspaceSearchPlaceholder")}
                data-testid="screen-ink-project-search"
                onChange={(event) => setProjectQuery(event.target.value)}
                className="min-w-0 flex-1 bg-transparent text-ui-base/relaxed text-foreground outline-none placeholder:text-foreground-subtlest"
              />
              <SearchIcon className="size-4 shrink-0 text-foreground-subtlest" aria-hidden="true" />
            </div>
          </div>
          <div className="flex min-h-0 flex-col p-1">
            {projectError ? (
              <div role="alert" className="px-2 py-1.5 text-ui-sm text-destructive">
                {projectError}
              </div>
            ) : null}
            <div className="min-h-0 max-h-60 overflow-y-auto">
              {filteredProjects.length === 0 ? (
                <div className="px-2 py-2 text-ui-base text-foreground-subtlest">
                  {t("chat.empty.workspaceSearchEmpty")}
                </div>
              ) : (
                filteredProjects.map((project) => {
                  const selected =
                    selectedProject?.id === project.id || draftTarget.projectId === project.id;
                  return (
                    <button
                      key={project.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      data-testid={`screen-ink-project-option-${project.id}`}
                      disabled={projectBusy}
                      onClick={() => void handlePickProject(project)}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-base transition-colors hover:bg-menu-hover disabled:opacity-50",
                        selected && "bg-accent text-foreground",
                      )}
                    >
                      <FolderIcon
                        className="size-4 shrink-0 text-foreground-subtle"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1 truncate" title={project.workspacePath}>
                        {project.name}
                      </span>
                      {selected ? (
                        <CheckIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>
            <div className="shrink-0 border-t border-border pt-1">
              <button
                type="button"
                role="menuitem"
                data-testid="screen-ink-project-open-folder"
                disabled={projectBusy || !platform}
                onClick={() => void handlePickProjectFolder()}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-base transition-colors hover:bg-menu-hover disabled:opacity-50"
              >
                <FolderPlus className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  {`${t("project.create")} / ${t("workspace.openFolder")}`}
                </span>
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={workOutsideChecked}
                data-testid="screen-ink-project-work-outside"
                disabled={projectBusy}
                onClick={() => void handleWorkOutsideProject()}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-base transition-colors hover:bg-menu-hover disabled:opacity-50",
                  workOutsideChecked && "bg-accent text-foreground",
                )}
              >
                <MessageSquare
                  className="size-4 shrink-0 text-foreground-subtle"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate">
                  {t("chat.empty.workOutsideProject")}
                </span>
                {workOutsideChecked ? (
                  <CheckIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
                ) : null}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {open ? (
        <div
          ref={menuRef}
          data-ink-popup="true"
          role="listbox"
          data-testid="screen-ink-target-picker-menu"
          data-ink-chrome="true"
          className="absolute bottom-full left-0 z-50 mb-2 w-80 max-w-[calc(100vw-2.5rem)] rounded-lg border border-popover-border bg-menu p-1.5 text-popover-foreground shadow-lg"
          onPointerDown={(event) => event.stopPropagation()}
          onMouseLeave={() => {
            clearPreviewTimer();
            setHoveredState(null);
          }}
        >
          <div className="mb-1.5 flex min-w-0 items-center justify-between gap-1 border-b border-border/60 pb-1.5">
            <div
              className="flex min-w-0 items-center gap-0.5"
              role="group"
              aria-label={t("screenInk.target.viewAria")}
            >
              {viewButtons.map((button) => (
                <button
                  key={button.mode}
                  type="button"
                  data-testid={`screen-ink-target-view-${button.mode}`}
                  aria-pressed={viewMode === button.mode}
                  aria-label={button.label}
                  title={button.label}
                  onClick={() => setViewMode(button.mode)}
                  className={cn(
                    "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-1.5 text-ui-xs transition-colors hover:bg-menu-hover",
                    viewMode === button.mode
                      ? "bg-accent text-foreground"
                      : "text-foreground-subtle",
                  )}
                >
                  {button.icon}
                  <span className="hidden @sm:inline">{button.label}</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              data-testid="screen-ink-target-new-chat"
              disabled={creating}
              onClick={() => void handleCreateNewChat()}
              title={t("screenInk.target.newChatAction")}
              aria-label={t("screenInk.target.newChatAction")}
              className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-ui-xs text-foreground-subtle transition-colors hover:bg-menu-hover hover:text-foreground disabled:opacity-50"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span className="hidden @sm:inline">{t("screenInk.target.newChatAction")}</span>
            </button>
          </div>
          <div
            className="max-h-64 overflow-y-auto"
            onScroll={() => {
              clearPreviewTimer();
              setHoveredState(null);
            }}
          >
            {rows.length === 0 ? (
              <div className="px-2 py-3 text-center text-ui-xs text-foreground-subtle">
                {t("screenInk.target.noSessions")}
              </div>
            ) : (
              rows.map((row) => {
                if (row.type === "header") {
                  return (
                    <div
                      key={row.key}
                      role="presentation"
                      className="mt-1 truncate px-2 py-1 text-ui-xs font-medium text-foreground-subtlest first:mt-0"
                    >
                      {row.title}
                    </div>
                  );
                }
                const item = row.option.target;
                const k = row.key;
                const isSelected = buildScreenInkTargetKey(active) === k;
                const isDefault =
                  defaultTarget !== null && buildScreenInkTargetKey(defaultTarget) === k;
                const label =
                  item.title?.trim() ||
                  (item.sessionId ? item.sessionId : t("screenInk.target.newChat"));
                return (
                  <button
                    key={k}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-testid={`screen-ink-target-option-${item.sessionId ?? "draft"}`}
                    onMouseEnter={(event) => {
                      const rowRect = event.currentTarget.getBoundingClientRect();
                      const menuRect = menuRef.current?.getBoundingClientRect() ?? rowRect;
                      setHoveredState({
                        key: k,
                        anchorTop: rowRect.top,
                        menuLeft: menuRect.left,
                        menuRight: menuRect.right,
                      });
                      scheduleLoadPreview(item);
                    }}
                    onClick={() => {
                      onChange(item);
                      clearPreviewTimer();
                      setHoveredState(null);
                      setOpen(false);
                      setProjectPanelOpen(false);
                    }}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-ui-sm transition-colors hover:bg-menu-hover",
                      isSelected && "bg-accent text-foreground",
                    )}
                  >
                    {viewMode !== "project" && row.option.projectName ? (
                      <span
                        title={row.option.projectName}
                        className="max-w-24 shrink-0 truncate rounded-sm bg-muted px-1.5 py-0.5 text-ui-xs text-foreground-subtle"
                      >
                        {row.option.projectName}
                      </span>
                    ) : null}
                    {item.isSideChat ? (
                      <span className="shrink-0 rounded-sm bg-tag px-1 text-ui-xs text-foreground">
                        {t("screenInk.target.side")}
                      </span>
                    ) : null}
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    {isDefault ? (
                      <span className="shrink-0 text-ui-xs text-foreground-subtle">
                        {t("screenInk.target.current")}
                      </span>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
      {/* 经 Portal 挂到 document.body，脱离画笔底栏 transform/backdrop-blur 包含块，确保 fixed 坐标相对视口定位 */}
      {open && hoveredItem && hoveredState && typeof document !== "undefined"
        ? createPortal(
            <div
              data-ink-popup="true"
              data-testid="screen-ink-target-picker-preview"
              style={{ left: bubbleLeft, top: bubbleTop, width: bubbleWidthPx }}
              className="pointer-events-none fixed z-[60] rounded-xl border border-popover-border bg-popover px-3 py-2 text-ui-xs leading-relaxed text-popover-foreground shadow-lg"
            >
              <div className="line-clamp-4 break-words text-foreground-subtle">
                {hoveredItem.sessionId
                  ? hoveredLoading
                    ? t("screenInk.target.previewLoading")
                    : (hoveredPreview ?? t("screenInk.target.previewLoading"))
                  : t("screenInk.target.previewDraft")}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
