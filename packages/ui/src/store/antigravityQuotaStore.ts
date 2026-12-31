import { create } from "zustand";
import {
  ANTIGRAVITY_QUOTA_DEFAULT_MIN_INTERVAL_MS,
  ANTIGRAVITY_QUOTA_FORCE_MIN_INTERVAL_MS,
  type AntigravityQuotaReadOptions,
} from "@zcode/shared";
import type {
  AntigravityAccountRpcQuota,
  AntigravityAccountRpcSummary,
  IAntigravityAccountService,
} from "@zcode/services";
import { logger } from "@/logger.js";

export type QuotaService = Pick<IAntigravityAccountService, "listAccounts" | "readQuota">;

interface QuotaEntry {
  readonly quota?: AntigravityAccountRpcQuota;
  readonly error?: true;
  readonly requestedAt?: number;
  readonly settledAt?: number;
  readonly inFlight?: Promise<void>;
}

type Accounts = readonly AntigravityAccountRpcSummary[];
interface HostState {
  readonly accounts?: Accounts;
  readonly recentProfileId?: string;
  readonly quota: ReadonlyMap<string, QuotaEntry>;
}

interface SessionSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly running: boolean;
}

interface QuotaState {
  readonly hosts: WeakMap<QuotaService, HostState>;
  readonly sessions: ReadonlyMap<string, SessionSelection>;
  listAccounts(service: QuotaService): Promise<Accounts>;
  rememberAccount(service: QuotaService, profileId: string): void;
  setSession(key: string, selection: SessionSelection): () => void;
  readQuota(
    service: QuotaService,
    profileId: string,
    options?: AntigravityQuotaReadOptions,
  ): Promise<void>;
}

export function supportsAntigravityQuota(account: AntigravityAccountRpcSummary): boolean {
  return account.authMethod === "oauth-personal" || account.authMethod === "oauth-business";
}

export function antigravityQuotaSessionKey(
  workspaceKey: string,
  sessionId: string,
  remoteSessionId?: string | null,
): string {
  return JSON.stringify([workspaceKey, remoteSessionId?.trim() || null, sessionId]);
}

export const useAntigravityQuotaStore = create<QuotaState>((set, get) => {
  const accountsInFlight = new WeakMap<QuotaService, Promise<Accounts>>();
  const hosts = new WeakMap<QuotaService, HostState>();
  let queue = Promise.resolve();
  const updateHost = (service: QuotaService, update: (host: HostState) => HostState) => {
    const host = hosts.get(service) ?? { quota: new Map() };
    const next = update(host);
    if (next !== host) {
      hosts.set(service, next);
      set({ hosts });
    }
  };
  const updateQuota = (service: QuotaService, profileId: string, entry: QuotaEntry) => {
    updateHost(service, (host) => ({ ...host, quota: new Map(host.quota).set(profileId, entry) }));
  };
  return {
    hosts,
    sessions: new Map(),
    listAccounts(service) {
      const existing = accountsInFlight.get(service);
      if (existing) return existing;
      const promise = Promise.resolve()
        .then(() => service.listAccounts())
        .then((accounts) => {
          updateHost(service, (host) => {
            const byId = new Map(accounts.map((account) => [account.profileId, account]));
            const oldById = new Map(host.accounts?.map((account) => [account.profileId, account]));
            const quota = new Map(
              [...host.quota].filter(([id]) => {
                const next = byId.get(id);
                const previous = oldById.get(id);
                return (
                  next &&
                  previous?.accountEmail === next.accountEmail &&
                  previous?.authMethod === next.authMethod
                );
              }),
            );
            return { ...host, accounts, quota };
          });
          return accounts;
        })
        .finally(() => accountsInFlight.delete(service));
      accountsInFlight.set(service, promise);
      return promise;
    },
    rememberAccount(service, profileId) {
      updateHost(service, (host) =>
        host.recentProfileId === profileId ? host : { ...host, recentProfileId: profileId },
      );
    },
    setSession(key, selection) {
      set((state) => ({ sessions: new Map(state.sessions).set(key, selection) }));
      return () =>
        set((state) => {
          if (state.sessions.get(key) !== selection) return state;
          const sessions = new Map(state.sessions);
          sessions.delete(key);
          return { sessions };
        });
    },
    readQuota(service, profileId, options) {
      const host = hosts.get(service);
      const account = host?.accounts?.find((candidate) => candidate.profileId === profileId);
      if (!account || !supportsAntigravityQuota(account)) return Promise.resolve();
      const current = host?.quota.get(profileId);
      if (current?.inFlight) return current.inFlight;
      const force = options?.force === true;
      const minimumInterval = force
        ? ANTIGRAVITY_QUOTA_FORCE_MIN_INTERVAL_MS
        : ANTIGRAVITY_QUOTA_DEFAULT_MIN_INTERVAL_MS;
      const lastAt = force ? current?.settledAt : current?.requestedAt;
      if (lastAt !== undefined && Date.now() - lastAt < minimumInterval) return Promise.resolve();
      const isCurrent = () => get().hosts.get(service)?.quota.get(profileId)?.inFlight === promise;
      const promise = queue.then(async () => {
        // 登出/换账号后丢弃旧请求及迟到结果，不让配额回填到新账号上。
        if (!isCurrent()) return;
        const requestedAt = Date.now();
        try {
          const quota = await service.readQuota(profileId, force ? { force: true } : undefined);
          if (isCurrent()) {
            const checkedAt = Date.parse(quota.checkedAt);
            updateQuota(service, profileId, {
              quota,
              requestedAt,
              settledAt: quota.throttled && Number.isFinite(checkedAt) ? checkedAt : Date.now(),
            });
          }
        } catch (error: unknown) {
          if (!isCurrent()) return;
          logger.warn("[AntigravityQuota] 查询额度失败", error);
          updateQuota(service, profileId, {
            quota: current?.quota,
            error: true,
            requestedAt,
            settledAt: Date.now(),
          });
        }
      });
      queue = promise.then(
        () => undefined,
        () => undefined,
      );
      updateQuota(service, profileId, { ...current, inFlight: promise });
      return promise;
    },
  };
});
