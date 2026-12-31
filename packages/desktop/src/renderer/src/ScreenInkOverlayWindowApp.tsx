/**
 * 独立单屏画笔窗口根组件（2026-12-28：与 MiniSkydive 彻底解耦）。
 * 只保留纯粹的屏幕标注 + 语音输入 + 合图发送至当前 ZCode 会话（target: "current-chat"）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { JSX } from "react";
import { ChevronUp, MessageSquare } from "lucide-react";
import type { IServiceAccessor } from "@zcode/services";
import type { ScreenInkSessionContext, ScreenInkTargetSession } from "@zcode/shared";
import { cn } from "../../../../ui/src/components/lib/utils.js";
import { useZCodeIntl } from "../../../../ui/src/i18n/IntlProvider.js";
import { useOptionalPlatform } from "../../../../ui/src/hooks/usePlatform.js";
import { logger } from "../../../../ui/src/logger.js";
import {
  DEFAULT_LABEL_METRICS,
  ScreenInkCanvas,
  buildStructuredAnnotationFromInk,
  isInkLabel,
  isInkStroke,
  renderScreenInkCompositeBlob,
  type InkItem,
  type LabelMetrics,
  type ScreenInkCanvasLabelsInput,
  type ScreenInkSendPayload,
} from "@zcode/ui/screen-ink";
import {
  buildScreenInkTargetKey,
  extractLastScreenInkMessagePreview,
  extractScreenInkFolderName,
  getPenOverlayBridge,
} from "./screenInkOverlayBridge.js";
import { ScreenInkOverlayVoiceButton } from "./ScreenInkOverlayVoiceButton.js";

interface ScreenInkTargetPickerOption {
  readonly target: ScreenInkTargetSession;
  readonly projectName?: string;
}

function ScreenInkTargetPicker(props: {
  readonly servicesReady: IServiceAccessor | null;
  readonly value: ScreenInkTargetSession | null;
  readonly defaultTarget: ScreenInkTargetSession | null;
  readonly onChange: (next: ScreenInkTargetSession | null) => void;
  readonly isZh?: boolean;
}): JSX.Element {
  const { servicesReady, value, defaultTarget, onChange, isZh = true } = props;
  const [open, setOpen] = useState(false);
  const [sessions, setSessions] = useState<ScreenInkTargetPickerOption[]>([]);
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

  const refreshSessions = useCallback(async () => {
    if (!servicesReady) return;
    try {
      if (servicesReady.projectService) {
        const tree = await servicesReady.projectService.readTree({
          includeDeleted: false,
          includeDeletedTasks: false,
        });
        const projectNameById = new Map<string, string>();
        for (const project of tree.projects) {
          if (project.deleted) continue;
          const primaryRoot =
            project.roots.find((root) => root.isPrimary)?.rootPath ?? project.roots[0]?.rootPath;
          const name = project.name.trim() || extractScreenInkFolderName(primaryRoot) || project.id;
          projectNameById.set(project.id, name);
        }
        // 与主侧栏「最近更新」(timeline) 一致：按 updatedAt 倒序排列并附带所属项目名。
        const items = tree.tasks
          .filter((task) => !task.archived)
          .sort(
            (a, b) =>
              (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0) ||
              b.taskId.localeCompare(a.taskId),
          )
          .slice(0, 30)
          .map((task): ScreenInkTargetPickerOption => {
            const projectName =
              (task.projectId ? projectNameById.get(task.projectId) : undefined) ||
              extractScreenInkFolderName(task.workspacePath) ||
              undefined;
            return {
              target: {
                sessionId: task.taskId,
                workspacePath: task.workspacePath,
                ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
                title: task.title?.trim() || task.taskId,
              },
              ...(projectName ? { projectName } : {}),
            };
          });
        setSessions(items);
        return;
      }
      const list = await servicesReady.zcodeTaskService.listTaskList({
        kind: "timeline",
        workspaceScopes: "host",
        sortBy: "updated",
        limit: 30,
      });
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
            };
          }),
      );
    } catch {
      // 拉取失败保留已有选项
    }
  }, [servicesReady]);

  useEffect(() => {
    if (!open) {
      clearPreviewTimer();
      setHoveredState(null);
      return;
    }
    void refreshSessions();
    const handleOutside = (event: PointerEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        clearPreviewTimer();
        setOpen(false);
        setHoveredState(null);
      }
    };
    window.addEventListener("pointerdown", handleOutside, true);
    return () => window.removeEventListener("pointerdown", handleOutside, true);
  }, [clearPreviewTimer, open, refreshSessions]);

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
            [key]: text || (isZh ? "暂无消息" : "No messages yet"),
          }));
        })
        .catch(() => {
          setPreviews((prev) => ({
            ...prev,
            [key]: isZh ? "预览不可用" : "Preview unavailable",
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
    [isZh, previews, servicesReady],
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
      explicitProject?: string,
    ) => {
      if (!target) return;
      const k = buildScreenInkTargetKey(target);
      if (seen.has(k)) return;
      seen.add(k);
      const projectName =
        explicitProject ||
        projectNameByKey.get(k) ||
        extractScreenInkFolderName(target.workspacePath) ||
        undefined;
      merged.push({ target, ...(projectName ? { projectName } : {}) });
    };
    // 当前默认显示的会话（含辅助会话/草稿）置顶；其余严格保持「最近更新」顺序，不因选中旧会话打乱排序。
    pushUnique(defaultTarget);
    for (const item of sessions) pushUnique(item.target, item.projectName);
    pushUnique(value);
    return merged;
  }, [defaultTarget, sessions, value]);

  const active = value ?? defaultTarget;
  const activeLabel = active
    ? active.title?.trim() ||
      (active.sessionId ? active.sessionId.slice(0, 14) : isZh ? "当前新对话" : "New chat")
    : isZh
      ? "当前显示"
      : "Current";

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

  return (
    <div ref={wrapperRef} className="relative flex shrink-0 items-center" data-ink-chrome="true">
      <button
        type="button"
        data-testid="screen-ink-target-picker-trigger"
        title={
          isZh
            ? "选择发送到的会话（默认当前显示）"
            : "Choose target session (defaults to displayed)"
        }
        onClick={() =>
          setOpen((prev) => {
            if (prev) {
              clearPreviewTimer();
              setHoveredState(null);
            }
            return !prev;
          })
        }
        className="inline-flex h-8 max-w-44 cursor-pointer items-center gap-1 rounded-lg border border-border/80 bg-surface px-2 text-ui-xs text-foreground transition-colors hover:bg-hover"
      >
        <MessageSquare className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
        {active?.isSideChat ? (
          <span className="shrink-0 rounded-sm bg-accent px-1 text-ui-xs text-foreground">
            {isZh ? "辅助" : "Side"}
          </span>
        ) : null}
        <span className="min-w-0 truncate">{activeLabel}</span>
        <ChevronUp
          className={cn(
            "size-3 shrink-0 text-foreground-subtle transition-transform",
            !open && "rotate-180",
          )}
          aria-hidden="true"
        />
      </button>

      {open ? (
        <div
          ref={menuRef}
          role="listbox"
          data-testid="screen-ink-target-picker-menu"
          data-ink-chrome="true"
          className="absolute bottom-full left-0 z-50 mb-2 w-80 rounded-xl border border-popover-border bg-popover p-1.5 text-popover-foreground shadow-lg"
          onPointerDown={(event) => event.stopPropagation()}
          onMouseLeave={() => {
            clearPreviewTimer();
            setHoveredState(null);
          }}
        >
          <div
            className="max-h-60 overflow-y-auto"
            onScroll={() => {
              clearPreviewTimer();
              setHoveredState(null);
            }}
          >
            {options.length === 0 ? (
              <div className="px-2 py-3 text-center text-ui-xs text-foreground-subtle">
                {isZh ? "暂无可选会话" : "No sessions"}
              </div>
            ) : (
              options.map(({ target: item, projectName }) => {
                const k = buildScreenInkTargetKey(item);
                const isSelected = buildScreenInkTargetKey(active) === k;
                const isDefault =
                  defaultTarget !== null && buildScreenInkTargetKey(defaultTarget) === k;
                const label =
                  item.title?.trim() ||
                  (item.sessionId ? item.sessionId : isZh ? "当前新对话" : "New chat");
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
                    }}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-ui-sm transition-colors hover:bg-menu-hover",
                      isSelected && "bg-accent text-foreground",
                    )}
                  >
                    {projectName ? (
                      <span
                        title={projectName}
                        className="max-w-24 shrink-0 truncate rounded-sm bg-muted px-1.5 py-0.5 text-ui-xs text-foreground-subtle"
                      >
                        {projectName}
                      </span>
                    ) : null}
                    {item.isSideChat ? (
                      <span className="shrink-0 rounded-sm bg-tag px-1 text-ui-xs text-foreground">
                        {isZh ? "辅助" : "Side"}
                      </span>
                    ) : null}
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    {isDefault ? (
                      <span className="shrink-0 text-ui-xs text-foreground-subtle">
                        {isZh ? "当前" : "Now"}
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
              data-testid="screen-ink-target-picker-preview"
              style={{ left: bubbleLeft, top: bubbleTop, width: bubbleWidthPx }}
              className="pointer-events-none fixed z-[60] rounded-xl border border-popover-border bg-popover px-3 py-2 text-ui-xs leading-relaxed text-popover-foreground shadow-lg"
            >
              <div className="line-clamp-4 break-words text-foreground-subtle">
                {hoveredItem.sessionId
                  ? hoveredLoading
                    ? isZh
                      ? "正在读取最后一条消息…"
                      : "Loading last message…"
                    : (hoveredPreview ?? (isZh ? "正在读取最后一条消息…" : "Loading last message…"))
                  : isZh
                    ? "当前未发送的新建草稿"
                    : "Current unsent draft"}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function scaleMetrics(scale: number): LabelMetrics {
  return {
    fontSize: DEFAULT_LABEL_METRICS.fontSize * scale,
    lineHeight: DEFAULT_LABEL_METRICS.lineHeight * scale,
    paddingX: DEFAULT_LABEL_METRICS.paddingX * scale,
    paddingY: DEFAULT_LABEL_METRICS.paddingY * scale,
    badgeHeight: DEFAULT_LABEL_METRICS.badgeHeight * scale,
    badgeGap: DEFAULT_LABEL_METRICS.badgeGap * scale,
    maxTextWidth: DEFAULT_LABEL_METRICS.maxTextWidth * scale,
    radius: DEFAULT_LABEL_METRICS.radius * scale,
  };
}

function scaleItemsToPhysical(items: readonly InkItem[], scale: number): InkItem[] {
  return items.map((item) => {
    if (isInkStroke(item)) {
      return {
        ...item,
        size: item.size * scale,
        points: item.points.map((p) => ({ ...p, x: p.x * scale, y: p.y * scale })),
      };
    }
    if (isInkLabel(item)) {
      return {
        ...item,
        x: item.x * scale,
        y: item.y * scale,
        ...(item.maxTextWidth !== undefined ? { maxTextWidth: item.maxTextWidth * scale } : {}),
      };
    }
    return item;
  });
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function ScreenInkOverlayWindowApp(props: {
  initialContext: ScreenInkSessionContext;
  servicesReady: IServiceAccessor | null;
}): JSX.Element {
  const { initialContext } = props;
  const platform = useOptionalPlatform();
  const { intl, locale } = useZCodeIntl();
  const [ctx, setCtx] = useState(initialContext);
  const [chromeHidden, setChromeHidden] = useState(false);
  const [sending, setSending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [externalInstruction, setExternalInstruction] = useState<{
    text: string;
    nonce: number;
  } | null>(null);
  const [voiceCaption, setVoiceCaption] = useState<string | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<ScreenInkTargetSession | null>(
    initialContext.defaultTargetSession ?? null,
  );
  const selectedTargetRef = useRef(selectedTarget);
  selectedTargetRef.current = selectedTarget;
  const widthPersistTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (!platform?.onSettingsChanged) return;
    let active = true;
    const refresh = () => {
      void props.servicesReady?.settingService
        .get()
        .then((settings) => {
          if (!active) return;
          setCtx((current) => ({
            ...current,
            settings: {
              ...current.settings,
              cuaInkAutoClearAfterSend: settings.cuaInkAutoClearAfterSend,
            },
          }));
        })
        .catch(() => undefined);
    };
    const unsubscribe = platform.onSettingsChanged(refresh);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [platform, props.servicesReady]);

  const bridge = getPenOverlayBridge();
  const sessionIdRef = useRef(ctx.sessionId);
  sessionIdRef.current = ctx.sessionId;
  const strokeNotifiedForPressRef = useRef(false);
  const sendingRef = useRef(false);
  const noticeTimerRef = useRef<number | null>(null);

  const showStatusNotice = useCallback((text: string) => {
    setStatusNotice(text);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setStatusNotice(null);
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
      if (widthPersistTimerRef.current !== null) {
        window.clearTimeout(widthPersistTimerRef.current);
        widthPersistTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    document.body.classList.toggle("screen-ink-chrome-hidden", chromeHidden);
    return () => {
      document.body.classList.remove("screen-ink-chrome-hidden");
    };
  }, [chromeHidden]);

  useEffect(() => {
    if (!bridge) return;
    return bridge.onContext((next) => {
      sessionIdRef.current = next.sessionId;
      setCtx(next);
      // 每次重新呼出画笔时，将下拉默认目标同步为本次所见会话。
      setSelectedTarget(next.defaultTargetSession ?? null);
    });
  }, [bridge]);

  const labels = useMemo<ScreenInkCanvasLabelsInput>(
    () => ({
      toolbarAriaLabel: intl.formatMessage({ id: "screenInk.toolbar.aria" }),
      pen: intl.formatMessage({ id: "screenInk.tool.pen" }),
      label: intl.formatMessage({ id: "screenInk.tool.label" }),
      eraser: intl.formatMessage({ id: "screenInk.tool.eraser" }),
      clear: intl.formatMessage({ id: "screenInk.action.clear" }),
      undo: intl.formatMessage({ id: "screenInk.action.undo" }),
      redo: intl.formatMessage({ id: "screenInk.action.redo" }),
      close: intl.formatMessage({ id: "screenInk.action.close" }),
      colors: intl.formatMessage({ id: "screenInk.palette.colors" }),
      widths: intl.formatMessage({ id: "screenInk.palette.widths" }),
      ariaLabel: intl.formatMessage({ id: "screenInk.palette.aria" }),
      inputPlaceholder: intl.formatMessage({ id: "screenInk.label.inputPlaceholder" }),
      deleteLabel: intl.formatMessage({ id: "screenInk.label.delete" }),
      send: intl.formatMessage({ id: "screenInk.action.send" }),
      instructionPlaceholder: intl.formatMessage({
        id: "screenInk.input.instructionPlaceholder",
      }),
    }),
    [intl],
  );

  const handleClose = useCallback(() => {
    void bridge?.requestClose({ sessionId: sessionIdRef.current, reason: "user_close" });
  }, [bridge]);

  const showSentNotice = useCallback(() => {
    if (ctx.settings.cuaInkAutoClearAfterSend !== false) setVoiceCaption(null);
    showStatusNotice(intl.formatMessage({ id: "screenInk.status.sent" }));
  }, [ctx.settings.cuaInkAutoClearAfterSend, intl, showStatusNotice]);

  const submitInkPayload = useCallback(
    async (
      payload: ScreenInkSendPayload,
      deliveryAction: "stage" | "send",
      commandId?: string,
    ): Promise<boolean> => {
      if (!bridge || sendingRef.current) return false;
      sendingRef.current = true;
      setSending(true);
      setErrorMessage(null);
      try {
        // 2026-12-28 方案 1A：干净底图抓取改由 Main 在 capturePrimaryScreen 瞬间短暂开启
        // setContentProtection(true) 排除本窗（及可见小浮屏），Renderer 发送期间不再隐藏工具条和输入栏避免整窗闪烁。
        const shot = await bridge.capturePrimaryScreen(ctx.sessionId);
        if (!shot.ok || !shot.dataBase64) {
          throw new Error(shot.error || "capture_failed");
        }

        const screenDipSize = { width: ctx.screenDip.width, height: ctx.screenDip.height };
        const scale = ctx.screenDip.scaleFactor;
        const img = new Image();
        img.src = `data:image/png;base64,${shot.dataBase64}`;
        await img.decode();
        const { blob, width, height } = await renderScreenInkCompositeBlob({
          baseImage: img,
          screen: ctx.screenPhysical,
          items: scaleItemsToPhysical(payload.document.items, scale),
          metrics: scaleMetrics(scale),
          type: "image/png",
        });
        const dataBase64 = await blobToBase64(blob);

        const structuredAnnotation = buildStructuredAnnotationFromInk({
          document: payload.document,
          screen: screenDipSize,
          legend: payload.legend,
          userInstruction: payload.instruction || undefined,
        });

        const result = await bridge.submitComposite({
          sessionId: ctx.sessionId,
          dataBase64,
          mime: "image/png",
          width,
          height,
          screenDip: screenDipSize,
          target: "current-chat",
          cuaTaskId: null,
          payloadText: payload.payloadText,
          annotationBlock: payload.annotationBlock,
          instruction: payload.instruction,
          source: "alt-d",
          entrySource: "alt-d",
          structuredAnnotation,
          deliveryAction,
          ...(commandId ? { commandId } : {}),
          ...(selectedTargetRef.current ? { targetSession: selectedTargetRef.current } : {}),
        });
        if (!result.ok) {
          setErrorMessage(
            intl.formatMessage(
              { id: "screenInk.error.sendFailed" },
              { error: result.error ?? result.status ?? "" },
            ),
          );
          return false;
        }
        if (deliveryAction === "send") showSentNotice();
        return true;
      } catch (error) {
        logger.warn("[screen-ink] send failed", error);
        setErrorMessage(
          intl.formatMessage(
            { id: "screenInk.error.captureFailed" },
            { error: error instanceof Error ? error.message : String(error) },
          ),
        );
        return false;
      } finally {
        // 原因（2026-12-28）：发送成功后窗口不再销毁，必须在 finally 恢复工具条和输入栏可见。
        setChromeHidden(false);
        sendingRef.current = false;
        setSending(false);
      }
    },
    [
      bridge,
      ctx.screenDip.height,
      ctx.screenDip.scaleFactor,
      ctx.screenDip.width,
      ctx.screenPhysical,
      ctx.sessionId,
      intl,
      showSentNotice,
    ],
  );

  const handleSend = useCallback(
    (payload: ScreenInkSendPayload) => submitInkPayload(payload, "send"),
    [submitInkPayload],
  );

  const handleStage = useCallback(
    async (payload: ScreenInkSendPayload, options: { commandId: string }) => {
      const staged = await submitInkPayload(payload, "stage", options.commandId);
      if (staged) showStatusNotice(intl.formatMessage({ id: "screenInk.status.staged" }));
      return staged;
    },
    [intl, showStatusNotice, submitInkPayload],
  );

  const handleRequestSendStaged = useCallback(async (): Promise<boolean> => {
    if (!bridge?.sendStagedRequest || sendingRef.current) return false;
    sendingRef.current = true;
    setSending(true);
    setErrorMessage(null);
    try {
      const result = await bridge.sendStagedRequest({
        targetSession: selectedTargetRef.current ?? undefined,
      });
      if (!result.ok) throw new Error(result.error ?? result.status);
      showSentNotice();
      return true;
    } catch (error) {
      logger.warn("[screen-ink] staged send failed", error);
      setErrorMessage(
        intl.formatMessage(
          { id: "screenInk.error.sendFailed" },
          { error: error instanceof Error ? error.message : String(error) },
        ),
      );
      return false;
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [bridge, intl, showSentNotice]);

  const screenDipSize = useMemo(
    () => ({ width: ctx.screenDip.width, height: ctx.screenDip.height }),
    [ctx.screenDip.height, ctx.screenDip.width],
  );

  const handleQuickColorsChange = useCallback(
    (colors: string[]) => {
      void props.servicesReady?.settingService
        ?.update({ cuaInkQuickColors: colors })
        .catch(() => undefined);
    },
    [props.servicesReady],
  );

  const handleWidthChange = useCallback(
    (widthPx: number) => {
      if (widthPersistTimerRef.current !== null) {
        window.clearTimeout(widthPersistTimerRef.current);
      }
      widthPersistTimerRef.current = window.setTimeout(() => {
        widthPersistTimerRef.current = null;
        void props.servicesReady?.settingService
          ?.update({ cuaInkBrushWidth: widthPx })
          .catch(() => undefined);
      }, 250);
    },
    [props.servicesReady],
  );

  return (
    <div
      className="relative h-screen w-screen overflow-hidden bg-transparent"
      style={{ background: "transparent" }}
      onPointerDownCapture={(event) => {
        if (event.button !== 0 || strokeNotifiedForPressRef.current) return;
        if (
          event.target instanceof HTMLElement &&
          event.target.closest('button, input, [role="dialog"], [data-ink-chrome="true"]')
        ) {
          return;
        }
        strokeNotifiedForPressRef.current = true;
        bridge?.notifyStroke(sessionIdRef.current);
      }}
      onPointerUpCapture={() => {
        strokeNotifiedForPressRef.current = false;
      }}
      onPointerCancelCapture={() => {
        strokeNotifiedForPressRef.current = false;
      }}
    >
      <ScreenInkCanvas
        screen={screenDipSize}
        entrySource={ctx.entrySource}
        defaultColor={ctx.settings.cuaInkBrushColor}
        quickColors={ctx.settings.cuaInkQuickColors}
        onQuickColorsChange={handleQuickColorsChange}
        defaultWidth={ctx.settings.cuaInkBrushWidth}
        onWidthChange={handleWidthChange}
        legend={ctx.settings.cuaInkLegend}
        autoClearOnSend={ctx.settings.cuaInkAutoClearAfterSend !== false}
        caption={voiceCaption}
        paletteShortcut={ctx.settings.cuaShortcuts?.inkPalette}
        clearShortcut={ctx.settings.cuaShortcuts?.inkClear}
        initialMousePassThrough={ctx.initialMousePassThrough === true}
        openSequence={ctx.openSequence}
        chromeHidden={chromeHidden}
        labels={labels}
        externalInstruction={externalInstruction}
        onSend={handleSend}
        onStage={handleStage}
        onRequestSendStaged={handleRequestSendStaged}
        onAutoClear={() => setVoiceCaption(null)}
        onClose={handleClose}
        footerLeading={
          <ScreenInkTargetPicker
            servicesReady={props.servicesReady}
            value={selectedTarget}
            defaultTarget={ctx.defaultTargetSession ?? null}
            onChange={setSelectedTarget}
            isZh={locale.toLowerCase().startsWith("zh")}
          />
        }
        footerExtra={
          <ScreenInkOverlayVoiceButton
            sessionId={ctx.sessionId}
            disabled={sending}
            autoRecordActive={false}
            onTranscript={(text) => {
              setExternalInstruction((prev) => ({ text, nonce: (prev?.nonce ?? 0) + 1 }));
              setVoiceCaption(text.trim() ? text.trim() : null);
            }}
            onError={(message) => setErrorMessage(message)}
          />
        }
      />
      {!chromeHidden && (errorMessage || sending || statusNotice) ? (
        <div
          className="pointer-events-none absolute bottom-16 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-border bg-popover px-3 py-1.5 text-ui-sm text-popover-foreground shadow-md"
          data-testid="screen-ink-status-banner"
        >
          {sending
            ? intl.formatMessage({ id: "screenInk.status.sending" })
            : (errorMessage ?? statusNotice)}
        </div>
      ) : null}
    </div>
  );
}
