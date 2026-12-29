// App-frame surface D1–D8：弹层归属/装饰窗过滤/预乘 alpha 按 z 序合成（限根边界）/frame 绑定与投前重验。
import type { CuaPhysicalRect } from "@zcode/shared";
import { intersectPhysicalRects, normalizePhysicalRect, physicalRectSize } from "./dip.js";

/** 装饰窗类名/标题：不进入 app-frame 合成。 */
export const CUA_DECORATION_WINDOW_CLASSES = [
  "SysShadow",
  "Ghost",
  "tooltips_class32",
  "MSCTFIME UI",
  "IME",
  "CicMarshalWnd",
] as const;

export type CuaSurfaceKind =
  | "root"
  | "owned_popup"
  | "menu_popup"
  | "independent_dialog"
  | "candidate"
  | "decoration"
  | "rejected";

export interface CuaWindowSurfaceDescriptor {
  readonly hwnd: number;
  readonly rootHwnd: number;
  readonly pid: number;
  readonly executable?: string;
  readonly className?: string;
  readonly title?: string;
  readonly bounds: CuaPhysicalRect;
  readonly visible: boolean;
  readonly minimized?: boolean;
  readonly ownerHwnd?: number;
  readonly rootOwnerHwnd?: number;
  readonly isMenu?: boolean;
  readonly isPopup?: boolean;
  readonly isDialog?: boolean;
  readonly hasUiaPeer?: boolean;
  readonly uiaChainRootHwnd?: number;
  readonly operationAssociated?: boolean;
  /** 数值越大越靠上（z 序）。 */
  readonly zIndex?: number;
}

export interface CuaAppFrameSurfaceInput {
  readonly root: CuaWindowSurfaceDescriptor;
  readonly windows: readonly CuaWindowSurfaceDescriptor[];
}

export interface CuaAppFrameSurfaceLayer {
  readonly hwnd: number;
  readonly kind: "root" | "owned_popup" | "menu_popup";
  readonly bounds: CuaPhysicalRect;
  readonly zIndex: number;
}

export interface CuaAppFrameCaptureSurface {
  readonly source: "wgc_root" | "wgc_popup";
  readonly hwnd: number;
  readonly className?: string;
  readonly reason: "root" | "owned_popup" | "menu_popup";
}

export interface CuaAppFrameSurfaceSynthesis {
  readonly rootHwnd: number;
  readonly layers: readonly CuaAppFrameSurfaceLayer[];
  readonly captureSurfaces: readonly CuaAppFrameCaptureSurface[];
  readonly candidates: readonly CuaWindowSurfaceDescriptor[];
  readonly independentDialogs: readonly CuaWindowSurfaceDescriptor[];
  readonly decorations: readonly CuaWindowSurfaceDescriptor[];
  readonly rejected: readonly CuaWindowSurfaceDescriptor[];
  /** 合成只限根窗口边界。 */
  readonly compositeBounds: CuaPhysicalRect;
}

function matchesDecorationName(value: string | undefined): boolean {
  if (!value) return false;
  return CUA_DECORATION_WINDOW_CLASSES.some(
    (decoration) => value === decoration || value.startsWith(`${decoration}#`),
  );
}

/** D3：装饰窗过滤（SysShadow/Ghost/tooltips_class32 等）。 */
export function isDecorationWindow(window: CuaWindowSurfaceDescriptor): boolean {
  if (matchesDecorationName(window.className)) return true;
  if (window.title && (window.title === "Ghost" || window.title.startsWith("SysShadow"))) return true;
  return false;
}

/**
 * D2/D4/D5：弹层归属判定。
 * - 装饰窗 → decoration；
 * - 跨 PID 模态/文件面板 → independent_dialog（独立观察，不并入根帧）；
 * - owner 链/根 owner 指向根窗 → owned_popup；
 * - 菜单态（isMenu 或 #32768）且同 PID 同 exe → menu_popup；
 * - UIA 链根匹配或操作关联候选 → owned_popup；
 * - 同 exe 未证明归属 → candidate（仅列清单，不合成）。
 */
export function resolvePopupOwnership(
  root: CuaWindowSurfaceDescriptor,
  candidate: CuaWindowSurfaceDescriptor,
): CuaSurfaceKind {
  if (candidate.hwnd === root.hwnd) return "root";
  if (isDecorationWindow(candidate)) return "decoration";
  if (candidate.pid !== root.pid) {
    return candidate.isDialog || candidate.isMenu ? "independent_dialog" : "rejected";
  }
  if (candidate.ownerHwnd === root.hwnd || candidate.rootOwnerHwnd === root.hwnd) {
    return "owned_popup";
  }
  if (
    (candidate.isMenu === true || candidate.className === "#32768") &&
    (root.executable === undefined ||
      candidate.executable === undefined ||
      candidate.executable === root.executable)
  ) {
    return "menu_popup";
  }
  if (candidate.uiaChainRootHwnd === root.hwnd) return "owned_popup";
  if (candidate.operationAssociated === true) return "owned_popup";
  const sameExe =
    root.executable !== undefined &&
    candidate.executable !== undefined &&
    candidate.executable.toLowerCase() === root.executable.toLowerCase();
  if (sameExe) return "candidate";
  return "rejected";
}

/**
 * D1–D8 合成：根 WGC（不开 IncludeSecondaryWindows）+ 已证明弹层各自独立 WGC，
 * 按实际 z 序合成（限根边界）；capture_surfaces 记录真实来源；候选/独立对话框只列清单。
 */
export function synthesizeAppFrameSurface(
  input: CuaAppFrameSurfaceInput,
): CuaAppFrameSurfaceSynthesis {
  const { root } = input;
  const compositeBounds = normalizePhysicalRect(root.bounds);
  const layers: CuaAppFrameSurfaceLayer[] = [
    {
      hwnd: root.hwnd,
      kind: "root",
      bounds: compositeBounds,
      zIndex: root.zIndex ?? 0,
    },
  ];
  const captureSurfaces: CuaAppFrameCaptureSurface[] = [
    { source: "wgc_root", hwnd: root.hwnd, reason: "root" },
  ];
  const candidates: CuaWindowSurfaceDescriptor[] = [];
  const independentDialogs: CuaWindowSurfaceDescriptor[] = [];
  const decorations: CuaWindowSurfaceDescriptor[] = [];
  const rejected: CuaWindowSurfaceDescriptor[] = [];

  for (const window of input.windows) {
    if (window.hwnd === root.hwnd) continue;
    const kind = resolvePopupOwnership(root, window);
    switch (kind) {
      case "decoration":
        decorations.push(window);
        break;
      case "independent_dialog":
        independentDialogs.push(window);
        break;
      case "candidate":
        candidates.push(window);
        break;
      case "owned_popup":
      case "menu_popup":
        if (window.minimized === true || window.visible === false) {
          rejected.push(window);
          break;
        }
        layers.push({
          hwnd: window.hwnd,
          kind,
          bounds: normalizePhysicalRect(window.bounds),
          zIndex: window.zIndex ?? 0,
        });
        captureSurfaces.push({
          source: "wgc_popup",
          hwnd: window.hwnd,
          ...(window.className ? { className: window.className } : {}),
          reason: kind,
        });
        break;
      case "root":
      case "rejected":
        rejected.push(window);
        break;
    }
  }
  // 按实际 z 序从低到高排序；同 z 时根窗在后（根作为底）。
  layers.sort((a, b) => {
    if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex;
    if (a.kind === "root") return -1;
    if (b.kind === "root") return 1;
    return a.hwnd - b.hwnd;
  });
  return {
    rootHwnd: root.hwnd,
    layers,
    captureSurfaces,
    candidates,
    independentDialogs,
    decorations,
    rejected,
    compositeBounds,
  };
}

export interface CuaSurfaceLayerBitmap {
  readonly hwnd: number;
  /** 层在根物理坐标系中的左上角偏移。 */
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
  /** 预乘 alpha RGBA，长度 = width * height * 4。 */
  readonly pixels: Uint8ClampedArray;
}

export interface CuaCompositedBitmap {
  readonly width: number;
  readonly height: number;
  /** 预乘 alpha RGBA。 */
  readonly pixels: Uint8ClampedArray;
}

/** 单像素预乘 alpha 的 source-over 混合（dst 在下，src 在上）。 */
export function blendPremultipliedPixel(
  dst: [number, number, number, number],
  src: [number, number, number, number],
): [number, number, number, number] {
  const srcAlpha = src[3] / 255;
  const dstAlpha = dst[3] / 255;
  const outAlpha = srcAlpha + dstAlpha * (1 - srcAlpha);
  if (outAlpha <= 0) return [0, 0, 0, 0];
  const blend = (s: number, d: number) =>
    Math.round((s * srcAlpha + d * dstAlpha * (1 - srcAlpha)) / outAlpha);
  return [
    blend(src[0], dst[0]),
    blend(src[1], dst[1]),
    blend(src[2], dst[2]),
    Math.round(outAlpha * 255),
  ];
}

/**
 * D5：预乘 alpha 按给定 z 序（从底到顶）合成，限根边界。
 * 超出根边界的弹层像素被裁剪，不扩展到根外。
 */
export function compositePremultipliedLayers(
  rootBounds: CuaPhysicalRect,
  layers: readonly CuaSurfaceLayerBitmap[],
): CuaCompositedBitmap {
  const { width, height } = physicalRectSize(rootBounds);
  const pixels = new Uint8ClampedArray(Math.max(0, width * height * 4));
  for (const layer of layers) {
    const layerWidth = Math.max(0, layer.width);
    const layerHeight = Math.max(0, layer.height);
    if (layerWidth === 0 || layerHeight === 0) continue;
    if (layer.pixels.length < layerWidth * layerHeight * 4) continue;
    for (let y = 0; y < layerHeight; y += 1) {
      const destY = layer.offsetY + y;
      if (destY < 0 || destY >= height) continue;
      for (let x = 0; x < layerWidth; x += 1) {
        const destX = layer.offsetX + x;
        if (destX < 0 || destX >= width) continue;
        const srcIndex = (y * layerWidth + x) * 4;
        const destIndex = (destY * width + destX) * 4;
        const src: [number, number, number, number] = [
          layer.pixels[srcIndex]!,
          layer.pixels[srcIndex + 1]!,
          layer.pixels[srcIndex + 2]!,
          layer.pixels[srcIndex + 3]!,
        ];
        if (src[3] === 0) continue;
        const dst: [number, number, number, number] = [
          pixels[destIndex]!,
          pixels[destIndex + 1]!,
          pixels[destIndex + 2]!,
          pixels[destIndex + 3]!,
        ];
        const out = blendPremultipliedPixel(dst, src);
        pixels[destIndex] = out[0];
        pixels[destIndex + 1] = out[1];
        pixels[destIndex + 2] = out[2];
        pixels[destIndex + 3] = out[3];
      }
    }
  }
  return { width, height, pixels };
}

/** 计算弹层位图在根坐标中的裁剪后有效区域。 */
export function clipLayerToRootBounds(
  rootBounds: CuaPhysicalRect,
  layerBounds: CuaPhysicalRect,
): CuaPhysicalRect | null {
  return intersectPhysicalRects(normalizePhysicalRect(rootBounds), normalizePhysicalRect(layerBounds));
}

// ============================================================================
// frame_id 内部绑定与投前重验
// ============================================================================

export interface CuaFrameBinding {
  readonly frameId: string;
  readonly pid: number;
  readonly windowId: number | string;
  readonly generation: number;
  readonly dpiScale: number;
  readonly physicalBounds: CuaPhysicalRect;
  readonly virtualDesktopOrigin: { readonly x: number; readonly y: number };
}

export interface CuaFrameRevalidationInput {
  readonly current: CuaFrameBinding | undefined;
  readonly generation: number;
  readonly windowRefAlive: boolean;
  readonly relationshipValid: boolean;
  readonly physicalBounds: CuaPhysicalRect;
  readonly dpiScale: number;
}

export function createFrameBinding(input: Omit<CuaFrameBinding, "frameId"> & { frameId?: string }): CuaFrameBinding {
  return {
    frameId:
      input.frameId ??
      `frame_${input.pid}_${String(input.windowId)}_g${input.generation}_${Math.round(input.dpiScale * 100)}`,
    pid: input.pid,
    windowId: input.windowId,
    generation: input.generation,
    dpiScale: input.dpiScale,
    physicalBounds: normalizePhysicalRect(input.physicalBounds),
    virtualDesktopOrigin: input.virtualDesktopOrigin,
  };
}

function rectsEqual(a: CuaPhysicalRect, b: CuaPhysicalRect): boolean {
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
}

/**
 * 投前重验：代际 + 引用存活 + 关系有效 + bounds 未变 + DPI 未变，全部通过才允许继续投递。
 * 任何一项变化都要求重新捕获（frame_id 失效），避免用过期坐标输入。
 */
export function revalidateFrameBinding(input: CuaFrameRevalidationInput): {
  readonly ok: boolean;
  readonly reason?: "missing_frame" | "generation_changed" | "window_ref_lost" | "relationship_changed" | "bounds_changed" | "dpi_changed";
} {
  if (!input.current) return { ok: false, reason: "missing_frame" };
  if (input.current.generation !== input.generation) {
    return { ok: false, reason: "generation_changed" };
  }
  if (!input.windowRefAlive) return { ok: false, reason: "window_ref_lost" };
  if (!input.relationshipValid) return { ok: false, reason: "relationship_changed" };
  if (!rectsEqual(input.current.physicalBounds, normalizePhysicalRect(input.physicalBounds))) {
    return { ok: false, reason: "bounds_changed" };
  }
  if (input.current.dpiScale !== input.dpiScale) return { ok: false, reason: "dpi_changed" };
  return { ok: true };
}
