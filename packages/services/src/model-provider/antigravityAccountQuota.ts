import type {
  AntigravityAuthService,
  AntigravityQuotaProbe,
  AntigravityQuotaResult,
} from "@zcode/provider-node";
import type { AntigravityQuotaReadOptions } from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

const log = createServiceLogger("antigravity-account");

interface QuotaPorts {
  readonly auth: Pick<AntigravityAuthService, "getCredential" | "updateCredentialMetadata">;
  getProbe(): Promise<AntigravityQuotaProbe>;
  getBaseEnv(): Promise<Record<string, string>>;
  profileDir(id: string): string;
  run(operation: () => Promise<AntigravityQuotaResult>): Promise<AntigravityQuotaResult>;
}

/** 每个账户服务实例仅持有一条配额队列。 */
export class AntigravityAccountQuota {
  readonly #quotaFlights = new Map<
    string,
    { options: { force: boolean }; promise: Promise<AntigravityQuotaResult> }
  >();
  #quotaQueue: Promise<void> = Promise.resolve();

  constructor(private readonly ports: QuotaPorts) {}

  async drain(profileId: string): Promise<void> {
    await this.#quotaFlights.get(profileId)?.promise.catch(() => undefined);
  }

  readQuota(
    profileId: string,
    options?: AntigravityQuotaReadOptions,
  ): Promise<AntigravityQuotaResult> {
    const id = profileId.trim();
    const pending = this.#quotaFlights.get(id);
    if (pending) {
      pending.options.force ||= options?.force === true;
      return pending.promise;
    }
    // 多个 attachment 共用 Host 队列；单个账号失败不能阻塞下一账号。
    const request = { force: options?.force === true };
    const promise = this.#quotaQueue
      .then(() => this.#readQuota(id, request))
      .finally(() => {
        this.#quotaFlights.delete(id);
      });
    this.#quotaFlights.set(id, { options: request, promise });
    this.#quotaQueue = promise.then(
      () => undefined,
      () => undefined,
    );
    return promise;
  }

  async #readQuota(
    id: string,
    options: AntigravityQuotaReadOptions,
  ): Promise<AntigravityQuotaResult> {
    const { auth } = this.ports;
    const credential = await auth.getCredential(id);
    if (!credential) throw new Error(`Antigravity 账号尚未登录: ${id}`);
    return this.ports.run(async () => {
      const [probe, baseEnv] = await Promise.all([this.ports.getProbe(), this.ports.getBaseEnv()]);
      const result = await probe.readQuota(
        {
          profileId: id,
          profileDir: this.ports.profileDir(id),
          authMethod: credential.authMethod,
          baseEnv,
          expectedEmail: credential.accountEmail ?? null,
          expectedTokenSha256: credential.tokenSha256 ?? null,
        },
        options,
      );
      // 老账号升级到稳定 refresh_token 指纹或发生同账号刷新后，顺手回写新指纹完成自愈。
      if (result.tokenSha256 && result.tokenSha256 !== credential.tokenSha256) {
        await auth
          .updateCredentialMetadata(id, { tokenSha256: result.tokenSha256 })
          .catch((error: unknown) => {
            log.warn(undefined, "Antigravity 稳定 token 指纹回写失败", {
              profileId: id,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
      return result;
    });
  }
}
