import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CoreErrorType,
  REQUEST_DOC_EDIT_TOOL_NAME,
  SessionEventType,
  createRootTraceContext,
  createSessionId,
  type PermissionBrokerPort,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
} from "@zcode/contracts";
import { createNodeFileSystemAdapter } from "../../adapters/src/fs/index.js";
import {
  classifyIntentDocMutation,
  isIntentDocEditAllowedExtension,
  validateIntentDocEditTarget,
} from "../src/permission/doc-edit-policy.js";
import { createManualPermissionBroker } from "../src/permission/broker.js";
import { PermissionService, type PermissionToolCapability } from "../src/permission/service.js";
import { requestDocEditForRuntime } from "../src/runtime/methods/doc-edit.js";
import { resolveTimeoutMs } from "../src/tool/executor/timeout.js";
import { builtInTools } from "../src/tool/handlers/index.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function makeWorkspace(prefix: string): { root: string; workspace: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  return { root, workspace };
}

function realPosixPath(path: string) {
  return realpathSync
    .native(path)
    .split(process.platform === "win32" ? "\\" : "/")
    .join("/");
}

const writeCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  readOnly: false,
  riskLevel: "medium",
  sideEffectScope: "workspace",
};

describe("Intent document edit policy (pure)", () => {
  it("accepts only the exact document extension whitelist (case-insensitive)", () => {
    for (const allowed of ["a.md", "A.MDX", "notes.txt", "diagram.mmd", "flow.mermaid"]) {
      expect(isIntentDocEditAllowedExtension(allowed), allowed).toBe(true);
    }
    for (const denied of [
      "a.html",
      "a.htm",
      "a.svg",
      "a.ts",
      "a.json",
      "a.yaml",
      "a.toml",
      "README",
    ]) {
      expect(isIntentDocEditAllowedExtension(denied), denied).toBe(false);
    }
  });

  it("validates targets inside workspaceRoot and computes objective disk actions", () => {
    const { workspace } = makeWorkspace("zcode-doc-policy-");
    mkdirSync(join(workspace, "docs"), { recursive: true });
    writeFileSync(join(workspace, "docs", "existing.md"), "# Existing\n");
    const base = { workingDirectory: workspace, workspaceRoot: workspace };
    const create = validateIntentDocEditTarget({
      ...base,
      rawPath: "docs/new.md",
      operation: "upsert",
    });
    expect(create).toMatchObject({ ok: true, actualAction: "create", displayPath: "docs/new.md" });
    const modify = validateIntentDocEditTarget({
      ...base,
      rawPath: "docs/existing.md",
      operation: "upsert",
    });
    expect(modify).toMatchObject({
      ok: true,
      actualAction: "modify",
      displayPath: "docs/existing.md",
    });
    const del = validateIntentDocEditTarget({
      ...base,
      rawPath: "docs/existing.md",
      operation: "delete",
    });
    expect(del).toMatchObject({ ok: true, actualAction: "delete" });
    // Delete missing target rejected before any card.
    expect(
      validateIntentDocEditTarget({ ...base, rawPath: "docs/missing.md", operation: "delete" }).ok,
    ).toBe(false);
    // Directory target rejected.
    expect(validateIntentDocEditTarget({ ...base, rawPath: "docs", operation: "upsert" }).ok).toBe(
      false,
    );
    expect(
      validateIntentDocEditTarget({ ...base, rawPath: "../outside.md", operation: "upsert" }),
    ).toMatchObject({
      ok: true,
      outsideWorkspace: true,
      displayPath: join(workspace, "..", "outside.md").replaceAll("\\", "/"),
    });
    expect(validateIntentDocEditTarget({ ...base, rawPath: ".", operation: "upsert" }).ok).toBe(
      false,
    );
    for (const rawPath of ["docs/code.ts", "docs/page.html", "docs/config.json", "docs/README"]) {
      expect(validateIntentDocEditTarget({ ...base, rawPath, operation: "upsert" })).toMatchObject({
        ok: true,
        actualAction: "create",
        displayPath: rawPath,
        isSymbolicLink: false,
      });
    }
    for (const rawPath of [
      ".zcode/settings.json",
      ".claude/hooks.json",
      ".mcp.json",
      ".git/config",
    ]) {
      expect(validateIntentDocEditTarget({ ...base, rawPath, operation: "upsert" })).toMatchObject({
        ok: true,
        isSecurityConfig: true,
      });
    }
    // Null byte rejected.
    expect(
      validateIntentDocEditTarget({ ...base, rawPath: "docs/a\0.md", operation: "upsert" }).ok,
    ).toBe(false);
  });

  it("marks junction targets outside the workspace without mislabeling a linked workspace root", () => {
    const { root, workspace } = makeWorkspace("zcode-doc-symlink-");
    const outsideDir = join(root, ".git");
    mkdirSync(outsideDir);
    const outsideFile = join(outsideDir, "config");
    writeFileSync(outsideFile, "config");
    symlinkSync(outsideDir, join(workspace, "link-dir"), "junction");
    const aliasRoot = join(root, "alias-root");
    symlinkSync(workspace, aliasRoot, "junction");
    const base = {
      workingDirectory: aliasRoot,
      workspaceRoot: aliasRoot,
      operation: "upsert" as const,
    };
    expect(validateIntentDocEditTarget({ ...base, rawPath: "link-dir/config" })).toMatchObject({
      ok: true,
      displayPath: "link-dir/config",
      outsideWorkspace: true,
      isSymbolicLink: true,
      realTargetPath: realPosixPath(outsideFile),
      symlinkUnlinkOnly: false,
      isSecurityConfig: true,
    });
    expect(validateIntentDocEditTarget({ ...base, rawPath: "normal.json" })).toMatchObject({
      ok: true,
      isSymbolicLink: false,
      outsideWorkspace: false,
    });
    expect(validateIntentDocEditTarget({ ...base, rawPath: "link-dir" }).ok).toBe(false);
  });

  it("classifies approved / approval_required / not_doc mutations", () => {
    const { workspace } = makeWorkspace("zcode-doc-classify-");
    mkdirSync(join(workspace, "docs"), { recursive: true });
    writeFileSync(join(workspace, "docs", "a.md"), "a");
    const approved = validateIntentDocEditTarget({
      rawPath: "docs/a.md",
      operation: "upsert",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    if (!approved.ok) throw new Error("expected valid target");
    const base = {
      toolName: "Write",
      input: { file_path: join(workspace, "docs", "a.md"), content: "x" },
      workingDirectory: workspace,
      workspaceRoot: workspace,
    };
    expect(
      classifyIntentDocMutation({ ...base, approvedDocPathKeys: [approved.realPathKey] }),
    ).toBe("approved");
    expect(classifyIntentDocMutation({ ...base, approvedDocPathKeys: [] })).toBe(
      "approval_required",
    );
    expect(
      classifyIntentDocMutation({
        ...base,
        input: { file_path: join(workspace, "docs", "code.ts"), content: "x" },
      }),
    ).toBe("not_doc");
    expect(
      classifyIntentDocMutation({
        ...base,
        input: { file_path: join(workspace, "docs", "p.html"), content: "x" },
      }),
    ).toBe("not_doc");
    expect(
      classifyIntentDocMutation({
        ...base,
        runtimeScope: "subagent",
        approvedDocPathKeys: [approved.realPathKey],
      }),
    ).toBe("not_doc");
  });
});

describe("PermissionService Intent document gate", () => {
  it.each(["declared", "real"])(
    "honors %s path deny rules in native and external permissions even after approval",
    (which) => {
      const { workspace } = makeWorkspace("zcode-file-deny-");
      const protectedDir = join(workspace, "protected");
      mkdirSync(protectedDir);
      const filePath = join(protectedDir, "settings.json");
      writeFileSync(filePath, "{}");
      symlinkSync(protectedDir, join(workspace, "alias"), "junction");
      const target = validateIntentDocEditTarget({
        rawPath: filePath,
        workingDirectory: workspace,
        workspaceRoot: workspace,
        operation: "upsert",
      });
      const service = new PermissionService();
      const context = {
        governanceMode: "intent" as const,
        mode: "build" as const,
        riskLevel: "medium" as const,
        workingDirectory: workspace,
        workspaceRoot: workspace,
        toolName: "Write",
        input: { file_path: "./alias/settings.json", content: "changed" },
        intentApprovedDocPaths: target.ok ? [target.realPathKey] : [],
      };
      const rules = {
        version: 1 as const,
        deny: [
          {
            toolName: "*",
            ruleContent: which === "real" ? "protected/settings.json" : "./alias/settings.json",
          },
        ],
      };
      expect(service.checkPermission(context, writeCapability, rules)).toMatchObject({
        decision: "deny",
        ruleId: "rule.project.deny",
      });
      expect(
        service.checkPermission(context, writeCapability, rules, {
          evaluateRules: () => false,
          suggestedPermissionUpdates: [],
        }),
      ).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
      expect(service.checkExternalRulePolicy(context, rules)).toMatchObject({
        decision: "deny",
        ruleId: "rule.project.deny",
      });
    },
  );

  it("denies unapproved document writes with docEditApprovalRequired and allows approved paths", () => {
    const { workspace } = makeWorkspace("zcode-doc-perm-");
    mkdirSync(join(workspace, "docs"), { recursive: true });
    writeFileSync(join(workspace, "docs", "a.md"), "a");
    const service = new PermissionService();
    const base = {
      governanceMode: "intent" as const,
      mode: "build" as const,
      riskLevel: "medium" as const,
      workingDirectory: workspace,
      workspaceRoot: workspace,
    };
    const target = validateIntentDocEditTarget({
      rawPath: "docs/a.md",
      operation: "upsert",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    if (!target.ok) throw new Error("expected valid target");
    const unapproved = service.checkPermission(
      {
        ...base,
        toolName: "Write",
        input: { file_path: join(workspace, "docs", "a.md"), content: "b" },
      },
      writeCapability,
    );
    expect(unapproved).toMatchObject({
      decision: "deny",
      ruleId: "mode.intent.docEditApprovalRequired",
      reasonCode: "intentDocEditApprovalRequired",
    });
    const approved = service.checkPermission(
      {
        ...base,
        toolName: "Write",
        input: { file_path: join(workspace, "docs", "a.md"), content: "b" },
        intentApprovedDocPaths: [target.realPathKey],
      },
      writeCapability,
    );
    expect(approved).toMatchObject({ decision: "allow", ruleId: "mode.intent.docEditApproved" });
    // Project deny rules still win over the approved whitelist.
    const deniedByProject = service.checkPermission(
      {
        ...base,
        toolName: "Write",
        input: { file_path: join(workspace, "docs", "a.md"), content: "b" },
        intentApprovedDocPaths: [target.realPathKey],
      },
      writeCapability,
      { version: 1, deny: [{ toolName: "Write", ruleContent: join(workspace, "docs", "a.md") }] },
    );
    expect(deniedByProject).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
    // Project ask rules still win over the approved whitelist.
    const askByProject = service.checkPermission(
      {
        ...base,
        toolName: "Write",
        input: { file_path: join(workspace, "docs", "a.md"), content: "b" },
        intentApprovedDocPaths: [target.realPathKey],
      },
      writeCapability,
      { version: 1, ask: [{ toolName: "Write", ruleContent: join(workspace, "docs", "a.md") }] },
    );
    expect(askByProject).toMatchObject({ decision: "ask", ruleId: "rule.project.ask" });
    // Non-document targets still use directProjectMutationDenied.
    const code = service.checkPermission(
      { ...base, toolName: "Write", input: { file_path: join(workspace, "src.ts"), content: "b" } },
      writeCapability,
    );
    expect(code).toMatchObject({
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });
});

describe("RequestDocEdit end-to-end in AgentRuntime", () => {
  interface HarnessOptions {
    workspace: string;
    broker: (
      request: PermissionBrokerRequest,
    ) => Promise<PermissionBrokerResult> | PermissionBrokerResult;
    turns: Array<Array<{ id: string; name: string; input: Record<string, unknown> }>>;
    governanceMode?: "native" | "intent";
    onStep?: (index: number) => void;
    sessionStore?: ReturnType<typeof createTestSessionStore>;
  }

  function createHarness(options: HarnessOptions) {
    const requests: PermissionBrokerRequest[] = [];
    const events = createTestSessionEventStore();
    const sessionStore = options.sessionStore ?? createTestSessionStore();
    let step = 0;
    let firstTurn = true;
    const runtime = createTestAgentRuntime(
      createSessionId(`intent-doc-edit-${Date.now()}-${Math.random()}`),
      {
        mode: "yolo",
        governanceMode: options.governanceMode ?? "intent",
        workingDirectory: options.workspace,
      },
      {
        eventStore: events,
        fileSystemPort: createNodeFileSystemAdapter(),
        sessionStore: sessionStore as never,
        permissionBroker: {
          async requestPermission(request) {
            requests.push(request);
            return await options.broker(request);
          },
        },
        modelFactory: createTestModelFactory({
          async generateText() {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            options.onStep?.(step);
            if (firstTurn && step < options.turns.length) {
              const calls = options.turns[step] ?? [];
              step += 1;
              if (calls.length > 0) {
                return { finishReason: "tool-calls", text: "", usage, toolCalls: calls };
              }
            }
            firstTurn = false;
            return { finishReason: "stop", text: "done", usage };
          },
        }),
      },
    );
    return { runtime, requests, events, sessionStore };
  }

  function createTestSessionStore() {
    const sessions = new Map<string, any>();
    const projectPermissions = new Map<string, any>();
    return {
      projectPermissions,
      async createSession(input: any) {
        const session = {
          ...input,
          taskType: input.taskType ?? "interactive",
          time: { created: Date.now(), updated: Date.now() },
        };
        sessions.set(input.id, session);
        return session;
      },
      async updateSession(input: any) {
        const current = sessions.get(input.id) ?? input;
        const next = { ...current, ...input };
        sessions.set(input.id, next);
        return next;
      },
      async getSession(id: string) {
        return sessions.get(id) ?? null;
      },
      async listSessions() {
        return [...sessions.values()];
      },
      async getProjectPermission(projectId: string) {
        return projectPermissions.get(projectId) ?? null;
      },
      async saveProjectPermission(input: any) {
        projectPermissions.set(input.projectID, input.permission);
        return input.permission;
      },
      async saveMessage() {},
      async removeMessage() {},
      async savePart() {},
      async removePart() {},
      async messages() {
        return [];
      },
      async readTodos() {
        return [];
      },
      async updateTodos() {},
      async sessionEntries() {
        return [];
      },
      async saveSessionEntry() {},
    };
  }

  it("approves standalone HTML, config, source, extensionless and external files in one card", async () => {
    const { root, workspace } = makeWorkspace("zcode-file-batch-");
    const paths = ["lesson.html", "config.json", "fix.ts", "README"].map((name) =>
      join(workspace, name),
    );
    paths.push(join(root, "outside.txt"));
    const { runtime, requests } = createHarness({
      workspace,
      broker: () => ({ decision: "allow" }),
      turns: [
        paths.map((path, index) => ({
          id: `unapproved-${index}`,
          name: "Write",
          input: { file_path: path, content: "unapproved" },
        })),
        [
          {
            id: "batch",
            name: REQUEST_DOC_EDIT_TOOL_NAME,
            input: {
              reason: "Change files",
              files: paths.map((path) => ({ path, operation: "upsert", summary: "Create file" })),
            },
          },
        ],
        paths.map((path, index) => ({
          id: `write-${index}`,
          name: "Write",
          input: { file_path: path, content: "approved\n" },
        })),
        paths.map((path, index) => ({
          id: `edit-${index}`,
          name: "Edit",
          input: { file_path: path, old_string: "approved", new_string: "updated" },
        })),
      ],
    });
    await runtime.executeTurn("change files");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.docEdit?.items).toMatchObject(
      paths.map((path) => ({ path, action: "create" })),
    );
    expect(requests[0]?.docEdit?.items.at(-1)).toMatchObject({ outsideWorkspace: true });
    for (const path of paths) expect(readFileSync(path, "utf8"), path).toBe("updated\n");
  });

  it("unlinks an approved leaf symlink and deletes an approved file beneath a junction", async (context) => {
    const { root, workspace } = makeWorkspace("zcode-file-unlink-");
    const target = join(root, "keep.json");
    const alias = join(workspace, "leaf.json");
    const dangling = join(workspace, "dangling.json");
    const missing = join(root, "missing.json");
    writeFileSync(target, "keep");
    try {
      symlinkSync(target, alias, "file");
      symlinkSync(missing, dangling, "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        context.skip("Windows does not permit file symlinks for this process");
      }
      throw error;
    }
    expect(
      validateIntentDocEditTarget({
        rawPath: dangling,
        workingDirectory: workspace,
        workspaceRoot: workspace,
        operation: "upsert",
      }).ok,
    ).toBe(false);
    const deleteTarget = join(root, "remove.json");
    writeFileSync(deleteTarget, "delete");
    symlinkSync(root, join(workspace, "junction"), "junction");
    const targetDisplay = realPosixPath(target);
    const missingDisplay = `${realPosixPath(root)}/missing.json`;
    const deleteDisplay = realPosixPath(deleteTarget);
    const paths = [alias, dangling, join(workspace, "junction", "remove.json")];
    const { runtime, requests } = createHarness({
      workspace,
      broker: (request) => ({
        decision: "allow",
        approvedDocPaths: request.docEdit?.items.map((item) => item.path),
      }),
      turns: [
        [
          {
            id: "delete",
            name: REQUEST_DOC_EDIT_TOOL_NAME,
            input: {
              reason: "Remove files",
              files: paths.map((path) => ({
                path,
                operation: "delete",
                summary: "Remove selected item",
              })),
            },
          },
        ],
      ],
    });
    await runtime.executeTurn("remove files");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.docEdit?.items).toMatchObject([
      {
        path: alias,
        symlinkUnlinkOnly: true,
        outsideWorkspace: true,
        isSymbolicLink: true,
        realTargetPath: targetDisplay,
      },
      {
        path: dangling,
        symlinkUnlinkOnly: true,
        outsideWorkspace: true,
        isSymbolicLink: true,
        realTargetPath: missingDisplay,
      },
      {
        path: paths[2],
        outsideWorkspace: true,
        isSymbolicLink: true,
        realTargetPath: deleteDisplay,
      },
    ]);
    expect(requests[0]?.docEdit?.items[2]).not.toHaveProperty("symlinkUnlinkOnly");
    expect(() => lstatSync(alias)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    expect(() => lstatSync(dangling)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    expect(existsSync(deleteTarget)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("keep");
  });

  it("pre-checks reject duplicate, missing delete, directories and >20 items with zero prompts", async () => {
    const { workspace } = makeWorkspace("zcode-doc-precheck-");
    mkdirSync(join(workspace, "docs"), { recursive: true });
    writeFileSync(join(workspace, "docs", "a.md"), "a");
    writeFileSync(join(workspace, "docs", "code.ts"), "export {};");
    const cases: Array<{ files: Array<Record<string, unknown>> }> = [
      { files: [{ path: "docs/a\0.md", operation: "upsert", summary: "invalid path" }] },
      {
        files: [
          { path: "docs/a.md", operation: "upsert", summary: "one" },
          { path: join(workspace, "docs", "a.md"), operation: "upsert", summary: "dup" },
        ],
      },
      { files: [{ path: "docs/missing.md", operation: "delete", summary: "delete missing" }] },
      {
        files: Array.from({ length: 21 }, (_, i) => ({
          path: `docs/f${i}.md`,
          operation: "upsert",
          summary: "x",
        })),
      },
      { files: [{ path: "docs", operation: "upsert", summary: "dir" }] },
    ];
    for (const testCase of cases) {
      const { runtime, requests } = createHarness({
        workspace,
        broker: () => ({ decision: "allow" }),
        turns: [
          [
            {
              id: "doc-req",
              name: REQUEST_DOC_EDIT_TOOL_NAME,
              input: { reason: "update docs", files: testCase.files },
            },
          ],
        ],
      });
      await runtime.executeTurn("try invalid doc edit");
      expect(requests).toEqual([]);
    }
  });

  it("shows one batch card with objective actions, deletes approved delete items, whitelists approved upserts and ignores forged paths", async () => {
    const { workspace } = makeWorkspace("zcode-doc-e2e-");
    mkdirSync(join(workspace, "docs"), { recursive: true });
    writeFileSync(join(workspace, "docs", "existing.md"), "# Existing\n");
    writeFileSync(join(workspace, "docs", "old.md"), "# Old\n");
    writeFileSync(join(workspace, "docs", "keep.md"), "# Keep\n");
    const outsidePath = join(workspace, "..", "outside.md");
    const { runtime, requests } = createHarness({
      workspace,
      turns: [
        [
          {
            id: "doc-req-1",
            name: REQUEST_DOC_EDIT_TOOL_NAME,
            input: {
              reason: "整理文档",
              files: [
                { path: "docs/new.md", operation: "upsert", summary: "新增文档" },
                {
                  path: "docs/existing.md",
                  operation: "upsert",
                  summary: "修改现有文档",
                  details: "详细提纲",
                },
                { path: "docs/old.md", operation: "delete", summary: "删除过期文档" },
                { path: "docs/keep.md", operation: "upsert", summary: "不应批准" },
              ],
            },
          },
        ],
        [
          {
            id: "doc-write-new",
            name: "Write",
            input: { file_path: join(workspace, "docs", "new.md"), content: "# New\n" },
          },
          {
            id: "doc-edit-new",
            name: "Edit",
            input: {
              file_path: join(workspace, "docs", "new.md"),
              old_string: "# New",
              new_string: "# Newer",
            },
          },
          {
            id: "doc-write-keep",
            name: "Write",
            input: { file_path: join(workspace, "docs", "keep.md"), content: "# Changed\n" },
          },
          {
            id: "doc-write-code",
            name: "Write",
            input: { file_path: join(workspace, "docs", "code.ts"), content: "export {};" },
          },
        ],
      ],
      broker: (request) => {
        expect(request.ruleId).toBe("mode.intent.docEdit");
        expect(request.optionsPolicy).toBe("doc-edit-batch");
        expect(request.approvalMode).toBe("user-once");
        expect(request.docEdit?.reason).toBe("整理文档");
        expect(request.docEdit?.items.map((item) => item.action)).toEqual([
          "create",
          "modify",
          "delete",
          "modify",
        ]);
        expect(request.docEdit?.items.map((item) => item.displayPath)).toEqual([
          "docs/new.md",
          "docs/existing.md",
          "docs/old.md",
          "docs/keep.md",
        ]);
        // 部分勾选：批准 new.md / existing.md / old.md，不批准 keep.md；同时伪造候选外路径。
        return {
          decision: "allow",
          approvedDocPaths: [
            join(workspace, "docs", "new.md"),
            join(workspace, "docs", "existing.md"),
            join(workspace, "docs", "old.md"),
            outsidePath,
            "../outside.md",
          ],
        };
      },
    });
    await runtime.executeTurn("整理文档");
    expect(requests).toHaveLength(1);
    // 获批 delete 项由 Core 直接物理删除，不入写白名单；未勾选/伪造路径零副作用。
    expect(existsSync(join(workspace, "docs", "old.md"))).toBe(false);
    expect(existsSync(join(workspace, "docs", "keep.md"))).toBe(true);
    expect(existsSync(outsidePath)).toBe(false);
    // 获批 upsert 项可连续 Write + 多次 Edit 放行；未勾选文档硬拒绝；代码仍 directProjectMutationDenied。
    expect(readFileSync(join(workspace, "docs", "new.md"), "utf8")).toContain("# Newer");
    expect(readFileSync(join(workspace, "docs", "keep.md"), "utf8")).toBe("# Keep\n");
    expect(existsSync(join(workspace, "docs", "code.ts"))).toBe(false);
    const events = await (runtime as any).sessionEventStore
      ?.getEvents?.(runtime.sessionId)
      .catch(() => undefined);
    void events;
    // 轮末只清精确路径白名单；下一轮仍须申报，但常规修改可以免弹。
    expect(runtime.getIntentApprovedDocPaths?.()).toEqual([]);
  });

  it("returns denied on deny with feedback and keeps approved paths empty", async () => {
    const { workspace } = makeWorkspace("zcode-doc-deny-");
    writeFileSync(join(workspace, "a.md"), "# A\n");
    const { runtime, requests } = createHarness({
      workspace,
      turns: [
        [
          {
            id: "doc-deny",
            name: REQUEST_DOC_EDIT_TOOL_NAME,
            input: {
              reason: "update",
              files: [{ path: "a.md", operation: "upsert", summary: "edit" }],
            },
          },
        ],
      ],
      broker: () => ({ decision: "deny", reason: "请先不要改" }),
    });
    await runtime.executeTurn("edit doc");
    expect(requests).toHaveLength(1);
    expect(readFileSync(join(workspace, "a.md"), "utf8")).toBe("# A\n");
    expect(runtime.getIntentApprovedDocPaths?.()).toEqual([]);
  });

  it("accumulates approved paths without a second card and keeps continuation across turns", async () => {
    const { workspace } = makeWorkspace("zcode-doc-accumulate-");
    mkdirSync(join(workspace, "docs"), { recursive: true });
    let brokerCalls = 0;
    const { runtime, requests } = createHarness({
      workspace,
      turns: [
        [
          {
            id: "doc-1",
            name: REQUEST_DOC_EDIT_TOOL_NAME,
            input: {
              reason: "first",
              files: [{ path: "docs/a.md", operation: "upsert", summary: "a" }],
            },
          },
        ],
        [
          {
            id: "doc-2",
            name: REQUEST_DOC_EDIT_TOOL_NAME,
            input: {
              reason: "second",
              files: [{ path: "docs/b.md", operation: "upsert", summary: "b" }],
            },
          },
        ],
        [
          {
            id: "w-a",
            name: "Write",
            input: { file_path: join(workspace, "docs", "a.md"), content: "a" },
          },
          {
            id: "w-b",
            name: "Write",
            input: { file_path: join(workspace, "docs", "b.md"), content: "b" },
          },
        ],
      ],
      broker: () => {
        brokerCalls += 1;
        return { decision: "allow" };
      },
    });
    await runtime.executeTurn("two batches");
    expect(brokerCalls).toBe(1);
    expect(requests).toHaveLength(1);
    expect(existsSync(join(workspace, "docs", "a.md"))).toBe(true);
    expect(existsSync(join(workspace, "docs", "b.md"))).toBe(true);
    expect(runtime.getIntentApprovedDocPaths?.()).toEqual([]);
    await runtime.executeTurn("continue the same task");
    const followUp = await requestDocEditForRuntime(
      runtime as never,
      {
        reason: "finish the task",
        files: [
          { path: "docs/c.ts", operation: "upsert", summary: "finish code" },
          { path: "docs/d.md", operation: "upsert", summary: "finish docs" },
        ],
      },
      { traceContext: createRootTraceContext({ sessionId: runtime.sessionId }) },
    );
    expect(followUp).toMatchObject({
      status: "approved",
      approvedUpsertPaths: ["docs/c.ts", "docs/d.md"],
      message: expect.stringContaining("Automatically approved"),
    });
    expect(requests).toHaveLength(1);
    expect(runtime.getIntentApprovedDocPaths()).toEqual([
      // 修复原因：Windows 的 realpath 键使用反斜杠，跨平台断言必须同时匹配 `/` 与 `\\`。
      expect.stringMatching(/[\\/]docs[\\/]c[.]ts$/),
      expect.stringMatching(/[\\/]docs[\\/]d[.]md$/),
    ]);
    expect(existsSync(join(workspace, "docs", "c.ts"))).toBe(false);
  });

  it.each([
    ["delete", "delete-me.md", "delete", { action: "delete" }],
    ["outside", "../outside.md", "upsert", { outsideWorkspace: true }],
    ["junction", "alias/linked.md", "upsert", { isSymbolicLink: true }],
    ["security config", ".mcp.json", "upsert", { isSecurityConfig: true }],
  ] as const)(
    "forces a mixed batch card for %s and revokes continuation on denial",
    async (_risk, path, operation, marker) => {
      const { workspace } = makeWorkspace("zcode-doc-continuation-risk-");
      mkdirSync(join(workspace, "target"));
      symlinkSync(join(workspace, "target"), join(workspace, "alias"), "junction");
      writeFileSync(join(workspace, "delete-me.md"), "keep");
      const { runtime, requests } = createHarness({
        workspace,
        turns: [],
        broker: (request) =>
          request.docEdit?.items.length === 2
            ? { decision: "allow", approvedDocPaths: [] }
            : { decision: "allow" },
      });
      const traceContext = createRootTraceContext({ sessionId: runtime.sessionId });
      const request = (...files: Array<{ path: string; operation: "upsert" | "delete" }>) =>
        requestDocEditForRuntime(
          runtime as never,
          {
            reason: "finish the task",
            files: files.map((file) => ({ ...file, summary: "test change" })),
          },
          { traceContext },
        );
      expect(await request({ path: "initial.md", operation: "upsert" })).toMatchObject({
        status: "approved",
      });
      expect(
        await request({ path: "safe.md", operation: "upsert" }, { path, operation }),
      ).toMatchObject({ status: "denied", approvedUpsertPaths: [] });
      expect(requests[1]?.docEdit?.items[1]).toMatchObject(marker);
      expect(existsSync(join(workspace, "delete-me.md"))).toBe(true);
      expect(await request({ path: "after-denial.md", operation: "upsert" })).toMatchObject({
        status: "approved",
      });
      expect(requests).toHaveLength(3);
    },
  );

  it("returns recoverable unavailable in Native mode without prompting", async () => {
    const { workspace } = makeWorkspace("zcode-doc-native-");
    writeFileSync(join(workspace, "a.md"), "# A\n");
    const { runtime, requests } = createHarness({
      workspace,
      governanceMode: "native",
      turns: [
        [
          {
            id: "doc-native",
            name: REQUEST_DOC_EDIT_TOOL_NAME,
            input: {
              reason: "update",
              files: [{ path: "a.md", operation: "upsert", summary: "edit" }],
            },
          },
        ],
      ],
      broker: () => ({ decision: "allow" }),
    });
    await runtime.executeTurn("native doc request");
    expect(requests).toEqual([]);
    expect(existsSync(join(workspace, "a.md"))).toBe(true);
  });

  it.each(["./alias/config.json", ".git/config.json"])(
    "rejects a denied declaration or real target before showing a card: %s",
    async (ruleContent) => {
      const { workspace } = makeWorkspace("zcode-file-preflight-deny-");
      const protectedDir = join(workspace, ".git");
      mkdirSync(protectedDir);
      const target = join(protectedDir, "config.json");
      writeFileSync(target, "original");
      symlinkSync(protectedDir, join(workspace, "alias"), "junction");
      const { runtime, requests, sessionStore } = createHarness({
        workspace,
        broker: () => ({ decision: "allow" }),
        turns: [],
      });
      await sessionStore.updateSession({
        id: runtime.sessionId,
        permission: { version: 1, scope: "session", deny: [{ toolName: "Write", ruleContent }] },
      });
      const result = await requestDocEditForRuntime(
        runtime,
        {
          reason: "Modify config",
          files: [{ path: "./alias/config.json", operation: "upsert", summary: "Modify" }],
        },
        { traceContext: createRootTraceContext({ sessionId: runtime.sessionId }) },
      );
      expect(requests).toEqual([]);
      expect(result).toMatchObject({
        status: "rejected",
        message: expect.stringContaining("Change or remove the deny rule"),
      });
      expect(result.message).toContain(realPosixPath(target));
      expect(readFileSync(target, "utf8")).toBe("original");
    },
  );

  it.each(["deny", "retarget"])(
    "rechecks %s after the user approves a deletion",
    async (change) => {
      const { root, workspace } = makeWorkspace("zcode-file-delete-recheck-");
      const originalDir = join(root, "original");
      const replacementDir = join(root, "replacement");
      const alias = join(workspace, "alias");
      for (const path of [originalDir, replacementDir]) {
        mkdirSync(path);
        writeFileSync(join(path, "target.json"), "keep");
      }
      symlinkSync(originalDir, alias, "junction");
      const { runtime, requests, sessionStore } = createHarness({
        workspace,
        turns: [],
        broker: async () => {
          if (change === "deny") {
            await sessionStore.updateSession({
              id: runtime.sessionId,
              permission: {
                version: 1,
                scope: "session",
                deny: [
                  {
                    toolName: "Write",
                    ruleContent: realPosixPath(join(originalDir, "target.json")),
                  },
                ],
              },
            });
          } else {
            unlinkSync(alias);
            symlinkSync(replacementDir, alias, "junction");
          }
          return { decision: "allow" };
        },
      });
      const result = await requestDocEditForRuntime(
        runtime,
        {
          reason: "Delete target",
          files: [{ path: "alias/target.json", operation: "delete", summary: "Delete" }],
        },
        { traceContext: createRootTraceContext({ sessionId: runtime.sessionId }) },
      );
      expect(requests).toHaveLength(1);
      expect(result).toMatchObject({ status: "partially_approved", deletedPaths: [] });
      if (change === "deny") {
        expect(result.failedDeletes?.[0]?.message).toContain("Change or remove the deny rule");
      } else {
        expect(result.rejectedPaths).toEqual(["alias/target.json"]);
      }
      for (const dir of [originalDir, replacementDir])
        expect(readFileSync(join(dir, "target.json"), "utf8")).toBe("keep");
    },
  );

  it("pre-check rejects ordinary upserts denied by project permission rules even during continuation", async () => {
    const { workspace } = makeWorkspace("zcode-doc-project-deny-");
    writeFileSync(join(workspace, "a.md"), "# A\n");
    const { runtime, requests, sessionStore } = createHarness({
      workspace,
      turns: [],
      broker: () => ({ decision: "allow" }),
    });
    await runtime.executeTurn("start task");
    const sessionId = runtime.sessionId;
    const traceContext = createRootTraceContext({ sessionId });
    const request = (path: string) =>
      requestDocEditForRuntime(
        runtime as never,
        {
          reason: "update",
          files: [{ path, operation: "upsert", summary: "edit" }],
        },
        { traceContext },
      );
    expect(await request("seed.md")).toMatchObject({ status: "approved" });
    await sessionStore.updateSession({
      id: sessionId,
      permission: {
        version: 1,
        scope: "session",
        deny: [{ toolName: "Write", ruleContent: join(workspace, "a.md") }],
      },
    });
    expect(await request("a.md")).toMatchObject({
      status: "rejected",
      message: expect.stringContaining("project deny rule"),
    });
    expect(requests).toHaveLength(1);
    expect(runtime.getIntentApprovedDocPaths()).toEqual([expect.stringMatching(/seed[.]md$/)]);
    expect(readFileSync(join(workspace, "a.md"), "utf8")).toBe("# A\n");
  });

  it("keeps RequestDocEdit tool schema byte-identical across Native <-> Intent switches", () => {
    // 静态注册且不随治理模式改写：同一份 schema 引用在两种模式下逐字节一致。
    const runtimeA = createTestAgentRuntime(
      createSessionId("intent-doc-schema-native"),
      {
        mode: "build",
        governanceMode: "native",
        workingDirectory: ".",
      },
      { eventStore: createTestSessionEventStore(), modelFactory: createTestModelFactory({}) },
    );
    const runtimeB = createTestAgentRuntime(
      createSessionId("intent-doc-schema-intent"),
      {
        mode: "build",
        governanceMode: "intent",
        workingDirectory: ".",
      },
      { eventStore: createTestSessionEventStore(), modelFactory: createTestModelFactory({}) },
    );
    const entryA = runtimeA.getToolRegistry().get(REQUEST_DOC_EDIT_TOOL_NAME);
    const entryB = runtimeB.getToolRegistry().get(REQUEST_DOC_EDIT_TOOL_NAME);
    expect(entryA).toBeDefined();
    expect(entryB).toBeDefined();
    expect(JSON.stringify(entryA?.inputSchema)).toBe(JSON.stringify(entryB?.inputSchema));
    expect(entryA?.metadata.description).toBe(entryB?.metadata.description);
    expect(JSON.stringify(entryA?.permission)).toBe(JSON.stringify(entryB?.permission));
    // Switching governance mode at runtime does not rewrite the registered entry.
    runtimeA.updateConfig({ governanceMode: "intent" });
    const afterSwitch = runtimeA.getToolRegistry().get(REQUEST_DOC_EDIT_TOOL_NAME);
    expect(JSON.stringify(afterSwitch?.inputSchema)).toBe(JSON.stringify(entryA?.inputSchema));
  });

  it("clears approved doc paths on abort and never passes them to subagents", async () => {
    const { workspace } = makeWorkspace("zcode-doc-abort-");
    const { runtime } = createHarness({
      workspace,
      turns: [],
      broker: () => ({ decision: "allow" }),
    });
    runtime.addIntentApprovedDocPaths?.(["docs/a.md"]);
    expect(runtime.getIntentApprovedDocPaths?.()).toEqual(["docs/a.md"]);
    runtime.clearIntentApprovedDocPaths?.();
    expect(runtime.getIntentApprovedDocPaths?.()).toEqual([]);
    // Switching governance mode also clears the whitelist.
    runtime.addIntentApprovedDocPaths?.(["docs/a.md"]);
    runtime.updateConfig({ governanceMode: "native" });
    expect(runtime.getIntentApprovedDocPaths?.()).toEqual([]);
  });

  it("subagent cannot inherit approved doc paths and subagent RequestDocEdit is denied", async () => {
    const { workspace } = makeWorkspace("zcode-doc-subagent-");
    mkdirSync(join(workspace, "docs"), { recursive: true });
    const { runtime } = createHarness({
      workspace,
      turns: [],
      broker: () => ({ decision: "allow" }),
    });
    runtime.addIntentApprovedDocPaths?.(["docs/a.md"]);
    expect(runtime.getIntentApprovedDocPaths?.()).toEqual(["docs/a.md"]);
    runtime.updateConfig({ governanceMode: "native" });
    expect(runtime.getIntentApprovedDocPaths?.()).toEqual([]);
    await runtime.setExecutionState({ governanceMode: "intent" });
    expect(runtime.getIntentApprovedDocPaths?.()).toEqual([]);
    // Subagent runtime never inherits approved paths and cannot use RequestDocEdit.
    const subRuntime = createTestAgentRuntime(
      createSessionId("intent-doc-subagent-child"),
      {
        mode: "yolo",
        governanceMode: "intent",
        workingDirectory: workspace,
        taskType: "subagent_child",
      },
      {
        eventStore: createTestSessionEventStore(),
        fileSystemPort: createNodeFileSystemAdapter(),
        modelFactory: createTestModelFactory({
          async generateText() {
            return {
              finishReason: "stop",
              text: "done",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        }),
      },
    );
    expect(subRuntime.getIntentApprovedDocPaths?.()).toEqual([]);
  });
});

describe("RequestDocEdit approval card waits without wall-clock timeout and aborts cleanly", () => {
  function createDocEditRuntime(
    workspace: string,
    permissionBroker: PermissionBrokerPort,
    eventStore: ReturnType<typeof createTestSessionEventStore>,
    sessionId: ReturnType<typeof createSessionId>,
  ) {
    return createTestAgentRuntime(
      sessionId,
      { mode: "yolo", governanceMode: "intent", workingDirectory: workspace },
      {
        eventStore,
        fileSystemPort: createNodeFileSystemAdapter(),
        permissionBroker,
        modelFactory: createTestModelFactory({}),
      },
    );
  }

  it("resolves no tool timeout and stays pending past 30s of virtual time, then completes on approval", async () => {
    vi.useFakeTimers();
    try {
      const { workspace } = makeWorkspace("zcode-doc-no-timeout-");
      writeFileSync(join(workspace, "a.md"), "# A\n");
      const requestDocEditToolEntry = builtInTools.find(
        (entry) => entry.metadata.name === REQUEST_DOC_EDIT_TOOL_NAME,
      );
      if (!requestDocEditToolEntry) throw new Error("RequestDocEdit tool entry missing");
      expect(resolveTimeoutMs(requestDocEditToolEntry, {}, 300_000)).toBeUndefined();

      const sessionId = createSessionId("intent-doc-no-timeout");
      const traceContext = createRootTraceContext({ sessionId });
      const eventStore = createTestSessionEventStore();
      let requestSeen: PermissionBrokerRequest | undefined;
      const manualBroker = createManualPermissionBroker({
        onRequest: (request) => {
          requestSeen = request;
        },
      });
      const permissionBroker: PermissionBrokerPort = {
        requestPermission: (request, options) => manualBroker.requestPermission(request, options),
      };
      const runtime = createDocEditRuntime(workspace, permissionBroker, eventStore, sessionId);
      const callId = "doc-no-timeout-call";
      const pending = runtime.getToolExecutor().execute(
        {
          id: callId,
          input: {
            reason: "更新文档",
            files: [{ path: "a.md", operation: "upsert", summary: "补充说明" }],
          },
          name: REQUEST_DOC_EDIT_TOOL_NAME,
        },
        { traceContext },
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(requestSeen?.toolCallId).toBe(callId);
      // 虚拟时钟推进 120s（远超原 30s TOOL_TIMEOUT）：总卡仍挂起等待用户，不抛 ToolTimeout。
      await vi.advanceTimersByTimeAsync(120_000);
      expect(manualBroker.listPendingRequests()).toHaveLength(1);
      const eventsBeforeResolve = await eventStore.getEvents(sessionId);
      expect(
        eventsBeforeResolve.some((event) => event.type === SessionEventType.ToolCallError),
      ).toBe(false);

      manualBroker.resolvePermission(requestSeen!.requestId, { decision: "allow" });
      const result = await pending;
      expect(result.success).toBe(true);
      expect(result.output).toMatchObject({ status: "approved", approvedUpsertPaths: ["a.md"] });
      expect(manualBroker.listPendingRequests()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts the pending card, emits PermissionResolved(deny) and preserves the real toolCallId", async () => {
    const { workspace } = makeWorkspace("zcode-doc-abort-card-");
    writeFileSync(join(workspace, "a.md"), "# A\n");
    const sessionId = createSessionId("intent-doc-abort-card");
    const traceContext = createRootTraceContext({ sessionId });
    const eventStore = createTestSessionEventStore();
    let signalAbortedWhenRegistered: boolean | undefined;
    const manualBroker = createManualPermissionBroker();
    const permissionBroker: PermissionBrokerPort = {
      requestPermission: (request, options) => {
        signalAbortedWhenRegistered = options?.signal?.aborted;
        return manualBroker.requestPermission(request, options);
      },
    };
    const runtime = createDocEditRuntime(workspace, permissionBroker, eventStore, sessionId);
    const toolCallId = "doc-abort-tool-call";
    const abortController = new AbortController();
    const pending = runtime.getToolExecutor().execute(
      {
        id: toolCallId,
        input: {
          reason: "更新文档",
          files: [{ path: "a.md", operation: "upsert", summary: "补充说明" }],
        },
        name: REQUEST_DOC_EDIT_TOOL_NAME,
      },
      { signal: abortController.signal, traceContext },
    );
    await vi.waitFor(() => expect(manualBroker.listPendingRequests()).toHaveLength(1));
    expect(signalAbortedWhenRegistered).toBe(false);

    abortController.abort();
    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.error?.type).toBe(CoreErrorType.ToolCancelled);
    expect(manualBroker.listPendingRequests()).toEqual([]);

    const events = await eventStore.getEvents(sessionId);
    const permissionRequested = events.filter(
      (event) => event.type === SessionEventType.PermissionRequested,
    );
    const permissionResolved = events.filter(
      (event) => event.type === SessionEventType.PermissionResolved,
    );
    expect(permissionRequested).toHaveLength(1);
    expect(permissionResolved).toHaveLength(1);
    expect((permissionRequested[0]!.payload as { toolCallId?: string }).toolCallId).toBe(
      toolCallId,
    );
    expect(permissionResolved[0]!.payload).toMatchObject({
      decision: "deny",
      toolCallId,
    });
  });
});
