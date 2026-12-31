import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutionShellSelection } from "@zcode/contracts";
import {
  analyzePowerShellCommand,
  isPowerShellReadOnlyCommand,
} from "../src/tool/handlers/powershell/readonly.js";
import { matchPowerShellDangerousCommand } from "../src/tool/handlers/powershell/dangerous.js";
import { matchDangerousCommand } from "../src/tool/handlers/guarded/command.js";
import {
  assessBashCommandReadOnly,
  isBashReadOnlyCommand,
} from "../src/tool/handlers/bash-semantics.js";
import { isBashInputReadOnly, resolveBashPermissionCapability } from "../src/tool/handlers/bash.js";
import { setCmdReadonlyHostForTest } from "../src/tool/handlers/bash-cmd-readonly-policy.js";
import { evaluateExternalPermission } from "../src/runtime/helpers/external-permission.js";

const roots: string[] = [];
afterEach(() => {
  setCmdReadonlyHostForTest(undefined);
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function tempWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), "zcode-ps-perm-"));
  roots.push(root);
  return root;
}

const CMD_SELECTION: ExecutionShellSelection = {
  dialect: "cmd",
  display: { name: "CMD" },
  path: String.raw`C:\Windows\System32\cmd.exe`,
  source: "user-config",
};

function mockWindowsCmdHost(workingDirectory: string): void {
  setCmdReadonlyHostForTest({
    platform: "win32",
    env: {
      PATH: String.raw`C:\Windows\System32;C:\Windows`,
      SystemRoot: String.raw`C:\Windows`,
    },
    realpath: (p) => {
      const known = [
        String.raw`C:\Windows`,
        String.raw`C:\Windows\System32`,
        String.raw`C:\Windows\System32\cmd.exe`,
        workingDirectory,
      ];
      return known.find((item) => item.toLowerCase() === p.toLowerCase());
    },
  });
}

describe("first-tier read-only command policies", () => {
  it.each([
    "rg -o -q -U -b -a -M80 -0 -p foo src",
    "rg --only-matching --quiet --multiline --multiline-dotall --byte-offset --column --no-column --heading --no-heading --color=never --colors 'match:fg:red' --vimgrep --text --max-columns=80 --max-columns-preview --files-without-match --null --pretty --stats --trim --passthru --no-messages foo src",
    "netstat -ano",
    "netstat -ano -p tcp",
    'tasklist /FI "IMAGENAME eq node.exe" /FO CSV /NH',
    "tasklist /m node.dll /SVC /V /APPS",
    "git status --porcelain=v1 && git status --porcelain=v2",
    "git diff -U3 && git diff -U 3 && git diff --unified=3 && git diff --unified",
    'git branch --format "%(refname:short)"',
    "git --version",
    "pnpm -v",
    "pnpm --version",
    "npm -v",
    "npm --version",
    "rg -V",
    "rg --version",
    "tsc --version",
    "rustc --version",
    "cargo --version",
    "go version",
    "gh --version",
    "python -V",
    "python3 -V",
  ])("allows %s in both shells", (command) => {
    expect(analyzePowerShellCommand(command)).toEqual({ readOnly: true });
    expect(assessBashCommandReadOnly(command)).toEqual({ readOnly: true });
  });

  it.each([
    'rg -n "foo[0-9]+"',
    'Select-String "{}[]&<>@#::"',
    "Get-Date && (Get-Location) && Where-Object { $_.Name -notmatch 'foo' }",
    'Get-Date && Get-FileHash "$env:APPDATA\\example.txt"',
    "Get-Command git; gcm rg; gps; Get-Process; Get-NetTCPConnection",
    "Get-Process | Group-Object Name | ConvertTo-Json | ConvertFrom-Json",
    "Get-Process | group Name; Split-Path foo; Join-Path foo bar; Compare-Object a b",
  ])("allows PowerShell literals and read-only cmdlets: %s", (command) => {
    expect(analyzePowerShellCommand(command)).toEqual({ readOnly: true });
  });

  it.each([
    ["rg --pre filter foo", "--pre"],
    ["rg -o --pre-glob=*.txt foo", "--pre-glob"],
    ["rg --color --pre filter foo", "--pre"],
    ["netstat -ano --unknown", "--unknown"],
    ["tasklist /S host", "/S"],
    ["tasklist /FO /u user", "/u"],
    ["tasklist /P secret", "/P"],
    ["tasklist -V", "-V"],
    ["git status --short --unknown", "--unknown"],
    ["git diff --stat --unknown", "--unknown"],
  ])("pinpoints the restricted option in %s", (command, segment) => {
    const assessment = { readOnly: false, confirmReason: { kind: "unsupported_syntax", segment } };
    expect(analyzePowerShellCommand(command)).toEqual(assessment);
    expect(assessBashCommandReadOnly(command)).toEqual(assessment);
  });

  it.each([
    'node -e "1"',
    'python -c "1"',
    "curl https://example.invalid",
    "wget https://example.invalid",
    "pnpm build",
    "git status && rm -rf a",
    "rg foo > out",
    "rg foo >> out",
    'rg "$(rm x)"',
    'rg "`whoami`"',
    'git branch --list --format="%(signature:grade)"',
    "git branch new-branch",
    "git branch -D old-branch",
    "tasklist /M /S host",
  ])("keeps both shells fail-closed: %s", (command) => {
    expect(isPowerShellReadOnlyCommand(command)).toBe(false);
    expect(isBashReadOnlyCommand(command)).toBe(false);
  });
});

describe("expanded read-only command policies", () => {
  it.each([
    "git config --list",
    "git config -l",
    "git config --get-all core.editor",
    "git config --get-regexp '^core\\.'",
    "git check-ignore -v file",
    "git show-ref --head",
    "git count-objects -vH",
    "git diff-tree --no-commit-id -r HEAD",
    "git diff-index --cached HEAD",
    "git diff-files --name-only",
    "git remote get-url --all origin",
    "git submodule status --recursive",
    "rg --type-list",
    "rg -E utf-8 --engine=auto --crlf --mmap --line-buffered -r replacement needle src",
    "rg --path-separator=/ --context-separator=X --field-context-separator=Y --field-match-separator=Z -Eutf-8 needle",
    "sha512sum -b file",
    "sha384sum file",
    "sha224sum file",
    "b2sum file",
    "cksum file",
    "shasum -a 512 file",
    "zcat file.gz",
    "gzcat file.gz",
    "bzcat file.bz2",
    "xzcat file.xz",
    "lsblk -o NAME,SIZE",
    "lscpu --json",
    "lspci -nn",
    "lsusb -t",
    "systeminfo /FO CSV /NH",
    "chcp",
    "ver",
    "ipconfig /ALL",
    "pnpm list --depth=1 --json",
    "pnpm ls --long",
    "pnpm why typescript",
    "npm ls --all",
    "npm list --depth=0",
    "npm explain typescript",
    "npm why typescript",
    "npm root -g",
    "npm prefix",
    "pip list --format=json --local",
    "pip show -f pip",
    "pip freeze --all",
    "bun --version",
    "yarn -v",
    "deno --version",
    "oxlint --version",
    "vitest -v",
    "tsx --version",
    "java -version",
    "javac -version",
    "dotnet --info",
    "uv --version",
    "pip --version",
    "pip3 -V",
    "docker --version",
    "pwsh -v",
    "tsc -v",
    "git -v",
  ])("accepts local read-only argv: %s", (command) => {
    expect(analyzePowerShellCommand(command)).toEqual({ readOnly: true });
    expect(assessBashCommandReadOnly(command)).toEqual({ readOnly: true });
  });

  it.each([
    "git config --list --edit",
    "git config --get-all core.editor --add x y",
    "git diff-tree --output=file HEAD",
    "git diff-index --output file HEAD",
    "git diff-files --output=file",
    "git submodule update",
    "git remote set-url origin elsewhere",
    "git --git-dir=repo status",
    "rg --hostname-bin other needle",
    "rg -z needle",
    "rg --search-zip needle",
    "systeminfo /s:host",
    "systeminfo /FO /U user",
    "ipconfig /flushdns",
    "ipconfig /renew",
    "ipconfig /all extra",
    "chcp 65001",
    "ver /r",
    "fc.exe /?",
    "certutil -hashfile file SHA512",
    "pnpm list --filter=project --config.registry=https://example.invalid",
    "npm ls --package-lock-only",
    "pip list --outdated",
    "pip list -o",
    "pip list --index-url=https://example.invalid",
    "pwsh -v -Command tool",
  ])("does not authorize non-allowlisted argv: %s", (command) => {
    expect(analyzePowerShellCommand(command).readOnly).toBe(false);
    expect(assessBashCommandReadOnly(command).readOnly).toBe(false);
  });

  it("resolves each Git -C from the previous directory in both shells", () => {
    const workingDirectory = tempWorkspace();
    mkdirSync(join(workingDirectory, "one", "normal", ".git", "objects"), { recursive: true });
    mkdirSync(join(workingDirectory, "one", "normal", ".git", "refs"));
    writeFileSync(
      join(workingDirectory, "one", "normal", ".git", "HEAD"),
      "ref: refs/heads/main\n",
    );
    mkdirSync(join(workingDirectory, "one", "bare", "objects"), { recursive: true });
    writeFileSync(join(workingDirectory, "one", "bare", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(workingDirectory, "one", "bare", "nested"));
    symlinkSync(
      join(workingDirectory, "one", "bare", "nested"),
      join(workingDirectory, "linked"),
      "junction",
    );
    for (const assess of [analyzePowerShellCommand, assessBashCommandReadOnly]) {
      expect(assess("git -Cone -C normal status --short", { workingDirectory }).readOnly).toBe(
        true,
      );
      expect(assess("git -C 'one/normal' diff -C HEAD", { workingDirectory }).readOnly).toBe(true);
      for (const command of [
        "git -Cone -C bare status",
        "git -Cone/bare -Cnested -C../../normal status",
        "git -C missing status",
        "git -C linked status",
        "git -C '' status",
        "git -C one/* status",
        "git -C //server/share status",
        "git -C//server/share status",
        "git -C one -c x=y status",
      ]) {
        expect(assess(command, { workingDirectory }).readOnly, command).toBe(false);
      }
    }
    for (const commandShell of ["powershell", "posix"] as const) {
      const assess = (CommandLine: string) =>
        evaluateExternalPermission({
          mode: "build",
          governanceMode: "intent",
          commandShell,
          toolName: "run_command",
          kind: "execute",
          input: { CommandLine },
          workingDirectory,
          workspaceRoot: workingDirectory,
        });
      expect(assess("git -Cone/normal status")).toMatchObject({
        outcome: "allow",
        ruleId: "mode.intent.readOnly",
      });
      expect(assess("git -Cone/bare status")).toMatchObject({ outcome: "ask" });
    }
    expect(
      analyzePowerShellCommand('git -C "$env:HOME" status', { workingDirectory }).readOnly,
    ).toBe(false);
    expect(assessBashCommandReadOnly('git -C "$HOME" status', { workingDirectory }).readOnly).toBe(
      false,
    );
  });

  it.each([
    "Get-ChildItem node_modules/@ai-sdk/openai-compatible/dist/",
    "Select-String user@host C# issue#123",
    "gp file; gpv file Name; Get-Acl file; gtz; Get-Culture; Get-UICulture; Get-Host; gdr; Get-Volume; gal; h; ghy",
    "Get-Content file.csv | ConvertFrom-Csv | gu | ConvertTo-Csv; fw; fc",
    "Get-CimInstance Win32_OperatingSystem; Get-NetIPAddress; Get-NetRoute; Get-NetUDPEndpoint; gsv; gmo",
  ])("accepts local cmdlets and word-internal literals: %s", (command) => {
    expect(analyzePowerShellCommand(command)).toEqual({ readOnly: true });
  });

  it.each([
    ["Get-CimInstance -ComputerName srv", "-ComputerName"],
    ["Get-CimInstance -cOmPuTeR:srv", "-cOmPuTeR:srv"],
    ["Get-NetTCPConnection -Cim:connection", "-Cim:connection"],
    ["Get-NetIPAddress -CiMSeSsIoN session", "-CiMSeSsIoN"],
    ["gsv -Computer srv", "-Computer"],
    ["gmo -PSS:session", "-PSS:session"],
    ["Get-ChildItem @splat", "@"],
    ["Get-ChildItem #comment", "#"],
  ])("reports the restricted lexical fragment in %s", (command, segment) => {
    expect(analyzePowerShellCommand(command)).toEqual({
      readOnly: false,
      confirmReason: { kind: "unsupported_syntax", segment },
    });
  });
});

describe("PowerShell dangerous command matcher (aligned with Guarded rm semantics)", () => {
  const matchedCases: Array<{ command: string; ruleId?: string }> = [
    {
      command: "Remove-Item -Recurse -Force C:\\work\\build",
      ruleId: "safety.bash.remove-critical-path",
    },
    { command: "Remove-Item -r src", ruleId: "safety.bash.remove-critical-path" },
    { command: "Remove-Item -re src", ruleId: "safety.bash.remove-critical-path" },
    { command: "Remove-Item -rec src", ruleId: "safety.bash.remove-critical-path" },
    { command: "Remove-Item --recurse src", ruleId: "safety.bash.remove-critical-path" },
    { command: "rm -rf node_modules", ruleId: "safety.bash.remove-critical-path" },
    { command: "rm -fr node_modules", ruleId: "safety.bash.remove-critical-path" },
    { command: "ri -Recurse .\\dist", ruleId: "safety.bash.remove-critical-path" },
    { command: "rd -r dist", ruleId: "safety.bash.remove-critical-path" },
    { command: "rmdir -r dist", ruleId: "safety.bash.remove-critical-path" },
    { command: "erase *.tmp", ruleId: "safety.bash.remove-critical-path" },
    { command: "del *.log", ruleId: "safety.bash.remove-critical-path" },
    { command: "Remove-Item a.txt b.txt", ruleId: "safety.bash.remove-critical-path" },
    { command: "Remove-Item a.txt,b.txt", ruleId: "safety.bash.remove-critical-path" },
    { command: "Get-ChildItem *.log | Remove-Item", ruleId: "safety.bash.remove-critical-path" },
    { command: "Get-ChildItem | Remove-Item -Force", ruleId: "safety.bash.remove-critical-path" },
    {
      command: String.raw`ls .\; Remove-Item -Recurse src`,
      ruleId: "safety.bash.remove-critical-path",
    },
    { command: String.raw`robocopy C:\src C:\dst /MIR`, ruleId: "safety.bash.robocopy-delete" },
    { command: String.raw`robocopy C:\src C:\dst /PURGE`, ruleId: "safety.bash.robocopy-delete" },
    { command: "git reset --hard HEAD~1" },
    { command: "git clean -fd" },
    // 词法器曾把下面这些写法之后的语句整段丢掉或吞进字符串，递归删除因此漏判。
    { command: "Get-ChildItem C#\\demo; Remove-Item -Recurse -Force .\\build" },
    { command: "echo a#; Remove-Item -Recurse -Force src" },
    { command: "ls <# note #>; Remove-Item -Recurse -Force src" },
    { command: "<#\nit's a note\n#>\nRemove-Item -Recurse -Force src" },
    { command: "Set-Content a.txt -Value @'\nIt's done\n'@\nRemove-Item -Recurse -Force src" },
    { command: 'Set-Content a.txt -Value @"\nsay "hi\n"@\nRemove-Item -Recurse -Force src' },
    { command: "cmd --% /c dir | Remove-Item -Recurse -Force" },
    { command: "echo a--%; Remove-Item -Recurse -Force src" },
  ];

  it.each(matchedCases)("$command → matched dangerous", ({ command, ruleId }) => {
    const viaFacade = matchDangerousCommand(command, "powershell");
    const direct = matchPowerShellDangerousCommand(command);
    expect(viaFacade).toEqual(direct);
    expect(direct.status, command).toBe("matched");
    if (direct.status === "matched") {
      if (ruleId) expect(direct.ruleId).toBe(ruleId);
      expect(command.slice(direct.start, direct.end).length).toBeGreaterThan(0);
    }
  });

  const notMatchedCases: Array<{ command: string }> = [
    { command: "Remove-Item single.txt" },
    { command: "Remove-Item -Force single.txt" },
    { command: "rm single.txt" },
    { command: "del single.txt" },
    { command: "Remove-Item -Recurse:$false single.txt" },
    { command: "Remove-Item -Recurse:$false C:\\a" },
    { command: String.raw`robocopy C:\src C:\dst /E` },
    { command: String.raw`robocopy C:\src C:\dst /MIR /L` },
    { command: "git status" },
    { command: "Get-ChildItem -Force" },
    { command: "ls # Remove-Item -Recurse src" },
    { command: "echo @'\nRemove-Item -Recurse src\n'@" },
  ];

  it.each(notMatchedCases)("$command → NOT matched as dangerous", ({ command }) => {
    expect(matchPowerShellDangerousCommand(command).status, command).not.toBe("matched");
    expect(matchDangerousCommand(command, "powershell").status, command).not.toBe("matched");
  });
});

describe("External permission arbitration honors commandShell over bashDialect", () => {
  it("POSIX bash misclassifies backslash-pipe as read-only, while commandShell=powershell asks in Intent", () => {
    const workspace = tempWorkspace();
    const command = String.raw`echo a\| Remove-Item -Recurse src`;
    // 根因复现证据：POSIX bash 解析器确实把整条误判为只读（\| 被当成字面管道字符）。
    expect(isBashReadOnlyCommand(command)).toBe(true);

    const baseInput = {
      mode: "yolo" as const,
      governanceMode: "intent" as const,
      toolName: "run_command",
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      // 即使 Zeno 会话 shellDialect 是 posix，执行器声明 commandShell=powershell 也必须优先。
      bashDialect: "posix" as const,
    };
    const posixEval = evaluateExternalPermission({
      ...baseInput,
      commandShell: "posix",
      input: { CommandLine: command },
    });
    expect(posixEval.outcome).toBe("allow");
    expect(posixEval.ruleId).toBe("mode.intent.readOnly");

    const psEval = evaluateExternalPermission({
      ...baseInput,
      commandShell: "powershell",
      input: { CommandLine: command, toolSummary: "清理临时目录并验证" },
    });
    expect(psEval).toMatchObject({
      outcome: "ask",
      ruleId: "mode.intent.commandRun",
      optionsPolicy: "command-run-turn-allow",
      approvalMode: "user-once",
      intentCommandRun: {
        command,
        dangerous: true,
        executionMode: "yolo",
        description: "清理临时目录并验证",
        descriptionSource: "tool_summary",
      },
    });
    expect(psEval.intentCommandRun?.confirmReason?.kind).toBeTruthy();
  });

  it("Intent allows real read-only PowerShell commands without asking and blocks bypass in all execution modes", () => {
    const workspace = tempWorkspace();
    for (const mode of ["build", "guarded", "yolo"] as const) {
      const readOnly = evaluateExternalPermission({
        mode,
        governanceMode: "intent",
        commandShell: "powershell",
        toolName: "run_command",
        kind: "execute",
        input: { CommandLine: "Get-ChildItem -Force" },
        workingDirectory: workspace,
        workspaceRoot: workspace,
      });
      expect(readOnly, mode).toMatchObject({ outcome: "allow", ruleId: "mode.intent.readOnly" });

      const bypass = evaluateExternalPermission({
        mode,
        governanceMode: "intent",
        commandShell: "powershell",
        toolName: "run_command",
        kind: "execute",
        input: { CommandLine: String.raw`ls .\; Remove-Item -Recurse src` },
        workingDirectory: workspace,
        workspaceRoot: workspace,
      });
      expect(bypass, mode).toMatchObject({
        outcome: "ask",
        ruleId: "mode.intent.commandRun",
        optionsPolicy: "command-run-turn-allow",
      });
      expect(bypass.intentCommandRun?.confirmReason).toBeDefined();
    }
  });

  it("prefers input description over toolSummary and omits descriptionSource when description exists", () => {
    const workspace = tempWorkspace();
    const result = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      commandShell: "powershell",
      toolName: "run_command",
      kind: "execute",
      input: {
        CommandLine: "npm test",
        description: "运行单元测试（模型显式描述）",
        toolSummary: "Model summary text",
      },
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(result.intentCommandRun?.description).toBe("运行单元测试（模型显式描述）");
    expect(result.intentCommandRun).not.toHaveProperty("descriptionSource");
  });

  it("Guarded confirms only dangerous PowerShell commands after turn grant and in Native Guarded", () => {
    const workspace = tempWorkspace();
    // Intent 已获本轮授权（intentCommandRunAuthorized: true）：Guarded 只确认危险项。
    const intentSingleFile = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "intent",
      commandShell: "powershell",
      intentCommandRunAuthorized: true,
      toolName: "run_command",
      kind: "execute",
      input: { CommandLine: "Remove-Item single.txt" },
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(intentSingleFile).toMatchObject({
      outcome: "allow",
      ruleId: "mode.guarded",
      reasonCode: "intentCommandRunAuthorized",
    });

    const intentRecursive = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "intent",
      commandShell: "powershell",
      intentCommandRunAuthorized: true,
      toolName: "run_command",
      kind: "execute",
      input: { CommandLine: "Remove-Item -Recurse src" },
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(intentRecursive).toMatchObject({
      outcome: "ask",
      ruleId: "safety.bash.remove-critical-path",
      reasonCode: "dangerousCommand",
      approvalMode: "user-once",
      optionsPolicy: "no-always-allow",
    });

    // Guarded 模式本身（Native）：递归删除 ask、单文件删除直接放行（不命中危险规则）。
    for (const governanceMode of ["native", "intent"] as const) {
      const granted = governanceMode === "native" ? {} : { intentCommandRunAuthorized: true };
      const nativeRecursive = evaluateExternalPermission({
        mode: "guarded",
        governanceMode,
        commandShell: "powershell",
        ...granted,
        toolName: "run_command",
        kind: "execute",
        input: { CommandLine: "Remove-Item -Recurse src" },
        workingDirectory: workspace,
        workspaceRoot: workspace,
      });
      expect(nativeRecursive.outcome, governanceMode).toBe("ask");
      expect(nativeRecursive.ruleId).toBe("safety.bash.remove-critical-path");

      const nativeSingle = evaluateExternalPermission({
        mode: "guarded",
        governanceMode,
        commandShell: "powershell",
        ...granted,
        toolName: "run_command",
        kind: "execute",
        input: { CommandLine: "Remove-Item single.txt" },
        workingDirectory: workspace,
        workspaceRoot: workspace,
      });
      expect(nativeSingle).toMatchObject({ outcome: "allow", ruleId: "mode.guarded" });
    }

    // Intent 未获本轮授权时，单文件删除虽非危险但仍非只读，必须弹 commandRun 确认。
    const intentFirstSingle = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "intent",
      commandShell: "powershell",
      toolName: "run_command",
      kind: "execute",
      input: { CommandLine: "Remove-Item single.txt" },
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(intentFirstSingle).toMatchObject({
      outcome: "ask",
      ruleId: "mode.intent.commandRun",
      intentCommandRun: { dangerous: false },
    });
  });

  it("keeps confirmReason kinds from the exact same parse as the readOnly boolean", () => {
    const samples = [
      "Remove-Item foo.txt",
      "Set-Content a.txt b",
      "npm install foo",
      "powershell -File a.ps1",
      "some-unknown-cmd --flag",
      "Get-Date > x.txt",
    ];
    for (const command of samples) {
      const assessment = analyzePowerShellCommand(command);
      expect(assessment.readOnly).toBe(false);
      expect(assessment.confirmReason).toBeDefined();
    }
    // POSIX 同源单次解析
    expect(assessBashCommandReadOnly("npm install zod")).toEqual({
      readOnly: false,
      confirmReason: { kind: "install", segment: "npm install" },
    });
    expect(assessBashCommandReadOnly("echo hi > out.txt")).toEqual({
      readOnly: false,
      confirmReason: { kind: "write", segment: ">" },
    });
  });
});

describe("Native CMD shell same-source fail-closed (item 4)", () => {
  it("does not apply bash backslash escaping when shell selection is cmd", () => {
    const workspace = tempWorkspace();
    mockWindowsCmdHost(workspace);
    const bypass = String.raw`dir .\& del /q important.txt`;
    // bash 把 \& 当字面 &，dir 无危险参数 → bash 误判只读；CMD 下 & 是命令连接符，会执行后面的 del！
    expect(isBashReadOnlyCommand(bypass)).toBe(true);
    const context = { bashShellSelection: CMD_SELECTION, workingDirectory: workspace };
    expect(isBashInputReadOnly({ command: bypass }, context)).toBe(false);
    expect(isBashInputReadOnly({ command: "dir /b" }, context)).toBe(true);
    expect(resolveBashPermissionCapability({ command: bypass }, context)?.readOnly).not.toBe(true);
    expect(resolveBashPermissionCapability({ command: "dir /b" }, context)).toMatchObject({
      readOnly: true,
    });
  });

  it("fails closed on Windows when bashShellSelection is missing (execution may fall back to ComSpec cmd.exe)", () => {
    const bypass = String.raw`dir .\& del /q important.txt`;
    expect(isBashReadOnlyCommand(bypass)).toBe(true);
    // 无论当前测试宿主机平台，Windows 分支逻辑直接通过显式缺省 selection + 权限入口校验：
    // 在 win32 上必须返回非只读 capability（undefined）；非 win32 平台保持原 POSIX 语义。
    const capability = resolveBashPermissionCapability({ command: "ls -la" });
    if (process.platform === "win32") {
      expect(capability).toBeUndefined();
      expect(resolveBashPermissionCapability({ command: bypass })).toBeUndefined();
    } else {
      expect(capability).toMatchObject({ readOnly: true });
    }
  });
});
