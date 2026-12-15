import * as React from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import type { PluginSidebarViewProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { attachKeyInput, attachScrollSnap } from "./web";

type Colors = PluginSidebarViewProps["theme"]["colors"];

const HOUR_MS = 60 * 60 * 1000;
// Digits typed within this time join, so "1" then "2" picks 12.
const TYPE_AHEAD_MS = 1000;
const WEB_SCROLL_SETTLE_MS = 150;
// A scroll offset this close to a row's offset is on that row. Browsers round scroll offsets to device pixels.
const ROW_TOLERANCE = 2;
// The border of a time column. The box adds it to the scroll height, so the middle line is where the padding puts it.
const COLUMN_BORDER = 1;
const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

function startOfDay(time: Date) {
  return new Date(time.getFullYear(), time.getMonth(), time.getDate());
}

// The Date constructor carries overflow, so minute 60 gives the next hour.
function atTime(day: Date, hours: number, minutes = 0) {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes);
}

function addDays(day: Date, days: number) {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + days);
}

function monthIndex(time: Date) {
  return time.getFullYear() * 12 + time.getMonth();
}

export type SnoozePreset = { label: string; icon: string; until: Date };

// Tomorrow and Next week wake at 9 AM, the usual start of a work day.
export function snoozePresets(now: number): SnoozePreset[] {
  const today = startOfDay(new Date(now));
  // Days to the next Monday. On a Monday, this is the Monday after. On a Sunday, the next Monday is Tomorrow, so
  // Next week is the Monday after that.
  const toMonday = ((8 - today.getDay()) % 7 || 7) + (today.getDay() === 0 ? 7 : 0);
  return [
    { label: "1 hour", icon: "Clock", until: new Date(now + HOUR_MS) },
    { label: "3 hours", icon: "Clock3", until: new Date(now + 3 * HOUR_MS) },
    { label: "Tomorrow", icon: "Moon", until: atTime(addDays(today, 1), 9) },
    { label: "Next week", icon: "CalendarDays", until: atTime(addDays(today, toMonday), 9) },
  ];
}

// The short wake time for rows and presets: "5:12 PM" today, "Thu 1 PM" within a week, "Dec 28" after that.
export function formatWakeTime(time: number, now = Date.now()) {
  const wake = new Date(time);
  const clock = wake.toLocaleTimeString(undefined, { hour: "numeric", ...(wake.getMinutes() ? { minute: "2-digit" } : {}) });
  // Round, because a day across a daylight saving change is not 24 hours.
  const days = Math.round((startOfDay(wake).getTime() - startOfDay(new Date(now)).getTime()) / (24 * HOUR_MS));
  if (days <= 0) return clock;
  if (days < 7) return wake.toLocaleDateString(undefined, { weekday: "short" }) + " " + clock;
  return wake.toLocaleDateString(undefined, {
    month: "short", day: "numeric", ...(wake.getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}),
  });
}

// The full wake time for the picker summary, for example "Thu, Dec 17 at 1:00 PM".
function formatWakeDate(wake: Date) {
  return wake.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) + " at "
    + wake.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

// The picker starts at the current wake time, or else at tomorrow 9 AM. It rounds up to the 5-minute steps of the
// Minute column, because a preset such as "1 hour" can store any minute.
export function initialPick(until: number | null, now: number) {
  const start = new Date(until ?? atTime(addDays(startOfDay(new Date(now)), 1), 9).getTime());
  const minutes = start.getMinutes() + (start.getSeconds() || start.getMilliseconds() ? 1 : 0);
  return atTime(start, start.getHours(), Math.ceil(minutes / 5) * 5);
}

// The current time while active. It renews each 30 seconds, so preset times stay correct and past times dim.
export function useClock(active: boolean) {
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

type ColumnOption = { value: number; text: string; disabled: boolean };

// One time column. A scroll that stops picks the row in the middle, like a wheel, so the selected rows of all
// columns stay on one line. On web, the column also takes focus: the arrow keys move the selection, and typed
// text picks a row through match.
function TimeColumn({ label, title, options, selected, onSelect, match, narrow = false, sheet, colors }: {
  label: string;
  title: string;
  options: ColumnOption[];
  selected: number;
  onSelect: (value: number) => void;
  match: (typed: string) => number | null;
  narrow?: boolean;
  sheet: boolean;
  colors: Colors;
}) {
  const rowHeight = sheet ? 40 : 28;
  const height = rowHeight * 4.5;
  const scrollRef = React.useRef<ScrollView>(null);
  const keyRef = React.useRef<View>(null);
  const typed = React.useRef({ text: "", at: 0 });
  const [focused, setFocused] = React.useState(false);
  const index = options.findIndex(option => option.value === selected);
  const nearestRow = (offset: number) => Math.min(options.length - 1, Math.max(0, Math.round(offset / rowHeight)));
  // While the user scrolls, the row on the middle line shows as selected, so the user can see where to stop.
  // The pick follows when the scroll stops. null shows the selected row.
  const [centered, setCentered] = React.useState<number | null>(null);
  // The offset of a scroll that this column started. Its scroll events pass other rows, so they do not move the
  // highlight.
  const scrollTarget = React.useRef<number | null>(null);
  const lastOffset = React.useRef<number | null>(null);
  // The first scroll jumps. Later scrolls follow the selection with an animation.
  const placed = React.useRef(false);
  const scrollToSelected = () => {
    setCentered(null);
    if (index < 0) return;
    const target = index * rowHeight;
    // A scroll to the current offset sends no scroll event that would clear the target.
    scrollTarget.current = lastOffset.current !== null && Math.abs(lastOffset.current - target) < ROW_TOLERANCE ? null : target;
    scrollRef.current?.scrollTo({ y: target, animated: placed.current });
    placed.current = true;
  };
  React.useEffect(scrollToSelected, [index, rowHeight]);
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const offset = event.nativeEvent.contentOffset.y;
    lastOffset.current = offset;
    if (scrollTarget.current === null) setCentered(nearestRow(offset));
    else if (Math.abs(offset - scrollTarget.current) < ROW_TOLERANCE) scrollTarget.current = null;
    if (Platform.OS === "web") onWebScroll(offset);
  };

  const handleKey = (key: string) => {
    if (key === "ArrowUp" || key === "ArrowDown") {
      const step = key === "ArrowUp" ? -1 : 1;
      for (let next = index + step; next >= 0 && next < options.length; next += step) {
        if (!options[next].disabled) {
          onSelect(options[next].value);
          break;
        }
      }
      return true;
    }
    if (key.length !== 1) return false;
    const time = Date.now();
    let text = time - typed.current.at < TYPE_AHEAD_MS ? typed.current.text + key : key;
    let value = match(text);
    if (value === null && text !== key) {
      text = key;
      value = match(key);
    }
    typed.current = { text, at: time };
    const option = options.find(entry => entry.value === value && !entry.disabled);
    if (option) onSelect(option.value);
    return value !== null;
  };
  const handleKeyRef = React.useRef(handleKey);
  handleKeyRef.current = handleKey;
  React.useEffect(() => attachKeyInput(keyRef.current, label, key => handleKeyRef.current(key), setFocused), [label]);

  // A past row cannot be picked, so the wheel returns to the selected row.
  const pickAt = (offset: number) => {
    const option = options[nearestRow(offset)];
    if (option && !option.disabled) onSelect(option.value);
    else scrollRef.current?.scrollTo({ y: index * rowHeight, animated: true });
  };
  const onScrollEndDrag = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    // A drag with speed continues as momentum, and onMomentumScrollEnd picks the row.
    if (Math.abs(event.nativeEvent.velocity?.y ?? 0) < 0.05) pickAt(event.nativeEvent.contentOffset.y);
  };
  // On web, a wheel or trackpad scroll picks the middle row when it ends. Without this, the scrolled column leaves
  // its selected row away from the middle line.
  const settleWebScroll = (offset: number) => {
    // A wheel scroll can stop the column's own animated scroll before it reaches its target.
    scrollTarget.current = null;
    // A scroll that already rests on the selected row, such as the one that follows a pick, does nothing.
    if (Math.abs(offset - index * rowHeight) < ROW_TOLERANCE) return;
    if (nearestRow(offset) === index) scrollToSelected();
    else pickAt(offset);
  };
  const settleWebScrollRef = React.useRef(settleWebScroll);
  settleWebScrollRef.current = settleWebScroll;
  // The browser snaps the column to a row and reports the end of the scroll. A pick during the scroll starts an
  // animation that the next wheel step interrupts, and the column jumps.
  const snapEndSupported = React.useRef(false);
  React.useEffect(() => {
    const snap = attachScrollSnap(scrollRef.current?.getScrollableNode(), offset => settleWebScrollRef.current(offset));
    snapEndSupported.current = snap.supported;
    return snap.detach;
  }, []);
  // Without the scrollend event, a pause in the scroll events marks the end.
  const webScrollTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => () => { if (webScrollTimer.current) clearTimeout(webScrollTimer.current); }, []);
  const onWebScroll = (offset: number) => {
    if (snapEndSupported.current) return;
    if (webScrollTimer.current) clearTimeout(webScrollTimer.current);
    webScrollTimer.current = setTimeout(() => {
      webScrollTimer.current = null;
      settleWebScroll(offset);
    }, WEB_SCROLL_SETTLE_MS);
  };

  // A past row on the middle line shows no highlight, because the scroll cannot stop there.
  const highlighted = centered === null ? index : options[centered]?.disabled ? -1 : centered;
  const rows = options.map((option, row) => {
    const isSelected = option.value === selected;
    const isHighlighted = row === highlighted;
    return <Pressable key={option.value} accessibilityRole="button" accessibilityLabel={label + " " + option.text}
      accessibilityState={{ selected: isSelected, disabled: option.disabled }} disabled={option.disabled}
      // The column takes the keyboard focus on web, so the rows stay out of the tab order.
      focusable={Platform.OS !== "web"}
      onPress={() => onSelect(option.value)}
      style={[s.option, { height: rowHeight }, isHighlighted && { backgroundColor: colors.accent }]}>
      <Text style={[s.optionText, sheet && s.optionTextSheet, option.disabled && s.past, {
        color: isHighlighted ? colors.accentForeground : colors.foreground, fontWeight: isHighlighted ? "600" : "400",
      }]}>{option.text}</Text>
    </Pressable>;
  });

  return <View style={[s.column, narrow && s.columnNarrow]}>
    {!sheet && <Text style={[s.columnTitle, { color: colors.foregroundMuted }]}>{title}</Text>}
    <View ref={keyRef} style={[s.columnBox, {
      height: height + 2 * COLUMN_BORDER, backgroundColor: colors.surface0, borderColor: focused ? colors.accent : colors.border,
    }]}>
      <ScrollView ref={scrollRef} nestedScrollEnabled showsVerticalScrollIndicator={false}
        snapToInterval={Platform.OS === "web" ? undefined : rowHeight} decelerationRate="fast"
        // The padding lets the first and last rows scroll to the middle.
        contentContainerStyle={{ paddingVertical: (height - rowHeight) / 2 }}
        onLayout={() => { if (!placed.current) scrollToSelected(); }}
        onMomentumScrollEnd={event => { if (Platform.OS !== "web") pickAt(event.nativeEvent.contentOffset.y); }}
        // A drag can stop the column's own animated scroll before it reaches its target.
        onScrollBeginDrag={() => { scrollTarget.current = null; }}
        onScrollEndDrag={Platform.OS === "web" ? undefined : onScrollEndDrag}
        onScroll={onScroll} scrollEventThrottle={32}>
        {rows}
      </ScrollView>
    </View>
  </View>;
}

const hourMatch = (typed: string) => /^\d{1,2}$/.test(typed) && Number(typed) >= 1 && Number(typed) <= 12 ? Number(typed) : null;
// One digit picks its tens ("3" picks 30), and two digits round down to the 5-minute step.
const minuteMatch = (typed: string) => {
  if (!/^\d{1,2}$/.test(typed)) return null;
  const minutes = typed.length === 1 ? Number(typed) * 10 : Number(typed);
  return minutes <= 59 ? minutes - (minutes % 5) : null;
};
const meridiemMatch = (typed: string) => /^a$/i.test(typed) ? 0 : /^p$/i.test(typed) ? 12 : null;

// A month calendar and hour, minute, and AM/PM columns. value is the selected wake time. Past days and, on today,
// past times show dimmed and cannot be picked.
export function SnoozePicker({ value, onChange, now, sheet, colors }: {
  value: Date;
  onChange: (value: Date) => void;
  now: number;
  sheet: boolean;
  colors: Colors;
}) {
  const today = startOfDay(new Date(now));
  const day = startOfDay(value);
  const [month, setMonth] = React.useState(() => new Date(value.getFullYear(), value.getMonth(), 1));
  const canGoBack = monthIndex(month) > monthIndex(today);
  const hours = value.getHours();
  const minutes = value.getMinutes();
  const meridiem = hours >= 12 ? 12 : 0;
  // An option is past when the latest time that it can give on the selected day is not after now.
  const past = (hour: number, minute: number) => atTime(day, hour, minute).getTime() <= now;
  const pick = (hour: number, minute: number) => onChange(atTime(day, hour, minute));

  // Hours run 12, 1, ..., 11, so the column is in time order within AM or PM.
  const hourOptions = Array.from({ length: 12 }, (_, offset) => ({
    value: offset, text: String(offset || 12), disabled: past(offset + meridiem, 55),
  }));
  const minuteOptions = Array.from({ length: 12 }, (_, step) => ({
    value: step * 5, text: String(step * 5).padStart(2, "0"), disabled: past(hours, step * 5),
  }));
  const meridiemOptions = [
    { value: 0, text: "AM", disabled: past(11, 55) },
    { value: 12, text: "PM", disabled: past(23, 55) },
  ];

  const lead = (month.getDay() + 6) % 7;
  const length = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells: (Date | null)[] = [
    ...Array.from({ length: lead }, () => null),
    ...Array.from({ length }, (_, offset) => new Date(month.getFullYear(), month.getMonth(), offset + 1)),
  ];
  while (cells.length % 7) cells.push(null);
  const weeks = Array.from({ length: cells.length / 7 }, (_, week) => cells.slice(week * 7, week * 7 + 7));
  const valuePast = value.getTime() <= now;
  const dayHeight = sheet ? 40 : 30;

  return <View style={s.picker}>
    <View>
      <View style={s.monthHeader}>
        <Pressable accessibilityRole="button" accessibilityLabel="Previous month" accessibilityState={{ disabled: !canGoBack }}
          disabled={!canGoBack} hitSlop={6}
          onPress={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}
          style={[s.monthButton, sheet && s.monthButtonSheet, !canGoBack && s.past]}>
          <Icon name="ChevronLeft" size={14} color={colors.foregroundMuted} />
        </Pressable>
        <Text style={[s.monthTitle, { color: colors.foreground }]}>
          {month.toLocaleDateString(undefined, { month: "long", year: "numeric" })}
        </Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Next month" hitSlop={6}
          onPress={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
          style={[s.monthButton, sheet && s.monthButtonSheet]}>
          <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
        </Pressable>
      </View>
      <View style={s.week}>
        {WEEKDAYS.map(weekday => <Text key={weekday} style={[s.weekday, { color: colors.foregroundMuted }]}>{weekday}</Text>)}
      </View>
      {weeks.map((week, row) => <View key={row} style={s.week}>
        {week.map((date, column) => {
          if (!date) return <View key={column} style={[s.dayCell, { height: dayHeight }]} />;
          const isPast = date < today;
          const isToday = date.getTime() === today.getTime();
          const isSelected = date.getTime() === day.getTime();
          return <Pressable key={column} accessibilityRole="button"
            accessibilityLabel={date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}
            accessibilityState={{ selected: isSelected, disabled: isPast }} disabled={isPast}
            onPress={() => onChange(atTime(date, hours, minutes))}
            style={[s.dayCell, s.day, { height: dayHeight },
              isToday && { borderColor: colors.border },
              isSelected && { backgroundColor: colors.accent, borderColor: colors.accent }]}>
            <Text style={[s.dayText, sheet && s.dayTextSheet, isPast && s.past, {
              color: isSelected ? colors.accentForeground : colors.foreground,
              fontWeight: isSelected || isToday ? "600" : "400",
            }]}>{date.getDate()}</Text>
          </Pressable>;
        })}
      </View>)}
    </View>
    <View style={s.time}>
      {!sheet && <Text style={[s.timeLabel, { color: colors.foreground }]}>Time</Text>}
      <View style={s.columns}>
        <TimeColumn label="Hour" title="Hour" options={hourOptions} selected={hours % 12} sheet={sheet} colors={colors}
          onSelect={offset => pick(offset + meridiem, minutes)} match={typed => {
            const hour = hourMatch(typed);
            return hour === null ? null : hour % 12;
          }} />
        <TimeColumn label="Minute" title="Minute" options={minuteOptions} selected={minutes} sheet={sheet} colors={colors}
          onSelect={minute => pick(hours, minute)} match={minuteMatch} />
        <TimeColumn label="AM or PM" title="" options={meridiemOptions} selected={meridiem} narrow sheet={sheet} colors={colors}
          onSelect={offset => pick((hours % 12) + offset, minutes)} match={meridiemMatch} />
      </View>
    </View>
    {valuePast
      ? <Text accessibilityLiveRegion="polite" style={[s.summary, { color: colors.statusDanger }]}>
        {formatWakeDate(value) + " has passed. Choose a later time."}
      </Text>
      : <Text accessibilityLiveRegion="polite" style={[s.summary, { color: colors.foregroundMuted }]}>
        {"Returns to the Inbox "}
        <Text style={{ color: colors.foreground, fontWeight: "500" }}>{formatWakeDate(value)}</Text>
      </Text>}
  </View>;
}

const s = StyleSheet.create({
  picker: { gap: 12 },
  past: { opacity: 0.35 },
  monthHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 4 },
  monthButton: { width: 28, height: 28, borderRadius: 6, alignItems: "center", justifyContent: "center" },
  monthButtonSheet: { width: 40, height: 40 },
  monthTitle: { fontSize: 13, fontWeight: "600" },
  week: { flexDirection: "row", gap: 2, marginBottom: 2 },
  weekday: { flex: 1, textAlign: "center", fontSize: 10.5, lineHeight: 18 },
  dayCell: { flex: 1 },
  day: { alignItems: "center", justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: "transparent" },
  dayText: { fontSize: 12, fontVariant: ["tabular-nums"] },
  dayTextSheet: { fontSize: 14 },
  time: { gap: 6 },
  timeLabel: { fontSize: 12, fontWeight: "500" },
  columns: { flexDirection: "row", gap: 6 },
  column: { flex: 1, minWidth: 0, gap: 4 },
  columnNarrow: { flex: 0.75 },
  // A fixed height keeps the box of the untitled AM/PM column level with the others.
  columnTitle: { height: 14, fontSize: 10.5, lineHeight: 14, textAlign: "center" },
  columnBox: { borderWidth: COLUMN_BORDER, borderRadius: 8, overflow: "hidden" },
  option: { marginHorizontal: 3, borderRadius: 6, alignItems: "center", justifyContent: "center" },
  optionText: { fontSize: 12.5, fontVariant: ["tabular-nums"] },
  optionTextSheet: { fontSize: 15 },
  summary: { fontSize: 12, lineHeight: 17 },
});
