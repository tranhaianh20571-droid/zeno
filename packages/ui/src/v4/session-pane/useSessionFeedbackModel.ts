import { useEffect, useId, useRef } from "react";
import type { ModelSelectionView } from "@zcode/services";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import {
  publishFeedbackSessionModel,
  resolveSessionConfigModelId,
  toFeedbackModelRef,
} from "@/feedback/feedbackSubmitModelContext.js";
import { resolveProviderLabel } from "@/lib/registryProviderView.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import type { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";

export interface UseSessionFeedbackModelOptions {
  sessionId: string | null;
  snapshot: ConversationSnapshot | null;
  draftConfig: ReturnType<typeof useDraftConfigControl>["draftConfig"];
  draftConfigRef: ReturnType<typeof useDraftConfigControl>["draftConfigRef"];
  modelSelectionDisplayView: ModelSelectionView | null | undefined;
  modelSelectionView: ModelSelectionView | null;
  feedbackModelSource: boolean;
  focused: boolean;
  workspacePath: string;
  workspaceIdentity?: string;
}

export function useSessionFeedbackModel({
  sessionId,
  snapshot,
  draftConfig,
  draftConfigRef,
  modelSelectionDisplayView,
  modelSelectionView,
  feedbackModelSource,
  focused,
  workspacePath,
  workspaceIdentity,
}: UseSessionFeedbackModelOptions) {
  // 反馈单的「当前模型」来源。Bug 根因见 feedbackSubmitModelContext.ts：模型选择已不在
  // workspace configOptions 里，只有会话窗格知道会话生效配置（快照 config）和输入框选择。
  const feedbackModelPaneKey = useId();
  const feedbackSessionConfig =
    sessionId !== null && snapshot?.sessionId === sessionId ? snapshot.config : null;
  const feedbackSessionProviderId = feedbackSessionConfig?.provider ?? "";
  const feedbackSessionModelId = feedbackSessionConfig
    ? resolveSessionConfigModelId(feedbackSessionConfig)
    : "";
  const feedbackSessionThought = feedbackSessionConfig?.thought ?? "";
  const feedbackComposerProviderId = draftConfig.modelSelection?.providerId ?? "";
  const feedbackComposerModelId = draftConfig.modelSelection?.modelId ?? "";
  const feedbackComposerThought = draftConfig.modelSelection?.options?.reasoningLevel ?? "";
  const feedbackProviderCatalog = modelSelectionDisplayView ?? null;
  const feedbackSessionProviderName = resolveProviderLabel(
    feedbackSessionProviderId,
    feedbackProviderCatalog,
  );
  const feedbackComposerProviderName = resolveProviderLabel(
    feedbackComposerProviderId,
    feedbackProviderCatalog,
  );
  useEffect(() => {
    publishFeedbackSessionModel(feedbackModelPaneKey, {
      sessionId,
      primary: feedbackModelSource,
      focused,
      sessionModel: toFeedbackModelRef({
        providerId: feedbackSessionProviderId,
        modelId: feedbackSessionModelId,
        reasoningLevel: feedbackSessionThought,
        providerName: feedbackSessionProviderName,
      }),
      composerModel: toFeedbackModelRef({
        providerId: feedbackComposerProviderId,
        modelId: feedbackComposerModelId,
        reasoningLevel: feedbackComposerThought,
        providerName: feedbackComposerProviderName,
      }),
    });
  }, [
    feedbackComposerModelId,
    feedbackComposerProviderId,
    feedbackComposerProviderName,
    feedbackComposerThought,
    feedbackModelPaneKey,
    feedbackModelSource,
    feedbackSessionModelId,
    feedbackSessionProviderId,
    feedbackSessionProviderName,
    feedbackSessionThought,
    focused,
    sessionId,
  ]);
  useEffect(
    () => () => publishFeedbackSessionModel(feedbackModelPaneKey, null),
    [feedbackModelPaneKey],
  );
  const draftModelSelectionRevisionRef = useRef<number | null>(null);
  useEffect(() => {
    if (sessionId !== null) {
      draftModelSelectionRevisionRef.current = null;
      return;
    }
    const revision = modelSelectionView?.revision ?? null;
    const previousRevision = draftModelSelectionRevisionRef.current;
    draftModelSelectionRevisionRef.current = revision;
    if (
      revision === null ||
      previousRevision === null ||
      revision === previousRevision ||
      (draftConfigRef.current.provider && draftConfigRef.current.model)
    ) {
      return;
    }
    // Bug 原因：冷启动时普通 Provider 会先让草稿预热，Account Overlay 随后才进入
    // Selection View。旧预热会话冻结了早期 fallback，即使最新 View 已包含当前账号连接，
    // Renderer 也会永久停在旧模型。未发送且无显式选择的草稿不是执行事实；View 更新时
    // 回收并按最新选择事实重建，已显式选择和正式会话仍保持冻结。
    useZCodeSessionStore.getState().invalidateDraftRuntime(workspacePath, workspaceIdentity);
  }, [draftConfigRef, modelSelectionView?.revision, sessionId, workspaceIdentity, workspacePath]);
}
