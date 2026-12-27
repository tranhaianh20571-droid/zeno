import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeHeapSnapshot } from "node:v8";
import v8 from "node:v8";
import vm from "node:vm";
import { afterAll, expect, it } from "vitest";
import { AntigravityChildWorkProjector } from "../src/antigravity/child-work-projector.js";
import { AntigravityChildWorkWatcher } from "../src/antigravity/child-work-watcher.js";

// 报告写仓库根 .scratch；heap snapshot 体积大且只用于人工诊断，放在系统临时目录。
const REPORT_DIR = fileURLToPath(
  new URL("../../../../../.scratch/antigravity-resource-cache-audit/", import.meta.url),
);

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

interface ChildSpec {
  readonly id: string;
  readonly contentBytes: number;
  readonly status?: string;
}

function transcriptPathFor(profileDir: string, childId: string): string {
  return join(
    profileDir,
    "antigravity-acp",
    "brain",
    childId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

async function createScenario(children: readonly ChildSpec[]): Promise<{ profileDir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "antigravity-heap-profile-"));
  roots.push(dir);
  const systemGenerated = join(
    dir,
    "antigravity-acp",
    "brain",
    "root-session",
    ".system_generated",
  );
  await mkdir(join(systemGenerated, "subagents"), { recursive: true });
  for (const child of children) {
    await writeFile(
      join(systemGenerated, "subagents", `${child.id}.json`),
      JSON.stringify({
        conversationId: child.id,
        state: child.status ?? "SUBAGENT_STATE_RUNNING",
        subagentDescriptor: { role: "worker" },
      }),
    );
    const transcriptPath = transcriptPathFor(dir, child.id);
    await mkdir(join(transcriptPath, ".."), { recursive: true });
    await writeFile(
      transcriptPath,
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "COMPLETED",
        content: `${child.id}-${"x".repeat(child.contentBytes)}`,
      })}\n`,
    );
  }
  return { profileDir: dir };
}

function resolveGc(): () => void {
  const existing = (globalThis as typeof globalThis & { gc?: () => void }).gc;
  if (existing) return existing;
  // Vitest worker 默认不带 --expose-gc；运行期打开以便测量 retained heap，而不是记录噪声差值。
  v8.setFlagsFromString("--expose-gc");
  return vm.runInNewContext("gc") as () => void;
}

const collectGarbage = resolveGc();

function measureRetainedHeap(): number {
  collectGarbage();
  collectGarbage();
  return process.memoryUsage().heapUsed;
}

interface HeapScenario {
  readonly name: string;
  readonly childCount: number;
  readonly contentBytes: number;
  readonly turnBudget: number;
  /** 额外重复 poll 次数，用于模拟长时间运行的后台 child。 */
  readonly repeatPolls: number;
  /** 每次重复 poll 前向第一个 child 追加的 transcript 字节数。 */
  readonly appendStepBytes: number;
}

interface ScenarioSummary {
  readonly childCount: number;
  readonly pollCount: number;
  readonly parsedSteps: number;
  readonly peakTransientBytes: number;
  readonly peakScanHeapDeltaBytes: number;
  readonly transientBytes: number;
  readonly truncatedChildren: number;
  readonly truncatedTurnBytes: number;
}

async function pollScenario(
  watcher: AntigravityChildWorkWatcher,
  dir: string,
  scenario: HeapScenario,
  beforeHeap: number,
): Promise<ScenarioSummary> {
  let scan = await watcher.poll();
  let peakTransientBytes = watcher.transientBytes;
  let pollCount = 1;
  // 反复 poll 直到所有 child 读完或标记截断，覆盖预算逐步耗尽的路径。
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const pending = scan.children.some(
      (child) =>
        !child.transcriptTruncated && child.transcriptBytesRead < child.transcriptTotalBytes,
    );
    if (!pending) break;
    scan = await watcher.poll();
    pollCount += 1;
    peakTransientBytes = Math.max(peakTransientBytes, watcher.transientBytes);
  }
  for (let index = 0; index < scenario.repeatPolls; index += 1) {
    if (scenario.appendStepBytes > 0) {
      await appendFile(
        transcriptPathFor(dir, "child-0"),
        `${JSON.stringify({
          content: "g".repeat(scenario.appendStepBytes),
          step_index: index + 2,
          status: "COMPLETED",
          type: "PLANNER_RESPONSE",
        })}\n`,
      );
    }
    scan = await watcher.poll();
    pollCount += 1;
    peakTransientBytes = Math.max(peakTransientBytes, watcher.transientBytes);
  }
  // 此时最后一次 scan（含 newSteps 正文）仍在作用域内，测量解析峰值；
  // 随后只返回摘要，完整 scan 随函数返回释放，避免污染 watcher retained heap 测量。
  const peakScanHeapDeltaBytes = measureRetainedHeap() - beforeHeap;
  return {
    childCount: scan.children.length,
    parsedSteps: scan.children.reduce((sum, child) => sum + child.newSteps.length, 0),
    peakScanHeapDeltaBytes,
    peakTransientBytes,
    pollCount,
    transientBytes: watcher.transientBytes,
    truncatedChildren: scan.children.filter((child) => child.transcriptTruncated).length,
    truncatedTurnBytes: scan.children.filter(
      (child) => child.transcriptTruncationReason === "turn-budget",
    ).length,
  };
}

it("profiles retained transcript objects across fan-out, single-large, budget-exhausted, long-running and close scenarios", async () => {
  const scenarios: readonly HeapScenario[] = [
    {
      appendStepBytes: 0,
      childCount: 128,
      contentBytes: 512,
      name: "many_short_children_128",
      repeatPolls: 0,
      turnBudget: 4 * 1024 * 1024,
    },
    {
      appendStepBytes: 0,
      childCount: 8,
      contentBytes: 220 * 1024,
      name: "eight_220KiB",
      repeatPolls: 0,
      turnBudget: 4 * 1024 * 1024,
    },
    {
      appendStepBytes: 0,
      childCount: 32,
      contentBytes: 4 * 1024,
      name: "high_fanout_32",
      repeatPolls: 0,
      turnBudget: 4 * 1024 * 1024,
    },
    {
      appendStepBytes: 0,
      childCount: 1,
      contentBytes: 250 * 1024,
      name: "single_large",
      repeatPolls: 0,
      turnBudget: 4 * 1024 * 1024,
    },
    {
      appendStepBytes: 0,
      childCount: 8,
      contentBytes: 220 * 1024,
      name: "budget_exhausted",
      repeatPolls: 0,
      turnBudget: 64 * 1024,
    },
    {
      appendStepBytes: 256,
      childCount: 4,
      contentBytes: 2 * 1024,
      name: "long_running_background",
      repeatPolls: 50,
      turnBudget: 4 * 1024 * 1024,
    },
  ];
  const results: unknown[] = [];
  for (const scenario of scenarios) {
    const { profileDir: dir } = await createScenario(
      Array.from({ length: scenario.childCount }, (_, index) => ({
        contentBytes: scenario.contentBytes,
        id: `child-${index}`,
      })),
    );
    const before = measureRetainedHeap();
    const watcher = new AntigravityChildWorkWatcher({
      profileDir: dir,
      rootConversationId: "root-session",
      turnTranscriptByteBudget: scenario.turnBudget,
    });
    const summary = await pollScenario(watcher, dir, scenario, before);
    const afterPoll = measureRetainedHeap();
    results.push({
      name: scenario.name,
      childCount: summary.childCount,
      contentBytesPerChild: scenario.contentBytes,
      turnBudget: scenario.turnBudget,
      pollCount: summary.pollCount,
      parsedSteps: summary.parsedSteps,
      peakTransientBytes: summary.peakTransientBytes,
      peakScanHeapDeltaBytes: summary.peakScanHeapDeltaBytes,
      retainedHeapDeltaBytes: afterPoll - before,
      transientBytes: summary.transientBytes,
      truncatedChildren: summary.truncatedChildren,
      truncatedTurnBytes: summary.truncatedTurnBytes,
    });
    watcher.close();
    const afterClose = measureRetainedHeap();
    results.push({
      name: `${scenario.name}_after_close`,
      retainedHeapDeltaBytes: afterClose - before,
      transientBytes: watcher.transientBytes,
    });
    await rm(dir, { force: true, recursive: true });
  }

  // 取消 / session close：projector 持有未收口的 launch projection 与半行缓冲，close 后必须释放。
  {
    const { profileDir: dir } = await createScenario(
      Array.from({ length: 2 }, (_, index) => ({
        // 不带结尾换行，确保 watcher 保留 partialLine，close 必须清掉。
        contentBytes: 16 * 1024,
        id: `child-close-${index}`,
      })),
    );
    const transcriptPath = transcriptPathFor(dir, "child-close-0");
    await writeFile(
      transcriptPath,
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "z".repeat(16 * 1024) }),
    );
    await writeFile(
      join(
        dir,
        "antigravity-acp",
        "brain",
        "root-session",
        ".system_generated",
        "subagents",
        "child-close-1.json",
      ),
      JSON.stringify({
        conversationId: "child-close-1",
        parentToolCallId: "launch-close",
        state: "SUBAGENT_STATE_RUNNING",
        subagentDescriptor: { role: "worker" },
      }),
    );
    const before = measureRetainedHeap();
    const watcher = new AntigravityChildWorkWatcher({
      profileDir: dir,
      rootConversationId: "root-session",
      turnTranscriptByteBudget: 4 * 1024 * 1024,
    });
    const host = {
      async emitEvent() {},
      childSessions: {
        async emitEvent() {},
        async ensureSubagentSession() {},
        async saveMessage() {},
        async upsertPart() {},
      },
    };
    const projector = new AntigravityChildWorkProjector({
      host: host as never,
      modelId: "test-model",
      watcher,
    });
    await projector.resolveToolCall({
      kind: "invoke_subagent",
      rawInput: { Subagents: [{ Prompt: "p".repeat(4096), Role: "worker" }] },
      status: "running",
      title: "invoke_subagent",
      toolCallId: "launch-close",
    });
    await projector.poll();
    const beforeClose = {
      projectorTransientBytesBeforeClose: projector.transientBytes,
      watcherTransientBytesBeforeClose: watcher.transientBytes,
    };
    await projector.close();
    const afterClose = {
      projectorTransientBytesAfterClose: projector.transientBytes,
      watcherTransientBytesAfterClose: watcher.transientBytes,
    };
    expect(beforeClose.watcherTransientBytesBeforeClose).toBeGreaterThan(0);
    expect(beforeClose.projectorTransientBytesBeforeClose).toBeGreaterThan(0);
    expect(afterClose.projectorTransientBytesAfterClose).toBe(0);
    expect(afterClose.watcherTransientBytesAfterClose).toBe(0);
    collectGarbage();
    results.push({
      name: "cancel_and_session_close",
      ...beforeClose,
      ...afterClose,
      retainedHeapDeltaBytes: measureRetainedHeap() - before,
    });
    await rm(dir, { force: true, recursive: true });
  }

  // 单独跑一次高 fanout，保留 heap snapshot 供人工诊断（写入系统临时目录）。
  const snapshotScenario = await createScenario(
    Array.from({ length: 8 }, (_, index) => ({ contentBytes: 220 * 1024, id: `child-${index}` })),
  );
  const watcher = new AntigravityChildWorkWatcher({
    profileDir: snapshotScenario.profileDir,
    rootConversationId: "root-session",
    turnTranscriptByteBudget: 4 * 1024 * 1024,
  });
  await watcher.poll();
  // 固定路径便于人工复查，不随测试临时目录清理而失效。
  const snapshotPath = join(tmpdir(), "antigravity-child-work.heapsnapshot");
  writeHeapSnapshot(snapshotPath);
  watcher.close();

  await mkdir(REPORT_DIR, { recursive: true });
  await writeFile(
    join(REPORT_DIR, "child-work.heapprofile.json"),
    JSON.stringify(
      {
        node: process.version,
        platform: process.platform,
        gcAvailable: true,
        snapshotPath,
        selected: {
          perChildTranscriptByteBudget: 256 * 1024,
          turnTranscriptByteBudget: 4 * 1024 * 1024,
          rationale:
            "8 个 220 KiB child 单次 poll 解析 scan 的 heap delta 约 1.7–2.0 MB；4 MiB 预算约留 2x 余量，其中一半通过 scanAllowance 约束同 poll 解析对象与投影暂存叠加。",
        },
        note: "retainedHeapDeltaBytes / peakScanHeapDeltaBytes 为同进程 GC 后的差值，存在数百 KB 噪声；确定性预算上限与释放以 byte accounting 断言为准。",
        scenarios: results,
      },
      null,
      2,
    ),
  );
}, 60_000);
