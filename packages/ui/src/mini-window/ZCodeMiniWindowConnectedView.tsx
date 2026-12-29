/**
 * 小浮窗连接容器（可选使用，需在 `ServiceProvider` 与 `PlatformProvider` 下挂载）。
 *
 * 设计边界：
 * - 会话列表 / 流式消息仍由调用方（Track H 读取同一 Host 投影）通过 props 传入，
 *   本组件不新建第二份会话 Store；
 * - 置顶 / 在主窗口展开 / 收回 / 外链打开默认走 `usePlatform()` 的 `IPlatformService`
 *   （Track H 给 `IPlatformService` 增加 `setMiniWindowPinned` / `expandMiniWindowToMain` /
 *   `hideMiniWindow` 后即可被窄接口自动发现），绝不直触 `window.zcode`。
 */
import { useCallback, useState } from "react";
import type { ExpandMiniWindowToMainOptions } from "@zcode/shared";
import { usePlatform } from "../hooks/usePlatform.js";
import { ZCodeMiniWindowView } from "./ZCodeMiniWindowView.js";
import type { ZCodeMiniWindowViewProps } from "./types.js";

export interface MiniWindowPlatformBridgeExtensions {
  setMiniWindowPinned?: (pinned: boolean) => void | Promise<void>;
  expandMiniWindowToMain?: (input?: ExpandMiniWindowToMainOptions) => void | Promise<void>;
  hideMiniWindow?: () => void | Promise<void>;
  toggleMiniWindow?: () => void | Promise<void>;
}

export interface ZCodeMiniWindowConnectedViewProps
  extends Omit<ZCodeMiniWindowViewProps, "onDismiss"> {
  readonly onDismiss?: () => void | Promise<void>;
}

export function ZCodeMiniWindowConnectedView({
  pinned: pinnedProp,
  onPinnedChange,
  onExpandToMain,
  onDismiss,
  ...viewProps
}: ZCodeMiniWindowConnectedViewProps) {
  const platform = usePlatform();
  const bridge = platform as typeof platform & MiniWindowPlatformBridgeExtensions;

  const [fallbackPinned, setFallbackPinned] = useState(pinnedProp ?? true);
  const resolvedPinned = pinnedProp ?? fallbackPinned;

  const handlePinnedChange = useCallback(
    (next: boolean) => {
      if (onPinnedChange) {
        onPinnedChange(next);
        return;
      }
      if (bridge.setMiniWindowPinned) {
        void bridge.setMiniWindowPinned(next);
        return;
      }
      setFallbackPinned(next);
    },
    [bridge, onPinnedChange],
  );

  const handleExpandToMain = useCallback(
    (input?: ExpandMiniWindowToMainOptions) => {
      if (onExpandToMain) return onExpandToMain(input);
      if (bridge.expandMiniWindowToMain) return bridge.expandMiniWindowToMain(input);
      return undefined;
    },
    [bridge, onExpandToMain],
  );

  const handleDismiss = useCallback(async () => {
    if (onDismiss) {
      await onDismiss();
      return;
    }
    if (bridge.hideMiniWindow) {
      await bridge.hideMiniWindow();
    } else if (bridge.toggleMiniWindow) {
      await bridge.toggleMiniWindow();
    }
  }, [bridge, onDismiss]);

  return (
    <ZCodeMiniWindowView
      {...viewProps}
      pinned={resolvedPinned}
      onPinnedChange={handlePinnedChange}
      onExpandToMain={handleExpandToMain}
      onDismiss={handleDismiss}
    />
  );
}
