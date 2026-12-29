/**
 * 单屏画笔调色板常量（工单 04 §2）：5–6 个高对比色 + 4 档粗细（含半透明荧光笔）。
 * 纯数据与解析函数，不依赖 React 或 DOM。
 */

export type InkColorId = "red" | "yellow" | "blue" | "green" | "white" | "black";

export interface InkColorOption {
  id: InkColorId;
  hex: string;
  /** 写入 `<screen_annotation>` 的中文颜色名（工单 04 模板） */
  chineseName: string;
  /** 调色面板按钮的默认短标签 */
  defaultLabel: string;
}

export const INK_COLORS: readonly InkColorOption[] = [
  { id: "red", hex: "#ff3b30", chineseName: "红色", defaultLabel: "红" },
  { id: "yellow", hex: "#ffd60a", chineseName: "黄色", defaultLabel: "黄" },
  { id: "blue", hex: "#0a84ff", chineseName: "蓝色", defaultLabel: "蓝" },
  { id: "green", hex: "#30d158", chineseName: "绿色", defaultLabel: "绿" },
  { id: "white", hex: "#ffffff", chineseName: "白色", defaultLabel: "白" },
  { id: "black", hex: "#111111", chineseName: "黑色", defaultLabel: "黑" },
];

export const DEFAULT_INK_COLOR_ID: InkColorId = "red";
/** 与 shared CUA_INK_BRUSH_COLOR_DEFAULT 对齐 */
export const DEFAULT_INK_COLOR_HEX = "#ff3b30";
/** 工具栏常驻 4 个快捷色（与 shared CUA_INK_QUICK_COLORS_DEFAULT 对齐）。 */
export const DEFAULT_QUICK_INK_COLORS: readonly string[] = [
  "#ff3b30",
  "#ffd60a",
  "#0a84ff",
  "#30d158",
];

/** 校验并规范化 4 个 `#rrggbb` 快捷色。 */
export function normalizeQuickInkColors(raw?: readonly string[] | null): string[] {
  const result: string[] = [];
  for (let index = 0; index < 4; index += 1) {
    const candidate = raw?.[index]?.trim().toLowerCase();
    result.push(
      candidate && /^#[0-9a-f]{6}$/.test(candidate)
        ? candidate
        : DEFAULT_QUICK_INK_COLORS[index]!,
    );
  }
  return result;
}

export function normalizeHexColor(value: string | null | undefined, fallback = DEFAULT_INK_COLOR_HEX): string {
  const normalized = value?.trim().toLowerCase();
  if (normalized && /^#[0-9a-f]{6}$/.test(normalized)) return normalized;
  if (normalized && isInkColorId(normalized)) return inkColorHex(normalized);
  return fallback;
}

export interface HsvColor {
  /** 色相 0–360 */
  h: number;
  /** 饱和度 0–1 */
  s: number;
  /** 明度 0–1 */
  v: number;
}

export function hsvToHex({ h, s, v }: HsvColor): string {
  const safeH = ((Number.isFinite(h) ? h : 0) % 360 + 360) % 360;
  const safeS = Math.min(1, Math.max(0, Number.isFinite(s) ? s : 1));
  const safeV = Math.min(1, Math.max(0, Number.isFinite(v) ? v : 1));
  const c = safeV * safeS;
  const x = c * (1 - Math.abs(((safeH / 60) % 2) - 1));
  const m = safeV - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (safeH < 60) [r, g, b] = [c, x, 0];
  else if (safeH < 120) [r, g, b] = [x, c, 0];
  else if (safeH < 180) [r, g, b] = [0, c, x];
  else if (safeH < 240) [r, g, b] = [0, x, c];
  else if (safeH < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const toHex = (n: number) =>
    Math.round((n + m) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function hexToHsv(rawHex: string | null | undefined): HsvColor {
  const hex = normalizeHexColor(rawHex);
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max };
}

export const INK_BRUSH_WIDTH_MIN = 1;
export const INK_BRUSH_WIDTH_MAX = 32;

export function clampInkBrushWidthPx(value: number | null | undefined, fallback = 8): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(INK_BRUSH_WIDTH_MAX, Math.max(INK_BRUSH_WIDTH_MIN, Math.round(value)));
}

export function isInkColorId(value: unknown): value is InkColorId {
  return typeof value === "string" && INK_COLORS.some((option) => option.id === value);
}

export function inkColorOption(id: InkColorId): InkColorOption {
  return INK_COLORS.find((option) => option.id === id) ?? INK_COLORS[0]!;
}

export function inkColorHex(id: InkColorId): string {
  return inkColorOption(id).hex;
}

export function inkColorName(id: InkColorId): string {
  return inkColorOption(id).chineseName;
}

/** 接受颜色 id 或 hex（大小写不敏感）；未知值回退红色。 */
export function resolveInkColorId(value: string | null | undefined): InkColorId {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return DEFAULT_INK_COLOR_ID;
  if (isInkColorId(normalized)) return normalized;
  const byHex = INK_COLORS.find((option) => option.hex.toLowerCase() === normalized);
  return byHex?.id ?? DEFAULT_INK_COLOR_ID;
}

/** 根据气泡/笔迹上的 hex 取中文颜色名；未知 hex 回退到 colorId 名称。 */
export function inkColorNameFromHex(hex: string, fallbackId: InkColorId): string {
  const normalized = hex.trim().toLowerCase();
  const byHex = INK_COLORS.find((option) => option.hex.toLowerCase() === normalized);
  return byHex ? byHex.chineseName : inkColorName(fallbackId);
}

export type InkWidthId = "thin" | "medium" | "thick" | "highlighter";

export interface InkWidthOption {
  id: InkWidthId;
  /** perfect-freehand 的 size（屏幕逻辑像素） */
  size: number;
  /** 填充透明度；荧光笔半透明 */
  opacity: number;
  defaultLabel: string;
}

export const INK_WIDTHS: readonly InkWidthOption[] = [
  { id: "thin", size: 4, opacity: 1, defaultLabel: "细" },
  { id: "medium", size: 8, opacity: 1, defaultLabel: "中" },
  { id: "thick", size: 14, opacity: 1, defaultLabel: "粗" },
  { id: "highlighter", size: 28, opacity: 0.35, defaultLabel: "荧光笔" },
];

export const DEFAULT_INK_WIDTH_ID: InkWidthId = "medium";
/** 与 shared CUA_INK_BRUSH_WIDTH_DEFAULT 对齐 */
export const DEFAULT_INK_WIDTH_PX = 4;

export function isInkWidthId(value: unknown): value is InkWidthId {
  return typeof value === "string" && INK_WIDTHS.some((option) => option.id === value);
}

export function inkWidthOption(id: InkWidthId): InkWidthOption {
  return INK_WIDTHS.find((option) => option.id === id) ?? INK_WIDTHS[1]!;
}

/** 把设置里的像素粗细（1–32）映射到最接近的一档预设；非法值回退中号。 */
export function resolveInkWidthId(widthPx: number | null | undefined): InkWidthId {
  if (typeof widthPx !== "number" || !Number.isFinite(widthPx) || widthPx <= 0) {
    return DEFAULT_INK_WIDTH_ID;
  }
  let best = INK_WIDTHS[0]!;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const option of INK_WIDTHS) {
    const distance = Math.abs(option.size - widthPx);
    if (distance < bestDistance) {
      best = option;
      bestDistance = distance;
    }
  }
  return best.id;
}

export function isHighlighterWidth(id: InkWidthId): boolean {
  return id === "highlighter";
}
