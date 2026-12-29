import { useCallback, useMemo, useState } from "react";
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Clock,
} from "lucide-react";
import type { AppUsageRange } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export type AppUsageRangePreset = "today" | "7d" | "thisWeek" | "30d" | "thisMonth";

export interface AppUsageDateRangeValue {
  preset: AppUsageRangePreset | null;
  range: AppUsageRange;
  since: number;
  until: number;
}

const DAY_MS = 86_400_000;
const MAX_CUSTOM_RANGE_MS = 366 * DAY_MS;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatDatePart(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatTimePart(timestamp: number): string {
  const date = new Date(timestamp);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function formatDateTimeDisplay(timestamp: number): string {
  return `${formatDatePart(timestamp)} ${formatTimePart(timestamp)}`;
}

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}

function endOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
}

function sameLocalDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

function parseDateTimeInputs(dateText: string, timeText: string): number | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText.trim());
  if (!dateMatch) return null;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const timeTrimmed = timeText.trim() || "00:00:00";
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(timeTrimmed);
  if (!timeMatch) return null;
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = Number(timeMatch[3] ?? "0");
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const parsed = new Date(year, month - 1, day, hour, minute, second, 0);
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null;
  }
  return parsed.getTime();
}

export function resolveAppUsagePresetRange(
  preset: AppUsageRangePreset,
  nowMs = Date.now(),
): AppUsageDateRangeValue {
  const now = new Date(nowMs);
  if (preset === "today") {
    return {
      preset,
      range: "custom",
      since: startOfLocalDay(now).getTime(),
      until: nowMs,
    };
  }
  if (preset === "7d") {
    const start = startOfLocalDay(new Date(nowMs - 6 * DAY_MS));
    return {
      preset,
      range: "7d",
      since: start.getTime(),
      until: nowMs,
    };
  }
  if (preset === "30d") {
    const start = startOfLocalDay(new Date(nowMs - 29 * DAY_MS));
    return {
      preset,
      range: "30d",
      since: start.getTime(),
      until: nowMs,
    };
  }
  if (preset === "thisWeek") {
    // 以周一为一周起点，符合中文使用习惯与既有热力图周语义。
    const dayOfWeek = (now.getDay() + 6) % 7;
    const monday = startOfLocalDay(new Date(nowMs - dayOfWeek * DAY_MS));
    return {
      preset,
      range: "custom",
      since: monday.getTime(),
      until: nowMs,
    };
  }
  const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  return {
    preset: "thisMonth",
    range: "custom",
    since: firstOfMonth.getTime(),
    until: nowMs,
  };
}

interface MonthDescriptor {
  year: number;
  month: number;
}

function shiftMonth(base: MonthDescriptor, deltaMonths: number): MonthDescriptor {
  const next = new Date(base.year, base.month + deltaMonths, 1);
  return { year: next.getFullYear(), month: next.getMonth() };
}

function buildCalendarDays(descriptor: MonthDescriptor): Array<{ date: Date; inMonth: boolean }> {
  const firstDay = new Date(descriptor.year, descriptor.month, 1);
  const startWeekday = firstDay.getDay();
  const cells: Array<{ date: Date; inMonth: boolean }> = [];
  for (let index = 0; index < 42; index++) {
    const date = new Date(descriptor.year, descriptor.month, index - startWeekday + 1);
    cells.push({ date, inMonth: date.getMonth() === descriptor.month });
  }
  return cells;
}

const PRESETS: ReadonlyArray<{ id: AppUsageRangePreset; labelId: string }> = [
  { id: "today", labelId: "settings.usage.rangePreset.today" },
  { id: "7d", labelId: "settings.usage.rangePreset.7d" },
  { id: "thisWeek", labelId: "settings.usage.rangePreset.thisWeek" },
  { id: "30d", labelId: "settings.usage.rangePreset.30d" },
  { id: "thisMonth", labelId: "settings.usage.rangePreset.thisMonth" },
];

export function AppUsageDateRangePicker({
  value,
  onChange,
}: {
  value: AppUsageDateRangeValue;
  onChange: (next: AppUsageDateRangeValue) => void;
}) {
  const { intl, locale } = useZCodeIntl();
  const [open, setOpen] = useState(false);
  const [draftSinceDate, setDraftSinceDate] = useState(() => formatDatePart(value.since));
  const [draftSinceTime, setDraftSinceTime] = useState(() => formatTimePart(value.since));
  const [draftUntilDate, setDraftUntilDate] = useState(() => formatDatePart(value.until));
  const [draftUntilTime, setDraftUntilTime] = useState(() => formatTimePart(value.until));
  const [leftMonth, setLeftMonth] = useState<MonthDescriptor>(() => {
    const endDate = new Date(value.until);
    return { year: endDate.getFullYear(), month: endDate.getMonth() };
  });
  const [pendingStart, setPendingStart] = useState<Date | null>(null);
  const [errorKey, setErrorKey] = useState<"invalid" | "maxSpan" | null>(null);

  const syncDraftFromValue = useCallback((nextValue: AppUsageDateRangeValue) => {
    setDraftSinceDate(formatDatePart(nextValue.since));
    setDraftSinceTime(formatTimePart(nextValue.since));
    setDraftUntilDate(formatDatePart(nextValue.until));
    setDraftUntilTime(formatTimePart(nextValue.until));
    const endDate = new Date(nextValue.until);
    setLeftMonth({ year: endDate.getFullYear(), month: endDate.getMonth() });
    setPendingStart(null);
    setErrorKey(null);
  }, []);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        syncDraftFromValue(value);
      }
      setOpen(nextOpen);
    },
    [syncDraftFromValue, value],
  );

  const parsedSince = useMemo(
    () => parseDateTimeInputs(draftSinceDate, draftSinceTime),
    [draftSinceDate, draftSinceTime],
  );
  const parsedUntil = useMemo(
    () => parseDateTimeInputs(draftUntilDate, draftUntilTime),
    [draftUntilDate, draftUntilTime],
  );

  const rightMonth = useMemo(() => shiftMonth(leftMonth, 1), [leftMonth]);
  const monthFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { year: "numeric", month: "long" }),
    [locale],
  );
  const weekdayLabels = useMemo(() => {
    const formatter = new Intl.DateTimeFormat(locale, { weekday: "narrow" });
    return Array.from({ length: 7 }, (_, index) => formatter.format(new Date(2026, 1, 1 + index)));
  }, [locale]);
  const today = useMemo(() => new Date(), []);

  const handleDayClick = useCallback(
    (day: Date) => {
      setErrorKey(null);
      if (!pendingStart) {
        setPendingStart(day);
        setDraftSinceDate(formatDatePart(day.getTime()));
        setDraftSinceTime("00:00:00");
        setDraftUntilDate(formatDatePart(day.getTime()));
        setDraftUntilTime("23:59:59");
        return;
      }
      const [startDay, endDay] =
        day.getTime() < pendingStart.getTime() ? [day, pendingStart] : [pendingStart, day];
      setDraftSinceDate(formatDatePart(startOfLocalDay(startDay).getTime()));
      setDraftSinceTime("00:00:00");
      setDraftUntilDate(formatDatePart(endOfLocalDay(endDay).getTime()));
      setDraftUntilTime("23:59:59");
      setPendingStart(null);
    },
    [pendingStart],
  );

  const handlePresetClick = useCallback(
    (preset: AppUsageRangePreset) => {
      const next = resolveAppUsagePresetRange(preset);
      onChange(next);
      setOpen(false);
    },
    [onChange],
  );

  const handleApply = useCallback(() => {
    if (parsedSince === null || parsedUntil === null || parsedSince > parsedUntil) {
      setErrorKey("invalid");
      return;
    }
    if (parsedUntil - parsedSince > MAX_CUSTOM_RANGE_MS) {
      setErrorKey("maxSpan");
      return;
    }
    setErrorKey(null);
    onChange({
      preset: null,
      range: "custom",
      since: parsedSince,
      until: parsedUntil,
    });
    setOpen(false);
  }, [onChange, parsedSince, parsedUntil]);

  const highlightStart = useMemo(() => {
    if (pendingStart) return startOfLocalDay(pendingStart).getTime();
    return parsedSince !== null ? startOfLocalDay(new Date(parsedSince)).getTime() : null;
  }, [parsedSince, pendingStart]);
  const highlightEnd = useMemo(() => {
    if (pendingStart) return startOfLocalDay(pendingStart).getTime();
    return parsedUntil !== null ? startOfLocalDay(new Date(parsedUntil)).getTime() : null;
  }, [parsedUntil, pendingStart]);

  const renderMonth = (descriptor: MonthDescriptor, showClassName?: string) => {
    const days = buildCalendarDays(descriptor);
    const title = monthFormatter.format(new Date(descriptor.year, descriptor.month, 1));
    return (
      <div className={cn("min-w-0 space-y-2", showClassName)}>
        <div className="flex items-center justify-between gap-1">
          <div className="flex items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={intl.formatMessage({ id: "settings.usage.rangePicker.prevYear" })}
              onClick={() => setLeftMonth((prev) => shiftMonth(prev, -12))}
            >
              <ChevronsLeft className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={intl.formatMessage({ id: "settings.usage.rangePicker.prevMonth" })}
              onClick={() => setLeftMonth((prev) => shiftMonth(prev, -1))}
            >
              <ChevronLeft className="size-3.5" />
            </Button>
          </div>
          <span className="truncate text-ui-sm font-medium text-foreground">{title}</span>
          <div className="flex items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={intl.formatMessage({ id: "settings.usage.rangePicker.nextMonth" })}
              onClick={() => setLeftMonth((prev) => shiftMonth(prev, 1))}
            >
              <ChevronRight className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={intl.formatMessage({ id: "settings.usage.rangePicker.nextYear" })}
              onClick={() => setLeftMonth((prev) => shiftMonth(prev, 12))}
            >
              <ChevronsRight className="size-3.5" />
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-7 text-center">
          {weekdayLabels.map((label, index) => (
            <span
              key={`${descriptor.year}-${descriptor.month}-w-${index}`}
              className="py-1 text-ui-xs font-medium text-foreground-subtlest"
            >
              {label}
            </span>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-y-0.5">
          {days.map(({ date, inMonth }) => {
            const dayStart = startOfLocalDay(date).getTime();
            const isStart = highlightStart !== null && dayStart === highlightStart;
            const isEnd = highlightEnd !== null && dayStart === highlightEnd;
            const isSelected = isStart || isEnd;
            const isInRange =
              highlightStart !== null &&
              highlightEnd !== null &&
              dayStart > highlightStart &&
              dayStart < highlightEnd;
            const isToday = sameLocalDay(date, today);
            return (
              <button
                key={date.toISOString()}
                type="button"
                onClick={() => handleDayClick(date)}
                className={cn(
                  "mx-auto flex size-8 cursor-pointer items-center justify-center rounded-md text-ui-sm tabular-nums transition-colors",
                  inMonth ? "text-foreground" : "text-foreground-subtlest",
                  isInRange && "rounded-none bg-accent text-foreground",
                  isSelected && "bg-primary font-medium text-primary-foreground",
                  !isSelected && !isInRange && "hover:bg-hover",
                  isToday && !isSelected && "ring-1 ring-inset ring-border",
                )}
              >
                {date.getDate()}
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={intl.formatMessage({ id: "settings.usage.rangePicker.ariaLabel" })}
          className="inline-flex max-w-full cursor-pointer items-center gap-2 rounded-full border border-input-border bg-input px-3 py-1.5 text-ui-sm text-foreground transition-colors hover:border-input-border-hover hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span className="min-w-0 truncate font-mono tabular-nums">
            {formatDateTimeDisplay(value.since)}
            <span className="mx-1.5 text-foreground-subtlest">~</span>
            {formatDateTimeDisplay(value.until)}
          </span>
          <Calendar className="size-3.5 shrink-0 text-foreground-subtle" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-auto max-w-[calc(100vw-2rem)] gap-3 rounded-xl border-popover-border bg-popover p-3.5 shadow-md"
      >
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          {renderMonth(leftMonth)}
          {renderMonth(rightMonth, "hidden sm:block")}
        </div>

        <div className="grid grid-cols-1 gap-2 border-t border-border pt-3 sm:grid-cols-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <label className="relative flex min-w-0 flex-1 items-center">
              <Calendar className="pointer-events-none absolute left-2 size-3.5 text-foreground-subtlest" />
              <input
                type="text"
                value={draftSinceDate}
                onChange={(event) => setDraftSinceDate(event.target.value)}
                aria-label={intl.formatMessage({ id: "settings.usage.rangePicker.startDate" })}
                placeholder="YYYY-MM-DD"
                className="h-8 w-full min-w-0 rounded-lg border border-input-border bg-input pl-7 pr-2 font-mono text-ui-sm tabular-nums text-foreground outline-hidden focus:border-input-border-focused focus:bg-input-focused"
              />
            </label>
            <label className="relative flex w-28 shrink-0 items-center">
              <Clock className="pointer-events-none absolute left-2 size-3.5 text-foreground-subtlest" />
              <input
                type="text"
                value={draftSinceTime}
                onChange={(event) => setDraftSinceTime(event.target.value)}
                aria-label={intl.formatMessage({ id: "settings.usage.rangePicker.startTime" })}
                placeholder="00:00:00"
                className="h-8 w-full rounded-lg border border-input-border bg-input pl-7 pr-2 font-mono text-ui-sm tabular-nums text-foreground outline-hidden focus:border-input-border-focused focus:bg-input-focused"
              />
            </label>
          </div>
          <div className="flex min-w-0 items-center gap-1.5">
            <label className="relative flex min-w-0 flex-1 items-center">
              <Calendar className="pointer-events-none absolute left-2 size-3.5 text-foreground-subtlest" />
              <input
                type="text"
                value={draftUntilDate}
                onChange={(event) => setDraftUntilDate(event.target.value)}
                aria-label={intl.formatMessage({ id: "settings.usage.rangePicker.endDate" })}
                placeholder="YYYY-MM-DD"
                className="h-8 w-full min-w-0 rounded-lg border border-input-border bg-input pl-7 pr-2 font-mono text-ui-sm tabular-nums text-foreground outline-hidden focus:border-input-border-focused focus:bg-input-focused"
              />
            </label>
            <label className="relative flex w-28 shrink-0 items-center">
              <Clock className="pointer-events-none absolute left-2 size-3.5 text-foreground-subtlest" />
              <input
                type="text"
                value={draftUntilTime}
                onChange={(event) => setDraftUntilTime(event.target.value)}
                aria-label={intl.formatMessage({ id: "settings.usage.rangePicker.endTime" })}
                placeholder="23:59:59"
                className="h-8 w-full rounded-lg border border-input-border bg-input pl-7 pr-2 font-mono text-ui-sm tabular-nums text-foreground outline-hidden focus:border-input-border-focused focus:bg-input-focused"
              />
            </label>
          </div>
        </div>

        {errorKey ? (
          <div className="text-ui-xs text-destructive">
            {intl.formatMessage({ id: `settings.usage.rangePicker.${errorKey}` })}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {PRESETS.map((preset) => {
              const active = value.preset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-state={active ? "active" : "inactive"}
                  onClick={() => handlePresetClick(preset.id)}
                  className={cn(
                    "h-7 cursor-pointer rounded-full border px-2.5 text-ui-sm transition-colors",
                    active
                      ? "border-border-hover bg-selected font-medium text-foreground"
                      : "border-border bg-surface text-foreground-subtle hover:bg-hover hover:text-foreground",
                  )}
                >
                  {intl.formatMessage({ id: preset.labelId })}
                </button>
              );
            })}
          </div>
          <Button type="button" size="default" className="rounded-lg px-3" onClick={handleApply}>
            {intl.formatMessage({ id: "settings.usage.rangePicker.apply" })}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
