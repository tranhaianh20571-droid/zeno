/**
 * 精简工具卡片（纯展示）：工具名 + 标签 + 语义状态徽标 + 可折叠详情。
 * 使用 bg-surface + border-card-border，圆角跟随外层聊天气泡（xl 内层 lg）。
 */
import { useState } from "react";
import { ChevronDown, ChevronRight, Loader2, Wrench } from "lucide-react";
import { cn } from "../components/lib/utils.js";
import { toolStatusTone } from "./formatters.js";
import type { MiniWindowLabels, MiniWindowToolCallSummary } from "./types.js";

const STATUS_BADGE_CLASS: Record<ReturnType<typeof toolStatusTone>, string> = {
  progress: "bg-progress-surface text-progress-surface-foreground",
  success: "bg-success-surface text-success-surface-foreground",
  warning: "bg-warning-surface text-warning-surface-foreground",
  destructive: "bg-destructive-surface text-destructive-surface-foreground",
};

export interface MiniWindowToolCardProps {
  readonly tool: MiniWindowToolCallSummary;
  readonly labels: MiniWindowLabels;
}

export function MiniWindowToolCard({ tool, labels }: MiniWindowToolCardProps) {
  const [expanded, setExpanded] = useState(false);
  const tone = toolStatusTone(tool.status);
  const expandable = Boolean(tool.detail);

  return (
    <div
      data-testid="mini-window-tool-card"
      data-tool-name={tool.toolName}
      data-tool-status={tool.status}
      className="my-1 w-full min-w-0 overflow-hidden rounded-lg border border-card-border bg-surface text-foreground [app-region:no-drag]"
    >
      <button
        type="button"
        disabled={!expandable}
        aria-expanded={expandable ? expanded : undefined}
        aria-label={`${tool.toolName} · ${labels.toolStatusLabel(tool.status)}`}
        title={tool.summary || tool.toolName}
        onClick={() => {
          if (expandable) setExpanded((prev) => !prev);
        }}
        className={cn(
          "flex w-full min-w-0 items-center gap-1.5 px-2 py-1.5 text-left text-ui-caption",
          expandable && "cursor-pointer hover:bg-surface-hover",
        )}
      >
        {tool.status === "running" || tool.status === "pending" ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-foreground-subtle" aria-hidden="true" />
        ) : (
          <Wrench className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
        )}
        <span className="max-w-[45%] shrink-0 truncate font-mono text-ui-xs font-medium text-foreground" title={tool.toolName}>
          {tool.toolName}
        </span>
        {tool.tag ? (
          <span className="shrink-0 rounded-sm bg-tag px-1 py-0.5 text-ui-xs text-foreground-subtle">
            {tool.tag}
          </span>
        ) : null}
        {tool.summary ? (
          <span className="min-w-0 flex-1 truncate text-ui-xs text-foreground-subtle">
            {tool.summary}
          </span>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        <span
          className={cn(
            "shrink-0 rounded-sm px-1.5 py-0.5 text-ui-xs",
            STATUS_BADGE_CLASS[tone],
          )}
        >
          {labels.toolStatusLabel(tool.status)}
        </span>
        {expandable ? (
          expanded ? (
            <ChevronDown className="size-3 shrink-0 text-foreground-subtle" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3 shrink-0 text-foreground-subtle" aria-hidden="true" />
          )
        ) : null}
      </button>
      {expanded && tool.detail ? (
        <pre className="max-h-40 overflow-auto border-t border-border bg-terminal-bg px-2 py-1.5 font-mono text-ui-xs whitespace-pre-wrap break-words text-foreground-subtle">
          {tool.detail}
        </pre>
      ) : null}
    </div>
  );
}
