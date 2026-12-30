import { useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, LoaderCircle, RefreshCw, Trash2 } from "lucide-react";
import {
  DEFAULT_WEB_SEARCH_DEFAULTS,
  WEB_SEARCH_MAX_RESULTS,
  WEB_SEARCH_PROVIDERS,
  WEB_SEARCH_ROUTING_KEYS,
  WEB_SEARCH_SNIPPET_CHAR_OPTIONS,
  resolveNormalizedProviderRoute,
  type WebFetchSummaryModel,
  type WebSearchChannel,
  type WebSearchChannelStatus,
  type WebSearchDefaults,
  type WebSearchMode,
  type WebSearchProvider,
  type WebSearchProviderRouteEntry,
  type WebSearchProviderRouting,
  type WebSearchPublicConfig,
  type WebSearchRoutingKey,
} from "@zcode/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Card, CardContent } from "@/components/ui/card.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import { useSettingsSearchTarget } from "@/settings-search/SettingsSearchTarget.js";
import { ProviderKeyGroupCard, providerDisplayName } from "./ProviderKeyGroupCard.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function makeChannelId(provider: WebSearchProvider): string {
  return `${provider}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

const ROUTE_META: Readonly<
  Record<WebSearchRoutingKey, { zh: string; en: string; noteZh: string; noteEn: string }>
> = {
  textSearch: {
    zh: "文本搜索",
    en: "Text search",
    noteZh: "advanced 优先跳过 AnySearch",
    noteEn: "advanced skips AnySearch",
  },
  imageSearch: {
    zh: "搜图",
    en: "Image search",
    noteZh: "DeepSeek 独占图搜图",
    noteEn: "DeepSeek for reverse search",
  },
  webFetch: {
    zh: "单页抓取兜底",
    en: "WebFetch fallback",
    noteZh: "直抓失败自动回退",
    noteEn: "Auto fallback on failure",
  },
  webCrawl: {
    zh: "多页爬虫",
    en: "WebCrawl",
    noteZh: "map/crawl 限 2 家",
    noteEn: "map/crawl: Firecrawl & Tavily",
  },
};

export function WebSearchSettingsSection() {
  const { intl, locale } = useZCodeIntl();
  const isZh = locale.toLowerCase().startsWith("zh");
  const services = useOptionalServices();
  const platform = useOptionalPlatform();
  const webSearchService = services?.webSearchService;
  const providerSettingsService = services?.providerSettingsService;
  const { ref, highlighted } = useSettingsSearchTarget("settings.webSearch.title");

  const [config, setConfig] = useState<WebSearchPublicConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshingProvider, setRefreshingProvider] = useState<WebSearchProvider | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testingSummary, setTestingSummary] = useState(false);
  const [summaryModelOptions, setSummaryModelOptions] = useState<
    Array<{ value: string; label: string; providerId: string; modelId: string }>
  >([]);

  const loadConfig = useCallback(async () => {
    if (!webSearchService) {
      setLoading(false);
      return;
    }
    try {
      setConfig(await webSearchService.getConfig());
    } finally {
      setLoading(false);
    }
  }, [webSearchService]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    if (!providerSettingsService) return;
    let cancelled = false;
    void providerSettingsService
      .getView()
      .then((view) => {
        if (cancelled) return;
        const list: Array<{ value: string; label: string; providerId: string; modelId: string }> = [];
        for (const p of view.providers ?? []) {
          const eff = (p.effectiveConfig ?? {}) as { api?: { type?: string }; apiFormat?: string; label?: string };
          const apiType = String(eff.api?.type ?? eff.apiFormat ?? "").toLowerCase();
          if (apiType === "antigravity-acp") continue;
          const pName = p.providerName || eff.label || p.providerId;
          for (const m of p.models ?? []) {
            if (!m.modelId) continue;
            list.push({
              value: `${p.providerId}::${m.modelId}`,
              label: `${pName} / ${m.modelId}`,
              providerId: p.providerId,
              modelId: m.modelId,
            });
          }
        }
        setSummaryModelOptions(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [providerSettingsService]);

  const commitConfig = useCallback(
    async (patch: {
      mode?: WebSearchMode;
      fallbackToNative?: boolean;
      channels?: WebSearchChannel[];
      providerRouting?: WebSearchProviderRouting;
      defaults?: WebSearchDefaults;
      summaryModel?: WebFetchSummaryModel | null;
    }) => {
      if (!webSearchService) return;
      setSaving(true);
      try {
        setConfig(await webSearchService.updateConfig(patch));
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error));
      } finally {
        setSaving(false);
      }
    },
    [webSearchService],
  );

  const toPlainChannels = (list: readonly WebSearchChannelStatus[]): WebSearchChannel[] =>
    list.map(({ id, provider, label, apiKey, enabled }) => ({
      id,
      provider,
      label,
      apiKey,
      enabled,
    }));

  const handleAddKey = async (provider: WebSearchProvider, label: string, apiKey: string) => {
    if (!config) return;
    if (provider !== "anysearch" && !apiKey.trim()) {
      toast(
        isZh
          ? `请填写 ${providerDisplayName(provider)} API Key`
          : `${providerDisplayName(provider)} API Key is required`,
      );
      return;
    }
    const created: WebSearchChannel = {
      id: makeChannelId(provider),
      provider,
      label,
      apiKey: apiKey.trim(),
      enabled: true,
    };
    await commitConfig({ channels: [...toPlainChannels(config.channels), created] });
    toast(isZh ? "已添加密钥" : "Key added");
  };

  const handleMoveKey = async (provider: WebSearchProvider, index: number, delta: -1 | 1) => {
    if (!config) return;
    const plain = toPlainChannels(config.channels);
    const groupIndices = plain
      .map((ch, idx) => (ch.provider === provider ? idx : -1))
      .filter((idx) => idx >= 0);
    const target = index + delta;
    if (target < 0 || target >= groupIndices.length) return;
    const fromIdx = groupIndices[index]!;
    const toIdx = groupIndices[target]!;
    const next = [...plain];
    const tmp = next[fromIdx]!;
    next[fromIdx] = next[toIdx]!;
    next[toIdx] = tmp;
    await commitConfig({ channels: next });
  };

  const handleToggleKey = async (id: string, enabled: boolean) => {
    if (!config) return;
    await commitConfig({
      channels: toPlainChannels(config.channels).map((ch) =>
        ch.id === id ? { ...ch, enabled } : ch,
      ),
    });
  };

  const handleDeleteKey = async (id: string) => {
    if (!config) return;
    await commitConfig({
      channels: toPlainChannels(config.channels).filter((ch) => ch.id !== id),
    });
  };

  const handleUpdateKeyField = async (
    id: string,
    patch: Partial<Pick<WebSearchChannel, "label" | "apiKey">>,
  ) => {
    if (!config) return;
    await commitConfig({
      channels: toPlainChannels(config.channels).map((ch) =>
        ch.id === id ? { ...ch, ...patch } : ch,
      ),
    });
  };

  const handleDraftKeyChange = (id: string, value: string) => {
    setConfig((prev) =>
      prev
        ? {
            ...prev,
            channels: prev.channels.map((c) => (c.id === id ? { ...c, apiKey: value } : c)),
          }
        : prev,
    );
  };

  const handleRefreshAll = async () => {
    if (!webSearchService || !config) return;
    setRefreshingAll(true);
    try {
      const channels = await webSearchService.refreshUsage();
      setConfig({ ...config, channels });
    } finally {
      setRefreshingAll(false);
    }
  };

  const handleRefreshProvider = async (provider: WebSearchProvider) => {
    if (!webSearchService || !config) return;
    const ids = config.channels.filter((ch) => ch.provider === provider).map((ch) => ch.id);
    if (ids.length === 0) return;
    setRefreshingProvider(provider);
    try {
      let latest = config.channels;
      for (const id of ids) {
        latest = await webSearchService.refreshUsage(id);
      }
      setConfig({ ...config, channels: latest });
    } finally {
      setRefreshingProvider(null);
    }
  };

  const handleClearCooldown = async (channelId: string) => {
    if (!webSearchService || !config) return;
    const channels = await webSearchService.clearCooldown(channelId);
    setConfig({ ...config, channels });
    toast(isZh ? "已解除冷却" : "Cooldown cleared");
  };

  const handleTestKey = async (channel: WebSearchChannelStatus) => {
    if (!webSearchService) return;
    setTestingId(channel.id);
    try {
      const res = await webSearchService.testChannel({ channelId: channel.id });
      if (res.ok) {
        toast(
          isZh
            ? `${channel.label} 可用 · ${res.resultCount} 条结果 · ${res.latencyMs}ms`
            : `${channel.label} OK · ${res.resultCount} results · ${res.latencyMs}ms`,
        );
      } else {
        toast(res.error || (isZh ? "测试失败" : "Test failed"));
      }
      await loadConfig();
    } finally {
      setTestingId(null);
    }
  };

  const handleMoveProviderRoute = async (
    key: WebSearchRoutingKey,
    entries: WebSearchProviderRouteEntry[],
    index: number,
    delta: -1 | 1,
  ) => {
    if (!config) return;
    const target = index + delta;
    if (target < 0 || target >= entries.length) return;
    const next = [...entries];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    await commitConfig({
      providerRouting: { ...config.providerRouting, [key]: next },
    });
  };

  const handleToggleProviderRoute = async (
    key: WebSearchRoutingKey,
    entries: WebSearchProviderRouteEntry[],
    provider: WebSearchProvider,
    enabled: boolean,
  ) => {
    if (!config) return;
    const next = entries.map((item) =>
      item.provider === provider ? { ...item, enabled } : item,
    );
    await commitConfig({
      providerRouting: { ...config.providerRouting, [key]: next },
    });
  };

  const handleTestSummaryModel = async () => {
    if (!webSearchService || !config?.summaryModel) return;
    setTestingSummary(true);
    try {
      const res = await webSearchService.testSummaryModel({ model: config.summaryModel });
      if (res.ok) {
        toast(isZh ? `摘要模型可用 · ${res.latencyMs}ms` : `Summary model OK · ${res.latencyMs}ms`);
      } else {
        toast(res.error || (isZh ? "摘要模型测试失败" : "Summary model test failed"));
      }
    } finally {
      setTestingSummary(false);
    }
  };

  const handleClearCrawlCache = async () => {
    if (!webSearchService || !config) return;
    setClearingCache(true);
    try {
      const crawlCache = await webSearchService.clearCrawlCache();
      setConfig({ ...config, crawlCache });
      toast(isZh ? "已清理爬虫产物" : "Crawl artifacts cleared");
    } finally {
      setClearingCache(false);
    }
  };

  if (!webSearchService) {
    return (
      <div className="rounded-xl border border-border bg-surface p-4 text-ui-sm text-foreground-subtle">
        {isZh ? "当前环境暂不支持托管联网搜索。" : "Managed web search is unavailable here."}
      </div>
    );
  }

  if (loading && !config) {
    return (
      <div className="flex items-center gap-2 py-8 text-ui-sm text-foreground-subtle">
        <LoaderCircle className="size-4 animate-spin" />
        <span>{intl.formatMessage({ id: "common.loading" })}</span>
      </div>
    );
  }

  const mode: WebSearchMode = config?.mode ?? "native";
  const channels = config?.channels ?? [];
  const defaults: WebSearchDefaults = {
    ...DEFAULT_WEB_SEARCH_DEFAULTS,
    ...config?.defaults,
  };
  const crawlCache = config?.crawlCache ?? { jobCount: 0, fileCount: 0, totalBytes: 0 };

  return (
    <div
      ref={ref}
      className={cn("grid gap-5 rounded-xl transition-colors", highlighted && "bg-accent/40")}
      data-testid="web-search-settings-section"
    >
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-4 py-4">
          <div className="space-y-0.5">
            <div className="text-ui-base font-medium text-foreground">
              {isZh ? "搜索与抓取来源" : "Search & fetch provider mode"}
            </div>
            <div className="text-ui-sm text-foreground-subtle">
              {mode === "native"
                ? isZh
                  ? "跟随当前模型自带的联网搜索"
                  : "Use the active model's built-in search"
                : isZh
                  ? "按供应商分组管理多把密钥，两层优先级自动轮换与冷却"
                  : "Grouped provider keys with two-level priority, rotation, and cooldowns"}
            </div>
          </div>
          <div className="inline-flex rounded-lg border border-border bg-background p-0.5">
            {(
              [
                { value: "native", label: isZh ? "跟随模型原生" : "Model native" },
                { value: "external", label: isZh ? "外部搜索" : "External" },
              ] as const
            ).map((option) => (
              <button
                key={option.value}
                type="button"
                disabled={saving}
                onClick={() => void commitConfig({ mode: option.value })}
                className={cn(
                  "cursor-pointer rounded-md px-3 py-1.5 text-ui-sm font-medium transition-colors",
                  mode === option.value
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-foreground-subtle hover:text-foreground",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </CardContent>
      </Card>

      {mode === "external" ? (
        <>
          {/* 上半区：4 张供应商折叠汇总卡（展开管理多把 Key 排序/余额/开关/测试） */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-ui-base font-medium text-foreground">
                {isZh ? "供应商密钥池" : "Provider key pool"}
              </span>
              <Badge variant="secondary" className="font-normal">
                {channels.length}
              </Badge>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshingAll || channels.length === 0}
              onClick={() => void handleRefreshAll()}
            >
              <RefreshCw className={cn("size-3.5", refreshingAll && "animate-spin")} />
              {isZh ? "刷新全部额度" : "Refresh all quotas"}
            </Button>
          </div>

          <div className="grid gap-2.5">
            {WEB_SEARCH_PROVIDERS.map((provider) => (
              <ProviderKeyGroupCard
                key={provider}
                provider={provider}
                items={channels.filter((ch) => ch.provider === provider)}
                isZh={isZh}
                saving={saving}
                refreshing={refreshingAll || refreshingProvider === provider}
                testingId={testingId}
                onOpenExternal={(url) => void platform?.openExternal?.(url)}
                onAddKey={handleAddKey}
                onRefreshProvider={handleRefreshProvider}
                onMoveKey={handleMoveKey}
                onToggleKey={handleToggleKey}
                onDeleteKey={handleDeleteKey}
                onUpdateKeyField={handleUpdateKeyField}
                onDraftKeyChange={handleDraftKeyChange}
                onClearCooldown={handleClearCooldown}
                onTestKey={handleTestKey}
              />
            ))}
          </div>

          {/* 下半区：四组能力优先级（按供应商排序，每组最多 2–4 行） */}
          {channels.length > 0 ? (
            <div className="grid gap-3 pt-1">
              <div className="text-ui-base font-medium text-foreground">
                {isZh ? "按能力设置供应商优先级" : "Per-capability provider priority"}
              </div>
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {WEB_SEARCH_ROUTING_KEYS.map((key) => {
                  const meta = ROUTE_META[key];
                  const entries = resolveNormalizedProviderRoute(
                    channels,
                    config?.providerRouting,
                    key,
                    config?.routing,
                  );
                  return (
                    <Card key={key}>
                      <CardContent className="grid gap-2 py-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-ui-sm font-medium text-foreground">
                            {isZh ? meta.zh : meta.en}
                          </span>
                          <span className="text-ui-xs text-foreground-subtle">
                            {isZh ? meta.noteZh : meta.noteEn}
                          </span>
                        </div>
                        {entries.length === 0 ? (
                          <div className="py-2 text-ui-xs text-foreground-subtle">
                            {isZh ? "暂无支持此能力的已配置供应商" : "No compatible provider yet"}
                          </div>
                        ) : (
                          <div className="grid gap-1.5">
                            {entries.map((entry, idx) => {
                              const count = channels.filter(
                                (c) => c.provider === entry.provider && c.enabled && !c.cooldown,
                              ).length;
                              return (
                                <div
                                  key={entry.provider}
                                  className={cn(
                                    "flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-1.5",
                                    !entry.enabled && "opacity-55",
                                  )}
                                >
                                  <div className="flex min-w-0 items-center gap-2">
                                    <span className="font-mono text-ui-xs text-foreground-subtle">
                                      {idx + 1}
                                    </span>
                                    <Badge variant="outline" className="font-normal">
                                      {providerDisplayName(entry.provider)}
                                    </Badge>
                                    <span className="text-ui-xs text-foreground-subtle">
                                      {isZh ? `${count} 可用` : `${count} ready`}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-0.5">
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-sm"
                                      disabled={idx === 0 || saving}
                                      onClick={() =>
                                        void handleMoveProviderRoute(key, entries, idx, -1)
                                      }
                                      aria-label="Move provider up"
                                    >
                                      <ArrowUp className="size-3.5" />
                                    </Button>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-sm"
                                      disabled={idx === entries.length - 1 || saving}
                                      onClick={() =>
                                        void handleMoveProviderRoute(key, entries, idx, 1)
                                      }
                                      aria-label="Move provider down"
                                    >
                                      <ArrowDown className="size-3.5" />
                                    </Button>
                                    <Switch
                                      checked={entry.enabled}
                                      onCheckedChange={(enabled) =>
                                        void handleToggleProviderRoute(
                                          key,
                                          entries,
                                          entry.provider,
                                          enabled,
                                        )
                                      }
                                      aria-label={`${meta.en} ${entry.provider}`}
                                    />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* 默认搜索参数（1–10 适配 AnySearch 上限） */}
          <Card>
            <CardContent className="grid grid-cols-1 gap-3 py-3.5 sm:grid-cols-3">
              <div className="grid gap-1">
                <span className="text-ui-sm font-medium text-foreground">
                  {isZh ? `默认条数 (1–${WEB_SEARCH_MAX_RESULTS})` : `Default results (1–${WEB_SEARCH_MAX_RESULTS})`}
                </span>
                <Input
                  type="number"
                  min={1}
                  max={WEB_SEARCH_MAX_RESULTS}
                  value={defaults.maxResults}
                  onChange={(e) => {
                    const n = Math.min(
                      WEB_SEARCH_MAX_RESULTS,
                      Math.max(1, Math.round(Number(e.target.value) || 8)),
                    );
                    void commitConfig({ defaults: { ...defaults, maxResults: n } });
                  }}
                />
              </div>
              <div className="grid gap-1">
                <span className="text-ui-sm font-medium text-foreground">
                  {isZh ? "默认搜索深度" : "Default search depth"}
                </span>
                <Select
                  value={defaults.searchDepth}
                  onValueChange={(value) =>
                    void commitConfig({
                      defaults: { ...defaults, searchDepth: value as "basic" | "advanced" },
                    })
                  }
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="basic">basic</SelectItem>
                    <SelectItem value="advanced">advanced</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1">
                <span className="text-ui-sm font-medium text-foreground">
                  {isZh ? "单条摘要长度" : "Snippet chars per item"}
                </span>
                <Select
                  value={String(defaults.snippetChars)}
                  onValueChange={(value) =>
                    void commitConfig({
                      defaults: {
                        ...defaults,
                        snippetChars: Number(value) as (typeof WEB_SEARCH_SNIPPET_CHAR_OPTIONS)[number],
                      },
                    })
                  }
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {WEB_SEARCH_SNIPPET_CHAR_OPTIONS.map((chars) => (
                      <SelectItem key={chars} value={String(chars)}>
                        {chars}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="flex items-center justify-between gap-4 py-3.5">
              <span className="text-ui-base text-foreground">
                {isZh
                  ? "外部渠道全部不可用时回退模型原生"
                  : "Fallback to model native when all external channels fail"}
              </span>
              <Switch
                checked={config?.fallbackToNative ?? true}
                disabled={saving}
                onCheckedChange={(fallbackToNative) => void commitConfig({ fallbackToNative })}
              />
            </CardContent>
          </Card>
        </>
      ) : null}

      {/* WebFetch 大页独立摘要模型（≤ 24 KB 直返 Markdown；> 24 KB 用此模型 20s 摘要） */}
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-4 py-3.5">
          <div className="space-y-0.5">
            <div className="text-ui-base font-medium text-foreground">
              {isZh ? "WebFetch 摘要模型" : "WebFetch summary model"}
            </div>
            <div className="text-ui-sm text-foreground-subtle">
              {isZh
                ? "≤ 24 KB 网页直返 Markdown；大页用此模型摘要（20s 超时回退预览）"
                : "Pages ≤ 24 KB return markdown directly; larger pages summarize here (20s fallback)"}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Select
              value={
                config?.summaryModel
                  ? `${config.summaryModel.providerId}::${config.summaryModel.modelId}`
                  : "__follow__"
              }
              onValueChange={(value) => {
                if (value === "__follow__") {
                  void commitConfig({ summaryModel: null });
                  return;
                }
                const picked = summaryModelOptions.find((item) => item.value === value);
                if (picked) {
                  void commitConfig({
                    summaryModel: { providerId: picked.providerId, modelId: picked.modelId },
                  });
                }
              }}
            >
              <SelectTrigger className="w-[240px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__follow__">
                  {isZh ? "跟随当前主模型" : "Follow active model"}
                </SelectItem>
                {summaryModelOptions.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!config?.summaryModel || testingSummary}
              onClick={() => void handleTestSummaryModel()}
            >
              {testingSummary ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
              {isZh ? "测试" : "Test"}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-4 py-3.5">
          <div className="space-y-0.5">
            <div className="text-ui-base font-medium text-foreground">
              {isZh ? "爬虫产物缓存" : "Crawl artifact cache"}
            </div>
            <div className="text-ui-sm text-foreground-subtle">
              {isZh
                ? `${crawlCache.jobCount} 次任务 · ${formatBytes(crawlCache.totalBytes)}（超 7 天自动清理）`
                : `${crawlCache.jobCount} jobs · ${formatBytes(crawlCache.totalBytes)} (auto-pruned after 7 days)`}
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={clearingCache || crawlCache.jobCount === 0}
            onClick={() => void handleClearCrawlCache()}
          >
            {clearingCache ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : (
              <Trash2 className="size-3.5" />
            )}
            {isZh ? "立即清理" : "Clear now"}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
