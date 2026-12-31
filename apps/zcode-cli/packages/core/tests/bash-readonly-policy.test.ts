import { describe, expect, it } from "vitest";
import { assessBashCommandReadOnly } from "../src/tool/handlers/bash-semantics.js";
import { analyzePowerShellCommand } from "../src/tool/handlers/powershell/readonly.js";

const shellAssessments = [assessBashCommandReadOnly, analyzePowerShellCommand];

describe("Git 和包管理器的共享只读 argv 策略", () => {
  it.each([
    "git rev-parse -q --verify HEAD",
    "git rev-parse --quiet --verify HEAD",
    "git show -U3 -w --check HEAD",
    "git show -U 4 HEAD",
    "git show --unified=4 --ignore-all-space HEAD",
    "git show --unified --ignore-space-change HEAD",
    "git log -w --max-parents=1",
    "git log --ignore-all-space --min-parents 1",
    "git log --ignore-space-change HEAD",
    "git status --ignored",
    "git status --ignored=matching",
    "git branch --merged",
    "git branch --merged=main",
    "git branch --merged main",
    "git branch --no-merged",
    "git branch --no-merged=main",
    "git branch --no-merged main",
    "git branch --list --merged=main 'foo*' 'bar*'",
    "git tag --merged=main",
    "pnpm list -F @zcode/core --only-projects",
    "pnpm ls -F '@zcode/core' --only-projects",
    "pnpm why -F @zcode/core --only-projects typescript",
    "pip3 list --format=json --local",
    "pip3 show -f pip",
    "pip3 freeze --all",
  ])("允许 %s", (command) => {
    for (const assess of shellAssessments) expect(assess(command)).toEqual({ readOnly: true });
  });

  it.each([
    "git rev-parse -q --unknown",
    "git show -Ubad HEAD",
    "git show --unified --output=file HEAD",
    "git show -w --ext-diff HEAD",
    "git log --max-parents=bad",
    "git log --min-parents",
    "git log --ignore-space-change --output=file",
    "git status --ignored=matching --unknown",
    "git branch --merged=main newbranch",
    "git branch --merged main newbranch",
    "git branch --no-merged=main newbranch",
    "git branch --no-merged main newbranch",
    "git branch --merged -- newbranch",
    "git branch --merged=main -- newbranch",
    "git branch --merged=main --format=value newbranch",
    "git branch --merged --format=value main newbranch",
    "git branch --merged=main --delete oldbranch",
    "git tag --merged=main newtag",
    "pnpm list -F --config.registry=https://example.invalid",
    "pip3 install pip",
    "pip3 list --outdated",
    "pip3 list -o",
    "pip3 list --index-url=https://example.invalid",
    "pip3 show */*",
    "pip3 freeze --path *",
  ])("拒绝 %s", (command) => {
    for (const assess of shellAssessments) expect(assess(command).readOnly).toBe(false);
  });

  it("仅将带斜杠的受控包选择器识别为字面量，不放宽 PowerShell splatting", () => {
    expect(analyzePowerShellCommand("pnpm list -F @splat").readOnly).toBe(false);
  });
});

describe("Windows reg query 本地 Hive 和只读开关", () => {
  it.each([
    "HKLM",
    "HKEY_LOCAL_MACHINE",
    "hKcU",
    "HKEY_CURRENT_USER",
    "HKCR",
    "HKEY_CLASSES_ROOT",
    "HKU",
    "HKEY_USERS",
    "HKCC",
    "HKEY_CURRENT_CONFIG",
  ])("允许本地根键 %s", (hive) => {
    for (const assess of shellAssessments) {
      expect(assess(`reg QuErY ${hive}`)).toEqual({ readOnly: true });
      expect(assess(`reg query '${hive}\\SOFTWARE' /V Version /Reg:64`)).toEqual({
        readOnly: true,
      });
    }
  });

  it.each([
    String.raw`reg query 'HKCU\Software\Zeno' /v Version`,
    String.raw`reg query 'HKCU\Software\Zeno' /ve /s /reg:32`,
    String.raw`reg query 'HKCU\Software\Zeno' /f 'Example string' /k /d /c /e /t REG_SZ /z /se '#'`,
  ])("允许 %s", (command) => {
    for (const assess of shellAssessments) expect(assess(command)).toEqual({ readOnly: true });
  });

  it.each([
    "add",
    "delete",
    "copy",
    "save",
    "restore",
    "load",
    "unload",
    "compare",
    "export",
    "import",
    "flags",
  ])("拒绝非 query 子命令 %s", (subcommand) => {
    for (const assess of shellAssessments) {
      expect(assess(`reg ${subcommand} HKCU`).readOnly).toBe(false);
    }
  });

  it.each([
    "reg",
    "reg query",
    "reg query HKLMfake",
    "reg query HKEY_CURRENT_USER_MORE",
    "reg query HKLM/Software",
    String.raw`reg query '\\REMOTE\HKLM\Software'`,
    "reg query //REMOTE/HKLM/Software",
    "reg query /s HKCU",
    "reg query HKCU /unknown",
    "reg query HKCU /reg:16",
    "reg query HKCU extra",
    "reg query HKCU /s extra",
    "reg query HKCU /v",
    "reg query HKCU /v ''",
    "reg query HKCU /v /s",
    "reg query HKCU /f /unknown",
    "reg query HKCU /f '$value'",
    String.raw`reg query HKCU /f '\\REMOTE\share'`,
    String.raw`reg query HKCU /f 'prefix \\REMOTE\share'`,
    "reg query HKCU /t REG_SZ extra",
    "reg query HKCU /v *",
  ])("拒绝 %s", (command) => {
    for (const assess of shellAssessments) expect(assess(command).readOnly).toBe(false);
  });
});
