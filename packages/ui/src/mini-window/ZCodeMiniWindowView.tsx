/**
 * ZCode 后台小浮窗紧凑视图（`ZCodeMiniWindowView`）。
 *
 * 纯展示组合：
 * - 外框 1px 细边框 `border-border` + `bg-background text-foreground`（适配 frame:false 细边框要求）；
 * - 顶部精简栏 / CUA 任务条 / 流式对话区 / 底部精简输入框，全部回调经 props 注入；
 * - 外链优先走注入的 `onOpenExternalUrl`，未注入时回退到 `useOptionalPlatform().openExternal`（绝不直触 window.zcode）。
 */
import { useCallback, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useOptionalPlatform } from "../hooks/usePlatform.js";
import { useOptionalZCodeIntl } from "../i18n/IntlProvider.js";
import { cn } from "../components/lib/utils.js";
import { MiniWindowComposer } from "./MiniWindowComposer.js";
import { MiniWindowConversation } from "./MiniWindowConversation.js";
import { MiniWindowTopBar } from "./MiniWindowTopBar.js";
import { resolveMiniWindowLabels } from "./labels.js";
import {
  MINI_WINDOW_RESIZE_DIRECTIONS,
  MINI_WINDOW_RESIZE_HANDLE_CLASS_NAMES,
  resizeMiniWindowRect,
  type MiniWindowRect,
} from "./resizeMath.js";
import type {
  MiniWindowLabels,
  MiniWindowResizeDirection,
  ZCodeMiniWindowViewProps,
} from "./types.js";

interface ActiveResizeSession {
  readonly pointerId: number;
  readonly direction: MiniWindowResizeDirection;
  readonly startClientX: number;
  readonly startClientY: number;
}

export interface MiniWindowResizeHandlesProps {
  readonly labels: MiniWindowLabels;
  readonly resizeBoundsLimit?: MiniWindowRect;
  readonly onResizeBounds?: ZCodeMiniWindowViewProps["onResizeBounds"];
}

/**
 * 8 方向缩放手柄覆盖层：在 pointerDown 记录当前 window.screenX/Y + outerWidth/Height，
 * 按方向与夹紧边界计算 nextBounds 后回调给宿主（宿主管真实窗口移动/缩放）。
 */
export function MiniWindowResizeHandles({
  labels,
  resizeBoundsLimit,
  onResizeBounds,
}: MiniWindowResizeHandlesProps) {
  const sessionRef = useRef<ActiveResizeSession | null>(null);

  const startResize =
    (direction: MiniWindowResizeDirection) =>
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      sessionRef.current = {
        pointerId: event.pointerId,
        direction,
        startClientX: event.screenX,
        startClientY: event.screenY,
      };
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // jsdom / 不支持指针捕获的环境忽略
      }
    };

  const moveResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = sessionRef.current;
    if (!session || session.pointerId !== event.pointerId || !onResizeBounds) return;
    const startBounds: MiniWindowRect = {
      x: event.screenX - (event.screenX - session.startClientX),
      y: event.screenY - (event.screenY - session.startClientY),
      width: typeof window !== "undefined" ? window.outerWidth : 400,
      height: typeof window !== "undefined" ? window.outerHeight : 560,
    };
    // 起点为拖拽起始坐标，但 x/y 起点需以拖拽开始时的窗口位置为准，这里通过 ref 记录起始窗口位置
    const initialStartRef = startWindowBoundsRef.current;
    const nextBounds = resizeMiniWindowRect(
      initialStartRef ?? startBounds,
      session.direction,
      {
        dx: event.screenX - session.startClientX,
        dy: event.screenY - session.startClientY,
      },
      undefined,
      resizeBoundsLimit,
    );
    onResizeBounds({ direction: session.direction, nextBounds });
  };

  const startWindowBoundsRef = useRef<MiniWindowRect | null>(null);

  const onPointerDownWithSnapshot = (direction: MiniWindowResizeDirection) =>
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      startWindowBoundsRef.current = {
        x: window.screenX,
        y: window.screenY,
        width: window.outerWidth,
        height: window.outerHeight,
      };
      startResize(direction)(event);
    };

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (sessionRef.current?.pointerId !== event.pointerId) return;
    sessionRef.current = null;
    startWindowBoundsRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // 忽略
    }
  };

  if (!onResizeBounds) return null;

  return (
    <>
      {MINI_WINDOW_RESIZE_DIRECTIONS.map((direction) => {
        const layout = MINI_WINDOW_RESIZE_HANDLE_CLASS_NAMES[direction];
        return (
          <div
            key={direction}
            aria-hidden="true"
            data-testid={`mini-window-resize-${direction}`}
            data-resize-direction={direction}
            onPointerDown={onPointerDownWithSnapshot(direction)}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            className={cn("absolute z-20 select-none [app-region:no-drag]", layout.className)}
            style={{ cursor: layout.cursor }}
            title={labels.resizeHandleLabel(direction)}
          />
        );
      })}
    </>
  );
}

export function ZCodeMiniWindowView(props: ZCodeMiniWindowViewProps) {
  const platform = useOptionalPlatform();
  const { locale: providerLocale } = useOptionalZCodeIntl();
  const labels = useMemo(
    () => resolveMiniWindowLabels(props.locale ?? providerLocale, props.labels),
    [props.locale, props.labels, providerLocale],
  );

  const { pinned: pinnedProp, onPinnedChange, onExpandToMain, onOpenExternalUrl } = props;
  const [uncontrolledPinned, setUncontrolledPinned] = useState(pinnedProp ?? true);
  const isControlledPinned = pinnedProp !== undefined;
  const pinned = isControlledPinned ? pinnedProp : uncontrolledPinned;

  const togglePinned = useCallback(() => {
    const next = !pinned;
    if (!isControlledPinned) setUncontrolledPinned(next);
    onPinnedChange?.(next);
  }, [isControlledPinned, onPinnedChange, pinned]);

  const activeSessionId =
    props.activeSessionId !== undefined ? props.activeSessionId : (props.sessions[0]?.id ?? null);

  const handleExpandToMain = useCallback(() => {
    const activeSession = props.sessions.find((item) => item.id === activeSessionId);
    void onExpandToMain?.(
      activeSessionId
        ? {
            sessionId: activeSessionId,
            ...(activeSession?.workspacePath
              ? { workspacePath: activeSession.workspacePath }
              : {}),
            ...(activeSession?.workspaceIdentity
              ? { workspaceIdentity: activeSession.workspaceIdentity }
              : {}),
          }
        : undefined,
    );
  }, [activeSessionId, onExpandToMain, props.sessions]);

  const openExternalUrl = useCallback(
    (url: string) => {
      if (onOpenExternalUrl) {
        onOpenExternalUrl(url);
        return;
      }
      platform?.openExternal(url);
    },
    [platform, onOpenExternalUrl],
  );

  return (
    <div
      data-testid="mini-window-root"
      data-theme={props.theme ?? "system"}
      data-pinned={pinned ? "true" : "false"}
      className={cn(
        "relative flex h-full w-full min-h-60 min-w-80 flex-col overflow-hidden bg-background text-foreground",
        "ring-1 ring-inset ring-border",
      )}
    >
      <MiniWindowResizeHandles
        labels={labels}
        resizeBoundsLimit={props.resizeBoundsLimit}
        onResizeBounds={props.onResizeBounds}
      />

      <MiniWindowTopBar
        sessions={props.sessions}
        activeSessionId={activeSessionId}
        draftProjectName={props.draftProjectName}
        projects={props.projects}
        taskGroups={props.taskGroups}
        sessionViewMode={props.sessionViewMode}
        pinned={pinned}
        labels={labels}
        onSelectSession={props.onSelectSession}
        onSessionViewModeChange={props.onSessionViewModeChange}
        onNewSession={props.onNewSession}
        onAddProjectDirectory={props.onAddProjectDirectory}
        onMoveSessionToProject={props.onMoveSessionToProject}
        onTogglePinned={togglePinned}
        onExpandToMain={handleExpandToMain}
        onDismiss={() => void props.onDismiss()}
      />

      <MiniWindowConversation
        messages={props.messages}
        isStreaming={props.isStreaming}
        workingStartedAt={props.workingStartedAt}
        isConnected={props.isConnected ?? true}
        emptyStateHint={props.emptyStateHint}
        labels={labels}
        onOpenExternalUrl={onOpenExternalUrl || platform ? openExternalUrl : undefined}
        workspacePath={props.workspacePath}
        workspaceIdentity={props.workspaceIdentity}
        sessionId={props.sessionIdForLinks ?? activeSessionId ?? undefined}
        readAttachment={props.readAttachment}
        onDragWindow={props.onDragWindow}
      />

      <MiniWindowComposer
        draft={props.draft}
        taskUsage={props.taskUsage}
        isConnected={props.isConnected ?? true}
        onDraftChange={props.onDraftChange}
        stagedInkSlot={props.stagedInkSlot}
        hasStagedInk={props.hasStagedInk}
        governanceMode={props.governanceMode}
        governanceModeSwitching={props.governanceModeSwitching}
        onToggleGovernanceMode={props.onToggleGovernanceMode}
        isStreaming={props.isStreaming}
        voiceState={props.voiceState}
        voiceEnabled={props.voiceEnabled ?? true}
        modelGroups={props.modelGroups}
        selectedModel={props.selectedModel}
        modelSwitching={props.modelSwitching}
        modelError={props.modelError}
        onSelectModel={props.onSelectModel}
        labels={labels}
        sessionId={activeSessionId}
        onSend={(text) =>
          props.onSend({
            text,
            ...(activeSessionId ? { sessionId: activeSessionId } : {}),
          })
        }
        onStopGeneration={props.onStopGeneration}
        onOpenInk={props.onOpenInk}
        onToggleVoice={props.onToggleVoice}
      />
    </div>
  );
}
