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
  type WebSearchChannel,
  type WebSearchChannelStatus,
  type WebSearchMode,
  type WebSearchProvider,
  type WebSearchPublicConfig,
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

function makeChannelId(provider: WebSearchProvider): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${provider}-${Date.now().toString(36)}-${rand}`;
}

function providerLabel(provider: WebSearchProvider): string {
  return provider === "tavily" ? "Tavily" : "AnySearch";
}

function cooldownLabel(
  cooldown: NonNullable<WebSearchChannelStatus["cooldown"]>,
  isZh: boolean,
): string {
  if (cooldown.reason === "auth_invalid") return isZh ? "Key 无效" : "Invalid key";
  if (cooldown.reason === "rate_limited") {
    return isZh ? `限流至 ${formatClock(cooldown.until)}` : `Rate limited until ${formatClock(cooldown.until)}`;
  }
  return isZh ? `额度冷却至 ${formatClock(cooldown.until)}` : `Quota cooldown until ${formatClock(cooldown.until)}`;
}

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
  const [testingId, setTestingId] = useState<string | null>(null);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [editingId, setEditingId] = useState<string | null>(null);

  // 新增渠道草稿（简洁单行，零冗长说明）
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
    }) => {
      if (!webSearchService) return;
      setSaving(true);
      try {
        const next = await webSearchService.updateConfig(patch);
        setConfig(next);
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
    if (newProvider === "tavily" && !newApiKey.trim()) {
      toast(isZh ? "请填写 Tavily API Key" : "Tavily API Key is required");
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

  const handleMove = async (index: number, delta: -1 | 1) => {
    if (!config) return;
    const target = index + delta;
    if (target < 0 || target >= config.channels.length) return;
    const next = toPlainChannels(config.channels);
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    await commitConfig({ channels: next });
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

  return (
    <div
      ref={ref}
      className={cn("grid gap-5 rounded-xl transition-colors", highlighted && "bg-accent/40")}
      data-testid="web-search-settings-section"
    >
      {/* 顶层模式分段切换：清爽简洁，选外部搜索才展开下方渠道列表 */}
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-4 py-4">
          <div className="space-y-0.5">
            <div className="text-ui-base font-medium text-foreground">
              {isZh ? "搜索来源" : "Search provider mode"}
            </div>
            <div className="text-ui-sm text-foreground-subtle">
              {mode === "native"
                ? isZh
                  ? "跟随当前模型自带的联网搜索"
                  : "Use the active model's built-in search"
                : isZh
                  ? "按优先级调度外部搜索渠道，仅服务原生引擎"
                  : "Route native-engine searches by channel priority"}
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
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-ui-base font-medium text-foreground">
                {isZh ? "渠道优先级" : "Channel priority"}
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
              <Button
                type="button"
                size="sm"
                onClick={() => setAdding((v) => !v)}
              >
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
                        <SelectItem value="tavily">Tavily</SelectItem>
                        <SelectItem value="anysearch">AnySearch</SelectItem>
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
                      placeholder={
                        newProvider === "tavily" ? "Tavily 1" : "AnySearch 1"
                      }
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
                  <Button type="button" size="sm" disabled={saving} onClick={() => void handleAddChannel()}>
                    {isZh ? "确认添加" : "Add"}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {channels.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-surface/50 px-4 py-8 text-center text-ui-sm text-foreground-subtle">
              {isZh ? "暂未添加渠道，点击「添加渠道」配置 Tavily 或 AnySearch。" : "No channels yet. Click Add channel to configure Tavily or AnySearch."}
            </div>
          ) : (
            <div className="grid gap-2.5">
              {channels.map((channel, index) => {
                const isEditing = editingId === channel.id;
                const isRevealed = revealedIds.has(channel.id);
                const cooldown = channel.cooldown ?? null;
                const quota = channel.quota;
                const quotaText =
                  channel.provider === "tavily"
                    ? quota?.source === "remote" && typeof quota.remaining === "number"
                      ? typeof quota.limit === "number"
                        ? `${quota.remaining} / ${quota.limit}`
                        : isZh
                          ? `已用 ${quota.used ?? 0}`
                          : `Used ${quota.used ?? 0}`
                      : isZh
                        ? `本机 ${channel.localRequestCount} 次`
                        : `${channel.localRequestCount} req`
                    : isZh
                      ? `本机 ${channel.localRequestCount} 次`
                      : `${channel.localRequestCount} req`;

                return (
                  <Card key={channel.id} className={cn(!channel.enabled && "opacity-65")}>
                    <CardContent className="grid gap-3 py-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted font-mono text-ui-xs font-medium text-foreground-subtle">
                            {index + 1}
                          </span>
                          <Badge variant={channel.provider === "tavily" ? "default" : "secondary"}>
                            {providerLabel(channel.provider)}
                          </Badge>
                          <span className="truncate text-ui-base font-medium text-foreground">
                            {channel.label}
                          </span>
                          <Badge variant="outline" className="font-mono font-normal">
                            {quotaText}
                          </Badge>
                          {cooldown ? (
                            <Badge variant="destructive" className="font-normal">
                              {cooldownLabel(cooldown, isZh)}
                            </Badge>
                          ) : channel.enabled ? (
                            <Badge variant="secondary" className="text-success font-normal">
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
                              title={isZh ? "打开 AnySearch 控制台查看余额" : "Open AnySearch console"}
                              onClick={() => void platform?.openExternal?.(WEB_SEARCH_ANYSEARCH_CONSOLE_URL)}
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
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={index === 0 || saving}
                            onClick={() => void handleMove(index, -1)}
                            aria-label="Move up"
                          >
                            <ArrowUp className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={index === channels.length - 1 || saving}
                            onClick={() => void handleMove(index, 1)}
                            aria-label="Move down"
                          >
                            <ArrowDown className="size-3.5" />
                          </Button>
                          <Switch
                            checked={channel.enabled}
                            onCheckedChange={(enabled) => void handleToggleChannel(channel.id, enabled)}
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
                                  void handleUpdateChannelField(channel.id, { apiKey: current.apiKey });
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

          <Card>
            <CardContent className="flex items-center justify-between gap-4 py-3.5">
              <span className="text-ui-base text-foreground">
                {isZh ? "外部渠道全部不可用时回退模型原生" : "Fallback to model native when all external channels fail"}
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
    </div>
  );
}
