// External Turn 定时任务（Automation）宿主桥接：
// 复用 runtime.automationPort、contracts 的 Cron*InputSchema 与 Core permissionBroker；
// 定时任务执行轮严格拒绝 create/update/delete，pauseSelf 只认 Host 注入的本轮 automationId。
import {
  CronCreateInputSchema,
  CronDeleteInputSchema,
  CronListInputSchema,
  CronPauseSelfInputSchema,
  CronUpdateInputSchema,
  SessionEventType,
  type CronAutomation,
  type ExternalTurnAutomationAction,
  type ExternalTurnAutomationHost,
  type ModelSelection,
  type SessionEvent,
} from "@zcode/contracts";
import type { TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  cronCreateToolEntry,
  cronDeleteToolEntry,
  cronUpdateToolEntry,
} from "../../tool/handlers/cron.js";
import type { ToolEntry } from "../../tool/types.js";
import { requestWorkerPermission } from "./external-turn-worker-shared.js";

export interface ExternalTurnAutomationHostOptions {
  readonly traceContext: TraceContext;
  readonly events: SessionEvent[];
  readonly abortSignal?: AbortSignal;
  readonly selection: ModelSelection;
  readonly automationId?: string;
  readonly isAutomationTurn: boolean;
}

const ACTION_TOOL_NAME: Readonly<Record<ExternalTurnAutomationAction, string>> = {
  list: "CronList",
  create: "CronCreate",
  update: "CronUpdate",
  delete: "CronDelete",
  pauseSelf: "CronPauseSelf",
};

const MUTATION_FALLBACK_ENTRY: Readonly<
  Record<"create" | "update" | "delete", ToolEntry>
> = {
  create: cronCreateToolEntry,
  update: cronUpdateToolEntry,
  delete: cronDeleteToolEntry,
};

function toModelAutomation(automation: CronAutomation): CronAutomation {
  return {
    automationId: automation.automationId,
    title: automation.title,
    cronExpr: automation.cronExpr,
    prompt: automation.prompt,
    enabled: automation.enabled,
    lifecycleStatus: automation.lifecycleStatus,
    nextRunAt: automation.nextRunAt,
    lastRunAt: automation.lastRunAt,
    runCount: automation.runCount,
    recurring: automation.recurring,
    maxRuns: automation.maxRuns,
    scheduleRule: automation.scheduleRule,
  };
}

export function createExternalTurnAutomationHost(
  runtime: AgentRuntimeInternal,
  options: ExternalTurnAutomationHostOptions,
): ExternalTurnAutomationHost {
  const emitEvent = async (
    type: typeof SessionEventType.PermissionRequested | typeof SessionEventType.PermissionResolved,
    payload: Record<string, unknown>,
  ): Promise<void> => {
    const event = runtime.createEvent(type, payload, options.traceContext);
    await runtime.appendEvent(event, options.traceContext);
    options.events.push(event);
  };

  return {
    async invoke(action, rawInput, callOptions) {
      const port = runtime.automationPort;
      if (!port || runtime.config.taskType === "subagent_child") {
        return {
          ok: false,
          code: "unavailable",
          error: "Scheduled automations are unavailable in this session.",
        };
      }
      const toolName = ACTION_TOOL_NAME[action];
      if (
        options.isAutomationTurn &&
        (action === "create" || action === "update" || action === "delete")
      ) {
        return {
          ok: false,
          code: "permission_denied",
          error: `${toolName} is not allowed while running a scheduled automation.`,
        };
      }
      if (action === "pauseSelf") {
        const automationId = options.automationId?.trim();
        if (!automationId) {
          return {
            ok: false,
            code: "permission_denied",
            error: "CronPauseSelf is only available while running a scheduled automation.",
          };
        }
        try {
          CronPauseSelfInputSchema.parse(rawInput);
          const paused = await port.pause({ id: automationId });
          return {
            ok: true,
            data: {
              paused,
              id: automationId,
              message: paused
                ? `Paused automation ${automationId}. It will not run on schedule until the user resumes it.`
                : `Automation ${automationId} is not active (already paused, completed, failed, or deleted), so nothing changed.`,
            },
          };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      try {
        if (action === "list") {
          CronListInputSchema.parse(rawInput);
          const automations = await port.list();
          return { ok: true, data: { automations: automations.map(toModelAutomation) } };
        }
        const toolCallId =
          callOptions?.toolCallId ?? `zcode_cron_${action}_${crypto.randomUUID()}`;
        const parsed =
          action === "create"
            ? CronCreateInputSchema.parse(rawInput)
            : action === "update"
              ? CronUpdateInputSchema.parse(rawInput)
              : CronDeleteInputSchema.parse(rawInput);
        const approval = await requestWorkerPermission(runtime, {
          toolName,
          toolInput: parsed as Record<string, unknown>,
          toolCallId,
          // 传入内置权威 ToolEntry 兜底，避免部分精简运行时未向 registry 注册定时任务工具时丢失 permissionName。
          fallbackEntry: MUTATION_FALLBACK_ENTRY[action],
          traceContext: options.traceContext,
          events: options.events,
          abortSignal: callOptions?.signal ?? options.abortSignal,
          emitEvent,
          defaultReason: `${toolName} modifies scheduled automations in this workspace`,
        });
        if (!approval.allowed) {
          return {
            ok: false,
            code: "denied",
            error: approval.reason ?? `${toolName} was denied by the user.`,
          };
        }
        if (action === "create") {
          const createInput = parsed as ReturnType<typeof CronCreateInputSchema.parse>;
          const automation = await port.create(createInput, {
            model: `${options.selection.providerId}/${options.selection.modelId}`,
            sessionId: runtime.sessionId,
          });
          return {
            ok: true,
            data: {
              automation: toModelAutomation(automation),
              message: `Created automation ${automation.automationId}.`,
            },
          };
        }
        if (action === "update") {
          const updateInput = parsed as ReturnType<typeof CronUpdateInputSchema.parse>;
          const automation = await port.update(updateInput);
          return {
            ok: true,
            data: {
              automation: toModelAutomation(automation),
              message: `Updated automation ${automation.automationId}.`,
            },
          };
        }
        const deleteInput = parsed as ReturnType<typeof CronDeleteInputSchema.parse>;
        const deleted = await port.delete(deleteInput);
        return {
          ok: true,
          data: {
            deleted,
            id: deleteInput.id,
            message: deleted
              ? `Deleted automation ${deleteInput.id}.`
              : `Automation ${deleteInput.id} was not found in the current workspace.`,
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
