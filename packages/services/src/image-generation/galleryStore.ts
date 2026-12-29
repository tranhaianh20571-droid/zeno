import { mkdirSync } from "node:fs";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  IMAGE_GENERATION_GALLERY_DIR_NAME,
  type ImageClearProjectParams,
  type ImageDeleteResult,
  type ImageGalleryItem,
  type ImageGalleryListResult,
  type ImageGalleryQuery,
  type ImageGalleryStats,
  type ImageReadVariant,
} from "@zcode/shared";
import { formatToExtension } from "./imageFormat.js";

interface GalleryRow {
  id: string;
  session_id: string;
  workspace_key: string;
  workspace_path: string;
  project_id: string | null;
  tool_call_id: string | null;
  label: string | null;
  prompt: string;
  revised_prompt: string | null;
  model: string;
  protocol_mode: string;
  format: string;
  mime_type: string;
  is_animated: number;
  frame_count: number | null;
  frame_duration_ms: number | null;
  width: number;
  height: number;
  bytes: number;
  thumb_bytes: number | null;
  original_rel_path: string;
  thumb_rel_path: string | null;
  saved_workspace_path: string | null;
  created_at: number;
}

export interface StoredImageRecord {
  id: string;
  sessionId: string;
  workspaceKey: string;
  workspacePath: string;
  projectId: string | null;
  toolCallId: string | null;
  label: string | null;
  prompt: string;
  revisedPrompt: string | null;
  model: string;
  protocolMode: string;
  format: ImageGalleryItem["format"];
  mimeType: string;
  isAnimated: boolean;
  frameCount: number | null;
  frameDurationMs: number | null;
  width: number;
  height: number;
  bytes: number;
  thumbBytes: number | null;
  originalRelPath: string;
  thumbRelPath: string | null;
  savedWorkspacePath: string | null;
  createdAt: number;
}

export interface GalleryReadOutcome {
  status: "ok" | "deleted" | "not_found";
  mimeType?: string;
  data?: Buffer;
  bytes?: number;
  meta?: ImageGalleryItem;
}

const ORIGINALS_DIR = "originals";
const THUMBS_DIR = "thumbs";
const INDEX_FILE = "index.sqlite";

function rowToItem(row: GalleryRow): ImageGalleryItem {
  return {
    id: row.id,
    sessionId: row.session_id,
    workspaceKey: row.workspace_key,
    workspacePath: row.workspace_path,
    projectId: row.project_id ?? undefined,
    toolCallId: row.tool_call_id ?? undefined,
    label: row.label ?? undefined,
    prompt: row.prompt,
    revisedPrompt: row.revised_prompt ?? undefined,
    model: row.model,
    protocolMode: row.protocol_mode,
    format: row.format as ImageGalleryItem["format"],
    mimeType: row.mime_type,
    isAnimated: row.is_animated === 1,
    frameCount: row.frame_count ?? undefined,
    frameDurationMs: row.frame_duration_ms ?? undefined,
    width: row.width,
    height: row.height,
    bytes: row.bytes,
    thumbBytes: row.thumb_bytes ?? undefined,
    originalRelPath: row.original_rel_path,
    thumbRelPath: row.thumb_rel_path ?? undefined,
    savedWorkspacePath: row.saved_workspace_path ?? undefined,
    createdAt: row.created_at,
  };
}

function isSafeImageId(id: string): boolean {
  return /^img_[A-Za-z0-9_-]{4,120}$/u.test(id);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/gu, (match) => `\\${match}`);
}

/**
 * 独立图片库存储：{dataBaseDir}/.zcode/v2/generated-images/
 * - originals/<id>.<ext>：原字节，绝不重编码
 * - thumbs/<id>.webp：仅静态图缩略图（GIF 不生成缩略图，避免被压平）
 * - index.sqlite：元数据索引（WAL 模式）
 */
export class ImageGalleryStore {
  private db: DatabaseSync | null = null;
  private currentRoot: string | null = null;

  constructor(private readonly resolveDataBaseDir: () => string) {}

  getRootDir(): string {
    return join(
      this.resolveDataBaseDir(),
      ".zcode",
      "v2",
      IMAGE_GENERATION_GALLERY_DIR_NAME,
    );
  }

  private ensureDb(): DatabaseSync {
    const root = this.getRootDir();
    if (this.db && this.currentRoot === root) return this.db;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore close failures
      }
      this.db = null;
    }
    // 同步创建目录以支持同步 ensureDb（目录创建很快，且由 Host 单写进程调用）。
    mkdirSync(join(root, ORIGINALS_DIR), { recursive: true });
    mkdirSync(join(root, THUMBS_DIR), { recursive: true });
    const db = new DatabaseSync(join(root, INDEX_FILE));
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS generated_images (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        workspace_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        project_id TEXT,
        tool_call_id TEXT,
        label TEXT,
        prompt TEXT NOT NULL,
        revised_prompt TEXT,
        model TEXT NOT NULL,
        protocol_mode TEXT NOT NULL,
        format TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        is_animated INTEGER NOT NULL DEFAULT 0,
        frame_count INTEGER,
        frame_duration_ms INTEGER,
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,
        thumb_bytes INTEGER,
        original_rel_path TEXT NOT NULL,
        thumb_rel_path TEXT,
        saved_workspace_path TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_generated_images_created_at
        ON generated_images(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_generated_images_project
        ON generated_images(project_id);
      CREATE INDEX IF NOT EXISTS idx_generated_images_workspace
        ON generated_images(workspace_key);
    `);
    this.db = db;
    this.currentRoot = root;
    return db;
  }

  private resolveContainedPath(relPath: string): string {
    const root = this.getRootDir();
    const target = resolve(root, relPath);
    const rel = relative(root, target);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("Gallery path escapes root directory");
    }
    return target;
  }

  async writeOriginal(id: string, format: ImageGalleryItem["format"], data: Uint8Array): Promise<string> {
    const relPath = `${ORIGINALS_DIR}/${id}.${formatToExtension(format)}`;
    const target = this.resolveContainedPath(relPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
    return relPath;
  }

  async writeThumbnail(id: string, data: Uint8Array): Promise<string> {
    // spec §2.1：缩略图统一为静态 WebP（thumbs/<id>.webp）。
    const relPath = `${THUMBS_DIR}/${id}.webp`;
    const target = this.resolveContainedPath(relPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
    return relPath;
  }

  insert(record: StoredImageRecord): void {
    const db = this.ensureDb();
    db.prepare(
      `INSERT OR REPLACE INTO generated_images (
        id, session_id, workspace_key, workspace_path, project_id, tool_call_id, label,
        prompt, revised_prompt, model, protocol_mode, format, mime_type, is_animated,
        frame_count, frame_duration_ms, width, height, bytes, thumb_bytes,
        original_rel_path, thumb_rel_path, saved_workspace_path, created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )`,
    ).run(
      record.id,
      record.sessionId,
      record.workspaceKey,
      record.workspacePath,
      record.projectId,
      record.toolCallId,
      record.label,
      record.prompt,
      record.revisedPrompt,
      record.model,
      record.protocolMode,
      record.format,
      record.mimeType,
      record.isAnimated ? 1 : 0,
      record.frameCount,
      record.frameDurationMs,
      record.width,
      record.height,
      record.bytes,
      record.thumbBytes,
      record.originalRelPath,
      record.thumbRelPath,
      record.savedWorkspacePath,
      record.createdAt,
    );
  }

  updateSavedWorkspacePath(id: string, savedWorkspacePath: string): void {
    const db = this.ensureDb();
    db.prepare("UPDATE generated_images SET saved_workspace_path = ? WHERE id = ?").run(
      savedWorkspacePath,
      id,
    );
  }

  getMeta(id: string): ImageGalleryItem | null {
    if (!isSafeImageId(id)) return null;
    const db = this.ensureDb();
    const row = db
      .prepare("SELECT * FROM generated_images WHERE id = ?")
      .get(id) as unknown as GalleryRow | undefined;
    return row ? rowToItem(row) : null;
  }

  list(query: ImageGalleryQuery = {}): ImageGalleryListResult {
    const db = this.ensureDb();
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (query.projectId) {
      clauses.push("project_id = ?");
      params.push(query.projectId);
    }
    if (query.workspaceKey) {
      clauses.push("workspace_key = ?");
      params.push(query.workspaceKey);
    }
    if (query.uncategorized) {
      clauses.push("(project_id IS NULL OR project_id = '')");
    }
    if (query.formatFilter === "gif") {
      clauses.push("is_animated = 1");
    } else if (query.formatFilter === "static") {
      clauses.push("is_animated = 0");
    }
    if (query.search && query.search.trim()) {
      const pattern = `%${escapeLike(query.search.trim())}%`;
      clauses.push("(prompt LIKE ? ESCAPE '\\' OR COALESCE(label, '') LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS count FROM generated_images ${where}`)
      .get(...params) as unknown as { count?: number } | undefined;
    const total = Number(totalRow?.count ?? 0);
    const limit = Math.min(Math.max(query.limit ?? 200, 1), 500);
    const offset = Math.max(query.offset ?? 0, 0);
    const rows = db
      .prepare(
        `SELECT * FROM generated_images ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as GalleryRow[];
    return { items: rows.map(rowToItem), total };
  }

  stats(): ImageGalleryStats {
    const db = this.ensureDb();
    const row = db
      .prepare(
        `SELECT
          COUNT(*) AS total_count,
          SUM(CASE WHEN is_animated = 1 THEN 1 ELSE 0 END) AS gif_count,
          COALESCE(SUM(bytes), 0) AS total_bytes,
          COALESCE(SUM(COALESCE(thumb_bytes, 0)), 0) AS thumb_bytes
        FROM generated_images`,
      )
      .get() as unknown as {
      total_count?: number;
      gif_count?: number;
      total_bytes?: number;
      thumb_bytes?: number;
    };
    const totalCount = Number(row?.total_count ?? 0);
    const gifCount = Number(row?.gif_count ?? 0);
    return {
      totalCount,
      staticCount: totalCount - gifCount,
      gifCount,
      totalBytes: Number(row?.total_bytes ?? 0),
      thumbBytes: Number(row?.thumb_bytes ?? 0),
    };
  }

  async readImage(id: string, variant: ImageReadVariant): Promise<GalleryReadOutcome> {
    const meta = this.getMeta(id);
    if (!meta) {
      // 无法区分“从未存在”与“已删除”：调用方用 stable error code 统一提示已从图片库删除。
      return { status: "not_found" };
    }
    const useThumb =
      variant === "thumb" &&
      !meta.isAnimated &&
      meta.format !== "gif" &&
      Boolean(meta.thumbRelPath);
    const relPath = useThumb ? meta.thumbRelPath! : meta.originalRelPath;
    const mimeType = useThumb ? "image/webp" : meta.mimeType;
    try {
      const target = this.resolveContainedPath(relPath);
      const data = await readFile(target);
      return { status: "ok", data, mimeType, bytes: data.byteLength, meta };
    } catch {
      // 磁盘文件缺失但索引还在：视为已从图片库删除，并清理残余索引。
      try {
        this.ensureDb().prepare("DELETE FROM generated_images WHERE id = ?").run(id);
      } catch {
        // ignore
      }
      return { status: "deleted", meta };
    }
  }

  async readOriginalBytes(id: string): Promise<Buffer | null> {
    const meta = this.getMeta(id);
    if (!meta) return null;
    try {
      return await readFile(this.resolveContainedPath(meta.originalRelPath));
    } catch {
      return null;
    }
  }

  async deleteImages(ids: readonly string[]): Promise<ImageDeleteResult> {
    const db = this.ensureDb();
    const uniqueIds = [...new Set(ids)].filter((id) => isSafeImageId(id));
    const deletedIds: string[] = [];
    let freedBytes = 0;
    for (const id of uniqueIds) {
      const meta = this.getMeta(id);
      if (!meta) continue;
      freedBytes += await this.unlinkImageFiles(meta);
      db.prepare("DELETE FROM generated_images WHERE id = ?").run(id);
      deletedIds.push(id);
    }
    return { deletedCount: deletedIds.length, freedBytes, deletedIds };
  }

  async clearProjectImages(filter: ImageClearProjectParams): Promise<ImageDeleteResult> {
    const db = this.ensureDb();
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.workspaceKey) {
      clauses.push("workspace_key = ?");
      params.push(filter.workspaceKey);
    }
    if (filter.uncategorized) {
      clauses.push("(project_id IS NULL OR project_id = '')");
    }
    if (clauses.length === 0) {
      return { deletedCount: 0, freedBytes: 0, deletedIds: [] };
    }
    const rows = db
      .prepare(`SELECT * FROM generated_images WHERE ${clauses.join(" AND ")}`)
      .all(...params) as unknown as GalleryRow[];
    const deletedIds: string[] = [];
    let freedBytes = 0;
    for (const row of rows) {
      const meta = rowToItem(row);
      freedBytes += await this.unlinkImageFiles(meta);
      db.prepare("DELETE FROM generated_images WHERE id = ?").run(row.id);
      deletedIds.push(row.id);
    }
    return { deletedCount: deletedIds.length, freedBytes, deletedIds };
  }

  private async unlinkImageFiles(meta: ImageGalleryItem): Promise<number> {
    let freed = 0;
    for (const relPath of [meta.originalRelPath, meta.thumbRelPath]) {
      if (!relPath) continue;
      try {
        const target = this.resolveContainedPath(relPath);
        const info = await stat(target);
        await unlink(target);
        freed += info.size;
      } catch {
        // 文件已不存在：忽略，继续删索引。
      }
    }
    if (freed === 0) freed = meta.bytes + (meta.thumbBytes ?? 0);
    return freed;
  }

  dispose(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // ignore
    }
    this.db = null;
    this.currentRoot = null;
  }
}

/** 将相对保存路径解析到工作区下；绝对路径原样使用。 */
/**
 * 解析另存/导出目标路径：相对路径相对 workspacePath 解析，绝对路径原样返回；
 * 若给定 workspacePath，则强制约束目标不得逃逸到工作区之外（防 save_to ../ 越界）。
 */
export function resolveExportTargetPath(targetPath: string, workspacePath?: string): string {
  const trimmed = targetPath.trim();
  if (!trimmed) throw new Error("Export target path must not be empty");
  const resolved = isAbsolute(trimmed)
    ? resolve(trimmed)
    : workspacePath
      ? resolve(workspacePath, trimmed)
      : resolve(trimmed);
  if (workspacePath && !isPathInside(workspacePath, resolved)) {
    throw new Error(`Export target path escapes workspace root: ${targetPath}`);
  }
  return resolved;
}

export function isPathInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.includes(`..${sep}`));
}
