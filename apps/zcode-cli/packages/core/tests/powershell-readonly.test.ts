import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzePowerShellCommand,
  isPowerShellReadOnlyCommand,
} from "../src/tool/handlers/powershell/readonly.js";
import { matchPowerShellDangerousCommand } from "../src/tool/handlers/powershell/dangerous.js";
import { tokenizePowerShellCommand } from "../src/tool/handlers/powershell/tokenizer.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function tempWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), "zcode-ps-perm-"));
  roots.push(root);
  return root;
}

describe("精确 stderr 重定向", () => {
  it.each([
    "Get-Item foo 2>$null",
    "Get-Item foo 2> $null",
    "git status 2>\t$NuLl",
    "git status 2>$null --short",
    "rg foo src 2>&1 | Select-Object -First 20",
    "Get-Date 2>&1; Get-Location",
    "(Get-Date 2>&1)",
    "Get-Date 2>$null\r\nGet-Location",
    "Get-Date 2>&1&&Get-Location",
  ])("允许 %s", (command) => {
    expect(analyzePowerShellCommand(command)).toEqual({ readOnly: true });
  });

  it("将重定向记为独立 token，不记作 argv 词或动态求值", () => {
    const result = tokenizePowerShellCommand("git status 2> $NuLL");
    expect(result.forbidden).toEqual([]);
    expect(result.tokens.map(({ kind, raw }) => ({ kind, raw }))).toEqual([
      { kind: "word", raw: "git" },
      { kind: "word", raw: "status" },
      { kind: "safe_redirect", raw: "2> $NuLL" },
    ]);
  });

  it.each([
    "2>$null",
    "2>$null Get-Date",
    "Get-Date | 2>&1 Get-Location",
    "git status 2>err.txt",
    "git status 2>>$null",
    "git status 2>$nullFile",
    "git status 2>$null.txt",
    "git status 2>&11",
    "git status 1>$null",
    "git status >$null",
    "echo foo2>$null",
    "git status 2>\n$null",
    "git status 2>&1; Remove-Item -Recurse src",
    "git status 2>&1&Get-Date",
  ])("拒绝 %s", (command) => {
    expect(analyzePowerShellCommand(command).readOnly).toBe(false);
  });

  it.each(["Remove-Item foo.txt 2>$null", "Remove-Item 2>$null foo.txt"])(
    "不把重定向计为删除目标：%s",
    (command) => {
      expect(matchPowerShellDangerousCommand(command)).toEqual({ status: "notMatched" });
      expect(analyzePowerShellCommand(command)).toEqual({
        readOnly: false,
        confirmReason: { kind: "delete", segment: "Remove-Item" },
      });
    },
  );

  it.each([
    "Remove-Item -Recurse src 2>$null",
    "Remove-Item 2>$null -Recurse src",
    "Remove-Item a.txt 2>$null b.txt",
    "Get-ChildItem | Remove-Item 2>&1",
    "git status 2>&1; Remove-Item -Recurse src",
    "git status || Remove-Item -Recurse src 2>$null",
  ])("仍识别危险删除：%s", (command) => {
    expect(matchPowerShellDangerousCommand(command)).toMatchObject({
      status: "matched",
      ruleId: "safety.bash.remove-critical-path",
    });
  });

  it("不把 || 当作向后传输对象的管道", () => {
    expect(matchPowerShellDangerousCommand("git status || Remove-Item foo.txt")).toEqual({
      status: "notMatched",
    });
  });
});

describe("顶层 PowerShell 只读串联", () => {
  it.each([
    "Get-Date || Get-Location",
    "git status || git diff",
    "Get-Date && Get-Location || (Get-Item src)",
  ])("允许 %s", (command) => {
    expect(analyzePowerShellCommand(command)).toEqual({ readOnly: true });
  });

  it.each([
    ["|| Get-Date", "||"],
    ["Get-Date ||", "||"],
    ["Get-Date &&", "&&"],
    ["Get-Date && || Get-Location", "||"],
    ["Get-Date || || Get-Location", "||"],
    ["Get-Date ||; Get-Location", "||"],
    ["(Get-Date || Get-Location)", "||"],
    ["Get-Item (Get-Date || Get-Location)", "||"],
    ["(Get-Date && Get-Location)", "&&"],
  ])("拒绝 %s 并报告具体连接符", (command, segment) => {
    expect(analyzePowerShellCommand(command)).toEqual({
      readOnly: false,
      confirmReason: { kind: "unsupported_syntax", segment },
    });
  });

  it("要求 || 右侧也通过只读检查", () => {
    expect(analyzePowerShellCommand("git status || Remove-Item x")).toEqual({
      readOnly: false,
      confirmReason: { kind: "delete", segment: "Remove-Item" },
    });
  });
});

describe("Where-Object 纯只读过滤", () => {
  const comparisonOperators = [
    "eq",
    "ne",
    "gt",
    "ge",
    "lt",
    "le",
    "like",
    "notlike",
    "match",
    "notmatch",
    "contains",
    "notcontains",
    "in",
    "notin",
  ].flatMap((name) => [`-i${name}`, `-c${name}`]);

  it.each(comparisonOperators)("两种过滤写法均接受 %s", (operator) => {
    expect(isPowerShellReadOnlyCommand(`gci | Where-Object { $_.Name ${operator} 'a' }`)).toBe(
      true,
    );
    expect(isPowerShellReadOnlyCommand(`gci | Where-Object -Property Name ${operator} a`)).toBe(
      true,
    );
    expect(isPowerShellReadOnlyCommand(`gci | Where-Object Name ${operator} a`)).toBe(true);
  });

  it.each([
    "Get-Content app.log | Where-Object { $_ -imatch 'err' }",
    "gci | Where-Object { $_.PSIsContainer }",
    "gci | Where-Object { -not $_.PSIsContainer }",
    "gci | Where-Object { !$_.PSIsContainer }",
    "gci | Where-Object { $_ }",
    "gci | Where-Object { -not $_ }",
    "gci | Where-Object { -not $PSItem }",
    "gci | Where-Object { !$PSItem.Parent.Name -or $_ -ne $null }",
    "gci | Where-Object { $_.Name -ilike '*.ts' -and -not $_.PSIsContainer }",
    "gci | Where-Object { -not $_.Name -ceq 'a' -or $_ -and !$PSItem -or $_.Length -ge 2 }",
    "gci | Where-Object 2>$null { !$_.PSIsContainer }",
  ])("允许 %s", (command) => {
    expect(analyzePowerShellCommand(command)).toEqual({ readOnly: true });
  });

  it.each([
    "$_.Delete()",
    "($_.PSIsContainer)",
    "$_ | Get-Item",
    "$_; Get-Date",
    "{ $_ }",
    "$_.Name = 'a'",
    "$_.Name -eq 'a'='b'",
    "$_ -unknown 'a'",
    "$_ -eq",
    "$_ -and",
    "$_ -and $_ -or $_ -and $_ -or $_",
    "! $_.PSIsContainer",
    "!$_.Name -eq 'a'",
    "-not !$_.Name",
    "$_ random-word",
    "$_ 2>&1",
  ])("拒绝过滤块表达式 %s", (expression) => {
    expect(isPowerShellReadOnlyCommand(`gci | Where-Object { ${expression} }`)).toBe(false);
  });

  it.each([
    "Write-Output !$_.PSIsContainer",
    "gci | Where-Object { !$_.PSIsContainer } | Write-Output !$_.Name",
  ])("取反的 $ 仅在已核验的块内放行：%s", (command) => {
    expect(isPowerShellReadOnlyCommand(command)).toBe(false);
  });
});

describe("PowerShell 原生参数与本地 cmdlet", () => {
  it.each([
    `rg "don't" src`,
    `git log --grep="it's"`,
    `rg 'don''t' src`,
    "Get-Process | Get-Member",
    "Get-Process | gm",
    "Test-Json -Json '{}'",
    String.raw`reg query HKCU\Software\Zeno /v Version`,
    "Get-Help Select-String",
  ])("允许 %s", (command) => {
    expect(analyzePowerShellCommand(command)).toEqual({ readOnly: true });
  });

  it.each([
    `rg 'foo" --pre=calc' src`,
    `rg "" src`,
    `git log --grep='foo" --output=file'`,
    `pip3 show 'a" --unknown'`,
    `reg query HKCU /v 'foo" /s'`,
    `reg query HKCU /v "$env:TEMP"`,
    "Get-Help Select-String -Online",
    "Get-Help Select-String -ShowWindow",
    "Get-Help Select-String -on",
    "Get-Help Select-String -sH",
    "Get-Help Select-String -OnLi:$true",
    "Get-Help -ShowW:False Select-String",
  ])("拒绝 %s", (command) => {
    expect(isPowerShellReadOnlyCommand(command)).toBe(false);
  });
});

describe("新增本地 cmdlet 拒绝外部帮助或 JSON 引用", () => {
  it.each([
    "Test-Json -Json '{}' -FetchExternalReference",
    "Test-Json -Json '{}' -Fe",
    "Test-Json -Json '{}' -Schema '{}'",
    "Test-Json -Json '{}' -SchemaFile schema.json",
    String.raw`Test-Json -Path '\\REMOTE\share\a.json'`,
    String.raw`Test-Json -LiteralPath:\\REMOTE\share\a.json`,
    'Test-Json -Path "$env:JSON_PATH"',
    String.raw`Get-Help Select-String -Path '\\REMOTE\share'`,
    String.raw`Get-Help Select-String -Pa:\\REMOTE\share`,
  ])("拒绝 %s", (command) => {
    expect(isPowerShellReadOnlyCommand(command)).toBe(false);
  });
});

describe("PowerShell read-only pure classifier (fail-closed, no process spawned)", () => {
  const nonReadOnlyCases: Array<{ command: string; kind?: string; label: string }> = [
    // 两条真实绕过：bash 把 \; 当转义分号导致整条只按 ls 判只读；PowerShell 下 \ 是普通字符、; 分隔语句。
    {
      label: "backslash-semicolon bypass with Remove-Item",
      command: String.raw`ls .\; Remove-Item -Recurse src`,
      kind: "delete",
    },
    {
      label: "backslash-pipe bypass with Remove-Item",
      command: String.raw`echo a\| Remove-Item -Recurse src`,
      kind: "delete",
    },
    {
      label: "method invocation after subexpression",
      command: "(Get-Item src).Delete()",
      kind: "script",
    },
    {
      label: "spaced method invocation after subexpression",
      command: "(Get-Item src) . Delete()",
      kind: "script",
    },
    { label: "alias % script block shorthand", command: "gci | % Delete", kind: "script" },
    {
      label: "ForEach-Object explicitly excluded from whitelist",
      command: "gci | ForEach-Object Name",
      kind: "script",
    },
    {
      label: "subexpression inside double quotes",
      command: 'echo "a$(Remove-Item x)"',
      kind: "script",
    },
    { label: "variable inside double quotes", command: 'echo "$HOME"', kind: "script" },
    { label: "output redirection", command: "gci > out.txt", kind: "write" },
    { label: "append redirection", command: "Get-Content a.txt >> b.txt", kind: "write" },
    { label: "input redirection", command: "Get-Content < in.txt", kind: "unsupported_syntax" },
    {
      label: "backtick escape outside quotes",
      command: "Get-ChildItem `n C:\\",
      kind: "unsupported_syntax",
    },
    {
      label: "backtick inside command name",
      command: "Remove-`Item single.txt",
      kind: "unsupported_syntax",
    },
    {
      label: "backtick inside double quotes",
      command: 'Write-Output "a`nb"',
      kind: "unsupported_syntax",
    },
    { label: "stop-parsing token --%", command: "echo --% hello", kind: "unsupported_syntax" },
    { label: "curly double quotes", command: "Get-ChildItem “src”", kind: "unsupported_syntax" },
    {
      label: "curly single quotes inside string literal",
      command: "Get-ChildItem ‘src’",
      kind: "unsupported_syntax",
    },
    {
      label: "em-dash even inside single quotes",
      command: "Get-ChildItem 'src—test'",
      kind: "unsupported_syntax",
    },
    {
      label: "en-dash parameter dash",
      command: "Get-ChildItem –Path src",
      kind: "unsupported_syntax",
    },
    {
      label: "horizontal bar dash",
      command: "Get-ChildItem ―Path src",
      kind: "unsupported_syntax",
    },
    { label: "ampersand call operator", command: "& .\\tool.ps1", kind: "script" },
    { label: "mixed read/write chain", command: "git status && rm -rf a", kind: "delete" },
    { label: "empty first chain segment", command: "&& Get-Date", kind: "unsupported_syntax" },
    {
      label: "empty inner chain segment",
      command: "Get-Date && && Get-Date",
      kind: "unsupported_syntax",
    },
    {
      label: "empty last chain segment",
      command: "Get-Date &&; Get-Location",
      kind: "unsupported_syntax",
    },
    { label: "nested chain", command: "(Get-Date && Get-Location)", kind: "unsupported_syntax" },
    {
      label: "stop-parsing token in double quotes",
      command: 'echo "--%"',
      kind: "unsupported_syntax",
    },
    { label: "unquoted regex brackets", command: "rg foo[0-9]+", kind: "script" },
    { label: "network request", command: "Invoke-WebRequest https://example.invalid" },
    { label: "quoted subexpression", command: 'rg "$(rm x)"', kind: "script" },
    { label: "git branch signature format", command: 'git branch --format="%(signature:grade)"' },
    { label: "hashtable literal", command: "Write-Output @{a=1}", kind: "unsupported_syntax" },
    { label: "array subexpression", command: "Write-Output @(1, 2)", kind: "unsupported_syntax" },
    {
      label: ".NET static type syntax",
      command: "[System.IO.File]::ReadAllText('a.txt')",
      kind: "script",
    },
    { label: "comment syntax", command: "Get-Date # comment", kind: "unsupported_syntax" },
    { label: "unclosed single quote", command: "Get-Content 'abc" },
    { label: "unclosed double quote", command: 'Get-Content "abc' },
    { label: "unbalanced open paren", command: "Get-ChildItem (Get-Location" },
    {
      label: "multi-statement inside subexpression",
      command: "Get-ChildItem -Path (Get-Date; Get-Location)",
    },
    { label: "Set-Content write cmdlet", command: "Set-Content out.txt hi", kind: "write" },
    { label: "Out-File write cmdlet", command: "Out-File out.txt", kind: "write" },
    { label: "New-Item write cmdlet", command: "New-Item foo.txt", kind: "write" },
    {
      label: "Set-Location / cd is not read-only whitelist",
      command: "cd src",
      kind: "unknown_command",
    },
    {
      label: "Remove-Item alone is non-read-only",
      command: "Remove-Item single.txt",
      kind: "delete",
    },
    {
      label: "local workspace executable",
      command: ".\\node_modules\\.bin\\tsc --version",
      kind: "unknown_command",
    },
    { label: "ps1 script invocation by name", command: "build.ps1", kind: "script" },
    { label: "npm install", command: "npm install zod", kind: "install" },
    { label: "git commit", command: "git commit -m x", kind: "write" },
    { label: "git clean", command: "git clean -fd", kind: "delete" },
    {
      label: "script with non-read-only second statement",
      command: "Get-Date; npm install",
      kind: "install",
    },
    {
      label: "Where-Object scriptblock syntax is not property comparison",
      command: "gci | Where-Object Foo",
      kind: "unsupported_syntax",
    },
    {
      label: "Get-WmiObject remains outside the local-only whitelist",
      command: "Get-WmiObject | ft",
      kind: "unknown_command",
    },
    {
      label: "env assignment is rejected",
      command: "$env:FOO = 'bar'",
      kind: "script",
    },
    {
      label: "env member access is rejected",
      command: 'Get-ChildItem "$env:APPDATA.Length"',
      kind: "script",
    },
    {
      label: "env indexing is rejected",
      command: 'Get-ChildItem "$env:APPDATA[0]"',
      kind: "script",
    },
    {
      label: "Where-Object method invocation inside script block is rejected",
      command: "Get-ChildItem | Where-Object { $_.Delete() }",
      kind: "script",
    },
    {
      label: "Where-Object non-literal variable inside script block is rejected",
      command: "Get-ChildItem | Where-Object { $_.Name -eq $HOME }",
      kind: "script",
    },
    {
      label: "ForEach-Object after safe Where-Object is still rejected",
      command: "Get-ChildItem | Where-Object { $_.Name -eq 'a' } | ForEach-Object { $_.FullName }",
      kind: "script",
    },
  ];

  it.each(nonReadOnlyCases)("$label → non-read-only with confirmReason", ({ command, kind }) => {
    const assessment = analyzePowerShellCommand(command, {
      workingDirectory: tempWorkspace(),
    });
    expect(assessment.readOnly, command).toBe(false);
    expect(assessment.confirmReason, command).toBeDefined();
    if (kind) expect(assessment.confirmReason?.kind, command).toBe(kind);
    expect(isPowerShellReadOnlyCommand(command)).toBe(false);
  });

  const readOnlyCases: Array<{ command: string; label: string }> = [
    {
      label: "real agy workspace inspection pipeline from production DB",
      command:
        "Get-ChildItem -Path (Get-Location) -Force -Recurse -Depth 2 | Select-Object Mode, Length, LastWriteTime, FullName | Format-Table -AutoSize",
    },
    { label: "Get-ChildItem -Force", command: "Get-ChildItem -Force" },
    { label: "alias gci", command: "gci" },
    { label: "alias ls", command: "ls" },
    { label: "alias dir", command: "dir" },
    { label: "Get-Content relative file", command: "Get-Content .\\package.json" },
    { label: "alias gc", command: "gc package.json" },
    { label: "alias cat", command: "cat package.json" },
    { label: "alias type", command: "type package.json" },
    { label: "Get-Item", command: "Get-Item .\\package.json" },
    { label: "alias gi", command: "gi package.json" },
    { label: "Get-Location", command: "Get-Location" },
    { label: "alias gl", command: "gl" },
    { label: "alias pwd", command: "pwd" },
    { label: "Get-Date", command: "Get-Date" },
    { label: "Test-Path", command: "Test-Path .\\package.json" },
    { label: "Resolve-Path", command: "Resolve-Path ." },
    {
      label: "Select-String with double-quoted pattern",
      command: 'Select-String -Pattern "foo" -Path .\\README.md',
    },
    { label: "alias sls", command: "sls foo README.md" },
    { label: "Select-Object", command: "Get-ChildItem | Select-Object Name, Length" },
    { label: "alias select", command: "Get-ChildItem | select Name" },
    {
      label: "Where-Object property comparison",
      command: "Get-ChildItem | Where-Object Length -gt 10",
    },
    { label: "alias where property comparison", command: "Get-ChildItem | where Name -eq a.txt" },
    { label: "alias ? property comparison", command: "gci | ? Length -gt 10" },
    { label: "Sort-Object", command: "Get-ChildItem | Sort-Object Name" },
    { label: "Measure-Object", command: "Get-ChildItem | Measure-Object" },
    { label: "Format-Table", command: "Get-ChildItem | ft" },
    {
      label: "Format-Table alias with -AutoSize",
      command: "Get-ChildItem | Format-Table -AutoSize",
    },
    { label: "Format-List", command: "Get-Item .\\package.json | Format-List" },
    { label: "Out-String", command: "Get-ChildItem | Out-String" },
    { label: "Write-Output with plain text", command: 'Write-Output "hello world"' },
    {
      label: "single-quoted string keeps $ ; | ( ) literally",
      command: "Write-Output 'a; $x | b (c) > d'",
    },
    { label: "echo alias", command: "echo hello" },
    { label: "write alias", command: "write hello" },
    {
      label: "pure read-only multi-statement separated by semicolon",
      command: "Get-Location; Get-Date",
    },
    {
      label: "pure read-only multi-statement separated by newline",
      command: "Get-Location\nGet-Date",
    },
    { label: "standalone parenthesized read-only pipeline", command: "(Get-Location)" },
    {
      label: "Chinese path characters are allowed",
      command: "Get-ChildItem -Path .\\中文目录\\子目录 -Filter *.ts",
    },
    { label: "external git status", command: "git status" },
    { label: "external git log", command: "git log --oneline -n 5" },
    { label: "external rg search", command: "rg -n foo src" },
    { label: "external node -v", command: "node -v" },
    { label: "external node --version", command: "node --version" },
    { label: "safe env var read inside double quotes", command: 'Get-ChildItem "$env:APPDATA"' },
    {
      label: "safe env var read with path suffix",
      command: 'Get-ChildItem "$env:LOCALAPPDATA\\Zeno"',
    },
    { label: "safe bare env var argument", command: "Test-Path $env:TEMP" },
    {
      label: "safe literal Where-Object script block",
      command: "Get-ChildItem | Where-Object { $_.Name -notmatch 'node_modules' }",
    },
    {
      label: "safe multi-clause Where-Object script block with PSItem",
      command:
        "Get-ChildItem | Where-Object { $PSItem.Length -gt 0 -and $PSItem.Name -like '*.ts' }",
    },
    {
      label: "safe ? alias literal Where-Object script block",
      command: "gci | ? { $_.Extension -eq '.md' }",
    },
  ];

  it.each(readOnlyCases)("$label → read-only", ({ command }) => {
    const workspace = tempWorkspace();
    const assessment = analyzePowerShellCommand(command, {
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(assessment, command).toEqual({ readOnly: true });
    expect(isPowerShellReadOnlyCommand(command, { workingDirectory: workspace }), command).toBe(
      true,
    );
  });
});
