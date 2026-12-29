/**
 * 小浮窗紧凑 Markdown 正文（基于仓库既有 streamdown，store 零耦合）：
 * - 不引入 MessageResponse（其内部耦合 useZCodeStore 与文件链接 Hook，需要主窗全套 Provider）；
 * - 流式期间 `mode="streaming"`，完成态 `mode="static"`（避免 remend 误判闭合符与 React #185）；
 * - 支持内联渲染 `::visualize` / `visualize`（MiniWindowGenUiCard，复用窗口级 genUiProjectPool）；
 * - 图片支持安全外链/dataURL、工作区本地路径（fileService.readMediaPreview）与 `zcode-artifact://`（readAttachment），
 *   继续拒绝 javascript: / file:// 直链。
 */
import {
  cloneElement,
  isValidElement,
  memo,
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type ReactElement,
} from "react";
import { ImageOff, Loader2 } from "lucide-react";
import { decodeMarkdownArtifactImageSource } from "@zcode/shared";
import { Streamdown } from "streamdown";
import { projectGenUiReferences } from "../gen-ui/index.js";
import { useOptionalServices } from "../hooks/useServices.js";
import { useOptionalZCodeIntl } from "../i18n/IntlProvider.js";
import { isImagePreviewPath } from "../lib/codeViewer.js";
import { resolveMarkdownFileLink } from "../lib/markdownFileLink.js";
import { MiniWindowGenUiCard } from "./MiniWindowGenUiCard.js";
import { isSafeMiniWindowExternalUrl, isSafeMiniWindowImageSrc } from "./formatters.js";
import type { MiniWindowAttachmentReader } from "./types.js";

const COMPACT_CONTROLS = {
  table: { fullscreen: false, download: false },
  code: { download: false },
  mermaid: { fullscreen: false, download: false },
} as const;

const LINK_SAFETY_OFF = { enabled: false } as const;

const HEADING_CLASS = {
  h1: "mt-2.5 mb-1 text-ui-base font-semibold",
  h2: "mt-2 mb-1 text-ui-base font-semibold",
  h3: "mt-2 mb-0.5 text-ui-caption font-semibold",
  h4: "mt-1.5 mb-0.5 text-ui-caption font-semibold",
  h5: "mt-1.5 mb-0.5 text-ui-caption font-medium",
  h6: "mt-1 mb-0.5 text-ui-caption font-normal",
} as const;

function MiniWindowMarkdownImage({
  src,
  alt,
  workspacePath,
  sessionId,
  readAttachment,
}: {
  readonly src: string;
  readonly alt?: string;
  readonly workspacePath?: string;
  readonly sessionId?: string;
  readonly readAttachment?: MiniWindowAttachmentReader;
}) {
  const services = useOptionalServices();
  const resolvedSrc = src.trim();
  const artifactRef = useMemo(() => decodeMarkdownArtifactImageSource(resolvedSrc), [resolvedSrc]);
  const localImageLink = useMemo(() => {
    if (artifactRef || isSafeMiniWindowImageSrc(resolvedSrc)) return null;
    const lowered = resolvedSrc.toLowerCase();
    if (lowered.startsWith("javascript:") || lowered.startsWith("file:") || lowered.startsWith("vbscript:")) {
      return null;
    }
    const fileLink = resolveMarkdownFileLink(workspacePath, resolvedSrc);
    return fileLink && isImagePreviewPath(fileLink.path) ? fileLink : null;
  }, [artifactRef, resolvedSrc, workspacePath]);

  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setResolvedUrl(null);
    setFailed(false);
    if (!artifactRef) return;
    if (!sessionId || !readAttachment) {
      setFailed(true);
      return;
    }
    let disposed = false;
    let objectUrl: string | null = null;
    const controller = new AbortController();
    void readAttachment({ sessionId, ref: artifactRef, signal: controller.signal })
      .then((result) => {
        if (disposed) return;
        if ("url" in result) {
          setResolvedUrl(result.url);
          return;
        }
        objectUrl = URL.createObjectURL(
          new Blob([Uint8Array.from(result.bytes)], { type: result.mediaType }),
        );
        setResolvedUrl(objectUrl);
      })
      .catch(() => {
        if (!disposed && !controller.signal.aborted) setFailed(true);
      });
    return () => {
      disposed = true;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [artifactRef, readAttachment, sessionId]);

  useEffect(() => {
    if (artifactRef || !localImageLink) return;
    if (!services?.fileService) {
      setFailed(true);
      return;
    }
    let disposed = false;
    setResolvedUrl(null);
    setFailed(false);
    void services.fileService
      .readMediaPreview({ path: localImageLink.path })
      .then((preview) => {
        if (!disposed) {
          setResolvedUrl(`data:${preview.mediaType};base64,${preview.dataBase64}`);
        }
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
    };
  }, [artifactRef, localImageLink, services]);

  if (artifactRef || localImageLink) {
    if (!resolvedUrl) {
      return (
        <span
          data-testid="mini-window-markdown-image-placeholder"
          className="my-1.5 inline-flex h-16 w-28 items-center justify-center rounded-lg border border-card-border bg-surface text-foreground-subtle"
        >
          {failed ? (
            <ImageOff className="size-4" aria-hidden="true" />
          ) : (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          )}
        </span>
      );
    }
    return (
      <img
        src={resolvedUrl}
        alt={alt || ""}
        loading="lazy"
        className="my-1.5 max-h-48 max-w-full rounded-lg border border-card-border object-contain"
      />
    );
  }

  if (!isSafeMiniWindowImageSrc(resolvedSrc)) return null;
  return (
    <img
      src={resolvedSrc}
      alt={alt || ""}
      loading="lazy"
      className="my-1.5 max-h-48 max-w-full rounded-lg border border-card-border object-contain"
    />
  );
}

export interface MiniWindowMarkdownProps {
  readonly text: string;
  readonly streaming?: boolean;
  readonly onOpenExternalUrl?: (url: string) => void;
  readonly workspacePath?: string;
  readonly workspaceIdentity?: string;
  readonly sessionId?: string;
  readonly messageKey?: string;
  readonly readAttachment?: MiniWindowAttachmentReader;
}

export const MiniWindowMarkdown = memo(function MiniWindowMarkdown({
  text,
  streaming = false,
  onOpenExternalUrl,
  workspacePath,
  workspaceIdentity,
  sessionId,
  messageKey,
  readAttachment,
}: MiniWindowMarkdownProps) {
  const { intl } = useOptionalZCodeIntl();
  const completed = !streaming;
  // 与主窗 GenUiMessageResponse 对齐：仅当本挂载周期曾观察到流式未完成态，完成后才允许自动修复。
  const [sawIncomplete, setSawIncomplete] = useState(!completed);
  if (!completed && !sawIncomplete) setSawIncomplete(true);
  const allowAutoFix = completed && sawIncomplete;

  const parts = useMemo(() => projectGenUiReferences(text, completed), [text, completed]);

  const components = useMemo(
    () => ({
      a: ({
        children,
        href,
        node: _node,
      }: ComponentProps<"a"> & { node?: unknown }) => {
        const resolvedHref = typeof href === "string" ? href.trim() : "";
        const safe = isSafeMiniWindowExternalUrl(resolvedHref);
        return (
          <a
            href={safe ? resolvedHref : undefined}
            target="_blank"
            rel="noreferrer noopener"
            className="break-words text-ui-caption text-icon-blue underline decoration-dotted underline-offset-2 hover:decoration-solid [app-region:no-drag]"
            onClick={(event) => {
              event.preventDefault();
              if (safe) onOpenExternalUrl?.(resolvedHref);
            }}
          >
            {children}
          </a>
        );
      },
      pre: ({
        children,
        node: _node,
        ...rest
      }: ComponentProps<"pre"> & { node?: unknown }) => {
        // 修复原因：Streamdown 默认 pre 会给子 <code> 注入 data-block="true" 供默认 code renderer 区分块级代码；
        // 本组件自定义了 code renderer，必须在这里同步注入 data-block，否则围栏代码会被当成行内代码渲染。
        const child = isValidElement(children)
          ? cloneElement(children as ReactElement<Record<string, unknown>>, {
              "data-block": "true",
            })
          : children;
        return (
          <pre
            className="my-1.5 max-w-full overflow-x-auto rounded-md border border-border bg-terminal-bg p-2 font-mono text-ui-xs leading-relaxed whitespace-pre text-terminal-fg [app-region:no-drag]"
            {...rest}
          >
            {child}
          </pre>
        );
      },
      code: ({
        children,
        node: _node,
        className,
        ...rest
      }: ComponentProps<"code"> & { node?: unknown; "data-block"?: boolean | string }) => {
        const isBlock =
          (rest as Record<string, unknown>)["data-block"] === true ||
          (rest as Record<string, unknown>)["data-block"] === "true" ||
          Boolean(className && /language-/.test(className));
        if (isBlock) {
          const cleanRest = { ...rest } as Record<string, unknown>;
          delete cleanRest["data-block"];
          return (
            <code
              className="block font-mono text-ui-xs text-terminal-fg"
              {...cleanRest}
            >
              {children}
            </code>
          );
        }
        return (
          <code className="rounded-sm bg-markdown-inline-code px-1 py-0.5 font-mono text-ui-xs text-foreground">
            {children}
          </code>
        );
      },
      img: ({
        src,
        alt,
        node: _node,
      }: ComponentProps<"img"> & { node?: unknown }) => (
        <MiniWindowMarkdownImage
          src={typeof src === "string" ? src : ""}
          alt={alt}
          workspacePath={workspacePath}
          sessionId={sessionId}
          readAttachment={readAttachment}
        />
      ),
      h1: ({ node: _node, ...props }: ComponentProps<"h1"> & { node?: unknown }) => (
        <h1 className={`${HEADING_CLASS.h1} [app-region:no-drag]`} {...props} />
      ),
      h2: ({ node: _node, ...props }: ComponentProps<"h2"> & { node?: unknown }) => (
        <h2 className={`${HEADING_CLASS.h2} [app-region:no-drag]`} {...props} />
      ),
      h3: ({ node: _node, ...props }: ComponentProps<"h3"> & { node?: unknown }) => (
        <h3 className={`${HEADING_CLASS.h3} [app-region:no-drag]`} {...props} />
      ),
      h4: ({ node: _node, ...props }: ComponentProps<"h4"> & { node?: unknown }) => (
        <h4 className={`${HEADING_CLASS.h4} [app-region:no-drag]`} {...props} />
      ),
      h5: ({ node: _node, ...props }: ComponentProps<"h5"> & { node?: unknown }) => (
        <h5 className={`${HEADING_CLASS.h5} [app-region:no-drag]`} {...props} />
      ),
      h6: ({ node: _node, ...props }: ComponentProps<"h6"> & { node?: unknown }) => (
        <h6 className={`${HEADING_CLASS.h6} [app-region:no-drag]`} {...props} />
      ),
      p: ({ node: _node, ...props }: ComponentProps<"p"> & { node?: unknown }) => (
        <p className="my-1 text-ui-caption leading-relaxed break-words [app-region:no-drag]" {...props} />
      ),
      ul: ({ node: _node, ...props }: ComponentProps<"ul"> & { node?: unknown }) => (
        <ul className="my-1 list-disc space-y-0.5 pl-4 text-ui-caption [app-region:no-drag]" {...props} />
      ),
      ol: ({ node: _node, ...props }: ComponentProps<"ol"> & { node?: unknown }) => (
        <ol className="my-1 list-decimal space-y-0.5 pl-4 text-ui-caption [app-region:no-drag]" {...props} />
      ),
      blockquote: ({ node: _node, ...props }: ComponentProps<"blockquote"> & { node?: unknown }) => (
        <blockquote
          className="my-1 border-l-2 border-border pl-2 text-ui-caption text-foreground-subtle [app-region:no-drag]"
          {...props}
        />
      ),
      table: ({ node: _node, ...props }: ComponentProps<"table"> & { node?: unknown }) => (
        <table className="[app-region:no-drag]" {...props} />
      ),
    }),
    [onOpenExternalUrl, readAttachment, sessionId, workspacePath],
  );

  const renderStatus = (kind: "pending" | "invalid", key: string) => {
    const id =
      kind === "pending"
        ? streaming
          ? "genUi.waiting"
          : "genUi.incomplete"
        : "genUi.invalid";
    const formatted = intl?.formatMessage({ id });
    const fallback =
      kind === "pending"
        ? streaming
          ? "Preparing interactive view…"
          : "Incomplete visualization"
        : "Invalid visualization reference";
    return (
      <div
        key={key}
        data-testid={`mini-window-gen-ui-${kind}`}
        className="my-2 rounded-lg border border-card-border bg-surface px-2.5 py-2 text-ui-xs text-foreground-subtle [app-region:no-drag]"
      >
        {formatted && formatted !== id ? formatted : fallback}
      </div>
    );
  };

  return (
    <>
      {parts.map((part, index) => {
        if (part.kind === "text") {
          return (
            <Streamdown
              key={`text:${index}`}
              className="mini-window-markdown min-w-0 w-full text-foreground"
              mode={streaming ? "streaming" : "static"}
              parseIncompleteMarkdown={streaming}
              linkSafety={LINK_SAFETY_OFF}
              controls={COMPACT_CONTROLS}
              animated={false}
              isAnimating={false}
              components={components}
              lineNumbers={false}
            >
              {part.text}
            </Streamdown>
          );
        }
        if (part.kind === "ui" && workspacePath && sessionId) {
          const instanceBase = messageKey || "mini";
          return (
            <MiniWindowGenUiCard
              key={`${instanceBase}:${part.offset}`}
              reference={part.reference}
              target={{
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
                sessionId,
                path: part.reference.path,
                instanceKey: `${instanceBase}:${part.offset}`,
                ...(allowAutoFix ? { allowAutoFix: true } : {}),
              }}
            />
          );
        }
        return renderStatus(part.kind === "pending" ? "pending" : "invalid", `status:${index}`);
      })}
    </>
  );
});
