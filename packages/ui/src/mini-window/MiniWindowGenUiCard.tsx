/**
 * 小浮窗内联 Visualize（Gen UI）卡片。
 *
 * 与主窗 GenUiCard 共用同一 `acquireGenUiPage` / `genUiProjectPool` / Main `genUiIframeHost`；
 * 区别仅在于不依赖主窗 `useTabStore` / `useRemoteWorkspaceSessionStore`，直接消费小浮窗
 * `ServiceProvider`（已挂载 `genUiService` / `projectService` / `settingService` / `zcodeTaskService`）
 * 与 `PlatformProvider`（已桥接 `genUiSandbox`）。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Copy, LoaderCircle, Maximize2, X } from "lucide-react";
import { remoteHostIdFromWorkspaceIdentity } from "@zcode/shared";
import type { GenUiReference } from "@zcode/shared/gen-ui";
import { Button } from "../components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPortal,
  DialogTitle,
} from "../components/ui/dialog.js";
import { Textarea } from "../components/ui/textarea.js";
import { EMPTY_GEN_UI_SNAPSHOT, type GenUiCardTarget, type GenUiPage } from "../gen-ui/contract.js";
import {
  acquireGenUiPage,
  setGenUiMaxRetainedProjects,
  type RetainedGenUiPage,
} from "../gen-ui/host.js";
import { useOptionalPlatform } from "../hooks/usePlatform.js";
import { useOptionalServices } from "../hooks/useServices.js";
import { useOptionalZCodeIntl } from "../i18n/IntlProvider.js";

const subscribeEmpty = () => () => {};
const getEmptySnapshot = () => EMPTY_GEN_UI_SNAPSHOT;

function PageAnchor({ page, height }: { page: GenUiPage; height: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => (ref.current ? page.bind(ref.current) : undefined), [page]);
  return (
    <div
      ref={ref}
      style={{ height, width: "calc(100% + 10px)", margin: -5 }}
      data-testid="mini-window-gen-ui-anchor"
    />
  );
}

function PreviewAnchor({ page, suspended }: { page: GenUiPage; suspended: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (suspended || !ref.current) return;
    page.preview(ref.current);
    return () => page.preview(null);
  }, [page, suspended]);
  return (
    <div
      ref={ref}
      className="min-h-0 flex-1"
      data-testid="mini-window-gen-ui-preview-anchor"
    />
  );
}

export interface MiniWindowGenUiCardProps {
  readonly target: GenUiCardTarget;
  readonly reference: GenUiReference;
}

export function MiniWindowGenUiCard({ target, reference }: MiniWindowGenUiCardProps) {
  const { intl } = useOptionalZCodeIntl();
  const label = useCallback(
    (id: string, fallback: string) => {
      const key = `genUi.${id}`;
      const formatted = intl?.formatMessage({ id: key });
      return formatted && formatted !== key ? formatted : fallback;
    },
    [intl],
  );
  const platformService = useOptionalPlatform();
  const sandboxPlatform = platformService?.genUiSandbox;
  const services = useOptionalServices();
  const genUiService = services?.genUiService;
  const projectService = services?.projectService;
  const settingService = services?.settingService;
  const zcodeTaskService = services?.zcodeTaskService;

  const [expanded, setExpanded] = useState(false);
  const [retry, setRetry] = useState(0);
  const [draft, setDraft] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const [actionError, setActionError] = useState("");
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const resolveConfirmRef = useRef<((value: string | null) => void) | null>(null);

  const confirm = useCallback(
    (prompt: string) =>
      new Promise<string | null>((done) => {
        resolveConfirmRef.current?.(null);
        resolveConfirmRef.current = done;
        setDraft(prompt);
      }),
    [],
  );

  const finishConfirm = (value: string | null) => {
    resolveConfirmRef.current?.(value);
    resolveConfirmRef.current = null;
    setDraft(null);
  };

  useEffect(
    () => () => {
      resolveConfirmRef.current?.(null);
    },
    [],
  );

  useEffect(() => {
    if (!settingService) return;
    let cancelled = false;
    void settingService
      .get()
      .then((settings) => {
        if (cancelled) return;
        const limit = settings?.genUiMaxRetainedProjects ?? 8;
        setGenUiMaxRetainedProjects(limit);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [settingService]);

  const targetKey = JSON.stringify(target);
  const [groupInfo, setGroupInfo] = useState<{ key: string; groupKey: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const fallback = `workspace:${target.workspaceIdentity?.trim() || target.workspacePath}`;
    if (!projectService) {
      setGroupInfo({ key: targetKey, groupKey: fallback });
      return;
    }
    const hostId = target.workspaceIdentity
      ? (remoteHostIdFromWorkspaceIdentity(target.workspaceIdentity) ?? "local")
      : "local";
    void projectService
      .readTree({ hostId, includeDeleted: true })
      .then((tree) => {
        if (cancelled) return;
        const task = tree.tasks.find((item) => item.taskId === target.sessionId);
        const groupKey =
          task?.projectId != null
            ? `project:${task.hostId}:${task.projectId}`
            : `unassigned:${hostId}`;
        setGroupInfo({ key: targetKey, groupKey });
      })
      .catch(() => {
        if (!cancelled) setGroupInfo({ key: targetKey, groupKey: fallback });
      });
    return () => {
      cancelled = true;
    };
  }, [projectService, target.sessionId, target.workspaceIdentity, target.workspacePath, targetKey]);

  const resolvedTarget = useMemo<GenUiCardTarget | null>(() => {
    if (groupInfo?.key !== targetKey) return null;
    return { ...target, processGroupKey: groupInfo.groupKey };
  }, [groupInfo, target, targetKey]);
  const resolvedKey = resolvedTarget
    ? JSON.stringify([targetKey, resolvedTarget.processGroupKey])
    : "";

  const [result, setResult] = useState<{
    key: string;
    page: RetainedGenUiPage | null;
    error?: string;
  }>({ key: "", page: null });

  useEffect(() => {
    if (!resolvedTarget || !platformService || !sandboxPlatform || !genUiService) {
      setResult({ key: resolvedKey, page: null });
      return;
    }
    let cancelled = false;
    const currentTarget = resolvedTarget;
    void acquireGenUiPage({
      target: currentTarget,
      platform: sandboxPlatform,
      state: genUiService,
      files: genUiService,
      openExternal: (url) => platformService.openExternal(url),
      watchTaskLifecycle(handlers) {
        const subscription = zcodeTaskService?.onDynamicWorkspaceEvent({
          workspacePath: currentTarget.workspacePath,
          workspaceIdentity: currentTarget.workspaceIdentity,
        })((event) => {
          if (
            event.type !== "workspace_task_list_changed" ||
            event.taskId !== currentTarget.sessionId
          ) {
            return;
          }
          if (event.reason === "task_deleted") handlers.onDeleted();
          else if (event.reason === "task_archived") handlers.onArchived();
          else if (event.reason === "task_unarchived") handlers.onUnarchived?.();
        });
        return () => subscription?.dispose();
      },
    }).then(
      (owner) => {
        if (cancelled) return;
        if (retry && owner.getSnapshot().phase === "error") owner.retry();
        setResult({ key: resolvedKey, page: owner });
      },
      (error) => {
        if (!cancelled) setResult({ key: resolvedKey, page: null, error: String(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    genUiService,
    platformService,
    resolvedKey,
    resolvedTarget,
    retry,
    sandboxPlatform,
    zcodeTaskService,
  ]);

  const page = resolvedKey && resolvedKey === result.key ? result.page : null;
  const acquisitionError = resolvedKey && resolvedKey === result.key ? result.error : undefined;

  useLayoutEffect(() => page?.attachConfirmation(confirm), [page, confirm]);

  const snapshot = useSyncExternalStore(
    page?.subscribe ?? subscribeEmpty,
    page?.getSnapshot ?? getEmptySnapshot,
    getEmptySnapshot,
  );

  useEffect(() => {
    if (snapshot.escapeSequence) setExpanded(false);
  }, [snapshot.escapeSequence]);

  const supported = Boolean(sandboxPlatform && genUiService);
  const title = reference.title || label("title", "Interactive view");
  const loading = supported && snapshot.phase !== "error" && !acquisitionError;
  const status = !supported
    ? label("desktopOnly", "Desktop only")
    : snapshot.phase === "error" || acquisitionError
      ? label("failed", "Failed to load")
      : label("loading", "Loading…");

  const renderControls = (preview = false) => (
    <div
      role="toolbar"
      aria-label={title}
      className={
        preview
          ? "flex shrink-0 items-center justify-end gap-1 p-2"
          : "absolute right-1 bottom-1 z-20 flex gap-1 rounded-lg bg-popover p-0.5 shadow-sm opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 data-[visible=true]:opacity-100 [@media(hover:none)]:opacity-100"
      }
      data-visible={snapshot.hovered}
      data-testid="mini-window-gen-ui-actions"
    >
      {preview ? (
        <DialogTitle
          className={reference.title ? "min-w-0 flex-1 truncate text-ui-sm" : "sr-only"}
          title={title}
        >
          {title}
        </DialogTitle>
      ) : null}
      <Button
        variant="ghost"
        size="icon-sm"
        title={label("copyImage", "Copy image")}
        aria-label={label("copyImage", "Copy image")}
        disabled={copying || snapshot.phase !== "ready"}
        onClick={async () => {
          if (!page) return;
          setCopying(true);
          setActionError("");
          try {
            await page.copyImage();
          } catch (reason) {
            setActionError(String(reason));
          } finally {
            setCopying(false);
          }
        }}
      >
        <Copy className="size-3.5" aria-hidden="true" />
      </Button>
      <Button
        ref={preview ? undefined : expandButtonRef}
        variant="ghost"
        size="icon-sm"
        title={label(preview ? "collapse" : "expand", preview ? "Collapse" : "Expand")}
        aria-label={label(preview ? "collapse" : "expand", preview ? "Collapse" : "Expand")}
        onClick={() => setExpanded(!preview)}
      >
        {preview ? (
          <X className="size-3.5" aria-hidden="true" />
        ) : (
          <Maximize2 className="size-3.5" aria-hidden="true" />
        )}
      </Button>
    </div>
  );

  return (
    <section
      className="my-2 w-full min-w-0 [app-region:no-drag]"
      data-testid="mini-window-gen-ui-card"
      data-gen-ui-phase={snapshot.phase}
    >
      <div className="group relative flow-root overflow-hidden rounded-lg border border-card-border bg-surface">
        {snapshot.phase !== "ready" || !page ? (
          <div className="space-y-1.5 px-2.5 py-2 text-ui-caption text-foreground-subtle" role="status">
            <p className="flex items-center gap-1.5">
              {loading ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              <span>{status}</span>
            </p>
            {snapshot.error || acquisitionError ? (
              <p className="break-words text-ui-xs">{snapshot.error || acquisitionError}</p>
            ) : null}
            {supported && (snapshot.phase === "error" || acquisitionError) ? (
              <Button variant="outline" size="sm" onClick={() => setRetry((value) => value + 1)}>
                {label("retry", "Retry")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {page ? <PageAnchor page={page} height={snapshot.height} /> : null}
        {snapshot.phase === "ready" ? renderControls() : null}
      </div>
      {actionError ? (
        <p role="alert" className="mt-1 text-ui-xs text-destructive">
          {actionError}
        </p>
      ) : null}
      <Dialog open={expanded} onOpenChange={setExpanded} modal={false}>
        {expanded ? (
          <DialogPortal>
            <div
              className="fixed inset-0 z-[60] bg-black/60"
              onPointerDown={() => setExpanded(false)}
            />
          </DialogPortal>
        ) : null}
        <DialogContent
          showOverlay={false}
          showCloseButton={false}
          aria-describedby={undefined}
          className="z-[60] flex h-[88vh] w-[94vw] max-w-none flex-col gap-0 overflow-hidden p-0 data-open:animate-none data-closed:animate-none [app-region:no-drag]"
          onInteractOutside={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            expandButtonRef.current?.focus();
          }}
        >
          {renderControls(true)}
          {page ? <PreviewAnchor page={page} suspended={draft !== null} /> : null}
        </DialogContent>
      </Dialog>
      <Dialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open) finishConfirm(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{label("confirm", "Send follow-up")}</DialogTitle>
            <DialogDescription>{title}</DialogDescription>
          </DialogHeader>
          <Textarea
            value={draft ?? ""}
            onChange={(event) => setDraft(event.target.value)}
            rows={4}
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => finishConfirm(null)}>
              {label("cancel", "Cancel")}
            </Button>
            <Button disabled={!draft?.trim()} onClick={() => finishConfirm(draft)}>
              {label("send", "Send")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
