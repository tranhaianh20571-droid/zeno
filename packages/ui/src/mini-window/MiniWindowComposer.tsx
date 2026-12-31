/**
 * 小浮窗底部精简输入框（纯展示）：
 * 文字输入 + 单屏画笔按钮（Alt+D） + 语音按钮 + 发送 / 停止按钮。
 * 草稿由内部 useState 或受控 props 持有；业务发送只回调 props.onSend，不触碰服务或 window.zcode。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Lightbulb, Loader2, Mic, MicOff, SendHorizontal, ShieldCheck, Square } from "lucide-react";
import type { ModelSelection } from "@zcode/shared";
import { Button } from "../components/ui/button.js";
import { cn } from "../components/lib/utils.js";
import { canSubmitMiniWindowDraft, isMiniWindowComposerSubmitKey } from "./formatters.js";
import { MiniWindowModelPicker } from "./MiniWindowModelPicker.js";
import type {
  MiniWindowLabels,
  MiniWindowModelProviderGroup,
  MiniWindowVoiceInputState,
} from "./types.js";

import { ChatContextUsage } from "../chat-input-toolbar/contextUsage.js";
import { useOptionalZCodeIntl } from "../i18n/IntlProvider.js";

export interface MiniWindowComposerProps {
  readonly taskUsage?: import("react").ComponentProps<typeof ChatContextUsage>["taskUsage"];
  readonly isConnected?: boolean;
  readonly draft?: string;
  readonly onDraftChange?: (draft: string) => void;
  readonly stagedInkSlot?: ReactNode;
  readonly hasStagedInk?: boolean;
  readonly isStreaming?: boolean;
  readonly voiceState?: MiniWindowVoiceInputState;
  readonly voiceEnabled?: boolean;
  readonly modelGroups?: readonly MiniWindowModelProviderGroup[];
  readonly selectedModel?: ModelSelection | null;
  readonly modelSwitching?: boolean;
  readonly modelError?: string | null;
  readonly onSelectModel?: (selection: ModelSelection) => void | Promise<void>;
  readonly governanceMode?: "native" | "intent";
  readonly governanceModeSwitching?: boolean;
  readonly onToggleGovernanceMode?: () => void | Promise<void>;
  readonly labels: MiniWindowLabels;
  readonly onSend: (text: string) => void | Promise<void>;
  readonly onStopGeneration?: () => void | Promise<void>;
  readonly onOpenInk?: () => void | Promise<void>;
  readonly onToggleVoice?: () => void | Promise<void>;
  readonly sessionId?: string | null;
}

export function MiniWindowComposer({
  draft,
  taskUsage,
  isConnected = true,
  onDraftChange,
  stagedInkSlot,
  hasStagedInk = false,
  isStreaming = false,
  voiceState = "idle",
  voiceEnabled = true,
  modelGroups,
  selectedModel,
  modelSwitching = false,
  modelError,
  onSelectModel,
  governanceMode = "native",
  governanceModeSwitching = false,
  onToggleGovernanceMode,
  labels,
  onSend,
  onStopGeneration,
  onOpenInk: _onOpenInk,
  onToggleVoice,
  sessionId,
}: MiniWindowComposerProps) {
  void _onOpenInk;
  const { intl, locale } = useOptionalZCodeIntl();
  const [internalDraft, setInternalDraft] = useState("");
  const composingRef = useRef(false);
  const value = draft !== undefined ? draft : internalDraft;

  const updateDraft = useCallback(
    (next: string) => {
      if (draft === undefined) setInternalDraft(next);
      onDraftChange?.(next);
    },
    [draft, onDraftChange],
  );

  const isControlled = draft !== undefined;
  // 切换会话时若为非受控草稿，清空残留草稿避免串会话发送。
  useEffect(() => {
    if (!isControlled) setInternalDraft("");
  }, [sessionId, isControlled]);

  const voiceBusy =
    voiceState === "recording" || voiceState === "finishing" || voiceState === "requesting";
  const canSend =
    isConnected && !voiceBusy && (canSubmitMiniWindowDraft(value, voiceBusy) || hasStagedInk);

  const submit = useCallback(() => {
    if (!canSend) return;
    const payload = value;
    if (!hasStagedInk) updateDraft("");
    void onSend(payload);
  }, [canSend, hasStagedInk, onSend, updateDraft, value]);

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (
        isMiniWindowComposerSubmitKey({
          key: event.key,
          shiftKey: event.shiftKey,
          isComposing: event.nativeEvent.isComposing || composingRef.current,
          keyCode: event.keyCode,
        })
      ) {
        event.preventDefault();
        submit();
      }
    },
    [submit],
  );

  const voiceLabel =
    voiceState === "recording"
      ? labels.voiceStopLabel
      : voiceState === "requesting"
        ? labels.voiceConnectingLabel
        : voiceState === "finishing"
          ? labels.voiceRecognizingLabel
          : voiceEnabled
            ? labels.voiceStartLabel
            : labels.voiceUnavailableHint;

  const governanceLabel = governanceMode === "intent" ? "Intent" : "Native";
  const governanceDescription = intl?.formatMessage({
    id: `chat.mode.${governanceMode}.description`,
  });
  const governanceHint = governanceDescription
    ? `${governanceLabel} · ${governanceDescription}`
    : governanceLabel;

  const placeholder = voiceBusy
    ? voiceState === "recording"
      ? labels.voiceStopLabel
      : voiceLabel
    : labels.composerPlaceholder;

  return (
    <div
      data-testid="mini-window-composer"
      aria-label={labels.composerLabel}
      className="shrink-0 border-t border-border bg-background p-2 [app-region:no-drag] [@media(max-width:300px)]:p-1.5"
    >
      <div className="rounded-xl border border-input-border bg-input p-1.5 transition-colors focus-within:border-input-border-focused focus-within:bg-input-focused hover:border-input-border-hover">
        {stagedInkSlot ? <div className="mb-1.5">{stagedInkSlot}</div> : null}
        <textarea
          rows={2}
          value={value}
          aria-label={labels.composerLabel}
          placeholder={placeholder}
          data-testid="mini-window-composer-input"
          onChange={(event) => updateDraft(event.target.value)}
          onKeyDown={onKeyDown}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          className="max-h-32 min-h-9 w-full resize-none bg-transparent px-1 py-0.5 text-ui-caption leading-relaxed text-foreground outline-none placeholder:text-foreground-subtlest"
        />

        <div className="mt-1 flex min-w-0 items-center gap-1 [@media(max-width:300px)]:gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="mini-window-governance-mode-toggle"
            data-governance-mode={governanceMode}
            aria-label={governanceHint}
            title={governanceHint}
            disabled={governanceModeSwitching || !onToggleGovernanceMode}
            onClick={() => void onToggleGovernanceMode?.()}
            className={cn(
              "h-7 shrink-0 gap-1 rounded-lg px-2 text-ui-xs [@media(max-width:300px)]:size-7 [@media(max-width:300px)]:px-0",
              governanceMode === "intent"
                ? "bg-accent text-foreground"
                : "text-foreground-subtle hover:text-foreground",
            )}
          >
            {governanceMode === "intent" ? (
              <Lightbulb className="size-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
            )}
            <span className="[@media(max-width:300px)]:hidden">{governanceLabel}</span>
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="mini-window-voice-button"
            data-voice-state={voiceState}
            aria-label={voiceLabel}
            aria-pressed={voiceState === "recording"}
            title={voiceLabel}
            disabled={!voiceEnabled || !onToggleVoice}
            onClick={() => void onToggleVoice?.()}
            className={cn(
              "size-7 shrink-0 rounded-lg",
              voiceState === "recording"
                ? "bg-voice-input-surface text-voice-input-wave"
                : "text-foreground-subtle hover:text-foreground",
            )}
          >
            {voiceState === "requesting" || voiceState === "finishing" ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : voiceState === "recording" ? (
              <Mic className="size-4" aria-hidden="true" />
            ) : (
              <MicOff className="size-4" aria-hidden="true" />
            )}
          </Button>

          {onSelectModel ? (
            <MiniWindowModelPicker
              modelGroups={modelGroups ?? []}
              selectedModel={selectedModel}
              modelSwitching={modelSwitching}
              modelError={modelError}
              labels={labels}
              onSelectModel={onSelectModel}
            />
          ) : null}

          <div className="ml-auto flex shrink-0 items-center gap-1 [@media(max-width:300px)]:gap-0.5">
            {taskUsage !== undefined && intl ? (
              <ChatContextUsage
                taskUsage={taskUsage}
                showUnavailableUsage
                intl={intl}
                locale={locale}
              />
            ) : null}
            {isStreaming ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="mini-window-stop-generation-button"
                aria-label={labels.stopGenerationLabel}
                title={labels.stopGenerationLabel}
                disabled={!onStopGeneration}
                onClick={() => void onStopGeneration?.()}
                className="h-7 gap-1 rounded-lg px-2 text-ui-xs [@media(max-width:300px)]:size-7 [@media(max-width:300px)]:px-0"
              >
                <Square className="size-3 fill-current text-destructive" aria-hidden="true" />
                <span className="max-sm:hidden">{labels.stopGenerationLabel}</span>
              </Button>
            ) : null}

            <Button
              type="button"
              variant="default"
              size="icon-md"
              data-testid="mini-window-send-button"
              aria-label={labels.sendLabel}
              title={labels.sendLabel}
              disabled={!canSend}
              onClick={submit}
              className="size-7 rounded-lg"
            >
              <SendHorizontal className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
