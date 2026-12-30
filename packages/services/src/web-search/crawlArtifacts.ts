import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  WEB_CRAWL_ARTIFACT_RETENTION_MS,
  WEB_CRAWL_PAGE_PREVIEW_CHARS,
  type WebCrawlCacheStats,
  type WebCrawlPageItem,
} from "@zcode/shared";

const CRAWL_DIR_NAME = "web-crawl";

export interface RawCrawlPage {
  url: string;
  title?: string;
  markdown: string;
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || fallback).slice(0, 64);
}

function artifactsRoot(dataBaseDir: string): string {
  return join(dataBaseDir, ".zcode", "cli", "artifacts");
}

function slugFromUrl(url: string, index: number): string {
  try {
    const parsed = new URL(url);
    const tail = parsed.pathname
      .split("/")
      .filter(Boolean)
      .slice(-2)
      .join("-");
    const base = sanitizeSegment(tail || parsed.hostname, "page");
    return `${String(index + 1).padStart(2, "0")}-${base}.md`;
  } catch {
    return `${String(index + 1).padStart(2, "0")}-page.md`;
  }
}

/**
 * 把完整 Markdown 页面落盘至应用数据目录 `{dataBaseDir}/.zcode/cli/artifacts/<sessionId>/web-crawl/<jobId>/`，
 * 不污染用户项目仓库；同步懒清理超过 7 天且不属于当前会话的旧爬虫产物。
 */
export async function persistCrawlPages(input: {
  dataBaseDir: string;
  sessionId?: string;
  jobId: string;
  pages: readonly RawCrawlPage[];
  nowMs: number;
}): Promise<{ artifactDir: string; pages: WebCrawlPageItem[] }> {
  const safeSession = sanitizeSegment(input.sessionId ?? "shared", "shared");
  const safeJob = sanitizeSegment(input.jobId, `job-${input.nowMs.toString(36)}`);
  const root = artifactsRoot(input.dataBaseDir);
  const jobDir = join(root, safeSession, CRAWL_DIR_NAME, safeJob);

  // 懒清理：写入新产物前顺带清除超期旧目录，零常驻定时器。
  await pruneExpiredCrawlArtifacts(input.dataBaseDir, input.nowMs, safeSession).catch(
    () => undefined,
  );

  await mkdir(jobDir, { recursive: true });
  const items: WebCrawlPageItem[] = [];
  const manifest: Array<{ index: number; url: string; title?: string; fileName: string; chars: number }> = [];

  for (let i = 0; i < input.pages.length; i += 1) {
    const page = input.pages[i]!;
    const fileName = slugFromUrl(page.url, i);
    const filePath = join(jobDir, fileName);
    const header = [
      `<!-- source: ${page.url} -->`,
      page.title ? `# ${page.title}` : "",
      "",
    ]
      .filter((line) => line !== undefined)
      .join("\n");
    const fullText = page.markdown.trim();
    const content = page.title && !fullText.startsWith("# ") ? `${header}${fullText}\n` : `<!-- source: ${page.url} -->\n\n${fullText}\n`;
    await writeFile(filePath, content, "utf8");
    const truncated = fullText.length > WEB_CRAWL_PAGE_PREVIEW_CHARS;
    items.push({
      url: page.url,
      ...(page.title ? { title: page.title } : {}),
      chars: fullText.length,
      preview: truncated ? `${fullText.slice(0, WEB_CRAWL_PAGE_PREVIEW_CHARS)}...` : fullText,
      filePath,
      ...(truncated ? { truncated: true } : {}),
    });
    manifest.push({
      index: i + 1,
      url: page.url,
      ...(page.title ? { title: page.title } : {}),
      fileName,
      chars: fullText.length,
    });
  }

  await writeFile(
    join(jobDir, "index.json"),
    JSON.stringify({ createdAt: new Date(input.nowMs).toISOString(), pages: manifest }, null, 2),
    "utf8",
  );
  return { artifactDir: jobDir, pages: items };
}

export async function pruneExpiredCrawlArtifacts(
  dataBaseDir: string,
  nowMs: number,
  skipSessionDir?: string,
): Promise<number> {
  const root = artifactsRoot(dataBaseDir);
  let sessions: string[];
  try {
    sessions = await readdir(root);
  } catch {
    return 0;
  }
  const cutoff = nowMs - WEB_CRAWL_ARTIFACT_RETENTION_MS;
  let removed = 0;
  for (const sessionEntry of sessions) {
    if (skipSessionDir && sessionEntry === skipSessionDir) continue;
    const crawlDir = join(root, sessionEntry, CRAWL_DIR_NAME);
    let jobs: string[];
    try {
      jobs = await readdir(crawlDir);
    } catch {
      continue;
    }
    for (const job of jobs) {
      const jobPath = join(crawlDir, job);
      try {
        const info = await stat(jobPath);
        if (info.isDirectory() && info.mtimeMs < cutoff) {
          await rm(jobPath, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // 忽略并发删除
      }
    }
  }
  return removed;
}

export async function getCrawlArtifactStats(dataBaseDir: string): Promise<WebCrawlCacheStats> {
  const root = artifactsRoot(dataBaseDir);
  let sessions: string[];
  try {
    sessions = await readdir(root);
  } catch {
    return { jobCount: 0, fileCount: 0, totalBytes: 0 };
  }
  let jobCount = 0;
  let fileCount = 0;
  let totalBytes = 0;
  for (const sessionEntry of sessions) {
    const crawlDir = join(root, sessionEntry, CRAWL_DIR_NAME);
    let jobs: string[];
    try {
      jobs = await readdir(crawlDir);
    } catch {
      continue;
    }
    for (const job of jobs) {
      const jobPath = join(crawlDir, job);
      let entries: string[];
      try {
        const info = await stat(jobPath);
        if (!info.isDirectory()) continue;
        entries = await readdir(jobPath);
      } catch {
        continue;
      }
      jobCount += 1;
      for (const file of entries) {
        try {
          const info = await stat(join(jobPath, file));
          if (info.isFile()) {
            fileCount += 1;
            totalBytes += info.size;
          }
        } catch {
          // 忽略消失文件
        }
      }
    }
  }
  return { jobCount, fileCount, totalBytes };
}

export async function clearAllCrawlArtifacts(dataBaseDir: string): Promise<WebCrawlCacheStats> {
  const root = artifactsRoot(dataBaseDir);
  let sessions: string[];
  try {
    sessions = await readdir(root);
  } catch {
    return { jobCount: 0, fileCount: 0, totalBytes: 0 };
  }
  for (const sessionEntry of sessions) {
    const crawlDir = join(root, sessionEntry, CRAWL_DIR_NAME);
    await rm(crawlDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return { jobCount: 0, fileCount: 0, totalBytes: 0 };
}
