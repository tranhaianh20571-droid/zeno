import { useCallback, useMemo } from "react";
import {
  CameraIcon,
  ChevronRightIcon,
  GlobeIcon,
  LinkIcon,
  ListTreeIcon,
  MousePointerClickIcon,
  PanelTopIcon,
  SquareMousePointerIcon,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  buildZcodeBrowserDisplayModel,
  isZcodeBrowserToolCall,
  type ZcodeBrowserDisplayModel,
  type ZcodeBrowserIconKind,
} from "@/lib/zcodeBrowserToolName.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import { NodeReplImageGrid } from "@/ToolCallBlocks/renderers/nodeReplImageGrid.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";

export { isZcodeBrowserToolCall };

const ICONS: Record<ZcodeBrowserIconKind, LucideIcon> = {
  open: LinkIcon,
  navigate: GlobeIcon,
  screenshot: CameraIcon,
  snapshot: ListTreeIcon,
  tabs: PanelTopIcon,
  ax: SquareMousePointerIcon,
  escape: MousePointerClickIcon,
  other: GlobeIcon,
};

function BatchStepStatus({
  status,
  intlFormat,
}: {
  status?: string;
  intlFormat: (id: string) => string;
}) {
  if (!status) return null;
  const normalized = status.toLowerCase();
  if (normalized === "ok" || normalized === "success" || normalized === "completed") {
    return (
      <span className="shrink-0 text-ui-xs text-foreground-subtlest">
        {intlFormat("zcodeBrowserTool.stepOk")}
      </span>
    );
  }
  if (normalized === "failed" || normalized === "error" || normalized === "aborted") {
    return (
      <span className="shrink-0 text-ui-xs text-destructive">
        {intlFormat("zcodeBrowserTool.stepFailed")}
      </span>
    );
  }
  return <span className="shrink-0 text-ui-xs text-foreground-subtlest">{status}</span>;
}

function ZcodeBrowserExpandedContent({ model }: { model: ZcodeBrowserDisplayModel }) {
  const { intl } = useZCodeIntl();
  const format = useCallback((id: string) => intl.formatMessage({ id }), [intl]);
  const resultLabel = format("zcodeBrowserTool.resultLabel");
  const imageLabel = format("zcodeBrowserTool.resultImage");
  const rawLabel = format("zcodeBrowserTool.rawDetails");
  const stepsLabel = intl.formatMessage(
    { id: "zcodeBrowserTool.stepsLabel" },
    { count: model.batchSteps.length },
  );

  const detailRows = model.rows.filter((row) => row.value && row.value !== model.detail);

  return (
    <div className="mb-2 space-y-3 py-1" data-testid="zcode-browser-expanded-content">
      {model.state === "failed" || model.state === "stopped" || model.state === "denied" ? (
        <section className="space-y-1.5">
          <h4 className="text-ui-base font-medium text-destructive">
            {format(model.statusLabelKey ?? "chat.toolCall.status.failed")}
          </h4>
          <p className="whitespace-pre-wrap break-words rounded-lg bg-destructive/10 px-3 py-2 text-ui-base text-destructive">
            {model.failureText ??
              model.dialogText ??
              format(
                model.state === "stopped"
                  ? "chat.toolCall.status.stopped"
                  : model.state === "denied"
                    ? "chat.toolCall.status.denied"
                    : "chat.toolCall.status.failed",
              )}
          </p>
        </section>
      ) : model.dialogText ? (
        <section className="space-y-1 rounded-lg border border-border bg-card px-3 py-2">
          <h4 className="text-ui-base font-medium text-foreground">{format("zcodeBrowserTool.dialogLabel")}</h4>
          <p className="whitespace-pre-wrap break-words text-ui-base text-foreground-subtle">{model.dialogText}</p>
        </section>
      ) : null}

      {detailRows.length > 0 ? (
        <dl className="space-y-1.5 rounded-xl border border-border bg-card px-3 py-2 text-ui-base">
          {detailRows.map((row, index) => (
            <div className="flex min-w-0 items-baseline gap-2" key={`${row.labelKey}:${index}`}>
              <dt className="shrink-0 text-foreground-subtlest">{format(row.labelKey)}</dt>
              <dd
                className={`min-w-0 break-all ${row.monospace ? "font-mono text-foreground-subtle" : "text-foreground"}`}
              >
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {model.batchSteps.length > 0 ? (
        <section className="space-y-1.5">
          <h4 className="text-ui-base font-medium text-foreground-subtle">{stepsLabel}</h4>
          <ol className="space-y-1 rounded-xl border border-border bg-card px-3 py-2 text-ui-base">
            {model.batchSteps.map((step) => (
              <li className="flex min-w-0 items-center gap-2" key={step.index}>
                <span className="w-5 shrink-0 text-ui-xs tabular-nums text-foreground-subtlest">{step.index}.</span>
                <span className="min-w-0 flex-1 truncate text-foreground-subtle">{step.label}</span>
                <BatchStepStatus status={step.status} intlFormat={format} />
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {model.previewText ? (
        <section className="space-y-1.5">
          <h4 className="text-ui-base font-medium text-foreground-subtle">{resultLabel}</h4>
          <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-card px-3 py-2 font-mono text-ui-xs text-foreground-subtle">
            {model.previewText}
          </pre>
        </section>
      ) : null}

      {model.images.length > 0 ? (
        <NodeReplImageGrid images={model.images} resultImageLabel={imageLabel} />
      ) : null}

      {model.rawPreview ? (
        <Collapsible className="group/raw">
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 text-foreground-subtlest hover:bg-transparent hover:text-foreground aria-expanded:bg-transparent aria-expanded:text-foreground"
            >
              <ChevronRightIcon className="size-3.5 transition-transform group-data-[state=open]/raw:rotate-90" />
              {rawLabel}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-border bg-card px-3 py-2 font-mono text-ui-xs text-foreground-subtlest">
              {model.rawPreview}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}

export function ZcodeBrowserToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useZCodeIntl();
  const { toolCall } = context.toolCallNode;
  const model = useMemo(
    () =>
      buildZcodeBrowserDisplayModel(toolCall, {
        isRunning: context.isRunning,
        ...(context.errorText ? { fallbackErrorText: context.errorText } : {}),
      }),
    [context.errorText, context.isRunning, toolCall],
  );

  const IconComponent = ICONS[model.iconKind] ?? GlobeIcon;
  const icon = useMemo(() => <IconComponent className="size-4 shrink-0" />, [IconComponent]);
  const titleText = useMemo(
    () => intl.formatMessage({ id: model.titleKey }, model.titleValues ?? {}),
    [intl, model.titleKey, model.titleValues],
  );
  const isRunning = context.isRunning || model.state === "running";
  const canToggle = context.canToggle ?? (model.hasDetails && !isRunning);
  const primaryText = useMemo(
    () => (
      <span className="inline-flex min-w-0 items-center gap-2 font-normal text-foreground-subtle">
        <span className="min-w-0 truncate">{titleText}</span>
        {model.detail ? (
          <code className="min-w-0 truncate font-mono text-foreground-subtlest" title={model.detail}>
            {model.detail}
          </code>
        ) : null}
      </span>
    ),
    [model.detail, titleText],
  );
  const renderContent = useCallback(() => <ZcodeBrowserExpandedContent model={model} />, [model]);

  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={icon}
        showIcon={context.showIcon !== false}
        canToggle={canToggle}
        forceOpen={!isRunning && (context.forceOpen ?? false)}
        kindLabel={null}
        sourceLabel={context.sourceLabel}
        primaryText={primaryText}
        statusLabel={
          model.statusLabelKey
            ? intl.formatMessage({ id: model.statusLabelKey })
            : model.state === "stopped" || model.state === "denied"
              ? intl.formatMessage({ id: "chat.toolCall.status.stopped" })
              : undefined
        }
        statusTooltip={model.failureText}
        showFailureStatus={model.state === "failed"}
        showStatusLabel={model.state === "stopped" || model.state === "denied"}
        isRunning={isRunning}
        title={model.detail ? `${titleText} ${model.detail}` : titleText}
        renderContent={canToggle && model.hasDetails ? renderContent : undefined}
      />
      <ToolSnapshotFieldNotice
        refs={toolCall.snapshotRefs ?? []}
        onLoadFullToolCallFields={
          context.onLoadFullToolCallFields
            ? () => context.onLoadFullToolCallFields?.(toolCall.toolId)
            : undefined
        }
      />
    </>
  );
}
