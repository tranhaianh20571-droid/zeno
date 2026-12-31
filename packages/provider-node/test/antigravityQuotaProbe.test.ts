import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { ANTIGRAVITY_TOKEN_LEGACY_FILE } from "../src/antigravity/auth-protocol.js";
import { resolveAntigravityProfileAcpDir } from "../src/antigravity/profile-paths.js";
import { AntigravityQuotaProbe } from "../src/antigravity/quota-probe.js";
import { spawnAntigravityProcess } from "../src/antigravity/runtime-discovery.js";

vi.mock("../src/antigravity/runtime-discovery.js", () => ({
  spawnAntigravityProcess: vi.fn(),
}));

it("合流同一账号的用量进程，并仅在 15 秒冷却后允许 force 跳过默认缓存", async () => {
  const root = await mkdtemp(join(tmpdir(), "zcode-quota-test-"));
  const profileDir = join(root, "test-profile");
  const tokenDir = resolveAntigravityProfileAcpDir(profileDir);
  const tempDirs: string[] = [];
  let now = Date.UTC(2026, 0, 1);
  const spawn = vi.mocked(spawnAntigravityProcess);
  spawn.mockImplementation(({ args, cwd }) => {
    expect(args).toEqual(["usage", "--json"]);
    tempDirs.push(cwd);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify({ status: "SUCCESS" }));
      child.stderr.end();
      child.emit("close", 0, null);
    });
    return child as unknown as ReturnType<typeof spawnAntigravityProcess>;
  });
  try {
    await mkdir(tokenDir, { recursive: true });
    await writeFile(
      join(tokenDir, ANTIGRAVITY_TOKEN_LEGACY_FILE),
      JSON.stringify({ token: "test-only" }),
    );
    const probe = new AntigravityQuotaProbe({
      executablePath: "fake-agy",
      zcodeHome: root,
      now: () => now,
    });
    const input = { profileId: "test-profile", profileDir };
    const first = probe.readQuota(input);
    expect(probe.readQuota(input, { force: true })).toBe(first);
    const initial = await first;
    expect(spawn).toHaveBeenCalledTimes(1);
    now += 14_999;
    await expect(probe.readQuota(input, { force: true })).resolves.toMatchObject({
      checkedAt: initial.checkedAt,
      throttled: true,
    });
    now += 1;
    await expect(probe.readQuota(input)).resolves.toMatchObject({ throttled: true });
    const refresh = probe.readQuota(input, { force: true });
    expect(probe.readQuota(input)).toBe(refresh);
    await expect(refresh).resolves.toMatchObject({
      checkedAt: new Date(now).toISOString(),
      throttled: false,
    });
    expect(spawn).toHaveBeenCalledTimes(2);
    for (const cwd of tempDirs) await expect(access(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
