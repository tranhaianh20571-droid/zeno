# 工作区文件树右键文件管理操作 Spec

> **状态**：2026-12-30 制定并实施。

## 1. 目标与范围

增强右侧「文件」树（`WorkspaceFileTree` / `WorkspaceFileTreeRowView`）的右键上下文菜单，补齐日常文件与目录管理能力，覆盖本地 Desktop 工作区与远端工作区的清晰边界：

1. **复制文件（本体）**：将真实文件或文件夹写入操作系统文件剪贴板（Windows / macOS / Linux 原生文件剪贴板，可直接粘贴到资源管理器、Finder、微信、桌面或本文件树）。
2. **粘贴**：读取系统文件剪贴板中的真实文件/文件夹路径，复制到目标文件夹（点击文件时目标为其所在目录；点击文件夹时目标为该文件夹）；目标重名时自动生成递增副本名，绝不静默覆盖。
3. **新建文件 / 新建文件夹**：在目标目录内创建空白文件或空目录（含非法名称、路径分隔符与工作区越界校验）。
4. **重命名**：对文件或文件夹执行原地重命名（校验同目录重名冲突与非法字符）。
5. **删除（默认移到回收站/废纸篓）**：支持文件和文件夹，经二次确认后移入系统回收站/废纸篓（桌面本地走 Electron `shell.trashItem`；不支持回收站的远端/Web 环境明确禁用或提示）。
6. **压缩 / 解压缩**：
   - 文件与文件夹支持右键**「压缩为 ZIP」**，在同级目录生成 `<名称>.zip`（重名自动追加 ` (1)` / ` (2)`，递归打包目录并跳过符号链接逃逸）。
   - 压缩包（`.zip`、`.tar.gz`、`.tgz`）支持右键**「解压缩到当前文件夹」**与**「解压到同名文件夹」**，严格防 Zip Slip 路径穿越并拒绝符号链接/绝对路径条目。

---

## 2. 架构边界与唯一所有者

```text
WorkspaceFileTree / RowView (UI, packages/ui)
  ├── OS 剪贴板与回收站（仅 Desktop 本机） ──▶ IPlatformService (packages/shared/platform.ts)
  │                                               └── Electron Main IPC (desktopMainIpcPlatform.ts)
  │                                                     ├── copyFilesToClipboard (Win/macOS/Linux native file clipboard)
  │                                                     ├── readFilePathsFromClipboard (读取剪贴板文件路径列表)
  │                                                     └── trashFile (shell.trashItem)
  └── 文件系统变更与压缩/解压（本地 & 远端共用）──▶ IFileService (packages/services/src/file/)
                                                  ├── createFile / createDirectory / renamePath
                                                  ├── copyPathsIntoDirectory (粘贴复制 + 自动去重命名)
                                                  ├── compressToZip (yazl 流式打包，含路径 containment)
                                                  └── extractArchive (.zip yauzl / .tar.gz / .tgz，防 Zip Slip)
```

### 2.1 权限与安全约束

- **工作区边界校验**：所有经 `IFileService` 执行的创建、重命名、粘贴、压缩、解压操作都必须显式传入 `workspaceRoot`，服务端使用 `resolve` + `realpath` 校验目标路径位于 `workspaceRoot` 内（防 `..` 或符号链接逃逸）；非法文件名（空名、`.`、`..`、含 `/` 或 `\`、Windows 保留字符）直接拒绝。
- **删除安全边界**：默认且仅执行**移到系统回收站**（`platform.trashFile`），执行前由 UI 弹 `ConfirmDialog` 明确展示目标文件名/目录名，且禁止删除工作区根目录本身。
- **压缩与解压安全边界**：
  - 使用仓库已有依赖 `yazl`（压缩）与 `yauzl` / Node `zlib`（解压），不引入额外第三方依赖。
  - 解压强制校验每个条目规范化后的目标路径严格位于输出目录内部（防 Zip Slip `../` 逃逸），拒绝符号链接条目，并在单包条目数与解压总字节数上设置合理安全上限。
  - 压缩跳过工作区外软链接并避免递归死循环；输出 `.zip` 重名自动递增编号，不覆盖原文件。
- **粘贴冲突处理**：复制文件或目录进入目标目录时，若目标已存在同名项（或源目录是目标目录祖先导致自我嵌套复制），前者自动生成 `<stem> - 副本<ext>` / `<name> (1)` 递增名，后者直接返回明确错误禁止死循环复制。

### 2.2 跨端与远端能力矩阵

| 操作 | Desktop 本地工作区 | Desktop 远端工作区（SSH/WSL/Docker） | Web / 手机远控 |
| :--- | :--- | :--- | :--- |
| 新建文件 / 新建文件夹 / 重命名 | 可用（`IFileService`） | 可用（若远端 `IFileService` 支持） | 随 `IFileService` 能力 |
| 压缩为 ZIP / 解压缩 | 可用（`IFileService`） | 可用（若远端 `IFileService` 支持） | 随 `IFileService` 能力 |
| 复制文件（本体）/ 粘贴 | 可用（OS 文件剪贴板） | 隐藏/不可用（远端路径不在本机） | 隐藏/不可用 |
| 删除（移到回收站） | 可用（`shell.trashItem`） | 隐藏/不可用（本机无远端回收站） | 隐藏/不可用 |

### 2.3 UI 交互与设计规范（`DESIGN.md`）

- 右键菜单分组清晰，复用现有 `ContextMenu` / `ContextMenuSub` / `ContextMenuSeparator` / `ConfirmDialog` / `Dialog` 组件与语义 CSS token。
- 所有新增菜单项、弹窗标题、占位符与成功/失败 Toast 均补齐 `zh-CN` 与 `en-US`（及其他 locale fallback）国际化文案。
- 操作完成后主动刷新受影响的目录（及父目录）树节点与搜索索引；重命名/删除当前选中项时同步更新选中态并清理已删除子树缓存。

---

## 3. 验收场景

1. 右键任意文件或文件夹点击「复制文件」，在系统资源管理器中按 `Ctrl+V` 可直接粘贴出真实文件/文件夹本体。
2. 在资源管理器或本文件树复制文件/文件夹后，右键目标文件夹（或文件）点「粘贴」，文件本体复制到目标目录内且文件树立即刷新；同目录粘贴自动生成不冲突副本名。
3. 右键「新建文件」「新建文件夹」「重命名」弹窗校验非法名称，确认后落盘并刷新文件树；重命名支持文件与文件夹。
4. 右键任意文件或文件夹点「移到回收站」，弹窗二次确认后移入系统回收站，文件树节点消失。
5. 右键文件夹或文件点「压缩为 ZIP」，生成同级 `.zip` 并刷新文件树；右键 `.zip` / `.tar.gz` / `.tgz` 点「解压到当前文件夹」或「解压到同名文件夹」，解压完成并刷新文件树。
6. `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint` 全部通过。
