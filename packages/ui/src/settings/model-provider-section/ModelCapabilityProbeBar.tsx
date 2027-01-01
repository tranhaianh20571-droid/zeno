import { useEffect, useRef, useState } from "react";
import { Check, Copy, HelpCircle, LoaderCircle, Sparkles, X } from "lucide-react";
import {
  DEFAULT_MODEL_CAPABILITY_PROBE_IDS,
  type ModelCapabilityProbeId,
  type ModelCapabilityProbeItemResult,
} from "@zcode/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ProviderModelDraftValues } from "@/settings/model-provider-section/ProviderModelMetadata.js";

export interface ModelCapabilityProbeContext {
  apiType:
    | "openai-chat-completions"
    | "openai-responses"
    | "anthropic-messages"
    | "google-generative-ai";
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
  headers?: Record<string, string>;
}

const ALL_PROBES: ReadonlyArray<{
  id: ModelCapabilityProbeId;
  labelKey: string;
  optionalNoteKey?: string;
}> = [
  { id: "image", labelKey: "settings.modelProvider.capabilityProbe.item.image" },
  { id: "pdf", labelKey: "settings.modelProvider.capabilityProbe.item.pdf" },
  {
    id: "structuredOutput",
    labelKey: "settings.modelProvider.capabilityProbe.item.structuredOutput",
  },
  {
    id: "midConversationSystemMessage",
    labelKey: "settings.modelProvider.capabilityProbe.item.midConversationSystemMessage",
  },
  {
    id: "video",
    labelKey: "settings.modelProvider.capabilityProbe.item.video",
    optionalNoteKey: "settings.modelProvider.capabilityProbe.note.optional",
  },
  {
    id: "nativeWebSearch",
    labelKey: "settings.modelProvider.capabilityProbe.item.nativeWebSearch",
    optionalNoteKey: "settings.modelProvider.capabilityProbe.note.usesQuota",
  },
];

async function writeClipboardText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 剪贴板权限受限时回退到隐藏 textarea 复制。
    }
  }
  if (typeof document === "undefined") return false;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

interface FailureGroup {
  key: string;
  status: "unsupported" | "unknown";
  statusCode: number | null;
  message: string;
  count: number;
}

export function ModelCapabilityProbeBar({
  open,
  draft,
  probeContext,
  onDraftChange,
}: {
  open: boolean;
  draft: ProviderModelDraftValues;
  probeContext: ModelCapabilityProbeContext;
  onDraftChange: (patch: Partial<ProviderModelDraftValues>) => void;
}) {
  const { intl } = useZCodeIntl();
  const services = useOptionalServices();
  const probeService = services?.modelCapabilityProbeService;

  const [selected, setSelected] = useState<ReadonlySet<ModelCapabilityProbeId>>(
    () => new Set(DEFAULT_MODEL_CAPABILITY_PROBE_IDS),
  );
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<Record<string, ModelCapabilityProbeItemResult>>({});
  const [errorText, setErrorText] = useState<string | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [expandedProbeId, setExpandedProbeId] = useState<ModelCapabilityProbeId | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      setRunning(false);
      setResults({});
      setErrorText(null);
      setPopoverOpen(false);
      setExpandedProbeId(null);
      setCopiedKey(null);
    }
  }, [open]);

  useEffect(
    () => () => {
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    },
    [],
  );

  if (!probeService || !probeContext.baseUrl.trim()) {
    return null;
  }

  const toggleProbe = (id: ModelCapabilityProbeId) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const applyProbeResults = (items: readonly ModelCapabilityProbeItemResult[]) => {
    const nextInputFormat = { ...draft.inputFormatValue };
    let inputChanged = false;
    const patch: Partial<ProviderModelDraftValues> = {};
    for (const item of items) {
      // 三态防误判：unknown（超时/429/5xx/401/模糊错误）绝不改动用户已有勾选！
      if (item.status === "unknown") continue;
      const supported = item.status === "supported";
      if (item.id === "image") {
        nextInputFormat.supportsImage = supported;
        inputChanged = true;
      } else if (item.id === "pdf") {
        nextInputFormat.supportsPdf = supported;
        inputChanged = true;
      } else if (item.id === "video") {
        nextInputFormat.supportsVideo = supported;
        inputChanged = true;
      } else if (item.id === "structuredOutput") {
        patch.supportsJsonSchemaOutputValue = supported;
      } else if (item.id === "nativeWebSearch") {
        patch.supportsNativeWebSearchValue = supported;
      } else if (item.id === "midConversationSystemMessage") {
        patch.supportsMidConversationSystemValue = supported;
      }
    }
    if (inputChanged) patch.inputFormatValue = nextInputFormat;
    if (Object.keys(patch).length > 0) onDraftChange(patch);
  };

  const runProbe = async () => {
    const modelId = draft.idValue.trim();
    const probes = ALL_PROBES.map((p) => p.id).filter((id) => selected.has(id));
    if (!modelId || probes.length === 0) return;
    // 修复 v4.4.3 无反馈 bug：ProxyChannel 跨进程序列化会把 AbortSignal 变成普通对象 {}，
    // 导致 Host AbortSignal.any 抛出 TypeError。改用本地递增序号丢弃过期结果，并显式 catch 反馈。
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setRunning(true);
    setErrorText(null);
    setResults({});
    setExpandedProbeId(null);
    setCopiedKey(null);
    try {
      const res = await probeService.probe({
        apiType: probeContext.apiType,
        baseUrl: probeContext.baseUrl.trim(),
        ...(probeContext.apiKey ? { apiKey: probeContext.apiKey } : {}),
        ...(probeContext.providerId ? { providerId: probeContext.providerId } : {}),
        ...(probeContext.headers && Object.keys(probeContext.headers).length > 0
          ? { headers: probeContext.headers }
          : {}),
        modelId,
        probes,
      });
      if (requestSeqRef.current !== seq) return;
      const nextMap: Record<string, ModelCapabilityProbeItemResult> = {};
      for (const item of res.items) nextMap[item.id] = item;
      setResults(nextMap);
      applyProbeResults(res.items);
      if (!res.ok && res.items.length === 0) {
        const msg = intl.formatMessage({
          id: "settings.modelProvider.capabilityProbe.invalidRequest",
        });
        setErrorText(msg);
        toast(msg);
      }
    } catch (error) {
      if (requestSeqRef.current !== seq) return;
      const msg = error instanceof Error ? error.message : String(error);
      const toastMsg = intl.formatMessage(
        { id: "settings.modelProvider.capabilityProbe.failed" },
        { message: msg },
      );
      setErrorText(toastMsg);
      toast(toastMsg);
    } finally {
      if (requestSeqRef.current === seq) {
        setRunning(false);
      }
    }
  };

  const resolveItemReason = (item: ModelCapabilityProbeItemResult): string => {
    if (item.detail === "protocol_unsupported") {
      return intl.formatMessage({
        id: "settings.modelProvider.capabilityProbe.protocolUnsupported",
      });
    }
    return (
      item.error ||
      item.detail ||
      intl.formatMessage({
        id: `settings.modelProvider.capabilityProbe.status.${item.status}`,
      })
    );
  };

  const handleCopy = async (key: string, text: string) => {
    const ok = await writeClipboardText(text);
    if (!ok) {
      toast(intl.formatMessage({ id: "settings.modelProvider.capabilityProbe.copyFailed" }));
      return;
    }
    setCopiedKey(key);
    if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    copyResetTimerRef.current = setTimeout(() => setCopiedKey(null), 1500);
  };

  const resultList = ALL_PROBES.map((p) => ({ def: p, item: results[p.id] })).filter(
    (entry): entry is { def: (typeof ALL_PROBES)[number]; item: ModelCapabilityProbeItemResult } =>
      Boolean(entry.item),
  );

  const failureGroupMap = new Map<string, FailureGroup>();
  for (const { item } of resultList) {
    if (item.status === "supported") continue;
    if (!item.error && !item.detail) continue;
    const statusCode = item.statusCode ?? null;
    const message = resolveItemReason(item);
    const key = `${statusCode ?? ""}|${message}`;
    const existing = failureGroupMap.get(key);
    if (existing) {
      existing.count += 1;
      if (item.status === "unsupported") existing.status = "unsupported";
    } else {
      failureGroupMap.set(key, {
        key,
        status: item.status === "unsupported" ? "unsupported" : "unknown",
        statusCode,
        message,
        count: 1,
      });
    }
  }
  const failureGroups = [...failureGroupMap.values()];
  const formatGroupText = (group: FailureGroup): string => {
    if (group.statusCode == null) return group.message;
    const prefix = `HTTP ${group.statusCode}`;
    return group.message.startsWith(prefix) ? group.message : `${prefix} · ${group.message}`;
  };

  const expandedEntry = expandedProbeId
    ? resultList.find(({ def }) => def.id === expandedProbeId)
    : undefined;
  const expandedDetailText = (() => {
    if (!expandedEntry) return "";
    const parts: string[] = [];
    if (expandedEntry.item.statusCode != null) {
      parts.push(`HTTP ${expandedEntry.item.statusCode}`);
    }
    parts.push(
      intl.formatMessage(
        { id: "settings.modelProvider.capabilityProbe.latency" },
        { latency: expandedEntry.item.latencyMs },
      ),
    );
    parts.push(resolveItemReason(expandedEntry.item));
    return parts.join(" · ");
  })();

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-ui-xs text-foreground-subtle"
          >
            <Sparkles className="size-3.5" />
            {intl.formatMessage({ id: "settings.modelProvider.capabilityProbe.title" })}
            {selected.size > 0 ? (
              <span className="font-mono text-foreground-subtlest">({selected.size})</span>
            ) : null}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-72 space-y-3 p-3">
          <div className="grid gap-1.5">
            {ALL_PROBES.map((p) => {
              const checked = selected.has(p.id);
              const note = p.optionalNoteKey
                ? intl.formatMessage({ id: p.optionalNoteKey })
                : undefined;
              return (
                <label
                  key={p.id}
                  className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-ui-sm hover:bg-hover"
                >
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleProbe(p.id)}
                      className="size-3.5 accent-primary"
                    />
                    <span className="text-foreground">
                      {intl.formatMessage({ id: p.labelKey })}
                    </span>
                  </span>
                  {note ? (
                    <span className="text-ui-xs text-foreground-subtlest">{note}</span>
                  ) : null}
                </label>
              );
            })}
          </div>
          <Button
            type="button"
            size="sm"
            className="w-full"
            disabled={running || selected.size === 0 || !draft.idValue.trim()}
            onClick={() => void runProbe()}
          >
            {running ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
            {running
              ? intl.formatMessage({ id: "settings.modelProvider.capabilityProbe.running" })
              : intl.formatMessage({ id: "settings.modelProvider.capabilityProbe.run" })}
          </Button>
          {errorText ? (
            <div className="rounded-md bg-destructive-surface px-2 py-1.5 text-ui-xs text-destructive-surface-foreground break-all">
              {errorText}
            </div>
          ) : null}
          {resultList.length > 0 ? (
            <div className="flex flex-wrap gap-1 border-t border-border pt-2">
              {resultList.map(({ def, item }) => {
                const badge = (
                  <Badge
                    variant={item.status === "supported" ? "secondary" : "outline"}
                    className={
                      item.status === "unknown"
                        ? "gap-1 border-warning bg-warning-surface font-normal text-warning-surface-foreground"
                        : "gap-1 font-normal"
                    }
                  >
                    {item.status === "supported" ? (
                      <Check className="size-3 text-success" />
                    ) : item.status === "unsupported" ? (
                      <X className="size-3 text-foreground-subtlest" />
                    ) : (
                      <HelpCircle className="size-3" />
                    )}
                    {intl.formatMessage({ id: def.labelKey })}
                  </Badge>
                );
                if (item.status === "supported") {
                  return <span key={def.id}>{badge}</span>;
                }
                const expanded = expandedProbeId === def.id;
                return (
                  <button
                    key={def.id}
                    type="button"
                    aria-expanded={expanded}
                    className="cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() =>
                      setExpandedProbeId((prev) => (prev === def.id ? null : def.id))
                    }
                  >
                    {badge}
                  </button>
                );
              })}
            </div>
          ) : null}
          {failureGroups.length > 0 ? (
            <div className="space-y-1.5">
              {failureGroups.map((group) => {
                const copyKey = `group:${group.key}`;
                const text = formatGroupText(group);
                const copied = copiedKey === copyKey;
                return (
                  <div
                    key={group.key}
                    className={
                      group.status === "unknown"
                        ? "rounded-md border border-border bg-warning-surface px-2 py-1.5 text-ui-xs text-warning-surface-foreground"
                        : "rounded-md border border-border bg-destructive-surface px-2 py-1.5 text-ui-xs text-destructive-surface-foreground"
                    }
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">
                        {intl.formatMessage(
                          { id: "settings.modelProvider.capabilityProbe.affectedCount" },
                          { count: group.count },
                        )}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-5 gap-1 px-1.5 text-ui-xs text-current"
                        onClick={() => void handleCopy(copyKey, text)}
                      >
                        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
                        {intl.formatMessage({
                          id: copied
                            ? "settings.modelProvider.capabilityProbe.copied"
                            : "settings.modelProvider.capabilityProbe.copy",
                        })}
                      </Button>
                    </div>
                    <div className="mt-1 break-all whitespace-pre-wrap select-text text-current">
                      {text}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
          {expandedEntry ? (
            <div className="rounded-md border border-border bg-surface px-2 py-1.5 text-ui-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  {intl.formatMessage({ id: expandedEntry.def.labelKey })}
                </span>
                <div className="flex items-center gap-1">
                  <span className="text-foreground-subtlest">
                    {intl.formatMessage({
                      id: `settings.modelProvider.capabilityProbe.status.${expandedEntry.item.status}`,
                    })}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-5 gap-1 px-1.5 text-ui-xs text-foreground-subtle hover:text-foreground"
                    onClick={() =>
                      void handleCopy(
                        `item:${expandedEntry.item.id}`,
                        expandedDetailText,
                      )
                    }
                  >
                    {copiedKey === `item:${expandedEntry.item.id}` ? (
                      <Check className="size-3 text-success" />
                    ) : (
                      <Copy className="size-3" />
                    )}
                    {intl.formatMessage({
                      id:
                        copiedKey === `item:${expandedEntry.item.id}`
                          ? "settings.modelProvider.capabilityProbe.copied"
                          : "settings.modelProvider.capabilityProbe.copy",
                    })}
                  </Button>
                </div>
              </div>
              <div className="mt-1 break-all whitespace-pre-wrap select-text text-foreground-subtle">
                {expandedDetailText}
              </div>
            </div>
          ) : null}
        </PopoverContent>
      </Popover>
    </div>
  );
}
