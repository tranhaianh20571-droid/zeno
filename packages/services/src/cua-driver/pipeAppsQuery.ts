// cua-driver pipe 传输的应用与窗口列表、窗口置前查询（从 pipeTransport.ts 拆出以遵守 max-lines 约束）。
import { z } from "zod";
import {
  cuaAppsResultSchema,
  cuaBringToFrontResultSchema,
  type CuaAppInfo,
  type CuaAppWindowInfo,
  type CuaAppsRequest,
  type CuaAppsResult,
  type CuaBringToFrontRequest,
  type CuaBringToFrontResult,
} from "@zcode/shared";

const upstreamAppRowSchema = z.object({
  pid: z.number().int().nonnegative().optional().default(0),
  name: z.string().optional(),
  bundle_id: z.string().nullable().optional(),
  launch_path: z.string().nullable().optional(),
});

const upstreamWindowBoundsSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite(),
  height: z.number().finite(),
});

export const upstreamWindowRowSchema = z.object({
  window_id: z.union([z.number().int(), z.string().min(1)]),
  pid: z.number().int().positive(),
  title: z.string().optional(),
  class_name: z.string().optional(),
  bounds: upstreamWindowBoundsSchema.optional(),
  minimized: z.boolean().optional(),
  is_on_screen: z.boolean().optional(),
  focused: z.boolean().optional(),
  z_index: z.number().int().optional(),
});

export interface UpstreamToolResultLike {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

export interface PipeAppsQueryDeps {
  callTool(name: string, args?: Record<string, unknown>): Promise<UpstreamToolResultLike>;
  doctor(): Promise<CuaAppsResult["doctor"]>;
}

const firstText = (content: UpstreamToolResultLike["content"]): string =>
  content.reduce((acc, p) => (acc || (p.type === "text" ? (p.text ?? "").trim() : "")), "");

const parseWindowIdNum = (id: number | string): number | undefined => {
  const n = typeof id === "number" ? id : Number(id);
  return Number.isInteger(n) ? n : undefined;
};

const toPhysicalRect = (b: z.infer<typeof upstreamWindowBoundsSchema>) => ({
  left: b.x,
  top: b.y,
  right: b.x + b.width,
  bottom: b.y + b.height,
});

export async function queryPipeApps(
  deps: PipeAppsQueryDeps,
  request: CuaAppsRequest,
): Promise<CuaAppsResult> {
  const rawAppsRes = await deps.callTool("list_apps", {});
  if (rawAppsRes.isError === true) {
    return cuaAppsResultSchema.parse({
      ok: false,
      apps: [],
      error: { code: "driver_error", message: firstText(rawAppsRes.content) || "list_apps failed" },
    });
  }
  const appsRows = rawAppsRes.structuredContent?.apps;
  const rawApps = Array.isArray(appsRows) ? appsRows.map((row) => upstreamAppRowSchema.parse(row)) : [];
  const windowsByPid = new Map<number, CuaAppWindowInfo[]>();
  if (request.includeWindows !== false) {
    const res = await deps.callTool("list_windows", { on_screen_only: false });
    if (res.isError === true) throw new Error(firstText(res.content) || "list_windows failed");
    const rows = Array.isArray(res.structuredContent?.windows)
      ? res.structuredContent.windows.map((row) => upstreamWindowRowSchema.parse(row))
      : [];
    for (const win of rows) {
      const mapped: CuaAppWindowInfo = {
        windowId: win.window_id,
        ...(win.title !== undefined ? { title: win.title.slice(0, 1024) } : {}),
        ...(win.class_name !== undefined ? { className: win.class_name.slice(0, 256) } : {}),
        ...(win.bounds ? { bounds: toPhysicalRect(win.bounds) } : {}),
        ...(win.minimized !== undefined ? { minimized: win.minimized } : {}),
        ...(win.is_on_screen !== undefined ? { visible: win.is_on_screen } : {}),
        ...(win.focused !== undefined ? { focused: win.focused } : {}),
        ...(win.z_index !== undefined ? { zIndex: win.z_index } : {}),
      };
      const list = windowsByPid.get(win.pid);
      if (list) list.push(mapped);
      else windowsByPid.set(win.pid, [mapped]);
    }
  }
  const needle = request.query?.trim().toLowerCase();
  const apps: CuaAppInfo[] = [];
  for (const app of rawApps) {
    if (app.pid <= 0) continue; // 上游包含未运行安装项（pid=0），契约要求 pid > 0。
    const appWindows = windowsByPid.get(app.pid) ?? [];
    if (needle) {
      const hay = `${app.name ?? ""} ${app.bundle_id ?? ""} ${app.launch_path ?? ""}`.toLowerCase();
      if (
        !hay.includes(needle) &&
        !appWindows.some((w) => (w.title ?? "").toLowerCase().includes(needle))
      ) {
        continue;
      }
    }
    apps.push({
      ...(app.bundle_id ? { appId: app.bundle_id.slice(0, 256) } : {}),
      pid: app.pid,
      ...(app.name ? { name: app.name.slice(0, 512) } : {}),
      ...(app.launch_path ? { executable: app.launch_path.slice(0, 4096) } : {}),
      windows: appWindows,
    });
  }
  const doctor = request.includeDoctor ? await deps.doctor() : undefined;
  return cuaAppsResultSchema.parse({ ok: true, apps, ...(doctor ? { doctor } : {}) });
}

export async function pipeBringToFront(
  deps: Pick<PipeAppsQueryDeps, "callTool">,
  request: CuaBringToFrontRequest,
): Promise<CuaBringToFrontResult> {
  // 上游 raw tool bring_to_front：恢复最小化并置前目标窗口（多窗口/启动后跟随目标用）。
  const res = await deps.callTool("bring_to_front", {
    pid: request.pid,
    ...(request.windowId !== undefined
      ? { window_id: parseWindowIdNum(request.windowId) ?? request.windowId }
      : {}),
  });
  if (res.isError === true) {
    return cuaBringToFrontResultSchema.parse({
      ok: false,
      error: {
        code: "driver_error",
        message: (firstText(res.content) || "bring_to_front failed").slice(0, 2048),
      },
    });
  }
  return cuaBringToFrontResultSchema.parse({ ok: true });
}
