import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  normalizeClaudeMemMeaningSearchStatus,
  type ClaudeMemHealth,
  type ClaudeMemMeaningSearchStatus,
  type ClaudeMemObservation,
  type ClaudeMemObservationLookupOptions,
  type ClaudeMemProjectSummary,
  type ClaudeMemSearchInput,
  type ClaudeMemSearchResult,
} from "@zcode/shared";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import { asRecord, normalizePort, parsePidFile } from "./claudeMemCommandRuntime.js";
import type { ClaudeMemSqliteReader } from "./claudeMemSqlite.js";
import {
  extractObservationList,
  extractTotal,
  normalizeProjectSummary,
  normalizeWorkerObservation,
} from "./claudeMemWorkerData.js";

export {
  ClaudeMemPluginUpdateController,
  ensureClaudeMemBunInstalled,
  installManagedClaudeMemPlugin,
  type ClaudeMemCachedPluginUpdate,
  type ClaudeMemPluginUpdateControllerDeps,
} from "./claudeMemPluginUpdateController.js";

export interface ClaudeMemWorkerEndpointInfo {
  readonly preferredPort: number;
  readonly candidatePorts: readonly number[];
  readonly pid: number | null;
}

export interface ClaudeMemWorkerClientOptions {
  readonly workerPidPath: string;
  readonly workerPortPath: string;
  readonly defaultWorkerPort: number;
  readonly requestTimeoutMs: number;
  readonly fetchImpl: typeof fetch | undefined;
  readonly readSettingsRaw: () => Promise<Record<string, unknown> | null>;
  readonly sqlite: ClaudeMemSqliteReader;
}

export class ClaudeMemWorkerClient {
  readonly #options: ClaudeMemWorkerClientOptions;
  #lastHealthyPort: number | undefined;

  constructor(options: ClaudeMemWorkerClientOptions) {
    this.#options = options;
  }

  resetHealthyPort(): void {
    this.#lastHealthyPort = undefined;
  }

  async resolveEndpoint(
    rawSettings: Record<string, unknown> | null,
    preferHealth: boolean,
  ): Promise<ClaudeMemWorkerEndpointInfo> {
    let pid: number | null = null;
    let pidFilePort: number | undefined;
    try {
      const pidText = await readFile(this.#options.workerPidPath, "utf8");
      const parsed = parsePidFile(pidText);
      pid = parsed.pid;
      pidFilePort = parsed.port;
    } catch {
      // missing pid file is expected before the worker starts
    }
    let portFilePort: number | undefined;
    try {
      portFilePort = normalizePort((await readFile(this.#options.workerPortPath, "utf8")).trim());
    } catch {
      // optional worker.port file
    }
    const settingsEnv = asRecord(rawSettings?.env);
    const settingsPort =
      normalizePort(rawSettings?.workerPort) ??
      normalizePort(rawSettings?.CLAUDE_MEM_WORKER_PORT) ??
      normalizePort(settingsEnv?.CLAUDE_MEM_WORKER_PORT);
    const candidates: number[] = [];
    const add = (value: number | undefined) => {
      if (value !== undefined && value > 0 && value <= 65_535 && !candidates.includes(value)) {
        candidates.push(value);
      }
    };
    if (preferHealth && this.#lastHealthyPort !== undefined) add(this.#lastHealthyPort);
    add(pidFilePort);
    add(portFilePort);
    add(settingsPort);
    add(this.#options.defaultWorkerPort);
    add(this.#lastHealthyPort);
    return {
      preferredPort: candidates[0] ?? this.#options.defaultWorkerPort,
      candidatePorts: candidates,
      pid,
    };
  }

  async probeHealth(endpoint: ClaudeMemWorkerEndpointInfo): Promise<ClaudeMemHealth> {
    const fetchImpl = this.#options.fetchImpl;
    if (!fetchImpl) return { healthy: false, port: null, error: "fetch_unavailable" };
    const timeoutMs = this.#options.requestTimeoutMs;
    for (const port of endpoint.candidatePorts) {
      // 优先请求 /api/health 以获取真实版本号与就绪状态；旧版或精简 mock 再回退 /health。
      for (const path of ["/api/health", "/health"]) {
        try {
          const response = await fetchImpl(`http://127.0.0.1:${port}${path}`, {
            method: "GET",
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!response.ok) continue;
          const text = await response.text();
          let data: Record<string, unknown> | undefined;
          try {
            data = asRecord(JSON.parse(text));
          } catch {
            data = undefined;
          }
          this.#lastHealthyPort = port;
          const status =
            typeof data?.status === "string"
              ? data.status
              : typeof data?.state === "string"
                ? data.state
                : "healthy";
          const version = typeof data?.version === "string" ? data.version : undefined;
          return {
            healthy: true,
            port,
            status,
            ...(version ? { version } : {}),
          };
        } catch {
          // try next endpoint
        }
      }
    }
    return { healthy: false, port: null, error: "worker_unreachable" };
  }

  async writePidFile(pid: number | null, port: number): Promise<void> {
    await mkdir(dirname(this.#options.workerPidPath), { recursive: true });
    const payload = pid !== null ? { pid, port } : { port };
    await atomicWritePrivateTextFile(this.#options.workerPidPath, `${JSON.stringify(payload)}\n`);
  }

  async requestJson(
    path: string,
    init: RequestInit = {},
  ): Promise<{ readonly ok: boolean; readonly status: number; readonly data: unknown } | null> {
    const fetchImpl = this.#options.fetchImpl;
    if (!fetchImpl) return null;
    const endpoint = await this.resolveEndpoint(await this.#options.readSettingsRaw(), true);
    const timeoutMs = this.#options.requestTimeoutMs;
    for (const port of endpoint.candidatePorts) {
      try {
        const response = await fetchImpl(`http://127.0.0.1:${port}${path}`, {
          ...init,
          headers: {
            accept: "application/json",
            ...(init.body ? { "content-type": "application/json" } : {}),
            ...(init.headers as Record<string, string> | undefined),
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          if (response.status === 404) {
            return { ok: false, status: response.status, data: null };
          }
          continue;
        }
        this.#lastHealthyPort = port;
        const text = await response.text();
        if (!text.trim()) return { ok: true, status: response.status, data: {} };
        try {
          return { ok: true, status: response.status, data: JSON.parse(text) as unknown };
        } catch {
          return { ok: true, status: response.status, data: text };
        }
      } catch {
        // try next candidate port
      }
    }
    return null;
  }

  async getJson(path: string): Promise<unknown | undefined> {
    const result = await this.requestJson(path, { method: "GET" });
    if (!result?.ok) return undefined;
    return result.data;
  }

  async listProjects(): Promise<readonly ClaudeMemProjectSummary[]> {
    const workerData = await this.getJson("/api/projects");
    const filteredWorkerProjects =
      workerData !== undefined
        ? (Array.isArray(workerData) ? workerData : extractObservationList(workerData))
            .map(normalizeProjectSummary)
            .filter(
              (item): item is ClaudeMemProjectSummary =>
                item !== null && item.project !== "__zeno_self_check__",
            )
        : [];
    // 修复原因：Worker /api/projects 常只返回项目名字符串数组导致所有计数为 0；
    // 本地 SQLite 可读时用三表聚合的真实条数与 updatedAt 合并补齐，仅在不可读时回退 Worker。
    const sqliteProjects = (await this.#options.sqlite.listProjects().catch(() => null))?.filter(
      (item) => item.project !== "__zeno_self_check__",
    );
    if (sqliteProjects) {
      // 本地 DB 可读即以其三表聚合为唯一事实；Worker 仅用于补充项目展示名，
      // 绝不把已清空项目的陈旧 Worker 名称重新并回列表（实测清空 alpha 后仍出现 0 条幽灵项）。
      const workerByName = new Map<string, ClaudeMemProjectSummary>();
      for (const item of filteredWorkerProjects) workerByName.set(item.project, item);
      return sqliteProjects
        .map((item) => {
          const workerItem = workerByName.get(item.project);
          return {
            ...item,
            ...(workerItem ? { name: workerItem.name ?? item.name } : {}),
            observationCount: item.observationCount,
            promptCount: item.promptCount ?? 0,
            summaryCount: item.summaryCount ?? 0,
            totalCount:
              item.totalCount ??
              item.observationCount + (item.promptCount ?? 0) + (item.summaryCount ?? 0),
          };
        })
        .sort(
          (left, right) =>
            (right.updatedAt ?? 0) - (left.updatedAt ?? 0) ||
            left.project.localeCompare(right.project, "en"),
        );
    }
    if (filteredWorkerProjects.length > 0) return filteredWorkerProjects;
    if (workerData !== undefined && Array.isArray(workerData) && workerData.length === 0) {
      return [];
    }
    return [];
  }

  async searchObservations(input: ClaudeMemSearchInput = {}): Promise<ClaudeMemSearchResult> {
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    const trimmedType = input.type?.trim().toLowerCase();
    const hasExplicitType = Boolean(trimmedType && trimmedType !== "all");
    const hasQuery = Boolean(input.query?.trim());
    const hasProject = Boolean(input.project?.trim());
    // 本地 SQLite 可读且（无 query 浏览/按项目/按类型分页 或 显式指定 type）时，
    // 直走三表统一精准查询、计数与分页；仅纯关键词搜索优先保留 Worker 语义检索能力。
    if (!hasQuery || hasExplicitType) {
      const sqliteResult = await this.#options.sqlite.searchObservations(input).catch(() => null);
      if (sqliteResult) return sqliteResult;
    }
    const query = new URLSearchParams();
    if (input.project?.trim()) query.set("project", input.project.trim());
    if (input.query?.trim()) query.set("query", input.query.trim());
    query.set("limit", String(limit));
    query.set("offset", String(offset));
    // 修复原因：claude-mem 17.x 的 /api/search 在既无 query 又无 filter 时返回 400 INVALID_SEARCH_REQUEST；
    // 无筛选默认浏览改走 /api/observations，仅在旧 mock 未实现时回退 /api/search。
    const hasFilter = Boolean(hasQuery || hasProject);
    const workerData = hasFilter
      ? await this.getJson(`/api/search?${query.toString()}`)
      : ((await this.getJson(`/api/observations?${query.toString()}`)) ??
        (await this.getJson(`/api/search?${query.toString()}`)));
    if (workerData !== undefined) {
      const rawList = extractObservationList(workerData);
      const observations = rawList
        .map(normalizeWorkerObservation)
        .filter((item): item is ClaudeMemObservation => item !== null)
        .map((item) => ({
          ...item,
          recordKind: item.recordKind ?? ("observation" as const),
          type: item.type ?? "observation",
        }));
      if (observations.length > 0 || Array.isArray(workerData) || rawList.length === 0) {
        const record = asRecord(workerData);
        const hasExplicitTotal =
          record !== undefined &&
          ["total", "count", "totalCount", "total_count"].some(
            (key) => typeof record[key] === "number" && Number.isFinite(record[key]),
          );
        const total = hasExplicitTotal
          ? extractTotal(workerData, observations.length)
          : record?.hasMore === true
            ? Math.max(offset + observations.length + 1, await this.countObservations())
            : offset + observations.length;
        // 仅有 query 时优先 Worker 语义搜索，并在本地 SQLite 可读时补齐三表完整分类计数。
        let typeCounts: Readonly<Record<string, number>> | undefined;
        let allTypesTotal: number | undefined;
        if (hasQuery) {
          const sqliteStats = await this.#options.sqlite
            .searchObservations({ ...input, type: "all", limit: 1, offset: 0 })
            .catch(() => null);
          if (sqliteStats) {
            typeCounts = sqliteStats.typeCounts;
            allTypesTotal = sqliteStats.allTypesTotal;
          }
        }
        return {
          observations,
          total,
          limit,
          offset,
          ...(typeCounts ? { typeCounts } : {}),
          ...(allTypesTotal !== undefined ? { allTypesTotal } : {}),
        };
      }
    }
    const fallback = await this.#options.sqlite
      .searchObservations({ ...input, limit, offset })
      .catch(() => null);
    return fallback ?? { observations: [], total: 0, limit, offset };
  }

  async getObservation(
    id: string | number,
    options?: ClaudeMemObservationLookupOptions,
  ): Promise<ClaudeMemObservation | null> {
    const key = String(id);
    const recordKind = options?.recordKind ?? "observation";
    // 修复原因：prompt/summary 与 observations 数字主键会撞号；
    // 非 observation 只走 SQLite 对应表，绝不请求 /api/observation/:id 或回退 observations 表。
    if (recordKind !== "observation") {
      return await this.#options.sqlite
        .getObservation(key, { recordKind })
        .catch(() => null);
    }
    const encoded = encodeURIComponent(key);
    // 真实 claude-mem 17.x 详情路由为单数 /api/observation/:id，兼容旧复数路由。
    const workerData =
      (await this.getJson(`/api/observation/${encoded}`)) ??
      (await this.getJson(`/api/observations/${encoded}`));
    if (workerData !== undefined) {
      const record = asRecord(workerData);
      const candidate = record && "observation" in record ? record.observation : workerData;
      const normalized = normalizeWorkerObservation(candidate);
      if (normalized) {
        return {
          ...normalized,
          recordKind: "observation",
          type: normalized.type ?? "observation",
        };
      }
    }
    return await this.#options.sqlite.getObservation(key, { recordKind: "observation" }).catch(() => null);
  }

  async saveObservation(input: {
    readonly text: string;
    readonly title?: string;
    readonly project?: string;
  }): Promise<
    | { readonly ok: true; readonly id: string }
    | { readonly ok: false; readonly status?: number; readonly error: string }
  > {
    const result = await this.requestJson("/api/memory/save", {
      method: "POST",
      body: JSON.stringify(input),
    });
    if (!result) return { ok: false, error: "worker_unreachable" };
    if (!result.ok) {
      return { ok: false, status: result.status, error: `HTTP ${result.status}` };
    }
    const record = asRecord(result.data);
    if (record?.skipped === true) {
      const reason = typeof record.reason === "string" ? record.reason : "skipped";
      return { ok: false, status: result.status, error: reason };
    }
    const nested = asRecord(record?.observation);
    const rawId = record?.id ?? record?.observationId ?? nested?.id;
    const id =
      typeof rawId === "number" && Number.isFinite(rawId)
        ? String(rawId)
        : typeof rawId === "string" && rawId.trim()
          ? rawId.trim()
          : "";
    if (!id) {
      return { ok: false, status: result.status, error: "save_response_missing_id" };
    }
    return { ok: true, id };
  }

  async deleteObservation(
    id: string | number,
    options?: ClaudeMemObservationLookupOptions,
  ): Promise<boolean> {
    const key = String(id);
    const recordKind = options?.recordKind ?? "observation";
    // 修复原因：prompt/summary 不能走 Worker /api/observation/:id（会误删 observations 同号主键），只精准删对应表。
    if (recordKind !== "observation") {
      return await this.#options.sqlite
        .deleteObservation(key, { recordKind })
        .catch(() => false);
    }
    const encoded = encodeURIComponent(key);
    let workerDeleted = false;
    for (const path of [
      // 真实 claude-mem 17.x 删除路由为单数 /api/observation/:id，兼容旧路径回退。
      `/api/observation/${encoded}`,
      `/api/observations/${encoded}`,
      `/api/memories/${encoded}`,
      `/observations/${encoded}`,
    ]) {
      const result = await this.requestJson(path, { method: "DELETE" });
      if (result?.ok) {
        workerDeleted = true;
        break;
      }
    }
    const sqliteDeleted = await this.#options.sqlite
      .deleteObservation(key, { recordKind: "observation" })
      .catch(() => false);
    return workerDeleted || sqliteDeleted;
  }

  /** 清理无痕自检时 /api/memory/save 自动创建的 manual session，避免污染 sdk_sessions 与项目列表。 */
  async cleanupDiagnosticSession(project: string): Promise<void> {
    const sessionId = encodeURIComponent(`manual-content-${project}-claude`);
    await this.requestJson(`/api/sessions/claude/${sessionId}`, { method: "DELETE" }).catch(
      () => undefined,
    );
  }

  async countObservations(): Promise<number> {
    return await this.#options.sqlite.countObservations().catch(() => 0);
  }

  async getMeaningSearchStatus(): Promise<ClaudeMemMeaningSearchStatus | undefined> {
    const data = await this.getJson("/api/search/status");
    return normalizeClaudeMemMeaningSearchStatus(data);
  }

  async startMeaningSearchBackfill(): Promise<ClaudeMemMeaningSearchStatus | undefined> {
    const result = await this.requestJson("/api/search/backfill", { method: "POST" });
    if (!result?.ok) return undefined;
    return normalizeClaudeMemMeaningSearchStatus(result.data);
  }
}

