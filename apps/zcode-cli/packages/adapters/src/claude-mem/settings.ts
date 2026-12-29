import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CLAUDE_MEM_DEFAULT_WORKER_PORT,
  CLAUDE_MEM_LEAN_DEFAULTS,
  CLAUDE_MEM_SETTINGS_FILENAME,
  CLAUDE_MEM_WORKER_PID_FILENAME,
  CLAUDE_MEM_WORKER_PORT_FILENAME,
  CLAUDE_MEM_WORKER_TOKEN_ENV_KEY,
  CLAUDE_MEM_WORKER_URL_ENV_KEY,
  CLAUDE_MEM_ZCODE_DATA_SUBDIR,
  type ClaudeMemRulesInjectMode,
} from "@zcode/shared";
import { resolveHomeDir, resolveZcodeHome } from "@zcode/shared/node";
import type { ClaudeMemRuntimeClientOptions, ClaudeMemRuntimeState } from "./contract.js";

type SettingsRecord = Record<string, unknown>;

function asRecord(value: unknown): SettingsRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as SettingsRecord)
    : undefined;
}

function normalizePort(value: unknown): number | undefined {
  let parsed: number | undefined;
  if (typeof value === "number") parsed = value;
  else if (typeof value === "string" && /^\d+$/u.test(value.trim())) parsed = Number(value.trim());
  if (parsed === undefined || !Number.isInteger(parsed) || parsed <= 0 || parsed > 65_535) {
    return undefined;
  }
  return parsed;
}

export function resolveClaudeMemRuntimeDataDir(
  options: Pick<ClaudeMemRuntimeClientOptions, "homeDir" | "env" | "zcodeHome"> = {},
): string {
  const env = options.env ?? process.env;
  const home = resolveHomeDir(env, options.homeDir);
  return join(resolveZcodeHome(home, options), CLAUDE_MEM_ZCODE_DATA_SUBDIR);
}

export function resolveClaudeMemRuntimeSettingsPath(
  options: Pick<ClaudeMemRuntimeClientOptions, "homeDir" | "env" | "zcodeHome"> = {},
): string {
  return join(resolveClaudeMemRuntimeDataDir(options), CLAUDE_MEM_SETTINGS_FILENAME);
}

async function readSettingsFile(path: string): Promise<SettingsRecord | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return asRecord(parsed);
  } catch {
    return undefined;
  }
}

function parsePortFile(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "number" || typeof parsed === "string") return normalizePort(parsed);
    const record = asRecord(parsed);
    if (record && "port" in record) return normalizePort(record.port);
  } catch {
    // plain port files fall through to direct parsing
  }
  const direct = normalizePort(trimmed);
  if (direct !== undefined) return direct;
  const match = /"port"\s*:\s*"?(\d+)"?/u.exec(trimmed);
  return match ? normalizePort(match[1]) : undefined;
}

async function readPortFile(path: string): Promise<number | undefined> {
  try {
    return parsePortFile(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

function normalizeRulesInjectMode(value: unknown): ClaudeMemRulesInjectMode {
  return typeof value === "string" && value.trim().toLowerCase() === "smart" ? "smart" : "file";
}

function parseBooleanSetting(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return undefined;
}

function resolveRulesInjectMode(settings: SettingsRecord | undefined): ClaudeMemRulesInjectMode {
  if (!settings) return CLAUDE_MEM_LEAN_DEFAULTS.rulesInjectMode;
  const env = asRecord(settings.env);
  const raw =
    settings.CLAUDE_MEM_RULES_INJECT_MODE ??
    env?.CLAUDE_MEM_RULES_INJECT_MODE ??
    settings.rulesInjectMode;
  return raw === undefined
    ? CLAUDE_MEM_LEAN_DEFAULTS.rulesInjectMode
    : normalizeRulesInjectMode(raw);
}

function resolveSemanticInjectEnabled(settings: SettingsRecord | undefined): boolean {
  if (!settings) return CLAUDE_MEM_LEAN_DEFAULTS.semanticInjectEnabled;
  const env = asRecord(settings.env);
  return (
    parseBooleanSetting(settings.semanticInjectEnabled) ??
    parseBooleanSetting(settings.CLAUDE_MEM_SEMANTIC_INJECT) ??
    parseBooleanSetting(env?.CLAUDE_MEM_SEMANTIC_INJECT) ??
    CLAUDE_MEM_LEAN_DEFAULTS.semanticInjectEnabled
  );
}

async function resolveWorkerPort(
  settings: SettingsRecord | undefined,
  dataDir: string,
): Promise<number> {
  const portFilePort = await readPortFile(join(dataDir, CLAUDE_MEM_WORKER_PORT_FILENAME));
  if (portFilePort !== undefined) return portFilePort;
  const pidFilePort = await readPortFile(join(dataDir, CLAUDE_MEM_WORKER_PID_FILENAME));
  if (pidFilePort !== undefined) return pidFilePort;
  const env = asRecord(settings?.env);
  return (
    normalizePort(settings?.CLAUDE_MEM_WORKER_PORT) ??
    normalizePort(env?.CLAUDE_MEM_WORKER_PORT) ??
    normalizePort(settings?.workerPort) ??
    CLAUDE_MEM_DEFAULT_WORKER_PORT
  );
}

function normalizeRemoteWorkerUrl(
  rawUrl: string | undefined,
): { readonly url: string; readonly port: number } | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  const port = parsed.port
    ? normalizePort(parsed.port)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  if (port === undefined) return undefined;
  const normalized = parsed.toString().replace(/\/+$/u, "");
  return { url: normalized, port };
}

export async function resolveClaudeMemRuntimeState(
  options: ClaudeMemRuntimeClientOptions,
): Promise<ClaudeMemRuntimeState> {
  const env = options.env ?? process.env;
  const dataDir = resolveClaudeMemRuntimeDataDir(options);
  const settingsPath = join(dataDir, CLAUDE_MEM_SETTINGS_FILENAME);
  const settings = await readSettingsFile(settingsPath);
  const remoteWorker = normalizeRemoteWorkerUrl(env[CLAUDE_MEM_WORKER_URL_ENV_KEY]);
  if (remoteWorker) {
    const rawToken = env[CLAUDE_MEM_WORKER_TOKEN_ENV_KEY]?.trim();
    const workerToken =
      rawToken && !rawToken.includes("\r") && !rawToken.includes("\n") && !rawToken.includes("\0")
        ? rawToken
        : undefined;
    return {
      // 外置/隧道 Worker 由桌面本机统一托管启停，远端无本地 settings.json 也直接启用；
      // 若远端显式存在 settings.json 且 enabled === false，仍尊重显式禁用。
      enabled: settings?.enabled !== false,
      rulesInjectMode: resolveRulesInjectMode(settings),
      semanticInjectEnabled: resolveSemanticInjectEnabled(settings),
      workerPort: remoteWorker.port,
      workerUrl: remoteWorker.url,
      ...(workerToken ? { workerToken } : {}),
      dataDir,
      settingsPath,
    };
  }
  const enabled = settings !== undefined && settings.enabled !== false;
  return {
    enabled,
    rulesInjectMode: resolveRulesInjectMode(settings),
    semanticInjectEnabled: resolveSemanticInjectEnabled(settings),
    workerPort: await resolveWorkerPort(settings, dataDir),
    dataDir,
    settingsPath,
  };
}
