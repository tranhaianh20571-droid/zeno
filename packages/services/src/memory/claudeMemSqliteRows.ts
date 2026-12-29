import type { DatabaseSync } from "node:sqlite";
import type {
  ClaudeMemObservation,
  ClaudeMemObservationLookupOptions,
  ClaudeMemRecordKind,
} from "@zcode/shared";

const OBSERVATION_TABLE_CANDIDATES = [
  "observations",
  "memories",
  "memory",
  "claude_mem_observations",
] as const;

const SELF_CHECK_PROJECT = "__zeno_self_check__";
const SUMMARY_TEXT_FIELDS = [
  "request",
  "investigated",
  "learned",
  "completed",
  "next_steps",
] as const;

interface SqliteColumnInfo {
  readonly name?: unknown;
}

export function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function readChanges(result: { changes?: number | bigint }): number {
  if (typeof result.changes === "number") return result.changes;
  if (typeof result.changes === "bigint") return Number(result.changes);
  return 0;
}

export function listExistingTables(db: DatabaseSync): Set<string> {
  try {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name?: unknown }>;
    return new Set(
      rows
        .map((row) => (typeof row.name === "string" ? row.name : ""))
        .filter((name) => name.length > 0),
    );
  } catch {
    return new Set();
  }
}

export function findTableCaseInsensitive(
  tables: ReadonlySet<string>,
  target: string,
): string | undefined {
  const lower = target.toLowerCase();
  for (const name of tables) {
    if (name.toLowerCase() === lower) return name;
  }
  return undefined;
}

export function findObservationTable(db: DatabaseSync): string | null {
  let rows: unknown[];
  try {
    rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as unknown[];
  } catch {
    return null;
  }
  const names = rows
    .map((row) => (row && typeof row === "object" ? (row as { name?: unknown }).name : undefined))
    .filter((name): name is string => typeof name === "string" && name.trim().length > 0);
  for (const candidate of OBSERVATION_TABLE_CANDIDATES) {
    const matched = names.find((name) => name.toLowerCase() === candidate);
    if (matched) return matched;
  }
  return names[0] ?? null;
}

export function readColumnNames(db: DatabaseSync, table: string): string[] {
  try {
    const rows = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as
      | readonly SqliteColumnInfo[]
      | SqliteColumnInfo[];
    return rows
      .map((row) => (typeof row?.name === "string" ? row.name : undefined))
      .filter((name): name is string => Boolean(name));
  } catch {
    return [];
  }
}

export function findColumn(
  columns: readonly string[],
  candidates: readonly string[],
): string | undefined {
  for (const candidate of candidates) {
    const matched = columns.find((name) => name.toLowerCase() === candidate.toLowerCase());
    if (matched) return matched;
  }
  return undefined;
}

function maybeParseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function toOptionalString(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  return String(value);
}

function toStringList(value: unknown): string[] | undefined {
  const parsed = maybeParseJson(value);
  if (Array.isArray(parsed)) {
    const items = parsed.flatMap((item) => {
      if (typeof item === "string") return item.trim() ? [item.trim()] : [];
      if (item && typeof item === "object") return [JSON.stringify(item)];
      if (item !== null && item !== undefined) return [String(item)];
      return [];
    });
    return items.length > 0 ? items : undefined;
  }
  if (typeof parsed === "string") {
    const items = parsed
      .split(/[,\n]/u)
      .map((item) => item.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function toTimestampMs(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return undefined;
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return toTimestampMs(numeric);
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function readRowString(
  row: Record<string, unknown>,
  column: string | undefined,
): string | undefined {
  return column ? toOptionalString(row[column]) : undefined;
}

function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const line = text
    .split(/\r?\n/gu)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) return undefined;
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

function normalizeRow(
  row: Record<string, unknown>,
  columns: readonly string[],
): ClaudeMemObservation {
  const idCol = findColumn(columns, ["id", "observation_id", "memory_id", "rowid"]);
  const projectCol = findColumn(columns, ["project", "project_name", "workspace"]);
  const textCol = findColumn(columns, [
    "text",
    "content",
    "narrative",
    "summary",
    "body",
    "memory",
  ]);
  const titleCol = findColumn(columns, ["title", "subject"]);
  const subtitleCol = findColumn(columns, ["subtitle", "description"]);
  const typeCol = findColumn(columns, ["type", "kind", "category"]);
  const createdCol = findColumn(columns, [
    "created_at",
    "created_at_epoch",
    "createdAt",
    "timestamp",
  ]);
  const updatedCol = findColumn(columns, ["updated_at", "updatedAt"]);
  const narrativeCol = findColumn(columns, ["narrative"]);
  const factsCol = findColumn(columns, ["facts"]);
  const conceptsCol = findColumn(columns, ["concepts"]);
  const filesReadCol = findColumn(columns, ["files_read", "filesRead"]);
  const filesModifiedCol = findColumn(columns, ["files_modified", "filesModified"]);
  const metadataCol = findColumn(columns, ["metadata"]);

  const read = (column: string | undefined): unknown => (column ? row[column] : undefined);
  const text =
    toOptionalString(read(textCol)) ??
    toOptionalString(read(narrativeCol)) ??
    toOptionalString(read(titleCol)) ??
    "";
  const rawMetadata = maybeParseJson(read(metadataCol));
  const metadata =
    rawMetadata && typeof rawMetadata === "object" && !Array.isArray(rawMetadata)
      ? (rawMetadata as Record<string, unknown>)
      : undefined;
  const rawId = read(idCol) ?? row.rowid;
  const id = rawId === null || rawId === undefined ? "" : String(rawId);
  const observation: ClaudeMemObservation = {
    ...row,
    id,
    ...(toOptionalString(read(projectCol)) ? { project: toOptionalString(read(projectCol)) } : {}),
    ...(toOptionalString(read(typeCol)) ? { type: toOptionalString(read(typeCol)) } : {}),
    ...(toOptionalString(read(titleCol)) ? { title: toOptionalString(read(titleCol)) } : {}),
    ...(toOptionalString(read(subtitleCol))
      ? { subtitle: toOptionalString(read(subtitleCol)) }
      : {}),
    text,
    content: text,
    ...(toOptionalString(read(narrativeCol))
      ? { narrative: toOptionalString(read(narrativeCol)) }
      : {}),
    ...(toOptionalString(read(factsCol)) ? { facts: toOptionalString(read(factsCol)) } : {}),
    ...(toOptionalString(read(conceptsCol))
      ? { concepts: toOptionalString(read(conceptsCol)) }
      : {}),
    ...(toStringList(read(filesReadCol)) ? { filesRead: toStringList(read(filesReadCol)) } : {}),
    ...(toStringList(read(filesModifiedCol))
      ? { filesModified: toStringList(read(filesModifiedCol)) }
      : {}),
    ...(toTimestampMs(read(createdCol)) !== undefined
      ? { createdAt: toTimestampMs(read(createdCol)) }
      : {}),
    ...(toTimestampMs(read(updatedCol)) !== undefined
      ? { updatedAt: toTimestampMs(read(updatedCol)) }
      : {}),
    ...(metadata ? { metadata } : {}),
  };
  return observation;
}

/** 读取某张表的所有行（`SELECT *` 保持原始列键，供动态列探测归一化；表不存在或查询失败返回 null）。 */
export function selectRowsIfTableExists(
  db: DatabaseSync,
  tableName: string,
): {
  readonly table: string;
  readonly columns: readonly string[];
  readonly rows: Record<string, unknown>[];
} | null {
  const tables = listExistingTables(db);
  const table = findTableCaseInsensitive(tables, tableName);
  if (!table) return null;
  const columns = readColumnNames(db, table);
  if (columns.length === 0) return null;
  try {
    const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).all() as unknown[];
    return {
      table,
      columns,
      rows: rows.filter(
        (row): row is Record<string, unknown> => Boolean(row) && typeof row === "object",
      ),
    };
  } catch {
    return null;
  }
}

/**
 * user_prompts → 统一 ClaudeMemObservation（recordKind: "prompt", type: "prompt"）。
 * 文本优先取 prompt_text/prompt/text，标题取摘要首行。
 */
export function normalizePromptRow(
  row: Record<string, unknown>,
  columns: readonly string[],
): ClaudeMemObservation | null {
  const idCol = findColumn(columns, ["id", "prompt_id", "rowid"]);
  const rawId =
    readRowString(row, idCol) ?? (row.rowid !== undefined ? String(row.rowid) : undefined);
  if (!rawId) return null;
  const projectCol = findColumn(columns, ["project", "project_name", "workspace"]);
  const textCol = findColumn(columns, ["prompt_text", "prompt", "text", "content"]);
  const titleCol = findColumn(columns, ["title", "subject"]);
  const createdCol = findColumn(columns, [
    "created_at",
    "created_at_epoch",
    "createdAt",
    "timestamp",
  ]);
  const text = readRowString(row, textCol) ?? "";
  const title = readRowString(row, titleCol) ?? firstNonEmptyLine(text) ?? `Prompt #${rawId}`;
  const createdAt = toTimestampMs(createdCol ? row[createdCol] : undefined);
  return {
    ...row,
    id: rawId,
    recordKind: "prompt",
    type: "prompt",
    ...(readRowString(row, projectCol) ? { project: readRowString(row, projectCol) } : {}),
    title,
    text,
    content: text,
    ...(createdAt !== undefined ? { createdAt } : {}),
  } as ClaudeMemObservation;
}

/**
 * session_summaries → 统一 ClaudeMemObservation（recordKind: "summary", type: "summary"）。
 * 标题取 request 或摘要首行；正文按可读段落拼接 request/investigated/learned/completed/next_steps。
 */
export function normalizeSummaryRow(
  row: Record<string, unknown>,
  columns: readonly string[],
): ClaudeMemObservation | null {
  const idCol = findColumn(columns, ["id", "summary_id", "rowid"]);
  const rawId =
    readRowString(row, idCol) ?? (row.rowid !== undefined ? String(row.rowid) : undefined);
  if (!rawId) return null;
  const projectCol = findColumn(columns, ["project", "project_name", "workspace"]);
  const requestCol = findColumn(columns, ["request"]);
  const summaryCol = findColumn(columns, ["summary", "text", "content", "body"]);
  const createdCol = findColumn(columns, [
    "created_at",
    "created_at_epoch",
    "createdAt",
    "timestamp",
  ]);
  const parts: string[] = [];
  for (const key of SUMMARY_TEXT_FIELDS) {
    const col = findColumn(columns, [key]);
    const value = readRowString(row, col);
    if (value && !parts.some((part) => part.endsWith(value))) {
      parts.push(value);
    }
  }
  const fallbackText = readRowString(row, summaryCol);
  if (parts.length === 0 && fallbackText) parts.push(fallbackText);
  const text = parts.join("\n\n");
  const requestText = readRowString(row, requestCol);
  const title =
    firstNonEmptyLine(requestText) ?? firstNonEmptyLine(fallbackText) ?? `Summary #${rawId}`;
  const createdAt = toTimestampMs(createdCol ? row[createdCol] : undefined);
  return {
    ...row,
    id: rawId,
    recordKind: "summary",
    type: "summary",
    ...(readRowString(row, projectCol) ? { project: readRowString(row, projectCol) } : {}),
    title,
    text,
    content: text,
    ...(createdAt !== undefined ? { createdAt } : {}),
  } as ClaudeMemObservation;
}

/** 读取统一三表全部记录（observations 归一 recordKind/type，prompt 与 summary 各归各表）。 */
export function selectAllUnifiedRecordsSync(db: DatabaseSync): ClaudeMemObservation[] {
  const records: ClaudeMemObservation[] = [];
  const obsTable = findObservationTable(db);
  const obsColumns = obsTable ? readColumnNames(db, obsTable) : [];
  if (obsTable && obsColumns.length > 0) {
    try {
      const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(obsTable)}`).all() as unknown[];
      const observationRecords = rows
        .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
        .map((row) => normalizeRow(row, obsColumns));
      const normalized = observationRecords.map((observation) => ({
        ...observation,
        recordKind: "observation" as const,
        type: observation.type ?? "observation",
      }));
      records.push(...normalized);
    } catch {
      // ignore observations read failure
    }
  }
  const prompts = selectRowsIfTableExists(db, "user_prompts");
  if (prompts) {
    for (const row of prompts.rows) {
      const record = normalizePromptRow(row, prompts.columns);
      if (record) records.push(record);
    }
  }
  const summaries = selectRowsIfTableExists(db, "session_summaries");
  if (summaries) {
    for (const row of summaries.rows) {
      const record = normalizeSummaryRow(row, summaries.columns);
      if (record) records.push(record);
    }
  }
  return records;
}

export function selectAllObservationsSync(db: DatabaseSync): ClaudeMemObservation[] {
  const table = findObservationTable(db);
  if (!table) return [];
  const columns = readColumnNames(db, table);
  if (columns.length === 0) return [];
  let rows: unknown[];
  try {
    rows = db.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).all() as unknown[];
  } catch {
    return [];
  }
  return rows
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
    .map((row) => normalizeRow(row, columns));
}

export function readRecordKind(options?: ClaudeMemObservationLookupOptions): ClaudeMemRecordKind {
  return options?.recordKind ?? "observation";
}

function compareUnifiedRecordDesc(left: ClaudeMemObservation, right: ClaudeMemObservation): number {
  const leftTime = left.createdAt ?? left.updatedAt ?? 0;
  const rightTime = right.createdAt ?? right.updatedAt ?? 0;
  if (leftTime !== rightTime) return rightTime - leftTime;
  const kindOrder: Record<ClaudeMemRecordKind, number> = { observation: 0, prompt: 1, summary: 2 };
  const kindDiff =
    (kindOrder[left.recordKind ?? "observation"] ?? 0) -
    (kindOrder[right.recordKind ?? "observation"] ?? 0);
  if (kindDiff !== 0) return kindDiff;
  const leftId = Number(left.id);
  const rightId = Number(right.id);
  if (Number.isFinite(leftId) && Number.isFinite(rightId) && leftId !== rightId) {
    return rightId - leftId;
  }
  return right.id.localeCompare(left.id);
}

export function filterUnifiedRecords(
  records: readonly ClaudeMemObservation[],
  input: { readonly project?: string; readonly query?: string },
): ClaudeMemObservation[] {
  const query = input.query?.trim().toLocaleLowerCase();
  const project = input.project?.trim().toLocaleLowerCase();
  return records
    .filter((record) => {
      if (project && (record.project ?? "").trim().toLocaleLowerCase() !== project) {
        return false;
      }
      if (!query) return true;
      const haystack = [
        record.title,
        record.subtitle,
        record.text,
        record.content,
        record.narrative,
        record.facts,
        record.concepts,
        record.project,
        record.type,
      ]
        .filter((value): value is string => typeof value === "string")
        .join("\n")
        .toLocaleLowerCase();
      return haystack.includes(query);
    })
    .sort(compareUnifiedRecordDesc);
}

export function matchesSelectedType(
  record: ClaudeMemObservation,
  selectedType: string | undefined,
): boolean {
  const normalized = selectedType?.trim().toLocaleLowerCase();
  if (!normalized || normalized === "all") return true;
  const recordKind = record.recordKind ?? "observation";
  if (normalized === "prompt" || normalized === "summary" || normalized === "observation") {
    return recordKind === normalized;
  }
  return (
    recordKind === "observation" && (record.type ?? "").trim().toLocaleLowerCase() === normalized
  );
}

export function buildTypeCounts(records: readonly ClaudeMemObservation[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records) {
    const key =
      record.recordKind === "prompt"
        ? "prompt"
        : record.recordKind === "summary"
          ? "summary"
          : record.type?.trim() || "observation";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** 聚合某张表按 project 的条数与最近活跃时间；排除自检探针项目。 */
export function collectProjectStatsFromTable(
  rows: readonly Record<string, unknown>[],
  columns: readonly string[],
  target: Map<
    string,
    { observationCount: number; promptCount: number; summaryCount: number; updatedAt?: number }
  >,
  kind: ClaudeMemRecordKind,
): void {
  const projectCol = findColumn(columns, ["project", "project_name", "workspace"]);
  if (!projectCol) return;
  const createdCol = findColumn(columns, [
    "created_at",
    "created_at_epoch",
    "createdAt",
    "timestamp",
  ]);
  const updatedCol = findColumn(columns, ["updated_at", "updatedAt"]);
  for (const row of rows) {
    const project = toOptionalString(row[projectCol]);
    if (!project || project === SELF_CHECK_PROJECT) continue;
    const entry = target.get(project) ?? { observationCount: 0, promptCount: 0, summaryCount: 0 };
    if (kind === "observation") entry.observationCount += 1;
    else if (kind === "prompt") entry.promptCount += 1;
    else entry.summaryCount += 1;
    const timestamp =
      toTimestampMs(updatedCol ? row[updatedCol] : undefined) ??
      toTimestampMs(createdCol ? row[createdCol] : undefined);
    if (timestamp !== undefined && (entry.updatedAt === undefined || timestamp > entry.updatedAt)) {
      entry.updatedAt = timestamp;
    }
    target.set(project, entry);
  }
}

/**
 * 构建 SQL 表达式读取 observation 最近活跃时间（毫秒）：
 * 兼容 `last_reinforced` 为 `YYYY-MM-DD` 字符串或整数 epoch，近期被召回/去重强化的记忆自动续命。
 */
export function buildActivityEpochSql(columns: readonly string[]): string | null {
  const createdEpochCol = findColumn(columns, ["created_at_epoch", "created_at_ms"]);
  const createdAtCol = findColumn(columns, ["created_at", "timestamp"]);
  const reinforcedCol = findColumn(columns, ["last_reinforced", "last_reinforced_at"]);
  const baseExpr = createdEpochCol
    ? `COALESCE(${quoteIdentifier(createdEpochCol)}, 0)`
    : createdAtCol
      ? `COALESCE(CASE WHEN typeof(${quoteIdentifier(createdAtCol)}) IN ('integer','real') THEN CAST(${quoteIdentifier(createdAtCol)} AS INTEGER) ELSE CAST(strftime('%s', ${quoteIdentifier(createdAtCol)}) AS INTEGER) * 1000 END, 0)`
      : null;
  if (!baseExpr) return null;
  if (!reinforcedCol) return baseExpr;
  const qReinforced = quoteIdentifier(reinforcedCol);
  const reinforcedMs = `COALESCE(CASE WHEN typeof(${qReinforced}) IN ('integer','real') THEN CAST(${qReinforced} AS INTEGER) WHEN ${qReinforced} IS NOT NULL AND length(trim(${qReinforced})) > 0 THEN CAST(strftime('%s', ${qReinforced}) AS INTEGER) * 1000 ELSE 0 END, 0)`;
  return `MAX(${baseExpr}, ${reinforcedMs})`;
}
