import { useEffect, useMemo, useState, type ChangeEvent } from "react";
import { Loader2 } from "lucide-react";
import type {
  ClaudeMemMeaningSearchStatus,
  ClaudeMemProjectSummary,
  ClaudeMemRulesInjectMode,
  ClaudeMemSettingsPatch,
} from "@zcode/shared";
import {
  TID_CLAUDE_MEM_AUTO_UPDATE_SWITCH,
  TID_CLAUDE_MEM_CHECK_PLUGIN_UPDATE,
  TID_CLAUDE_MEM_CLEAR_PROJECT,
  TID_CLAUDE_MEM_MAX_PER_PROJECT_SELECT,
  TID_CLAUDE_MEM_MEANING_SEARCH_STATUS,
  TID_CLAUDE_MEM_PREPARE_SEMANTIC_INDEX,
  TID_CLAUDE_MEM_PRUNE_STORAGE,
  TID_CLAUDE_MEM_RETENTION_DAYS_SELECT,
  TID_CLAUDE_MEM_SEMANTIC_INJECT_SWITCH,
  TID_CLAUDE_MEM_SETTINGS_DRAWER,
  TID_CLAUDE_MEM_TOOL_USES_RETENTION_SELECT,
  TID_CLAUDE_MEM_TOOL_USES_SEARCH_SWITCH,
} from "@zcode/shared/test-ids";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  CLAUDE_MEM_MAX_PER_PROJECT_OPTIONS,
  CLAUDE_MEM_RETENTION_DAY_OPTIONS,
  CLAUDE_MEM_TOOL_USES_RETENTION_DAY_OPTIONS,
  decodeClaudeMemModelValue,
  filterClaudeMemModelOptions,
  formatClaudeMemBytes,
  getClaudeMemModelOptionLabel,
  getClaudeMemModelOptionValue,
  type ClaudeMemModelOption,
} from "@/settings/claudeMemSettingsTypes.js";

export interface ClaudeMemSettingsDrawerProps {
  readonly modelOptions: readonly ClaudeMemModelOption[];
  readonly drawerModelValue: string;
  readonly searchByMeaning: boolean;
  readonly semanticInjectEnabled?: boolean;
  readonly meaningSearch?: ClaudeMemMeaningSearchStatus;
  readonly preparingSemanticIndex?: boolean;
  readonly redactEnabled: boolean;
  readonly rulesInjectMode: ClaudeMemRulesInjectMode;
  readonly autoUpdateEnabled: boolean;
  readonly toolUsesSearchEnabled: boolean;
  readonly observationRetentionDays: number;
  readonly maxObservationsPerProject: number;
  readonly toolUsesRetentionDays: number;
  readonly databaseSizeBytes?: number;
  readonly projects?: readonly ClaudeMemProjectSummary[];
  readonly pruningStorage?: boolean;
  readonly clearingProject?: boolean | string | null;
  readonly pluginVersion?: string;
  readonly latestPluginVersion?: string;
  readonly pluginUpdateAvailable?: boolean;
  readonly checkingPluginUpdate?: boolean;
  readonly upgradingPlugin?: boolean;
  readonly readOnly?: boolean;
  readonly onModelChange: (event: ChangeEvent<HTMLSelectElement>) => void;
  readonly onSaveModel: () => void;
  readonly onToggleSearchByMeaning: (enabled: boolean) => void;
  readonly onToggleSemanticInject?: (enabled: boolean) => void;
  readonly onPrepareSemanticIndex?: () => void;
  readonly onRefreshStatus?: () => Promise<void> | void;
  readonly onToggleRedact: (enabled: boolean) => void;
  readonly onToggleRulesInject: (enabled: boolean) => void;
  readonly onToggleAutoUpdate?: (enabled: boolean) => void;
  readonly onToggleToolUsesSearch?: (enabled: boolean) => void;
  readonly onUpdateRetentionSettings?: (
    patch: Pick<
      ClaudeMemSettingsPatch,
      "observationRetentionDays" | "maxObservationsPerProject" | "toolUsesRetentionDays"
    >,
  ) => void;
  readonly onPruneStorage?: () => void;
  readonly onClearProject?: (project: string) => void;
  readonly onCheckPluginUpdate?: () => void;
  readonly onUpgradePlugin?: () => void;
  readonly onRestart: () => void;
  readonly onStop: () => void;
  readonly onOpenDashboard: () => void;
  readonly onRerunSetup: () => void;
  readonly onUninstall: (options?: { readonly deleteData?: boolean }) => void;
  readonly onClose: () => void;
}

export function ClaudeMemSettingsDrawer({
  modelOptions,
  drawerModelValue,
  searchByMeaning,
  semanticInjectEnabled = false,
  meaningSearch,
  preparingSemanticIndex,
  redactEnabled,
  rulesInjectMode,
  autoUpdateEnabled,
  toolUsesSearchEnabled,
  observationRetentionDays,
  maxObservationsPerProject,
  toolUsesRetentionDays,
  databaseSizeBytes,
  projects,
  pruningStorage,
  clearingProject,
  pluginVersion,
  latestPluginVersion,
  pluginUpdateAvailable,
  checkingPluginUpdate,
  upgradingPlugin,
  readOnly,
  onModelChange,
  onSaveModel,
  onToggleSearchByMeaning,
  onToggleSemanticInject,
  onPrepareSemanticIndex,
  onRefreshStatus,
  onToggleRedact,
  onToggleRulesInject,
  onToggleAutoUpdate,
  onToggleToolUsesSearch,
  onUpdateRetentionSettings,
  onPruneStorage,
  onClearProject,
  onCheckPluginUpdate,
  onUpgradePlugin,
  onRestart,
  onStop,
  onOpenDashboard,
  onRerunSetup,
  onUninstall,
  onClose,
}: ClaudeMemSettingsDrawerProps) {
  const { intl } = useOptionalZCodeIntl();
  const visibleModelOptions = useMemo(
    () => filterClaudeMemModelOptions(modelOptions),
    [modelOptions],
  );
  const rulesInjectEnabled = rulesInjectMode === "smart";
  const meaningSearchBusy =
    searchByMeaning &&
    (meaningSearch?.state === "installing" || meaningSearch?.state === "loading");
  useEffect(() => {
    if (!meaningSearchBusy || !onRefreshStatus) return;
    const timer = setInterval(() => {
      void onRefreshStatus();
    }, 3_000);
    return () => clearInterval(timer);
  }, [meaningSearchBusy, onRefreshStatus]);
  const projectList = useMemo(() => projects ?? [], [projects]);
  const [pendingUninstall, setPendingUninstall] = useState<{
    readonly deleteData: boolean;
  } | null>(null);
  const [selectedClearProject, setSelectedClearProject] = useState(
    () => projectList[0]?.project ?? "",
  );
  useEffect(() => {
    if (projectList.length === 0) {
      setSelectedClearProject("");
      return;
    }
    setSelectedClearProject((current) =>
      projectList.some((item) => item.project === current)
        ? current
        : (projectList[0]?.project ?? ""),
    );
  }, [projectList]);
  const retentionDayOptions = useMemo(
    () =>
      CLAUDE_MEM_RETENTION_DAY_OPTIONS.includes(observationRetentionDays as never)
        ? [...CLAUDE_MEM_RETENTION_DAY_OPTIONS]
        : [observationRetentionDays, ...CLAUDE_MEM_RETENTION_DAY_OPTIONS],
    [observationRetentionDays],
  );
  const maxPerProjectOptions = useMemo(
    () =>
      CLAUDE_MEM_MAX_PER_PROJECT_OPTIONS.includes(maxObservationsPerProject as never)
        ? [...CLAUDE_MEM_MAX_PER_PROJECT_OPTIONS]
        : [maxObservationsPerProject, ...CLAUDE_MEM_MAX_PER_PROJECT_OPTIONS],
    [maxObservationsPerProject],
  );
  const toolUsesDayOptions = useMemo(
    () =>
      CLAUDE_MEM_TOOL_USES_RETENTION_DAY_OPTIONS.includes(toolUsesRetentionDays as never)
        ? [...CLAUDE_MEM_TOOL_USES_RETENTION_DAY_OPTIONS]
        : [toolUsesRetentionDays, ...CLAUDE_MEM_TOOL_USES_RETENTION_DAY_OPTIONS],
    [toolUsesRetentionDays],
  );
  return (
    <aside
      data-testid={TID_CLAUDE_MEM_SETTINGS_DRAWER}
      className="space-y-4 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-ui-base font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.title" })}
        </h3>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          {intl.formatMessage({ id: "common.close" })}
        </Button>
      </div>
      <div className="space-y-1.5">
        <label
          htmlFor="claude-mem-drawer-model-select"
          className="block text-ui-sm font-medium text-foreground-subtle"
        >
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.observerModel" })}
        </label>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <select
            id="claude-mem-drawer-model-select"
            data-testid="claude-mem-drawer-model-select"
            value={drawerModelValue}
            disabled={readOnly || visibleModelOptions.length === 0}
            onChange={onModelChange}
            className="h-8 min-w-0 flex-1 rounded-lg border border-input-border bg-input px-3 text-ui-base text-foreground outline-none focus-visible:border-input-border-focused"
          >
            {visibleModelOptions.map((option) => (
              <option
                key={getClaudeMemModelOptionValue(option)}
                value={getClaudeMemModelOptionValue(option)}
              >
                {getClaudeMemModelOptionLabel(option)}
              </option>
            ))}
          </select>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={readOnly || !decodeClaudeMemModelValue(drawerModelValue)}
            onClick={onSaveModel}
          >
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.saveModel" })}
          </Button>
        </div>
      </div>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-ui-base font-medium text-foreground">
              {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.searchByMeaning" })}
            </div>
            <div className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({
                id: "settings.memory.claudeMem.drawer.searchByMeaningDescription",
              })}
            </div>
          </div>
          <Switch
            aria-label={intl.formatMessage({
              id: "settings.memory.claudeMem.drawer.searchByMeaning",
            })}
            checked={searchByMeaning}
            disabled={readOnly}
            onCheckedChange={onToggleSearchByMeaning}
            data-testid="claude-mem-search-by-meaning-switch"
          />
        </div>
        {searchByMeaning && meaningSearch && meaningSearch.state !== "off" ? (
          <div
            data-testid={TID_CLAUDE_MEM_MEANING_SEARCH_STATUS}
            data-state={meaningSearch.state}
            className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-ui-xs text-foreground-subtle"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {meaningSearch.state === "installing" || meaningSearch.state === "loading" ? (
                <Loader2 className="size-3 shrink-0 animate-spin text-foreground-subtle" aria-hidden="true" />
              ) : (
                <span
                  className={
                    meaningSearch.state === "ready" ||
                    (meaningSearch.state === "standby" &&
                      (meaningSearch.total === 0 || meaningSearch.indexed >= meaningSearch.total))
                      ? "size-1.5 shrink-0 rounded-full bg-success"
                      : meaningSearch.state === "unavailable"
                        ? "size-1.5 shrink-0 rounded-full bg-destructive"
                        : "size-1.5 shrink-0 rounded-full bg-warning"
                  }
                  aria-hidden="true"
                />
              )}
              <span
                className={
                  meaningSearch.state === "unavailable"
                    ? "min-w-0 break-words text-destructive"
                    : "min-w-0 break-words"
                }
              >
                {meaningSearch.state === "ready"
                  ? intl.formatMessage(
                      { id: "settings.memory.claudeMem.drawer.meaningSearch.ready" },
                      { indexed: meaningSearch.indexed, total: meaningSearch.total },
                    )
                  : meaningSearch.state === "installing" || meaningSearch.state === "loading"
                    ? intl.formatMessage(
                        { id: "settings.memory.claudeMem.drawer.meaningSearch.preparing" },
                        { indexed: meaningSearch.indexed, total: meaningSearch.total },
                      )
                    : meaningSearch.state === "standby"
                      ? intl.formatMessage(
                          {
                            id:
                              meaningSearch.total === 0 ||
                              meaningSearch.indexed >= meaningSearch.total
                                ? "settings.memory.claudeMem.drawer.meaningSearch.standbyReady"
                                : "settings.memory.claudeMem.drawer.meaningSearch.standby",
                          },
                          { indexed: meaningSearch.indexed, total: meaningSearch.total },
                        )
                      : meaningSearch.reason
                        ? intl.formatMessage(
                            {
                              id: "settings.memory.claudeMem.drawer.meaningSearch.unavailableWithReason",
                            },
                            { reason: meaningSearch.reason },
                          )
                        : intl.formatMessage({
                            id: "settings.memory.claudeMem.drawer.meaningSearch.unavailable",
                          })}
              </span>
            </div>
            {((meaningSearch.state === "standby" &&
              meaningSearch.total > 0 &&
              meaningSearch.indexed < meaningSearch.total) ||
              meaningSearch.state === "unavailable") &&
            onPrepareSemanticIndex ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={readOnly || preparingSemanticIndex}
                data-testid={TID_CLAUDE_MEM_PREPARE_SEMANTIC_INDEX}
                onClick={onPrepareSemanticIndex}
              >
                {preparingSemanticIndex ? (
                  <>
                    <Loader2 className="mr-1.5 size-3 animate-spin" aria-hidden="true" />
                    {intl.formatMessage({
                      id: "settings.memory.claudeMem.drawer.meaningSearch.preparingAction",
                    })}
                  </>
                ) : (
                  intl.formatMessage({
                    id:
                      meaningSearch.state === "unavailable"
                        ? "settings.memory.claudeMem.drawer.meaningSearch.retryAction"
                        : "settings.memory.claudeMem.drawer.meaningSearch.prepareAction",
                  })
                )}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.redact" })}
          </div>
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.redactDescription" })}
          </div>
        </div>
        <Switch
          aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.drawer.redact" })}
          checked={redactEnabled}
          disabled={readOnly}
          onCheckedChange={onToggleRedact}
          data-testid="claude-mem-redact-switch"
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.rulesInject" })}
          </div>
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.rulesInjectDescription" })}
          </div>
        </div>
        <Switch
          aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.drawer.rulesInject" })}
          checked={rulesInjectEnabled}
          disabled={readOnly}
          onCheckedChange={onToggleRulesInject}
          data-testid="claude-mem-rules-inject-switch"
          data-mode={rulesInjectMode}
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.semanticInject" })}
          </div>
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({
              id: "settings.memory.claudeMem.drawer.semanticInjectDescription",
            })}
          </div>
        </div>
        <Switch
          aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.drawer.semanticInject" })}
          checked={semanticInjectEnabled}
          disabled={readOnly || !onToggleSemanticInject}
          onCheckedChange={(checked) => {
            onToggleSemanticInject?.(checked);
          }}
          data-testid={TID_CLAUDE_MEM_SEMANTIC_INJECT_SWITCH}
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.autoUpdate" })}
          </div>
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.autoUpdateDescription" })}
          </div>
        </div>
        <Switch
          aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.drawer.autoUpdate" })}
          checked={autoUpdateEnabled}
          disabled={readOnly}
          onCheckedChange={(checked) => {
            onToggleAutoUpdate?.(checked);
          }}
          data-testid={TID_CLAUDE_MEM_AUTO_UPDATE_SWITCH}
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.toolUsesSearch" })}
          </div>
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({
              id: "settings.memory.claudeMem.drawer.toolUsesSearchDescription",
            })}
          </div>
        </div>
        <Switch
          aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.drawer.toolUsesSearch" })}
          checked={toolUsesSearchEnabled}
          disabled={readOnly}
          onCheckedChange={(checked) => {
            onToggleToolUsesSearch?.(checked);
          }}
          data-testid={TID_CLAUDE_MEM_TOOL_USES_SEARCH_SWITCH}
        />
      </div>
      <div className="space-y-3 rounded-lg border border-border bg-surface p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-ui-sm font-medium text-foreground">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.storageTitle" })}
          </div>
          <div data-testid="claude-mem-db-size" className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage(
              { id: "settings.memory.claudeMem.drawer.storageSize" },
              { size: formatClaudeMemBytes(databaseSizeBytes) },
            )}
          </div>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div className="space-y-1">
            <label
              htmlFor={TID_CLAUDE_MEM_RETENTION_DAYS_SELECT}
              className="block text-ui-xs text-foreground-subtle"
            >
              {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.retentionDays" })}
            </label>
            <select
              id={TID_CLAUDE_MEM_RETENTION_DAYS_SELECT}
              data-testid={TID_CLAUDE_MEM_RETENTION_DAYS_SELECT}
              value={String(observationRetentionDays)}
              disabled={readOnly || !onUpdateRetentionSettings}
              onChange={(event) => {
                onUpdateRetentionSettings?.({
                  observationRetentionDays: Number(event.target.value),
                });
              }}
              className="h-8 w-full rounded-lg border border-input-border bg-input px-2 text-ui-sm text-foreground outline-none focus-visible:border-input-border-focused"
            >
              {retentionDayOptions.map((days) => (
                <option key={days} value={String(days)}>
                  {days === 0
                    ? intl.formatMessage({ id: "settings.memory.claudeMem.drawer.unlimited" })
                    : intl.formatMessage(
                        { id: "settings.memory.claudeMem.drawer.daysOption" },
                        { days },
                      )}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label
              htmlFor={TID_CLAUDE_MEM_MAX_PER_PROJECT_SELECT}
              className="block text-ui-xs text-foreground-subtle"
            >
              {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.maxPerProject" })}
            </label>
            <select
              id={TID_CLAUDE_MEM_MAX_PER_PROJECT_SELECT}
              data-testid={TID_CLAUDE_MEM_MAX_PER_PROJECT_SELECT}
              value={String(maxObservationsPerProject)}
              disabled={readOnly || !onUpdateRetentionSettings}
              onChange={(event) => {
                onUpdateRetentionSettings?.({
                  maxObservationsPerProject: Number(event.target.value),
                });
              }}
              className="h-8 w-full rounded-lg border border-input-border bg-input px-2 text-ui-sm text-foreground outline-none focus-visible:border-input-border-focused"
            >
              {maxPerProjectOptions.map((count) => (
                <option key={count} value={String(count)}>
                  {count === 0
                    ? intl.formatMessage({ id: "settings.memory.claudeMem.drawer.unlimited" })
                    : intl.formatMessage(
                        { id: "settings.memory.claudeMem.drawer.itemsOption" },
                        { count },
                      )}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label
              htmlFor={TID_CLAUDE_MEM_TOOL_USES_RETENTION_SELECT}
              className="block text-ui-xs text-foreground-subtle"
            >
              {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.toolUsesRetention" })}
            </label>
            <select
              id={TID_CLAUDE_MEM_TOOL_USES_RETENTION_SELECT}
              data-testid={TID_CLAUDE_MEM_TOOL_USES_RETENTION_SELECT}
              value={String(toolUsesRetentionDays)}
              disabled={readOnly || !onUpdateRetentionSettings}
              onChange={(event) => {
                onUpdateRetentionSettings?.({
                  toolUsesRetentionDays: Number(event.target.value),
                });
              }}
              className="h-8 w-full rounded-lg border border-input-border bg-input px-2 text-ui-sm text-foreground outline-none focus-visible:border-input-border-focused"
            >
              {toolUsesDayOptions.map((days) => (
                <option key={days} value={String(days)}>
                  {days === 0
                    ? intl.formatMessage({ id: "settings.memory.claudeMem.drawer.unlimited" })
                    : intl.formatMessage(
                        { id: "settings.memory.claudeMem.drawer.daysOption" },
                        { days },
                      )}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onPruneStorage ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={readOnly || pruningStorage || Boolean(clearingProject)}
              data-testid={TID_CLAUDE_MEM_PRUNE_STORAGE}
              onClick={onPruneStorage}
            >
              {pruningStorage ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                  {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.pruningStorage" })}
                </>
              ) : (
                intl.formatMessage({ id: "settings.memory.claudeMem.drawer.pruneStorage" })
              )}
            </Button>
          ) : null}
          {onClearProject && projectList.length > 0 ? (
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <select
                aria-label={intl.formatMessage({
                  id: "settings.memory.claudeMem.drawer.clearProjectSelect",
                })}
                value={selectedClearProject}
                disabled={readOnly || Boolean(clearingProject) || pruningStorage}
                onChange={(event) => setSelectedClearProject(event.target.value)}
                className="h-8 min-w-0 flex-1 rounded-lg border border-input-border bg-input px-2 text-ui-sm text-foreground outline-none focus-visible:border-input-border-focused"
              >
                {projectList.map((item) => (
                  <option key={item.project} value={item.project}>
                    {item.name ?? item.project} (
                    {item.totalCount ?? item.observationCount})
                  </option>
                ))}
              </select>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={readOnly || !selectedClearProject || Boolean(clearingProject) || pruningStorage}
                data-testid={TID_CLAUDE_MEM_CLEAR_PROJECT}
                onClick={() => {
                  if (selectedClearProject) onClearProject(selectedClearProject);
                }}
              >
                {clearingProject ? (
                  <>
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                    {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.clearingProject" })}
                  </>
                ) : (
                  intl.formatMessage({ id: "settings.memory.claudeMem.drawer.clearProject" })
                )}
              </Button>
            </div>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2">
        <div className="min-w-0 text-ui-sm text-foreground-subtle">
          {intl.formatMessage(
            { id: "settings.memory.claudeMem.drawer.versionLabel" },
            {
              version: pluginVersion
                ? `v${pluginVersion}`
                : intl.formatMessage({ id: "settings.memory.claudeMem.drawer.versionUnknown" }),
            },
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {onCheckPluginUpdate ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={readOnly || checkingPluginUpdate || upgradingPlugin}
              data-testid={TID_CLAUDE_MEM_CHECK_PLUGIN_UPDATE}
              onClick={onCheckPluginUpdate}
            >
              {checkingPluginUpdate ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                  {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.checkingUpdate" })}
                </>
              ) : (
                intl.formatMessage({ id: "settings.memory.claudeMem.drawer.checkUpdate" })
              )}
            </Button>
          ) : null}
          {pluginUpdateAvailable && latestPluginVersion && onUpgradePlugin ? (
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={readOnly || upgradingPlugin || checkingPluginUpdate}
              onClick={onUpgradePlugin}
            >
              {upgradingPlugin ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                  {intl.formatMessage({ id: "settings.memory.claudeMem.pluginUpdate.updating" })}
                </>
              ) : (
                intl.formatMessage({ id: "settings.memory.claudeMem.pluginUpdate.action" })
              )}
            </Button>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onRestart}>
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.restartWorker" })}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onStop}>
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.stopWorker" })}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onOpenDashboard}>
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.openDashboard" })}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onRerunSetup}>
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.rerunSetup" })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          data-testid="claude-mem-uninstall-keep-data"
          onClick={() => setPendingUninstall({ deleteData: false })}
        >
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.uninstallKeepData" })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          data-testid="claude-mem-uninstall-delete-data"
          onClick={() => setPendingUninstall({ deleteData: true })}
        >
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.uninstallDeleteData" })}
        </Button>
      </div>
      {/* 卸载会不可逆地停止 Worker 并移除插件，删除数据还会清空数据库，必须二次确认。 */}
      <AlertDialog
        open={pendingUninstall !== null}
        onOpenChange={(open) => {
          if (!open) setPendingUninstall(null);
        }}
      >
        <AlertDialogContent
          data-testid="claude-mem-uninstall-confirm"
          data-delete-data={pendingUninstall?.deleteData ? "true" : "false"}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {intl.formatMessage({
                id: pendingUninstall?.deleteData
                  ? "settings.memory.claudeMem.drawer.uninstallDeleteDataTitle"
                  : "settings.memory.claudeMem.drawer.uninstallKeepDataTitle",
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {intl.formatMessage({
                id: pendingUninstall?.deleteData
                  ? "settings.memory.claudeMem.drawer.uninstallDeleteDataConfirm"
                  : "settings.memory.claudeMem.drawer.uninstallKeepDataConfirm",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="claude-mem-uninstall-confirm-cancel">
              {intl.formatMessage({ id: "common.cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              data-testid="claude-mem-uninstall-confirm-action"
              onClick={() => {
                if (!pendingUninstall) return;
                const options = { deleteData: pendingUninstall.deleteData };
                setPendingUninstall(null);
                onUninstall(options);
              }}
            >
              {intl.formatMessage({
                id: pendingUninstall?.deleteData
                  ? "settings.memory.claudeMem.drawer.uninstallConfirmDelete"
                  : "settings.memory.claudeMem.drawer.uninstallConfirmKeep",
              })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}
