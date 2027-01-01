import { useCallback, useEffect, useRef, useState } from "react";
import type { ScreenInkFreezeCommand, ScreenInkFreezeEvent } from "@zcode/shared";

interface ScreenInkFreezeTransport {
  freezeCommand(command: ScreenInkFreezeCommand): Promise<void>;
  onFreezeChanged(callback: (event: ScreenInkFreezeEvent) => void): () => void;
}

/** 持有画布当前显示的 Object URL；Main 只保留定格身份及未投递的数据。 */
export function useScreenInkFrozenFrame(bridge: ScreenInkFreezeTransport | null) {
  const [frozenFrame, setFrozenFrame] = useState<{ id: number; src: string } | null>(null);
  const frozenFrameRef = useRef<(NonNullable<typeof frozenFrame> & { blob: Blob }) | null>(null);
  const [quickMenuRequest, setQuickMenuRequest] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!bridge) return;
    const release = () => {
      if (frozenFrameRef.current) URL.revokeObjectURL(frozenFrameRef.current.src);
      frozenFrameRef.current = null;
    };
    const unsubscribe = bridge.onFreezeChanged((event) => {
      if (event.kind === "menu") {
        setQuickMenuRequest({ x: event.x, y: event.y });
        return;
      }
      release();
      if (event.kind === "clear") {
        setQuickMenuRequest(null);
        setFrozenFrame(null);
        return;
      }
      try {
        const bytes = Uint8Array.from(atob(event.dataBase64), (byte) => byte.charCodeAt(0));
        const blob = new Blob([bytes], { type: "image/png" });
        const src = URL.createObjectURL(blob);
        frozenFrameRef.current = { id: event.id, src, blob };
        setFrozenFrame({ id: event.id, src });
      } catch {
        setFrozenFrame(null);
        void bridge
          .freezeCommand({ kind: "painted", id: event.id, ok: false })
          .catch(() => undefined);
      }
    });
    // 启动的 getContext 只代表 Host 接线就绪；画布订阅后才允许 Main 投递在途 frame。
    void bridge.freezeCommand({ kind: "ready" }).catch(() => undefined);
    return () => {
      unsubscribe();
      release();
    };
  }, [bridge]);

  const handleFrozenFrameReady = useCallback(
    (id: number, ok: boolean) => {
      if (frozenFrameRef.current?.id !== id) return;
      void bridge?.freezeCommand({ kind: "painted", id, ok }).catch(() => undefined);
    },
    [bridge],
  );

  const handleFreezeChange = useCallback(
    (freeze: boolean) => {
      void bridge?.freezeCommand({ kind: freeze ? "freeze" : "live" }).catch(() => undefined);
    },
    [bridge],
  );

  const getFrozenFrameSrc = useCallback(() => frozenFrameRef.current?.src, []);
  const getFrozenFrameBlob = useCallback(() => frozenFrameRef.current?.blob, []);
  return {
    frozenFrame,
    getFrozenFrameSrc,
    getFrozenFrameBlob,
    quickMenuRequest,
    handleFrozenFrameReady,
    handleFreezeChange,
  };
}
