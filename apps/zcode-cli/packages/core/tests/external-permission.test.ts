import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeIntentApprovedDocPathKey } from "../src/permission/doc-edit-policy.js";
import { evaluateExternalPermission } from "../src/runtime/helpers/external-permission.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "zcode-external-permission-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  const experiments = join(root, "data", ".zcode", "experiments", "workspace-0123456789ab");
  const genUi = join(root, "data", ".zcode", "v2", "visualizations", "a".repeat(64));
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(experiments, { recursive: true });
  mkdirSync(genUi, { recursive: true });
  return { root, workspace, experiments, genUi };
}

describe("Antigravity ACP external permission evaluation (T3 core)", () => {
  it.each(["build", "guarded", "edit", "yolo"] as const)(
    "Native treats legacy %s as YOLO",
    (mode) => {
      const { workspace } = fixture();
      const context = {
        mode,
        governanceMode: "native" as const,
        workingDirectory: workspace,
        workspaceRoot: workspace,
      };
      expect(
        evaluateExternalPermission({
          ...context,
          toolName: "edit_file",
          kind: "edit",
          input: { FilePath: join(workspace, "src", "a.ts") },
        }),
      ).toMatchObject({ outcome: "allow", ruleId: "mode.yolo" });
      expect(
        evaluateExternalPermission({
          ...context,
          toolName: "run_command",
          kind: "execute",
          input: { CommandLine: "rm -rf ./fixture" },
          commandShell: "posix",
        }),
      ).toMatchObject({ outcome: "allow", ruleId: "mode.yolo" });
    },
  );

  it("Intent allows read-only operations and writes inside the session Gen UI directory only", () => {
    const { workspace, experiments, genUi } = fixture();
    const read = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "read_file",
      input: { FilePath: join(workspace, "src", "a.ts") },
      kind: "read",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(read).toMatchObject({ outcome: "allow", ruleId: "mode.intent.readOnly" });

    const genUiWrite = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "write_file",
      input: { FilePath: join(genUi, "prototype.html") },
      kind: "write",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      genUiOutputDirectory: genUi,
    });
    expect(genUiWrite).toMatchObject({
      outcome: "allow",
      ruleId: "mode.intent.genUiWrite",
    });

    // 外部实验目录已移除：历史遗留目录内的写入不再免审批，直接 deny。
    const legacyExperimentWrite = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "write_file",
      input: { FilePath: join(experiments, "prototype.py") },
      kind: "write",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(legacyExperimentWrite).toMatchObject({
      outcome: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("requires the file batch even when a concrete external write is marked read-only", () => {
    const { root, workspace } = fixture();
    const target = join(root, "lesson.html");
    const input = {
      mode: "yolo" as const,
      governanceMode: "intent" as const,
      toolName: "write_file",
      input: { FilePath: target },
      kind: "read",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    };
    expect(evaluateExternalPermission(input)).toMatchObject({
      outcome: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
    expect(
      evaluateExternalPermission({
        ...input,
        intentApprovedDocPaths: [
          normalizeIntentApprovedDocPathKey(join(realpathSync.native(root), "lesson.html")),
        ],
      }),
    ).toMatchObject({ outcome: "allow", ruleId: "mode.intent.docEditApproved" });
  });

  it("Intent still denies direct source edits but allows main-agent commands without a default prompt", () => {
    const { workspace } = fixture();
    const context = {
      mode: "yolo" as const,
      governanceMode: "intent" as const,
      workingDirectory: workspace,
      workspaceRoot: workspace,
    };
    expect(
      evaluateExternalPermission({
        ...context,
        toolName: "edit_file",
        kind: "edit",
        input: { FilePath: join(workspace, "src", "a.ts") },
      }),
    ).toMatchObject({ outcome: "deny", ruleId: "mode.intent.directProjectMutationDenied" });
    const command = {
      ...context,
      toolName: "run_command",
      kind: "execute",
      input: { CommandLine: "pnpm typecheck" },
      commandShell: "posix" as const,
    };
    const allowed = evaluateExternalPermission(command);
    expect(allowed).toMatchObject({ outcome: "allow", ruleId: "mode.yolo" });
    expect(allowed.intentCommandRun).toBeUndefined();
    expect(evaluateExternalPermission({ ...command, runtimeScope: "subagent" })).toMatchObject({
      outcome: "deny",
      ruleId: "mode.intent.directExecutionDenied",
    });
  });

  it("rejects traversal paths outside allowed directories under Intent", () => {
    const { workspace, experiments } = fixture();
    const result = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "write_file",
      input: { FilePath: join(workspace, "src", "..", "outside.ts"), Content: "x" },
      kind: "write",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(result).toMatchObject({
      outcome: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("Intent preserves the Gen UI exception only for the main agent", () => {
    const { workspace, genUi } = fixture();
    const request = {
      mode: "yolo" as const,
      governanceMode: "intent" as const,
      toolName: "edit_file",
      kind: "edit",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      genUiOutputDirectory: genUi,
      input: { FilePath: join(genUi, "a.html") },
    };
    expect(evaluateExternalPermission(request)).toMatchObject({
      outcome: "allow",
      ruleId: "mode.intent.genUiWrite",
    });
    expect(evaluateExternalPermission({ ...request, runtimeScope: "subagent" })).toMatchObject({
      outcome: "deny",
    });
  });

  it.each([
    { commandShell: "powershell", command: "Get-ChildItem .; Remove-Item ./fixture" },
    { commandShell: "posix", command: "ls .; rm -rf ./fixture" },
  ] as const)(
    "$commandShell non-read-only commands follow main-agent YOLO but remain denied in Intent subagents",
    ({ commandShell, command }) => {
      const { workspace } = fixture();
      const request = {
        mode: "yolo" as const,
        governanceMode: "intent" as const,
        commandShell,
        toolName: "run_command",
        kind: "execute",
        input: { CommandLine: command },
        workingDirectory: workspace,
        workspaceRoot: workspace,
      };
      expect(evaluateExternalPermission(request)).toMatchObject({
        outcome: "allow",
        ruleId: "mode.yolo",
      });
      expect(evaluateExternalPermission({ ...request, runtimeScope: "subagent" })).toMatchObject({
        outcome: "deny",
      });
    },
  );
});
