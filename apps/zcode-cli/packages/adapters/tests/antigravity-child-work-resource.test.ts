import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionEventType } from "@zcode/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { AntigravityChildWorkProjector } from "../src/antigravity/child-work-projector.js";
import { AntigravityChildWorkWatcher } from "../src/antigravity/child-work-watcher.js";
import {
  createAntigravityChildWorkController,
  type AntigravityChildWorkPollScheduler,
} from "../src/antigravity/acp-turn-executor-helpers.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function createProfile(children: Array<{ id: string; status?: string; transcript: string }>) {
  const profileDir = await mkdtemp(join(tmpdir(), "antigravity-child-work-"));
  roots.push(profileDir);
  const systemGenerated = join(
    profileDir,
    "antigravity-acp",
    "brain",
    "root-session",
    ".system_generated",
  );
  await mkdir(join(systemGenerated, "subagents"), { recursive: true });
  await mkdir(join(systemGenerated, "messages"), { recursive: true });
  for (const child of children) {
    await writeFile(
      join(systemGenerated, "subagents", `${child.id}.json`),
      JSON.stringify({
        conversationId: child.id,
        state: child.status ?? "SUBAGENT_STATE_RUNNING",
        subagentDescriptor: { role: "worker" },
      }),
    );
    const transcriptPath = join(
      profileDir,
      "antigravity-acp",
      "brain",
      child.id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await mkdir(join(transcriptPath, ".."), { recursive: true });
    await writeFile(transcriptPath, child.transcript);
  }
  return { profileDir, systemGenerated };
}

describe("Antigravity child-work resource management", () => {
  it("fairly caps live transcript buffers and still returns state and high-priority inbox", async () => {
    const { profileDir, systemGenerated } = await createProfile([
      {
        id: "child-a",
        transcript: `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "A".repeat(200) })}\n`,
      },
      {
        id: "child-b",
        transcript: `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "B".repeat(200) })}\n`,
      },
    ]);
    await writeFile(
      join(systemGenerated, "messages", "high-priority.json"),
      JSON.stringify({
        content: "Stop after this turn",
        priority: "MESSAGE_PRIORITY_HIGH",
        sender: "root-session",
      }),
    );
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: "root-session",
      transcriptByteBudget: 256 * 1024,
      turnTranscriptByteBudget: 128,
    });

    const first = await watcher.poll();
    expect(first.changeKinds).toContain("new_child");
    expect(watcher.transientBytes).toBeLessThanOrEqual(128);
    expect(watcher.transientBytes).toBeGreaterThan(0);

    let second = await watcher.poll();
    // 预算按剩余额度折半分配，接近上限时会经过若干次小额读取才归零；轮转保证不饿死。
    for (
      let attempt = 0;
      attempt < 64 && !second.children.every((child) => child.transcriptTruncated);
      attempt += 1
    ) {
      expect(watcher.transientBytes).toBeLessThanOrEqual(128);
      second = await watcher.poll();
    }
    expect(watcher.transientBytes).toBe(0);
    expect(second.children).toHaveLength(2);
    expect(second.children.every((child) => child.status === "running")).toBe(true);
    expect(second.children.every((child) => child.transcriptTruncated)).toBe(true);
    expect(
      second.children.every((child) => child.transcriptTruncationReason === "turn-budget"),
    ).toBe(true);
    expect(second.unreadHighPriorityMessages).toHaveLength(1);
    expect(second.hasPendingWork).toBe(true);
    expect(watcher.lastPollMetrics.fileOperations).toBeGreaterThan(0);

    watcher.close();
    expect(watcher.transientBytes).toBe(0);
  });

  it("marks and releases an unterminated tail when a child finalizes", async () => {
    const incomplete = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      content: "final fragment",
    });
    const { profileDir } = await createProfile([
      { id: "child-done", status: "SUBAGENT_STATE_COMPLETED", transcript: incomplete },
    ]);
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: "root-session",
      turnTranscriptByteBudget: 4096,
    });

    const scan = await watcher.poll();
    expect(scan.children[0]).toMatchObject({
      status: "completed",
      transcriptTruncated: true,
      transcriptTruncationReason: "partial-line-release",
    });
    expect(watcher.transientBytes).toBe(0);
    expect(scan.changeKinds).toContain("new_child");
    watcher.close();
  });

  it("marks zero-allocation children as truncated instead of letting them stall", async () => {
    const { profileDir } = await createProfile(
      ["child-1", "child-2", "child-3", "child-4"].map((id) => ({
        id,
        transcript: `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "Z".repeat(400) })}\n`,
      })),
    );
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: "root-session",
      turnTranscriptByteBudget: 12,
    });

    let scan = await watcher.poll();
    // 轮转分配 + 逐步耗尽：不允许任何 child 在没有截断标记的情况下永久停在半行。
    for (
      let attempt = 0;
      attempt < 8 && !scan.children.every((child) => child.transcriptTruncated);
      attempt += 1
    ) {
      expect(watcher.transientBytes).toBeLessThanOrEqual(12);
      scan = await watcher.poll();
    }
    expect(scan.children).toHaveLength(4);
    expect(scan.children.every((child) => child.transcriptTruncated)).toBe(true);
    expect(scan.children.every((child) => child.transcriptTruncationReason === "turn-budget")).toBe(
      true,
    );
    expect(scan.children.every((child) => child.status === "running")).toBe(true);
    expect(scan.transcriptTruncatedChildIds).toHaveLength(4);
    watcher.close();
  });

  it("still resolves terminal state and high-priority inbox when the turn budget is exhausted", async () => {
    const { profileDir, systemGenerated } = await createProfile([
      {
        id: "child-done-a",
        status: "SUBAGENT_STATE_COMPLETED",
        transcript: `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "A".repeat(80) })}\n`,
      },
      {
        id: "child-done-b",
        status: "SUBAGENT_STATE_FAILED",
        transcript: `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "B".repeat(80) })}\n`,
      },
    ]);
    await writeFile(
      join(systemGenerated, "messages", "high.json"),
      JSON.stringify({
        content: "High",
        priority: "MESSAGE_PRIORITY_HIGH",
        sender: "root-session",
      }),
    );
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: "root-session",
      turnTranscriptByteBudget: 1,
    });

    const scan = await watcher.poll();
    expect(scan.children.map((child) => child.status).sort()).toEqual(["completed", "failed"]);
    expect(scan.children.every((child) => child.transcriptTruncated)).toBe(true);
    expect(scan.children.some((child) => child.transcriptTruncationReason === "turn-budget")).toBe(
      true,
    );
    expect(scan.unreadHighPriorityMessages).toHaveLength(1);
    expect(scan.hasPendingWork).toBe(true);
    expect(watcher.transientBytes).toBe(0);
    watcher.close();
  });

  it("recognizes transcript growth without retaining message bodies in the scan cursor", async () => {
    const { profileDir } = await createProfile([
      {
        id: "child-growth",
        transcript: `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "first" })}\n`,
      },
    ]);
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: "root-session",
    });
    await watcher.poll();
    const transcriptPath = join(
      profileDir,
      "antigravity-acp",
      "brain",
      "child-growth",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await appendFile(
      transcriptPath,
      `${JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", content: "second" })}\n`,
    );
    const scan = await watcher.poll();
    expect(scan.changeKinds).toContain("transcript_growth");
    expect(scan.children[0]?.newSteps).toHaveLength(1);
    watcher.close();
  });

  it("reads multi-line transcripts incrementally in order without duplicates under a tight turn budget", async () => {
    const lineFor = (child: string, stepIndex: number) =>
      `${JSON.stringify({
        step_index: stepIndex,
        type: "PLANNER_RESPONSE",
        content: `${child}-s${stepIndex}`,
      })}\n`;
    const { profileDir } = await createProfile([
      {
        id: "child-order-a",
        transcript: [1, 2, 3, 4].map((index) => lineFor("a", index)).join(""),
      },
      {
        id: "child-order-b",
        transcript: [1, 2, 3, 4].map((index) => lineFor("b", index)).join(""),
      },
    ]);
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: "root-session",
      turnTranscriptByteBudget: 256,
    });
    const stepsByChild = new Map<string, number[]>();
    let scan = await watcher.poll();
    expect(watcher.transientBytes).toBeLessThanOrEqual(256);
    // 公平轮转：首轮两个 child 都获得额度，不会由单个 child 吃完预算。
    expect(scan.children.every((child) => child.transcriptBytesRead > 0)).toBe(true);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      for (const child of scan.children) {
        const list = stepsByChild.get(child.childId) ?? [];
        list.push(...child.newSteps.map((step) => step.stepIndex));
        stepsByChild.set(child.childId, list);
      }
      if (scan.children.every((child) => child.transcriptBytesRead >= child.transcriptTotalBytes)) {
        break;
      }
      scan = await watcher.poll();
      expect(watcher.transientBytes).toBeLessThanOrEqual(256);
    }
    expect(scan.children).toHaveLength(2);
    for (const child of scan.children) {
      expect(child.transcriptTruncated).toBe(false);
      expect(child.transcriptBytesRead).toBe(child.transcriptTotalBytes);
      expect(stepsByChild.get(child.childId)).toEqual([1, 2, 3, 4]);
    }
    watcher.close();
  });

  it("keeps the per-child transcript budget and reports child-budget truncation", async () => {
    const { profileDir } = await createProfile([
      {
        id: "child-per-budget",
        transcript: `${JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          content: "Q".repeat(400),
        })}\n`,
      },
    ]);
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: "root-session",
      transcriptByteBudget: 64,
      turnTranscriptByteBudget: 4096,
    });
    let scan = await watcher.poll();
    expect(scan.children[0]).toMatchObject({
      transcriptBytesRead: 64,
      transcriptTruncated: true,
      transcriptTruncationReason: "child-budget",
    });
    expect(scan.children[0]!.transcriptTotalBytes).toBeGreaterThan(64);
    const bytesReadAfterFirstPoll = scan.children[0]!.transcriptBytesRead;
    scan = await watcher.poll();
    expect(scan.children[0]!.transcriptBytesRead).toBe(bytesReadAfterFirstPoll);
    expect(scan.children[0]!.transcriptTruncationReason).toBe("child-budget");
    expect(watcher.transientBytes).toBeLessThanOrEqual(64);
    watcher.close();
  });
});

describe("Antigravity child-work polling controller", () => {
  it("backs off only while idle, resets on launch, and clears its timer on close", async () => {
    const profileDir = await mkdtemp(join(tmpdir(), "antigravity-controller-"));
    roots.push(profileDir);
    const pending: Array<{
      callback: () => void;
      delayMs: number;
      handle: ReturnType<typeof setTimeout>;
      cleared: boolean;
    }> = [];
    const scheduler: AntigravityChildWorkPollScheduler = {
      setTimeout(callback, delayMs) {
        const handle = { unref() {} } as unknown as ReturnType<typeof setTimeout>;
        pending.push({ callback, delayMs, handle, cleared: false });
        return handle;
      },
      clearTimeout(handle) {
        const timer = pending.find((candidate) => candidate.handle === handle);
        if (timer) timer.cleared = true;
      },
    };
    const pollEvents: unknown[] = [];
    const observations: Array<{
      activeChildren: number;
      changeKinds: readonly string[];
      durationMs: number;
      fileOperations: number;
      pollIndex: number;
      projectionLatencyMs: number;
      transientBytes: number;
    }> = [];
    let holdNextPoll = false;
    let releaseHeldPoll: (() => void) | undefined;
    let heldPollStarted: (() => void) | undefined;
    const heldPollStartedPromise = new Promise<void>((resolve) => {
      heldPollStarted = resolve;
    });
    const controller = createAntigravityChildWorkController({
      acpSessionId: "root-session",
      options: {
        childWorkPollIntervalMs: 50,
        childWorkObserver: (observation) => {
          observations.push(observation);
        },
        hooks: {
          onChildWorkEvent: async ({ event }) => {
            pollEvents.push(event);
            if (!holdNextPoll) return;
            holdNextPoll = false;
            heldPollStarted?.();
            await new Promise<void>((resolve) => {
              releaseHeldPoll = resolve;
            });
          },
        },
        providerRegistry: {},
        zcodeHome: profileDir,
      },
      profileDir,
      request: {
        host: { emitEvent: async () => undefined } as never,
        selection: { modelId: "model", providerId: "provider" },
        sessionId: "session",
      } as never,
      scheduler,
    });
    const liveDelays = () =>
      pending.filter((timer) => !timer.cleared).map((timer) => timer.delayMs);
    const waitForDelay = async (delay: number) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (liveDelays().includes(delay)) return;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      throw new Error(`poll timer ${delay}ms was not scheduled`);
    };
    const fireNext = () => {
      const timer = pending.find((candidate) => !candidate.cleared);
      expect(timer).toBeDefined();
      timer!.cleared = true;
      timer!.callback();
    };

    controller.schedulePoll();
    expect(liveDelays()).toEqual([50]);
    fireNext();
    await waitForDelay(100);
    // 上限 100 ms：继续无变化也不应升到 200 ms。
    fireNext();
    await waitForDelay(100);
    expect(liveDelays()).not.toContain(200);
    expect(observations.length).toBeGreaterThanOrEqual(2);
    expect(observations.at(-1)).toMatchObject({ activeChildren: 0, changeKinds: [] });
    expect(
      observations.every(
        (observation) => observation.durationMs >= 0 && observation.projectionLatencyMs >= 0,
      ),
    ).toBe(true);

    // 出现新 child 的那次扫描必须立刻恢复快速间隔，而不是继续 100 ms 退避。
    await mkdir(
      join(
        profileDir,
        "antigravity-acp",
        "brain",
        "root-session",
        ".system_generated",
        "subagents",
      ),
      {
        recursive: true,
      },
    );
    await writeFile(
      join(
        profileDir,
        "antigravity-acp",
        "brain",
        "root-session",
        ".system_generated",
        "subagents",
        "child-new.json",
      ),
      JSON.stringify({ conversationId: "child-new", state: "SUBAGENT_STATE_RUNNING" }),
    );
    fireNext();
    await waitForDelay(50);
    expect(pollEvents.at(-1)).toMatchObject({ changeKinds: expect.arrayContaining(["new_child"]) });
    expect(observations.at(-1)).toMatchObject({
      activeChildren: 1,
      changeKinds: expect.arrayContaining(["new_child"]),
    });

    const beforeLaunchPolls = pollEvents.length;
    holdNextPoll = true;
    await controller.projector.resolveToolCall({
      kind: "invoke_subagent",
      rawInput: { Subagents: [{ Prompt: "Fast discovery", Role: "worker" }] },
      status: "running",
      title: "invoke_subagent",
      toolCallId: "launch-1",
    });
    for (let attempt = 0; attempt < 100 && pollEvents.length === beforeLaunchPolls; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(pollEvents.length).toBeGreaterThan(beforeLaunchPolls);
    await heldPollStartedPromise;
    expect(controller.getPollIntervalMs()).toBe(50);

    controller.pauseScheduledPolling();
    expect(liveDelays()).toEqual([]);
    let stopCompleted = false;
    const stopPromise = controller.stopPolling().then(() => {
      stopCompleted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stopCompleted).toBe(false);
    releaseHeldPoll?.();
    await stopPromise;
    expect(stopCompleted).toBe(true);
    expect(liveDelays()).toEqual([]);
  });

  it("keeps fast polling during discovery and serializes overlapping poll triggers", async () => {
    const profileDir = await mkdtemp(join(tmpdir(), "antigravity-controller-discovery-"));
    roots.push(profileDir);
    const pending: Array<{
      callback: () => void;
      delayMs: number;
      handle: ReturnType<typeof setTimeout>;
      cleared: boolean;
    }> = [];
    const scheduler: AntigravityChildWorkPollScheduler = {
      setTimeout(callback, delayMs) {
        const handle = { unref() {} } as unknown as ReturnType<typeof setTimeout>;
        pending.push({ callback, delayMs, handle, cleared: false });
        return handle;
      },
      clearTimeout(handle) {
        const timer = pending.find((candidate) => candidate.handle === handle);
        if (timer) timer.cleared = true;
      },
    };
    let holdNextPoll = false;
    let releaseHeldPoll: (() => void) | undefined;
    let heldPollStarted: (() => void) | undefined;
    let heldPollStartedPromise = new Promise<void>((resolve) => {
      heldPollStarted = resolve;
    });
    let pollEvents = 0;
    const controller = createAntigravityChildWorkController({
      acpSessionId: "root-session",
      options: {
        childWorkDiscoveryGraceMs: 500,
        childWorkPollIntervalMs: 50,
        hooks: {
          onChildWorkEvent: async () => {
            pollEvents += 1;
            if (!holdNextPoll) return;
            holdNextPoll = false;
            heldPollStarted?.();
            await new Promise<void>((resolve) => {
              releaseHeldPoll = resolve;
            });
          },
        },
        providerRegistry: {},
        zcodeHome: profileDir,
      },
      profileDir,
      request: {
        host: { emitEvent: async () => undefined } as never,
        selection: { modelId: "model", providerId: "provider" },
        sessionId: "session",
      } as never,
      scheduler,
    });
    const liveDelays = () =>
      pending.filter((timer) => !timer.cleared).map((timer) => timer.delayMs);
    const waitFor = async (predicate: () => boolean, label: string) => {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(label);
    };
    const fireNext = () => {
      const timer = pending.find((candidate) => !candidate.cleared);
      expect(timer).toBeDefined();
      timer!.cleared = true;
      timer!.callback();
    };

    controller.schedulePoll();
    expect(liveDelays()).toEqual([50]);
    // 空闲无变化时退避到 100 ms。
    fireNext();
    await waitFor(() => liveDelays().includes(100), "idle backoff timer was not scheduled");

    // 观察到 Agent launch 但磁盘上还没有 child record：发现期保持 50 ms 快速扫描。
    await controller.projector.resolveToolCall({
      kind: "invoke_subagent",
      rawInput: { Subagents: [{ Prompt: "Discovery", Role: "worker" }] },
      status: "running",
      title: "invoke_subagent",
      toolCallId: "launch-discovery",
    });
    await waitFor(() => liveDelays().includes(50), "discovery fast timer was not scheduled");
    expect(controller.projector.hasUnboundLaunch()).toBe(true);
    fireNext();
    await waitFor(() => liveDelays().includes(50), "discovery poll did not stay fast");
    expect(liveDelays()).not.toContain(100);
    expect(controller.getPollIntervalMs()).toBe(50);

    // 单 poll 串行：一个 poll 被 hook 挂起时，launch 唤醒的即时 poll 必须排队等待。
    const pollsBeforeHold = pollEvents;
    holdNextPoll = true;
    heldPollStarted = undefined;
    heldPollStartedPromise = new Promise<void>((resolve) => {
      heldPollStarted = resolve;
    });
    fireNext();
    await heldPollStartedPromise;
    await waitFor(() => pollEvents === pollsBeforeHold + 1, "held poll did not start");
    await controller.projector.resolveToolCall({
      kind: "invoke_subagent",
      rawInput: { Subagents: [{ Prompt: "Second", Role: "worker" }] },
      status: "running",
      title: "invoke_subagent",
      toolCallId: "launch-second",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 在途 poll 未收口前不会启动第二个 poll。
    expect(pollEvents).toBe(pollsBeforeHold + 1);
    releaseHeldPoll?.();
    await waitFor(
      () => pollEvents >= pollsBeforeHold + 2,
      "queued poll did not run after the held poll settled",
    );
    expect(liveDelays()).toContain(50);

    await controller.stopPolling();
    expect(liveDelays()).toEqual([]);
  });
});

describe("Antigravity child-work projector retention", () => {
  it("projects one real transcript turn to session events and drops the full scan snapshot", async () => {
    const marker = "PERSISTED_CHILD_RESULT_MARKER";
    const { profileDir, systemGenerated } = await createProfile([
      {
        id: "child-projection",
        status: "SUBAGENT_STATE_COMPLETED",
        transcript: `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "COMPLETED", content: marker })}\n`,
      },
    ]);
    const recordPath = join(systemGenerated, "subagents", "child-projection.json");
    await writeFile(
      recordPath,
      JSON.stringify({
        conversationId: "child-projection",
        parentToolCallId: "launch-projection",
        state: "SUBAGENT_STATE_COMPLETED",
        subagentDescriptor: { role: "worker" },
      }),
    );
    const projectedEvents: Array<{ sessionId: string; type: unknown; payload: unknown }> = [];
    const persistedEvents: Array<{ sessionId: string; type: unknown; payload: unknown }> = [];
    const host = {
      async emitEvent(type: unknown, payload: unknown) {
        persistedEvents.push({ sessionId: "parent", type, payload });
      },
      childSessions: {
        async ensureSubagentSession() {},
        async saveMessage() {},
        async upsertPart() {},
        async emitEvent(sessionId: string, type: unknown, payload: unknown) {
          projectedEvents.push({ sessionId, type, payload });
        },
      },
    };
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: "root-session",
    });
    const projector = new AntigravityChildWorkProjector({
      host: host as never,
      modelId: "test-model",
      watcher,
    });

    await projector.resolveToolCall({
      kind: "invoke_subagent",
      rawInput: { Subagents: [{ Prompt: "Return a short answer", Role: "worker" }] },
      status: "running",
      title: "invoke_subagent",
      toolCallId: "launch-projection",
    });
    const scan = await projector.poll();

    expect(scan.changeKinds).toContain("new_child");
    expect(projectedEvents.some((event) => event.type === SessionEventType.ModelStreaming)).toBe(
      true,
    );
    expect(projectedEvents.some((event) => event.type === SessionEventType.TurnComplete)).toBe(
      true,
    );
    expect(persistedEvents.some((event) => event.type === SessionEventType.SubagentStopped)).toBe(
      true,
    );
    expect(JSON.stringify(projectedEvents)).toContain(marker);
    expect(projector.latestScan?.children[0]?.newSteps).toEqual([]);
    expect(JSON.stringify(projector.latestScan)).not.toContain(marker);
    expect(projector.transientBytes).toBe(0);

    await projector.close();
    expect(watcher.transientBytes).toBe(0);
  });

  it("keeps launch metadata usable for late Agent tool updates after finalize", async () => {
    const { profileDir } = await createProfile([
      {
        id: "child-late",
        status: "SUBAGENT_STATE_COMPLETED",
        transcript: `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "COMPLETED", content: "late answer" })}\n`,
      },
    ]);
    const host = {
      async emitEvent() {},
      childSessions: {
        async emitEvent() {},
        async ensureSubagentSession() {},
        async saveMessage() {},
        async upsertPart() {},
      },
    };
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: "root-session",
    });
    const projector = new AntigravityChildWorkProjector({
      host: host as never,
      modelId: "test-model",
      watcher,
    });
    const prompt = "Keep this prompt after finalize";

    await projector.resolveToolCall({
      kind: "invoke_subagent",
      rawInput: { Subagents: [{ Prompt: prompt, Role: "worker" }] },
      status: "running",
      title: "invoke_subagent",
      toolCallId: "launch-late",
    });
    await projector.poll();
    expect(projector.transientBytes).toBe(0);

    // child 已终态，但 Agent 工具卡片的迟到的状态更新仍需要原始 prompt/description。
    const updated = await projector.updateToolCall({
      status: "completed",
      toolCallId: "launch-late",
    });
    expect(updated?.input).toMatchObject({ prompt, description: prompt });
    expect(updated?.metadata).toMatchObject({ prompt, description: prompt, status: "completed" });
    expect(projector.resolveChildAttribution("child-late").childSessionId).toMatch(
      /^sess_subagent_antigravity_/u,
    );
    await projector.close();
  });

  it("releases pending tool payloads and last text when a child finalizes", async () => {
    const toolInput = { command: `echo ${"T".repeat(1024)}` };
    const transcript = `${JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      content: "running answer",
      tool_calls: [{ name: "run_command", args: toolInput }],
    })}\n`;
    const { profileDir, systemGenerated } = await createProfile([
      { id: "child-tools", status: "SUBAGENT_STATE_RUNNING", transcript },
    ]);
    const recordPath = join(systemGenerated, "subagents", "child-tools.json");
    await writeFile(
      recordPath,
      JSON.stringify({
        conversationId: "child-tools",
        parentToolCallId: "launch-tools",
        state: "SUBAGENT_STATE_RUNNING",
        subagentDescriptor: { role: "worker" },
      }),
    );
    const emitted: Array<{ type: unknown; payload: unknown }> = [];
    const host = {
      async emitEvent() {},
      childSessions: {
        async emitEvent(_sessionId: string, type: unknown, payload: unknown) {
          emitted.push({ type, payload });
        },
        async ensureSubagentSession() {},
        async saveMessage() {},
        async upsertPart() {},
      },
    };
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: "root-session",
    });
    const projector = new AntigravityChildWorkProjector({
      host: host as never,
      modelId: "test-model",
      watcher,
    });

    await projector.resolveToolCall({
      kind: "invoke_subagent",
      rawInput: { Subagents: [{ Prompt: "Use a tool", Role: "worker" }] },
      status: "running",
      title: "invoke_subagent",
      toolCallId: "launch-tools",
    });
    await projector.poll();
    // running 期间未完成的工具输入与最后文本计入临时字节。
    expect(projector.transientBytes).toBeGreaterThan(toolInput.command.length);

    await writeFile(
      recordPath,
      JSON.stringify({
        conversationId: "child-tools",
        parentToolCallId: "launch-tools",
        state: "SUBAGENT_STATE_COMPLETED",
        subagentDescriptor: { role: "worker" },
      }),
    );
    await projector.poll();
    expect(projector.transientBytes).toBe(0);
    expect(projector.latestScan?.children[0]?.newSteps).toEqual([]);
    expect(emitted.some((event) => event.type === SessionEventType.ToolCallResult)).toBe(true);
    const updated = await projector.updateToolCall({
      status: "completed",
      toolCallId: "launch-tools",
    });
    expect(updated?.input).toMatchObject({ prompt: "Use a tool", description: "Use a tool" });
    expect(projector.resolveChildAttribution("child-tools").childSessionId).toMatch(
      /^sess_subagent_antigravity_/u,
    );
    await projector.close();
  });
});
