import { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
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
  type WebSearchProvider,
} from "@zcode/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Card, CardContent } from "@/components/ui/card.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { cn } from "@/components/lib/utils.js";
import { ApiKeyInput } from "@/settings/model-provider-section/ApiKeyInput.js";

export function providerDisplayName(provider: WebSearchProvider): string {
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

function formatClock(timestamp: number): string {
  const d = new Date(timestamp);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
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

export function formatSingleQuotaText(channel: WebSearchChannelStatus, isZh: boolean): string {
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

function formatGroupQuotaSummary(
  provider: WebSearchProvider,
  items: readonly WebSearchChannelStatus[],
  isZh: boolean,
): string {
  if (items.length === 0) return isZh ? "未配置" : "Not configured";
  if (provider === "anysearch") {
    const total = items.reduce((sum, ch) => sum + ch.localRequestCount, 0);
    return isZh ? `本机 ${total} 次` : `${total} req`;
  }
  const withRemote = items.filter(
    (ch) => ch.quota?.source === "remote" && typeof ch.quota.remaining === "number",
  );
  if (withRemote.length === 0) {
    const total = items.reduce((sum, ch) => sum + ch.localRequestCount, 0);
    return isZh ? `本机 ${total} 次` : `${total} req`;
  }
  const totalRem = withRemote.reduce((sum, ch) => sum + (ch.quota?.remaining ?? 0), 0);
  if (provider === "deepseek") {
    const currency = withRemote[0]?.quota?.currency ?? "";
    return `${totalRem.toFixed(2)} ${currency}`.trim();
  }
  const allHaveLimit = withRemote.every((ch) => typeof ch.quota?.limit === "number");
  if (allHaveLimit) {
    const totalLimit = withRemote.reduce((sum, ch) => sum + (ch.quota?.limit ?? 0), 0);
    return `${totalRem} / ${totalLimit}`;
  }
  return isZh ? `总剩余 ${totalRem}` : `${totalRem} left`;
}

export interface ProviderKeyGroupCardProps {
  provider: WebSearchProvider;
  items: WebSearchChannelStatus[];
  isZh: boolean;
  saving: boolean;
  refreshing: boolean;
  testingId: string | null;
  onOpenExternal?: (url: string) => void;
  onAddKey: (provider: WebSearchProvider, label: string, apiKey: string) => Promise<void>;
  onRefreshProvider: (provider: WebSearchProvider) => Promise<void>;
  onMoveKey: (provider: WebSearchProvider, index: number, delta: -1 | 1) => Promise<void>;
  onToggleKey: (id: string, enabled: boolean) => Promise<void>;
  onDeleteKey: (id: string) => Promise<void>;
  onUpdateKeyField: (
    id: string,
    patch: Partial<Pick<WebSearchChannel, "label" | "apiKey">>,
  ) => Promise<void>;
  onDraftKeyChange: (id: string, value: string) => void;
  onClearCooldown: (id: string) => Promise<void>;
  onTestKey: (channel: WebSearchChannelStatus) => Promise<void>;
}

export function ProviderKeyGroupCard({
  provider,
  items,
  isZh,
  saving,
  refreshing,
  testingId,
  onOpenExternal,
  onAddKey,
  onRefreshProvider,
  onMoveKey,
  onToggleKey,
  onDeleteKey,
  onUpdateKeyField,
  onDraftKeyChange,
  onClearCooldown,
  onTestKey,
}: ProviderKeyGroupCardProps) {
  const [expanded, setExpanded] = useState(items.length === 1);
  const [adding, setAdding] = useState(false);
  const [newLabel, setNewLabel] = useState("");
  const [newApiKey, setNewApiKey] = useState("");
  const [showNewKey, setShowNewKey] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());

  const readyCount = items.filter((ch) => ch.enabled && !ch.cooldown).length;
  const summaryText = formatGroupQuotaSummary(provider, items, isZh);

  const submitNewKey = async () => {
    const defaultLabel = `${providerDisplayName(provider)} ${items.length + 1}`;
    await onAddKey(provider, newLabel.trim() || defaultLabel, newApiKey.trim());
    setNewLabel("");
    setNewApiKey("");
    setShowNewKey(false);
    setAdding(false);
    setExpanded(true);
  };

  return (
    <Card>
      <CardContent className="grid gap-3 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="flex min-w-0 cursor-pointer items-center gap-2 text-left"
          >
            {expanded ? (
              <ChevronDown className="size-4 shrink-0 text-foreground-subtle" />
            ) : (
              <ChevronRight className="size-4 shrink-0 text-foreground-subtle" />
            )}
            <Badge variant={provider === "anysearch" ? "secondary" : "default"}>
              {providerDisplayName(provider)}
            </Badge>
            <span className="text-ui-sm text-foreground-subtle">
              {items.length > 0
                ? isZh
                  ? `${items.length} 把（${readyCount} 可用）`
                  : `${items.length} key(s) · ${readyCount} ready`
                : isZh
                  ? "未添加密钥"
                  : "No keys"}
            </span>
            {items.length > 0 ? (
              <Badge variant="outline" className="font-mono font-normal">
                {summaryText}
              </Badge>
            ) : null}
          </button>

          <div className="flex items-center gap-1">
            {provider === "anysearch" ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title={isZh ? "打开 AnySearch 控制台" : "Open AnySearch console"}
                onClick={() => onOpenExternal?.(WEB_SEARCH_ANYSEARCH_CONSOLE_URL)}
              >
                <ExternalLink className="size-3.5" />
              </Button>
            ) : items.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={refreshing}
                onClick={() => void onRefreshProvider(provider)}
              >
                <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
                {isZh ? "刷新" : "Refresh"}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setExpanded(true);
                setAdding((v) => !v);
              }}
            >
              <Plus className="size-3.5" />
              {isZh ? "添加密钥" : "Add key"}
            </Button>
          </div>
        </div>

        {expanded ? (
          <div className="grid gap-2 border-t border-border/70 pt-3">
            {adding ? (
              <div className="grid gap-2.5 rounded-lg border border-primary/30 bg-background p-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <Input
                    value={newLabel}
                    onChange={(e) => setNewLabel(e.target.value)}
                    placeholder={`${providerDisplayName(provider)} ${items.length + 1}`}
                  />
                  <div className="sm:col-span-2">
                    <ApiKeyInput
                      value={newApiKey}
                      visible={showNewKey}
                      onChange={setNewApiKey}
                      onBlur={() => {}}
                      onToggleVisibility={() => setShowNewKey((v) => !v)}
                    />
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-ui-xs text-foreground-subtle">
                    {provider === "anysearch"
                      ? isZh
                        ? "留空走匿名 IP 免费额度"
                        : "Leave empty for anonymous IP quota"
                      : ""}
                  </span>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setAdding(false)}
                    >
                      {isZh ? "取消" : "Cancel"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={saving}
                      onClick={() => void submitNewKey()}
                    >
                      {isZh ? "确认添加" : "Add"}
                    </Button>
                  </div>
                </div>
              </div>
            ) : null}

            {items.length === 0 ? (
              <div className="py-2 text-center text-ui-xs text-foreground-subtle">
                {isZh ? "暂无密钥，点击右上角「添加密钥」" : "No keys yet. Click Add key."}
              </div>
            ) : (
              items.map((channel, index) => {
                const isEditing = editingId === channel.id;
                const isRevealed = revealedIds.has(channel.id);
                const cooldown = channel.cooldown ?? null;
                return (
                  <div
                    key={channel.id}
                    className={cn(
                      "grid gap-2 rounded-lg border border-border/70 bg-background px-3 py-2.5",
                      !channel.enabled && "opacity-60",
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="font-mono text-ui-xs text-foreground-subtle">
                          {index + 1}
                        </span>
                        <span className="truncate text-ui-sm font-medium text-foreground">
                          {channel.label}
                        </span>
                        <Badge variant="outline" className="font-mono font-normal">
                          {formatSingleQuotaText(channel, isZh)}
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
                            onClick={() => void onClearCooldown(channel.id)}
                          >
                            <RotateCcw className="size-3.5" />
                            {isZh ? "恢复" : "Resume"}
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={testingId === channel.id}
                          onClick={() => void onTestKey(channel)}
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
                          onClick={() => void onMoveKey(provider, index, -1)}
                          aria-label="Move key up"
                        >
                          <ArrowUp className="size-3.5" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={index === items.length - 1 || saving}
                          onClick={() => void onMoveKey(provider, index, 1)}
                          aria-label="Move key down"
                        >
                          <ArrowDown className="size-3.5" />
                        </Button>
                        <Switch
                          checked={channel.enabled}
                          onCheckedChange={(enabled) => void onToggleKey(channel.id, enabled)}
                          aria-label={channel.label}
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={saving}
                          onClick={() => void onDeleteKey(channel.id)}
                          aria-label="Delete key"
                        >
                          <Trash2 className="size-3.5 text-foreground-subtle" />
                        </Button>
                      </div>
                    </div>

                    {isEditing ? (
                      <div className="grid grid-cols-1 gap-2 border-t border-border pt-2 sm:grid-cols-3">
                        <Input
                          defaultValue={channel.label}
                          onBlur={(e) => {
                            const nextLabel = e.target.value.trim();
                            if (nextLabel && nextLabel !== channel.label) {
                              void onUpdateKeyField(channel.id, { label: nextLabel });
                            }
                          }}
                          placeholder={providerDisplayName(provider)}
                        />
                        <div className="sm:col-span-2">
                          <ApiKeyInput
                            value={channel.apiKey}
                            visible={isRevealed}
                            onChange={(value) => onDraftKeyChange(channel.id, value)}
                            onBlur={() =>
                              void onUpdateKeyField(channel.id, { apiKey: channel.apiKey })
                            }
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
                  </div>
                );
              })
            )}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
