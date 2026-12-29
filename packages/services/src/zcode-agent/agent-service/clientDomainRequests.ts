import {
  type ZCodeProtocolTrace,
  resolveWorkspaceKey,
  zcodeAutomationCheckTaskBindingParamsSchema,
  zcodeAutomationCreateParamsSchema,
  zcodeAutomationDeleteParamsSchema,
  zcodeAutomationPauseParamsSchema,
  zcodeAutomationListParamsSchema,
  zcodeAutomationUpdateParamsSchema,
  zcodeOffPeakCreateParamsSchema,
  zcodeOffPeakListParamsSchema,
  workerWorktreeAcquireParamsSchema,
  workerWorktreeDiscardParamsSchema,
  workerWorktreeInspectParamsSchema,
  workerWorktreeMergeParamsSchema,
  OFF_PEAK_PROVIDER_IDS,
  zcodeProtocolMethods,
  type ZCodeProtocolRequestId,
} from "@zcode/shared";
import type { ZCodeAgentWorkspaceTarget } from "../zcodeAgent.js";
import type { ZCodeProtocolClient } from "../zcodeProtocolClient.js";
import type { ZCodeAgentServiceContext } from "./types.js";
import {
  toProtocolAutomation,
  toProtocolOffPeakTaskSnapshot,
  respondOffPeakInternalError,
  resolveOffPeakAllowedModels,
  resolveOffPeakCreateModel,
  resolveOffPeakToolSelection,
} from "./helpers.js";

export interface ClientDomainRequestContext {
  ctx: ZCodeAgentServiceContext;
  client: ZCodeProtocolClient;
  workspace: ZCodeAgentWorkspaceTarget;
  request: { id: ZCodeProtocolRequestId; method: string; params?: unknown; trace?: ZCodeProtocolTrace };
}

export function handleClientDomainRequest({
  ctx,
  client,
  workspace,
  request,
}: ClientDomainRequestContext): boolean {
  const {
    options,
    automationService,
    automationTaskIndexRepo,
  } = ctx;

  if (
    request.method === zcodeProtocolMethods.workerWorktreeAcquire ||
    request.method === zcodeProtocolMethods.workerWorktreeInspect ||
    request.method === zcodeProtocolMethods.workerWorktreeMerge ||
    request.method === zcodeProtocolMethods.workerWorktreeDiscard
  ) {
    const service = options?.resolveWorkerWorktreeService?.();
    if (!service) {
      void client.respondError(request.id, {
        code: -32601,
        message: "Worker worktree service is unavailable on this host",
      });
      return true;
    }
    const workspaceKey = (workspace.workspaceIdentity?.trim() || workspace.workspacePath) as string;
    void (async () => {
      try {
        if (request.method === zcodeProtocolMethods.workerWorktreeAcquire) {
          const parsed = workerWorktreeAcquireParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            await client.respondError(request.id, {
              code: -32602,
              message: "Invalid worker worktree acquire params",
              data: parsed.error.flatten(),
            });
            return;
          }
          // 修复原因：此前仅传项目主目录 workspace.workspacePath，任务级 worktree 会话嵌套派发隔离 Worker 时
          // 会错把主仓库作为基线与合入目标。这里保持 workspaceKey 为项目身份不变，优先从唯一事实源 tasks-index
          // 读取该任务的 root_path（meta.cwd），未命中再回退请求携带的 cwd，交由 Host 服务做 fail-closed 归属校验。
          const taskMeta = await automationTaskIndexRepo
            .getTaskMeta({
              workspacePath: workspace.workspacePath,
              workspaceIdentity: workspace.workspaceIdentity,
              taskId: parsed.data.sessionId,
            })
            .catch(() => null);
          const sessionCwd = taskMeta?.cwd?.trim() || parsed.data.cwd?.trim() || undefined;
          await client.respond(
            request.id,
            await service.acquire({
              workspaceKey,
              workspacePath: workspace.workspacePath,
              ...(sessionCwd ? { cwd: sessionCwd } : {}),
              sessionId: parsed.data.sessionId,
              agentId: parsed.data.agentId,
              executionId: parsed.data.executionId,
              ...(parsed.data.batchId ? { batchId: parsed.data.batchId } : {}),
            }),
          );
          return;
        }
        if (request.method === zcodeProtocolMethods.workerWorktreeInspect) {
          const parsed = workerWorktreeInspectParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            await client.respondError(request.id, {
              code: -32602,
              message: "Invalid worker worktree inspect params",
              data: parsed.error.flatten(),
            });
            return;
          }
          await client.respond(
            request.id,
            await service.inspect({ ...parsed.data, workspaceKey }),
          );
          return;
        }
        if (request.method === zcodeProtocolMethods.workerWorktreeMerge) {
          const parsed = workerWorktreeMergeParamsSchema.safeParse(request.params);
          if (!parsed.success) {
            await client.respondError(request.id, {
              code: -32602,
              message: "Invalid worker worktree merge params",
              data: parsed.error.flatten(),
            });
            return;
          }
          await client.respond(
            request.id,
            await service.merge({ ...parsed.data, workspaceKey }),
          );
          return;
        }
        const parsed = workerWorktreeDiscardParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          await client.respondError(request.id, {
            code: -32602,
            message: "Invalid worker worktree discard params",
            data: parsed.error.flatten(),
          });
          return;
        }
        await client.respond(
          request.id,
          await service.discard({ ...parsed.data, workspaceKey }),
        );
      } catch (error) {
        await client.respondError(request.id, {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return true;
  }

  if (request.method === zcodeProtocolMethods.automationCreate) {
    const parsed = zcodeAutomationCreateParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid automation create params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    void (async () => {
      try {
        const automation = await automationService.create({
          title: parsed.data.title ?? "",
          cronExpr: parsed.data.cronExpr,
          relativeDelayMinutes: parsed.data.relativeDelayMinutes,
          // 会话侧长间隔 carrier（intervalUnit+interval）透传给 service 归一化为权威 scheduleRule。
          intervalUnit: parsed.data.intervalUnit,
          interval: parsed.data.interval,
          prompt: parsed.data.prompt,
          modelSelection: parsed.data.modelSelection,
          mode: parsed.data.mode,
          targetTaskId: parsed.data.targetTaskId,
          botDeliveryTarget: parsed.data.botDeliveryTarget,
          workspacePath: workspace.workspacePath,
          workspaceIdentity: workspace.workspaceIdentity,
          recurring: parsed.data.recurring ?? true,
          maxRuns: parsed.data.maxRuns,
        });
        if (automation.targetTaskId) {
          const taskMeta = await automationTaskIndexRepo
            .getTaskMeta({
              workspacePath: automation.workspacePath,
              workspaceIdentity: automation.workspaceIdentity,
              taskId: automation.targetTaskId,
            })
            .catch(() => null);
          if (taskMeta) {
            await automationTaskIndexRepo.updateTaskPresentation({
              ...taskMeta,
              presentation: {
                // 会话内创建的 automation 复用当前 session；显式写入标记供 V4 侧栏展示。
                cronAutomationId: automation.automationId,
              },
            });
          }
        }
        await client.respond(request.id, {
          automation: toProtocolAutomation(automation),
        });
      } catch (error) {
        await client.respondError(request.id, {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return true;
  }

  if (request.method === zcodeProtocolMethods.offPeakCreate) {
    const parsed = zcodeOffPeakCreateParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid off-peak create params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    void (async () => {
      try {
        const offPeakTaskService = options?.resolveOffPeakTaskService?.();
        if (!offPeakTaskService) {
          await client.respondError(request.id, {
            code: -32601,
            message: "Off-peak task service is unavailable on this host",
          });
          return;
        }
        const grayConfig = await options
          ?.resolveOffPeakClientConfig?.()
          .catch(() => undefined);
        // 工具注册后灰度被关闭/配置解析失败时，不能继续走"白名单为空"的推导
        // （显式 model 会误报 model_not_allowed，省略 model 会以空模型落库）；直接返回稳定分类。
        // 模型视图可同时包含两个域；必须用已有支持快照确认归属，不能从首个 Provider 猜。
        const support =
          resolveOffPeakAllowedModels(grayConfig).length > 0
            ? await offPeakTaskService.getCodingPlanSupport()
            : undefined;
        const providerId = support?.supported
          ? OFF_PEAK_PROVIDER_IDS[support.providerFamily]
          : undefined;
        const allowedModels = providerId
          ? resolveOffPeakAllowedModels(grayConfig, providerId)
          : [];
        if (allowedModels.length === 0) {
          await client.respond(request.id, {
            ok: false,
            failureStage: "client_validation",
            errorCategory: "client_validation",
            errorCode: "offpeak_disabled",
          });
          return;
        }
        // model 白名单预校：显式入参不在白名单返回稳定分类，
        // 复用 client_validation 分类 + 专用 errorCode，不扩分类枚举。
        // 匹配与 thoughtLevel/UI 同语义（trim + 大小写不敏感），命中后回写白名单原写法。
        const model = resolveOffPeakCreateModel(allowedModels, parsed.data.model);
        if (model === null) {
          await client.respond(request.id, {
            ok: false,
            failureStage: "client_validation",
            errorCategory: "client_validation",
            errorCode: "model_not_allowed",
          });
          return;
        }
        const modelSelection =
          grayConfig && providerId
            ? resolveOffPeakToolSelection(
                grayConfig.modelSelectionView,
                providerId,
                model,
                parsed.data.thoughtLevel,
              )
            : undefined;
        if (!modelSelection) {
          await client.respond(request.id, {
            ok: false,
            failureStage: "client_validation",
            errorCategory: "client_validation",
            errorCode: "model_not_allowed",
          });
          return;
        }
        const result = await offPeakTaskService.createTask({
          title: parsed.data.title,
          prompt: parsed.data.prompt,
          permissionMode: parsed.data.permissionMode ?? "yolo",
          modelSelection,
          // 会话内创建绑定当前会话，派发时 resume 该会话执行。
          ...(parsed.data.boundSessionId
            ? { boundSessionId: parsed.data.boundSessionId }
            : {}),
          // workspace 由 host 从当前 session 注入（对称 automation/create），不进协议参数。
          workspacePath: workspace.workspacePath,
          ...(workspace.workspaceIdentity
            ? { workspaceIdentity: workspace.workspaceIdentity }
            : {}),
        });
        if (!result.ok) {
          // 失败分类原样过协议（不 respondError），供 CLI handler 翻译为稳定错误。
          await client.respond(request.id, {
            ok: false,
            failureStage: result.failureStage,
            errorCategory: result.errorCategory,
            errorCode: result.errorCode,
          });
          return;
        }
        await client.respond(request.id, {
          ok: true,
          task: toProtocolOffPeakTaskSnapshot(result.task),
        });
      } catch (error) {
        await respondOffPeakInternalError(client, request, workspace, error);
      }
    })();
    return true;
  }

  if (request.method === zcodeProtocolMethods.offPeakList) {
    const parsed = zcodeOffPeakListParamsSchema.safeParse(request.params ?? {});
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid off-peak list params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    void (async () => {
      try {
        const offPeakTaskService = options?.resolveOffPeakTaskService?.();
        if (!offPeakTaskService) {
          await client.respondError(request.id, {
            code: -32601,
            message: "Off-peak task service is unavailable on this host",
          });
          return;
        }
        const workspaceKey = resolveWorkspaceKey(workspace);
        const tasks = (await offPeakTaskService.list())
          .filter((task) => task.workspaceKey === workspaceKey)
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, 20);
        await client.respond(request.id, {
          tasks: tasks.map(toProtocolOffPeakTaskSnapshot),
        });
      } catch (error) {
        await respondOffPeakInternalError(client, request, workspace, error);
      }
    })();
    return true;
  }

  if (request.method === zcodeProtocolMethods.automationList) {
    const parsed = zcodeAutomationListParamsSchema.safeParse(request.params ?? {});
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid automation list params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    void (async () => {
      try {
        const automations = await automationService.list(workspace);
        await client.respond(request.id, {
          automations: automations.map(toProtocolAutomation),
        });
      } catch (error) {
        await client.respondError(request.id, {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return true;
  }

  if (request.method === zcodeProtocolMethods.automationCheckTaskBinding) {
    const parsed = zcodeAutomationCheckTaskBindingParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid automation task binding params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    void (async () => {
      try {
        const bound = await automationService.hasTaskBinding({
          workspacePath: workspace.workspacePath,
          workspaceIdentity: workspace.workspaceIdentity,
          targetTaskId: parsed.data.targetTaskId,
        });
        await client.respond(request.id, { bound });
      } catch (error) {
        await client.respondError(request.id, {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return true;
  }

  if (request.method === zcodeProtocolMethods.automationUpdate) {
    const parsed = zcodeAutomationUpdateParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid automation update params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    void (async () => {
      try {
        const automation = await automationService.update(
          parsed.data.automationId,
          {
            title: parsed.data.title,
            cronExpr: parsed.data.cronExpr,
            prompt: parsed.data.prompt,
            recurring: parsed.data.recurring,
            maxRuns: parsed.data.maxRuns,
            // 会话侧长间隔 carrier（intervalUnit+interval）透传给 service 归一化为权威 scheduleRule。
            intervalUnit: parsed.data.intervalUnit,
            interval: parsed.data.interval,
          },
          workspace,
        );
        if (!automation) {
          throw new Error("Scheduled task not found in the current workspace.");
        }
        await client.respond(request.id, {
          automation: toProtocolAutomation(automation),
        });
      } catch (error) {
        await client.respondError(request.id, {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return true;
  }

  if (request.method === zcodeProtocolMethods.automationDelete) {
    const parsed = zcodeAutomationDeleteParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid automation delete params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    void (async () => {
      try {
        const deleted = await automationService.delete(parsed.data.automationId, workspace);
        await client.respond(request.id, { deleted });
      } catch (error) {
        await client.respondError(request.id, {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return true;
  }

  if (request.method === zcodeProtocolMethods.automationPause) {
    const parsed = zcodeAutomationPauseParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid automation pause params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    void (async () => {
      try {
        // CronPauseSelf 的目标来自 CLI loop 的本轮 automationId；Host 只做当前 workspace
        // 内的条件暂停，不存在的 / 非 active 的任务返回 paused=false 而不是错误。
        const paused = await automationService.pause(parsed.data.automationId, workspace);
        await client.respond(request.id, { paused });
      } catch (error) {
        await client.respondError(request.id, {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return true;
  }

  return false;
}
