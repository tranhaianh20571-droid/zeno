import { useCallback, useEffect, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ExternalLink,
  LoaderCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react";
import {
  WEB_SEARCH_ANYSEARCH_CONSOLE_URL,
  WEB_SEARCH_PROVIDERS,
  WEB_SEARCH_ROUTING_KEYS,
  resolveNormalizedRouteEntries,
  type WebSearchChannel,
  type WebSearchChannelStatus,
  type WebSearchMode,
  type WebSearchProvider,
  type WebSearchPublicConfig,
  type WebSearchRouteEntry,
  type WebSearchRouting,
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
import { ApiKeyInput } from "@/settings/model-provider-section/ApiKeyInput.js";
import { useSettingsSearchTarget } from "@/settings-search/SettingsSearchTarget.js";

function formatClock(timestamp: number): string {
  const d = new Date(timestamp);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function makeChannelId(provider: WebSearchProvider): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${provider}-${Date.now().toString(36)}-${rand}`;
}

function providerLabel(provider: WebSearchProvider): string {
  switch (provider) {
    case "tavily":
      return "Tavily";
    case "deepseek":
      return "DeepSeek";
    case "firecrawl":
      return "Firecrawl";
    case "anysearch":
      return "AnySearch";
  }
}

function cooldownLabel(
  cooldown: NonNullable<WebSearchChannelStatus["cooldown"]>,
  isZh: boolean,
): string {
  if (cooldown.reason === "auth_invalid") return isZh ? "Key 无效" : "Invalid key";
  if (cooldown.reason === "rate_limited") {
    return isZh
      ? `限流至 ${formatClock(cooldown.until)}`
      : `Rate limited until ${formatClock(cooldown.until)}`;
  }
  return isZh
    ? `额度冷却至 ${formatClock(cooldown.until)}`
    : `Quota cooldown until ${formatClock(cooldown.until)}`;
}

function formatQuotaText(channel: WebSearchChannelStatus, isZh: boolean): string {
  const quota = channel.quota;
  if (channel.provider === "anysearch") {
    return isZh ? `本机 ${channel.localRequestCount} 次` : `${channel.localRequestCount} req`;
  }
  if (channel.provider === "deepseek") {
    if (quota?.source === "remote" && typeof quota.remaining === "number") {
      return `${quota.remaining.toFixed(2)} ${quota.currency ?? ""}`.trim();
    }
    return isZh ? `本机 ${channel.localRequestCount} 次` : `${channel.localRequestCount} req`;
  }
  if (quota?.source === "remote" && typeof quota.remaining === "number") {
    return typeof quota.limit === "number"
      ? `${quota.remaining} / ${quota.limit}`
      : isZh
        ? `剩余 ${quota.remaining}`
        : `${quota.remaining} left`;
  }
  return isZh ? `本机 ${channel.localRequestCount} 次` : `${channel.localRequestCount} req`;
}

const ROUTE_META: Readonly<
  Record<WebSearchRoutingKey, { zh: string; en: string; noteZh: string; noteEn: string }>
> = {
  textSearch: {
    zh: "文本搜索",
    en: "Text search",
    noteZh: "WebSearch",
    noteEn: "WebSearch",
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
    noteZh: "map/crawl 限 Firecrawl·Tavily",
    noteEn: "map/crawl: Firecrawl & Tavily",
  },
};

export function WebSearchSettingsSection() {
  const { intl, locale } = useZCodeIntl();
  const isZh = locale.toLowerCase().startsWith("zh");
  const services = useOptionalServices();
  const platform = useOptionalPlatform();
  const webSearchService = services?.webSearchService;
  const { ref, highlighted } = useSettingsSearchTarget("settings.webSearch.title");

  const [config, setConfig] = useState<WebSearchPublicConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [editingId, setEditingId] = useState<string | null>(null);

  const [adding, setAdding] = useState(false);
  const [newProvider, setNewProvider] = useState<WebSearchProvider>("tavily");
  const [newLabel, setNewLabel] = useState("");
  const [newApiKey, setNewApiKey] = useState("");
  const [showNewKey, setShowNewKey] = useState(false);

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

  const commitConfig = useCallback(
    async (patch: {
      mode?: WebSearchMode;
      fallbackToNative?: boolean;
      channels?: WebSearchChannel[];
      routing?: WebSearchRouting;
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

  const handleAddChannel = async () => {
    if (!config) return;
    if (newProvider !== "anysearch" && !newApiKey.trim()) {
      toast(
        isZh
          ? `请填写 ${providerLabel(newProvider)} API Key`
          : `${providerLabel(newProvider)} API Key is required`,
      );
      return;
    }
    const label =
      newLabel.trim() ||
      `${providerLabel(newProvider)} ${config.channels.filter((c) => c.provider === newProvider).length + 1}`;
    const created: WebSearchChannel = {
      id: makeChannelId(newProvider),
      provider: newProvider,
      label,
      apiKey: newApiKey.trim(),
      enabled: true,
    };
    await commitConfig({ channels: [...toPlainChannels(config.channels), created] });
    setNewLabel("");
    setNewApiKey("");
    setShowNewKey(false);
    setAdding(false);
    toast(isZh ? "已添加搜索渠道" : "Channel added");
  };

  const handleToggleChannel = async (id: string, enabled: boolean) => {
    if (!config) return;
    const next = toPlainChannels(config.channels).map((ch) =>
      ch.id === id ? { ...ch, enabled } : ch,
    );
    await commitConfig({ channels: next });
  };

  const handleDeleteChannel = async (id: string) => {
    if (!config) return;
    const next = toPlainChannels(config.channels).filter((ch) => ch.id !== id);
    await commitConfig({ channels: next });
  };

  const handleUpdateChannelField = async (
    id: string,
    patch: Partial<Pick<WebSearchChannel, "label" | "apiKey">>,
  ) => {
    if (!config) return;
    const next = toPlainChannels(config.channels).map((ch) =>
      ch.id === id ? { ...ch, ...patch } : ch,
    );
    await commitConfig({ channels: next });
  };

  const handleRouteUpdate = async (key: WebSearchRoutingKey, nextEntries: WebSearchRouteEntry[]) => {
    if (!config) return;
    const nextRouting: WebSearchRouting = { ...config.routing, [key]: nextEntries };
    await commitConfig({ routing: nextRouting });
  };

  const handleMoveRoute = async (
    key: WebSearchRoutingKey,
    entries: WebSearchRouteEntry[],
    index: number,
    delta: -1 | 1,
  ) => {
    const target = index + delta;
    if (target < 0 || target >= entries.length) return;
    const next = [...entries];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    await handleRouteUpdate(key, next);
  };

  const handleRefreshUsage = async (channelId?: string) => {
    if (!webSearchService || !config) return;
    setRefreshingAll(true);
    try {
      const channels = await webSearchService.refreshUsage(channelId);
      setConfig({ ...config, channels });
    } finally {
      setRefreshingAll(false);
    }
  };

  const handleClearCooldown = async (channelId: string) => {
    if (!webSearchService || !config) return;
    const channels = await webSearchService.clearCooldown(channelId);
    setConfig({ ...config, channels });
    toast(isZh ? "已解除冷却" : "Cooldown cleared");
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

  const handleTest = async (channel: WebSearchChannelStatus) => {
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
  const channelById = new Map(channels.map((ch) => [ch.id, ch]));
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
                  ? "共享密钥池，按能力独立调度优先级与冷却"
                  : "Shared key pool with per-capability priority and cooldowns"}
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
          {/* 上半区：共享密钥池 */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-ui-base font-medium text-foreground">
                {isZh ? "渠道密钥池" : "Channel key pool"}
              </span>
              <Badge variant="secondary" className="font-normal">
                {channels.length}
              </Badge>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={refreshingAll || channels.length === 0}
                onClick={() => void handleRefreshUsage()}
              >
                <RefreshCw className={cn("size-3.5", refreshingAll && "animate-spin")} />
                {isZh ? "刷新额度" : "Refresh quota"}
              </Button>
              <Button type="button" size="sm" onClick={() => setAdding((v) => !v)}>
                <Plus className="size-3.5" />
                {isZh ? "添加渠道" : "Add channel"}
              </Button>
            </div>
          </div>

          {adding ? (
            <Card className="border-primary/30">
              <CardContent className="grid gap-3 py-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="grid gap-1">
                    <span className="text-ui-sm font-medium text-foreground">
                      {isZh ? "供应商" : "Provider"}
                    </span>
                    <Select
                      value={newProvider}
                      onValueChange={(value) => setNewProvider(value as WebSearchProvider)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {WEB_SEARCH_PROVIDERS.map((p) => (
                          <SelectItem key={p} value={p}>
                            {providerLabel(p)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="grid gap-1 sm:col-span-2">
                    <span className="text-ui-sm font-medium text-foreground">
                      {isZh ? "备注名" : "Label"}
                    </span>
                    <Input
                      value={newLabel}
                      onChange={(e) => setNewLabel(e.target.value)}
                      placeholder={`${providerLabel(newProvider)} 1`}
                    />
                  </div>
                </div>
                <div className="grid gap-1">
                  <span className="text-ui-sm font-medium text-foreground">
                    {newProvider === "anysearch"
                      ? isZh
                        ? "API Key（留空走匿名额度）"
                        : "API Key (optional)"
                      : "API Key"}
                  </span>
                  <ApiKeyInput
                    value={newApiKey}
                    visible={showNewKey}
                    onChange={setNewApiKey}
                    onBlur={() => {}}
                    onToggleVisibility={() => setShowNewKey((v) => !v)}
                  />
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <Button type="button" variant="ghost" size="sm" onClick={() => setAdding(false)}>
                    {intl.formatMessage({ id: "common.cancel" })}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={saving}
                    onClick={() => void handleAddChannel()}
                  >
                    {isZh ? "确认添加" : "Add"}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {channels.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-surface/50 px-4 py-8 text-center text-ui-sm text-foreground-subtle">
              {isZh
                ? "暂未添加渠道，点击「添加渠道」配置 Tavily、DeepSeek、Firecrawl 或 AnySearch。"
                : "No channels yet. Add Tavily, DeepSeek, Firecrawl, or AnySearch."}
            </div>
          ) : (
            <div className="grid gap-2.5">
              {channels.map((channel) => {
                const isEditing = editingId === channel.id;
                const isRevealed = revealedIds.has(channel.id);
                const cooldown = channel.cooldown ?? null;

                return (
                  <Card key={channel.id} className={cn(!channel.enabled && "opacity-65")}>
                    <CardContent className="grid gap-3 py-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <Badge
                            variant={channel.provider === "anysearch" ? "secondary" : "default"}
                          >
                            {providerLabel(channel.provider)}
                          </Badge>
                          <span className="truncate text-ui-base font-medium text-foreground">
                            {channel.label}
                          </span>
                          <Badge variant="outline" className="font-mono font-normal">
                            {formatQuotaText(channel, isZh)}
                          </Badge>
                          {cooldown ? (
                            <Badge variant="destructive" className="font-normal">
                              {cooldownLabel(cooldown, isZh)}
                            </Badge>
                          ) : channel.enabled ? (
                            <Badge variant="secondary" className="font-normal text-success">
                              {isZh ? "可用" : "Ready"}
                            </Badge>
                          ) : null}
                        </div>

                        <div className="flex items-center gap-1">
                          {cooldown ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => void handleClearCooldown(channel.id)}
                            >
                              <RotateCcw className="size-3.5" />
                              {isZh ? "恢复" : "Resume"}
                            </Button>
                          ) : null}
                          {channel.provider === "anysearch" ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              title={isZh ? "打开 AnySearch 控制台" : "Open AnySearch console"}
                              onClick={() =>
                                void platform?.openExternal?.(WEB_SEARCH_ANYSEARCH_CONSOLE_URL)
                              }
                            >
                              <ExternalLink className="size-3.5" />
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={testingId === channel.id}
                            onClick={() => void handleTest(channel)}
                          >
                            {testingId === channel.id ? (
                              <LoaderCircle className="size-3.5 animate-spin" />
                            ) : null}
                            {isZh ? "测试" : "Test"}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setEditingId(isEditing ? null : channel.id)}
                          >
                            {isEditing ? (isZh ? "收起" : "Done") : isZh ? "编辑" : "Edit"}
                          </Button>
                          <Switch
                            checked={channel.enabled}
                            onCheckedChange={(enabled) =>
                              void handleToggleChannel(channel.id, enabled)
                            }
                            aria-label={channel.label}
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={saving}
                            onClick={() => void handleDeleteChannel(channel.id)}
                            aria-label="Delete channel"
                          >
                            <Trash2 className="size-3.5 text-foreground-subtle" />
                          </Button>
                        </div>
                      </div>

                      {isEditing ? (
                        <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-3">
                          <Input
                            defaultValue={channel.label}
                            onBlur={(e) => {
                              const nextLabel = e.target.value.trim();
                              if (nextLabel && nextLabel !== channel.label) {
                                void handleUpdateChannelField(channel.id, { label: nextLabel });
                              }
                            }}
                            placeholder={providerLabel(channel.provider)}
                          />
                          <div className="sm:col-span-2">
                            <ApiKeyInput
                              value={channel.apiKey}
                              visible={isRevealed}
                              onChange={(value) => {
                                setConfig((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        channels: prev.channels.map((c) =>
                                          c.id === channel.id ? { ...c, apiKey: value } : c,
                                        ),
                                      }
                                    : prev,
                                );
                              }}
                              onBlur={() => {
                                const current = config?.channels.find((c) => c.id === channel.id);
                                if (current) {
                                  void handleUpdateChannelField(channel.id, {
                                    apiKey: current.apiKey,
                                  });
                                }
                              }}
                              onToggleVisibility={() => {
                                setRevealedIds((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(channel.id)) next.delete(channel.id);
                                  else next.add(channel.id);
                                  return next;
                                });
                              }}
                            />
                          </div>
                        </div>
                      ) : null}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}

          {/* 下半区：四组独立优先级路由 */}
          {channels.length > 0 ? (
            <div className="grid gap-3 pt-1">
              <div className="text-ui-base font-medium text-foreground">
                {isZh ? "按能力设置优先级" : "Per-capability priority"}
              </div>
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {WEB_SEARCH_ROUTING_KEYS.map((key) => {
                  const meta = ROUTE_META[key];
                  const entries = resolveNormalizedRouteEntries(channels, config?.routing, key);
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
                            {isZh ? "当前密钥池中无支持此能力的渠道" : "No compatible channel yet"}
                          </div>
                        ) : (
                          <div className="grid gap-1.5">
                            {entries.map((entry, idx) => {
                              const ch = channelById.get(entry.channelId);
                              if (!ch) return null;
                              return (
                                <div
                                  key={entry.channelId}
                                  className={cn(
                                    "flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-1.5",
                                    (!entry.enabled || !ch.enabled) && "opacity-55",
                                  )}
                                >
                                  <div className="flex min-w-0 items-center gap-2">
                                    <span className="font-mono text-ui-xs text-foreground-subtle">
                                      {idx + 1}
                                    </span>
                                    <Badge variant="outline" className="font-normal">
                                      {providerLabel(ch.provider)}
                                    </Badge>
                                    <span className="truncate text-ui-sm text-foreground">
                                      {ch.label}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-0.5">
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-sm"
                                      disabled={idx === 0 || saving}
                                      onClick={() => void handleMoveRoute(key, entries, idx, -1)}
                                      aria-label="Move up"
                                    >
                                      <ArrowUp className="size-3.5" />
                                    </Button>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-sm"
                                      disabled={idx === entries.length - 1 || saving}
                                      onClick={() => void handleMoveRoute(key, entries, idx, 1)}
                                      aria-label="Move down"
                                    >
                                      <ArrowDown className="size-3.5" />
                                    </Button>
                                    <Switch
                                      checked={entry.enabled}
                                      onCheckedChange={(enabled) => {
                                        const next = entries.map((item) =>
                                          item.channelId === entry.channelId
                                            ? { ...item, enabled }
                                            : item,
                                        );
                                        void handleRouteUpdate(key, next);
                                      }}
                                      aria-label={`${meta.en} ${ch.label}`}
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

      {/* 爬虫产物缓存行（7 天自动懒清理 + 手动立即清理） */}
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
            {clearingCache ? <LoaderCircle className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            {isZh ? "立即清理" : "Clear now"}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
