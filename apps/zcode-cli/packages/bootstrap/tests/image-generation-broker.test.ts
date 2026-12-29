import { describe, expect, it, vi } from "vitest";
import {
  zcodeImageGenerateProgressNotificationSchema,
  zcodeProtocolMethods,
} from "@zcode/shared";
import { createProtocolImageGenerationBroker } from "../src/zcode-protocol/image-generation-broker.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";

interface FakeRequestCall {
  method: string;
  params: Record<string, unknown>;
}

function makeContext(overrides: {
  governanceMode?: "native" | "intent";
  requestClientImpl?: (call: FakeRequestCall, options?: { signal?: AbortSignal }) => Promise<unknown>;
} = {}) {
  const calls: FakeRequestCall[] = [];
  const context = {
    sessions: new Map([
      [
        "sess-1",
        {
          workspace: { workspacePath: "C:/proj", workspaceIdentity: "ws-id-1" },
          defaultGovernanceMode: overrides.governanceMode ?? "native",
          app: { runtime: { getGovernanceMode: () => overrides.governanceMode ?? "native" } },
        },
      ],
    ]),
    imageGenerateProgressListeners: new Map<string, Set<(index: number, item: unknown) => void>>(),
    requestClient: vi.fn(async (method: string, params: Record<string, unknown>, _schema: unknown, options?: { signal?: AbortSignal }) => {
      const call = { method, params };
      calls.push(call);
      if (overrides.requestClientImpl) return overrides.requestClientImpl(call, options);
      if (method === zcodeProtocolMethods.interactionImageGenerateCancel) return { cancelled: true };
      if (method === zcodeProtocolMethods.interactionImageGenerate) {
        return { ok: true, images: [{ id: "img_1", status: "succeeded", prompt: "hello" }] };
      }
      return { ok: true, images: [], deletedIds: [], summary: "ok" };
    }),
  } as unknown as ZCodeProtocolAgentServerContext;
  return { context, calls };
}

describe("createProtocolImageGenerationBroker", () => {
  it("fills workspace/project context from session records and forwards cancel on abort", async () => {
    const { context, calls } = makeContext({
      requestClientImpl: (call, options) =>
        new Promise((resolve, reject) => {
          if (call.method === zcodeProtocolMethods.interactionImageGenerateCancel) {
            resolve({ cancelled: true });
            return;
          }
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    });
    const broker = createProtocolImageGenerationBroker(context);
    const controller = new AbortController();
    const pending = broker.generate(
      { sessionId: "sess-1", requests: [{ prompt: "hello" }], requestId: "req-1" },
      { signal: controller.signal },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await expect(pending).rejects.toThrow();
    const genCall = calls.find((c) => c.method === zcodeProtocolMethods.interactionImageGenerate)!;
    expect(genCall.params).toMatchObject({
      sessionId: "sess-1",
      workspaceKey: "ws-id-1",
      workspacePath: "C:/proj",
      requestId: "req-1",
      requests: [{ prompt: "hello" }],
    });
    const cancelCall = calls.find((c) => c.method === zcodeProtocolMethods.interactionImageGenerateCancel);
    expect(cancelCall?.params).toEqual({ requestId: "req-1" });
  });

  it("isolates concurrent batch progress by requestId and unregisters listeners on completion", async () => {
    const { context } = makeContext();
    const broker = createProtocolImageGenerationBroker(context);
    const settledA: Array<{ index: number; id: string | null }> = [];
    const settledB: Array<{ index: number; id: string | null }> = [];

    let releaseA!: () => void;
    context.requestClient = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === zcodeProtocolMethods.interactionImageGenerate) {
        if (params.requestId === "batch-A") {
          await new Promise<void>((resolve) => {
            releaseA = resolve;
          });
        }
      }
      return { ok: true, images: [] };
    });

    const promiseA = broker.generate(
      { sessionId: "sess-1", requests: [{ prompt: "a" }], requestId: "batch-A" },
      { onItemSettled: (item, index) => settledA.push({ index, id: item.id }) },
    );
    const promiseB = broker.generate(
      { sessionId: "sess-1", requests: [{ prompt: "b" }], requestId: "batch-B" },
      { onItemSettled: (item, index) => settledB.push({ index, id: item.id }) },
    );

    const progress = context.imageGenerateProgressListeners!;
    const dispatch = (requestId: string, index: number, id: string) => {
      const parsed = zcodeImageGenerateProgressNotificationSchema.safeParse({
        requestId,
        index,
        result: { id, status: "succeeded", prompt: "p" },
      });
      expect(parsed.success).toBe(true);
      for (const listener of progress.get(requestId) ?? []) {
        listener(index, { id, status: "succeeded", prompt: "p" });
      }
    };
    dispatch("batch-A", 0, "img_a0");
    dispatch("batch-B", 0, "img_b0");
    dispatch("batch-A", 1, "img_a1");

    expect(settledA).toEqual([{ index: 0, id: "img_a0" }, { index: 1, id: "img_a1" }]);
    expect(settledB).toEqual([{ index: 0, id: "img_b0" }]);

    releaseA();
    await Promise.all([promiseA, promiseB]);
    expect(progress.size).toBe(0);
  });

  it("fails closed on save_to in Intent mode before issuing reverse RPC", async () => {
    const { context, calls } = makeContext({ governanceMode: "intent" });
    const broker = createProtocolImageGenerationBroker(context);
    const result = await broker.generate({
      sessionId: "sess-1",
      requests: [{ prompt: "x", saveTo: "out/x.png" }],
    });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("intent_workspace_binary_write_disallowed");
    expect(calls.some((c) => c.method === zcodeProtocolMethods.interactionImageGenerate)).toBe(false);
  });
});
