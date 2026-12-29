import { AlertTriangle, CheckCircle2, Loader2, X, XCircle } from "lucide-react";
import {
  CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS,
  type ClaudeMemDiagnosticsResult,
  type ClaudeMemStatus,
} from "@zcode/shared";
import type { ClaudeMemUiState } from "@/settings/claudeMemViewState.js";
import {
  TID_CLAUDE_MEM_DIAGNOSTICS_PANEL,
  TID_CLAUDE_MEM_INSTALL_BUTTON,
  TID_CLAUDE_MEM_MODEL_SELECT,
  TID_CLAUDE_MEM_ONBOARDING_CARD,
  TID_CLAUDE_MEM_PLUGIN_UPDATE_BANNER,
  TID_CLAUDE_MEM_SATISFIED_DEPENDENCIES,
  TID_CLAUDE_MEM_UPGRADE_BUN,
  TID_CLAUDE_MEM_UPGRADE_PLUGIN,
} from "@zcode/shared/test-ids";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { useOptionalZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  decodeClaudeMemModelValue,
  filterClaudeMemModelOptions,
  getClaudeMemModelOptionLabel,
  getClaudeMemModelOptionValue,
  type ClaudeMemModelOption,
} from "@/settings/claudeMemSettingsTypes.js";
import { useMemo, type ChangeEvent } from "react";

export interface ClaudeMemOnboardingCardProps {
  readonly uiState: ClaudeMemUiState;
  readonly modelOptions: readonly ClaudeMemModelOption[];
  readonly selectedModelValue: string;
  readonly installing: boolean;
  readonly errorMessage: string | null;
  readonly readOnly?: boolean;
  readonly onModelChange: (event: ChangeEvent<HTMLSelectElement>) => void;
  readonly onInstall: () => void;
}

export function ClaudeMemOnboardingCard({
  uiState,
  modelOptions,
  selectedModelValue,
  installing,
  errorMessage,
  readOnly,
  onModelChange,
  onInstall,
}: ClaudeMemOnboardingCardProps) {
  const { intl, locale } = useOptionalZCodeIntl();
  const visibleModelOptions = useMemo(
    () => filterClaudeMemModelOptions(modelOptions),
    [modelOptions],
  );
  const dependencyLabel = (dependency: string) => {
    if (dependency === "bun") {
      return intl.formatMessage({ id: "settings.memory.claudeMem.dependency.bun" });
    }
    if (dependency === "claude-mem") {
      return intl.formatMessage({ id: "settings.memory.claudeMem.dependency.claude-mem" });
    }
    return intl.formatMessage({ id: "settings.memory.claudeMem.dependency.observer-model" });
  };

  return (
    <div
      data-testid={TID_CLAUDE_MEM_ONBOARDING_CARD}
      data-onboarding-card="true"
      className="space-y-4 rounded-xl border border-border bg-card p-5"
    >
      <div className="space-y-1">
        <h3 className="text-ui-lg font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.memory.claudeMem.onboarding.title" })}
        </h3>
        <p className="text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.memory.claudeMem.onboarding.description" })}
        </p>
      </div>
      {uiState.satisfiedDependencies.length > 0 ? (
        <div
          data-testid={TID_CLAUDE_MEM_SATISFIED_DEPENDENCIES}
          className="inline-flex rounded-md bg-surface px-2.5 py-1 text-ui-sm text-foreground-subtle"
        >
          {intl.formatMessage(
            { id: "settings.memory.claudeMem.onboarding.satisfied" },
            {
              dependencies: uiState.satisfiedDependencies
                .map((dependency) => dependencyLabel(dependency))
                .join(
                  locale.startsWith("zh") || locale.startsWith("ja") ? "、" : ", ",
                ),
            },
          )}
        </div>
      ) : null}
      {uiState.missingDependencies.length > 0 ? (
        <div className="space-y-1.5">
          <div className="text-ui-sm font-medium text-foreground-subtle">
            {intl.formatMessage({ id: "settings.memory.claudeMem.onboarding.missing" })}
          </div>
          <ul className="space-y-1">
            {uiState.missingDependencies.map((dependency) => (
              <li
                key={dependency}
                data-testid={`claude-mem-missing-dependency-${dependency}`}
                className="flex items-center gap-2 text-ui-base text-foreground"
              >
                <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" />
                {dependencyLabel(dependency)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="space-y-1.5">
        <label
          htmlFor={TID_CLAUDE_MEM_MODEL_SELECT}
          className="block text-ui-sm font-medium text-foreground-subtle"
        >
          {intl.formatMessage({ id: "settings.memory.claudeMem.onboarding.modelLabel" })}
        </label>
        <select
          id={TID_CLAUDE_MEM_MODEL_SELECT}
          data-testid={TID_CLAUDE_MEM_MODEL_SELECT}
          value={selectedModelValue}
          disabled={readOnly || installing || visibleModelOptions.length === 0}
          onChange={onModelChange}
          className="h-8 w-full rounded-lg border border-input-border bg-input px-3 text-ui-base text-foreground outline-none focus-visible:border-input-border-focused"
        >
          {visibleModelOptions.length === 0 ? (
            <option value="">
              {intl.formatMessage({ id: "settings.memory.claudeMem.onboarding.modelPlaceholder" })}
            </option>
          ) : null}
          {visibleModelOptions.map((option) => (
            <option key={getClaudeMemModelOptionValue(option)} value={getClaudeMemModelOptionValue(option)}>
              {getClaudeMemModelOptionLabel(option)}
            </option>
          ))}
        </select>
        {visibleModelOptions.length === 0 ? (
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.memory.claudeMem.onboarding.noModels" })}
          </div>
        ) : null}
      </div>
      {errorMessage ? (
        <Alert data-testid="claude-mem-action-error">
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      ) : null}
      <Button
        type="button"
        className="w-full"
        disabled={
          readOnly ||
          installing ||
          !decodeClaudeMemModelValue(selectedModelValue) ||
          visibleModelOptions.length === 0
        }
        data-testid={TID_CLAUDE_MEM_INSTALL_BUTTON}
        onClick={onInstall}
      >
        {intl.formatMessage({
          id: installing
            ? "settings.memory.claudeMem.onboarding.installing"
            : "settings.memory.claudeMem.onboarding.install",
        })}
      </Button>
    </div>
  );
}

export interface ClaudeMemDiagnosticsPanelProps {
  readonly result: ClaudeMemDiagnosticsResult;
  readonly onClose: () => void;
}

export function ClaudeMemDiagnosticsPanel({ result, onClose }: ClaudeMemDiagnosticsPanelProps) {
  const { intl } = useOptionalZCodeIntl();
  const failCount = result.checks.filter((item) => item.status === "fail").length;
  return (
    <div
      data-testid={TID_CLAUDE_MEM_DIAGNOSTICS_PANEL}
      data-diagnostics-ok={result.ok ? "true" : "false"}
      role="status"
      className="space-y-2 rounded-xl border border-border bg-card px-4 py-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-ui-sm font-medium text-foreground">
          {result.ok ? (
            <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden="true" />
          ) : (
            <XCircle className="size-4 shrink-0 text-destructive" aria-hidden="true" />
          )}
          <span className="truncate">
            {result.ok
              ? intl.formatMessage(
                  { id: "settings.memory.claudeMem.diagnostics.passedSummary" },
                  { durationMs: result.durationMs },
                )
              : intl.formatMessage(
                  { id: "settings.memory.claudeMem.diagnostics.failedSummary" },
                  { count: failCount, durationMs: result.durationMs },
                )}
          </span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.diagnostics.close" })}
          onClick={onClose}
        >
          <X className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      <div className="space-y-1.5">
        {result.checks.map((check) => (
          <div
            key={check.id}
            data-testid={`claude-mem-diagnostic-${check.id}`}
            data-status={check.status}
            className="flex min-w-0 items-start justify-between gap-3 rounded-lg bg-surface px-3 py-2"
          >
            <div className="flex min-w-0 items-start gap-2">
              {check.status === "pass" ? (
                <CheckCircle2
                  className="mt-0.5 size-3.5 shrink-0 text-success"
                  aria-hidden="true"
                />
              ) : check.status === "warn" ? (
                <AlertTriangle
                  className="mt-0.5 size-3.5 shrink-0 text-warning"
                  aria-hidden="true"
                />
              ) : (
                <XCircle
                  className="mt-0.5 size-3.5 shrink-0 text-destructive"
                  aria-hidden="true"
                />
              )}
              <div className="min-w-0">
                <div className="text-ui-sm font-medium text-foreground">
                  {intl.formatMessage({
                    id: `settings.memory.claudeMem.diagnostics.check.${check.id}`,
                  })}
                </div>
                {check.detail ? (
                  <div className="break-words text-ui-xs text-foreground-subtle">
                    {check.detail}
                  </div>
                ) : null}
                {check.error ? (
                  <div className="break-words text-ui-xs text-destructive">{check.error}</div>
                ) : null}
              </div>
            </div>
            <span className="shrink-0 text-ui-xs tabular-nums text-foreground-subtlest">
              {check.durationMs} ms
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ClaudeMemBunLeakBanner({
  status,
  upgradingBun,
  disabled,
  bunUpgradeError,
  onUpgradeBun,
}: {
  readonly status?: Partial<ClaudeMemStatus> | null;
  readonly upgradingBun: boolean;
  readonly disabled: boolean;
  readonly bunUpgradeError: string | null;
  readonly onUpgradeBun?: () => void;
}) {
  const { intl } = useOptionalZCodeIntl();
  if (status?.bunLeakWarning !== true) return null;
  return (
    <div
      data-testid="claude-mem-bun-leak-warning"
      role="status"
      className="space-y-1.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-ui-sm text-foreground"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 flex-1">
          {intl.formatMessage(
            { id: "settings.memory.claudeMem.bunLeakWarning" },
            {
              version: status.bunVersion?.trim() || "?",
              minVersion: CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS,
            },
          )}
        </span>
        {onUpgradeBun ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              data-testid={TID_CLAUDE_MEM_UPGRADE_BUN}
              onClick={onUpgradeBun}
            >
              {upgradingBun ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                  {intl.formatMessage({ id: "settings.memory.claudeMem.bunUpgrade.upgrading" })}
                </>
              ) : (
                intl.formatMessage({ id: "settings.memory.claudeMem.bunUpgrade.action" })
              )}
            </Button>
          </div>
        ) : null}
      </div>
      {bunUpgradeError ? (
        <div
          data-testid="claude-mem-bun-upgrade-error"
          className="break-words text-ui-xs text-destructive"
        >
          {bunUpgradeError}
        </div>
      ) : null}
    </div>
  );
}

export function ClaudeMemPluginUpdateBanner({
  status,
  upgradingPlugin,
  disabled,
  onUpgradePlugin,
}: {
  readonly status?: Partial<ClaudeMemStatus> | null;
  readonly upgradingPlugin: boolean;
  readonly disabled: boolean;
  readonly onUpgradePlugin?: () => void;
}) {
  const { intl } = useOptionalZCodeIntl();
  if (status?.pluginUpdateAvailable !== true || !status.latestPluginVersion) return null;
  return (
    <div
      data-testid={TID_CLAUDE_MEM_PLUGIN_UPDATE_BANNER}
      role="status"
      className={
        status.pluginUpdateMajor
          ? "flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-ui-sm text-foreground"
          : "flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-ui-sm text-foreground"
      }
    >
      <span className="min-w-0 flex-1">
        {intl.formatMessage(
          {
            id: status.pluginUpdateMajor
              ? "settings.memory.claudeMem.pluginUpdate.majorAvailable"
              : "settings.memory.claudeMem.pluginUpdate.available",
          },
          {
            latest: status.latestPluginVersion,
            current: status.pluginVersion?.trim() || "?",
          },
        )}
      </span>
      {onUpgradePlugin ? (
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            data-testid={TID_CLAUDE_MEM_UPGRADE_PLUGIN}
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
        </div>
      ) : null}
    </div>
  );
}
