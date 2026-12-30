import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BrowserWindow } from "electron";
import { shell } from "electron";
import {
  isExecutableFilePath,
  type ConfirmExecutableFileOpen,
} from "@desktop/main/file-open-apps/index.js";

type DesktopIpcLogger = {
  info?: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
};

export async function openFileUrlInDefaultApp(
  url: string,
  logger: DesktopIpcLogger,
  confirmExecutableOpen: ConfirmExecutableFileOpen,
): Promise<void> {
  try {
    const filePath = fileURLToPath(url);
    await openPathInDefaultApp(filePath, logger, confirmExecutableOpen);
  } catch (error) {
    logger.warn("[open-external] file URL 打开失败", {
      url,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function openPathInDefaultApp(
  rawPath: string,
  logger: DesktopIpcLogger,
  confirmExecutableOpen: ConfirmExecutableFileOpen,
): Promise<{ success: boolean; error?: string; cancelled?: boolean }> {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    const error = "empty path";
    logger.warn("[open-external] 本地文件打开失败", { path: rawPath, error });
    return { success: false, error };
  }

  const normalized = normalize(trimmed);
  let target = normalized;
  try {
    target = await realpath(normalized);
  } catch {
    // 路径不存在或无法解析时仍尝试用规范化后的原路径，让系统返回更具体的错误。
  }

  // 系统默认打开会直接执行 .terminal/.command/.bat 等文件；先让用户确认。取消不是失败。
  if ((await isExecutableFilePath(target)) && !(await confirmExecutableOpen(target))) {
    logger.info?.("[open-external] 用户取消打开可执行类文件", { path: target });
    return { success: true, cancelled: true };
  }

  try {
    const error = await shell.openPath(target);
    if (error) {
      logger.warn("[open-external] 本地文件打开失败", { path: target, error });
      return { success: false, error };
    }
    logger.info?.("[open-external] 本地文件打开成功", { path: target });
    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("[open-external] 本地文件打开失败", { path: target, error: message });
    return { success: false, error: message };
  }
}

export async function openPathInFileManager(
  rawPath: string,
  logger: DesktopIpcLogger,
): Promise<{ success: boolean; error?: string }> {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    return { success: false, error: "empty path" };
  }
  const normalized = normalize(trimmed);
  let target = normalized;
  try {
    target = await realpath(normalized);
  } catch {
    // 路径不存在或无法解析时仍尝试用规范化后的原路径打开，便于定位权限等问题。
  }

  if (process.platform === "darwin") {
    return openDarwinPathInFileManager(target, logger);
  }

  const error = await shell.openPath(target);
  if (error) {
    logger.warn("[open-in-file-manager] shell.openPath 失败", {
      path: target,
      error,
    });
    return { success: false, error };
  }
  return { success: true };
}

export async function captureWindowScreenshot(senderWindow: BrowserWindow | null) {
  if (!senderWindow || senderWindow.isDestroyed()) {
    return null;
  }

  // 报错横幅里的反馈需要带上用户看到的现场。
  // 这里在 main 进程截当前窗口，避免 renderer 走屏幕录制权限或只能截到局部 DOM。
  const image = await senderWindow.webContents.capturePage();
  const buffer = image.toPNG();
  return {
    dataBase64: buffer.toString("base64"),
    filename: `zcode-error-${new Date().toISOString().replace(/[:.]/g, "-")}.png`,
    contentType: "image/png",
    size: buffer.byteLength,
  };
}

async function openDarwinPathInFileManager(target: string, logger: DesktopIpcLogger) {
  const runOpen = (args: string[]) =>
    new Promise<void>((resolve, reject) => {
      execFile("open", args, (error) => (error ? reject(error) : resolve()));
    });

  try {
    await runOpen([target]);
    return { success: true };
  } catch (firstError) {
    try {
      await runOpen(["-a", "Finder", target]);
      return { success: true };
    } catch (finderError) {
      const shellMessage = await shell.openPath(target);
      if (!shellMessage) {
        return { success: true };
      }
      logger.warn("[open-in-file-manager] macOS 打开目录均失败", {
        path: target,
        shellMessage,
        firstError: firstError instanceof Error ? firstError.message : String(firstError),
        finderError: finderError instanceof Error ? finderError.message : String(finderError),
      });
      return { success: false, error: shellMessage };
    }
  }
}

function runExecFile(
  file: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function parseUriList(raw: string): string[] {
  const result: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    try {
      if (trimmed.startsWith("file://")) {
        result.push(fileURLToPath(trimmed));
      }
    } catch {
      // 跳过非法 URI 条目。
    }
  }
  return result;
}

/**
 * 将真实文件/文件夹路径写入操作系统文件剪贴板（支持粘贴到资源管理器 / Finder / 聊天工具）。
 */
export async function copyFilesToOsClipboard(
  rawPaths: unknown,
  logger: DesktopIpcLogger,
): Promise<{ success: boolean; error?: string }> {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    return { success: false, error: "empty paths" };
  }
  const resolvedPaths: string[] = [];
  for (const entry of rawPaths) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || !isAbsolute(trimmed)) continue;
    try {
      const normalized = normalize(trimmed);
      await stat(normalized);
      resolvedPaths.push(normalized);
    } catch (error) {
      logger.warn("[file-clipboard] 目标文件不存在或不可读", {
        path: trimmed,
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (resolvedPaths.length === 0) {
    return { success: false, error: "no valid paths" };
  }
  try {
    if (process.platform === "win32") {
      // 使用 UTF-16LE EncodedCommand + UTF-8 Base64 JSON 传参，彻底避免中文路径、引号与方括号注入。
      const pathsB64 = Buffer.from(JSON.stringify(resolvedPaths), "utf8").toString("base64");
      const script = [
        "$ErrorActionPreference = 'Stop'",
        `$json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${pathsB64}'))`,
        "$paths = @(ConvertFrom-Json -InputObject $json)",
        "Set-Clipboard -LiteralPath $paths",
      ].join("\n");
      await runExecFile("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-EncodedCommand",
        encodePowerShellCommand(script),
      ]);
      return { success: true };
    }
    if (process.platform === "darwin") {
      const listExpr = resolvedPaths
        .map((filePath) => {
          const escaped = filePath.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
          return `(POSIX file "${escaped}")`;
        })
        .join(", ");
      await runExecFile("osascript", ["-e", `set the clipboard to {${listExpr}}`]);
      return { success: true };
    }
    const uriList = resolvedPaths.map((filePath) => pathToFileURL(filePath).href).join("\n");
    try {
      await runExecFile("wl-copy", ["--type", "text/uri-list", uriList]);
      return { success: true };
    } catch {
      return await new Promise((resolve) => {
        const child = execFile("xclip", ["-selection", "clipboard", "-t", "text/uri-list"], (err) => {
          if (err) resolve({ success: false, error: err.message });
          else resolve({ success: true });
        });
        child.stdin?.end(uriList, "utf8");
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("[file-clipboard] 写入系统文件剪贴板失败", { error: message });
    return { success: false, error: message };
  }
}

/**
 * 读取操作系统文件剪贴板中的真实文件/文件夹绝对路径列表。
 */
export async function readFilePathsFromOsClipboard(logger: DesktopIpcLogger): Promise<string[]> {
  try {
    if (process.platform === "win32") {
      const script = [
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
        "Add-Type -AssemblyName System.Windows.Forms",
        "$list = [System.Windows.Forms.Clipboard]::GetFileDropList()",
        "if ($list -and $list.Count -gt 0) { @($list) | ConvertTo-Json -Compress }",
      ].join("\n");
      const { stdout } = await runExecFile("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-EncodedCommand",
        encodePowerShellCommand(script),
      ]);
      const trimmed = stdout.trim();
      if (!trimmed) return [];
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed ? [parsed] : [];
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
      }
      return [];
    }
    if (process.platform === "darwin") {
      const script = [
        'set output to ""',
        "try",
        "  set theFiles to the clipboard as «class furl»",
        "  set output to POSIX path of theFiles",
        "on error",
        "  try",
        "    set theList to the clipboard as list",
        "    repeat with f in theList",
        '      set output to output & (POSIX path of (f as alias)) & linefeed',
        "    end repeat",
        "  end try",
        "end try",
        "return output",
      ].join("\n");
      const { stdout } = await runExecFile("osascript", ["-e", script]);
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && isAbsolute(line));
    }
    try {
      const { stdout } = await runExecFile("wl-paste", ["--type", "text/uri-list"]);
      return parseUriList(stdout);
    } catch {
      const { stdout } = await runExecFile("xclip", [
        "-o",
        "-selection",
        "clipboard",
        "-t",
        "text/uri-list",
      ]);
      return parseUriList(stdout);
    }
  } catch (error) {
    logger.warn("[file-clipboard] 读取系统文件剪贴板失败", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * 使用系统回收站/废纸篓安全移除本地文件或文件夹。
 */
export async function trashLocalFile(
  rawPath: unknown,
  logger: DesktopIpcLogger,
): Promise<{ success: boolean; error?: string }> {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed || !isAbsolute(trimmed)) {
    return { success: false, error: "invalid path" };
  }
  const target = normalize(trimmed);
  try {
    await shell.trashItem(target);
    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("[trash-file] 移入回收站失败", { path: target, error: message });
    return { success: false, error: message };
  }
}
