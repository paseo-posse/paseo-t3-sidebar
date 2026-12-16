import * as React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginSidebarViewProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";

type Colors = PluginSidebarViewProps["theme"]["colors"];

// The rows selected for a bulk action, by row key. The rules follow the selection of Paseo's own sidebar.
// anchor is the row that a Shift+click range starts from. rangeBase is the selection before the first Shift+click from
// that anchor. Each range starts from it again, so a closer Shift+click makes the range smaller.
export type Selection = {
  keys: ReadonlySet<string>;
  anchor: string | null;
  rangeBase: ReadonlySet<string> | null;
};

export function selectRows(keys: readonly string[]): Selection {
  return { keys: new Set(keys), anchor: keys[0] ?? null, rangeBase: null };
}

export function toggleRow(selection: Selection | null, key: string): Selection {
  const keys = new Set(selection?.keys);
  if (!keys.delete(key)) keys.add(key);
  return { keys, anchor: key, rangeBase: null };
}

// visibleKeys are the rows on screen, from top to bottom.
export function selectRange(selection: Selection | null, key: string, visibleKeys: readonly string[]): Selection {
  const from = selection?.anchor ? visibleKeys.indexOf(selection.anchor) : -1;
  const to = visibleKeys.indexOf(key);
  if (!selection || from < 0 || to < 0) {
    return { keys: new Set(selection?.keys).add(key), anchor: key, rangeBase: null };
  }
  const rangeBase = selection.rangeBase ?? selection.keys;
  const range = visibleKeys.slice(Math.min(from, to), Math.max(from, to) + 1);
  return { keys: new Set([...rangeBase, ...range]), anchor: selection.anchor, rangeBase };
}

// Drops the rows that are no longer on screen, so an action never changes a row that the user cannot see.
export function keepVisibleRows(selection: Selection, visibleKeys: readonly string[]): Selection {
  const visible = new Set(visibleKeys);
  const keep = (keys: ReadonlySet<string>) => new Set([...keys].filter(key => visible.has(key)));
  const keys = keep(selection.keys);
  if (keys.size === selection.keys.size) return selection;
  return {
    keys,
    anchor: selection.anchor !== null && visible.has(selection.anchor) ? selection.anchor : null,
    rangeBase: selection.rangeBase && keep(selection.rangeBase),
  };
}

function BarButton({ label, icon, accessibilityLabel, disabled, compact, colors, onPress }: {
  label?: string; icon?: string; accessibilityLabel: string; disabled?: boolean; compact: boolean; colors: Colors;
  onPress: () => void;
}) {
  const [hover, setHover] = React.useState(false);
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel}
    accessibilityState={{ disabled }} disabled={disabled} hitSlop={{ top: 4, bottom: 4 }}
    onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)} onPress={onPress}
    style={[s.button, compact && s.buttonCompact, hover && !disabled && { backgroundColor: colors.surface2 },
      disabled && s.disabled]}>
    {icon && <Icon name={icon} size={14} color={hover ? colors.foreground : colors.foregroundMuted} />}
    {label && <Text numberOfLines={1} style={[s.label, { color: colors.foreground }]}>{label}</Text>}
  </Pressable>;
}

// Takes the place of the sidebar header while rows are selected, so the list does not move under the pointer.
export function SelectionBar({ count, settleLabel, canSnooze, canAct, compact, colors, onSnooze, onSettle, onMore, onExit }: {
  count: number; settleLabel: string; canSnooze: boolean; canAct: boolean; compact: boolean; colors: Colors;
  onSnooze: () => void; onSettle: () => void; onMore: () => void; onExit: () => void;
}) {
  return <>
    <Text accessibilityLiveRegion="polite" numberOfLines={1} style={[s.count, { color: colors.foreground }]}>
      {count + " selected"}
    </Text>
    <View style={s.buttons}>
      <BarButton label="Snooze" accessibilityLabel="Snooze selected" disabled={!canSnooze} compact={compact}
        colors={colors} onPress={onSnooze} />
      <BarButton label={settleLabel} accessibilityLabel={settleLabel + " selected"} disabled={!canAct} compact={compact}
        colors={colors} onPress={onSettle} />
      <BarButton icon="Ellipsis" accessibilityLabel="More actions for selected" disabled={!canAct} compact={compact}
        colors={colors} onPress={onMore} />
      <BarButton icon="X" accessibilityLabel="Clear selection" compact={compact} colors={colors} onPress={onExit} />
    </View>
  </>;
}

const s = StyleSheet.create({
  count: { flex: 1, minWidth: 0, fontSize: 12, fontWeight: "600" },
  buttons: { flexDirection: "row", alignItems: "center" },
  button: { minWidth: 26, height: 26, borderRadius: 6, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" },
  buttonCompact: { minWidth: 36, height: 36 },
  label: { fontSize: 12, fontWeight: "500" },
  disabled: { opacity: 0.45 },
});
