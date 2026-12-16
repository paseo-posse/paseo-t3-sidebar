import * as React from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  usePaseo,
  type PluginSidebarViewProps,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, ProjectIcon, copyText } from "@getpaseo/plugin/client/ui";
import { SnoozePicker, formatWakeTime, initialPick, snoozePresets, useClock } from "./snooze-picker";
import { attachContextMenu, attachEscapeKey } from "./web";

type Colors = PluginSidebarViewProps["theme"]["colors"];
type DialogKind = "rename" | "labels" | "archive" | "snooze";
// The Snooze steps. On desktop, presets is a submenu beside the menu, and the picker is the snooze dialog.
// On a sheet, each step replaces the sheet content.
type SnoozeStep = "presets" | "picker";

const BACKDROP_COLOR = "rgba(0, 0, 0, 0.55)";
const DANGER_BUTTON_TEXT = "#ffffff";
const MENU_WIDTH = 232;
const SUBMENU_WIDTH = 212;

function withAlpha(color: string, alpha: number, fallback: string): string {
  const value = color.trim();
  const shortHex = /^#([0-9a-f]{3})$/i.exec(value);
  if (shortHex) {
    const [r, g, b] = shortHex[1].split("").map(part => parseInt(part + part, 16));
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const fullHex = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(value);
  if (fullHex) {
    const parsed = parseInt(fullHex[1], 16);
    return `rgba(${(parsed >> 16) & 255}, ${(parsed >> 8) & 255}, ${parsed & 255}, ${alpha})`;
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(value);
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  }
  return fallback;
}

function errorMessageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function formatChatCount(count: number): string {
  return count === 1 ? "1 chat" : `${count} chats`;
}

// The context menu opens on right-click (web), long press (phones), or a named screen reader action (iOS reads its name).
// Each open remounts the menu, so it starts fresh with no stale error or dialog state.
export function useCardMenu(cardRef: React.RefObject<View | null>) {
  const [menu, setMenu] = React.useState({ open: false, position: { left: 8, top: 8 }, key: 0 });
  React.useEffect(() => attachContextMenu(cardRef.current, position =>
    setMenu(previous => ({ open: true, position, key: previous.key + 1 }))), []);
  const openNative = () => {
    if (Platform.OS === "web") return;
    setMenu(previous => ({ ...previous, open: true, key: previous.key + 1 }));
  };
  const close = React.useCallback(() => setMenu(previous => ({ ...previous, open: false })), []);
  return { ...menu, openNative, close };
}

export type CardMenuState = ReturnType<typeof useCardMenu>;

function ErrorBanner({ message, colors }: { message: string; colors: Colors }) {
  const backgroundColor = withAlpha(colors.statusDanger, 0.12, colors.surface2);
  const borderColor = withAlpha(colors.statusDanger, 0.28, colors.statusDanger);
  return <View accessibilityRole="alert" style={[s.errorBanner, { backgroundColor, borderColor }]}>
    <View style={s.errorIcon}>
      <Icon name="CircleAlert" size={14} color={colors.statusDanger} />
    </View>
    <Text style={[s.errorText, { color: colors.statusDanger }]}>{message}</Text>
  </View>;
}

// detail is plain text at the end, such as a preset's wake time. submenu adds a chevron. onHover lets the menu close
// the Snooze submenu when the pointer moves to another row.
function MenuRow({ icon, label, accessibilityLabel, trail, detail, submenu = false, danger = false, disabled = false, sheet, colors, onHover, onPress }: {
  icon: string;
  label: string;
  accessibilityLabel?: string;
  trail?: string;
  detail?: string;
  submenu?: boolean;
  danger?: boolean;
  disabled?: boolean;
  sheet: boolean;
  colors: Colors;
  onHover?: () => void;
  onPress: () => void;
}) {
  const [hovered, setHovered] = React.useState(false);
  const dangerBg = withAlpha(colors.statusDanger, 0.12, colors.surface2);
  const iconColor = danger
    ? colors.statusDanger
    : hovered ? colors.foreground : colors.foregroundMuted;
  const textColor = danger ? colors.statusDanger : colors.foreground;

  return <Pressable
    accessibilityRole="button"
    accessibilityLabel={accessibilityLabel ?? label}
    accessibilityState={{ disabled }}
    disabled={disabled}
    onHoverIn={() => { setHovered(true); onHover?.(); }}
    onHoverOut={() => setHovered(false)}
    onPress={onPress}
    style={({ pressed }) => [
      sheet ? s.sheetRow : s.menuRow,
      (hovered || pressed) && !disabled && { backgroundColor: danger ? dangerBg : colors.surface2 },
      disabled && s.disabled,
    ]}
  >
    <View style={s.menuIconSlot}>
      <Icon name={icon} size={sheet ? 16 : 14} color={iconColor} />
    </View>
    <Text numberOfLines={1} style={[sheet ? s.sheetRowLabel : s.menuRowLabel, { color: textColor }]}>
      {label}
    </Text>
    {!!trail && <View style={[s.countPill, { backgroundColor: colors.surface2, borderColor: colors.border }]}>
      <Text style={[s.countPillText, { color: colors.foregroundMuted }]}>{trail}</Text>
    </View>}
    {!!detail && <Text style={[sheet ? s.sheetRowDetail : s.menuRowDetail, { color: colors.foregroundMuted }]}>{detail}</Text>}
    {submenu && <Icon name="ChevronRight" size={12} color={colors.foregroundMuted} />}
  </Pressable>;
}

function DialogButton({ label, accessibilityLabel, variant, compact, matchInput = false, disabled = false, loading = false, colors, onPress }: {
  label: string;
  accessibilityLabel?: string;
  variant: "secondary" | "primary" | "danger";
  compact: boolean;
  matchInput?: boolean;
  disabled?: boolean;
  loading?: boolean;
  colors: Colors;
  onPress: () => void;
}) {
  const [hovered, setHovered] = React.useState(false);
  const backgroundColor = variant === "primary"
    ? colors.accent
    : variant === "danger"
      ? colors.statusDanger
      : colors.surface2;
  const textColor = variant === "primary"
    ? colors.accentForeground
    : variant === "danger"
      ? DANGER_BUTTON_TEXT
      : colors.foreground;
  const borderColor = variant === "secondary" ? colors.border : "transparent";

  return <Pressable
    accessibilityRole="button"
    accessibilityLabel={accessibilityLabel ?? label}
    accessibilityState={{ disabled: disabled || loading, busy: loading }}
    disabled={disabled || loading}
    onHoverIn={() => setHovered(true)}
    onHoverOut={() => setHovered(false)}
    onPress={onPress}
    style={({ pressed }) => [
      s.button,
      matchInput && s.buttonInputHeight,
      compact && s.buttonCompact,
      { backgroundColor, borderColor },
      (hovered || pressed) && !disabled && !loading && s.buttonHover,
      (disabled || loading) && s.disabled,
    ]}
  >
    {loading && <ActivityIndicator size={12} color={textColor} />}
    <Text style={[s.buttonText, compact && s.buttonTextCompact, { color: textColor }]}>{label}</Text>
  </Pressable>;
}

function DialogShell({ icon, danger = false, title, subtitle, compact, colors, onClose, footer, children }: {
  icon: string;
  danger?: boolean;
  title: string;
  subtitle?: React.ReactNode;
  compact: boolean;
  colors: Colors;
  onClose: () => void;
  footer: React.ReactNode;
  children: React.ReactNode;
}) {
  const [closeHover, setCloseHover] = React.useState(false);
  const badgeBg = danger ? withAlpha(colors.statusDanger, 0.12, colors.surface2) : colors.surface2;
  const badgeBorder = danger ? withAlpha(colors.statusDanger, 0.28, colors.statusDanger) : colors.border;
  const badgeIconColor = danger ? colors.statusDanger : colors.foreground;

  return <View
    testID="thread-inbox-workspace-dialog"
    accessibilityViewIsModal
    style={[s.dialog, { backgroundColor: colors.surface1, borderColor: colors.border }]}
  >
    <View style={s.dialogHeader}>
      <View style={s.dialogHeaderLeft}>
        <View style={[s.dialogIconBadge, { backgroundColor: badgeBg, borderColor: badgeBorder }]}>
          <Icon name={icon} size={15} color={badgeIconColor} />
        </View>
        <View style={s.dialogTitles}>
          <Text numberOfLines={1} style={[s.dialogTitle, { color: colors.foreground }]}>{title}</Text>
          {subtitle && <View style={s.dialogSubtitleRow}>{subtitle}</View>}
        </View>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={"Close " + title}
        onHoverIn={() => setCloseHover(true)}
        onHoverOut={() => setCloseHover(false)}
        onPress={onClose}
        style={({ pressed }) => [
          s.closeButton,
          compact && s.closeButtonCompact,
          (closeHover || pressed) && { backgroundColor: colors.surface2 },
        ]}
      >
        <Icon name="X" size={14} color={closeHover ? colors.foreground : colors.foregroundMuted} />
      </Pressable>
    </View>
    <ScrollView
      style={s.dialogBodyScroll}
      contentContainerStyle={s.dialogBody}
      keyboardShouldPersistTaps="handled"
      bounces={false}
    >
      {children}
    </ScrollView>
    <View style={[s.dialogFooter, { borderTopColor: colors.border, backgroundColor: colors.surface0 }]}>
      {footer}
    </View>
  </View>;
}

function LabelChip({ label, compact, disabled, colors, onRemove }: {
  label: string;
  compact: boolean;
  disabled: boolean;
  colors: Colors;
  onRemove: () => void;
}) {
  const [hovered, setHovered] = React.useState(false);
  return <View style={[s.labelChip, compact && s.labelChipCompact, { backgroundColor: colors.surface2, borderColor: colors.border }]}>
    <Text numberOfLines={1} style={[s.labelChipText, compact && s.labelChipTextCompact, { color: colors.foreground }]}>
      {label}
    </Text>
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={"Remove " + label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={compact ? 8 : 4}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onRemove}
      style={({ pressed }) => [
        s.chipRemove,
        compact && s.chipRemoveCompact,
        (hovered || pressed) && !disabled && { backgroundColor: colors.surface1 },
        disabled && s.disabled,
      ]}
    >
      <Icon name="X" size={compact ? 12 : 11} color={hovered ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  </View>;
}

function SuggestChip({ label, compact, disabled, colors, onAdd }: {
  label: string;
  compact: boolean;
  disabled: boolean;
  colors: Colors;
  onAdd: () => void;
}) {
  const [hovered, setHovered] = React.useState(false);
  return <Pressable
    accessibilityRole="button"
    accessibilityLabel={"Add label " + label}
    accessibilityState={{ disabled }}
    disabled={disabled}
    hitSlop={compact ? { top: 2, bottom: 2 } : undefined}
    onHoverIn={() => setHovered(true)}
    onHoverOut={() => setHovered(false)}
    onPress={onAdd}
    style={({ pressed }) => [
      s.suggestChip,
      compact && s.suggestChipCompact,
      { borderColor: colors.border },
      (hovered || pressed) && !disabled && [s.suggestChipSolid, { backgroundColor: colors.surface2 }],
      disabled && s.disabled,
    ]}
  >
    <Text numberOfLines={1} style={[
      s.suggestChipText,
      compact && s.suggestChipTextCompact,
      { color: hovered ? colors.foreground : colors.foregroundMuted },
    ]}>
      {"+ " + label}
    </Text>
  </Pressable>;
}

export type WorkspaceMenuProps = {
  menu: CardMenuState;
  kind: "chat" | "workspace";
  title: string;
  workspace: WorkspaceRef;
  item: PluginWorkspaceSnapshot;
  chatCount: number;
  knownLabels: readonly string[];
  settle: {
    settled: boolean;
    pending: boolean;
    run: () => void;
  };
  snooze: MenuSnooze;
  pin: MenuPin;
  view: PluginSidebarViewProps;
};

// until is the wake time while the row is snoozed, and the menu then shows Wake now. available is false when Snooze
// has no chat to set aside, for example a working or settled chat. Workspace rows give the chat counts that
// Snooze and Wake now change. run(null) wakes the row.
export type MenuSnooze = {
  until: number | null;
  available: boolean;
  pending: boolean;
  chats?: { snooze: number; wake: number };
  run: (until: Date | null) => void;
};

// The pin of the row: the chat's own pin on a chat row, and the workspace pin on a workspace row. run toggles it.
export type MenuPin = { pinned: boolean; pending: boolean; run: () => void };

export function WorkspaceMenu({
  menu,
  kind,
  title,
  workspace,
  item,
  chatCount,
  knownLabels,
  settle,
  snooze,
  pin,
  view,
}: WorkspaceMenuProps) {
  const { colors } = view.theme;
  const compact = view.layout.compact;
  const isSheet = compact || Platform.OS !== "web";
  const paseo = usePaseo();
  const windowSize = useWindowDimensions();

  const [activeDialog, setActiveDialog] = React.useState<DialogKind | null>(null);
  const [snoozeStep, setSnoozeStep] = React.useState<SnoozeStep | null>(null);
  const [pick, setPick] = React.useState(() => new Date());
  // The Snooze row's offset in the menu, so the submenu opens beside it.
  const [snoozeRowTop, setSnoozeRowTop] = React.useState(0);
  const [error, setError] = React.useState("");
  const [pendingAction, setPendingAction] = React.useState<string | null>(null);
  const busy = pendingAction !== null;
  const [renameValue, setRenameValue] = React.useState("");
  const [labelInput, setLabelInput] = React.useState("");
  const [inputFocused, setInputFocused] = React.useState(false);

  const mountedRef = React.useRef(true);
  const requestIdRef = React.useRef(0);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const isOpen = menu.open || activeDialog !== null;
  const closeMenu = menu.close;
  const now = useClock(isOpen);

  const dismissAll = React.useCallback(() => {
    requestIdRef.current += 1;
    setPendingAction(null);
    setError("");
    setActiveDialog(null);
    setSnoozeStep(null);
    setInputFocused(false);
    closeMenu();
  }, [closeMenu]);

  const dismissRef = React.useRef(dismissAll);
  dismissRef.current = dismissAll;
  React.useEffect(() => attachEscapeKey(isOpen, () => dismissRef.current()), [isOpen]);

  const openDialog = (next: DialogKind) => {
    requestIdRef.current += 1;
    setPendingAction(null);
    setError("");
    setInputFocused(false);
    if (next === "rename") setRenameValue(item.title ?? item.name);
    if (next === "labels") setLabelInput("");
    setSnoozeStep(null);
    closeMenu();
    setActiveDialog(next);
  };

  const openSnoozePicker = () => {
    setPick(initialPick(snooze.until, Date.now()));
    if (isSheet) setSnoozeStep("picker");
    else openDialog("snooze");
  };

  // A preset or the picker sets the wake time. The check repeats here, because time passes while the picker is open.
  const runSnooze = (until: Date) => {
    if (until.getTime() <= Date.now()) return;
    dismissAll();
    snooze.run(until);
  };

  const runAction = async (
    actionName: string,
    action: () => Promise<unknown>,
    options: { closeOnSuccess?: boolean; onSuccess?: () => void } = {},
  ) => {
    const requestId = ++requestIdRef.current;
    setPendingAction(actionName);
    setError("");
    try {
      await action();
      if (!mountedRef.current || requestIdRef.current !== requestId) return;
      options.onSuccess?.();
      if (options.closeOnSuccess) dismissAll();
    } catch (cause) {
      if (!mountedRef.current || requestIdRef.current !== requestId) return;
      setError(errorMessageOf(cause));
    } finally {
      if (mountedRef.current && requestIdRef.current === requestId) {
        setPendingAction(null);
      }
    }
  };

  const workspaceDisplayName = item.title || item.name;
  const chatCountText = formatChatCount(chatCount);
  const settleVerb = settle.settled ? "Restore" : "Settle";
  const settleIcon = settle.settled ? "Undo2" : "Check";
  const settleLabel = kind === "chat" ? `${settleVerb} thread` : `${settleVerb} workspace`;
  const settleAccessibilityLabel = kind === "workspace" ? `${settleLabel}, ${chatCountText}` : settleLabel;
  const scopeLabel = kind === "chat" ? `Workspace · ${workspaceDisplayName}` : "Workspace";
  const labelCountTrail = item.labels.length > 0 ? String(item.labels.length) : undefined;
  const labelSuggestions = React.useMemo(
    () => knownLabels.filter(label => !item.labels.includes(label)),
    [knownLabels, item.labels],
  );

  const submitRename = () => {
    const trimmed = renameValue.trim();
    if (!trimmed || busy) return;
    void runAction("rename", () => paseo.workspaces.ref(workspace).setTitle(trimmed), { closeOnSuccess: true });
  };

  const submitAddLabel = () => {
    const trimmed = labelInput.trim();
    if (!trimmed || busy) return;
    void runAction(
      "add-label",
      () => paseo.workspaces.ref(workspace).setLabel(trimmed, { assigned: true }),
      { onSuccess: () => setLabelInput("") },
    );
  };

  // The other rows close the desktop Snooze submenu when the pointer moves to them.
  const closeSubmenu = () => { if (!isSheet) setSnoozeStep(null); };
  const snoozeChatCount = snooze.chats && formatChatCount(snooze.chats.snooze);
  const wakeChatCount = snooze.chats && formatChatCount(snooze.chats.wake);
  const divider = <View style={[isSheet ? s.sheetDivider : s.menuDivider, { backgroundColor: colors.border }]} />;

  const menuActions = <>
    <MenuRow
      icon={settleIcon}
      label={settleLabel}
      accessibilityLabel={settleAccessibilityLabel}
      trail={kind === "workspace" ? chatCountText : undefined}
      disabled={settle.pending}
      sheet={isSheet}
      colors={colors}
      onHover={closeSubmenu}
      onPress={() => {
        dismissAll();
        settle.run();
      }}
    />
    {snooze.until !== null && <MenuRow
      icon="Undo2"
      label="Wake now"
      accessibilityLabel={wakeChatCount ? `Wake now, ${wakeChatCount}` : "Wake now"}
      trail={wakeChatCount}
      disabled={snooze.pending}
      sheet={isSheet}
      colors={colors}
      onHover={closeSubmenu}
      onPress={() => {
        dismissAll();
        snooze.run(null);
      }}
    />}
    {snooze.available && <View onLayout={event => setSnoozeRowTop(event.nativeEvent.layout.y)}>
      <MenuRow
        icon="AlarmClock"
        label="Snooze…"
        accessibilityLabel={snoozeChatCount ? `Snooze, ${snoozeChatCount}` : "Snooze"}
        trail={snoozeChatCount}
        submenu={!isSheet}
        disabled={snooze.pending}
        sheet={isSheet}
        colors={colors}
        onHover={() => { if (!isSheet) setSnoozeStep("presets"); }}
        onPress={() => setSnoozeStep("presets")}
      />
    </View>}
    <MenuRow
      icon={pin.pinned ? "PinOff" : "Pin"}
      label={(pin.pinned ? "Unpin " : "Pin ") + kind}
      disabled={pin.pending}
      sheet={isSheet}
      colors={colors}
      onHover={closeSubmenu}
      onPress={() => {
        dismissAll();
        pin.run();
      }}
    />
    {divider}
    <Text numberOfLines={1} style={[isSheet ? s.sheetSectionLabel : s.menuSectionLabel, { color: colors.foregroundMuted }]}>
      {scopeLabel}
    </Text>
    <MenuRow
      icon="Pencil"
      label="Rename workspace…"
      disabled={busy}
      sheet={isSheet}
      colors={colors}
      onHover={closeSubmenu}
      onPress={() => openDialog("rename")}
    />
    <MenuRow
      icon="Tags"
      label="Labels…"
      trail={labelCountTrail}
      disabled={busy}
      sheet={isSheet}
      colors={colors}
      onHover={closeSubmenu}
      onPress={() => openDialog("labels")}
    />
    <MenuRow
      icon="Copy"
      label="Copy path"
      disabled={busy}
      sheet={isSheet}
      colors={colors}
      onHover={closeSubmenu}
      onPress={() => void runAction("copy", () => copyText(item.directory), { closeOnSuccess: true })}
    />
    <View style={[isSheet ? s.sheetDivider : s.menuDivider, { backgroundColor: colors.border }]} />
    <MenuRow
      icon="Archive"
      label="Archive workspace…"
      danger
      disabled={busy}
      sheet={isSheet}
      colors={colors}
      onHover={closeSubmenu}
      onPress={() => openDialog("archive")}
    />
    {!!error && <View style={isSheet ? s.sheetErrorWrap : s.menuErrorWrap}>
      <ErrorBanner message={error} colors={colors} />
    </View>}
  </>;

  const snoozeActions = <>
    {snoozePresets(now).map(preset => <MenuRow
      key={preset.label}
      icon={preset.icon}
      label={preset.label}
      accessibilityLabel={`Snooze ${preset.label}, until ${formatWakeTime(preset.until.getTime(), now)}`}
      detail={formatWakeTime(preset.until.getTime(), now)}
      sheet={isSheet}
      colors={colors}
      onPress={() => runSnooze(preset.until)}
    />)}
    {divider}
    <MenuRow icon="CalendarClock" label="Pick date and time…" sheet={isSheet} colors={colors} onPress={openSnoozePicker} />
  </>;

  const snoozeSubtitle = `${workspaceDisplayName} · ${item.projectDisplayName}`;
  const pickPast = pick.getTime() <= now;
  const snoozePicker = <SnoozePicker value={pick} onChange={setPick} now={now} sheet={isSheet} colors={colors} />;
  const snoozeButton = <DialogButton
    label="Snooze"
    accessibilityLabel={`Snooze ${title}`}
    variant="primary"
    compact={compact}
    disabled={pickPast}
    colors={colors}
    onPress={() => runSnooze(pick)}
  />;

  const renderDialog = () => {
    if (activeDialog === "snooze") {
      return <DialogShell
        icon="AlarmClock"
        title="Snooze until"
        subtitle={<Text numberOfLines={1} style={[s.dialogSubtitleText, { color: colors.foregroundMuted }]}>
          {snoozeSubtitle}
        </Text>}
        compact={compact}
        colors={colors}
        onClose={dismissAll}
        footer={<View style={s.footerRow}>
          <DialogButton label="Cancel" variant="secondary" compact={compact} colors={colors} onPress={dismissAll} />
          {snoozeButton}
        </View>}
      >
        {snoozePicker}
      </DialogShell>;
    }

    if (activeDialog === "rename") {
      const canSave = !busy && renameValue.trim().length > 0;
      return <DialogShell
        icon="Pencil"
        title="Rename workspace"
        subtitle={<>
          <ProjectIcon project={item.project} size={13} />
          <Text numberOfLines={1} style={[s.dialogSubtitleText, { color: colors.foregroundMuted }]}>
            {`${item.projectDisplayName} · ${item.name}`}
          </Text>
        </>}
        compact={compact}
        colors={colors}
        onClose={dismissAll}
        footer={<View style={s.footerRow}>
          <DialogButton label="Cancel" variant="secondary" compact={compact} colors={colors} onPress={dismissAll} />
          <DialogButton
            label="Save name"
            accessibilityLabel="Save workspace name"
            variant="primary"
            compact={compact}
            disabled={!canSave}
            loading={pendingAction === "rename"}
            colors={colors}
            onPress={submitRename}
          />
        </View>}
      >
        <View style={s.fieldGroup}>
          <Text style={[s.fieldLabel, { color: colors.foreground }]}>Workspace name</Text>
          <TextInput
            accessibilityLabel="Workspace name"
            value={renameValue}
            onChangeText={setRenameValue}
            autoFocus
            selectTextOnFocus
            returnKeyType="done"
            onFocus={() => setInputFocused(true)}
            onBlur={() => setInputFocused(false)}
            onSubmitEditing={submitRename}
            placeholder="Workspace name"
            placeholderTextColor={colors.foregroundMuted}
            style={[
              s.textInput,
              compact && s.textInputCompact,
              {
                backgroundColor: colors.surface0,
                color: colors.foreground,
                borderColor: inputFocused ? colors.accent : colors.border,
              },
            ]}
          />
        </View>
        {!!error && <ErrorBanner message={error} colors={colors} />}
      </DialogShell>;
    }

    if (activeDialog === "labels") {
      const canAdd = !busy && labelInput.trim().length > 0;
      return <DialogShell
        icon="Tags"
        title="Workspace labels"
        subtitle={<Text numberOfLines={1} style={[s.dialogSubtitleText, { color: colors.foregroundMuted }]}>
          {`${workspaceDisplayName} · ${item.projectDisplayName}`}
        </Text>}
        compact={compact}
        colors={colors}
        onClose={dismissAll}
        footer={<View style={s.footerRow}>
          <DialogButton label="Done" variant="secondary" compact={compact} colors={colors} onPress={dismissAll} />
        </View>}
      >
        {item.labels.length > 0 && <View style={s.fieldGroup}>
          <Text style={[s.fieldLabel, { color: colors.foreground }]}>Assigned</Text>
          <View style={s.chipList}>
            {item.labels.map(label => <LabelChip
              key={label}
              label={label}
              compact={compact}
              disabled={busy}
              colors={colors}
              onRemove={() => void runAction("remove-label", () => paseo.workspaces.ref(workspace).setLabel(label, { assigned: false }))}
            />)}
          </View>
        </View>}

        <View style={s.fieldGroup}>
          <Text style={[s.fieldLabel, { color: colors.foreground }]}>Add label</Text>
          <View style={s.inputRow}>
            <TextInput
              accessibilityLabel="New label"
              placeholder="Label name"
              placeholderTextColor={colors.foregroundMuted}
              value={labelInput}
              onChangeText={setLabelInput}
              autoFocus={!isSheet}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              onFocus={() => setInputFocused(true)}
              onBlur={() => setInputFocused(false)}
              onSubmitEditing={submitAddLabel}
              style={[
                s.textInput,
                s.grow,
                compact && s.textInputCompact,
                {
                  backgroundColor: colors.surface0,
                  color: colors.foreground,
                  borderColor: inputFocused ? colors.accent : colors.border,
                },
              ]}
            />
            <DialogButton
              label="Add"
              accessibilityLabel="Add label"
              variant="primary"
              compact={compact}
              matchInput
              disabled={!canAdd}
              loading={pendingAction === "add-label"}
              colors={colors}
              onPress={submitAddLabel}
            />
          </View>
        </View>

        {labelSuggestions.length > 0 && <View style={s.fieldGroup}>
          <Text style={[s.fieldLabel, { color: colors.foreground }]}>Existing labels</Text>
          <View style={s.chipList}>
            {labelSuggestions.map(label => <SuggestChip
              key={label}
              label={label}
              compact={compact}
              disabled={busy}
              colors={colors}
              onAdd={() => void runAction("suggest-label", () => paseo.workspaces.ref(workspace).setLabel(label, { assigned: true }))}
            />)}
          </View>
        </View>}

        {!!error && <ErrorBanner message={error} colors={colors} />}
      </DialogShell>;
    }

    if (activeDialog === "archive") {
      return <DialogShell
        icon="Archive"
        danger
        title="Archive workspace?"
        compact={compact}
        colors={colors}
        onClose={dismissAll}
        footer={<View style={s.footerRow}>
          <DialogButton label="Cancel" variant="secondary" compact={compact} colors={colors} onPress={dismissAll} />
          <DialogButton
            label="Archive workspace"
            variant="danger"
            compact={compact}
            disabled={busy}
            loading={pendingAction === "archive"}
            colors={colors}
            onPress={() => void runAction("archive", () => paseo.workspaces.ref(workspace).archive(), { closeOnSuccess: true })}
          />
        </View>}
      >
        <View style={[s.impactBox, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
          <View style={s.impactRow}>
            <Text style={[s.impactKey, { color: colors.foregroundMuted }]}>Workspace</Text>
            <Text numberOfLines={1} style={[s.impactValue, { color: colors.foreground }]}>{workspaceDisplayName}</Text>
          </View>
          <View style={s.impactRow}>
            <Text style={[s.impactKey, { color: colors.foregroundMuted }]}>Project</Text>
            <View style={s.impactProjectValue}>
              <ProjectIcon project={item.project} size={13} />
              <Text numberOfLines={1} style={[s.impactValue, { color: colors.foreground }]}>{item.projectDisplayName}</Text>
            </View>
          </View>
          <View style={s.impactRow}>
            <Text style={[s.impactKey, { color: colors.foregroundMuted }]}>Affected chats</Text>
            <Text style={[s.impactValue, { color: colors.statusWarning }]}>{chatCountText}</Text>
          </View>
        </View>
        <Text style={[s.archiveBody, { color: colors.foregroundMuted }]}>
          Removes this workspace and its chats from the sidebar. You can restore it from Paseo&apos;s archived workspaces.
        </Text>
        {!!error && <ErrorBanner message={error} colors={colors} />}
      </DialogShell>;
    }

    return null;
  };

  const backdropStyle = activeDialog !== null
    ? s.dialogBackdrop
    : isSheet
      ? [s.sheetBackdrop, Platform.OS === "android" && s.sheetBackdropAndroid]
      : s.menuBackdrop;

  const dismissLabel = activeDialog !== null
    ? `Close ${activeDialog} dialog`
    : `Close ${kind} menu`;

  return <Modal transparent visible={isOpen} animationType="fade" onRequestClose={dismissAll}>
    <View style={backdropStyle}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={dismissLabel}
        onPress={dismissAll}
        style={s.dismissLayer}
      />
      {activeDialog !== null ? (
        Platform.OS === "web" ? renderDialog() : <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          pointerEvents="box-none"
          style={s.dialogAvoid}
        >
          {renderDialog()}
        </KeyboardAvoidingView>
      ) : isSheet ? <SafeAreaView style={s.sheetSafeArea}>
        <View style={s.sheetStack}>
          <View
            accessibilityViewIsModal
            style={[s.sheetCard, { backgroundColor: colors.surface1, borderColor: colors.border }]}
          >
            <View style={[s.sheetGrabber, { backgroundColor: colors.border }]} />
            <View style={[s.sheetHeader, { borderBottomColor: colors.border }]}>
              <Text numberOfLines={1} style={[s.sheetHeaderTitle, { color: colors.foreground }]}>
                {snoozeStep === "picker" ? "Snooze until" : snoozeStep === "presets" ? `Snooze ${title}` : title}
              </Text>
              <Text numberOfLines={1} style={[s.sheetHeaderSub, { color: colors.foregroundMuted }]}>
                {snoozeStep === "picker"
                  ? snoozeSubtitle
                  : kind === "chat"
                  ? `${item.projectDisplayName} · ${workspaceDisplayName}`
                  : `${item.projectDisplayName} · ${chatCountText}`}
              </Text>
            </View>
            <ScrollView style={s.sheetScroll} bounces={false}>
              {snoozeStep === "picker" ? <View style={s.sheetPicker}>
                {snoozePicker}
                <View style={s.footerRow}>
                  <DialogButton label="Back" variant="secondary" compact={compact} colors={colors}
                    onPress={() => setSnoozeStep("presets")} />
                  {snoozeButton}
                </View>
              </View> : snoozeStep === "presets" ? snoozeActions : menuActions}
            </ScrollView>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel"
            onPress={dismissAll}
            style={({ pressed }) => [
              s.sheetCancel,
              { backgroundColor: pressed ? colors.surface2 : colors.surface1, borderColor: colors.border },
            ]}
          >
            <Text style={[s.sheetCancelText, { color: colors.foreground }]}>Cancel</Text>
          </Pressable>
        </View>
      </SafeAreaView> : <View
        accessibilityViewIsModal
        style={[
          s.menuPopover,
          {
            left: menu.position.left,
            top: menu.position.top,
            backgroundColor: colors.surface1,
            borderColor: colors.border,
          },
        ]}
      >
        {menuActions}
      </View>}
      {!isSheet && activeDialog === null && snoozeStep === "presets" && <View
        accessibilityViewIsModal
        style={[
          s.menuPopover,
          s.submenu,
          {
            // The submenu opens to the right of the menu, or to the left when the window has no space there.
            left: menu.position.left + MENU_WIDTH + SUBMENU_WIDTH <= windowSize.width - 8
              ? menu.position.left + MENU_WIDTH - 4
              : Math.max(8, menu.position.left - SUBMENU_WIDTH + 4),
            // Line up the first preset with the Snooze row. 4 is the menu padding. 220 fits the submenu.
            top: Math.max(8, Math.min(menu.position.top + snoozeRowTop - 4, windowSize.height - 220)),
            backgroundColor: colors.surface1,
            borderColor: colors.border,
          },
        ]}
      >
        {snoozeActions}
      </View>}
    </View>
  </Modal>;
}

const s = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  disabled: { opacity: 0.45 },
  dismissLayer: { ...StyleSheet.absoluteFillObject },

  // Desktop context menu popover
  menuBackdrop: { flex: 1 },
  menuPopover: {
    position: "absolute",
    width: MENU_WIDTH,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    padding: 4,
    shadowColor: "#000",
    shadowOpacity: 0.35,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  menuRow: {
    minHeight: 30,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 6,
  },
  menuIconSlot: { width: 16, height: 16, alignItems: "center", justifyContent: "center" },
  menuRowLabel: { flex: 1, minWidth: 0, fontSize: 13, lineHeight: 18 },
  menuRowDetail: { fontSize: 12, lineHeight: 18, fontVariant: ["tabular-nums"] },
  submenu: { width: SUBMENU_WIDTH },
  menuDivider: { height: StyleSheet.hairlineWidth, marginVertical: 4, marginHorizontal: 4 },
  menuSectionLabel: {
    fontSize: 10,
    lineHeight: 14,
    fontWeight: "600",
    letterSpacing: 0.5,
    textTransform: "uppercase",
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 3,
  },
  menuErrorWrap: { paddingHorizontal: 4, paddingTop: 6, paddingBottom: 2 },
  countPill: {
    height: 18,
    paddingHorizontal: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  countPillText: { fontSize: 10.5, fontWeight: "600", fontVariant: ["tabular-nums"] },

  // Compact / Mobile bottom action sheet
  sheetBackdrop: {
    flex: 1,
    backgroundColor: BACKDROP_COLOR,
    justifyContent: "flex-end",
    padding: 8,
  },
  sheetBackdropAndroid: { paddingBottom: 20 },
  sheetSafeArea: { width: "100%", maxHeight: "88%" },
  sheetStack: { gap: 8, maxHeight: "100%" },
  sheetCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    overflow: "hidden",
    paddingBottom: 6,
    flexShrink: 1,
  },
  sheetGrabber: {
    width: 36,
    height: 4,
    borderRadius: 99,
    alignSelf: "center",
    marginTop: 8,
    marginBottom: 6,
  },
  sheetHeader: {
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  sheetHeaderTitle: { fontSize: 14, fontWeight: "600", lineHeight: 19 },
  sheetHeaderSub: { fontSize: 12, lineHeight: 16 },
  sheetScroll: { flexGrow: 0 },
  sheetRow: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  sheetRowLabel: { flex: 1, minWidth: 0, fontSize: 14.5, lineHeight: 20 },
  sheetRowDetail: { fontSize: 13, lineHeight: 20, fontVariant: ["tabular-nums"] },
  sheetPicker: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8, gap: 12 },
  sheetDivider: { height: StyleSheet.hairlineWidth, marginVertical: 2 },
  sheetSectionLabel: {
    fontSize: 10,
    lineHeight: 14,
    fontWeight: "600",
    letterSpacing: 0.5,
    textTransform: "uppercase",
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 2,
  },
  sheetErrorWrap: { paddingHorizontal: 12, paddingTop: 6, paddingBottom: 4 },
  sheetCancel: {
    minHeight: 44,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  sheetCancelText: { fontSize: 15, fontWeight: "600" },

  // Centered dialog modals
  dialogBackdrop: {
    flex: 1,
    backgroundColor: BACKDROP_COLOR,
    justifyContent: "center",
    alignItems: "center",
    padding: 16,
  },
  dialogAvoid: {
    width: "100%",
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  dialog: {
    width: "100%",
    maxWidth: 376,
    maxHeight: "90%",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    overflow: "hidden",
    shadowColor: "#000",
    shadowOpacity: 0.45,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 12 },
    elevation: 12,
  },
  dialogHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
    paddingTop: 16,
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  dialogHeaderLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  dialogIconBadge: {
    width: 32,
    height: 32,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  dialogTitles: { flex: 1, minWidth: 0, gap: 2 },
  dialogTitle: { fontSize: 15, fontWeight: "600", lineHeight: 20 },
  dialogSubtitleRow: { flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 },
  dialogSubtitleText: { flex: 1, minWidth: 0, fontSize: 12, lineHeight: 16 },
  closeButton: {
    width: 28,
    height: 28,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  closeButtonCompact: { width: 44, height: 44, marginTop: -8, marginRight: -8 },
  dialogBodyScroll: { flexGrow: 0 },
  dialogBody: { paddingHorizontal: 16, paddingTop: 2, paddingBottom: 16, gap: 12 },
  dialogFooter: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
  },

  // Form controls
  fieldGroup: { gap: 6 },
  fieldLabel: { fontSize: 12, fontWeight: "500" },
  textInput: {
    minHeight: 36,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 7,
    borderWidth: 1,
    fontSize: 13,
  },
  textInputCompact: { minHeight: 44, fontSize: 15 },
  inputRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  button: {
    minHeight: 32,
    paddingHorizontal: 13,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  buttonInputHeight: { minHeight: 36 },
  buttonCompact: { minHeight: 44, paddingHorizontal: 16 },
  buttonHover: { opacity: 0.88 },
  buttonText: { fontSize: 12.5, fontWeight: "500" },
  buttonTextCompact: { fontSize: 14 },

  // Labels chips
  chipList: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  labelChip: {
    minHeight: 26,
    paddingLeft: 10,
    paddingRight: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    maxWidth: "100%",
  },
  labelChipCompact: { minHeight: 34, paddingLeft: 12, paddingRight: 4 },
  labelChipText: { fontSize: 12, fontWeight: "500", flexShrink: 1 },
  labelChipTextCompact: { fontSize: 13 },
  chipRemove: {
    width: 20,
    height: 20,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  chipRemoveCompact: { width: 28, height: 28 },
  suggestChip: {
    minHeight: 25,
    paddingHorizontal: 9,
    borderRadius: 999,
    borderWidth: 1,
    borderStyle: "dashed",
    alignItems: "center",
    justifyContent: "center",
    maxWidth: "100%",
  },
  suggestChipCompact: { minHeight: 40, paddingHorizontal: 12 },
  suggestChipSolid: { borderStyle: "solid" },
  suggestChipText: { fontSize: 11.5, fontWeight: "500" },
  suggestChipTextCompact: { fontSize: 13 },

  // Archive impact box & error alert
  impactBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 7,
  },
  impactRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  impactKey: { fontSize: 12 },
  impactValue: { fontSize: 12, fontWeight: "500", flexShrink: 1, textAlign: "right" },
  impactProjectValue: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1 },
  archiveBody: { fontSize: 12, lineHeight: 18 },
  errorBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 7,
    borderWidth: 1,
  },
  errorIcon: { marginTop: 1 },
  errorText: { flex: 1, fontSize: 12, lineHeight: 17 },
});
