import { useEffect, useRef, useState } from "react";
import { Check, RefreshCw } from "lucide-react";
import { ANTIGRAVITY_QUOTA_FORCE_MIN_INTERVAL_MS } from "@zcode/shared";
import type {
  AntigravityAccountRpcQuota,
  AntigravityAccountRpcQuotaGroup,
  AntigravityAccountRpcQuotaWindow,
} from "@zcode/services";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { AntigravityPlanTierBadge } from "@/settings/model-provider-section/AntigravityPlanTierBadge.js";
import {
  formatAntigravityQuotaResetCountdown,
  shortAntigravityQuotaGroupName,
} from "@/settings/model-provider-section/antigravityAccountPresentation.js";
import {
  antigravityQuotaSessionKey,
  supportsAntigravityQuota,
  useAntigravityQuotaStore,
} from "@/store/antigravityQuotaStore.js";

const quotaMessage = (key: string) => ({ id: `settings.modelProvider.antigravity.${key}` });
const emptyAccounts = [] as const;

function quotaGroups(
  quota?: AntigravityAccountRpcQuota,
): readonly AntigravityAccountRpcQuotaGroup[] {
  if (quota?.groups?.length) return quota.groups;
  const byName = new Map<string, AntigravityAccountRpcQuotaGroup>();
  for (const window of quota?.windows ?? []) {
    const slot =
      window.window === "5h"
        ? "fiveHour"
        : window.window === "weekly" || window.window === "7d"
          ? "weekly"
          : null;
    if (!slot) continue;
    const name = window.name || "Antigravity";
    const group = byName.get(name) ?? { name };
    if (!group[slot] || group[slot].usedPercent < window.usedPercent) {
      byName.set(name, { ...group, [slot]: window });
    }
  }
  return [...byName.values()];
}

function usedPercent(window?: AntigravityAccountRpcQuotaWindow) {
  return window && Number.isFinite(window.usedPercent)
    ? Math.max(0, Math.min(100, window.usedPercent))
    : 0;
}

function matchesModel(group: AntigravityAccountRpcQuotaGroup, modelId: string) {
  const family = modelId.toLowerCase().match(/^(gemini|claude|gpt)/u)?.[1];
  const label = group.name.toLowerCase();
  return (
    family !== undefined &&
    (label.includes(family) || (family === "gpt" && label.includes("openai")))
  );
}

function scheduleIdle(callback: () => void) {
  if (typeof globalThis.requestIdleCallback === "function") {
    const id = globalThis.requestIdleCallback(callback, { timeout: 1500 });
    return () => globalThis.cancelIdleCallback(id);
  }
  const id = globalThis.setTimeout(callback, 0);
  return () => globalThis.clearTimeout(id);
}

function QuotaWindow({
  weekly,
  window,
  now,
}: {
  weekly?: boolean;
  window?: AntigravityAccountRpcQuotaWindow;
  now: number;
}) {
  const { intl, locale } = useZCodeIntl();
  const percent = usedPercent(window);
  const label = intl.formatMessage(quotaMessage(weekly ? "headerQuota7d" : "headerQuota5h"));
  const countdown =
    percent > 0 ? formatAntigravityQuotaResetCountdown(window?.resetsAt, now) : null;
  return (
    <div className="min-w-0 space-y-1 tabular-nums">
      <div className="flex flex-wrap items-baseline gap-x-1.5 text-ui-xs">
        <span className="text-foreground-subtle">{label}</span>
        <span className="font-medium">
          {window ? new Intl.NumberFormat(locale, { style: "percent" }).format(percent / 100) : "—"}
        </span>
        {countdown ? <span className="ml-auto text-foreground-subtle">{countdown}</span> : null}
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-foreground/15" aria-hidden="true">
        <div
          className={cn("h-full rounded-full", percent >= 85 ? "bg-warning" : "bg-foreground/80")}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

export function AntigravityQuotaRing({
  workspaceKey,
  activeSessionId,
  remoteSessionId,
}: {
  workspaceKey: string;
  activeSessionId?: string | null;
  remoteSessionId?: string;
}) {
  const { antigravityAccountService: service } = useServices();
  const { intl, locale } = useZCodeIntl();
  const host = useAntigravityQuotaStore((state) => service && state.hosts.get(service));
  const sessionKey = activeSessionId
    ? antigravityQuotaSessionKey(workspaceKey, activeSessionId, remoteSessionId)
    : null;
  const selection = useAntigravityQuotaStore((state) =>
    sessionKey ? state.sessions.get(sessionKey) : undefined,
  );
  const accounts = host?.accounts ?? emptyAccounts;
  const activeCandidate =
    selection && accounts.find((account) => account.providerId === selection.providerId);
  const active =
    activeCandidate && supportsAntigravityQuota(activeCandidate) ? activeCandidate : undefined;
  const selected =
    active ??
    accounts.find(
      (account) => account.profileId === host?.recentProfileId && supportsAntigravityQuota(account),
    ) ??
    accounts.find(supportsAntigravityQuota);
  const profileId = selected?.profileId;
  const canReadSelected = !sessionKey || selection !== undefined;
  const activeProfileId = active?.profileId;
  const [open, setOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const popoverVisible = Boolean(open && selected && service);
  const [now, setNow] = useState(Date.now);
  const previousTurn = useRef<{ key: string | null; running?: boolean }>({ key: null });
  const title = intl.formatMessage(quotaMessage("headerQuotaTitle"));

  useEffect(() => {
    if (!service) return;
    return scheduleIdle(() => {
      void useAntigravityQuotaStore
        .getState()
        .listAccounts(service)
        .catch(() => undefined);
    });
  }, [service]);

  useEffect(() => {
    if (service && activeProfileId)
      useAntigravityQuotaStore.getState().rememberAccount(service, activeProfileId);
  }, [service, activeProfileId]);

  useEffect(() => {
    if (!service || !profileId || !canReadSelected) return;
    return scheduleIdle(() => {
      void useAntigravityQuotaStore.getState().readQuota(service, profileId);
    });
  }, [canReadSelected, profileId, service]);

  const running = selection?.running;
  useEffect(() => {
    const previous = previousTurn.current;
    previousTurn.current = { key: sessionKey, running };
    if (
      service &&
      activeProfileId &&
      previous.key === sessionKey &&
      previous.running &&
      running === false
    ) {
      void useAntigravityQuotaStore.getState().readQuota(service, activeProfileId);
    }
  }, [activeProfileId, running, service, sessionKey]);

  // 仅展开时更新可见的相对时间与按钮冷却；时钟绝不发起任何额度 RPC。
  useEffect(() => {
    if (!popoverVisible) return;
    const id = globalThis.setTimeout(() => setNow(Date.now()), 1000);
    return () => globalThis.clearTimeout(id);
  }, [popoverVisible, now]);

  if (!service || !selected) return null;
  const profileQuota = host?.quota.get(selected.profileId)?.quota;
  const groups = quotaGroups(profileQuota);
  const matching =
    active && selection ? groups.filter((group) => matchesModel(group, selection.modelId)) : [];
  const relevant = matching.length === 1 ? matching : groups;
  const fiveHour = Math.max(0, ...relevant.map((group) => usedPercent(group.fiveHour)));
  const weekly = Math.max(0, ...relevant.map((group) => usedPercent(group.weekly)));
  const percent = Math.max(fiveHour, weekly);
  const usageLabel = (key: string, value: number) =>
    `${intl.formatMessage(quotaMessage(key))} ${new Intl.NumberFormat(locale, { style: "percent" }).format(value / 100)}`;
  const shortUsage = usageLabel("headerQuota5h", fiveHour);
  const longUsage = usageLabel("headerQuota7d", weekly);
  const tooltip =
    relevant.length === 0
      ? title
      : weekly >= fiveHour
        ? `Antigravity · ${longUsage} (${shortUsage})`
        : `Antigravity · ${shortUsage} (${longUsage})`;
  const ordered = [selected, ...accounts.filter((account) => account !== selected)];
  const supported = ordered.filter(supportsAntigravityQuota);
  const busy = supported.some(({ profileId: id }) => host?.quota.get(id)?.inFlight);
  const coolingDown = (id: string) => {
    const settled = host?.quota.get(id)?.settledAt;
    return settled !== undefined && now - settled < ANTIGRAVITY_QUOTA_FORCE_MIN_INTERVAL_MS;
  };
  const refresh = (force: boolean) => {
    const { readQuota } = useAntigravityQuotaStore.getState();
    // 入队顺序即优先顺序；收起态不排入其它账号。
    for (const account of supported)
      void readQuota(service, account.profileId, force ? { force: true } : undefined);
  };
  const lastUpdated = Math.max(
    0,
    ...ordered.map(
      ({ profileId: id }) => Date.parse(host?.quota.get(id)?.quota?.checkedAt ?? "") || 0,
    ),
  );
  const updatedLabel = lastUpdated
    ? new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(
        -Math.max(0, Math.floor((now - lastUpdated) / 60_000)),
        "minute",
      )
    : null;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setTooltipOpen(false);
        if (next) {
          setNow(Date.now());
          refresh(false);
        }
      }}
    >
      <ControlHintTooltip
        title={tooltip}
        side="bottom"
        open={!popoverVisible && tooltipOpen}
        onOpenChange={(next) => setTooltipOpen(!popoverVisible && next)}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            aria-label={tooltip}
            data-testid="antigravity-header-quota-ring"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
              className="size-4!"
            >
              <circle cx="8" cy="8" r="6.5" strokeWidth="2" className="stroke-foreground/15" />
              {percent > 0 ? (
                <circle
                  cx="8"
                  cy="8"
                  r="6.5"
                  pathLength="100"
                  transform="rotate(-90 8 8)"
                  strokeWidth="2"
                  strokeDasharray={`${percent} ${100 - percent}`}
                  className={
                    percent >= 98
                      ? "stroke-destructive"
                      : percent >= 85
                        ? "stroke-warning"
                        : "stroke-foreground/80"
                  }
                />
              ) : null}
            </svg>
          </Button>
        </PopoverTrigger>
      </ControlHintTooltip>
      <PopoverContent
        align="end"
        aria-label={title}
        className="w-80 max-w-[calc(100vw-1rem)] space-y-2 rounded-xl border-popover-border bg-popover p-2.5 shadow-md"
        data-testid="antigravity-header-quota-popover"
      >
        <div className="flex items-center gap-2 px-1">
          <h2 className="flex-1 truncate text-ui-sm font-semibold">{title}</h2>
          {updatedLabel ? (
            <span className="text-ui-xs text-foreground-subtle">
              {intl.formatMessage(quotaMessage("headerQuotaCheckedAt"), { time: updatedLabel })}
            </span>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={intl.formatMessage(quotaMessage("headerQuotaRefresh"))}
            aria-busy={busy}
            disabled={busy || supported.every(({ profileId: id }) => coolingDown(id))}
            onClick={() => refresh(true)}
          >
            <RefreshCw className={cn("size-3.5", busy && "motion-safe:animate-spin")} />
          </Button>
        </div>
        <div className="max-h-[min(24rem,var(--radix-popover-content-available-height))] space-y-1.5 overflow-y-auto">
          {ordered.map((account) => {
            const id = account.profileId;
            const entry = host?.quota.get(id);
            const rows = quotaGroups(entry?.quota);
            const current = id === profileId;
            const label = account.accountEmail || account.displayName || id;
            return (
              <div
                key={id}
                className={cn(
                  "space-y-2 rounded-lg border p-2",
                  current ? "border-primary/45 bg-accent" : "border-border",
                )}
              >
                <div className="flex items-center gap-1.5">
                  <span title={label} className="min-w-0 flex-1 truncate text-ui-sm font-medium">
                    {label}
                  </span>
                  <AntigravityPlanTierBadge planTierName={account.planTierName} />
                  {current ? (
                    <span aria-label={intl.formatMessage(quotaMessage("headerQuotaActiveAccount"))}>
                      <Check className="size-3.5 text-primary" aria-hidden="true" />
                    </span>
                  ) : null}
                </div>
                {rows.map((group) => (
                  <div key={group.name} className="space-y-1">
                    <div className="text-ui-xs text-foreground-subtle">
                      {shortAntigravityQuotaGroupName(group.name)}
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <QuotaWindow window={group.fiveHour} now={now} />
                      <QuotaWindow weekly window={group.weekly} now={now} />
                    </div>
                  </div>
                ))}
                {entry?.error && !entry.inFlight ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-auto whitespace-normal p-0 text-start text-ui-xs text-destructive"
                    disabled={coolingDown(id)}
                    onClick={() =>
                      void useAntigravityQuotaStore
                        .getState()
                        .readQuota(service, id, { force: true })
                    }
                  >
                    {intl.formatMessage(quotaMessage("headerQuotaError"))}
                  </Button>
                ) : rows.length === 0 ? (
                  <p className="text-ui-xs text-foreground-subtle">
                    {intl.formatMessage(
                      quotaMessage(entry?.inFlight ? "headerQuotaLoading" : "headerQuotaNoData"),
                    )}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
