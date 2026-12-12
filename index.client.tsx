import * as React from "react";
import { ActivityIndicator, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import {
  getPaseoClient, useAgent, useAgents, useHosts, usePaseo, useProject, useProjects, useWorkspace, useWorkspaces,
  type AgentRef, type PluginClientContext, type PluginHostSummary, type PluginSidebarViewProps, type ProjectRef, type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, ProjectIcon, ProviderIcon, copyText } from "@getpaseo/plugin/client/ui";
import {
  attachContextMenu, attachVerticalResizeHandle, getPopoverPosition, installPopoverStyles,
  loadSectionHeights, saveSectionHeights, type ResizeHandleVisualState, type StoredSectionHeights,
} from "./client/web";

const settledKey = "thread-inbox.settled";
const MIN_SECTION_HEIGHT = 56;
// On compact layouts Paseo floats Search, Settings, More and New workspace over the sidebar's bottom edge,
// over a scrim, and lets the sidebar run under the system navigation area. Its own list reserves
// safe area + 12 gap + 48 control + 48 scrim at its end, but plugin views get no inset and no safe-area
// access, so the panel reserves that room with an estimated safe area: the iOS home indicator, or the
// Android 3-button navigation bar (gesture navigation is shorter). The shelf bars sit 12 above the controls
// instead of clearing the whole scrim; the scrim ignores touches, so they stay tappable.
// TODO: Use a host-provided inset when PluginSidebarViewProps supplies one.
const ESTIMATED_BOTTOM_SAFE_AREA = Platform.select({ ios: 34, android: 48, default: 0 });
const COMPACT_FLOATING_CONTROLS_CLEARANCE = ESTIMATED_BOTTOM_SAFE_AREA + 12 + 48 + 12;
type Props = PluginSidebarViewProps;
type Colors = Props["theme"]["colors"];
type Shelf = "inbox" | "working" | "settled";
type ResizableSection = "working" | "settled";
type Change = (reference: AgentRef, settled: boolean, title: string) => void;

const PERMISSION_RETRY_BASE_MS = 1000;
const PERMISSION_RETRY_MAX_MS = 30000;

type HostClient = ReturnType<typeof getPaseoClient>;
type AgentUpdate = Parameters<Parameters<HostClient["agents"]["subscribe"]>[0]>[0];

function agentPermissionKey(hostId: string, agentId: string) {
  return hostId + "\0" + agentId;
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

// Paseo's daemon tracks tool/command approval prompts in agent.pendingPermissions without setting
// agent.attentionReason to "permission", and PluginAgentSnapshot omits pendingPermissions.
// Observe each online host's active agent list to track per-agent pending permissions live.
function usePendingPermissions(hosts: readonly PluginHostSummary[]): ReadonlySet<string> {
  const [pendingKeys, setPendingKeys] = React.useState<ReadonlySet<string>>(() => new Set());
  const pendingByHostRef = React.useRef(new Map<string, Set<string>>());
  const subscriptionsRef = React.useRef(new Map<string, () => void>());

  const onlineHostIds = React.useMemo(
    () => hosts.filter(host => host.status === "online").map(host => host.serverId).sort(),
    [hosts],
  );
  const onlineHostKey = onlineHostIds.join("\0");

  const publishPending = React.useCallback(() => {
    const next = new Set<string>();
    for (const [hostId, agentIds] of pendingByHostRef.current) {
      for (const agentId of agentIds) next.add(agentPermissionKey(hostId, agentId));
    }
    setPendingKeys(previous => sameStringSet(previous, next) ? previous : next);
  }, []);

  React.useEffect(() => {
    const activeSubs = subscriptionsRef.current;
    const pendingByHost = pendingByHostRef.current;
    const onlineSet = new Set(onlineHostIds);

    let removedPending = false;
    for (const [hostId, stop] of activeSubs) {
      if (onlineSet.has(hostId)) continue;
      stop();
      activeSubs.delete(hostId);
      if (pendingByHost.delete(hostId)) removedPending = true;
    }
    if (removedPending) publishPending();

    for (const hostId of onlineHostIds) {
      if (activeSubs.has(hostId)) continue;
      let cancelled = false;
      let retryAttempt = 0;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let unsubscribe: (() => void) | null = null;
      let subscription: { release(): Promise<void> } | null = null;

      const replaceHostPending = (nextIds: Set<string>) => {
        const previous = pendingByHost.get(hostId);
        if (nextIds.size === 0) {
          if (!previous || previous.size === 0) return;
          pendingByHost.delete(hostId);
        } else {
          if (previous && sameStringSet(previous, nextIds)) return;
          pendingByHost.set(hostId, nextIds);
        }
        publishPending();
      };

      const applyAgentUpdate = (update: AgentUpdate) => {
        const current = pendingByHost.get(hostId);
        if (update.kind === "remove") {
          if (!current?.delete(update.agentId)) return;
          if (current.size === 0) pendingByHost.delete(hostId);
          publishPending();
          return;
        }
        const hasPending = !update.agent.archivedAt && update.agent.pendingPermissions.length > 0;
        if (hasPending) {
          if (current?.has(update.agent.id)) return;
          const next = current ?? new Set<string>();
          next.add(update.agent.id);
          pendingByHost.set(hostId, next);
          publishPending();
        } else if (current?.delete(update.agent.id)) {
          if (current.size === 0) pendingByHost.delete(hostId);
          publishPending();
        }
      };

      const clearCurrent = () => {
        unsubscribe?.();
        unsubscribe = null;
        const currentSub = subscription;
        subscription = null;
        void currentSub?.release().catch(() => {});
      };

      const handleFailure = () => {
        if (cancelled) return;
        clearCurrent();
        if (pendingByHost.delete(hostId)) publishPending();
        if (retryTimer !== null) return;
        const delay = Math.min(PERMISSION_RETRY_MAX_MS, PERMISSION_RETRY_BASE_MS * (2 ** retryAttempt));
        retryAttempt = Math.min(retryAttempt + 1, 5);
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (!cancelled) connect();
        }, delay);
      };

      const connect = () => {
        let client: HostClient;
        try {
          client = getPaseoClient(hostId);
        } catch {
          handleFailure();
          return;
        }
        void client.agents.list({
          subscribe: {},
          scope: "active",
          sort: [{ key: "status_priority", direction: "asc" }],
          page: { limit: 200 },
        }).then(result => {
          if (cancelled) {
            void result.subscription.release().catch(() => {});
            return;
          }
          subscription = result.subscription;
          try {
            unsubscribe = result.subscription.subscribe({
              snapshot: payload => {
                if (cancelled) return;
                retryAttempt = 0;
                const nextIds = new Set<string>();
                for (const entry of payload.entries) {
                  if (!entry.agent.archivedAt && entry.agent.pendingPermissions.length > 0) {
                    nextIds.add(entry.agent.id);
                  }
                }
                replaceHostPending(nextIds);
              },
              update: message => {
                if (cancelled || message.type !== "agent_update") return;
                applyAgentUpdate(message.payload);
              },
              error: () => {
                handleFailure();
              },
            });
          } catch {
            handleFailure();
          }
        }).catch(() => {
          handleFailure();
        });
      };

      connect();

      activeSubs.set(hostId, () => {
        cancelled = true;
        if (retryTimer !== null) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        clearCurrent();
      });
    }
  }, [onlineHostKey, publishPending]);

  React.useEffect(() => () => {
    for (const stop of subscriptionsRef.current.values()) stop();
    subscriptionsRef.current.clear();
    pendingByHostRef.current.clear();
  }, []);

  return pendingKeys;
}

function isWaitingForInput(
  agent: Pick<PluginAgentSnapshot, "status" | "attentionReason" | "requiresAttention">,
  hasPendingPermissions: boolean,
) {
  if (agent.status === "error" || agent.status === "closed") return false;
  if (hasPendingPermissions || agent.attentionReason === "permission") return true;
  return (agent.status === "running" || agent.status === "initializing")
    && agent.requiresAttention
    && agent.attentionReason !== "finished"
    && agent.attentionReason !== "error";
}

// Child states the parent card reports, most urgent first. Follows Paseo's agent state buckets.
const subagentBuckets = [
  { bucket: "needsInput", icon: "CircleAlert", label: "need input" },
  { bucket: "failed", icon: "CircleX", label: "failed" },
  { bucket: "running", icon: "LoaderCircle", label: "running" },
  { bucket: "waiting", icon: "Hourglass", label: "waiting" },
  { bucket: "finished", icon: "CircleCheck", label: "finished" },
] as const;
type SubagentBucket = typeof subagentBuckets[number]["bucket"];
type SubagentSummary = Partial<Record<SubagentBucket, number>>;

function subagentBucket(agent: PluginAgentSnapshot, hasPendingPermissions: boolean): SubagentBucket | "done" {
  if (isWaitingForInput(agent, hasPendingPermissions)) return "needsInput";
  // Count only unread errors so a long-dead child does not flag its parent forever.
  if (agent.requiresAttention && agent.attentionReason === "error") return "failed";
  if (agent.status === "running" || agent.status === "initializing") return "running";
  // A finished turn that left shells or monitors running.
  if (agent.status === "idle" && agent.backgroundWork.count > 0) return "waiting";
  if (agent.requiresAttention && agent.attentionReason === "finished") return "finished";
  return "done";
}

function subagentLabel(summary: SubagentSummary | undefined) {
  const parts = subagentBuckets.flatMap(({ bucket, label }) => summary?.[bucket] ? [summary[bucket] + " " + label] : []);
  return parts.length ? "Subagents: " + parts.join(", ") : null;
}

type DragSnapshot = {
  target: ResizableSection;
  workingShown: boolean;
  settledOpen: boolean;
  startInbox: number;
  startWorking: number;
  startSettled: number;
  settledCappedBelowAuto: boolean;
  initialStored: StoredSectionHeights;
  minEach: number;
};

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function resolveSectionHeights({
  sectionsHeight,
  fixedChromeHeight,
  workingShown,
  settledOpen,
  stored,
}: {
  sectionsHeight: number;
  fixedChromeHeight: number;
  workingShown: boolean;
  settledOpen: boolean;
  stored: StoredSectionHeights;
}) {
  const empty = {
    workingHeight: null as number | null,
    settledHeight: null as number | null,
    workingMaxAuto: null as number | null,
    settledMaxAuto: null as number | null,
    autoCap: null as number | null,
  };
  if (sectionsHeight <= 0) {
    return {
      ...empty,
      workingHeight: workingShown && stored.working !== null ? Math.max(MIN_SECTION_HEIGHT, stored.working) : null,
      settledHeight: settledOpen && stored.settled !== null ? Math.max(MIN_SECTION_HEIGHT, stored.settled) : null,
    };
  }
  const budget = Math.max(0, sectionsHeight - fixedChromeHeight);
  const openCount = 1 + (workingShown ? 1 : 0) + (settledOpen ? 1 : 0);
  const minEach = Math.min(MIN_SECTION_HEIGHT, Math.floor(budget / openCount));
  const autoCap = Math.max(minEach, Math.floor(budget * 0.4));

  if (!workingShown && !settledOpen) return { ...empty, autoCap };

  if (workingShown !== settledOpen) {
    const maxSingle = Math.max(minEach, budget - minEach);
    const storedHeight = workingShown ? stored.working : stored.settled;
    const height = storedHeight !== null ? clamp(storedHeight, minEach, maxSingle) : null;
    const maxAuto = storedHeight === null ? Math.min(autoCap, maxSingle) : null;
    return workingShown
      ? { ...empty, workingHeight: height, workingMaxAuto: maxAuto, autoCap }
      : { ...empty, settledHeight: height, settledMaxAuto: maxAuto, autoCap };
  }

  const maxCombined = Math.max(2 * minEach, budget - minEach);
  if (stored.working !== null && stored.settled !== null) {
    const working = Math.max(minEach, stored.working);
    const settled = Math.max(minEach, stored.settled);
    if (working + settled <= maxCombined) {
      return { ...empty, workingHeight: working, settledHeight: settled, autoCap };
    }
    const extra = maxCombined - 2 * minEach;
    const workingExcess = working - minEach;
    const totalExcess = workingExcess + (settled - minEach);
    const workingHeight = totalExcess > 0
      ? minEach + Math.round((extra * workingExcess) / totalExcess)
      : minEach + Math.floor(extra / 2);
    return { ...empty, workingHeight, settledHeight: maxCombined - workingHeight, autoCap };
  }

  if (stored.working !== null || stored.settled !== null) {
    const maxFixed = Math.max(minEach, budget - 2 * minEach);
    const fixed = clamp(stored.working ?? stored.settled ?? minEach, minEach, maxFixed);
    const otherMaxAuto = Math.min(autoCap, Math.max(minEach, budget - minEach - fixed));
    return stored.working !== null
      ? { ...empty, workingHeight: fixed, settledMaxAuto: otherMaxAuto, autoCap }
      : { ...empty, settledHeight: fixed, workingMaxAuto: otherMaxAuto, autoCap };
  }

  const sharedAutoCap = Math.min(autoCap, Math.max(minEach, Math.floor((budget - minEach) / 2)));
  return { ...empty, workingMaxAuto: sharedAutoCap, settledMaxAuto: sharedAutoCap, autoCap };
}

function computeDragResize(snapshot: DragSnapshot, deltaY: number): StoredSectionHeights {
  const {
    target, workingShown, settledOpen, startInbox, startWorking, startSettled,
    settledCappedBelowAuto, initialStored, minEach,
  } = snapshot;
  const total = startInbox + startWorking + startSettled;

  if (target === "working") {
    if (!settledOpen) {
      const rawWorking = startWorking - deltaY;
      if (initialStored.working === null && rawWorking < minEach) return initialStored;
      const maxWorking = Math.max(minEach, total - minEach);
      return {
        working: Math.round(clamp(rawWorking, minEach, maxWorking)),
        settled: initialStored.settled,
      };
    }

    const anchorSettled = initialStored.settled !== null || (deltaY > 0 && settledCappedBelowAuto);
    const anchoredSettled = anchorSettled ? Math.round(Math.max(minEach, startSettled)) : null;

    if (deltaY <= 0) {
      const rawWorking = startWorking - deltaY;
      if (initialStored.working === null && rawWorking < minEach) {
        return { working: null, settled: anchoredSettled };
      }
      const maxWorking = Math.max(minEach, total - minEach - Math.max(minEach, startSettled));
      return {
        working: Math.round(clamp(rawWorking, minEach, maxWorking)),
        settled: anchoredSettled,
      };
    }

    const workingShrink = Math.min(deltaY, Math.max(0, startWorking - minEach));
    const nextWorking = Math.round(Math.max(minEach, startWorking - workingShrink));
    const overflow = deltaY - workingShrink;
    if (overflow > 0 && startSettled > minEach) {
      const settledShrink = Math.min(overflow, startSettled - minEach);
      return {
        working: nextWorking,
        settled: Math.round(Math.max(minEach, startSettled - settledShrink)),
      };
    }
    return { working: nextWorking, settled: anchoredSettled };
  }

  const rawSettled = startSettled - deltaY;
  if (initialStored.settled === null && rawSettled < minEach) {
    return initialStored;
  }

  if (!workingShown) {
    const maxSettled = Math.max(minEach, total - minEach);
    return {
      working: initialStored.working,
      settled: Math.round(clamp(rawSettled, minEach, maxSettled)),
    };
  }

  const maxSettled = Math.max(minEach, total - 2 * minEach);
  const nextSettled = Math.round(clamp(rawSettled, minEach, maxSettled));

  if (initialStored.working === null) {
    return { working: null, settled: nextSettled };
  }

  const settledDelta = nextSettled - startSettled;
  const maxWorking = Math.max(minEach, total - minEach - nextSettled);
  const nextWorking = Math.round(clamp(startWorking - settledDelta, minEach, maxWorking));
  return { working: nextWorking, settled: nextSettled };
}

function SectionResizeHandle({ label, colors, onStart, onMove, onEnd, onReset, onStep }: {
  label: string;
  colors: Colors;
  onStart: () => void;
  onMove: (deltaY: number) => void;
  onEnd: () => void;
  onReset: () => void;
  onStep: (deltaY: number) => void;
}) {
  const handleRef = React.useRef<View>(null);
  const [visualState, setVisualState] = React.useState<ResizeHandleVisualState>("idle");
  const callbacksRef = React.useRef({ onStart, onMove, onEnd, onReset, onStep });
  callbacksRef.current = { onStart, onMove, onEnd, onReset, onStep };

  React.useEffect(() => attachVerticalResizeHandle(handleRef.current, {
    label,
    onStart: () => callbacksRef.current.onStart(),
    onMove: deltaY => callbacksRef.current.onMove(deltaY),
    onEnd: () => callbacksRef.current.onEnd(),
    onReset: () => callbacksRef.current.onReset(),
    onStep: deltaY => callbacksRef.current.onStep(deltaY),
    onStateChange: setVisualState,
  }), [label]);

  return <View style={s.resizeAnchor}>
    <View ref={handleRef} style={s.resizeHitArea}>
      <View style={[
        s.resizeLine,
        visualState !== "idle" && { backgroundColor: colors.accent, opacity: visualState === "dragging" ? 1 : 0.6 },
      ]} />
    </View>
  </View>;
}

function WorkingTime({ since }: { since: string | null }) {
  const [mounted] = React.useState(Date.now);
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const start = Date.parse(since ?? "");
  const seconds = Math.max(0, Math.floor((now - (Number.isFinite(start) ? start : mounted)) / 1000));
  const duration = seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
  return <View style={s.status}>
    <ActivityIndicator size={13} color="#469fff" />
    <Text style={[s.statusLabel, { color: "#469fff", fontVariant: ["tabular-nums"] }]}>{duration}</Text>
  </View>;
}

function ThreadRow({ reference, shelf, pendingSettled, subagents, hasPendingPermissions, change, view }: {
  reference: AgentRef; shelf: Shelf; pendingSettled: boolean | undefined; subagents: SubagentSummary | undefined;
  hasPendingPermissions: boolean; change: Change; view: Props;
}) {
  const agent = useAgent(reference);
  if (!agent) return null;
  const failed = agent.status === "error" || agent.attentionReason === "error";
  const ownNeedsInput = isWaitingForInput(agent, hasPendingPermissions);
  const done = !ownNeedsInput && agent.status === "idle" && agent.attentionReason === "finished";
  // A subagent alert can show a settled thread outside Settled, so the action follows the stored flag, not the shelf.
  const settledFlag = pendingSettled ?? agent.metadata?.[settledKey] === true;
  return <ThreadCard reference={reference} workspace={agent.workspace} shelf={shelf}
    pending={pendingSettled !== undefined} settledFlag={settledFlag} subagents={subagents}
    change={change} view={view} title={agent.title || "Untitled thread"} provider={agent.provider}
    activity={agent.lastActivityAt} failed={failed} needsInput={ownNeedsInput || !!subagents?.needsInput} done={done}
    attention={agent.requiresAttention && !done && !ownNeedsInput} />;
}

function SubagentPill({ summary, colors }: { summary: SubagentSummary; colors: Colors }) {
  const tones: Record<SubagentBucket, string> = {
    needsInput: colors.statusWarning,
    failed: colors.statusDanger,
    running: "#469fff",
    waiting: colors.foregroundMuted,
    finished: colors.statusSuccess,
  };
  return <View accessibilityRole="image" accessibilityLabel={subagentLabel(summary) ?? undefined}
    style={[s.subagentPill, { borderColor: colors.border }]}>
    <Icon name="Bot" size={12} color={colors.foregroundMuted} />
    {subagentBuckets.map(({ bucket, icon }) => summary[bucket] ? <View key={bucket} style={s.subagentCount}>
      <Icon name={icon} size={11} color={tones[bucket]} />
      <Text style={[s.subagentCountLabel, { color: tones[bucket] }]}>{summary[bucket]}</Text>
    </View> : null)}
  </View>;
}

function ThreadCard({ reference, workspace, shelf, pending, settledFlag, subagents, change, view, title, provider,
  activity, failed, needsInput, done, attention }: {
  reference: AgentRef; workspace: WorkspaceRef; shelf: Shelf; pending: boolean; settledFlag: boolean;
  subagents: SubagentSummary | undefined; change: Change; view: Props;
  title: string; provider: string; activity: string; failed: boolean; needsInput: boolean; done: boolean; attention: boolean;
}) {
  const item = useWorkspace(workspace);
  const hosts = useHosts();
  const [hover, setHover] = React.useState(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [menuPosition, setMenuPosition] = React.useState({ left: 8, top: 8 });
  const cardRef = React.useRef<any>(null);
  const [menuError, setMenuError] = React.useState("");
  const [menuPage, setMenuPage] = React.useState<"main" | "rename" | "labels" | "archive">("main");
  const [editValue, setEditValue] = React.useState("");
  const [menuBusy, setMenuBusy] = React.useState(false);
  const paseo = usePaseo();
  React.useEffect(() => {
    return attachContextMenu(cardRef.current, (position) => {
      setMenuPosition(position);
      setMenuError("");
      setMenuPage("main");
      setMenuOpen(true);
    });
  }, [item]);
  if (!item) return null;
  const { colors } = view.theme;
  const compact = view.layout.compact;
  const selected = view.active.agent?.key === reference.key;
  const working = shelf === "working";
  const settled = shelf === "settled";
  const muted = settled && !selected && !hover;
  const showHost = !settled && (working || done || needsInput);
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(activity)) / 60000));
  const age = !Number.isFinite(minutes) ? "" : minutes < 1 ? "now" : minutes < 60 ? minutes + "m" :
    minutes < 1440 ? Math.floor(minutes / 60) + "h" : Math.floor(minutes / 1440) + "d";
  const status = settled ? "Settled" : failed ? "Failed" : needsInput ? "Needs input" : working ? "Working" : done ? "Done" : attention ? "Needs attention" : age;
  const project = item.projectDisplayName;
  const host = hosts.find(entry => entry.serverId === reference.hostId)?.label ?? item.name;
  const action = settledFlag ? "Restore" : "Settle";
  const subagentText = subagentLabel(subagents);
  // Phones open the menu with a long press. Screen readers get a named action, because iOS reads the action name.
  const openNativeMenu = () => {
    if (Platform.OS === "web") return;
    setMenuError("");
    setMenuPage("main");
    setMenuOpen(true);
  };
  const menuItemStyle = [s.menuItem, compact && s.menuItemCompact];
  return <View ref={cardRef} style={[
    s.card,
    { backgroundColor: selected || hover ? colors.surface2 : "transparent" },
    !settled && needsInput && { borderLeftWidth: 3, borderLeftColor: colors.statusWarning },
  ]}>
    <Pressable accessibilityRole="button" accessibilityLabel={[title, project, provider, status, subagentText].filter(Boolean).join(", ")}
      accessibilityState={{ selected }} onPress={() => view.navigation.openAgent(reference)}
      onLongPress={openNativeMenu}
      accessibilityActions={Platform.OS === "web" ? undefined : [{ name: "Chat actions", label: "Chat actions" }]}
      onAccessibilityAction={event => { if (event.nativeEvent.actionName === "Chat actions") openNativeMenu(); }}
      onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
      style={[s.cardBody, !settled && needsInput && s.cardBodyNeedsInput, settled && s.cardBodySettled,
        compact && (settled ? s.cardBodySettledCompact : s.cardBodyCompact), muted && s.settledMuted]}>
      <View style={[s.line, settled && !compact && s.lineSettled, compact ? s.clearActionCompact : s.clearAction]}>
        <ProjectIcon project={item.project} size={16} />
        <Text numberOfLines={1} style={[s.small, s.grow, { color: colors.foregroundMuted }]}>{project}</Text>
        {settled ? <>
          {subagents && subagentText && <SubagentPill summary={subagents} colors={colors} />}
          <Text style={[s.small, { color: colors.foregroundMuted }]}>{age}</Text>
        </> : <View style={s.context}>
          {showHost ? <Icon name="Server" size={12} color={colors.foregroundMuted} /> :
            item.branch ? <Icon name="GitBranch" size={12} color={colors.foregroundMuted} /> : null}
          <Text numberOfLines={1} style={[s.small, s.shrink, { color: colors.foregroundMuted }]}>
            {showHost ? host : item.branch || item.name}
          </Text>
        </View>}
      </View>
      <Text numberOfLines={1} style={[settled ? s.settledTitle : s.title, compact && s.clearActionCompact,
        { color: colors.foreground, fontWeight: selected || (!settled && (done || needsInput)) ? "600" : "400" }]}>{title}</Text>
      {!settled && <View style={[s.line, { minHeight: 18 }]}>
        {failed ? <View style={s.status}>
            <Icon name="CircleX" size={14} color={colors.statusDanger} />
            <Text style={[s.statusLabel, { color: colors.statusDanger }]}>Failed</Text>
          </View> :
          needsInput ? <View style={s.status}>
            <Icon name="CircleAlert" size={14} color={colors.statusWarning} />
            <Text style={[s.statusLabel, { color: colors.statusWarning }]}>Needs input</Text>
          </View> :
          working ? <WorkingTime since={item.status === "running" ? item.statusEnteredAt : null} /> :
          done ? <View style={s.status}>
            <Icon name="CircleCheck" size={14} color={colors.statusSuccess} />
            <Text style={[s.statusLabel, { color: colors.statusSuccess }]}>Done</Text>
          </View> :
          attention ? <Icon name="CircleDot" size={12} color={colors.accent} /> :
          <Text style={[s.small, { color: colors.foregroundMuted }]}>{age}</Text>}
        {subagents && subagentText && <SubagentPill summary={subagents} colors={colors} />}
        <View style={s.grow} />
        <View accessibilityRole="image" accessibilityLabel={provider}>
          <ProviderIcon provider={provider} hostId={reference.hostId} size={15} color={colors.foregroundMuted} />
        </View>
      </View>}
    </Pressable>
    <Modal transparent visible={menuOpen} animationType="fade" onRequestClose={() => setMenuOpen(false)}>
      <View style={s.menuBackdrop}>
        <Pressable accessibilityRole="button" accessibilityLabel="Close chat menu" onPress={() => setMenuOpen(false)} style={s.menuDismiss} />
        <View accessibilityViewIsModal style={[s.menu, Platform.OS === "web" ? { position: "absolute", left: menuPosition.left, top: menuPosition.top } : null, { backgroundColor: colors.surface2, borderColor: colors.border }]}>
          {menuPage === "main" && <>
            <Pressable accessibilityRole="button" style={menuItemStyle} disabled={pending}
              onPress={() => { setMenuOpen(false); change(reference, !settledFlag, title); }}>
              <Text style={{ color: colors.foreground }}>{settledFlag ? "Restore thread" : "Settle thread"}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={menuItemStyle} disabled={menuBusy} onPress={async () => {
              setMenuBusy(true); setMenuError("");
              try { await copyText(item.directory); setMenuOpen(false); }
              catch (cause) { setMenuError(cause instanceof Error ? cause.message : String(cause)); }
              finally { setMenuBusy(false); }
            }}><Text style={{ color: colors.foreground }}>Copy path</Text></Pressable>
            <Pressable accessibilityRole="button" style={menuItemStyle} onPress={() => {
              setEditValue(item.title ?? item.name); setMenuError(""); setMenuPage("rename");
            }}><Text style={{ color: colors.foreground }}>Rename workspace</Text></Pressable>
            <Pressable accessibilityRole="button" style={menuItemStyle} disabled={menuBusy} onPress={async () => {
              setMenuBusy(true); setMenuError("");
              try { await paseo.workspaces.ref(workspace).setPinned(!item.pinnedAt); setMenuOpen(false); }
              catch (cause) { setMenuError(cause instanceof Error ? cause.message : String(cause)); }
              finally { setMenuBusy(false); }
            }}><Text style={{ color: colors.foreground }}>{item.pinnedAt ? "Unpin workspace" : "Pin workspace"}</Text></Pressable>
            <Pressable accessibilityRole="button" style={menuItemStyle} onPress={() => {
              setEditValue(""); setMenuError(""); setMenuPage("labels");
            }}><Text style={{ color: colors.foreground }}>Labels</Text></Pressable>
            <Pressable accessibilityRole="button" style={menuItemStyle} onPress={() => {
              setMenuError(""); setMenuPage("archive");
            }}><Text style={{ color: colors.foreground }}>Archive workspace</Text></Pressable>
          </>}
          {menuPage === "rename" && <>
            <Text style={[s.message, { color: colors.foregroundMuted }]}>Workspace name</Text>
            <TextInput accessibilityLabel="Workspace name" value={editValue} onChangeText={setEditValue}
              autoFocus style={[s.menuInput, compact && s.menuInputCompact, { color: colors.foreground, borderColor: colors.border }]} />
            <Pressable accessibilityRole="button" accessibilityLabel="Save workspace name" style={menuItemStyle}
              disabled={menuBusy || !editValue.trim()} onPress={async () => {
                setMenuBusy(true); setMenuError("");
                try { await paseo.workspaces.ref(workspace).setTitle(editValue.trim()); setMenuOpen(false); }
                catch (cause) { setMenuError(cause instanceof Error ? cause.message : String(cause)); }
                finally { setMenuBusy(false); }
              }}><Text style={{ color: colors.foreground }}>Save</Text></Pressable>
          </>}
          {menuPage === "labels" && <>
            <Text style={[s.message, { color: colors.foregroundMuted }]}>Current workspace labels</Text>
            {item.labels.map(label => <Pressable key={label} accessibilityRole="button" style={menuItemStyle}
              disabled={menuBusy} onPress={async () => {
                setMenuBusy(true); setMenuError("");
                try { await paseo.workspaces.ref(workspace).setLabel(label, { assigned: false }); }
                catch (cause) { setMenuError(cause instanceof Error ? cause.message : String(cause)); }
                finally { setMenuBusy(false); }
              }}><Text style={{ color: colors.foreground }}>Remove {label}</Text></Pressable>)}
            <TextInput accessibilityLabel="New label" placeholder="Add label" placeholderTextColor={colors.foregroundMuted}
              value={editValue} onChangeText={setEditValue} style={[s.menuInput, compact && s.menuInputCompact, { color: colors.foreground, borderColor: colors.border }]} />
            <Pressable accessibilityRole="button" style={menuItemStyle} disabled={menuBusy || !editValue.trim()} onPress={async () => {
              setMenuBusy(true); setMenuError("");
              try { await paseo.workspaces.ref(workspace).setLabel(editValue.trim(), { assigned: true }); setEditValue(""); }
              catch (cause) { setMenuError(cause instanceof Error ? cause.message : String(cause)); }
              finally { setMenuBusy(false); }
            }}><Text style={{ color: colors.foreground }}>Add label</Text></Pressable>
          </>}
          {menuPage === "archive" && <>
            <Text style={[s.message, { color: colors.foreground }]}>Archive this workspace and its chats?</Text>
            <Pressable accessibilityRole="button" style={menuItemStyle} disabled={menuBusy} onPress={async () => {
              setMenuBusy(true); setMenuError("");
              try { await paseo.workspaces.ref(workspace).archive(); setMenuOpen(false); }
              catch (cause) { setMenuError(cause instanceof Error ? cause.message : String(cause)); }
              finally { setMenuBusy(false); }
            }}><Text style={{ color: colors.statusDanger }}>Archive workspace</Text></Pressable>
          </>}
          {!!menuError && <Text accessibilityRole="alert" style={[s.message, { color: colors.statusDanger }]}>{menuError}</Text>}
          <Pressable accessibilityRole="button" style={menuItemStyle} onPress={() => setMenuOpen(false)}>
            <Text style={{ color: colors.foregroundMuted }}>Cancel</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
    <Pressable accessibilityRole="button" accessibilityLabel={action + " " + title}
      onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
      disabled={pending} onPress={() => change(reference, !settledFlag, title)}
      style={[s.action, settled && s.actionSettled, compact && s.actionCompact, muted && s.settledMuted, pending && { opacity: 0.45 }]}>
      <Icon name={settledFlag ? "Undo2" : "Check"} size={14} color={colors.foregroundMuted} />
    </Pressable>
  </View>;
}

function PopoverOption({ icon, label, selected, compact, colors, onPress }: {
  icon: React.ReactNode; label: string; selected: boolean; compact: boolean; colors: Colors; onPress: () => void;
}) {
  const [hover, setHover] = React.useState(false);
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected }}
    onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
    onPress={onPress} style={[s.popoverRow, compact && s.popoverRowCompact, (selected || hover) && { backgroundColor: colors.surface2 }]}>
    {icon}
    <Text numberOfLines={1} style={[s.projectLabel, { color: colors.foreground }]}>{label}</Text>
    {selected && <Icon name="Check" size={13} color={colors.foreground} />}
  </Pressable>;
}

function ProjectChoice({ project, selected, compact, colors, pick }: {
  project: ProjectRef; selected: boolean; compact: boolean; colors: Colors; pick: (name: string) => void;
}) {
  const item = useProject(project);
  if (!item) return null;
  return <PopoverOption icon={<ProjectIcon project={project} size={16} />} label={item.displayName}
    selected={selected} compact={compact} colors={colors}
    onPress={() => pick(item.displayName)} />;
}

function ShelfButton({ label, count, open, toggle, view }: {
  label: string; count: number; open: boolean; toggle: () => void; view: Props;
}) {
  const { colors } = view.theme;
  return <Pressable accessibilityRole="button" accessibilityLabel={label + ", " + count}
    accessibilityState={{ expanded: open }} onPress={toggle}
    style={[s.toggle, { minHeight: view.layout.compact ? 44 : 36, borderColor: colors.border }]}>
    <Text style={[s.label, s.grow, { color: colors.foregroundMuted }]}>{label}</Text>
    <Text style={[s.label, { color: colors.foregroundMuted }]}>{count}</Text>
    <Icon name={open ? "ChevronDown" : "ChevronRight"} size={12} color={colors.foregroundMuted} />
  </Pressable>;
}

function Inbox(view: Props) {
  const { colors } = view.theme;
  React.useEffect(installPopoverStyles, []);
  const paseo = usePaseo();
  const hosts = useHosts();
  const pendingPermissions = usePendingPermissions(hosts);
  const hasPendingPermissions = (hostId: string, agentId: string) =>
    pendingPermissions.has(agentPermissionKey(hostId, agentId));
  const [scope, setScope] = React.useState<{ key: string; name: string } | null>(null);
  const [picker, setPicker] = React.useState(false);
  const [filterHover, setFilterHover] = React.useState(false);
  const [popoverPosition, setPopoverPosition] = React.useState<{ left: number; top: number } | null>(null);
  const filterRef = React.useRef<any>(null);
  const [projectSearch, setProjectSearch] = React.useState("");
  const [workingOpen, setWorkingOpen] = React.useState(true);
  const [settledOpen, setSettledOpen] = React.useState(false);
  const [sectionHeights, setSectionHeights] = React.useState<StoredSectionHeights>(loadSectionHeights);
  const [sectionsHeight, setSectionsHeight] = React.useState(0);
  const [errorHeight, setErrorHeight] = React.useState(0);
  const measuredHeightsRef = React.useRef({ inbox: 0, working: 0, settled: 0 });
  const dragRef = React.useRef<{ snapshot: DragSnapshot; latest: StoredSectionHeights | null } | null>(null);
  const [error, setError] = React.useState("");
  const [pending, setPending] = React.useState<ReadonlyMap<string, boolean>>(new Map());
  const locks = React.useRef(new Set<string>());
  const projects = useProjects({ orderBy: "displayName" });
  const showProjectSearch = projects.length > 5;
  const projectQuery = showProjectSearch ? projectSearch.trim().toLowerCase() : "";
  const matchingProjects = useProjects({
    orderBy: "displayName", where: project => project.displayName.toLowerCase().includes(projectQuery),
  });
  const selectedProject = projects.find(project => project.key === scope?.key);
  const pinnedWorkspaces = useWorkspaces({ where: item => item.pinnedAt !== null });
  const pinnedKeys = React.useMemo(() => new Set(pinnedWorkspaces.map(item => item.key)), [pinnedWorkspaces]);
  // Exclude background workspaces so their threads stay hidden from every shelf.
  const workspaceGroups = useWorkspaces({ where: item => !item.background, groupBy: item => item.project.key });
  const projectByWorkspace = React.useMemo(() => {
    const lookup = new Map<string, string>();
    for (const group of workspaceGroups) {
      for (const workspace of group.items) lookup.set(workspace.key, group.key);
    }
    return lookup;
  }, [workspaceGroups]);
  // Index non-background agents in visible workspaces so we only hide children whose parent is visible alongside them.
  const visibleAgentGroups = useAgents({
    where: agent => !agent.background && projectByWorkspace.has(agent.workspace.key),
    groupBy: agent => agent.workspace.key,
  });
  const workspaceByAgent = React.useMemo(() => {
    const lookup = new Map<string, string>();
    for (const group of visibleAgentGroups) {
      for (const agent of group.items) lookup.set(agent.key, group.key);
    }
    return lookup;
  }, [visibleAgentGroups]);
  // Subagents whose parent is visible in the same workspace stay off the shelves and report on the parent card.
  // Cross-workspace and orphaned children stay top-level so they remain reachable.
  const hiddenParentKey = (agent: PluginAgentSnapshot) =>
    !agent.background && agent.parentAgent && workspaceByAgent.get(agent.parentAgent.key) === agent.workspace.key
      ? agent.parentAgent.key : null;
  // useAgents returns refs, so the group key carries each child's parent and state.
  const subagentGroups = useAgents({
    where: agent => hiddenParentKey(agent) !== null,
    groupBy: agent => hiddenParentKey(agent) + "\u0000" + subagentBucket(agent, hasPendingPermissions(agent.hostId, agent.id)),
  });
  // Roll each child up to its top visible ancestor so grandchildren report on the visible row.
  const subagentSummaries = React.useMemo(() => {
    const parentOf = new Map<string, string>();
    const bucketOf = new Map<string, SubagentBucket>();
    for (const group of subagentGroups) {
      const [parentKey, bucketText] = group.key.split("\u0000");
      const bucket = subagentBuckets.find(entry => entry.bucket === bucketText)?.bucket;
      for (const child of group.items) {
        parentOf.set(child.key, parentKey);
        if (bucket) bucketOf.set(child.key, bucket);
      }
    }
    const summaries = new Map<string, SubagentSummary>();
    for (const [childKey, bucket] of bucketOf) {
      // The seen set stops the walk if parent links ever form a loop.
      const seen = new Set<string>();
      let root = childKey;
      let parent = parentOf.get(root);
      while (parent !== undefined && !seen.has(parent)) {
        seen.add(root);
        root = parent;
        parent = parentOf.get(root);
      }
      const summary = summaries.get(root) ?? {};
      summary[bucket] = (summary[bucket] ?? 0) + 1;
      summaries.set(root, summary);
    }
    return summaries;
  }, [subagentGroups]);
  const isSettled = (key: string, stored: unknown) => pending.get(key) ?? (stored === true);
  // A child that needs input or has an unread error keeps its parent out of the collapsed Settled shelf.
  // The stored settle flag does not change.
  const subagentAlert = (key: string) => {
    const summary = subagentSummaries.get(key);
    return !!summary?.needsInput || !!summary?.failed;
  };
  const onSettledShelf = (agent: PluginAgentSnapshot) =>
    isSettled(agent.ref.key, agent.metadata?.[settledKey]) && !subagentAlert(agent.ref.key);
  const needsInput = (agent: PluginAgentSnapshot) =>
    isWaitingForInput(agent, hasPendingPermissions(agent.hostId, agent.id))
      || !!subagentSummaries.get(agent.ref.key)?.needsInput;
  const shelves = useAgents({
    where: agent => {
      // Hide background helper agents from all top-level shelves.
      if (agent.background) return false;
      // Check workspace visibility so threads in background workspaces stay hidden from every shelf.
      const projectKey = projectByWorkspace.get(agent.workspace.key);
      if (projectKey === undefined) return false;
      if (hiddenParentKey(agent) !== null) return false;
      // Scope Inbox, Working, and Settled to the selected project.
      return !selectedProject || projectKey === selectedProject.key;
    },
    orderBy: (left, right) => {
      // Compare settled and active threads separately so each shelf can use its own order.
      const leftSettled = onSettledShelf(left);
      const rightSettled = onSettledShelf(right);
      if (leftSettled !== rightSettled) return Number(leftSettled) - Number(rightSettled);
      // Order settled threads by recent activity and ignore workspace pins.
      if (leftSettled) {
        return right.lastActivityAt.localeCompare(left.lastActivityAt)
          || right.createdAt.localeCompare(left.createdAt);
      }
      const inputOrder = Number(needsInput(right)) - Number(needsInput(left));
      if (inputOrder) return inputOrder;
      const pinOrder = Number(pinnedKeys.has(right.workspace.key)) - Number(pinnedKeys.has(left.workspace.key));
      return pinOrder || right.createdAt.localeCompare(left.createdAt);
    },
    groupBy: agent => {
      if (onSettledShelf(agent)) return "settled";
      // The most urgent state across the thread and its subagents decides the shelf.
      if (isWaitingForInput(agent, hasPendingPermissions(agent.hostId, agent.id))
        || agent.status === "error" || agent.attentionReason === "error"
        || subagentAlert(agent.ref.key)) return "inbox";
      if (agent.status === "running" || agent.status === "initializing") return "working";
      if (subagentSummaries.get(agent.ref.key)?.running) return "working";
      return "inbox";
    },
  });

  function closePicker() {
    setPicker(false);
    setFilterHover(false);
    setProjectSearch("");
  }

  function togglePicker() {
    if (picker) {
      closePicker();
      return;
    }
    setFilterHover(false);
    setPopoverPosition(getPopoverPosition(filterRef.current, 236, 340));
    setPicker(true);
  }

  const change: Change = async (agent, settled, title) => {
    if (locks.current.has(agent.key)) return;
    locks.current.add(agent.key);
    setPending(previous => new Map(previous).set(agent.key, settled));
    setError("");
    try {
      await paseo.agents.ref(agent).setMetadata({ [settledKey]: settled || null });
    } catch (cause) {
      setError("Could not " + (settled ? "settle " : "restore ") + title + ". " +
        (cause instanceof Error ? cause.message : String(cause)));
    } finally {
      locks.current.delete(agent.key);
      setPending(previous => {
        const next = new Map(previous);
        next.delete(agent.key);
        return next;
      });
    }
  };

  const workingCount = shelves.find(group => group.key === "working")?.items.length ?? 0;
  const workingShown = workingCount > 0 && workingOpen;
  const resizable = Platform.OS === "web" && !view.layout.compact;
  const toggleHeight = view.layout.compact ? 44 : 36;
  const fixedChromeHeight = (workingCount > 0 ? toggleHeight : 0) + toggleHeight + (error ? errorHeight : 0);
  const resolvedHeights = resizable
    ? resolveSectionHeights({
        sectionsHeight,
        fixedChromeHeight,
        workingShown,
        settledOpen,
        stored: sectionHeights,
      })
    : { workingHeight: null, settledHeight: null, workingMaxAuto: null, settledMaxAuto: null, autoCap: null };

  React.useEffect(() => {
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.snapshot.workingShown === workingShown && drag.snapshot.settledOpen === settledOpen) return;
    dragRef.current = null;
    if (drag.latest) saveSectionHeights(drag.latest);
  }, [workingShown, settledOpen]);

  const captureDragSnapshot = (target: ResizableSection): DragSnapshot | null => {
    const { inbox: startInbox, working, settled } = measuredHeightsRef.current;
    const startWorking = workingShown ? working : 0;
    const startSettled = settledOpen ? settled : 0;
    const openCount = 1 + (workingShown ? 1 : 0) + (settledOpen ? 1 : 0);
    const total = startInbox + startWorking + startSettled;
    if (total <= 0) return null;
    const settledCappedBelowAuto = settledOpen
      && sectionHeights.settled === null
      && resolvedHeights.settledMaxAuto !== null
      && resolvedHeights.autoCap !== null
      && resolvedHeights.settledMaxAuto < resolvedHeights.autoCap
      && startSettled >= resolvedHeights.settledMaxAuto - 1;
    return {
      target,
      workingShown,
      settledOpen,
      startInbox,
      startWorking,
      startSettled,
      settledCappedBelowAuto,
      initialStored: sectionHeights,
      minEach: Math.min(MIN_SECTION_HEIGHT, Math.floor(total / openCount)),
    };
  };

  const beginResize = (target: ResizableSection) => {
    const snapshot = captureDragSnapshot(target);
    dragRef.current = snapshot ? { snapshot, latest: null } : null;
  };

  const updateResize = (deltaY: number) => {
    const drag = dragRef.current;
    if (!drag) return;
    const next = computeDragResize(drag.snapshot, deltaY);
    drag.latest = next;
    setSectionHeights(next);
  };

  const finishResize = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag?.latest) saveSectionHeights(drag.latest);
  };

  const commitHeights = (next: StoredSectionHeights) => {
    setSectionHeights(next);
    saveSectionHeights(next);
  };

  const resetSection = (target: ResizableSection) => {
    commitHeights({ ...sectionHeights, [target]: null });
  };

  const stepResize = (target: ResizableSection, deltaY: number) => {
    const snapshot = captureDragSnapshot(target);
    if (snapshot) commitHeights(computeDragResize(snapshot, deltaY));
  };

  const drawerStyle = (height: number | null, maxAuto: number | null) =>
    height !== null ? [s.drawerFixed, { height }]
      : maxAuto !== null ? [s.drawerAuto, { maxHeight: maxAuto }]
      : s.drawer;
  const renderHandle = (target: ResizableSection, label: string) => (
    <SectionResizeHandle
      label={label}
      colors={colors}
      onStart={() => beginResize(target)}
      onMove={updateResize}
      onEnd={finishResize}
      onReset={() => resetSection(target)}
      onStep={deltaY => stepResize(target, deltaY)}
    />
  );
  const settledCount = shelves.find(group => group.key === "settled")?.items.length ?? 0;
  const rows = (shelf: Shelf) => shelves.find(group => group.key === shelf)?.items.map(reference =>
    <ThreadRow key={reference.key} reference={reference} shelf={shelf} pendingSettled={pending.get(reference.key)}
      subagents={subagentSummaries.get(reference.key)}
      hasPendingPermissions={hasPendingPermissions(reference.hostId, reference.id)} change={change} view={view} />);

  return <View testID="thread-inbox-layout"
    style={[s.panel, view.layout.compact && { paddingBottom: COMPACT_FLOATING_CONTROLS_CLEARANCE }]}>
    <View style={[s.sectionHeader, { minHeight: view.layout.compact ? 40 : 32 }]}>
      <Text style={[s.label, s.grow, { color: colors.foregroundMuted }]}>Inbox</Text>
      {selectedProject && scope ? <View ref={filterRef} style={[s.filterChip, { backgroundColor: colors.surface2, borderColor: colors.border }]}>
        <Pressable accessibilityRole="button"
          accessibilityLabel={"Filter by project, " + scope.name}
          accessibilityState={{ expanded: picker }} onPress={togglePicker} hitSlop={{ top: 5, bottom: 5 }}
          style={[s.filterChipTrigger, view.layout.compact && s.filterChipTriggerCompact]}>
          <Icon name="ListFilter" size={12} color={colors.foregroundMuted} />
          <Text numberOfLines={1} style={[s.filterChipLabel, { color: colors.foreground }]}>{scope.name}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="Clear project filter" hitSlop={5}
          onPress={() => { setScope(null); closePicker(); }}
          style={[s.filterChipClear, view.layout.compact && s.filterChipClearCompact]}>
          <Icon name="X" size={12} color={colors.foregroundMuted} />
        </Pressable>
      </View> : <Pressable ref={filterRef} accessibilityRole="button" accessibilityLabel="Filter by project"
        accessibilityState={{ expanded: picker }} hitSlop={4}
        onHoverIn={() => setFilterHover(true)} onHoverOut={() => setFilterHover(false)}
        onPress={togglePicker}
        style={[
          s.filterIconButton,
          view.layout.compact && s.filterIconButtonCompact,
          (filterHover || picker) && { backgroundColor: colors.surface2 },
        ]}>
        <Icon name="ListFilter" size={14} color={picker || filterHover ? colors.foreground : colors.foregroundMuted} />
      </Pressable>}
    </View>
    <Modal transparent visible={picker} animationType="fade" onRequestClose={closePicker}>
      <View style={s.menuBackdrop}>
        <Pressable accessibilityRole="button" accessibilityLabel="Close project filter" onPress={closePicker} style={s.menuDismiss} />
        <View testID="thread-inbox-project-popover" accessibilityViewIsModal style={[
          s.popover,
          Platform.OS === "web" && popoverPosition
            ? { position: "absolute", left: popoverPosition.left, top: popoverPosition.top }
            : null,
          { backgroundColor: colors.surface1, borderColor: colors.border },
        ]}>
          {showProjectSearch && <View style={[s.popoverSearch, { borderBottomColor: colors.border }]}>
            <Icon name="Search" size={13} color={colors.foregroundMuted} />
            <TextInput autoFocus accessibilityLabel="Filter projects" placeholder="Filter projects..."
              value={projectSearch} onChangeText={setProjectSearch} placeholderTextColor={colors.foregroundMuted}
              autoCorrect={false} autoCapitalize="none"
              style={[s.popoverSearchInput, view.layout.compact && s.popoverSearchInputCompact, { color: colors.foreground }]} />
            {projectSearch !== "" && <Pressable accessibilityRole="button" accessibilityLabel="Clear project search" hitSlop={5}
              onPress={() => setProjectSearch("")} style={[s.filterChipClear, view.layout.compact && s.filterChipClearCompact]}>
              <Icon name="X" size={12} color={colors.foregroundMuted} />
            </Pressable>}
          </View>}
          <ScrollView style={s.popoverList} contentContainerStyle={s.popoverListContent} keyboardShouldPersistTaps="handled">
            {(!projectQuery || "all projects".includes(projectQuery)) && <PopoverOption
              icon={<Icon name="Folder" size={16} color={colors.foregroundMuted} />} label="All projects"
              selected={!selectedProject} compact={view.layout.compact} colors={colors} onPress={() => { setScope(null); closePicker(); }} />}
            {matchingProjects.map(project => <ProjectChoice key={project.key} project={project} compact={view.layout.compact} colors={colors}
              selected={selectedProject?.key === project.key} pick={name => { setScope({ key: project.key, name }); closePicker(); }} />)}
            {matchingProjects.length === 0 && projectQuery !== "" && !"all projects".includes(projectQuery) &&
              <Text style={[s.message, { color: colors.foregroundMuted }]}>No matching projects</Text>}
            {projects.length === 0 && <Text style={[s.message, { color: colors.foregroundMuted }]}>No projects yet</Text>}
          </ScrollView>
        </View>
      </View>
    </Modal>
    <View style={s.sections} onLayout={event => setSectionsHeight(event.nativeEvent.layout.height)}>
      <ScrollView
        // On short compact screens the drawers shrink before the Inbox list drops below one row.
        style={[s.inboxScroll, view.layout.compact && { minHeight: MIN_SECTION_HEIGHT }]}
        contentContainerStyle={s.list}
        keyboardShouldPersistTaps="handled"
        onLayout={event => { measuredHeightsRef.current.inbox = event.nativeEvent.layout.height; }}
      >
        {rows("inbox")}
      </ScrollView>
      {!!error && <Text accessibilityRole="alert" accessibilityLiveRegion="polite"
        onLayout={event => setErrorHeight(event.nativeEvent.layout.height)}
        style={[s.message, { color: colors.statusDanger }]}>{error}</Text>}
      {workingCount > 0 && <>
        {resizable && workingOpen && renderHandle("working", "Resize Working section")}
        <ShelfButton label="Working" count={workingCount} open={workingOpen} toggle={() => setWorkingOpen(open => !open)} view={view} />
        {workingOpen && <ScrollView
          style={drawerStyle(resolvedHeights.workingHeight, resolvedHeights.workingMaxAuto)}
          contentContainerStyle={s.list}
          onLayout={event => { measuredHeightsRef.current.working = event.nativeEvent.layout.height; }}
        >{rows("working")}</ScrollView>}
      </>}
      {resizable && settledOpen && renderHandle("settled", "Resize Settled section")}
      <ShelfButton label="Settled" count={settledCount} open={settledOpen} toggle={() => setSettledOpen(open => !open)} view={view} />
      {settledOpen && <ScrollView
        style={drawerStyle(resolvedHeights.settledHeight, resolvedHeights.settledMaxAuto)}
        contentContainerStyle={s.list}
        keyboardShouldPersistTaps="handled"
        onLayout={event => { measuredHeightsRef.current.settled = event.nativeEvent.layout.height; }}
      >
        {rows("settled")}
        {settledCount === 0 && <Text style={[s.message, { color: colors.foregroundMuted }]}>
          {selectedProject ? "No settled chats in this project" : "No settled chats yet"}
        </Text>}
      </ScrollView>}
    </View>
  </View>;
}

const s = StyleSheet.create({
  panel: { flex: 1, minHeight: 0 },
  menuBackdrop: { flex: 1, justifyContent: "center", padding: 8 },
  menuDismiss: { ...StyleSheet.absoluteFillObject },
  menu: { width: 216, alignSelf: "center", borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingVertical: 6 },
  menuHeading: { paddingHorizontal: 16, paddingVertical: 8, fontSize: 12 },
  menuItem: { minHeight: 32, justifyContent: "center", paddingHorizontal: 16 },
  menuItemCompact: { minHeight: 44 },
  menuInput: { minHeight: 38, marginHorizontal: 16, paddingHorizontal: 8, borderWidth: 1, borderRadius: 6 },
  menuInputCompact: { minHeight: 44 },
  grow: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1, minWidth: 0 },
  sectionHeader: { flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 14, paddingRight: 10 },
  filterIconButton: { width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" },
  filterIconButtonCompact: { width: 36, height: 36 },
  filterChip: { flexDirection: "row", alignItems: "center", borderRadius: 6, borderWidth: StyleSheet.hairlineWidth, maxWidth: 168 },
  filterChipTrigger: { flexDirection: "row", alignItems: "center", gap: 5, paddingLeft: 7, paddingRight: 4, minHeight: 24, maxWidth: 144 },
  filterChipTriggerCompact: { minHeight: 34 },
  filterChipLabel: { flexShrink: 1, fontSize: 12, fontWeight: "500" },
  filterChipClear: { width: 22, height: 24, alignItems: "center", justifyContent: "center" },
  filterChipClearCompact: { width: 32, height: 34 },
  popover: { width: 236, maxHeight: 340, alignSelf: "center", borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, overflow: "hidden",
    shadowColor: "#000", shadowOpacity: 0.35, shadowRadius: 16, shadowOffset: { width: 0, height: 6 } },
  popoverSearch: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  popoverSearchInput: { flex: 1, minWidth: 0, minHeight: 34, fontSize: 13, paddingVertical: 6 },
  popoverSearchInputCompact: { minHeight: 44 },
  popoverList: { maxHeight: 296 },
  popoverListContent: { padding: 4 },
  popoverRow: { minHeight: 30, flexDirection: "row", gap: 8, alignItems: "center", paddingHorizontal: 8, borderRadius: 6 },
  popoverRowCompact: { minHeight: 44 },
  projectLabel: { flex: 1, fontSize: 13, fontWeight: "500" },
  list: { paddingHorizontal: 6, paddingVertical: 4 },
  card: { marginVertical: 1, borderRadius: 6 },
  cardBody: { paddingHorizontal: 8, paddingVertical: 8 },
  // Keep content on the same column when the 3px needs-input border is present.
  cardBodyNeedsInput: { paddingLeft: 5 },
  cardBodySettled: { paddingVertical: 5 },
  // On compact layouts the first line is centered on the 44pt settle button: 12 padding + 20 line = center at 22.
  cardBodyCompact: { paddingTop: 12, paddingBottom: 10 },
  cardBodySettledCompact: { paddingTop: 12, paddingBottom: 8 },
  settledMuted: { opacity: 0.7 },
  line: { flexDirection: "row", alignItems: "center", minHeight: 20, gap: 6 },
  lineSettled: { minHeight: 18 },
  status: { flexDirection: "row", alignItems: "center", gap: 4 },
  // Host or branch: keeps its natural width up to half the line, so the project name keeps the rest.
  context: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1, maxWidth: "50%" },
  statusLabel: { fontSize: 12, fontWeight: "600" },
  subagentPill: {
    flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 5, minHeight: 18,
    borderRadius: 9, borderWidth: StyleSheet.hairlineWidth,
  },
  subagentCount: { flexDirection: "row", alignItems: "center", gap: 2 },
  subagentCountLabel: { fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] },
  title: { fontSize: 14, lineHeight: 20, marginVertical: 2 },
  settledTitle: { fontSize: 13, lineHeight: 18, marginTop: 1 },
  small: { fontSize: 11, lineHeight: 16 },
  action: { position: "absolute", right: 0, top: 3, width: 30, height: 30, alignItems: "center", justifyContent: "center" },
  actionSettled: { top: -1 },
  actionCompact: { top: 0, width: 44, height: 44 },
  // Keep text out from under the settle button so a tap on the text opens the chat.
  clearAction: { marginRight: 22 },
  clearActionCompact: { marginRight: 36 },
  toggle: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, borderTopWidth: StyleSheet.hairlineWidth },
  label: { fontSize: 12, fontWeight: "500" },
  sections: { flex: 1, minHeight: 0 },
  inboxScroll: { flex: 1, minHeight: 0, minWidth: 0 },
  resizeAnchor: { height: 0, zIndex: 10, overflow: "visible" },
  resizeHitArea: { position: "absolute", top: -4, left: 0, right: 0, height: 9, justifyContent: "center" },
  resizeLine: { height: 2, backgroundColor: "transparent" },
  drawer: { flexGrow: 0, flexShrink: 1, maxHeight: "40%" },
  drawerAuto: { flexGrow: 0 },
  drawerFixed: { flexGrow: 0, flexShrink: 0 },
  message: { padding: 8, fontSize: 12 },
});

export default function contribute(client: PluginClientContext) {
  return client.addSidebarView({ id: "inbox", title: "T3-Sidebar", Component: Inbox });
}
