import { useEffect, useRef, useState } from "react";
import { Check, HelpCircle, LoaderCircle, Sparkles, X } from "lucide-react";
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
  apiType: "openai-chat-completions" | "openai-responses" | "anthropic-messages";
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
}

const ALL_PROBES: ReadonlyArray<{
  id: ModelCapabilityProbeId;
  zh: string;
  en: string;
  optionalNoteZh?: string;
  optionalNoteEn?: string;
}> = [
  { id: "image", zh: "图片", en: "Image" },
  { id: "pdf", zh: "PDF", en: "PDF" },
  { id: "structuredOutput", zh: "结构化输出", en: "JSON Schema" },
  { id: "midConversationSystemMessage", zh: "对话中系统消息", en: "Mid-turn system" },
  { id: "video", zh: "视频", en: "Video", optionalNoteZh: "可选", optionalNoteEn: "optional" },
  {
    id: "nativeWebSearch",
    zh: "原生联网搜索",
    en: "Native search",
    optionalNoteZh: "耗搜索额度",
    optionalNoteEn: "uses quota",
  },
];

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
  const { locale } = useZCodeIntl();
  const isZh = locale.toLowerCase().startsWith("zh");
  const services = useOptionalServices();
  const probeService = services?.modelCapabilityProbeService;

  const [selected, setSelected] = useState<ReadonlySet<ModelCapabilityProbeId>>(
    () => new Set(DEFAULT_MODEL_CAPABILITY_PROBE_IDS),
  );
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<Record<string, ModelCapabilityProbeItemResult>>({});
  const [errorText, setErrorText] = useState<string | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      setRunning(false);
      setResults({});
      setErrorText(null);
      setPopoverOpen(false);
    }
  }, [open]);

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
    try {
      const res = await probeService.probe({
        apiType: probeContext.apiType,
        baseUrl: probeContext.baseUrl.trim(),
        ...(probeContext.apiKey ? { apiKey: probeContext.apiKey } : {}),
        ...(probeContext.providerId ? { providerId: probeContext.providerId } : {}),
        modelId,
        probes,
      });
      if (requestSeqRef.current !== seq) return;
      const nextMap: Record<string, ModelCapabilityProbeItemResult> = {};
      for (const item of res.items) nextMap[item.id] = item;
      setResults(nextMap);
      applyProbeResults(res.items);
      if (!res.ok && res.items.length === 0) {
        const msg = isZh ? "能力检测请求无效" : "Invalid capability probe request";
        setErrorText(msg);
        toast(msg);
      }
    } catch (error) {
      if (requestSeqRef.current !== seq) return;
      const msg = error instanceof Error ? error.message : String(error);
      setErrorText(msg);
      toast(isZh ? `检测失败：${msg}` : `Probe failed: ${msg}`);
    } finally {
      if (requestSeqRef.current === seq) {
        setRunning(false);
      }
    }
  };

  const resultList = ALL_PROBES.map((p) => ({ def: p, item: results[p.id] })).filter(
    (entry): entry is { def: (typeof ALL_PROBES)[number]; item: ModelCapabilityProbeItemResult } =>
      Boolean(entry.item),
  );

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
            {isZh ? "检测能力" : "Probe"}
            {selected.size > 0 ? (
              <span className="font-mono text-foreground-subtlest">({selected.size})</span>
            ) : null}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-64 space-y-3 p-3">
          <div className="grid gap-1.5">
            {ALL_PROBES.map((p) => {
              const checked = selected.has(p.id);
              const note = isZh ? p.optionalNoteZh : p.optionalNoteEn;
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
                    <span className="text-foreground">{isZh ? p.zh : p.en}</span>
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
            {running ? (isZh ? "检测中…" : "Probing…") : isZh ? "开始检测" : "Run probe"}
          </Button>
          {errorText ? (
            <div className="rounded-md bg-destructive/10 px-2 py-1.5 text-ui-xs text-destructive break-all">
              {errorText}
            </div>
          ) : null}
          {resultList.length > 0 ? (
            <div className="flex flex-wrap gap-1 border-t border-border pt-2">
              {resultList.map(({ def, item }) => (
                <Badge
                  key={def.id}
                  variant={
                    item.status === "supported"
                      ? "secondary"
                      : item.status === "unsupported"
                        ? "outline"
                        : "destructive"
                  }
                  title={item.error || item.detail || undefined}
                  className="gap-1 font-normal"
                >
                  {item.status === "supported" ? (
                    <Check className="size-3 text-success" />
                  ) : item.status === "unsupported" ? (
                    <X className="size-3 text-foreground-subtlest" />
                  ) : (
                    <HelpCircle className="size-3" />
                  )}
                  {isZh ? def.zh : def.en}
                </Badge>
              ))}
            </div>
          ) : null}
        </PopoverContent>
      </Popover>
    </div>
  );
}
