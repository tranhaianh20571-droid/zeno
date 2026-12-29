import { useCallback, useState } from "react";
import {
  TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH,
} from "@zcode/shared/test-ids";
import type { IServiceAccessor } from "@zcode/services";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { WorkerDefaultModelSection } from "@/settings/WorkerDefaultModelSection.js";

export interface ModelCollaborationSectionProps {
  services: IServiceAccessor;
  /** 保留给宿主设置页的“管理模型”入口；模型配置表单已迁至 Worker 默认模型区域。 */
  onManageModels?: () => void;
}

export function ModelCollaborationSection({ services }: ModelCollaborationSectionProps) {
  const { intl } = useZCodeIntl();
  const { settings, error: settingsError, refresh, update } = useSettings({ services });
  const [savingCancellation, setSavingCancellation] = useState(false);
  const [cancellationErrorId, setCancellationErrorId] = useState<string | null>(null);

  const handleCancellationChange = useCallback(
    async (enabled: boolean) => {
      setCancellationErrorId(null);
      setSavingCancellation(true);
      try {
        await update({ workerToolCancellationEnabled: enabled });
      } catch (error) {
        logger.warn("[settings] 保存长耗时工具精准取消开关失败", {
          error: error instanceof Error ? error.message : String(error),
        });
        setCancellationErrorId("settings.modelCollaboration.workerToolCancellation.saveError");
      } finally {
        setSavingCancellation(false);
      }
    },
    [update],
  );

  const label = useCallback(
    (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values),
    [intl],
  );

  if (settingsError && !settings) {
    return (
      <Alert>
        <AlertDescription>{label("settings.modelCollaboration.loadFailed")}</AlertDescription>
        <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
          {label("common.retry")}
        </Button>
      </Alert>
    );
  }
  if (!settings) {
    return <p className="text-ui-sm text-foreground-subtle">{label("common.loading")}</p>;
  }

  const cancellationEnabled = settings.workerToolCancellationEnabled === true;

  return (
    <div className="space-y-6" data-testid="settings-model-collaboration-section">
      <WorkerDefaultModelSection services={services} />

      <section className="space-y-3">
        <div className="space-y-1">
          <h3 className="text-ui-lg font-semibold text-foreground">
            {label("settings.modelCollaboration.workerToolCancellation.title")}
          </h3>
        </div>
        <SettingsGroupCard>
          <SettingsRow
            searchId="settings.modelCollaboration.workerToolCancellation.enabled"
            controlLayout="wide"
            label={label("settings.modelCollaboration.workerToolCancellation.enabled")}
            description={label(
              "settings.modelCollaboration.workerToolCancellation.enabledDescription",
            )}
            control={
              <Switch
                data-testid={TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH}
                aria-label={label("settings.modelCollaboration.workerToolCancellation.enabled")}
                checked={cancellationEnabled}
                disabled={savingCancellation}
                onCheckedChange={(enabled) => void handleCancellationChange(enabled)}
              />
            }
          />
          {cancellationErrorId ? (
            <div className="border-t border-border px-4 py-3">
              <Alert variant="destructive">
                <AlertDescription
                  data-testid={TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_ERROR}
                >
                  {label(cancellationErrorId)}
                </AlertDescription>
              </Alert>
            </div>
          ) : null}
        </SettingsGroupCard>
      </section>
    </div>
  );
}
