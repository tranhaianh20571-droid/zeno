import type { EditorInfo, OpenInEditorRemoteTarget } from "@zcode/shared";
import type { IDisposable } from "@zcode/rpc";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { WorkspaceFileGitStatus, WorkspaceFileTreeRow } from "@/workspace-file-tree/model.js";

export interface WorkspaceFileTreeProps {
  workspacePath: string;
  workspaceName?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  revealPath?: string;
  temporaryExternalDirectory?: boolean;
  canOpenLocalFileManager?: boolean;
  activePreviewPath?: string | null;
  onClose?: () => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenPreview?: (source: CodeViewerSource) => void;
}

export interface WorkspaceFileTreeWatcherRegistration {
  id: string;
  subscription: IDisposable;
  unwatch: () => Promise<void>;
}

export interface WorkspaceFileTreeStickyFolderItem {
  row: WorkspaceFileTreeRow;
  index: number;
}

export interface WorkspaceFileTreeContextMenuLabels {
  addToChat: string;
  copyAbsolutePath: string;
  copyRelativePath: string;
  open: string;
  openInBrowser: string;
  openFailed: string;
  openWith: string;
  reveal: string;
  newFile: string;
  newFolder: string;
  rename: string;
  copyFile: string;
  paste: string;
  compressZip: string;
  extract: string;
  extractHere: string;
  extractToFolder: string;
  moveToTrash: string;
}

export interface WorkspaceFileTreeFileMutations {
  onNewFile: (row: WorkspaceFileTreeRow) => void;
  onNewFolder: (row: WorkspaceFileTreeRow) => void;
  onRename: (row: WorkspaceFileTreeRow) => void;
  onCopyFile: (row: WorkspaceFileTreeRow) => void;
  onPasteInto: (row: WorkspaceFileTreeRow) => void;
  onCompressZip: (row: WorkspaceFileTreeRow) => void;
  onExtractArchive: (row: WorkspaceFileTreeRow, mode: "here" | "folder") => void;
  onMoveToTrash: (row: WorkspaceFileTreeRow) => void;
}

export interface WorkspaceFileTreeEditorState {
  workspaceRemoteSessionId?: string;
  canOpenLocalFileManager: boolean;
  installedEditors: EditorInfo[];
  isRemoteWorkspaceFileTree: boolean;
  remoteTarget?: OpenInEditorRemoteTarget;
  /** 用户偏好：单击本地 .html 文件时进内置浏览器，而不是源码预览 */
  htmlClickOpensBrowser?: boolean;
}

export type WorkspaceFileGitStatusLabels = Record<WorkspaceFileGitStatus, string>;
