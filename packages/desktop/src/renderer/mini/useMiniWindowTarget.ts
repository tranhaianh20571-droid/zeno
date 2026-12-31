import { useEffect, useRef, useState } from "react";
import type { IServiceAccessor } from "@zcode/services";
import type { IPlatformService } from "@zcode/shared";
import type { MiniWindowSessionOption } from "../../../../ui/src/mini-window/types.js";
import { logger } from "../../../../ui/src/logger.js";
import {
  loadMiniWindowInitialState,
  resolveMiniWindowTarget,
  type MiniWindowTarget,
} from "./miniAttachmentReader.js";

export function useMiniWindowTarget({
  initialSessionId,
  initialWorkspacePath,
  initialWorkspaceIdentity,
  platform,
  settingService,
  setPinned,
  setGovernanceMode,
}: {
  initialSessionId?: string;
  initialWorkspacePath?: string;
  initialWorkspaceIdentity?: string;
  platform: IPlatformService;
  settingService: IServiceAccessor["settingService"];
  setPinned: (pinned: boolean) => void;
  setGovernanceMode: (mode: "native" | "intent") => void;
}) {
  const [selection, setSelection] = useState<MiniWindowTarget | null | undefined>(() => {
    if (!initialSessionId) return undefined;
    return {
      kind: "session",
      session: {
        id: initialSessionId,
        title: initialSessionId,
        ...(initialWorkspacePath ? { workspacePath: initialWorkspacePath } : {}),
        ...(initialWorkspaceIdentity ? { workspaceIdentity: initialWorkspaceIdentity } : {}),
      },
    };
  });
  // 先订阅重开事件，再读取冷启动目标；较旧的初始回包不能覆盖已经收到的新一轮显示目标。
  const targetSyncEpochRef = useRef(0);
  useEffect(() => {
    let cancelled = false;
    const epoch = targetSyncEpochRef.current;
    const off = platform.onMiniWindowTargetSync?.((target) => {
      targetSyncEpochRef.current += 1;
      setSelection(resolveMiniWindowTarget(target));
    });
    const loaded = loadMiniWindowInitialState({
      settingService,
      getInitialTarget: initialSessionId
        ? undefined
        : () => platform.getMiniWindowInitialTarget?.() ?? Promise.resolve(null),
    });
    void loaded.target
      .catch(() => null)
      .then((target) => {
        if (cancelled || epoch !== targetSyncEpochRef.current) return;
        setSelection((current) => (current === undefined ? target : current));
      });
    void loaded.settings
      .then((settings) => {
        if (!settings || cancelled) return;
        setPinned(settings.cuaMiniWindowGeometry?.pinned ?? true);
        if (
          settings.defaultGovernanceMode === "intent" ||
          settings.defaultGovernanceMode === "native"
        ) {
          setGovernanceMode(settings.defaultGovernanceMode);
        }
      })
      .catch((error: unknown) =>
        logger.warn("[mini-window] failed to read initial settings", error),
      );
    return () => {
      cancelled = true;
      off?.();
    };
  }, [initialSessionId, platform, setGovernanceMode, setPinned, settingService]);

  return { selection, setSelection };
}

export function isSameMiniSessionOption(
  left: MiniWindowSessionOption,
  right: MiniWindowSessionOption,
): boolean {
  return (
    left.id === right.id &&
    left.title === right.title &&
    (left.projectId ?? null) === (right.projectId ?? null) &&
    (left.groupId ?? null) === (right.groupId ?? null) &&
    left.unreadAt === right.unreadAt &&
    left.workspacePath === right.workspacePath &&
    left.workspaceIdentity === right.workspaceIdentity &&
    left.updatedAt === right.updatedAt
  );
}

export function reconcileMiniWindowSelection(
  current: MiniWindowTarget | null | undefined,
  loaded: readonly MiniWindowSessionOption[],
  previouslyListed: readonly MiniWindowSessionOption[],
  pendingCreatedIds: ReadonlySet<string>,
): MiniWindowTarget | null | undefined {
  // undefined = 首次同步未完成；草稿与尚未进入索引的显式目标不能被列表首项抢占。
  if (current?.kind !== "session") return current;
  const { session } = current;
  const refreshed = loaded.find((item) => item.id === session.id);
  if (refreshed)
    return isSameMiniSessionOption(session, refreshed)
      ? current
      : { kind: "session", session: refreshed };
  if (pendingCreatedIds.has(session.id) || !previouslyListed.some((item) => item.id === session.id))
    return current;
  // 已被索引过的会话从权威列表移除才走删除回退，不能对同步来的新目标做同样推断。
  return loaded[0] ? { kind: "session", session: loaded[0] } : null;
}
