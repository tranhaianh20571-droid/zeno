// External Turn 跨会话协同（Session Control）宿主桥接：
// 复用 runtime.sessionControlBinding 与 @zcode/session-control/contracts 权威 schema，
// 保持 retryOf -> requestId 幂等语义与写操作 permissionBroker 审批。
import {
  SessionEventType,
  type ExternalTurnSessionControlHost,
  type ExternalTurnSessionControlMethod,
  type SessionEvent,
} from "@zcode/contracts";
import * as schemas from "@zcode/session-control/contracts";
import type { z } from "zod";
import type { TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { sessionControlForRuntime } from "../../tool/session-control/contract.js";
import { sessionControlToolsByKind } from "../../tool/session-control/index.js";
import { requestWorkerPermission } from "./external-turn-worker-shared.js";

export interface ExternalTurnSessionControlHostOptions {
  readonly traceContext: TraceContext;
  readonly events: SessionEvent[];
  readonly abortSignal?: AbortSignal;
}

interface MethodSpec {
  readonly toolName: string;
  readonly readOnly: boolean;
  readonly input: (kind: "cli" | "app") => z.ZodType;
  readonly output: (kind: "cli" | "app") => z.ZodType;
  readonly appOnly?: boolean;
}

const METHOD_SPECS: Readonly<Record<ExternalTurnSessionControlMethod, MethodSpec>> = {
  listSessions: {
    toolName: "ListSessions",
    readOnly: true,
    input: (k) => (k === "cli" ? schemas.cliListSessionsInputSchema : schemas.appListSessionsInputSchema),
    output: (k) => (k === "cli" ? schemas.listSessionsResultSchema : schemas.appListSessionsResultSchema),
  },
  readSession: {
    toolName: "ReadSession",
    readOnly: true,
    input: (k) => (k === "cli" ? schemas.cliReadSessionInputSchema : schemas.appReadSessionInputSchema),
    output: () => schemas.readSessionResultSchema,
  },
  createSession: {
    toolName: "CreateSession",
    readOnly: false,
    input: (k) => (k === "cli" ? schemas.cliCreateSessionInputSchema : schemas.appCreateSessionInputSchema),
    output: () => schemas.createSessionResultSchema,
  },
  forkSession: {
    toolName: "ForkSession",
    readOnly: false,
    input: (k) => (k === "cli" ? schemas.cliForkSessionInputSchema : schemas.appForkSessionInputSchema),
    output: () => schemas.forkSessionResultSchema,
  },
  sendToSession: {
    toolName: "SendToSession",
    readOnly: false,
    input: (k) => (k === "cli" ? schemas.cliSendToSessionInputSchema : schemas.appSendToSessionInputSchema),
    output: () => schemas.sendToSessionResultSchema,
  },
  waitSessions: {
    toolName: "WaitSessions",
    readOnly: true,
    input: (k) => (k === "cli" ? schemas.cliWaitSessionsInputSchema : schemas.appWaitSessionsInputSchema),
    output: () => schemas.waitSessionsResultSchema,
  },
  interruptSession: {
    toolName: "InterruptSession",
    readOnly: false,
    input: (k) =>
      k === "cli" ? schemas.cliInterruptSessionInputSchema : schemas.appInterruptSessionInputSchema,
    output: () => schemas.mutationResultSchema,
  },
  renameSession: {
    toolName: "RenameSession",
    readOnly: false,
    input: (k) => (k === "cli" ? schemas.cliRenameSessionInputSchema : schemas.appRenameSessionInputSchema),
    output: () => schemas.mutationResultSchema,
  },
  listProjects: {
    toolName: "ListProjects",
    readOnly: true,
    appOnly: true,
    input: () => schemas.appListProjectsInputSchema,
    output: () => schemas.listProjectsResultSchema,
  },
  openSession: {
    toolName: "OpenSession",
    readOnly: false,
    appOnly: true,
    input: () => schemas.appOpenSessionInputSchema,
    output: () => schemas.openSessionResultSchema,
  },
  setSessionArchived: {
    toolName: "SetSessionArchived",
    readOnly: false,
    appOnly: true,
    input: () => schemas.appSetSessionArchivedInputSchema,
    output: () => schemas.mutationResultSchema,
  },
  setSessionPinned: {
    toolName: "SetSessionPinned",
    readOnly: false,
    appOnly: true,
    input: () => schemas.appSetSessionPinnedInputSchema,
    output: () => schemas.mutationResultSchema,
  },
};

function modelFacing(schema: z.ZodType): z.ZodType {
  const variant = (schema as { tool?: z.ZodType }).tool;
  return variant ?? schema;
}

function hasRetryOf(schema: z.ZodType): boolean {
  const shape = (schema as { shape?: Record<string, unknown> }).shape;
  return shape !== undefined && "retryOf" in shape;
}

export function createExternalTurnSessionControlHost(
  runtime: AgentRuntimeInternal,
  options: ExternalTurnSessionControlHostOptions,
): ExternalTurnSessionControlHost | undefined {
  const binding = sessionControlForRuntime(
    runtime.sessionControlBinding,
    runtime.config.taskType,
    runtime.sessionId,
  );
  if (!binding) return undefined;
  const kind = binding.kind;
  const fallbackEntriesByName = new Map(
    sessionControlToolsByKind[kind].map((entry) => [entry.metadata.name, entry]),
  );

  const emitEvent = async (
    type: typeof SessionEventType.PermissionRequested | typeof SessionEventType.PermissionResolved,
    payload: Record<string, unknown>,
  ): Promise<void> => {
    const event = runtime.createEvent(type, payload, options.traceContext);
    await runtime.appendEvent(event, options.traceContext);
    options.events.push(event);
  };

  return {
    kind,
    async invoke(method, rawInput, callOptions) {
      const spec = METHOD_SPECS[method];
      if (!spec || (spec.appOnly && kind !== "app")) {
        return {
          ok: false,
          code: "unavailable",
          error: `Session control method "${method}" is unavailable in "${kind}" context.`,
        };
      }
      const toolSchema = modelFacing(spec.input(kind));
      const toolCallId =
        callOptions?.toolCallId ?? `zcode_session_${method}_${crypto.randomUUID()}`;
      const needsIdentity = hasRetryOf(toolSchema);
      let parsed: Record<string, unknown>;
      try {
        parsed = toolSchema.parse(rawInput) as Record<string, unknown>;
      } catch (error) {
        return {
          ok: false,
          code: "invalid_input",
          error: error instanceof Error ? error.message : String(error),
        };
      }
      const retryOf = typeof parsed.retryOf === "string" ? parsed.retryOf : undefined;
      const requestId = retryOf ?? toolCallId;
      const { retryOf: _retryOf, ...rest } = parsed;
      const facadeInput = needsIdentity ? { ...rest, requestId } : rest;

      if (!spec.readOnly) {
        const approval = await requestWorkerPermission(runtime, {
          toolName: spec.toolName,
          toolInput: parsed,
          toolCallId,
          // 传入权威 session_control ToolEntry 兜底，确保外部审批始终携带 session_control.<method> 与正确风险位。
          fallbackEntry: fallbackEntriesByName.get(spec.toolName),
          traceContext: options.traceContext,
          events: options.events,
          abortSignal: callOptions?.signal ?? options.abortSignal,
          emitEvent,
          defaultReason: `${spec.toolName} modifies or sends work to another Zeno session`,
        });
        if (!approval.allowed) {
          return {
            ok: false,
            code: "denied",
            error: approval.reason ?? `${spec.toolName} was denied by the user.`,
          };
        }
      }

      try {
        const trusted = {
          ...binding.context(),
          signal: callOptions?.signal ?? options.abortSignal,
          traceId: options.traceContext.traceId,
          turnId: options.traceContext.turnId,
          toolCallId,
        };
        const fn = (
          binding.control as unknown as Record<
            string,
            (ctx: typeof trusted, value: unknown) => Promise<unknown>
          >
        )[method];
        if (!fn) {
          return {
            ok: false,
            code: "unavailable",
            error: `Session control capability "${method}" is unavailable.`,
          };
        }
        const data = spec.output(kind).parse(await fn(trusted, facadeInput));
        return { ok: true, data };
      } catch (error) {
        const baseMessage = error instanceof Error ? error.message : String(error);
        const code =
          error instanceof schemas.SessionControlError ? error.code : undefined;
        const message = needsIdentity
          ? `${baseMessage} (This request may already have been admitted. Its identity is requestId=${requestId}: to retry this exact request, pass it as \`retryOf\`. Do not start a new request.)`
          : baseMessage;
        return { ok: false, ...(code ? { code } : {}), error: message };
      }
    },
  };
}
