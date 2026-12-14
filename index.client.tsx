import * as React from "react";
import { ActivityIndicator, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import type { PluginAgentSnapshot, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  getPaseoClient, useAgent, useAgents, useHosts, usePaseo, useProject, useProjects, useWorkspace, useWorkspaces,
  type AgentRef, type PluginClientContext, type PluginHostSummary, type PluginSidebarViewProps, type ProjectRef, type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, ProjectIcon, ProviderIcon, copyText } from "@getpaseo/plugin/client/ui";
import {
  attachContextMenu, attachVerticalResizeHandle, getPopoverPosition, installPopoverStyles,
  loadSectionHeights, loadSidebarMode, saveSectionHeights, saveSidebarMode, type ResizeHandleVisualState,
  type SidebarMode as Mode, type StoredSectionHeights,
} from "./client/web";

const settledKey = "thread-inbox.settled";
const MIN_SECTION_HEIGHT = 56;
type Props = PluginSidebarViewProps;
type Colors = Props["theme"]["colors"];
type Shelf = "inbox" | "working" | "settled";
type ResizableSection = "working" | "settled";
// Resolves to true when the settle flag was stored.
type Change = (reference: AgentRef, settled: boolean, title: string) => Promise<boolean>;
// A chat's state, most urgent first. The Chats shelves and the Workspaces rows both use it.
// A workspace row shows the most urgent state of its chats, and is settled only when all of its chats are.
const chatStates = ["needsInput", "failed", "working", "done", "idle", "settled"] as const;
type ChatState = typeof chatStates[number];
type WorkspaceChat = { reference: AgentRef; settled: boolean };
// target is the agent that a press on the row opens. See targetOf in Inbox.
type WorkspaceRow = { reference: WorkspaceRef; state: ChatState; chats: WorkspaceChat[]; target: AgentRef };

function shelfOf(state: ChatState): Shelf {
  if (state === "settled") return "settled";
  if (state === "working") return "working";
  return "inbox";
}

function formatAge(time: string | null) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(time ?? "")) / 60000));
  return !Number.isFinite(minutes) ? "" : minutes < 1 ? "now" : minutes < 60 ? minutes + "m" :
    minutes < 1440 ? Math.floor(minutes / 60) + "h" : Math.floor(minutes / 1440) + "d";
}

const HOST_FEED_RETRY_BASE_MS = 1000;
const HOST_FEED_RETRY_MAX_MS = 30000;

type HostClient = ReturnType<typeof getPaseoClient>;
type AgentEntry = Awaited<ReturnType<HostClient["agents"]["list"]>>["entries"][number];
type WorkspaceListResult = Awaited<ReturnType<HostClient["workspaces"]["list"]>>;
type WorkspaceEntry = WorkspaceListResult["entries"][number];
type HostMessage = Parameters<Parameters<NonNullable<WorkspaceListResult["subscription"]>["subscribe"]>[0]["update"]>[0];
type HostFeedSubscription<Entry> = {
  subscribe(observer: {
    snapshot(snapshot: { readonly entries: readonly Entry[] }): void;
    update(message: HostMessage): void;
    error(error: unknown): void;
  }): () => void;
  release(): Promise<void>;
};
// A live list that the sidebar reads from each online host. The plugin snapshots omit the fields it supplies.
type HostFeed<Entry, Value> = {
  open(client: HostClient): Promise<{ subscription: HostFeedSubscription<Entry> }>;
  empty: Value;
  read(entries: readonly Entry[]): Value;
  // Returns current when the message does not change the value.
  apply(current: Value, message: HostMessage): Value;
};

// Subscribes to the feed on each online host, and maps hostId to the latest value.
// A host is absent until its first snapshot, and again when it goes offline or its subscription fails.
// After a failure, the host reconnects with exponential backoff.
function useHostFeed<Entry, Value>(
  hosts: readonly PluginHostSummary[],
  feed: HostFeed<Entry, Value>,
): ReadonlyMap<string, Value> {
  const [values, setValues] = React.useState<ReadonlyMap<string, Value>>(() => new Map());
  const subscriptionsRef = React.useRef(new Map<string, () => void>());

  const onlineHostIds = React.useMemo(
    () => hosts.filter(host => host.status === "online").map(host => host.serverId).sort(),
    [hosts],
  );
  const onlineHostKey = onlineHostIds.join("\0");

  React.useEffect(() => {
    const activeSubs = subscriptionsRef.current;
    const onlineSet = new Set(onlineHostIds);

    const changeHost = (hostId: string, change: (current: Value | undefined) => Value | undefined) => {
      setValues(previous => {
        const current = previous.get(hostId);
        const next = change(current);
        if (next === current) return previous;
        const copy = new Map(previous);
        if (next === undefined) copy.delete(hostId);
        else copy.set(hostId, next);
        return copy;
      });
    };

    for (const [hostId, stop] of activeSubs) {
      if (onlineSet.has(hostId)) continue;
      stop();
      activeSubs.delete(hostId);
      changeHost(hostId, () => undefined);
    }

    for (const hostId of onlineHostIds) {
      if (activeSubs.has(hostId)) continue;
      let cancelled = false;
      let retryAttempt = 0;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let unsubscribe: (() => void) | null = null;
      let subscription: { release(): Promise<void> } | null = null;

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
        changeHost(hostId, () => undefined);
        if (retryTimer !== null) return;
        const delay = Math.min(HOST_FEED_RETRY_MAX_MS, HOST_FEED_RETRY_BASE_MS * (2 ** retryAttempt));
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
        void feed.open(client).then(result => {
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
                changeHost(hostId, () => feed.read(payload.entries));
              },
              update: message => {
                if (cancelled) return;
                changeHost(hostId, current => feed.apply(current ?? feed.empty, message));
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
  }, [onlineHostKey, feed]);

  React.useEffect(() => () => {
    for (const stop of subscriptionsRef.current.values()) stop();
    subscriptionsRef.current.clear();
  }, []);

  return values;
}

function agentHasPendingPermissions(agent: AgentEntry["agent"]) {
  return !agent.archivedAt && agent.pendingPermissions.length > 0;
}

// Paseo's daemon tracks tool/command approval prompts in agent.pendingPermissions without setting
// agent.attentionReason to "permission", and PluginAgentSnapshot omits pendingPermissions.
// The feed holds the ids of each host's active agents that have pending permissions.
const pendingPermissionFeed: HostFeed<AgentEntry, ReadonlySet<string>> = {
  open: client => client.agents.list({
    subscribe: {},
    scope: "active",
    sort: [{ key: "status_priority", direction: "asc" }],
    page: { limit: 200 },
  }),
  empty: new Set(),
  read: entries => new Set(entries.filter(entry => agentHasPendingPermissions(entry.agent)).map(entry => entry.agent.id)),
  apply: (current, message) => {
    if (message.type !== "agent_update") return current;
    const update = message.payload;
    const agentId = update.kind === "remove" ? update.agentId : update.agent.id;
    const pending = update.kind !== "remove" && agentHasPendingPermissions(update.agent);
    if (pending === current.has(agentId)) return current;
    const next = new Set(current);
    if (pending) next.add(agentId);
    else next.delete(agentId);
    return next;
  },
};

function usePendingPermissions(hosts: readonly PluginHostSummary[]) {
  const pendingByHost = useHostFeed(hosts, pendingPermissionFeed);
  return React.useCallback(
    (hostId: string, agentId: string) => pendingByHost.get(hostId)?.has(agentId) ?? false,
    [pendingByHost],
  );
}

// The PR states that the sidebar shows. open_failing covers failed checks and requested changes.
type PullRequestState = "draft" | "open" | "open_in_progress" | "open_failing" | "merged" | "closed";
type WorkspacePullRequest = { state: PullRequestState; label: string };
type GithubPullRequest = NonNullable<NonNullable<WorkspaceEntry["githubRuntime"]>["pullRequest"]>;

// Follows the Paseo app: a merged flag or state wins, and a state other than open means closed.
function pullRequestStateOf(pullRequest: GithubPullRequest): PullRequestState {
  const state = pullRequest.state.toLowerCase();
  if (pullRequest.isMerged || state === "merged") return "merged";
  if (state !== "open" && state !== "opened") return "closed";
  if (pullRequest.isDraft) return "draft";
  if (pullRequest.checksStatus === "failure" || pullRequest.reviewDecision === "changes_requested") return "open_failing";
  if (pullRequest.checksStatus === "pending") return "open_in_progress";
  return "open";
}

function pullRequestOf(workspace: WorkspaceEntry): WorkspacePullRequest | null {
  const pullRequest = workspace.githubRuntime?.pullRequest;
  if (!pullRequest) return null;
  const state = pullRequestStateOf(pullRequest);
  const description = state === "draft" ? "draft"
    : state === "merged" ? "merged"
    : state === "closed" ? "closed"
    : state === "open_in_progress" ? "open, checks running"
    : state === "open_failing"
      ? pullRequest.checksStatus === "failure" ? "open, checks failing" : "open, changes requested"
    : "open";
  const name = pullRequest.number === undefined ? "Pull request" : "Pull request #" + pullRequest.number;
  return { state, label: name + " " + description };
}

// The feed holds each host's workspace PRs by workspace id. A workspace without a PR has no entry.
const workspacePullRequestFeed: HostFeed<WorkspaceEntry, ReadonlyMap<string, WorkspacePullRequest>> = {
  open: client => client.workspaces.list({
    subscribe: {},
    sort: [{ key: "activity_at", direction: "desc" }],
    page: { limit: 200 },
  }),
  empty: new Map(),
  read: entries => {
    const pullRequests = new Map<string, WorkspacePullRequest>();
    for (const workspace of entries) {
      const pullRequest = pullRequestOf(workspace);
      if (pullRequest) pullRequests.set(workspace.id, pullRequest);
    }
    return pullRequests;
  },
  apply: (current, message) => {
    if (message.type !== "workspace_update") return current;
    const update = message.payload;
    const workspaceId = update.kind === "remove" ? update.id : update.workspace.id;
    const next = update.kind === "remove" ? null : pullRequestOf(update.workspace);
    const previous = current.get(workspaceId) ?? null;
    if (previous?.state === next?.state && previous?.label === next?.label) return current;
    const copy = new Map(current);
    if (next) copy.set(workspaceId, next);
    else copy.delete(workspaceId);
    return copy;
  },
};

// PluginWorkspaceSnapshot omits the PR, so read it from each online host's workspace list.
// Returns null when the workspace has no PR or its host is offline.
function useWorkspacePullRequests(hosts: readonly PluginHostSummary[]) {
  const pullRequestsByHost = useHostFeed(hosts, workspacePullRequestFeed);
  return React.useCallback(
    (hostId: string, workspaceId: string) => pullRequestsByHost.get(hostId)?.get(workspaceId) ?? null,
    [pullRequestsByHost],
  );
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

// A chat's state when it is not on the Settled shelf. Inbox sorts by it, and ThreadRow shows it.
function activeChatState(agent: PluginAgentSnapshot, hasPendingPermissions: boolean): Exclude<ChatState, "settled"> {
  if (isWaitingForInput(agent, hasPendingPermissions)) return "needsInput";
  if (agent.status === "error" || agent.attentionReason === "error") return "failed";
  if (agent.status === "running" || agent.status === "initializing") return "working";
  if (agent.status === "idle" && agent.attentionReason === "finished") return "done";
  return "idle";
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

// The live working duration. The leading status icon shows the spinner.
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
  return <Text style={[s.small, s.time, { color: "#469fff", fontWeight: "600" }]}>{duration}</Text>;
}

const statusIcons = {
  needsInput: ["CircleHelp", "statusWarning"],
  failed: ["CircleX", "statusDanger"],
  done: ["CircleCheck", "statusSuccess"],
  idle: ["CircleCheck", "foregroundMuted"],
  settled: ["CircleCheck", "foregroundMuted"],
} as const satisfies Record<Exclude<ChatState, "working">, readonly [string, keyof Colors]>;

function StatusIcon({ state, colors }: { state: ChatState; colors: Colors }) {
  if (state === "working") return <ActivityIndicator size={13} color="#469fff" />;
  const [name, color] = statusIcons[state];
  return <Icon name={name} size={14} color={colors[color]} />;
}

function PullRequestIcon({ state, colors }: { state: PullRequestState; colors: Colors }) {
  const [name, color] = ({
    draft: ["GitPullRequestDraft", colors.foregroundMuted],
    open: ["GitPullRequest", colors.statusSuccess],
    open_in_progress: ["GitPullRequest", "#469fff"],
    open_failing: ["GitPullRequest", colors.statusDanger],
    merged: ["GitMerge", "#a371f7"],
    closed: ["GitPullRequestClosed", colors.statusDanger],
  } satisfies Record<PullRequestState, [string, string]>)[state];
  return <Icon name={name} size={14} color={color} />;
}

type FindPullRequest = ReturnType<typeof useWorkspacePullRequests>;

function ThreadRow({ reference, shelf, pendingSettled, hasPendingPermissions, findPullRequest, change, view }: {
  reference: AgentRef; shelf: Shelf; pendingSettled: boolean | undefined;
  hasPendingPermissions: boolean; findPullRequest: FindPullRequest; change: Change; view: Props;
}) {
  const agent = useAgent(reference);
  if (!agent) return null;
  // An alert can show a settled chat outside Settled, so the action follows the stored flag, not the shelf.
  const settledFlag = pendingSettled ?? agent.metadata?.[settledKey] === true;
  return <ThreadCard reference={reference} workspace={agent.workspace}
    state={shelf === "settled" ? "settled" : activeChatState(agent, hasPendingPermissions)}
    pending={pendingSettled !== undefined} settledFlag={settledFlag} change={change} view={view}
    title={agent.title || "Untitled thread"} provider={agent.provider} activity={agent.lastActivityAt}
    pullRequest={findPullRequest(agent.workspace.hostId, agent.workspace.id)} />;
}

// The context menu opens on right-click (web), long press (phones), or a named screen reader action (iOS reads its name).
// Each open remounts the menu, so it starts on its main page with no stale error.
function useCardMenu(cardRef: React.RefObject<View | null>) {
  const [menu, setMenu] = React.useState({ open: false, position: { left: 8, top: 8 }, key: 0 });
  React.useEffect(() => attachContextMenu(cardRef.current, position =>
    setMenu(previous => ({ open: true, position, key: previous.key + 1 }))), []);
  const openNative = () => {
    if (Platform.OS === "web") return;
    setMenu(previous => ({ ...previous, open: true, key: previous.key + 1 }));
  };
  const close = () => setMenu(previous => ({ ...previous, open: false }));
  return { ...menu, openNative, close };
}

function WorkspaceMenu({ menu, label, workspace, item, settle, view }: {
  menu: ReturnType<typeof useCardMenu>; label: string; workspace: WorkspaceRef; item: PluginWorkspaceSnapshot;
  settle: { label: string; disabled: boolean; run: () => void }; view: Props;
}) {
  const { colors } = view.theme;
  const compact = view.layout.compact;
  const paseo = usePaseo();
  const [menuError, setMenuError] = React.useState("");
  const [menuPage, setMenuPage] = React.useState<"main" | "rename" | "labels" | "archive">("main");
  const [editValue, setEditValue] = React.useState("");
  const [menuBusy, setMenuBusy] = React.useState(false);
  const menuItemStyle = [s.menuItem, compact && s.menuItemCompact];
  const runAction = async (action: () => Promise<unknown>, close: boolean) => {
    setMenuBusy(true); setMenuError("");
    try { await action(); if (close) menu.close(); }
    catch (cause) { setMenuError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setMenuBusy(false); }
  };
  return <Modal transparent visible={menu.open} animationType="fade" onRequestClose={menu.close}>
    <View style={s.menuBackdrop}>
      <Pressable accessibilityRole="button" accessibilityLabel={"Close " + label} onPress={menu.close} style={s.menuDismiss} />
      <View accessibilityViewIsModal style={[s.menu, Platform.OS === "web" ? { position: "absolute", left: menu.position.left, top: menu.position.top } : null, { backgroundColor: colors.surface2, borderColor: colors.border }]}>
        {menuPage === "main" && <>
          <Pressable accessibilityRole="button" style={menuItemStyle} disabled={settle.disabled}
            onPress={() => { menu.close(); settle.run(); }}>
            <Text style={{ color: colors.foreground }}>{settle.label}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={menuItemStyle} disabled={menuBusy}
            onPress={() => runAction(() => copyText(item.directory), true)}>
            <Text style={{ color: colors.foreground }}>Copy path</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={menuItemStyle} onPress={() => {
            setEditValue(item.title ?? item.name); setMenuError(""); setMenuPage("rename");
          }}><Text style={{ color: colors.foreground }}>Rename workspace</Text></Pressable>
          <Pressable accessibilityRole="button" style={menuItemStyle} disabled={menuBusy}
            onPress={() => runAction(() => paseo.workspaces.ref(workspace).setPinned(!item.pinnedAt), true)}>
            <Text style={{ color: colors.foreground }}>{item.pinnedAt ? "Unpin workspace" : "Pin workspace"}</Text>
          </Pressable>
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
            disabled={menuBusy || !editValue.trim()}
            onPress={() => runAction(() => paseo.workspaces.ref(workspace).setTitle(editValue.trim()), true)}>
            <Text style={{ color: colors.foreground }}>Save</Text>
          </Pressable>
        </>}
        {menuPage === "labels" && <>
          <Text style={[s.message, { color: colors.foregroundMuted }]}>Current workspace labels</Text>
          {item.labels.map(label => <Pressable key={label} accessibilityRole="button" style={menuItemStyle}
            disabled={menuBusy} onPress={() => runAction(() => paseo.workspaces.ref(workspace).setLabel(label, { assigned: false }), false)}>
            <Text style={{ color: colors.foreground }}>Remove {label}</Text>
          </Pressable>)}
          <TextInput accessibilityLabel="New label" placeholder="Add label" placeholderTextColor={colors.foregroundMuted}
            value={editValue} onChangeText={setEditValue} style={[s.menuInput, compact && s.menuInputCompact, { color: colors.foreground, borderColor: colors.border }]} />
          <Pressable accessibilityRole="button" style={menuItemStyle} disabled={menuBusy || !editValue.trim()}
            onPress={() => runAction(async () => {
              await paseo.workspaces.ref(workspace).setLabel(editValue.trim(), { assigned: true });
              setEditValue("");
            }, false)}>
            <Text style={{ color: colors.foreground }}>Add label</Text>
          </Pressable>
        </>}
        {menuPage === "archive" && <>
          <Text style={[s.message, { color: colors.foreground }]}>Archive this workspace and its chats?</Text>
          <Pressable accessibilityRole="button" style={menuItemStyle} disabled={menuBusy}
            onPress={() => runAction(() => paseo.workspaces.ref(workspace).archive(), true)}>
            <Text style={{ color: colors.statusDanger }}>Archive workspace</Text>
          </Pressable>
        </>}
        {!!menuError && <Text accessibilityRole="alert" style={[s.message, { color: colors.statusDanger }]}>{menuError}</Text>}
        <Pressable accessibilityRole="button" style={menuItemStyle} onPress={menu.close}>
          <Text style={{ color: colors.foregroundMuted }}>Cancel</Text>
        </Pressable>
      </View>
    </View>
  </Modal>;
}

type RowSettle = { settled: boolean; pending: boolean; menuLabel: string; run: () => void };

// The row that Chats and Workspaces share. The settle button holds its icon and, below it, the time.
//   [status]  title                    [PR]  [settle]
//   [project] project name       [provider]    [time]
// Only chat rows have a provider. details adds row-specific facts to the accessibility label.
function SidebarRow({ kind, workspace, item, state, title, selected, age, provider, pullRequest, details = [],
  onPress, settle, view }: {
  kind: "chat" | "workspace"; workspace: WorkspaceRef; item: PluginWorkspaceSnapshot; state: ChatState;
  title: string; selected: boolean; age: string; provider?: { name: string; hostId: string };
  pullRequest: WorkspacePullRequest | null; details?: (string | null)[];
  onPress: () => void; settle: RowSettle; view: Props;
}) {
  const [hover, setHover] = React.useState(false);
  const cardRef = React.useRef<View>(null);
  const menu = useCardMenu(cardRef);
  const { colors } = view.theme;
  const compact = view.layout.compact;
  const working = state === "working";
  const active = selected || hover;
  const muted = state === "settled" && !active;
  const attentionColor = state === "needsInput" ? colors.statusWarning
    : state === "failed" ? colors.statusDanger
    : null;
  const status = { settled: "Settled", needsInput: "Needs input", failed: "Failed", working: "Working", done: "Done", idle: "Idle" }[state];
  const actions = kind === "chat" ? "Chat actions" : "Workspace actions";
  return <View ref={cardRef} style={[s.card, { backgroundColor: !attentionColor && active ? colors.surface2 : "transparent" }]}>
    {attentionColor && <View pointerEvents="none"
      style={[s.attentionTint, { backgroundColor: attentionColor, opacity: active ? 0.24 : 0.16 }]} />}
    <Pressable accessibilityRole="button"
      accessibilityLabel={[title, item.projectDisplayName, provider?.name, status, !working && age, pullRequest?.label, ...details]
        .filter(Boolean).join(", ")}
      accessibilityState={{ selected }} onPress={onPress} onLongPress={menu.openNative}
      accessibilityActions={Platform.OS === "web" ? undefined : [{ name: actions, label: actions }]}
      onAccessibilityAction={event => { if (event.nativeEvent.actionName === actions) menu.openNative(); }}
      onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
      style={[s.rowBody, compact && s.rowBodyCompact, muted && s.settledMuted]}>
      <View style={s.line}>
        <View style={s.iconSlot}><StatusIcon state={state} colors={colors} /></View>
        <Text numberOfLines={1} style={[s.rowTitle, s.grow, { color: colors.foreground,
          fontWeight: selected || state === "needsInput" || state === "failed" || state === "done" ? "600" : "400" }]}>
          {title}
        </Text>
        {pullRequest && <PullRequestIcon state={pullRequest.state} colors={colors} />}
      </View>
      <View style={[s.line, s.metaLine]}>
        <View style={s.iconSlot}><ProjectIcon project={item.project} size={14} /></View>
        <Text numberOfLines={1} style={[s.small, s.grow, { color: colors.foregroundMuted }]}>{item.projectDisplayName}</Text>
        {provider && <ProviderIcon provider={provider.name} hostId={provider.hostId} size={13} color={colors.foregroundMuted} />}
      </View>
    </Pressable>
    <WorkspaceMenu key={menu.key} menu={menu} label={kind + " menu"} workspace={workspace} item={item} view={view}
      settle={{ label: settle.menuLabel, disabled: settle.pending, run: settle.run }} />
    <Pressable accessibilityRole="button" accessibilityLabel={(settle.settled ? "Restore " : "Settle ") + title}
      onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
      disabled={settle.pending} onPress={settle.run}
      style={[s.action, compact && s.actionCompact, muted && s.settledMuted]}>
      <View style={[s.line, settle.pending && { opacity: 0.45 }]}>
        <Icon name={settle.settled ? "Undo2" : "Check"} size={14} color={colors.foregroundMuted} />
      </View>
      <View style={[s.line, s.metaLine]}>
        {working ? <WorkingTime since={item.status === "running" ? item.statusEnteredAt : null} />
          : <Text style={[s.small, s.time, { color: colors.foregroundMuted }]}>{age}</Text>}
      </View>
    </Pressable>
  </View>;
}

function ThreadCard({ reference, workspace, state, pending, settledFlag, change, view, title, provider, activity, pullRequest }: {
  reference: AgentRef; workspace: WorkspaceRef; state: ChatState; pending: boolean; settledFlag: boolean;
  change: Change; view: Props; title: string; provider: string; activity: string; pullRequest: WorkspacePullRequest | null;
}) {
  const item = useWorkspace(workspace);
  if (!item) return null;
  return <SidebarRow kind="chat" workspace={workspace} item={item} state={state} title={title}
    selected={view.active.agent?.key === reference.key} age={formatAge(activity)}
    provider={{ name: provider, hostId: reference.hostId }} pullRequest={pullRequest}
    onPress={() => view.navigation.openAgent(reference)} view={view} settle={{
      settled: settledFlag, pending, menuLabel: settledFlag ? "Restore thread" : "Settle thread",
      run: () => change(reference, !settledFlag, title),
    }} />;
}

// One row per workspace: the most urgent state of its chats, and its PR.
function WorkspaceCard({ row, pending, pullRequest, settleWorkspace, view }: {
  row: WorkspaceRow; pending: boolean; pullRequest: WorkspacePullRequest | null;
  settleWorkspace: (row: WorkspaceRow, settled: boolean, title: string) => Promise<boolean>; view: Props;
}) {
  const item = useWorkspace(row.reference);
  const targetTitle = useAgent(row.target, agent => agent.title || "Untitled thread");
  const selectedNow = React.useRef(false);
  if (!item) return null;
  const compact = view.layout.compact;
  const selected = view.active.workspace?.key === row.reference.key;
  selectedNow.current = selected;
  const title = item.title || item.name;
  // Restore only when every chat carries the settle flag. Otherwise settle the chats that lack it.
  const settledFlag = row.chats.every(chat => chat.settled);
  // Settling the open workspace leaves it. Paseo has no command to close a workspace screen, so the project's
  // New workspace screen opens instead. This waits for the settle, so a failed settle keeps the workspace and
  // its error in view. selectedNow is read after the wait, because the user can open another workspace meanwhile.
  // On compact layouts the sidebar is a drawer that navigation closes, so the workspace stays open behind it.
  // The user can then settle more chats without reopening the drawer.
  const toggleSettled = async () => {
    const stored = await settleWorkspace(row, !settledFlag, title);
    if (stored && !settledFlag && !compact && selectedNow.current) view.navigation.openProject(item.project);
  };
  const chatText = row.chats.length === 1 ? "1 chat" : row.chats.length + " chats";
  return <SidebarRow kind="workspace" workspace={row.reference} item={item} state={row.state} title={title}
    selected={selected} age={formatAge(item.statusEnteredAt ?? item.lastPromptAt ?? item.createdAt)}
    pullRequest={pullRequest} details={[chatText, targetTitle && "opens " + targetTitle]}
    onPress={() => view.navigation.openAgent(row.target)} view={view} settle={{
      settled: settledFlag, pending, run: toggleSettled,
      menuLabel: (settledFlag ? "Restore workspace, " : "Settle workspace, ") + chatText,
    }} />;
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
  const hasPendingPermissions = usePendingPermissions(hosts);
  const findPullRequest = useWorkspacePullRequests(hosts);
  const [mode, setMode] = React.useState<Mode>(loadSidebarMode);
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
  // Map each visible chat to its workspace so workspace rows can group the shelf chats.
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
  const isSettled = (key: string, stored: unknown) => pending.get(key) ?? (stored === true);
  const needsInput = (agent: PluginAgentSnapshot) =>
    isWaitingForInput(agent, hasPendingPermissions(agent.hostId, agent.id));
  // A chat that needs input or has an unread error stays out of the collapsed Settled shelf, so a settled chat
  // (for example a subagent settled with its workspace) cannot hide a request. The stored settle flag does not change.
  const onSettledShelf = (agent: PluginAgentSnapshot) =>
    isSettled(agent.ref.key, agent.metadata?.[settledKey])
      && !needsInput(agent) && !(agent.requiresAttention && agent.attentionReason === "error");
  const chatState = (agent: PluginAgentSnapshot): ChatState => onSettledShelf(agent)
    ? "settled" : activeChatState(agent, hasPendingPermissions(agent.hostId, agent.id));
  const onShelves = (agent: PluginAgentSnapshot) => {
    // Hide background helper agents from all top-level shelves.
    if (agent.background) return false;
    // Check workspace visibility so threads in background workspaces stay hidden from every shelf.
    const projectKey = projectByWorkspace.get(agent.workspace.key);
    if (projectKey === undefined) return false;
    // Scope Inbox, Working, and Settled to the selected project.
    return !selectedProject || projectKey === selectedProject.key;
  };
  const shelves = useAgents({
    where: onShelves,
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
    groupBy: agent => shelfOf(chatState(agent)),
  });
  // useAgents returns refs, so the group key carries each chat's state and its settle flag.
  const chatStateGroups = useAgents({
    // Chats mode does not use these groups, so skip the work there.
    where: agent => mode === "workspaces" && onShelves(agent),
    groupBy: agent => chatState(agent) + "\u0000" + Number(isSettled(agent.ref.key, agent.metadata?.[settledKey])),
  });
  // Shelf chats ordered by workspace, then last activity (most recent first), so each workspace row can open
  // its most recently active chat in the row's state, or the one with the oldest last activity when waiting
  // for input. Grouping by workspace keeps cross-workspace streaming from reordering the list.
  // The snapshot has no blocked-since time. Last activity approximates it: it is the ask time unless the agent
  // streams other output while it waits.
  const recentAgents = useAgents({
    where: agent => mode === "workspaces" && onShelves(agent),
    orderBy: (left, right) =>
      left.workspace.key.localeCompare(right.workspace.key)
      || right.lastActivityAt.localeCompare(left.lastActivityAt)
      || right.createdAt.localeCompare(left.createdAt),
  });
  // A workspace row sorts where its first chat on the row's own shelf sorts, so each shelf keeps the chat order.
  const workspaceShelves = React.useMemo(() => {
    const workspaceRefs = new Map<string, WorkspaceRef>();
    for (const group of workspaceGroups) {
      for (const workspace of group.items) workspaceRefs.set(workspace.key, workspace);
    }
    const chatInfo = new Map<string, { state: ChatState; settled: boolean }>();
    for (const group of chatStateGroups) {
      const [stateText, settled] = group.key.split("\u0000");
      const state = chatStates.find(entry => entry === stateText);
      if (!state) continue;
      for (const chat of group.items) chatInfo.set(chat.key, { state, settled: settled === "1" });
    }
    const shelfOrder = ["inbox", "working", "settled"] as const;
    const shelfChats = (shelf: Shelf) => shelves.find(group => group.key === shelf)?.items ?? [];
    const rows = new Map<string, Omit<WorkspaceRow, "target">>();
    const rowOf = (chat: AgentRef) => rows.get(workspaceByAgent.get(chat.key) ?? "");
    for (const shelf of shelfOrder) {
      for (const chat of shelfChats(shelf)) {
        const workspaceKey = workspaceByAgent.get(chat.key);
        const reference = workspaceKey === undefined ? undefined : workspaceRefs.get(workspaceKey);
        const info = chatInfo.get(chat.key);
        if (!reference || !info) continue;
        const row = rows.get(reference.key);
        if (!row) {
          rows.set(reference.key, { reference, state: info.state, chats: [{ reference: chat, settled: info.settled }] });
          continue;
        }
        row.chats.push({ reference: chat, settled: info.settled });
        // "settled" is last in chatStates, so one unsettled chat (for example a new one) moves the row out of Settled.
        if (chatStates.indexOf(info.state) < chatStates.indexOf(row.state)) row.state = info.state;
      }
    }
    // A row that needs input opens its agent that has waited longest (last in recentAgents). Other rows open
    // their most recently active chat in the row's state (first in recentAgents).
    const targetByWorkspace = new Map<string, AgentRef>();
    for (const agent of recentAgents) {
      const workspaceKey = workspaceByAgent.get(agent.key);
      if (workspaceKey === undefined) continue;
      const row = rows.get(workspaceKey);
      if (!row || chatInfo.get(agent.key)?.state !== row.state) continue;
      if (row.state === "needsInput" || !targetByWorkspace.has(workspaceKey)) {
        targetByWorkspace.set(workspaceKey, agent);
      }
    }
    // row.chats is never empty, so the fallback only satisfies the type.
    const targetOf = (row: Omit<WorkspaceRow, "target">) =>
      targetByWorkspace.get(row.reference.key) ?? row.chats[0].reference;
    const result: Record<Shelf, WorkspaceRow[]> = { inbox: [], working: [], settled: [] };
    const placed = new Set<string>();
    for (const shelf of shelfOrder) {
      for (const chat of shelfChats(shelf)) {
        const row = rowOf(chat);
        if (!row || placed.has(row.reference.key) || shelfOf(row.state) !== shelf) continue;
        placed.add(row.reference.key);
        result[shelf].push({ ...row, target: targetOf(row) });
      }
    }
    return result;
  }, [workspaceGroups, chatStateGroups, shelves, workspaceByAgent, recentAgents]);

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
    if (locks.current.has(agent.key)) return false;
    locks.current.add(agent.key);
    setPending(previous => new Map(previous).set(agent.key, settled));
    setError("");
    try {
      await paseo.agents.ref(agent).setMetadata({ [settledKey]: settled || null });
      return true;
    } catch (cause) {
      setError("Could not " + (settled ? "settle " : "restore ") + title + ". " +
        (cause instanceof Error ? cause.message : String(cause)));
      return false;
    } finally {
      locks.current.delete(agent.key);
      setPending(previous => {
        const next = new Map(previous);
        next.delete(agent.key);
        return next;
      });
    }
  };

  // Restore clears the flag on every chat. Settle sets it only on the chats that lack it.
  const settleWorkspace = async (row: WorkspaceRow, settled: boolean, title: string) => {
    const results = await Promise.all(row.chats.filter(chat => chat.settled !== settled)
      .map(chat => change(chat.reference, settled, title)));
    return results.every(Boolean);
  };

  const shelfCount = (shelf: Shelf) => mode === "workspaces" ? workspaceShelves[shelf].length
    : shelves.find(group => group.key === shelf)?.items.length ?? 0;
  const workingCount = shelfCount("working");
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
  const settledCount = shelfCount("settled");
  const rows = (shelf: Shelf) => mode === "workspaces" ? workspaceShelves[shelf].map(row =>
    <WorkspaceCard key={row.reference.key} row={row} view={view} settleWorkspace={settleWorkspace}
      pullRequest={findPullRequest(row.reference.hostId, row.reference.id)}
      pending={row.chats.some(chat => pending.has(chat.reference.key))} />)
    : shelves.find(group => group.key === shelf)?.items.map(reference =>
    <ThreadRow key={reference.key} reference={reference} shelf={shelf} pendingSettled={pending.get(reference.key)}
      hasPendingPermissions={hasPendingPermissions(reference.hostId, reference.id)} findPullRequest={findPullRequest}
      change={change} view={view} />);

  return <View testID="thread-inbox-layout"
    style={[s.panel, view.layout.compact && s.panelCompact]}>
    <View style={[s.sectionHeader, { minHeight: view.layout.compact ? 40 : 32 }]}>
      <View accessibilityRole="tablist" style={[s.segment, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
        {(["chats", "workspaces"] as const).map(option => <Pressable key={option} accessibilityRole="tab"
          accessibilityState={{ selected: mode === option }} onPress={() => { setMode(option); saveSidebarMode(option); }} hitSlop={{ top: 6, bottom: 6 }}
          style={[s.segmentOption, view.layout.compact && s.segmentOptionCompact, mode === option && { backgroundColor: colors.surface2 }]}>
          <Text style={[s.label, { color: mode === option ? colors.foreground : colors.foregroundMuted }]}>
            {option === "chats" ? "Chats" : "Workspaces"}
          </Text>
        </Pressable>)}
      </View>
      <View style={s.grow} />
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
          {"No settled " + (mode === "workspaces" ? "workspaces" : "chats") + (selectedProject ? " in this project" : " yet")}
        </Text>}
      </ScrollView>}
    </View>
  </View>;
}

const s = StyleSheet.create({
  panel: { flex: 1, minHeight: 0 },
  // Paseo ends plugin views at the top of its phone controls; keep the Settled bar 12 above them.
  panelCompact: { paddingBottom: 12 },
  menuBackdrop: { flex: 1, justifyContent: "center", padding: 8 },
  menuDismiss: { ...StyleSheet.absoluteFillObject },
  menu: { width: 216, alignSelf: "center", borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingVertical: 6 },
  menuHeading: { paddingHorizontal: 16, paddingVertical: 8, fontSize: 12 },
  menuItem: { minHeight: 32, justifyContent: "center", paddingHorizontal: 16 },
  menuItemCompact: { minHeight: 44 },
  menuInput: { minHeight: 38, marginHorizontal: 16, paddingHorizontal: 8, borderWidth: 1, borderRadius: 6 },
  menuInputCompact: { minHeight: 44 },
  grow: { flex: 1, minWidth: 0 },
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
  card: { flexDirection: "row", marginVertical: 1, borderRadius: 6 },
  attentionTint: { ...StyleSheet.absoluteFillObject, borderRadius: 6 },
  settledMuted: { opacity: 0.7 },
  rowBody: { flex: 1, minWidth: 0, gap: 2, paddingLeft: 8, paddingRight: 2, paddingVertical: 6 },
  rowBodyCompact: { paddingVertical: 10 },
  line: { flexDirection: "row", alignItems: "center", minHeight: 20, gap: 6 },
  metaLine: { minHeight: 18 },
  // The status icon and the project icon share this column, so the title and project name start together.
  iconSlot: { width: 14, height: 14, alignItems: "center", justifyContent: "center" },
  rowTitle: { fontSize: 14, lineHeight: 20 },
  time: { fontVariant: ["tabular-nums"] },
  segment: { flexDirection: "row", borderRadius: 7, borderWidth: StyleSheet.hairlineWidth, padding: 2 },
  segmentOption: { minHeight: 22, paddingHorizontal: 9, borderRadius: 5, justifyContent: "center" },
  segmentOptionCompact: { minHeight: 32, paddingHorizontal: 12 },
  small: { fontSize: 11, lineHeight: 16 },
  // Repeats the two lines of rowBody, so the settle icon sits on the title line and the time on the project line.
  // Both are right-aligned. The minimum width fits "59m 59s", so the title and the pull request icon do not move
  // while a working time counts up. It is also wider than the 44pt target that compact layouts need.
  action: { alignSelf: "stretch", alignItems: "flex-end", minWidth: 58, gap: 2, paddingLeft: 6, paddingRight: 8, paddingVertical: 6 },
  actionCompact: { paddingVertical: 10 },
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
