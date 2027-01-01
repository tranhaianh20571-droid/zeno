/**
 * 主窗口画笔结果投递桥（工单 04 Track F）。
 *
 * - `ScreenInkResultBridge`：监听 `IPlatformService.onScreenInkResult`；收到 `current-chat`
 *   结果后在主窗口上下文内把合图上传为 `zcode-artifact://` 附件，走标准 V4 多模态 `sendText`
 *   （草稿态先 `createSession` 并选中），随后按后台/快捷键入口调 `revealMiniWindowForBackgroundReply`。
 *   纯提问路径 0 调用 `cuaDriverService` / `cuaBrainService` / `cuaSteerService`。
 * - 主窗口不再渲染旧的「正在操作 `<App>` + 画笔纠偏」右下角浮条（`ScreenInkCorrectionBar` 已移除）：
 *   用户要求纠偏入口不只存在于 ZCode 窗口内，改为画笔底部反馈胶囊右侧的「画笔纠偏」按钮，
 *   ZCode 在后台时同样可用。
 */
import { useEffect } from "react";
import type { JSX } from "react";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { ensureAgentV4ConnectionHandshake } from "../v4/agentV4ConnectionHandshake.js";
import { createCommandEnvelope } from "../v4/commandFactory.js";
import { uploadComposerAttachment } from "../v4/composer/attachmentUpload.js";
import { uploadAttachmentTransaction } from "../v4/attachmentUploadTransaction.js";
import {
  deliverScreenInkToCurrentChat,
  deliverStagedScreenInkToCurrentChat,
  type ScreenInkDeliveryDeps,
} from "./delivery.js";
import {
  SCREEN_INK_SUBMIT_STAGED_EVENT,
  getDisplayedMainScreenInkTarget,
  readActiveScreenInkComposerText,
} from "./ScreenInkStagedDraftStrip.js";
import type { ScreenInkSendStagedDraftEvent, ScreenInkTargetSession } from "@zcode/shared";

/** 主窗与小浮屏共用的 V4 画笔投递依赖工厂（单路径上传 zcode-artifact:// 并发送 sendText）。 */
export function createV4ScreenInkDeliveryDeps(
  agent: {
    sendConversationCommandV4: (...args: any[]) => Promise<{
      status: string;
      reasonCode?: string | null;
      result?: { type?: string; sessionId?: string } | null;
    }>;
  },
  extra?: Pick<ScreenInkDeliveryDeps, "setActiveSession" | "revealMiniWindowForBackgroundReply">,
): ScreenInkDeliveryDeps {
  let handshakePromise: ReturnType<typeof ensureAgentV4ConnectionHandshake> | null = null;
  const ensureHandshake = () => {
    if (!handshakePromise) {
      handshakePromise = ensureAgentV4ConnectionHandshake(
        agent as unknown as Parameters<typeof ensureAgentV4ConnectionHandshake>[0],
      ).catch((error) => {
        handshakePromise = null;
        throw error;
      });
    }
    return handshakePromise;
  };
  return {
    async createSession(target) {
      await ensureHandshake();
      const workspaceId = target.workspaceIdentity?.trim() || target.workspacePath;
      const ack = await agent.sendConversationCommandV4({
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        envelope: createCommandEnvelope({
          type: "createSession",
          sessionId: null,
          payload: { workspaceId },
        }),
      });
      if (
        ack.status !== "accepted" ||
        ack.result?.type !== "createSession" ||
        !ack.result.sessionId
      ) {
        logger.warn("[screen-ink] createSession rejected", {
          status: ack.status,
          reasonCode: ack.reasonCode ?? null,
        });
        return null;
      }
      return ack.result.sessionId;
    },
    async uploadComposite(input) {
      await ensureHandshake();
      const result = await uploadAttachmentTransaction(
        agent as unknown as Parameters<typeof uploadAttachmentTransaction>[0],
        {
          workspacePath: input.workspacePath,
          ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        },
        {
          sessionId: input.sessionId,
          fileName: input.fileName ?? "screen-annotation.png",
          mime: input.mime,
          dataBase64: input.dataBase64,
        },
      );
      return { ref: result.ref, bytes: Math.floor((input.dataBase64.length * 3) / 4) };
    },
    async uploadAttachment(input) {
      await ensureHandshake();
      const scope = {
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      };
      return uploadComposerAttachment(
        (params, options) =>
          uploadAttachmentTransaction(
            agent as unknown as Parameters<typeof uploadAttachmentTransaction>[0],
            scope,
            params,
            options,
          ),
        input.sessionId,
        input.attachment,
      );
    },
    async sendText(input) {
      await ensureHandshake();
      const ack = await agent.sendConversationCommandV4({
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        envelope: createCommandEnvelope({
          type: "sendText",
          sessionId: input.sessionId,
          payload: {
            text: input.text,
            attachments: input.attachments ?? (input.attachment ? [input.attachment] : []),
            ...(input.planEnabled !== undefined ? { planEnabled: input.planEnabled } : {}),
          },
        }),
      });
      return ack.status === "accepted" || ack.status === "noop";
    },
    ...(extra?.setActiveSession ? { setActiveSession: extra.setActiveSession } : {}),
    ...(extra?.revealMiniWindowForBackgroundReply
      ? { revealMiniWindowForBackgroundReply: extra.revealMiniWindowForBackgroundReply }
      : {}),
  };
}

function resolveCurrentWorkspaceContext(
  tabApi: ReturnType<typeof useTabStoreApi>,
): { workspacePath: string; workspaceIdentity?: string; activeSessionId: string | null } | null {
  const tabState = tabApi.getState();
  const activeTab = tabState.tabs.find((tab) => tab.id === tabState.activeTabId);
  const workspacePath =
    (activeTab && isWorkspaceTab(activeTab) ? activeTab.workspacePath : null) ??
    tabState.activeWorkspacePath;
  if (!workspacePath) return null;
  const workspaceIdentity =
    (activeTab && isWorkspaceTab(activeTab) ? activeTab.workspaceIdentity : undefined) ??
    tabState.activeWorkspaceIdentity ??
    undefined;
  const activeSessionId = useZCodeSessionStore
    .getState()
    .getWorkspaceState(workspacePath, workspaceIdentity ?? undefined).activeTaskId;
  return { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), activeSessionId };
}

export function ScreenInkResultBridge(): null {
  const platform = usePlatform();
  const services = useServices();
  const tabApi = useTabStoreApi();
  const { intl } = useZCodeIntl();

  useEffect(() => {
    if (!platform.onScreenInkResult) return;
    const agent = services.zcodeAgentService;
    const deps = createV4ScreenInkDeliveryDeps(
      agent as unknown as Parameters<typeof createV4ScreenInkDeliveryDeps>[0],
      {
        setActiveSession(target) {
          useZCodeSessionStore
            .getState()
            .setActiveTaskId(target.workspacePath, target.sessionId, target.workspaceIdentity);
        },
        revealMiniWindowForBackgroundReply(options) {
          return (
            platform.revealMiniWindowForBackgroundReply?.(options) ??
            Promise.resolve({ revealed: false })
          );
        },
      },
    );

    const unsubscribe = platform.onScreenInkResult((event) => {
      if (event.kind !== "send" || event.target !== "current-chat") return;
      // 原因：此前忽略 event.targetSession 只取主窗当前活跃工作区，导致显式指定目标会话或辅助会话时误投。
      const explicitTarget: ScreenInkTargetSession | null | undefined =
        event.targetSession ?? getDisplayedMainScreenInkTarget();
      const target = explicitTarget
        ? {
            workspacePath: explicitTarget.workspacePath,
            ...(explicitTarget.workspaceIdentity
              ? { workspaceIdentity: explicitTarget.workspaceIdentity }
              : {}),
            activeSessionId: explicitTarget.sessionId,
          }
        : resolveCurrentWorkspaceContext(tabApi);
      if (!target) {
        logger.warn("[screen-ink] no active workspace to receive current-chat ink payload");
        return;
      }
      void deliverScreenInkToCurrentChat(event, target, deps)
        .then((result) => {
          if (result.ok) {
            logger.info("[screen-ink] delivered current-chat payload", {
              sessionId: result.sessionId,
              artifactRef: result.artifactRef,
            });
            return;
          }
          logger.warn("[screen-ink] current-chat delivery failed", {
            error: result.error,
          });
          toast(
            intl.formatMessage({ id: "screenInk.error.sendFailed" }, { error: result.error ?? "" }),
            { variant: "warning" },
          );
        })
        .catch((error: unknown) => {
          logger.warn("[screen-ink] current-chat delivery threw", error);
          toast(
            intl.formatMessage(
              { id: "screenInk.error.sendFailed" },
              { error: error instanceof Error ? error.message : String(error) },
            ),
            { variant: "warning" },
          );
        });
    });
    const unsubscribeStaged = platform.onScreenInkSendStagedDraft?.((event) => {
      // 优先路由给匹配显式 targetSession 或当前所见即所得会话的 ConversationComposer
      // （准确掌握草稿态与辅助会话，避免误发到过期的 zcodeSessionStore.activeTaskId）。
      if (typeof window !== "undefined") {
        const detail: { event: ScreenInkSendStagedDraftEvent; handled: boolean } = {
          event,
          handled: false,
        };
        window.dispatchEvent(new CustomEvent(SCREEN_INK_SUBMIT_STAGED_EVENT, { detail }));
        if (detail.handled) return;
      }
      const explicitTarget: ScreenInkTargetSession | null | undefined =
        event.targetSession ?? event.snapshot.targetSession ?? getDisplayedMainScreenInkTarget();
      const target = explicitTarget
        ? {
            workspacePath: explicitTarget.workspacePath,
            ...(explicitTarget.workspaceIdentity
              ? { workspaceIdentity: explicitTarget.workspaceIdentity }
              : {}),
            activeSessionId: explicitTarget.sessionId,
          }
        : resolveCurrentWorkspaceContext(tabApi);
      if (!target) {
        logger.warn("[screen-ink] no active workspace to receive staged ink payload");
        return;
      }
      const composerText = readActiveScreenInkComposerText();
      const textToSend =
        composerText && composerText.trim() ? composerText : event.snapshot.formattedText;
      void deliverStagedScreenInkToCurrentChat(
        {
          snapshot: event.snapshot,
          text: textToSend,
          entrySource: event.entrySource,
        },
        target,
        deps,
      )
        .then(async (result) => {
          if (result.ok) {
            if (result.sentStageIds && result.sentStageIds.length > 0) {
              await platform
                .clearScreenInkStagedDraft?.(result.sentStageIds)
                .catch(() => undefined);
            }
            logger.info("[screen-ink] delivered staged current-chat payload", {
              sessionId: result.sessionId,
              count: result.artifactRefs?.length ?? 0,
            });
            return;
          }
          logger.warn("[screen-ink] staged current-chat delivery failed", {
            error: result.error,
          });
          toast(
            intl.formatMessage({ id: "screenInk.error.sendFailed" }, { error: result.error ?? "" }),
            { variant: "warning" },
          );
        })
        .catch((error: unknown) => {
          logger.warn("[screen-ink] staged current-chat delivery threw", error);
          toast(
            intl.formatMessage(
              { id: "screenInk.error.sendFailed" },
              { error: error instanceof Error ? error.message : String(error) },
            ),
            { variant: "warning" },
          );
        });
    });

    return () => {
      unsubscribe();
      unsubscribeStaged?.();
    };
  }, [intl, platform, services.zcodeAgentService, tabApi]);

  return null;
}

export function ScreenInkRootBridgeHost(): JSX.Element {
  return <ScreenInkResultBridge />;
}
