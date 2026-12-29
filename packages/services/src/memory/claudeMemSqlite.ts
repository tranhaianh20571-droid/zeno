import { access, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import type {
  ClaudeMemObservation,
  ClaudeMemObservationLookupOptions,
  ClaudeMemProjectSummary,
  ClaudeMemSearchInput,
  ClaudeMemSearchResult,
  ClaudeMemStorageMaintenanceResult,
} from "@zcode/shared";
import {
  buildActivityEpochSql,
  buildTypeCounts,
  collectProjectStatsFromTable,
  filterUnifiedRecords,
  findColumn,
  findObservationTable,
  findTableCaseInsensitive,
  listExistingTables,
  matchesSelectedType,
  normalizePromptRow,
  normalizeSummaryRow,
  quoteIdentifier,
  readChanges,
  readColumnNames,
  readRecordKind,
  selectAllObservationsSync,
  selectAllUnifiedRecordsSync,
  selectRowsIfTableExists,
} from "./claudeMemSqliteRows.js";

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function openDatabaseSync(path: string, readOnly: boolean): DatabaseSync | null {
  try {
    return new DatabaseSync(path, readOnly ? { readOnly: true } : {});
  } catch {
    return null;
  }
}

/**
 * 删除单条 prompt/summary 后的既有规则关联清理（存在才删，兼容任意 schema）。
 * 仅清理非 observation 记录自己的关联，不触碰其他表。
 */
async function cleanupPromptOrSummaryRelations(
  db: DatabaseSync,
  kind: "prompt" | "summary",
  id: string | number,
): Promise<void> {
  const tables = listExistingTables(db);
  const candidates =
    kind === "prompt"
      ? ["user_prompts_fts", "prompt_files", "prompt_embeddings"]
      : ["session_summaries_fts", "summary_files", "summary_embeddings"];
  for (const name of candidates) {
    const table = findTableCaseInsensitive(tables, name);
    if (!table) continue;
    const cols = readColumnNames(db, table);
    const idCol = findColumn(cols, ["id", "rowid"]);
    if (!idCol || findColumn(cols, ["content", "text", "body"])) continue;
    try {
      db.prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(idCol)} = ?`).run(
        id as never,
      );
    } catch {
      // ignore relation cleanup failure
    }
  }
}

export interface ClaudeMemSqliteReader {
  listProjects(): Promise<ClaudeMemProjectSummary[] | null>;
  searchObservations(input: ClaudeMemSearchInput): Promise<ClaudeMemSearchResult | null>;
  getObservation(
    id: string | number,
    options?: ClaudeMemObservationLookupOptions,
  ): Promise<ClaudeMemObservation | null>;
  countObservations(): Promise<number>;
  deleteObservation(id: string | number, options?: ClaudeMemObservationLookupOptions): Promise<boolean>;
}

export function createClaudeMemSqliteReader(dbPath: string): ClaudeMemSqliteReader {
  return {
    async listProjects() {
      if (!(await fileExists(dbPath))) return null;
      const db = openDatabaseSync(dbPath, true);
      if (!db) return null;
      try {
        // 修复原因：旧实现只读 observations 表，user_prompts / session_summaries 的条数被忽略；
        // 三表按实际 schema 动态列聚合，排除自检探针项目 __zeno_self_check__。
        const projects = new Map<
          string,
          { observationCount: number; promptCount: number; summaryCount: number; updatedAt?: number }
        >();
        const obsTable = findObservationTable(db);
        const obsColumns = obsTable ? readColumnNames(db, obsTable) : [];
        if (obsTable && obsColumns.length > 0) {
          try {
            const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(obsTable)}`).all() as unknown[];
            const records = rows.filter(
              (row): row is Record<string, unknown> => Boolean(row) && typeof row === "object",
            );
            collectProjectStatsFromTable(records, obsColumns, projects, "observation");
          } catch {
            // ignore observations read failure
          }
        }
        const prompts = selectRowsIfTableExists(db, "user_prompts");
        if (prompts) collectProjectStatsFromTable(prompts.rows, prompts.columns, projects, "prompt");
        const summaries = selectRowsIfTableExists(db, "session_summaries");
        if (summaries) {
          collectProjectStatsFromTable(summaries.rows, summaries.columns, projects, "summary");
        }
        return [...projects.entries()]
          .map(([project, entry]) => ({
            project,
            name: project,
            observationCount: entry.observationCount,
            promptCount: entry.promptCount,
            summaryCount: entry.summaryCount,
            totalCount: entry.observationCount + entry.promptCount + entry.summaryCount,
            ...(entry.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
          }))
          .sort(
            (left, right) =>
              (right.updatedAt ?? 0) - (left.updatedAt ?? 0) ||
              left.project.localeCompare(right.project, "en"),
          );
      } finally {
        db.close();
      }
    },

    async searchObservations(input) {
      if (!(await fileExists(dbPath))) return null;
      const db = openDatabaseSync(dbPath, true);
      if (!db) return null;
      try {
        // 三表统一查询：先按 project + query 过滤并统计完整 typeCounts（不受选中 type 折叠），
        // 再按 type 过滤与分页。
        const unified = filterUnifiedRecords(selectAllUnifiedRecordsSync(db), input);
        const typeCounts = buildTypeCounts(unified);
        const allTypesTotal = unified.length;
        const filtered = unified.filter((record) => matchesSelectedType(record, input.type));
        const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
        const offset = Math.max(0, Math.floor(input.offset ?? 0));
        return {
          observations: filtered.slice(offset, offset + limit),
          total: filtered.length,
          limit,
          offset,
          typeCounts,
          allTypesTotal,
        };
      } finally {
        db.close();
      }
    },

    async getObservation(id, options) {
      if (!(await fileExists(dbPath))) return null;
      const db = openDatabaseSync(dbPath, true);
      if (!db) return null;
      try {
        const key = String(id);
        const kind = readRecordKind(options);
        if (kind !== "observation") {
          // 修复原因：prompt/summary 与 observations 存在数字主键撞号，必须按表精准读取。
          const tableName = kind === "prompt" ? "user_prompts" : "session_summaries";
          const table = selectRowsIfTableExists(db, tableName);
          if (!table) return null;
          for (const row of table.rows) {
            const record =
              kind === "prompt"
                ? normalizePromptRow(row, table.columns)
                : normalizeSummaryRow(row, table.columns);
            if (record && record.id === key) return record;
          }
          return null;
        }
        const observationRecords = selectAllUnifiedRecordsSync(db).filter(
          (record) => (record.recordKind ?? "observation") === "observation",
        );
        return observationRecords.find((record) => record.id === key) ?? null;
      } finally {
        db.close();
      }
    },

    async countObservations() {
      if (!(await fileExists(dbPath))) return 0;
      const db = openDatabaseSync(dbPath, true);
      if (!db) return 0;
      try {
        return selectAllObservationsSync(db).length;
      } finally {
        db.close();
      }
    },

    async deleteObservation(id, options) {
      if (!(await fileExists(dbPath))) return false;
      const db = openDatabaseSync(dbPath, false);
      if (!db) return false;
      try {
        const kind = readRecordKind(options);
        // 修复原因：prompt/summary 只能删各自表，严禁发给 /api/observation/:id 或 observations 表误删同号主键观测。
        const table =
          kind === "prompt"
            ? findTableCaseInsensitive(listExistingTables(db), "user_prompts") ?? null
            : kind === "summary"
              ? findTableCaseInsensitive(listExistingTables(db), "session_summaries") ?? null
              : findObservationTable(db);
        if (!table) return false;
        const columns = readColumnNames(db, table);
        const idCandidates =
          kind === "prompt"
            ? ["id", "prompt_id", "rowid"]
            : kind === "summary"
              ? ["id", "summary_id", "rowid"]
              : ["id", "observation_id", "memory_id", "rowid"];
        const idCol = findColumn(columns, idCandidates);
        if (!idCol) return false;
        try {
          const result = db
            .prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(idCol)} = ?`)
            .run(id as never);
          if (readChanges(result) > 0) {
            if (kind !== "observation") await cleanupPromptOrSummaryRelations(db, kind, id);
            return true;
          }
        } catch {
          // Fall through to rowid matching for tables keyed by implicit rowid.
        }
        const rowidCol = findColumn(columns, ["rowid"]);
        if (rowidCol) {
          try {
            const result = db
              .prepare(
                `DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(rowidCol)} = ?`,
              )
              .run(id as never);
            const deleted = readChanges(result) > 0;
            if (deleted && kind !== "observation") await cleanupPromptOrSummaryRelations(db, kind, id);
            return deleted;
          } catch {
            return false;
          }
        }
        return false;
      } finally {
        db.close();
      }
    },
  };
}

const DEFAULT_AUTO_VACUUM_FREELIST_THRESHOLD_BYTES = 4 * 1024 * 1024;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export async function measureClaudeMemDatabaseSize(dbPath: string): Promise<number> {
  let total = 0;
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const info = await stat(path);
      if (info.isFile()) total += info.size;
    } catch {
      // missing companion file
    }
  }
  return total;
}

export interface PruneClaudeMemDatabaseOptions {
  readonly observationRetentionDays?: number;
  readonly maxObservationsPerProject?: number;
  readonly toolUsesRetentionDays?: number;
  readonly project?: string;
  readonly forceVacuum?: boolean;
  readonly nowMs?: number;
  readonly autoVacuumFreelistThresholdBytes?: number;
}

/**
 * 在 Worker 停稳后独占裁剪 `claude-mem.db`（支持保留策略裁剪与按项目清空），
 * 并在实际删除记录、空闲页达标或 `forceVacuum` 时执行 `wal_checkpoint(TRUNCATE)` + `VACUUM` 真实缩容。
 */
export async function pruneClaudeMemDatabase(
  dbPath: string,
  options: PruneClaudeMemDatabaseOptions = {},
): Promise<ClaudeMemStorageMaintenanceResult> {
  const bytesBefore = await measureClaudeMemDatabaseSize(dbPath);
  if (!(await fileExists(dbPath))) {
    return {
      deletedObservations: 0,
      deletedToolUses: 0,
      vacuumed: false,
      bytesBefore,
      bytesAfter: bytesBefore,
      reclaimedBytes: 0,
      ...(options.project ? { project: options.project } : {}),
    };
  }
  const db = openDatabaseSync(dbPath, false);
  if (!db) {
    return {
      deletedObservations: 0,
      deletedToolUses: 0,
      vacuumed: false,
      bytesBefore,
      bytesAfter: bytesBefore,
      reclaimedBytes: 0,
      ...(options.project ? { project: options.project } : {}),
    };
  }

  let deletedObservations = 0;
  let deletedPrompts = 0;
  let deletedSummaries = 0;
  let deletedToolUses = 0;
  let vacuumed = false;
  const nowMs = options.nowMs ?? Date.now();

  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const tables = listExistingTables(db);
    const obsTable = findObservationTable(db);
    const obsColumns = obsTable ? readColumnNames(db, obsTable) : [];
    const obsIdCol = findColumn(obsColumns, ["id", "observation_id", "memory_id"]);
    const obsProjectCol = findColumn(obsColumns, ["project", "project_name", "workspace"]);
    const toolUsesTable = findTableCaseInsensitive(tables, "tool_uses");
    const toolUsesColumns = toolUsesTable ? readColumnNames(db, toolUsesTable) : [];
    const targetProject = options.project?.trim();

    db.exec("BEGIN IMMEDIATE");
    try {
      if (targetProject) {
        if (obsTable && obsProjectCol) {
          deletedObservations += readChanges(
            db
              .prepare(
                `DELETE FROM ${quoteIdentifier(obsTable)} WHERE ${quoteIdentifier(obsProjectCol)} = ?`,
              )
              .run(targetProject),
          );
        }
        for (const extraTableName of ["session_summaries", "user_prompts"]) {
          const table = findTableCaseInsensitive(tables, extraTableName);
          if (!table) continue;
          const cols = readColumnNames(db, table);
          const projCol = findColumn(cols, ["project", "project_name"]);
          if (projCol) {
            const changes = readChanges(
              db
                .prepare(
                  `DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(projCol)} = ?`,
                )
                .run(targetProject),
            );
            if (extraTableName === "session_summaries") deletedSummaries += changes;
            else deletedPrompts += changes;
          }
        }
        if (toolUsesTable) {
          const projCol = findColumn(toolUsesColumns, ["project", "project_name"]);
          if (projCol) {
            deletedToolUses += readChanges(
              db
                .prepare(
                  `DELETE FROM ${quoteIdentifier(toolUsesTable)} WHERE ${quoteIdentifier(projCol)} = ?`,
                )
                .run(targetProject),
            );
          }
        }
      } else {
        const activityExpr = obsTable ? buildActivityEpochSql(obsColumns) : null;
        const retentionDays = options.observationRetentionDays ?? 0;
        if (obsTable && obsIdCol && activityExpr && retentionDays > 0) {
          const cutoffMs = nowMs - retentionDays * MS_PER_DAY;
          deletedObservations += readChanges(
            db
              .prepare(
                `DELETE FROM ${quoteIdentifier(obsTable)} WHERE ${activityExpr} > 0 AND ${activityExpr} < ?`,
              )
              .run(cutoffMs),
          );
        }
        const maxPerProject = options.maxObservationsPerProject ?? 0;
        if (obsTable && obsIdCol && maxPerProject > 0) {
          const qTable = quoteIdentifier(obsTable);
          const qId = quoteIdentifier(obsIdCol);
          const partitionSql = obsProjectCol
            ? `COALESCE(${quoteIdentifier(obsProjectCol)}, '')`
            : "''";
          const relevanceCol = findColumn(obsColumns, ["relevance_count"]);
          const occurrenceCol = findColumn(obsColumns, ["occurrence_count"]);
          const orderParts: string[] = [];
          if (activityExpr) orderParts.push(`${activityExpr} DESC`);
          if (relevanceCol) orderParts.push(`COALESCE(${quoteIdentifier(relevanceCol)}, 0) DESC`);
          if (occurrenceCol) orderParts.push(`COALESCE(${quoteIdentifier(occurrenceCol)}, 0) DESC`);
          orderParts.push(`${qId} DESC`);
          deletedObservations += readChanges(
            db
              .prepare(
                `DELETE FROM ${qTable} WHERE ${qId} IN (SELECT id FROM (SELECT ${qId} AS id, ROW_NUMBER() OVER (PARTITION BY ${partitionSql} ORDER BY ${orderParts.join(", ")}) AS rn FROM ${qTable}) WHERE rn > ?)`,
              )
              .run(maxPerProject),
          );
        }
        const toolUsesDays = options.toolUsesRetentionDays ?? 0;
        if (toolUsesTable && toolUsesDays > 0) {
          const createdEpochCol = findColumn(toolUsesColumns, [
            "created_at_epoch",
            "created_at_ms",
          ]);
          if (createdEpochCol) {
            const cutoffMs = nowMs - toolUsesDays * MS_PER_DAY;
            deletedToolUses += readChanges(
              db
                .prepare(
                  `DELETE FROM ${quoteIdentifier(toolUsesTable)} WHERE ${quoteIdentifier(createdEpochCol)} > 0 AND ${quoteIdentifier(createdEpochCol)} < ?`,
                )
                .run(cutoffMs),
            );
          }
        }
      }

      // 清理指向已删除 observation 的孤立关联表行（存在才删，兼容任意版本 schema）。
      if (obsTable && obsIdCol && (deletedObservations > 0 || Boolean(targetProject))) {
        const qObs = quoteIdentifier(obsTable);
        const qObsId = quoteIdentifier(obsIdCol);
        for (const relName of [
          "observation_files",
          "committed_observation_tool_uses",
          "observation_dedup_candidates",
        ]) {
          const relTable = findTableCaseInsensitive(tables, relName);
          if (!relTable) continue;
          const relCols = readColumnNames(db, relTable);
          const fkCol = findColumn(relCols, ["observation_id"]);
          if (fkCol) {
            db.exec(
              `DELETE FROM ${quoteIdentifier(relTable)} WHERE ${quoteIdentifier(fkCol)} IS NOT NULL AND ${quoteIdentifier(fkCol)} NOT IN (SELECT ${qObsId} FROM ${qObs})`,
            );
          }
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }

    const freelistRow = db.prepare("PRAGMA freelist_count").get() as
      | { freelist_count?: number }
      | undefined;
    const pageSizeRow = db.prepare("PRAGMA page_size").get() as { page_size?: number } | undefined;
    const freelistBytes =
      Number(freelistRow?.freelist_count ?? 0) * Number(pageSizeRow?.page_size ?? 4096);
    const threshold =
      options.autoVacuumFreelistThresholdBytes ?? DEFAULT_AUTO_VACUUM_FREELIST_THRESHOLD_BYTES;
    const shouldVacuum =
      options.forceVacuum === true ||
      Boolean(targetProject) ||
      deletedObservations > 0 ||
      deletedToolUses > 0 ||
      freelistBytes >= threshold;
    if (shouldVacuum) {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      db.exec("VACUUM");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      vacuumed = true;
    }
  } finally {
    db.close();
  }

  const bytesAfter = await measureClaudeMemDatabaseSize(dbPath);
  return {
    deletedObservations,
    ...(options.project?.trim()
      ? { deletedPrompts, deletedSummaries }
      : {}),
    deletedToolUses,
    vacuumed,
    bytesBefore,
    bytesAfter,
    reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
    ...(options.project?.trim() ? { project: options.project.trim() } : {}),
  };
}
