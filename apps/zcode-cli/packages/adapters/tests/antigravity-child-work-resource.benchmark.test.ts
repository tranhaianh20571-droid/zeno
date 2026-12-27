import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { afterAll, it } from "vitest";
import { AntigravityChildWorkWatcher } from "../src/antigravity/child-work-watcher.js";

// 基准报告落到仓库根的 .scratch；不把测量结果写进源码目录。
const REPORT_DIR = fileURLToPath(
  new URL("../../../../../.scratch/antigravity-resource-cache-audit/", import.meta.url),
);
const BASE_INTERVAL_MS = 50;
const CANDIDATE_INTERVALS_MS = [50, 100, 200, 400] as const;
const SCAN_LOAD_REDUCTION_TARGET = 0.3;
const VISIBLE_LATENCY_P95_TARGET_MS = 250;
const VISIBLE_LATENCY_MAX_TARGET_MS = 500;
const DISCOVERY_LATENCY_P95_TARGET_MS = 100;
const GROWTH_POLLS = 12;
const GROWTH_LINE_CONTENT_BYTES = 256;

const profiles: string[] = [];
afterAll(async () =>
  Promise.all(profiles.map((profile) => rm(profile, { force: true, recursive: true }))),
);

interface CaseMeasurement {
  readonly childCount: number;
  readonly fileOperationsPerPoll: number;
  readonly p50PollDurationMs: number;
  readonly p95PollDurationMs: number;
  readonly maxPollDurationMs: number;
}

interface GrowthMeasurement extends CaseMeasurement {
  readonly polls: number;
  readonly transcriptBytesPerAppend: number;
  readonly changeKinds: readonly string[];
}

function percentile(sorted: readonly number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))]!;
}

async function createBenchmarkProfile(
  childCount: number,
  transcriptLineFor: (childIndex: number, stepIndex: number) => string = () =>
    `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "unchanged" })}\n`,
): Promise<string> {
  const profileDir = await mkdtemp(join(tmpdir(), "antigravity-scan-benchmark-"));
  profiles.push(profileDir);
  const systemGenerated = join(
    profileDir,
    "antigravity-acp",
    "brain",
    "root-session",
    ".system_generated",
  );
  await mkdir(join(systemGenerated, "subagents"), { recursive: true });
  for (let index = 0; index < childCount; index += 1) {
    const childId = `child-${index}`;
    await writeFile(
      join(systemGenerated, "subagents", `${childId}.json`),
      JSON.stringify({
        conversationId: childId,
        state: "SUBAGENT_STATE_RUNNING",
        subagentDescriptor: { role: "worker" },
      }),
    );
    const transcriptPath = join(
      profileDir,
      "antigravity-acp",
      "brain",
      childId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await mkdir(join(transcriptPath, ".."), { recursive: true });
    await writeFile(transcriptPath, transcriptLineFor(index, 1));
  }
  return profileDir;
}

async function measureCase(childCount: number): Promise<CaseMeasurement> {
  const profileDir = await createBenchmarkProfile(childCount);
  const watcher = new AntigravityChildWorkWatcher({
    profileDir,
    rootConversationId: "root-session",
  });
  for (let index = 0; index < 3; index += 1) await watcher.poll();
  const durations: number[] = [];
  let fileOperations = 0;
  for (let index = 0; index < 30; index += 1) {
    const startedAt = performance.now();
    await watcher.poll();
    durations.push(performance.now() - startedAt);
    fileOperations += watcher.lastPollMetrics.fileOperations;
  }
  durations.sort((left, right) => left - right);
  const result: CaseMeasurement = {
    childCount,
    fileOperationsPerPoll: fileOperations / durations.length,
    maxPollDurationMs: durations[durations.length - 1]!,
    p50PollDurationMs: percentile(durations, 0.5),
    p95PollDurationMs: percentile(durations, 0.95),
  };
  watcher.close();
  return result;
}

/**
 * transcript 持续增长场景：每次 poll 前给每个 child 追加一行，测量活跃扫描成本。
 * 增长属于变化，控制器会保持 50 ms 快速间隔，因此这里只报告单次 poll 成本，
 * 不参与无变化退避候选比较。
 */
async function measureGrowthCase(childCount: number): Promise<GrowthMeasurement> {
  const profileDir = await createBenchmarkProfile(childCount);
  const watcher = new AntigravityChildWorkWatcher({
    profileDir,
    rootConversationId: "root-session",
  });
  for (let index = 0; index < 3; index += 1) await watcher.poll();
  const durations: number[] = [];
  let fileOperations = 0;
  const changeKinds = new Set<string>();
  for (let poll = 0; poll < GROWTH_POLLS; poll += 1) {
    for (let childIndex = 0; childIndex < childCount; childIndex += 1) {
      await appendFile(
        join(
          profileDir,
          "antigravity-acp",
          "brain",
          `child-${childIndex}`,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
        `${JSON.stringify({
          content: `g${"x".repeat(GROWTH_LINE_CONTENT_BYTES)}`,
          step_index: poll + 2,
          type: "PLANNER_RESPONSE",
        })}\n`,
      );
    }
    const startedAt = performance.now();
    const scan = await watcher.poll();
    durations.push(performance.now() - startedAt);
    fileOperations += watcher.lastPollMetrics.fileOperations;
    for (const kind of scan.changeKinds ?? []) changeKinds.add(kind);
  }
  durations.sort((left, right) => left - right);
  const result: GrowthMeasurement = {
    childCount,
    changeKinds: [...changeKinds].sort(),
    fileOperationsPerPoll: fileOperations / durations.length,
    maxPollDurationMs: durations[durations.length - 1]!,
    p50PollDurationMs: percentile(durations, 0.5),
    p95PollDurationMs: percentile(durations, 0.95),
    polls: GROWTH_POLLS,
    transcriptBytesPerAppend: Buffer.byteLength(
      `${JSON.stringify({
        content: `g${"x".repeat(GROWTH_LINE_CONTENT_BYTES)}`,
        step_index: 1,
        type: "PLANNER_RESPONSE",
      })}\n`,
    ),
  };
  watcher.close();
  return result;
}

/**
 * 退避候选的可见延迟按“变化均匀到达 + 最坏等待一个扫描间隔”估算：
 * 检测延迟 = interval + 单次 poll 耗时，p95 ≈ 0.95 * interval + p95 poll 耗时。
 * 这是可重复的解析估算，不依赖 Windows/macOS 定时器抖动；真实 turn 的行为由
 * 控制器假时钟测试和 bootstrap 端到端测试覆盖。
 */
function evaluateCandidate(candidate: CaseMeasurement) {
  return CANDIDATE_INTERVALS_MS.map((intervalMs) => {
    const p95VisibleLatencyMs = 0.95 * intervalMs + candidate.p95PollDurationMs;
    const maxVisibleLatencyMs = intervalMs + candidate.maxPollDurationMs;
    // launch 会立即触发扫描，发现延迟就是一次 poll 的耗时。
    const discoveryP95Ms = candidate.p95PollDurationMs;
    const scanLoadReduction = 1 - BASE_INTERVAL_MS / intervalMs;
    return {
      intervalMs,
      discoveryP95Ms,
      maxVisibleLatencyMs,
      p95VisibleLatencyMs,
      scanLoadReduction,
      meetsDiscovery: discoveryP95Ms <= DISCOVERY_LATENCY_P95_TARGET_MS,
      meetsLatency:
        p95VisibleLatencyMs <= VISIBLE_LATENCY_P95_TARGET_MS &&
        maxVisibleLatencyMs <= VISIBLE_LATENCY_MAX_TARGET_MS,
      meetsScanLoad: scanLoadReduction >= SCAN_LOAD_REDUCTION_TARGET,
      scansPerSecond: 1000 / intervalMs,
    };
  });
}

it("compares the fixed 50 ms baseline against 100/200/400 ms idle backoff candidates", async () => {
  const cases: Array<{
    childCount: number;
    baseline: CaseMeasurement;
    candidates: ReturnType<typeof evaluateCandidate>;
  }> = [];
  for (const childCount of [8, 32]) {
    const baseline = await measureCase(childCount);
    cases.push({
      baseline,
      candidates: evaluateCandidate(baseline),
      childCount,
    });
  }
  const growth: GrowthMeasurement[] = [];
  for (const childCount of [8, 32]) {
    growth.push(await measureGrowthCase(childCount));
  }
  // 保留每个 fanout 场景中“仅按门槛判定”的理论最大通过间隔，便于对照；
  // 实际采用值见 adopted（因 200 ms 贴近 250 ms 门槛、缺少跨平台余量而降一档）。
  const theoreticalMaxPassingIntervalMs = cases.map((entry) => {
    const passing = entry.candidates
      .filter(
        (candidate) =>
          candidate.meetsDiscovery && candidate.meetsLatency && candidate.meetsScanLoad,
      )
      .map((candidate) => candidate.intervalMs);
    return {
      childCount: entry.childCount,
      maxPassingIntervalMs: passing.length > 0 ? Math.max(...passing) : BASE_INTERVAL_MS,
    };
  });
  const worstP95At = (intervalMs: number) =>
    Math.max(
      ...cases.flatMap((entry) =>
        entry.candidates
          .filter((candidate) => candidate.intervalMs === intervalMs)
          .map((candidate) => candidate.p95VisibleLatencyMs),
      ),
    );
  // 实现采用 100 ms 上限：50% 扫描负载下降已超过 30% 门槛，同时给可见延迟留出跨平台余量。
  const p95At200 = worstP95At(200);
  const p95At400 = worstP95At(400);
  const rationale200 =
    p95At200 > VISIBLE_LATENCY_P95_TARGET_MS
      ? `200 ms reaches ${p95At200.toFixed(1)} ms and exceeds the ${VISIBLE_LATENCY_P95_TARGET_MS} ms threshold`
      : `200 ms reaches ${p95At200.toFixed(1)} ms against the ${VISIBLE_LATENCY_P95_TARGET_MS} ms threshold without cross-platform margin`;
  const rationale400 =
    p95At400 > VISIBLE_LATENCY_P95_TARGET_MS
      ? `400 ms reaches ${p95At400.toFixed(1)} ms and fails the threshold.`
      : `400 ms reaches ${p95At400.toFixed(1)} ms with no visible-latency headroom.`;
  const adopted = {
    intervalsMs: [50, 100],
    maxIdleIntervalMs: 100,
    rationale: `100 ms keeps worst-case p95 visible latency at ${worstP95At(100).toFixed(1)} ms and cuts idle scans by 50%; ${rationale200}; ${rationale400}`,
  };
  await mkdir(REPORT_DIR, { recursive: true });
  await writeFile(
    join(REPORT_DIR, "scan-benchmark.json"),
    JSON.stringify(
      {
        node: process.version,
        platform: process.platform,
        baselineIntervalMs: BASE_INTERVAL_MS,
        thresholds: {
          discoveryP95Ms: DISCOVERY_LATENCY_P95_TARGET_MS,
          scanLoadReduction: SCAN_LOAD_REDUCTION_TARGET,
          visibleLatencyMaxMs: VISIBLE_LATENCY_MAX_TARGET_MS,
          visibleLatencyP95Ms: VISIBLE_LATENCY_P95_TARGET_MS,
        },
        cases,
        growth,
        adopted,
        theoreticalMaxPassingIntervalMs,
      },
      null,
      2,
    ),
  );
}, 90_000);
