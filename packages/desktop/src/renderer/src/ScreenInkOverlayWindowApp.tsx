/* eslint-disable max-lines -- 唯一辅助悬浮窗 renderer 集中维护双层胶囊、同源 V4 会话抽屉、附件暂存与双形态表面命令接线。 */
/**
 * 独立单屏画笔窗口根组件（2026-12-28：与 MiniSkydive 彻底解耦）。
 * 只保留纯粹的屏幕标注 + 语音输入 + 合图发送至当前 ZCode 会话（target: "current-chat"）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  Camera,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  GripVertical,
  Pencil,
  Pin,
  PinOff,
  X,
} from "lucide-react";
import type { JSX } from "react";
import type { IServiceAccessor } from "@zcode/services";
import {
  mergeComposerTextWithScreenInkSegment,
  type ScreenInkSessionContext,
  type ScreenInkTargetSession,
  type ScreenInkSurfaceCommand,
} from "@zcode/shared";
import { useZCodeIntl } from "../../../../ui/src/i18n/IntlProvider.js";
import { useOptionalPlatform } from "../../../../ui/src/hooks/usePlatform.js";
import { Button } from "../../../../ui/src/components/ui/button.js";
import {
  SessionPane,
  type SessionPaneExternalComposer,
  type SessionPaneExternalEditState,
  type SessionPaneExternalRefillRequest,
} from "../../../../ui/src/v4/SessionPane.js";
import { V4ConversationProvider } from "../../../../ui/src/v4/V4ConversationContext.js";
import { CodingPlanUpgradeDialogProvider } from "../../../../ui/src/settings/CodingPlanUpgradeDialogProvider.js";
import { logger } from "../../../../ui/src/logger.js";
import {
  DEFAULT_LABEL_METRICS,
  ScreenInkCanvas,
  ScreenInkAttachmentControls,
  ScreenInkStagedDraftStrip,
  captureScreenInkAttachment,
  createV4ScreenInkDeliveryDeps,
  deliverStagedScreenInkToCurrentChat,
  useScreenInkLocalAttachments,
  useScreenInkStagedDraft,
  useScreenInkVideoUnsupported,
  buildStructuredAnnotationFromInk,
  isInkLabel,
  isInkStroke,
  renderScreenInkCompositeBlob,
  loadScreenInkCompositeBaseImage,
  useScreenInkFrozenFrame,
  type InkItem,
  type LabelMetrics,
  type ScreenInkCanvasLabelsInput,
  type ScreenInkSendPayload,
} from "@zcode/ui/screen-ink";
import {
  blobToBase64,
  buildScreenInkTargetKey,
  getPenOverlayBridge,
  useScreenInkSurfaceEnvelope,
} from "./screenInkOverlayBridge.js";
import { ScreenInkTargetPicker } from "../screen-ink/ScreenInkTargetPicker.js";
import { ScreenInkOverlayVoiceButton } from "./ScreenInkOverlayVoiceButton.js";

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

export function ScreenInkOverlayWindowApp(props: {
  initialContext: ScreenInkSessionContext;
  servicesReady: IServiceAccessor | null;
}): JSX.Element {
  const { initialContext } = props;
  const platform = useOptionalPlatform();
  const { intl, locale } = useZCodeIntl();
  const [ctx, setCtx] = useState(initialContext);
  const [surface, setSurface] = useState(initialContext.surface);
  const [modeSlot, setModeSlot] = useState<HTMLDivElement | null>(null);
  const [modelSlot, setModelSlot] = useState<HTMLDivElement | null>(null);
  const [stopSlot, setStopSlot] = useState<HTMLDivElement | null>(null);
  const externalComposer = useRef<SessionPaneExternalComposer>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const [sending, setSending] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [attachmentPreviewOpen, setAttachmentPreviewOpen] = useState(false);
  const { snapshot, removeItem, clearAll } = useScreenInkStagedDraft();
  const { attachments, addFiles, removeFiles, readFiles } = useScreenInkLocalAttachments();
  const hasVideo = attachments.some((item) => item.mimeType.startsWith("video/"));
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [externalInstruction, setExternalInstruction] = useState<{
    text: string;
    nonce: number;
  } | null>(null);
  const instructionNonceRef = useRef(0);
  const [focusInstructionRequest, setFocusInstructionRequest] = useState(0);
  const instructionTextRef = useRef("");
  const preEditDraftRef = useRef("");
  const [externalEditState, setExternalEditState] =
    useState<SessionPaneExternalEditState | null>(null);
  const externalEditStateRef = useRef<SessionPaneExternalEditState | null>(null);
  const [voiceCaption, setVoiceCaption] = useState<string | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<ScreenInkTargetSession | null>(
    initialContext.defaultTargetSession ?? null,
  );
  const videoUnsupported = useScreenInkVideoUnsupported(
    props.servicesReady,
    selectedTarget,
    hasVideo,
    ctx.openSequence,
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
  const {
    frozenFrame,
    getFrozenFrameSrc,
    getFrozenFrameBlob,
    quickMenuRequest,
    handleFrozenFrameReady,
    handleFreezeChange,
  } = useScreenInkFrozenFrame(bridge);
  const sessionIdRef = useRef(ctx.sessionId);
  sessionIdRef.current = ctx.sessionId;
  const openSequenceRef = useRef(ctx.openSequence);
  const captureInFlightRef = useRef(false);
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

  const pushInstruction = useCallback((text: string, focus = true) => {
    instructionNonceRef.current += 1;
    setExternalInstruction({ text, nonce: instructionNonceRef.current });
    if (focus) setFocusInstructionRequest((value) => value + 1);
  }, []);

  const handleInstructionChange = useCallback((text: string) => {
    instructionTextRef.current = text;
  }, []);

  const handleEditStateChange = useCallback(
    (next: SessionPaneExternalEditState | null) => {
      const previous = externalEditStateRef.current;
      if (next) {
        if (!previous || previous.scopeId !== next.scopeId) {
          // 进入编辑态：保存胶囊原草稿，回填待编辑原文并聚焦输入框。
          if (!previous) preEditDraftRef.current = instructionTextRef.current;
          pushInstruction(next.text);
        } else if (next.focusRequest !== previous.focusRequest) {
          setFocusInstructionRequest((value) => value + 1);
        }
      } else if (previous) {
        preEditDraftRef.current = "";
      }
      externalEditStateRef.current = next;
      setExternalEditState(next);
    },
    [pushInstruction],
  );

  const handleCancelEdit = useCallback(() => {
    const previous = externalEditStateRef.current;
    externalComposer.current?.cancelEdit?.();
    if (!previous) return;
    // 取消编辑：立即释放后端编辑锁并恢复进入编辑前的胶囊草稿。
    const draft = preEditDraftRef.current;
    preEditDraftRef.current = "";
    pushInstruction(draft);
  }, [pushInstruction]);

  const handleExternalRefillText = useCallback(
    (request: SessionPaneExternalRefillRequest) => {
      if (request.source === "recall") preEditDraftRef.current = "";
      pushInstruction(request.text);
    },
    [pushInstruction],
  );

  const handleExternalEditSubmit = useCallback(
    async (text: string): Promise<boolean> => {
      const editState = externalEditStateRef.current;
      const composer = externalComposer.current;
      if (!editState || !composer || sendingRef.current) return false;
      sendingRef.current = true;
      setSending(true);
      setErrorMessage(null);
      try {
        // 编辑态提交统一走 composerEditRouting.handleSendText（内部 commitEdit/editQueueItem），
        // 带回原文附件避免编辑正文时丢失附件；成功由 SessionPane 结算并退出编辑态。
        const result = await composer.submit(text, {
          attachments: [...editState.attachments],
        });
        if (result !== "sent") return false;
        preEditDraftRef.current = "";
        return true;
      } catch (error) {
        logger.warn("[screen-ink] edit submit failed", error);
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
    },
    [intl],
  );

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
    if (!bridge) return;
    return bridge.onContext((next) => {
      sessionIdRef.current = next.sessionId;
      openSequenceRef.current = next.openSequence;
      setCtx(next);
      // Main 已解析记忆目标或有效的主窗回退，不在 renderer 重新推断。
      selectedTargetRef.current = next.defaultTargetSession ?? null;
      setSelectedTarget(selectedTargetRef.current);
    });
  }, [bridge]);

  useEffect(() => bridge?.onSurface(setSurface), [bridge]);

  const surfaceCommand = useCallback(
    (command: ScreenInkSurfaceCommand) => {
      if (openSequenceRef.current !== undefined)
        bridge?.surfaceCommand(command, openSequenceRef.current);
    },
    [bridge],
  );
  useScreenInkSurfaceEnvelope(
    surfaceCommand,
    platform?.setScreenInkMouseChromeRegions,
    ctx.openSequence,
    attachmentPreviewOpen,
    surface?.revision,
  );

  const defaultTarget = ctx.defaultTargetSession;
  useEffect(() => {
    if (!props.servicesReady || !defaultTarget?.sessionId) return;
    let cancelled = false;
    void props.servicesReady.zcodeTaskService
      .getTaskMeta({
        taskId: defaultTarget.sessionId,
        workspacePath: defaultTarget.workspacePath,
        workspaceIdentity: defaultTarget.workspaceIdentity,
      })
      .then((meta) => {
        if (!cancelled && meta === null && selectedTargetRef.current === defaultTarget) {
          surfaceCommand({ kind: "target-missing", target: defaultTarget });
        }
      })
      .catch(() => {
        /* 不可查询不能视作删除 */
      });
    return () => {
      cancelled = true;
    };
  }, [ctx.openSequence, defaultTarget, props.servicesReady, surfaceCommand]);

  const selectTarget = useCallback(
    (target: ScreenInkTargetSession | null) => {
      selectedTargetRef.current = target;
      setSelectedTarget(target);
      setErrorMessage(null);
      if (target && openSequenceRef.current !== undefined)
        bridge?.selectTarget(target, openSequenceRef.current);
    },
    [bridge],
  );

  const promoteTarget = useCallback(
    (sessionId: string) => {
      if (selectedTarget && selectedTargetRef.current === selectedTarget)
        selectTarget({ ...selectedTarget, sessionId });
    },
    [selectTarget, selectedTarget],
  );

  const dragHandlers = (resize: boolean) => ({
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragStart.current = { x: event.screenX, y: event.screenY };
      surfaceCommand({ kind: "drag-start", resize });
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const start = dragStart.current;
      if (start && event.currentTarget.hasPointerCapture(event.pointerId)) {
        surfaceCommand({ kind: "drag", dx: event.screenX - start.x, dy: event.screenY - start.y });
      }
    },
    onLostPointerCapture: () => {
      dragStart.current = null;
      surfaceCommand({ kind: "drag-end" });
    },
  });

  const labels = useMemo<ScreenInkCanvasLabelsInput>(
    () => ({
      toolbarAriaLabel: intl.formatMessage({ id: "screenInk.toolbar.aria" }),
      quickMenu: intl.formatMessage({ id: "screenInk.quickMenu.aria" }),
      mouse: intl.formatMessage({ id: "screenInk.tool.mouse" }),
      freeze: intl.formatMessage({ id: "screenInk.action.freeze" }),
      live: intl.formatMessage({ id: "screenInk.action.live" }),
      detailedPalette: intl.formatMessage({ id: "screenInk.action.detailedPalette" }),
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
      save: intl.formatMessage({ id: "common.save" }),
      stage: intl.formatMessage({ id: "screenInk.action.stage" }),
      sendNow: intl.formatMessage({ id: "screenInk.action.sendNow" }),
      switchToPen: intl.formatMessage({ id: "screenInk.mode.switchToPen" }),
      switchToMouse: intl.formatMessage({ id: "screenInk.mode.switchToMouse" }),
      instructionPlaceholder: intl.formatMessage({
        id: "screenInk.input.instructionPlaceholder",
      }),
    }),
    [intl],
  );

  const handleClose = useCallback(() => {
    void bridge?.requestClose({ sessionId: sessionIdRef.current, reason: "user_close" });
  }, [bridge]);

  const openMainFromOverlay = useCallback(() => {
    surfaceCommand({ kind: "open-main" });
  }, [surfaceCommand]);

  const handleOpenBrowserUrl = useCallback(
    (url: string) => {
      platform?.openExternal?.(url);
    },
    [platform],
  );

  const handleOpenFileLink = useCallback(
    (target: { path: string }) => {
      if (!platform) return;
      // 走公开平台能力：优先用系统默认应用打开本地文件，缺失时回退文件管理器打开。
      const result = platform.openExternalFile
        ? platform.openExternalFile(target.path)
        : platform.openInFileManager(target.path);
      void result.catch((error) => logger.warn("[screen-ink] open file link failed", error));
    },
    [platform],
  );

  const showSentNotice = useCallback(() => {
    if (ctx.settings.cuaInkAutoClearAfterSend !== false) setVoiceCaption(null);
    showStatusNotice(intl.formatMessage({ id: "screenInk.status.sent" }));
  }, [ctx.settings.cuaInkAutoClearAfterSend, intl, showStatusNotice]);

  const submitInkPayload = useCallback(
    async (payload: ScreenInkSendPayload, commandId: string): Promise<boolean> => {
      const isTextOnly = payload.kind === "text";
      if (!bridge || sendingRef.current) return false;
      if (!isTextOnly && !payload.document.items.length) return false;
      if (isTextOnly && !payload.instruction.trim()) return false;
      const sequence = openSequenceRef.current;
      const target = selectedTargetRef.current;
      sendingRef.current = true;
      setSending(true);
      setErrorMessage(null);
      try {
        const screenDipSize = { width: ctx.screenDip.width, height: ctx.screenDip.height };
        let dataBase64 = "";
        let mime: "image/png" | "image/jpeg" = "image/png";
        let width = 0;
        let height = 0;
        let structuredAnnotation: ReturnType<typeof buildStructuredAnnotationFromInk> | undefined;
        if (!isTextOnly) {
          const img = await loadScreenInkCompositeBaseImage(getFrozenFrameSrc(), () =>
            bridge.capturePrimaryScreen(ctx.sessionId),
          );
          const scale = ctx.screenDip.scaleFactor;
          const composite = await renderScreenInkCompositeBlob({
            baseImage: img,
            screen: ctx.screenPhysical,
            items: scaleItemsToPhysical(payload.document.items, scale),
            metrics: scaleMetrics(scale),
            type: "image/png",
          });
          dataBase64 = await blobToBase64(composite.blob);
          width = composite.width;
          height = composite.height;
          structuredAnnotation = buildStructuredAnnotationFromInk({
            document: payload.document,
            screen: screenDipSize,
            legend: payload.legend,
            userInstruction: payload.instruction || undefined,
          });
        }

        if (openSequenceRef.current !== sequence) return false;
        const result = await bridge.submitComposite({
          kind: isTextOnly ? "text" : "annotation",
          sessionId: ctx.sessionId,
          dataBase64,
          mime,
          width,
          height,
          screenDip: screenDipSize,
          target: "current-chat",
          cuaTaskId: null,
          payloadText: payload.payloadText,
          annotationBlock: isTextOnly ? "" : payload.annotationBlock,
          instruction: payload.instruction,
          source: ctx.entrySource,
          entrySource: ctx.entrySource,
          structuredAnnotation,
          deliveryAction: "stage",
          commandId,
          ...(target ? { targetSession: target } : {}),
        });
        if (openSequenceRef.current !== sequence) return false;
        if (!result.ok) {
          setErrorMessage(
            intl.formatMessage(
              { id: "screenInk.error.sendFailed" },
              { error: result.error ?? result.status ?? "" },
            ),
          );
          return false;
        }
        showStatusNotice(intl.formatMessage({ id: "screenInk.status.staged" }));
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
        sendingRef.current = false;
        setSending(false);
      }
    },
    [
      bridge,
      ctx.entrySource,
      ctx.screenDip.height,
      ctx.screenDip.scaleFactor,
      ctx.screenDip.width,
      ctx.screenPhysical,
      ctx.sessionId,
      getFrozenFrameSrc,
      intl,
      showStatusNotice,
    ],
  );

  const handleStage = useCallback(
    (payload: ScreenInkSendPayload, { commandId }: { commandId: string }) =>
      submitInkPayload(payload, commandId),
    [submitInkPayload],
  );

  const handleCapture = useCallback(async () => {
    if (!bridge || captureInFlightRef.current) return;
    captureInFlightRef.current = true;
    setCapturing(true);
    setErrorMessage(null);
    const sequence = openSequenceRef.current;
    const sessionId = sessionIdRef.current;
    try {
      const file = await captureScreenInkAttachment(getFrozenFrameBlob(), () =>
        bridge.capturePrimaryScreen(sessionId, true),
      );
      if (openSequenceRef.current === sequence) addFiles([file]);
    } catch (error) {
      if (openSequenceRef.current === sequence) {
        setErrorMessage(
          intl.formatMessage(
            { id: "screenInk.error.captureFailed" },
            {
              error: error instanceof Error ? error.message : String(error),
            },
          ),
        );
      }
    } finally {
      captureInFlightRef.current = false;
      setCapturing(false);
    }
  }, [addFiles, bridge, getFrozenFrameBlob, intl]);

  const handleRequestSendStaged = useCallback(
    async (text: string): Promise<boolean> => {
      if (sendingRef.current) return false;
      const files = readFiles();
      const target = selectedTargetRef.current;
      const sequence = openSequenceRef.current;
      sendingRef.current = true;
      setErrorMessage(null);
      try {
        // 暂存 ACK 与广播渲染的顺序不可假定：双击必须读取 Main 的当前快照。
        const draft = (await platform?.getScreenInkStagedDraft?.()) ?? snapshot;
        if (!text.trim() && !draft.entries.length && !files.length) return false;
        const agent = props.servicesReady?.zcodeAgentService;
        if (openSequenceRef.current !== sequence) return false;
        if (!agent || !target) throw new Error("no_target_session");
        setSending(true);
        const composer = externalComposer.current;
        if (!composer || selectedTargetRef.current !== target)
          throw new Error("session_unavailable");
        const deps = {
          ...createV4ScreenInkDeliveryDeps(agent),
          createSession: composer.prepareSession,
          sendText: async (
            input: Parameters<ReturnType<typeof createV4ScreenInkDeliveryDeps>["sendText"]>[0],
          ) => {
            if (selectedTargetRef.current !== target || openSequenceRef.current !== sequence)
              return false;
            return (
              (await composer.submit(input.text, { attachments: input.attachments })) === "sent"
            );
          },
        };
        const result = await deliverStagedScreenInkToCurrentChat(
          {
            snapshot: draft,
            files,
            text: mergeComposerTextWithScreenInkSegment({
              currentText: text,
              previousSegment: "",
              nextSegment: draft.formattedText,
            }),
            entrySource: ctx.entrySource,
          },
          { ...target, activeSessionId: target.sessionId },
          deps,
        );
        if (!result.ok) throw new Error(result.error ?? "send_text_rejected");
        removeFiles(files.map((file) => file.id));
        if (result.sentStageIds?.length)
          await clearAll(result.sentStageIds).catch((error) => {
            logger.warn("[screen-ink] clear sent draft failed", error);
          });
        if (openSequenceRef.current !== sequence) return false;
        showSentNotice();
        return true;
      } catch (error) {
        logger.warn("[screen-ink] staged send failed", error);
        setErrorMessage(
          intl.formatMessage(
            { id: "screenInk.error.sendFailed" },
            {
              error: error instanceof Error ? error.message : String(error),
            },
          ),
        );
        return false;
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
    },
    [
      clearAll,
      ctx.entrySource,
      intl,
      platform,
      props.servicesReady,
      readFiles,
      removeFiles,
      showSentNotice,
      snapshot,
    ],
  );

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

  const drawerVisible = !!surface?.expanded && !surface.drawing;
  const drawerLabel = intl.formatMessage({
    id: drawerVisible ? "screenInk.drawer.collapse" : "screenInk.drawer.expand",
  });
  const pinLabel = intl.formatMessage({
    id: surface?.pinned ? "screenInk.drawer.unpin" : "screenInk.drawer.pin",
  });
  const openMainLabel = intl.formatMessage({ id: "screenInk.drawer.openMain" });
  const captureLabel = intl.formatMessage({ id: "screenInk.action.captureScreen" });
  const externalEdit = useMemo(
    () =>
      externalEditState
        ? {
            active: true,
            onSubmit: handleExternalEditSubmit,
            onCancel: handleCancelEdit,
          }
        : null,
    [externalEditState, handleCancelEdit, handleExternalEditSubmit],
  );
  const editBanner = externalEditState ? (
    <div
      role="status"
      data-testid="screen-ink-edit-banner"
      data-ink-chrome="true"
      data-edit-target-kind={externalEditState.kind}
      className="pointer-events-auto mb-1 flex max-w-full min-w-0 items-center gap-2 rounded-lg border border-popover-border bg-popover px-3 py-1 text-ui-sm text-popover-foreground shadow-md"
    >
      <Pencil className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">
        {intl.formatMessage({
          id: externalEditState.invalidReason
            ? `chat.composerEdit.invalid.${externalEditState.invalidReason}`
            : externalEditState.kind === "queueItem"
              ? "chat.composerEdit.editingQueueItem"
              : "chat.composerEdit.editingUserQuery",
        })}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="screen-ink-edit-cancel"
        onClick={handleCancelEdit}
      >
        {intl.formatMessage({ id: "common.cancel" })}
      </Button>
    </div>
  ) : null;
  const status =
    editBanner || errorMessage || sending || statusNotice ? (
      <>
        {editBanner}
        {errorMessage || sending || statusNotice ? (
          <div
            role={errorMessage ? "alert" : "status"}
            className="mb-1 max-w-full break-words rounded-lg border border-popover-border bg-popover px-3 py-1 text-ui-sm text-popover-foreground"
            data-testid="screen-ink-status-banner"
          >
            {sending
              ? intl.formatMessage({ id: "screenInk.status.sending" })
              : (errorMessage ?? statusNotice)}
          </div>
        ) : null}
      </>
    ) : null;
  return (
    <div
      className="relative h-screen w-screen overflow-hidden bg-transparent text-foreground"
      style={{ background: "transparent" }}
      onPointerDownCapture={(event) => {
        if (event.button !== 0 || strokeNotifiedForPressRef.current) return;
        if (
          event.target instanceof Element &&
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
        frozenFrame={frozenFrame}
        onFrozenFrameReady={handleFrozenFrameReady}
        onFreezeChange={handleFreezeChange}
        quickMenuRequest={quickMenuRequest}
        subscribeMouseMode={bridge?.onMouseModeChanged}
        subscribeStepTool={bridge?.onStepTool}
        openSequence={ctx.openSequence}
        labels={labels}
        externalInstruction={externalInstruction}
        onInstructionChange={handleInstructionChange}
        focusInstructionRequest={focusInstructionRequest}
        externalEdit={externalEdit}
        onStage={handleStage}
        onRequestSendStaged={handleRequestSendStaged}
        hasExternalContent={snapshot.entries.length > 0 || attachments.length > 0}
        onAutoClear={() => setVoiceCaption(null)}
        onClose={handleClose}
        footerLeading={
          <ScreenInkTargetPicker
            servicesReady={props.servicesReady}
            value={selectedTarget}
            defaultTarget={ctx.defaultTargetSession ?? null}
            onChange={selectTarget}
            isZh={locale.toLowerCase().startsWith("zh")}
          />
        }
        onAddFiles={addFiles}
        attachmentPreviewOpen={attachmentPreviewOpen}
        footerAttachments={
          <ScreenInkStagedDraftStrip
            snapshot={snapshot}
            attachments={attachments}
            onRemove={removeItem}
            onRemoveAttachment={(id) => removeFiles([id])}
            onPreviewOpenChange={setAttachmentPreviewOpen}
            videoUnsupported={videoUnsupported}
            isZh={locale.toLowerCase().startsWith("zh")}
          />
        }
        footerExtra={
          <>
            <Button
              type="button"
              variant="ghost"
              size="icon-lg"
              className="size-8 shrink-0 rounded-lg"
              title={captureLabel}
              aria-label={captureLabel}
              disabled={capturing}
              onClick={() => void handleCapture()}
            >
              <Camera className="size-4" aria-hidden="true" />
            </Button>
            <ScreenInkOverlayVoiceButton
              sessionId={ctx.sessionId}
              disabled={sending}
              autoRecordActive={false}
              onTranscript={(text) => {
                pushInstruction(text, false);
                setVoiceCaption(text.trim() ? text.trim() : null);
              }}
              onError={(message) => setErrorMessage(message)}
            />
          </>
        }
        unifiedFooter={
          surface && {
            frame: surface.capsule,
            dragHandle: (
              <span
                {...dragHandlers(false)}
                data-testid="screen-ink-instruction-drag"
                className="grid size-6 shrink-0 touch-none cursor-grab place-items-center text-foreground-subtle active:cursor-grabbing"
                aria-hidden="true"
              >
                <GripVertical className="size-4" />
              </span>
            ),
            status,
            stop: <div className="contents" data-ink-stop ref={setStopSlot} />,
            controlLeading: (
              <>
                <ScreenInkAttachmentControls onAddFiles={addFiles} />
                <div className="min-w-0" ref={setModeSlot} />
              </>
            ),
            controlTrailing: (
              <>
                <div
                  className="group/toolbar flex min-w-0 items-center gap-1 [&_.composer-model-trigger]:max-w-32"
                  ref={setModelSlot}
                />
                {/* 展开/收起按钮在画笔态与鼠标态始终显示；画笔态点击即解冻并一步展开抽屉。 */}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-md"
                  className="size-7 shrink-0 rounded-lg"
                  title={drawerLabel}
                  aria-label={drawerLabel}
                  aria-expanded={drawerVisible}
                  onClick={() => surfaceCommand({ kind: "toggle-drawer" })}
                >
                  {drawerVisible ? (
                    <ChevronDown className="size-4" />
                  ) : (
                    <ChevronUp className="size-4" />
                  )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-md"
                  className="size-7 shrink-0 rounded-lg"
                  aria-label={labels.close}
                  title={labels.close}
                  onClick={handleClose}
                >
                  <X className="size-4" />
                </Button>
              </>
            ),
            drawer: (
              <div
                data-ink-drawer="true"
                className="overflow-clip"
                style={{
                  height: drawerVisible ? surface.drawerHeight + 6 : 0,
                  opacity: drawerVisible ? 1 : 0,
                }}
              >
                <section
                  data-ink-chrome={drawerVisible || undefined}
                  inert={!drawerVisible}
                  aria-hidden={!drawerVisible}
                  className="relative flex min-w-0 flex-col rounded-xl border border-popover-border bg-background text-foreground shadow-2xl"
                  style={{ height: surface.drawerHeight }}
                >
                  <div
                    className="absolute inset-x-4 top-0 z-10 h-2 touch-none cursor-ns-resize"
                    {...dragHandlers(true)}
                  />
                  <div
                    className="absolute inset-y-4 right-0 z-10 w-2 touch-none cursor-ew-resize"
                    {...dragHandlers(true)}
                  />
                  <div
                    className="absolute top-0 right-0 z-10 size-4 touch-none cursor-nesw-resize"
                    {...dragHandlers(true)}
                  />
                  <header className="flex h-8 shrink-0 items-center justify-end gap-1 px-3">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-md"
                      className="size-7 rounded-lg"
                      aria-label={openMainLabel}
                      title={openMainLabel}
                      onClick={() => surfaceCommand({ kind: "open-main" })}
                    >
                      <ExternalLink className="size-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-md"
                      className="size-7 rounded-lg"
                      aria-pressed={surface.pinned}
                      aria-label={pinLabel}
                      title={pinLabel}
                      onClick={() => surfaceCommand({ kind: "toggle-pin" })}
                    >
                      {surface.pinned ? <Pin className="size-4" /> : <PinOff className="size-4" />}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-md"
                      className="size-7 rounded-lg"
                      aria-label={drawerLabel}
                      title={drawerLabel}
                      onClick={() => {
                        // 抽屉顶栏 × 仅收起上方抽屉，下方胶囊保持常驻；下方胶囊 × 才关闭整个悬浮条。
                        if (drawerVisible) surfaceCommand({ kind: "toggle-drawer" });
                      }}
                    >
                      <X className="size-4" />
                    </Button>
                  </header>
                  <div className="min-h-0 min-w-0 flex-1">
                    {props.servicesReady && selectedTarget && (
                      <V4ConversationProvider
                        workspacePath={selectedTarget.workspacePath}
                        workspaceIdentity={selectedTarget.workspaceIdentity}
                        sessionId={selectedTarget.sessionId}
                      >
                        <CodingPlanUpgradeDialogProvider>
                          <SessionPane
                            key={buildScreenInkTargetKey({ ...selectedTarget, sessionId: null })}
                            paneId="screen-ink"
                            sessionId={selectedTarget.sessionId}
                            workspacePath={selectedTarget.workspacePath}
                            workspaceIdentity={selectedTarget.workspaceIdentity}
                            isDesktop
                            focused={drawerVisible}
                            telemetryVisible={drawerVisible}
                            onSessionCreated={promoteTarget}
                            onOpenBrowserUrl={handleOpenBrowserUrl}
                            onOpenFileLink={handleOpenFileLink}
                            onOpenCodeViewer={openMainFromOverlay}
                            onOpenSubagentSession={openMainFromOverlay}
                            onOpenSubagentDirectory={openMainFromOverlay}
                            onOpenWorkflowRun={openMainFromOverlay}
                            onOpenWorkflowRunDirectory={openMainFromOverlay}
                            onOpenWorkflowArtifact={openMainFromOverlay}
                            onOpenWorkflowActorSession={openMainFromOverlay}
                            onOpenWorkflowWorkspace={openMainFromOverlay}
                            onOpenPlanDetail={openMainFromOverlay}
                            onOpenBackgroundBash={openMainFromOverlay}
                            onOpenAttachmentPreview={openMainFromOverlay}
                            onOpenSelectionSideChat={openMainFromOverlay}
                            onOpenAutomationsMain={openMainFromOverlay}
                            externalComposer={{
                              commands: externalComposer,
                              mode: modeSlot,
                              model: modelSlot,
                              stop: stopSlot,
                              onConfigError: setErrorMessage,
                              onEditStateChange: handleEditStateChange,
                              onRefillText: handleExternalRefillText,
                            }}
                          />
                        </CodingPlanUpgradeDialogProvider>
                      </V4ConversationProvider>
                    )}
                  </div>
                </section>
              </div>
            ),
          }
        }
      />
      {!surface ? status : null}
    </div>
  );
}
