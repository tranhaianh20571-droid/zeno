import type { BashReadonlyCommandPolicy } from "./bash-readonly-policy-types.js";
import {
  dockerCommandIsDangerous,
  ghCommandIsDangerous,
  zipinfoCommandIsDangerous,
} from "./bash-readonly-policy-callbacks.js";
import {
  DOCKER_INSPECT_SAFE_FLAGS,
  DOCKER_LOGS_SAFE_FLAGS,
  ZIPINFO_SAFE_FLAGS,
} from "./bash-readonly-policy-flags.js";

// 包管理器存在脚本回退、配置覆盖与联网选项；只认精确子命令和本地查询参数。
const NPM_QUERY_FLAGS = {
  "-g": "none",
  "--global": "none",
  "--json": "none",
  "-l": "none",
  "--long": "none",
} as const;
const NPM_LIST_FLAGS = {
  ...NPM_QUERY_FLAGS,
  "--all": "none",
  "-a": "none",
  "--depth": "number",
  "--parseable": "none",
  "-p": "none",
  "--omit": "string",
  "--include": "string",
  "--workspace": "string",
  "-w": "string",
  "--workspaces": "none",
  "--include-workspace-root": "none",
} as const;
const PNPM_QUERY_FLAGS = {
  "--depth": "number",
  "--json": "none",
  "--long": "none",
  "--parseable": "none",
  "-P": "none",
  "--prod": "none",
  "-D": "none",
  "--dev": "none",
  "--no-optional": "none",
  "-r": "none",
  "--recursive": "none",
  "--filter": "string",
  "-F": "string",
  "--only-projects": "none",
  "-g": "none",
  "--global": "none",
} as const;

const PIP_QUERY_FLAGS = {
  list: {
    "--format": "string",
    "--exclude": "string",
    "--exclude-editable": "none",
    "-e": "none",
    "--editable": "none",
    "-l": "none",
    "--local": "none",
    "--user": "none",
    "--path": "string",
    "--not-required": "none",
    "--disable-pip-version-check": "none",
    "--no-index": "none",
  },
  show: {
    "-f": "none",
    "--files": "none",
    "--verbose": "none",
    "-v": "none",
    "--disable-pip-version-check": "none",
  },
  freeze: {
    "--all": "none",
    "--exclude": "string",
    "--exclude-editable": "none",
    "-l": "none",
    "--local": "none",
    "--user": "none",
    "--path": "string",
    "--disable-pip-version-check": "none",
  },
} as const;

export const READONLY_MULTIWORD_POLICY_ENTRIES_CORE = [
  ...["pnpm list", "pnpm ls", "pnpm why"].map(
    (name) => [name, { safeFlags: PNPM_QUERY_FLAGS, respectsDoubleDash: false }] as const,
  ),
  ...["npm ls", "npm list"].map(
    (name) => [name, { safeFlags: NPM_LIST_FLAGS, respectsDoubleDash: false }] as const,
  ),
  ...["npm explain", "npm why", "npm root", "npm prefix"].map(
    (name) => [name, { safeFlags: NPM_QUERY_FLAGS, respectsDoubleDash: false }] as const,
  ),
  ...["pip", "pip3"].flatMap((program) =>
    Object.entries(PIP_QUERY_FLAGS).map(
      ([subcommand, safeFlags]) =>
        [`${program} ${subcommand}`, { safeFlags, respectsDoubleDash: false }] as const,
    ),
  ),
  [
    "docker inspect",
    {
      safeFlags: DOCKER_INSPECT_SAFE_FLAGS,
      additionalCommandIsDangerousCallback: dockerCommandIsDangerous,
    },
  ],
  [
    "docker logs",
    {
      safeFlags: DOCKER_LOGS_SAFE_FLAGS,
      additionalCommandIsDangerousCallback: dockerCommandIsDangerous,
    },
  ],
  [
    "gh auth status",
    {
      safeFlags: {
        "-a": "none",
        "-h": "string",
        "--active": "none",
        "--hostname": "string",
        "--json": "string",
      },
      additionalCommandIsDangerousCallback: ghCommandIsDangerous,
    },
  ],
  // Info-ZIP 只在 -Z 是第一个参数时进入 zipinfo 模式，后面的参数都按 zipinfo 解析，不会解压。
  [
    "unzip -Z",
    {
      safeFlags: ZIPINFO_SAFE_FLAGS,
      respectsDoubleDash: false,
      additionalCommandIsDangerousCallback: zipinfoCommandIsDangerous,
    },
  ],
] as const satisfies readonly (readonly [string, BashReadonlyCommandPolicy])[];
