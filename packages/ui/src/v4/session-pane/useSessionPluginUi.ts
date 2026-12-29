import { useCallback, useEffect, useLayoutEffect } from "react";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { useExtensionWorkbenchPane } from "@/extension-slots/index.js";
import { registerPluginUiPaneSession, useOpenPluginUi } from "@/plugin-ui/index.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import type { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import type { useDraftSessionPrewarm } from "@/v4/composer/useDraftSessionPrewarm.js";
import { V4_PRIMARY_PANE_ID } from "@/v4/paneLayoutStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";

export interface UseSessionPluginUiOptions {
  paneId: string;
  sessionId: string | null;
  effectiveSessionId: string | null;
  rootSessionId?: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  readOnly: boolean;
  selectionSideChat: boolean;
  focused: boolean;
  lease: SessionLease | null;
  snapshot: ConversationSnapshot | null;
  prewarmBinding: ReturnType<typeof useDraftSessionPrewarm>["binding"];
  draftConfig: ReturnType<typeof useDraftConfigControl>["draftConfig"];
  draftRuntimeInvalidationVersion: number;
  observeDraftPermissionGrant: ReturnType<
    typeof useDraftConfigControl
  >["observeDraftPermissionGrant"];
  attachmentPut: ReturnType<typeof useV4Conversation>["attachmentPut"];
}

export function useSessionPluginUi({
  paneId,
  sessionId,
  effectiveSessionId,
  rootSessionId,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  readOnly,
  selectionSideChat,
  focused,
  lease,
  snapshot,
  prewarmBinding,
  draftConfig,
  draftRuntimeInvalidationVersion,
  observeDraftPermissionGrant,
  attachmentPut,
}: UseSessionPluginUiOptions) {
  const pluginUiRuntimeReady = Boolean(
    effectiveSessionId &&
      lease?.sessionId === effectiveSessionId &&
      snapshot?.sessionId === effectiveSessionId &&
      (!snapshot.runtimeInitialization || snapshot.runtimeInitialization.status === "ready"),
  );
  useEffect(() => {
    if (sessionId === null && effectiveSessionId && pluginUiRuntimeReady && snapshot) {
      observeDraftPermissionGrant(effectiveSessionId, snapshot.config);
    }
  }, [
    sessionId,
    effectiveSessionId,
    pluginUiRuntimeReady,
    snapshot?.config,
    observeDraftPermissionGrant,
  ]);
  useLayoutEffect(() => {
    if (!effectiveSessionId || !pluginUiRuntimeReady || readOnly) return;
    return registerPluginUiPaneSession(
      paneId,
      sessionId,
      {
        workspacePath,
        workspaceIdentity,
        remoteSessionId: remoteSessionId ?? undefined,
        sessionId: effectiveSessionId,
      },
      sessionId === null ? prewarmBinding?.retain : undefined,
    );
  }, [
    paneId,
    sessionId,
    effectiveSessionId,
    pluginUiRuntimeReady,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    readOnly,
    prewarmBinding,
  ]);
  // 扩展的屏幕会话报告（docs/plugins/extension-host.md §3.4、§9）：只报本机工作区的主对话窗格，
  // 观察视图与辅助对话不报。草稿多带所选模型：它只在 Renderer，Window Host 用它做 context 预演。
  useExtensionWorkbenchPane(
    effectiveSessionId &&
      !readOnly &&
      !selectionSideChat &&
      !rootSessionId &&
      !remoteSessionId &&
      !(workspaceIdentity && isRemoteWorkspaceIdentity(workspaceIdentity))
      ? {
          paneId,
          sessionId: effectiveSessionId,
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          isDraft: sessionId === null,
          focused,
          ...(sessionId === null && draftConfig.modelSelection
            ? { draftModel: draftConfig.modelSelection }
            : {}),
        }
      : null,
  );
  const openPluginUi = useOpenPluginUi();
  const pluginUiOpenRequest = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).pluginUiOpenRequest,
  );
  useEffect(() => {
    if (
      !pluginUiOpenRequest ||
      paneId !== V4_PRIMARY_PANE_ID ||
      !focused ||
      sessionId !== null ||
      readOnly
    )
      return;
    const store = useZCodeSessionStore.getState();
    // 请求归属原草稿代际；StrictMode 重放与配置变化不能让旧请求打开新会话。
    if (
      store.getWorkspaceState(workspacePath, workspaceIdentity).pluginUiOpenRequest !==
      pluginUiOpenRequest
    )
      return;
    if (pluginUiOpenRequest.invalidationVersion !== draftRuntimeInvalidationVersion) {
      store.clearPluginUiOpenRequest(
        workspacePath,
        pluginUiOpenRequest.requestId,
        workspaceIdentity,
      );
      return;
    }
    if (!pluginUiRuntimeReady || !effectiveSessionId || !openPluginUi) return;
    store.clearPluginUiOpenRequest(workspacePath, pluginUiOpenRequest.requestId, workspaceIdentity);
    const {
      requestId: _requestId,
      invalidationVersion: _version,
      ...request
    } = pluginUiOpenRequest;
    openPluginUi({ ...request, parentSessionId: effectiveSessionId });
  }, [
    pluginUiOpenRequest,
    paneId,
    focused,
    sessionId,
    readOnly,
    workspacePath,
    workspaceIdentity,
    draftRuntimeInvalidationVersion,
    pluginUiRuntimeReady,
    effectiveSessionId,
    openPluginUi,
  ]);
  // 插件图片与草稿附件共用有效 session，首发提升不迁移附件。
  const pluginUiUploadAttachment = useCallback(
    async (input: { fileName: string; mime: string; dataBase64: string }) => {
      if (!effectiveSessionId) throw new Error("Plugin UI attachments need an open session");
      const { ref } = await attachmentPut({ sessionId: effectiveSessionId, ...input });
      const padding = input.dataBase64.endsWith("==") ? 2 : input.dataBase64.endsWith("=") ? 1 : 0;
      return {
        ref,
        fileName: input.fileName,
        mime: input.mime,
        bytes: Math.floor((input.dataBase64.length * 3) / 4) - padding,
      };
    },
    [attachmentPut, effectiveSessionId],
  );

  return { pluginUiRuntimeReady, pluginUiUploadAttachment };
}
