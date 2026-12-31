import * as React from "react";
import { ActivityIndicator, AppState, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import type { PluginAgentSnapshot, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  getPaseoClient, useAgent, useAgents, useHosts, usePaseo, useProject, useProjects, useWorkspace, useWorkspaces,
  type AgentRef, type PluginClientContext, type PluginHostSummary, type PluginSidebarViewProps, type ProjectRef, type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, ProjectIcon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import {
  attachEscapeKey, attachVerticalResizeHandle, getPopoverPosition, installPopoverStyles, isCommandPress, isShiftPress,
  loadSectionHeights, loadSidebarMode, saveSectionHeights, saveSidebarMode, type ResizeHandleVisualState,
  type SidebarMode as Mode, type StoredSectionHeights,
} from "./client/web";
import {
  SelectionBar, keepVisibleRows, selectRange, selectRows, toggleRow, type Selection,
} from "./client/selection";
import { addRowShortcuts, useRowShortcuts } from "./client/shortcuts";
import { formatWakeTime } from "./client/snooze-picker";
import {
  NO_PROJECT_LABEL, ProjectIconOrFolder, RowMenu, archiveWorkspace, useCardMenu, useMenuState, type MenuPin, type MenuSettle, type MenuSnooze, type MenuState,
  type ArchiveBlocked,
} from "./client/workspace-menu";

const settledKey = "thread-inbox.settled";
// The run that was in progress when the user settled the chat, as SettledRun. That run does not end the settle.
const settledRunKey = "thread-inbox.settledRun";
// The wake time of a snoozed chat, as ISO text. Nothing changes it when the time passes. Each client compares it
// with its own clock, so clients do not race to clear it.
const snoozedKey = "thread-inbox.snoozedUntil";
// The ids of the alerts that the chat had when the user snoozed it, from ChatActivity. They stay snoozed with the chat.
const snoozedAlertsKey = "thread-inbox.snoozedAlerts";
// A chat's own pin. It orders Chats mode, and the workspace pin orders Workspaces mode.
const pinnedKey = "thread-inbox.pinned";
// setTimeout overflows above this delay (about 24.8 days).
const MAX_TIMER_MS = 2 ** 31 - 1;
const MIN_SECTION_HEIGHT = 56;
// The largest share of the sections area that a desktop drawer takes before the user resizes it.
const AUTO_SECTION_SHARE = 0.35;
type Props = PluginSidebarViewProps;
type Theme = Props["theme"];
type Colors = Theme["colors"];
// Workspaces without a project have project === null; group them under an empty key that never matches a ProjectRef key.
const noProjectKey = "";
const shelfOrder = ["inbox", "working", "snoozed", "settled"] as const;
type Shelf = typeof shelfOrder[number];
type ResizableSection = "working" | "settled";
// Resolves to true when the settle flag was stored.
type Change = (reference: AgentRef, settled: boolean, title: string) => Promise<boolean>;
type PinChat = (reference: AgentRef, pinned: boolean, title: string) => Promise<void>;
// Resolves to true when the wake time was stored. A null wake time wakes the chat. title is null for the
// automatic wake when a chat starts work.
type Snooze = (reference: AgentRef, until: Date | null, title: string | null) => Promise<boolean>;
// A chat's state, most urgent first. The Chats shelves and the Workspaces rows both use it.
// A workspace row shows the most urgent state of its chats. So it is snoozed only when each of its chats is snoozed
// or settled, and settled only when all of its chats are.
// A waiting chat has ended its turn, and waits for other agents to report back.
const chatStates = ["needsInput", "failed", "working", "waiting", "done", "idle", "snoozed", "settled"] as const;
type ChatState = typeof chatStates[number];
// snoozable is false for a settled chat, and when canSnooze is false. snoozedUntil is the stored wake time, also after
// it passed.
type WorkspaceChat = {
  reference: AgentRef; state: ChatState; settled: boolean; snoozable: boolean; snoozedUntil: number | null; awaitedAgents: number;
};
// target is the agent that a press on the row opens. See targetOf in Inbox.
type WorkspaceRow = { reference: WorkspaceRef; state: ChatState; chats: WorkspaceChat[]; target: AgentRef };

function shelfOf(state: ChatState): Shelf {
  if (state === "settled") return "settled";
  if (state === "snoozed") return "snoozed";
  if (state === "working" || state === "waiting") return "working";
  return "inbox";
}

function storedSettled(agent: PluginAgentSnapshot): boolean {
  return agent.metadata?.[settledKey] === true;
}

// turnId is null when the sidebar did not know the turn, for example before the host's activity loaded.
type SettledRun = { turnId: string | null; messageAt: string };

function storedSettledRun(agent: PluginAgentSnapshot): SettledRun | null {
  const run = agent.metadata?.[settledRunKey];
  if (!run || typeof run !== "object" || Array.isArray(run) || typeof run.messageAt !== "string") return null;
  return { turnId: typeof run.turnId === "string" ? run.turnId : null, messageAt: run.messageAt };
}

// True when a settled chat has new work: a run that started after the settle, or another turn or a new message in the
// run that the user settled. The status stays "running" when a turn replaces another, and a message that steers the
// chat keeps the turn, so neither the status nor the turn alone shows new work.
function hasResumed(agent: PluginAgentSnapshot, { turnId, lastMessageAt }: ChatActivity): boolean {
  if (!storedSettled(agent) || !isWorking(agent)) return false;
  const run = storedSettledRun(agent);
  if (!run) return true;
  if (turnId !== null && run.turnId !== null && turnId !== run.turnId) return true;
  return lastMessageAt !== null && Date.parse(lastMessageAt) > Date.parse(run.messageAt);
}

// A resumed chat is not settled, also before the effect in Inbox clears its stored flag.
function isSettledChat(agent: PluginAgentSnapshot, activity: ChatActivity, pending: boolean | undefined): boolean {
  return (pending ?? storedSettled(agent)) && !hasResumed(agent, activity);
}

function storedPinned(agent: PluginAgentSnapshot): boolean {
  return agent.metadata?.[pinnedKey] === true;
}

// until is the wake time as ISO text, and null when the chat is not snoozed. alertIds are the alerts that stay snoozed.
type StoredSnooze = { until: string | null; alertIds: readonly unknown[] };

function storedSnooze(agent: PluginAgentSnapshot): StoredSnooze {
  const until = agent.metadata?.[snoozedKey];
  const alertIds = agent.metadata?.[snoozedAlertsKey];
  return { until: typeof until === "string" ? until : null, alertIds: Array.isArray(alertIds) ? alertIds : [] };
}

function isSameSnooze(left: StoredSnooze, right: StoredSnooze): boolean {
  return left.until === right.until && left.alertIds.length === right.alertIds.length
    && left.alertIds.every((id, index) => id === right.alertIds[index]);
}

function wakeTimeOf(text: string | null | undefined): number | null {
  const time = Date.parse(text ?? "");
  return Number.isFinite(time) ? time : null;
}

function isRunning(agent: Pick<PluginAgentSnapshot, "status">) {
  return agent.status === "running" || agent.status === "initializing";
}

// Only work ends a snooze or a settle. The host also reports "initializing" while it loads a chat, for example when
// the user opens a snoozed chat after a host restart, and that must not clear the wake time or the settle flag.
function isWorking(agent: Pick<PluginAgentSnapshot, "status">) {
  return agent.status === "running";
}

// A chat that waits for input keeps the status "running", but it does no work until the user answers. Its host's activity
// tells it apart from a working chat, and supplies the alerts that a snooze stores. So Snooze is not offered, and work
// does not end a snooze, before the activity loads.
function canSnooze(agent: PluginAgentSnapshot, activity: ChatActivity) {
  return activity.loaded && (!isRunning(agent) || isWaitingForInput(agent, activity.pendingPermissions));
}

function hasWorkEndedSnooze(agent: PluginAgentSnapshot, activity: ChatActivity) {
  return activity.loaded && isWorking(agent) && !isWaitingForInput(agent, activity.pendingPermissions);
}

// True when the chat has an alert that it did not have when the user snoozed it.
function hasNewAlert(agent: PluginAgentSnapshot, activity: ChatActivity, snoozed: StoredSnooze) {
  if (!hasAlert(agent, activity)) return false;
  return snoozed.alertIds.length === 0 || activity.alertIds.some(id => !snoozed.alertIds.includes(id));
}

// Heartbeats and pull request watches are in a chat's background work too, but the host owns them and a stop deletes
// them. A pull request watch has the kind "monitor", like a provider's monitor, so only the id tells them apart.
function isHostAutomation(item: { id: string }) {
  return item.id.startsWith("heartbeat:") || item.id.startsWith("daemon:");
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

// What the plugin snapshot of a chat omits. awaitedAgents is the number of agents that the chat waits for. turnId and
// lastMessageAt are null when no turn runs. lastMessageAt is the time of the chat's last message from a user or agent.
// alertIds identifies the open requests and the unread error of the chat. loaded is false until the host's activity loads.
type ChatActivity = {
  pendingPermissions: boolean; alertIds: readonly string[]; awaitedAgents: number;
  turnId: string | null; lastMessageAt: string | null; loaded: boolean;
};
const noActivity: ChatActivity = {
  pendingPermissions: false, alertIds: [], awaitedAgents: 0, turnId: null, lastMessageAt: null, loaded: true,
};
const unloadedActivity: ChatActivity = { ...noActivity, loaded: false };

// waitingOn is the running background work plus the awaited agents. Only the agents count here: background work
// includes shells such as a dev server, which can run all day. A host that does not send waitingOn counts no agents.
function chatActivityOf(agent: AgentEntry["agent"]): ChatActivity {
  if (agent.archivedAt) return noActivity;
  const backgroundWork = agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0;
  const unreadAlert = agent.requiresAttention && agent.attentionReason !== "finished" ? agent.attentionTimestamp : null;
  return {
    pendingPermissions: agent.pendingPermissions.length > 0,
    alertIds: [...agent.pendingPermissions.map(request => request.id), ...(unreadAlert ? [unreadAlert] : [])],
    awaitedAgents: Math.max(0, (agent.waitingOn ?? 0) - backgroundWork),
    turnId: agent.activeTurn?.turnId ?? null,
    lastMessageAt: agent.activeTurn ? agent.lastUserMessageAt : null,
    loaded: true,
  };
}

function hasActivity(activity: ChatActivity) {
  return activity.alertIds.length > 0 || activity.awaitedAgents > 0 || activity.turnId !== null;
}

// Paseo's daemon tracks tool/command approval prompts in agent.pendingPermissions without setting
// agent.attentionReason to "permission". PluginAgentSnapshot omits waitingOn, activeTurn, lastUserMessageAt, and
// attentionTimestamp. Paseo before 0.23 also omits pendingPermissions from it.
// The feed maps the id of each host's active agents to their activity. It omits agents that have none.
const chatActivityFeed: HostFeed<AgentEntry, ReadonlyMap<string, ChatActivity>> = {
  open: client => client.agents.list({
    subscribe: {},
    scope: "active",
    sort: [{ key: "status_priority", direction: "asc" }],
    page: { limit: 200 },
  }),
  empty: new Map(),
  read: entries => new Map(entries.map(entry => [entry.agent.id, chatActivityOf(entry.agent)] as const)
    .filter(([, activity]) => hasActivity(activity))),
  apply: (current, message) => {
    if (message.type !== "agent_update") return current;
    const update = message.payload;
    const agentId = update.kind === "remove" ? update.agentId : update.agent.id;
    const activity = update.kind === "remove" ? noActivity : chatActivityOf(update.agent);
    const previous = current.get(agentId) ?? noActivity;
    if (activity.alertIds.join("\u0000") === previous.alertIds.join("\u0000") && activity.pendingPermissions === previous.pendingPermissions
      && activity.awaitedAgents === previous.awaitedAgents
      && activity.turnId === previous.turnId && activity.lastMessageAt === previous.lastMessageAt) {
      return current;
    }
    const next = new Map(current);
    if (hasActivity(activity)) next.set(agentId, activity);
    else next.delete(agentId);
    return next;
  },
};

function useChatActivity(hosts: readonly PluginHostSummary[]) {
  const activityByHost = useHostFeed(hosts, chatActivityFeed);
  return React.useCallback(
    (agent: Pick<AgentRef, "hostId" | "id">) => {
      const activity = activityByHost.get(agent.hostId);
      return activity ? activity.get(agent.id) ?? noActivity : unloadedActivity;
    },
    [activityByHost],
  );
}

const adoPrStatusKey = "ado.prStatus";
// The PR states that the sidebar shows. open_failing covers failed checks and requested changes.
type PullRequestState = "draft" | "open" | "open_in_progress" | "open_failing" | "merged" | "closed";
type WorkspacePullRequest = { state: PullRequestState; label: string; unresolvedComments?: number };
type GithubPullRequest = NonNullable<NonNullable<WorkspaceEntry["githubRuntime"]>["pullRequest"]>;

// Reads live Azure DevOps PR status written by paseo-ado into workspace.metadata["ado.prStatus"].
function adoPullRequestOf(metadata: PluginWorkspaceSnapshot["metadata"]): WorkspacePullRequest | null {
  const raw = metadata?.[adoPrStatusKey];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const status = raw.status;
  if (status !== "draft" && status !== "active" && status !== "completed" && status !== "abandoned") return null;
  const state: PullRequestState = status === "completed" ? "merged"
    : status === "abandoned" ? "closed"
    : status === "draft" ? "draft"
    : raw.checksStatus === "failing" ? "open_failing"
    : raw.checksStatus === "running" ? "open_in_progress"
    : "open";
  const unresolvedComments = typeof raw.unresolvedComments === "number" && raw.unresolvedComments > 0
    ? raw.unresolvedComments : 0;
  const name = typeof raw.label === "string" && raw.label ? "Pull request " + raw.label : "Pull request";
  const description = state === "draft" ? "draft"
    : state === "merged" ? "merged"
    : state === "closed" ? "abandoned"
    : state === "open_in_progress" ? "open, checks running"
    : state === "open_failing" ? "open, checks failing"
    : "open";
  const commentsText = unresolvedComments === 1 ? ", 1 unresolved comment"
    : unresolvedComments > 1 ? ", " + unresolvedComments + " unresolved comments"
    : "";
  return { state, label: name + " " + description + commentsText, unresolvedComments };
}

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

function hasAlert(agent: PluginAgentSnapshot, activity: ChatActivity) {
  return isWaitingForInput(agent, activity.pendingPermissions)
    || (agent.requiresAttention && agent.attentionReason === "error");
}

// A chat's state when it is not on the Settled shelf. Inbox sorts by it, and ThreadRow shows it.
function activeChatState(agent: PluginAgentSnapshot, activity: ChatActivity): Exclude<ChatState, "settled"> {
  if (isWaitingForInput(agent, activity.pendingPermissions)) return "needsInput";
  if (agent.status === "error" || agent.attentionReason === "error") return "failed";
  if (agent.status === "running" || agent.status === "initializing") return "working";
  if (activity.awaitedAgents > 0) return "waiting";
  if (agent.status === "idle" && agent.attentionReason === "finished") return "done";
  return "idle";
}

type AgentMetadata = Parameters<ReturnType<ReturnType<typeof usePaseo>["agents"]["ref"]>["setMetadata"]>[0];

// A value that the sidebar stores in agent metadata. pending holds the values that are written but not yet in the chat
// snapshots. The host answers a write before it sends the chat's new metadata. A pending value stays until the chat's
// snapshot shows the same value, so the row does not show the old value between the two messages.
function useStoredValue<Value>(
  stored: (agent: PluginAgentSnapshot) => Value,
  isSame: (left: Value, right: Value) => boolean = Object.is,
) {
  const paseo = usePaseo();
  const [pending, setPending] = React.useState<ReadonlyMap<string, Value>>(new Map());
  const locks = React.useRef(new Set<string>());
  const arrived = useAgents({
    where: agent => {
      const value = pending.get(agent.ref.key);
      return value !== undefined && isSame(value, stored(agent));
    },
  });
  const clear = (keys: readonly string[]) => setPending(previous => {
    const next = new Map(previous);
    for (const key of keys) next.delete(key);
    return next.size === previous.size ? previous : next;
  });
  React.useEffect(() => {
    if (arrived.length > 0) clear(arrived.map(agent => agent.key));
  }, [arrived]);

  // Resolves to false when a write for the chat is already in progress. Rejects when the host does not store the value.
  const write = async (agent: AgentRef, value: Value, metadata: AgentMetadata) => {
    if (locks.current.has(agent.key)) return false;
    locks.current.add(agent.key);
    setPending(previous => new Map(previous).set(agent.key, value));
    try {
      await paseo.agents.ref(agent).setMetadata(metadata);
      return true;
    } catch (cause) {
      clear([agent.key]);
      throw cause;
    } finally {
      locks.current.delete(agent.key);
    }
  };

  return { pending, write };
}

type DragSnapshot = {
  target: ResizableSection;
  startHeight: number;
  maxHeight: number;
  stored: StoredSectionHeights;
  // The stored heights with the other section held at its drawn height where it could otherwise grow during the drag.
  held: StoredSectionHeights;
};

function computeDragResize({ target, startHeight, maxHeight, stored, held }: DragSnapshot, deltaY: number): StoredSectionHeights {
  const height = Math.min(Math.max(Math.round(startHeight - deltaY), MIN_SECTION_HEIGHT), maxHeight);
  // A drag that cannot move the section keeps an automatic section automatic.
  return height === startHeight ? stored : { ...held, [target]: height };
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

// The live working duration. The leading status icon shows the spinner. It shows one unit, like formatAge, so the
// text stays short. The minimum width fits "59m", so the project line does not shift while the time counts up.
function WorkingTime({ since, theme }: { since: string | null; theme: Theme }) {
  const [mounted] = React.useState(Date.now);
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const start = Date.parse(since ?? "");
  const seconds = Math.max(0, Math.floor((now - (Number.isFinite(start) ? start : mounted)) / 1000));
  const duration = seconds < 60 ? seconds + "s" : seconds < 3600 ? Math.floor(seconds / 60) + "m"
    : Math.floor(seconds / 3600) + "h";
  return <Text style={[s.small, s.time, s.workingTime, { color: workingColor(theme), fontWeight: "600" }]}>{duration}</Text>;
}

// The light blue is darker, so that small text stays readable. Paseo before 0.23 does not report the appearance.
function workingColor(theme: Theme): string {
  return theme.appearance === "light" ? "#1769bd" : "#469fff";
}

const statusIcons = {
  needsInput: ["CircleHelp", "statusWarning"],
  failed: ["CircleX", "statusDanger"],
  done: ["CircleCheck", "statusSuccess"],
  idle: ["CircleCheck", "foregroundMuted"],
  snoozed: ["CirclePause", "foregroundMuted"],
  settled: ["CircleCheck", "foregroundMuted"],
} as const satisfies Record<Exclude<ChatState, "working" | "waiting">, readonly [string, keyof Colors]>;

function StatusIcon({ state, theme }: { state: ChatState; theme: Theme }) {
  if (state === "working") return <ActivityIndicator size={13} color={workingColor(theme)} />;
  if (state === "waiting") return <Icon name="Hourglass" size={14} color={workingColor(theme)} />;
  const [name, color] = statusIcons[state];
  return <Icon name={name} size={14} color={theme.colors[color]} />;
}

// Muted for draft, success for active, the working blue while checks run, danger for failing checks
// or abandoned/closed, and paseo-ado's purple (#9270ca) for merged/completed.
function PullRequestIcon({ state, theme }: { state: PullRequestState; theme: Theme }) {
  const { colors } = theme;
  const [name, color] = ({
    draft: ["GitPullRequestDraft", colors.foregroundMuted],
    open: ["GitPullRequest", colors.statusSuccess],
    open_in_progress: ["GitPullRequest", workingColor(theme)],
    open_failing: ["GitPullRequest", colors.statusDanger],
    merged: ["GitMerge", "#9270ca"],
    closed: ["GitPullRequestClosed", colors.statusDanger],
  } satisfies Record<PullRequestState, [string, string]>)[state];
  return <Icon name={name} size={14} color={color} />;
}

function PullRequestBadge({ pullRequest, theme }: { pullRequest: WorkspacePullRequest; theme: Theme }) {
  const { colors } = theme;
  const comments = pullRequest.unresolvedComments ?? 0;
  return <View style={s.prBadge}>
    <PullRequestIcon state={pullRequest.state} theme={theme} />
    {comments > 0 && <View style={s.prComments}>
      <Icon name="MessageSquare" size={11} color={colors.statusWarning} />
      <Text style={[s.small, s.time, s.prCommentCount, { color: colors.statusWarning }]}>{comments}</Text>
    </View>}
  </View>;
}

function ShortcutBadge({ number, colors }: { number: number; colors: Colors }) {
  return <View style={[s.shortcutBadge, { backgroundColor: colors.surface2, borderColor: colors.border }]}>
    <Text style={[s.small, s.time, { color: colors.foreground }]}>{number}</Text>
  </View>;
}

type FindPullRequest = ReturnType<typeof useWorkspacePullRequests>;

// The selection state of one row. While rows are selected, a press changes the selection and does not open the row.
// showMenu opens the menu of the selection, and is null on a row that is not selected.
type RowSelect = { active: boolean; checked: boolean; press: (range: boolean) => void; showMenu: MenuState["show"] | null };
// A write of a bulk action. row is the key of the row that it changes.
type BulkTask = { row: string; run: () => Promise<unknown> };

// pendingSnooze is undefined when no snooze write is pending. Its wake time is null when a pending write wakes the chat.
function ThreadRow({ reference, shelf, pendingSettled, pendingSnooze, pendingPin, now, activity, findPullRequest, chatCountByWorkspace, knownLabels, change, snooze, pinChat, select, shortcut, view }: {
  reference: AgentRef; shelf: Shelf; pendingSettled: boolean | undefined; pendingSnooze: StoredSnooze | undefined;
  pendingPin: boolean | undefined; now: number;
  activity: ChatActivity; findPullRequest: FindPullRequest;
  chatCountByWorkspace: ReadonlyMap<string, number>; knownLabels: readonly string[];
  change: Change; snooze: Snooze; pinChat: PinChat; select: RowSelect; shortcut: number | null; view: Props;
}) {
  const agent = useAgent(reference);
  if (!agent) return null;
  // An alert can show a settled chat outside Settled, so the action follows the stored flag, not the shelf.
  const settledFlag = isSettledChat(agent, activity, pendingSettled);
  // For the same reason, Wake now follows the stored wake time.
  const wakeTime = wakeTimeOf((pendingSnooze ?? storedSnooze(agent)).until);
  const pinned = pendingPin ?? storedPinned(agent);
  const title = agent.title || "Untitled thread";
  return <ThreadCard reference={reference} workspace={agent.workspace}
    state={shelf === "settled" || shelf === "snoozed" ? shelf : activeChatState(agent, activity)} awaitedAgents={activity.awaitedAgents}
    pending={pendingSettled !== undefined} settledFlag={settledFlag} change={change} select={select} shortcut={shortcut} view={view} snooze={{
      until: wakeTime !== null && wakeTime > now ? wakeTime : null,
      available: !settledFlag && canSnooze(agent, activity),
      pending: pendingSnooze !== undefined,
      run: until => void snooze(reference, until, title),
    }}
    pin={{ pinned, pending: pendingPin !== undefined, run: () => void pinChat(reference, !pinned, title) }}
    title={title} provider={agent.provider} lastActivityAt={agent.lastActivityAt}
    chatCount={chatCountByWorkspace.get(agent.workspace.key) ?? 1} knownLabels={knownLabels}
    pullRequest={findPullRequest(agent.workspace.hostId, agent.workspace.id)} />;
}

// The row that Chats and Workspaces share. The settle button fills the end of the row, after a divider.
//   [status]  title                               | [settle]
//   [project] project name [PR] [provider] [time] |
// Only chat rows have a provider. details adds row-specific facts to the accessibility label. On a snoozed row, the
// time is the wake time and the end button wakes the row. While rows are selected, a check box replaces the end button.
// shortcut is the row number to show in the end button while Cmd is held, or null.
function SidebarRow({ kind, workspace, item, state, awaitedAgents, title, selected, age, provider, pullRequest, chatCount, knownLabels, details = [],
  onPress, settle, snooze, pin, select, shortcut, view }: {
  kind: "chat" | "workspace"; workspace: WorkspaceRef; item: PluginWorkspaceSnapshot; state: ChatState; awaitedAgents: number;
  title: string; selected: boolean; age: string; provider?: { name: string; hostId: string };
  pullRequest: WorkspacePullRequest | null; chatCount: number; knownLabels: readonly string[]; details?: (string | null)[];
  onPress: () => void; settle: MenuSettle; snooze: MenuSnooze; pin: MenuPin; select: RowSelect; shortcut: number | null; view: Props;
}) {
  const [hover, setHover] = React.useState(false);
  const [actionHover, setActionHover] = React.useState(false);
  const cardRef = React.useRef<View>(null);
  const menu = useCardMenu(cardRef, select.showMenu);
  const { colors } = view.theme;
  const compact = view.layout.compact;
  const working = state === "working";
  const snoozed = state === "snoozed";
  const marked = select.active ? select.checked : selected;
  const active = marked || hover || (!select.active && menu.open);
  const muted = (state === "settled" || snoozed) && !active;
  const attentionColor = state === "needsInput" ? colors.statusWarning
    : state === "failed" ? colors.statusDanger
    : null;
  const status = {
    settled: "Settled", snoozed: "Snoozed until " + age, needsInput: "Needs input", failed: "Failed", working: "Working",
    waiting: "Waiting for " + (awaitedAgents === 1 ? "1 agent" : awaitedAgents + " agents"), done: "Done", idle: "Idle",
  }[state];
  // A pinned row shows the pin in place of the settle button, so a click unpins the row and cannot settle it. The
  // context menu still settles it. On Snoozed and Settled rows, the button wakes or restores the row, also when pinned.
  // The pin stays while its change is pending, so the second click of a double-click cannot settle the row.
  const unpinAction = (pin.pinned || pin.pending) && !settle.settled && !snoozed ? pin : undefined;
  const actionPending = unpinAction ? unpinAction.pending : snoozed ? snooze.pending : settle.pending;
  const actionHot = actionHover && !actionPending && shortcut === null;
  const actions = kind === "chat" ? "Chat actions" : "Workspace actions";
  const projectName = item.projectDisplayName ?? NO_PROJECT_LABEL;
  const resolvedPullRequest = pullRequest ?? adoPullRequestOf(item.metadata);
  return <View ref={cardRef} style={s.card}>
    {attentionColor && <View pointerEvents="none"
      style={[s.rowFill, { backgroundColor: attentionColor, opacity: 0.16 }]} />}
    {/* The fill uses the foreground color because surface2 can equal the sidebar background, as in the Light theme. */}
    {active && <View pointerEvents="none"
      style={[s.rowFill, { backgroundColor: colors.foreground, opacity: marked ? 0.11 : 0.05 }]} />}
    {selected && <View pointerEvents="none" style={[s.activeBar, { backgroundColor: colors.foreground }]} />}
    <Pressable accessibilityRole="button"
      accessibilityLabel={[title, select.checked && "Selected", projectName, pin.pinned && "Pinned", provider?.name, status, !working && !snoozed && age, resolvedPullRequest?.label, ...details]
        .filter(Boolean).join(", ")}
      accessibilityState={{ selected: marked }}
      onPress={event => {
        const shift = isShiftPress(event);
        if (select.active || shift || isCommandPress(event)) select.press(shift);
        else onPress();
      }}
      onLongPress={menu.openNative}
      accessibilityActions={Platform.OS === "web" ? undefined : [{ name: actions, label: actions }]}
      onAccessibilityAction={event => { if (event.nativeEvent.actionName === actions) menu.openNative(); }}
      onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
      style={[s.rowBody, compact && s.rowBodyCompact, muted && s.settledMuted]}>
      <View style={s.line}>
        <View style={s.iconSlot}><StatusIcon state={state} theme={view.theme} /></View>
        <Text numberOfLines={1} style={[s.rowTitle, s.grow, { color: colors.foreground }]}>
          {title}
        </Text>
      </View>
      <View style={[s.line, s.metaLine]}>
        <View style={s.iconSlot}>
          <ProjectIconOrFolder project={item.project} size={14} color={colors.foregroundMuted} />
        </View>
        <Text numberOfLines={1} style={[s.small, s.grow, { color: colors.foregroundMuted }]}>{projectName}</Text>
        {resolvedPullRequest && <PullRequestBadge pullRequest={resolvedPullRequest} theme={view.theme} />}
        {provider && <ProviderIcon provider={provider.name} hostId={provider.hostId} size={13} color={colors.foregroundMuted} />}
        {working ? <WorkingTime since={item.status === "running" ? item.statusEnteredAt : null} theme={view.theme} />
          : <Text style={[s.small, s.time, { color: colors.foregroundMuted }]}>{age}</Text>}
      </View>
    </Pressable>
    <RowMenu key={menu.key} menu={menu} kind={kind} title={title} view={view}
      target={{ type: "row", workspace, item, knownLabels, chatCount, select: () => select.press(false) }}
      settle={settle} snooze={snooze} pin={pin} />
    {/* On hover the pin changes to a crossed-out pin, so the click reads as unpin. */}
    {select.active ? <Pressable accessibilityRole="button" accessibilityLabel={(select.checked ? "Deselect " : "Select ") + title}
      onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
      onPress={event => select.press(isShiftPress(event))}
      style={[s.action, compact && s.actionCompact, { borderLeftColor: colors.border }]}>
      {shortcut !== null ? <ShortcutBadge number={shortcut} colors={colors} />
        : <Icon name={select.checked ? "SquareCheck" : "Square"} size={16}
          color={select.checked ? colors.foreground : colors.foregroundMuted} />}
    </Pressable> : <Pressable accessibilityRole="button"
      accessibilityLabel={(unpinAction ? "Unpin " : snoozed ? "Wake " : settle.settled ? "Restore " : "Settle ") + title}
      onHoverIn={() => { setHover(true); setActionHover(true); }}
      onHoverOut={() => { setHover(false); setActionHover(false); }}
      disabled={actionPending || shortcut !== null} onPress={unpinAction ? unpinAction.run : snoozed ? () => snooze.run(null) : settle.run}
      style={[s.action, compact && s.actionCompact, muted && s.settledMuted,
        { borderLeftColor: colors.border }, actionHot && { backgroundColor: colors.border }]}>
      {shortcut !== null ? <ShortcutBadge number={shortcut} colors={colors} /> : <View style={actionPending && { opacity: 0.45 }}>
        <Icon name={unpinAction ? (actionHot ? "PinOff" : "Pin") : snoozed || settle.settled ? "Undo2" : "Check"} size={14}
          color={actionHot ? colors.foreground : colors.foregroundMuted} />
      </View>}
    </Pressable>}
  </View>;
}

function ThreadCard({ reference, workspace, state, awaitedAgents, pending, settledFlag, change, snooze, pin, select, shortcut, view, title, provider, lastActivityAt, chatCount, knownLabels, pullRequest }: {
  reference: AgentRef; workspace: WorkspaceRef; state: ChatState; awaitedAgents: number; pending: boolean; settledFlag: boolean;
  change: Change; snooze: MenuSnooze; pin: MenuPin; select: RowSelect; shortcut: number | null; view: Props; title: string; provider: string; lastActivityAt: string; chatCount: number;
  knownLabels: readonly string[]; pullRequest: WorkspacePullRequest | null;
}) {
  const item = useWorkspace(workspace);
  if (!item) return null;
  return <SidebarRow kind="chat" workspace={workspace} item={item} state={state} awaitedAgents={awaitedAgents} title={title}
    selected={view.active.agent?.key === reference.key}
    age={state === "snoozed" && snooze.until !== null ? formatWakeTime(snooze.until) : formatAge(lastActivityAt)}
    provider={{ name: provider, hostId: reference.hostId }} pullRequest={pullRequest}
    chatCount={chatCount} knownLabels={knownLabels}
    onPress={() => view.navigation.openAgent(reference)} view={view} snooze={snooze} pin={pin} select={select} shortcut={shortcut} settle={{
      settled: settledFlag, pending,
      run: () => change(reference, !settledFlag, title),
    }} />;
}

// One row per workspace: the most urgent state of its chats, and its PR.
function WorkspaceCard({ row, pending, snoozePending, now, pullRequest, chatCount, knownLabels, settleWorkspace, snoozeWorkspace, pinWorkspace, select, shortcut, view }: {
  row: WorkspaceRow; pending: boolean; snoozePending: boolean; now: number; pullRequest: WorkspacePullRequest | null;
  chatCount: number; knownLabels: readonly string[];
  settleWorkspace: (row: WorkspaceRow, settled: boolean, title: string) => Promise<boolean>;
  snoozeWorkspace: (row: WorkspaceRow, until: Date | null, title: string) => Promise<boolean>;
  pinWorkspace: (workspace: WorkspaceRef, pinned: boolean, title: string) => Promise<void>; select: RowSelect; shortcut: number | null; view: Props;
}) {
  const item = useWorkspace(row.reference);
  const targetTitle = useAgent(row.target, agent => agent.title || "Untitled thread");
  const selectedNow = React.useRef(false);
  const [pinning, setPinning] = React.useState(false);
  if (!item) return null;
  const pinned = item.pinnedAt !== null;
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
    if (stored && !settledFlag && !compact && selectedNow.current && item.project) view.navigation.openProject(item.project);
  };
  const chatText = row.chats.length === 1 ? "1 chat" : row.chats.length + " chats";
  // The row wakes when its first snoozed chat wakes, so it shows the earliest wake time.
  const snoozedChats = row.chats.filter(chat => chat.snoozedUntil !== null && chat.snoozedUntil > now);
  const wakeTime = snoozedChats.length > 0 ? Math.min(...snoozedChats.map(chat => chat.snoozedUntil ?? Infinity)) : null;
  const snoozableCount = row.chats.filter(chat => chat.snoozable).length;
  return <SidebarRow kind="workspace" workspace={row.reference} item={item} state={row.state} title={title}
    awaitedAgents={row.chats.reduce((total, chat) => total + chat.awaitedAgents, 0)}
    selected={selected}
    age={row.state === "snoozed" && wakeTime !== null ? formatWakeTime(wakeTime)
      : formatAge(item.statusEnteredAt ?? item.lastPromptAt ?? item.createdAt)}
    pullRequest={pullRequest} chatCount={chatCount} knownLabels={knownLabels}
    details={[chatText, targetTitle && "opens " + targetTitle]}
    onPress={() => view.navigation.openAgent(row.target)} select={select} shortcut={shortcut} view={view} settle={{
      settled: settledFlag, pending, chats: chatCount, run: toggleSettled,
    }} snooze={{
      until: wakeTime,
      available: row.state !== "working" && snoozableCount > 0,
      pending: snoozePending,
      chats: { snooze: snoozableCount, wake: snoozedChats.length },
      run: until => void snoozeWorkspace(row, until, title),
    }} pin={{
      pinned,
      pending: pinning,
      run: () => {
        setPinning(true);
        void pinWorkspace(row.reference, !pinned, title).finally(() => setPinning(false));
      },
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
  const activityOf = useChatActivity(hosts);
  const findPullRequest = useWorkspacePullRequests(hosts);
  const [mode, setMode] = React.useState<Mode>(loadSidebarMode);
  const [scope, setScope] = React.useState<{ key: string; name: string } | null>(null);
  const [picker, setPicker] = React.useState(false);
  const [filterHover, setFilterHover] = React.useState(false);
  const [popoverPosition, setPopoverPosition] = React.useState<{ left: number; top: number } | null>(null);
  const filterRef = React.useRef<any>(null);
  const [projectSearch, setProjectSearch] = React.useState("");
  const [workingOpen, setWorkingOpen] = React.useState(true);
  const [snoozedOpen, setSnoozedOpen] = React.useState(false);
  const [settledOpen, setSettledOpen] = React.useState(false);
  const [sectionHeights, setSectionHeights] = React.useState<StoredSectionHeights>(loadSectionHeights);
  const measuredHeightsRef = React.useRef({ sections: 0, inbox: 0, working: 0, settled: 0, settledContent: 0 });
  const dragRef = React.useRef<{ snapshot: DragSnapshot; latest: StoredSectionHeights | null } | null>(null);
  const [error, setError] = React.useState("");
  // null while no selection is in progress. A selection can be empty, for example after the last row is deselected.
  const [selection, setSelection] = React.useState<Selection | null>(null);
  const selectionMenu = useMenuState();
  const headerRef = React.useRef<View>(null);
  const exitSelection = React.useCallback(() => setSelection(null), []);
  React.useEffect(() => attachEscapeKey(selection !== null, exitSelection), [selection !== null]);
  const modeRef = React.useRef(mode);
  modeRef.current = mode;
  const activeWorkspaceRef = React.useRef(view.active.workspace);
  activeWorkspaceRef.current = view.active.workspace;
  const { pending, write: writeSettled } = useStoredValue(storedSettled);
  // A null wake time wakes the chat.
  const { pending: pendingSnooze, write: writeSnooze } = useStoredValue(storedSnooze, isSameSnooze);
  const { pending: pendingPin, write: writePinned } = useStoredValue(storedPinned);
  // The time that the shelves compare with the wake times. It changes only at a wake time or when the app returns to
  // the foreground, so the shelves do not recompute on a fixed interval.
  const [now, setNow] = React.useState(Date.now);
  const projects = useProjects({ orderBy: "displayName" });
  const pinnedWorkspaces = useWorkspaces({ where: item => item.pinnedAt !== null });
  const pinnedKeys = React.useMemo(() => new Set(pinnedWorkspaces.map(item => item.key)), [pinnedWorkspaces]);
  // Exclude background workspaces so their threads stay hidden from every shelf.
  const workspaceGroups = useWorkspaces({ where: item => !item.background, groupBy: item => item.project?.key ?? noProjectKey });
  const hasNoProjectWorkspaces = React.useMemo(
    () => workspaceGroups.some(group => group.key === noProjectKey && group.items.length > 0),
    [workspaceGroups],
  );
  const filteringNoProject = scope?.key === noProjectKey;
  const showNoProjectOption = hasNoProjectWorkspaces || filteringNoProject;
  const showProjectSearch = projects.length + (showNoProjectOption ? 1 : 0) > 5;
  const projectQuery = showProjectSearch ? projectSearch.trim().toLowerCase() : "";
  const matchingProjects = useProjects({
    orderBy: "displayName", where: project => project.displayName.toLowerCase().includes(projectQuery),
  });
  const selectedProject = scope && scope.key !== noProjectKey
    ? projects.find(project => project.key === scope.key) ?? null
    : null;
  const activeScope = selectedProject
    ? { key: selectedProject.key, name: scope!.name }
    : filteringNoProject
      ? { key: noProjectKey, name: NO_PROJECT_LABEL }
      : null;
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
  const chatCountByWorkspace = React.useMemo(() => {
    const lookup = new Map<string, number>();
    for (const group of visibleAgentGroups) lookup.set(group.key, group.items.length);
    return lookup;
  }, [visibleAgentGroups]);
  const labeledWorkspaces = useWorkspaces({
    where: item => !item.background && item.labels.length > 0,
    groupBy: item => item.labels,
  });
  const knownLabels = React.useMemo(
    () => labeledWorkspaces.map(group => group.key).filter(Boolean).sort((left, right) => left.localeCompare(right)),
    [labeledWorkspaces],
  );
  const isSettled = (agent: PluginAgentSnapshot) => isSettledChat(agent, activityOf(agent), pending.get(agent.ref.key));
  const snoozeOf = (agent: PluginAgentSnapshot) => pendingSnooze.get(agent.ref.key) ?? storedSnooze(agent);
  const wakeTime = (agent: PluginAgentSnapshot) => wakeTimeOf(snoozeOf(agent).until);
  const needsInput = (agent: PluginAgentSnapshot) =>
    isWaitingForInput(agent, activityOf(agent).pendingPermissions);
  // A chat that needs input or has an unread error stays out of the collapsed Settled shelf, so a settled chat
  // (for example a subagent settled with its workspace) cannot hide a request. The stored settle flag does not change.
  const onSettledShelf = (agent: PluginAgentSnapshot) =>
    isSettled(agent) && !hasAlert(agent, activityOf(agent));
  // For the same reason, a new alert shows a snoozed chat in the Inbox, and the stored wake time stays. An alert that
  // the chat had when the user snoozed it does not. Work also ends the snooze: the chat shows in Working at once, and
  // the effect below clears its wake time.
  const onSnoozedShelf = (agent: PluginAgentSnapshot) => {
    const activity = activityOf(agent);
    return (wakeTime(agent) ?? 0) > now && !hasWorkEndedSnooze(agent, activity)
      && !hasNewAlert(agent, activity, snoozeOf(agent));
  };
  // Paseo reports a workspace as running also while only a provider's own subagent works, for example a Claude review
  // after the main turn ended. No chat runs then, so these are the running workspaces without a running chat. A
  // background shell or a workspace script, such as a dev server, does not make a workspace running.
  const runningWorkspaces = useWorkspaces({ where: item => !item.background && item.status === "running" });
  const runningChatGroups = useAgents({
    where: agent => !agent.background && isRunning(agent),
    groupBy: agent => agent.workspace.key,
  });
  const subagentWorkspaces = React.useMemo(() => {
    const withRunningChat = new Set(runningChatGroups.map(group => group.key));
    return new Set(runningWorkspaces.map(item => item.key).filter(key => !withRunningChat.has(key)));
  }, [runningWorkspaces, runningChatGroups]);
  const chatState = (agent: PluginAgentSnapshot): ChatState => {
    if (onSettledShelf(agent)) return "settled";
    const state = activeChatState(agent, activityOf(agent));
    // The status does not tell which chat owns the subagent, so only workspace rows use it.
    if (mode === "workspaces" && state !== "needsInput" && state !== "failed"
      && subagentWorkspaces.has(agent.workspace.key)) return "working";
    return onSnoozedShelf(agent) ? "snoozed" : state;
  };
  // The later of the last activity and a passed wake time, so a chat that wakes goes to the top of the Inbox.
  const inboxTime = (agent: PluginAgentSnapshot) => {
    const activity = Date.parse(agent.lastActivityAt);
    const wake = wakeTime(agent);
    return wake !== null && wake <= now ? Math.max(activity, wake) : activity;
  };

  // One timer renews now at the next wake time. A wake time can be on a chat outside the selected project, which
  // only costs an extra render.
  const snoozedGroups = useAgents({
    where: agent => (wakeTime(agent) ?? 0) > now,
    groupBy: agent => String(wakeTime(agent)),
  });
  const nextWake = snoozedGroups.reduce((soonest, group) => Math.min(soonest, Number(group.key)), Infinity);
  React.useEffect(() => {
    if (!Number.isFinite(nextWake)) return;
    // now is a dependency, so a timer that fires before the wake time sets a new one.
    const timer = setTimeout(() => setNow(Date.now()), Math.min(Math.max(0, nextWake - Date.now()), MAX_TIMER_MS));
    return () => clearTimeout(timer);
  }, [nextWake, now]);
  // Phones pause timers in the background, so renew now when the app returns. On web, AppState follows the page
  // visibility.
  React.useEffect(() => {
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") setNow(Date.now());
    });
    return () => subscription.remove();
  }, []);
  const onShelves = (agent: PluginAgentSnapshot) => {
    // Hide background helper agents from all top-level shelves.
    if (agent.background) return false;
    // Check workspace visibility so threads in background workspaces stay hidden from every shelf.
    const projectKey = projectByWorkspace.get(agent.workspace.key);
    if (projectKey === undefined) return false;
    // Scope every shelf to the selected project.
    return !activeScope || projectKey === activeScope.key;
  };
  // A snapshot is a new object when its chat changes, so each sort and grouping finds each chat's shelf once.
  const shelfCache = new WeakMap<PluginAgentSnapshot, Shelf>();
  const shelfOfChat = (agent: PluginAgentSnapshot) => {
    let shelf = shelfCache.get(agent);
    if (shelf === undefined) {
      shelf = shelfOf(chatState(agent));
      shelfCache.set(agent, shelf);
    }
    return shelf;
  };
  const isPinned = (agent: PluginAgentSnapshot) => mode === "workspaces"
    ? pinnedKeys.has(agent.workspace.key)
    : pendingPin.get(agent.ref.key) ?? storedPinned(agent);
  const shelves = useAgents({
    where: onShelves,
    orderBy: (left, right) => {
      // Compare shelves first so each shelf can use its own order.
      const shelf = shelfOfChat(left);
      const shelfDifference = shelfOrder.indexOf(shelf) - shelfOrder.indexOf(shelfOfChat(right));
      if (shelfDifference) return shelfDifference;
      const activityOrder = right.lastActivityAt.localeCompare(left.lastActivityAt);
      const creationOrder = right.createdAt.localeCompare(left.createdAt);
      // Order settled threads by recent activity and ignore pins.
      if (shelf === "settled") return activityOrder || creationOrder;
      // Order snoozed threads by wake time, soonest first, and ignore pins.
      if (shelf === "snoozed") return (wakeTime(left) ?? 0) - (wakeTime(right) ?? 0) || creationOrder;
      const pinOrder = Number(isPinned(right)) - Number(isPinned(left));
      if (pinOrder) return pinOrder;
      const inputOrder = Number(needsInput(right)) - Number(needsInput(left));
      if (inputOrder) return inputOrder;
      // Order Inbox threads by recent activity or wake time. Working threads keep creation order, so streaming
      // output does not reorder the shelf.
      return (shelf === "inbox" ? inboxTime(right) - inboxTime(left) : 0) || creationOrder;
    },
    groupBy: shelfOfChat,
  });
  // useAgents returns refs, so the group key carries each chat's state, its settle flag, whether it can snooze, its wake
  // time, and the number of agents that it waits for.
  const chatStateGroups = useAgents({
    // Chats mode does not use these groups, so skip the work there.
    where: agent => mode === "workspaces" && onShelves(agent),
    groupBy: agent => [
      chatState(agent), Number(isSettled(agent)), Number(canSnooze(agent, activityOf(agent))),
      wakeTime(agent) ?? "", activityOf(agent).awaitedAgents,
    ].join("\u0000"),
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
    const chatInfo = new Map<string, Omit<WorkspaceChat, "reference">>();
    for (const group of chatStateGroups) {
      const [stateText, settledText, canSnoozeText, wakeText, awaitedText] = group.key.split("\u0000");
      const state = chatStates.find(entry => entry === stateText);
      if (!state) continue;
      const settled = settledText === "1";
      const info = {
        state, settled, snoozable: !settled && canSnoozeText === "1", snoozedUntil: wakeText ? Number(wakeText) : null,
        awaitedAgents: Number(awaitedText),
      };
      for (const chat of group.items) chatInfo.set(chat.key, info);
    }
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
          rows.set(reference.key, { reference, state: info.state, chats: [{ reference: chat, ...info }] });
          continue;
        }
        row.chats.push({ reference: chat, ...info });
        // "settled" is last in chatStates, so one unsettled chat (for example a new one) moves the row out of Settled.
        // "snoozed" is next to last, so one chat that is not snoozed or settled moves the row out of Snoozed.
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
    const result: Record<Shelf, WorkspaceRow[]> = { inbox: [], working: [], snoozed: [], settled: [] };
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

  // A background shell or monitor that ends starts a new turn, which would end the settle. So settle stops them.
  const stopBackgroundShells = async (agent: AgentRef) => {
    const { backgroundWork } = paseo.agents.ref(agent);
    const shells = (await backgroundWork.list()).filter(item => item.canStop && !isHostAutomation(item));
    const results = await Promise.allSettled(shells.map(item => backgroundWork.stop(item)));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  };
  // The host rejects a list request for a chat without background work, so only these chats are asked.
  const backgroundWorkByTitle = useAgents({
    where: agent => agent.backgroundWork.count > 0,
    groupBy: agent => agent.title || "Untitled thread",
  });

  // Settle also ends a snooze, so a restored chat returns to the Inbox.
  const storeSettled = async (agent: AgentRef, settled: boolean) => {
    const running = runningChatGroups.some(group => group.items.some(chat => chat.key === agent.key));
    const { turnId, lastMessageAt } = activityOf(agent);
    // When the last message time is not known, a message after now ends the settle.
    const run: SettledRun | null = settled && running
      ? { turnId, messageAt: lastMessageAt ?? new Date().toISOString() } : null;
    const stored = await writeSettled(agent, settled, {
      [settledKey]: settled || null,
      [settledRunKey]: run,
      ...(settled ? { [snoozedKey]: null, [snoozedAlertsKey]: null } : {}),
    });
    // A running turn can still use its shells, so lateShellChats stops them when the turn ends. The caller does not wait
    // for a stop: a host can take 15 seconds to confirm it, and the chat is already settled.
    const withWork = backgroundWorkByTitle.find(group => group.items.some(chat => chat.key === agent.key));
    if (stored && settled && !running && withWork) {
      void stopBackgroundShells(agent).catch(cause => setError("Settled " + withWork.key +
        ", but could not stop all of its background processes. " + (cause instanceof Error ? cause.message : String(cause))));
    }
    return stored;
  };
  const storeSnooze = (agent: AgentRef, until: Date | null) => {
    const text = until?.toISOString() ?? null;
    const alertIds = until ? [...activityOf(agent).alertIds] : [];
    return writeSnooze(agent, { until: text, alertIds }, {
      [snoozedKey]: text,
      [snoozedAlertsKey]: alertIds.length > 0 ? alertIds : null,
    });
  };
  const storePinned = (agent: AgentRef, pinned: boolean) => writePinned(agent, pinned, { [pinnedKey]: pinned || null });

  const change: Change = async (agent, settled, title) => {
    setError("");
    try {
      return await storeSettled(agent, settled);
    } catch (cause) {
      setError("Could not " + (settled ? "settle " : "restore ") + title + ". " +
        (cause instanceof Error ? cause.message : String(cause)));
      return false;
    }
  };

  // Restore clears the flag on every chat. Settle sets it only on the chats that lack it.
  const settleWorkspace = async (row: WorkspaceRow, settled: boolean, title: string) => {
    const results = await Promise.all(row.chats.filter(chat => chat.settled !== settled)
      .map(chat => change(chat.reference, settled, title)));
    return results.every(Boolean);
  };

  const snooze: Snooze = async (agent, until, title) => {
    if (title !== null) setError("");
    try {
      return await storeSnooze(agent, until);
    } catch (cause) {
      // The automatic wake has no user action to report. The chat still shows in Working, and the next client
      // that loads it tries again.
      if (title !== null) {
        setError("Could not " + (until ? "snooze " : "wake ") + title + ". " +
          (cause instanceof Error ? cause.message : String(cause)));
      }
      return false;
    }
  };

  // Snooze sets the wake time on each snoozable chat. Wake clears it on each snoozed chat.
  const snoozeWorkspace = async (row: WorkspaceRow, until: Date | null, title: string) => {
    const chats = row.chats.filter(chat => until ? chat.snoozable : chat.snoozedUntil !== null && chat.snoozedUntil > now);
    const results = await Promise.all(chats.map(chat => snooze(chat.reference, until, title)));
    return results.every(Boolean);
  };

  // A snoozed chat that starts work is no longer snoozed. Each client clears the stored wake time. The writes are
  // the same, so clients that race do no harm. The group key is the stored wake time, so a failed clear is not
  // tried again in a loop. It is tried again when the wake time changes or the client reloads. A successful clear is
  // forgotten, because the user can snooze the chat to the same wake time again.
  const runningSnoozed = useAgents({
    where: agent => hasWorkEndedSnooze(agent, activityOf(agent)) && !pendingSnooze.has(agent.ref.key) && (wakeTimeOf(storedSnooze(agent).until) ?? 0) > now,
    groupBy: agent => storedSnooze(agent).until ?? "",
  });
  const clearedSnoozes = React.useRef(new Set<string>());
  React.useEffect(() => {
    for (const group of runningSnoozed) {
      for (const reference of group.items) {
        const attempt = reference.key + "\u0000" + group.key;
        if (clearedSnoozes.current.has(attempt)) continue;
        clearedSnoozes.current.add(attempt);
        void snooze(reference, null, null).then(stored => {
          if (stored) clearedSnoozes.current.delete(attempt);
        });
      }
    }
  }, [runningSnoozed]);

  // A settled chat that starts work is no longer settled, so it goes to the Inbox when it finishes. As for snooze, each
  // client clears the stored flag and the writes are the same. A failed clear has no user action to report. It is tried
  // again only while the chat works, so a chat whose work ends first returns to Settled.
  const resumedChats = useAgents({ where: agent => hasResumed(agent, activityOf(agent)) });
  React.useEffect(() => {
    for (const reference of resumedChats) void storeSettled(reference, false).catch(() => {});
  }, [resumedChats]);

  // A chat that the user settled while it ran keeps its shells until the turn ends, also the ones that it starts after
  // the settle. Each client then stops them. A stop that another client already made fails, so failures are not shown.
  const lateShellChats = useAgents({
    where: agent => storedSettled(agent) && storedSettledRun(agent) !== null && !isRunning(agent) && agent.backgroundWork.count > 0,
  });
  React.useEffect(() => {
    for (const reference of lateShellChats) void stopBackgroundShells(reference).catch(() => {});
  }, [lateShellChats]);

  const pinChat: PinChat = async (agent, pinned, title) => {
    setError("");
    try {
      await storePinned(agent, pinned);
    } catch (cause) {
      setError("Could not " + (pinned ? "pin " : "unpin ") + title + ". " +
        (cause instanceof Error ? cause.message : String(cause)));
    }
  };

  const pinWorkspace = async (workspace: WorkspaceRef, pinned: boolean, title: string) => {
    setError("");
    try {
      await paseo.workspaces.ref(workspace).setPinned(pinned);
    } catch (cause) {
      setError("Could not " + (pinned ? "pin " : "unpin ") + title + ". " + (cause instanceof Error ? cause.message : String(cause)));
    }
  };

  const shelfCount = (shelf: Shelf) => mode === "workspaces" ? workspaceShelves[shelf].length
    : shelves.find(group => group.key === shelf)?.items.length ?? 0;
  const workingCount = shelfCount("working");
  const workingShown = workingCount > 0 && workingOpen;
  const shelfOpen: Record<Shelf, boolean> = { inbox: true, working: workingOpen, snoozed: snoozedOpen, settled: settledOpen };
  // target is the chat that the row opens.
  const visibleRows = shelfOrder.filter(shelf => shelfOpen[shelf]).flatMap(shelf => mode === "workspaces"
    ? workspaceShelves[shelf].map(row => ({ key: row.reference.key, target: row.target }))
    : shelves.find(group => group.key === shelf)?.items.map(chat => ({ key: chat.key, target: chat })) ?? []);
  const visibleKeys = visibleRows.map(row => row.key);
  const showShortcuts = useRowShortcuts(index => {
    const row = visibleRows[index];
    if (row) view.navigation.openAgent(row.target);
  });
  const shortcutOf = (key: string) => {
    const index = showShortcuts ? visibleKeys.indexOf(key) : -1;
    return index >= 0 && index < 9 ? index + 1 : null;
  };
  React.useEffect(() => {
    setSelection(previous => previous && keepVisibleRows(previous, visibleKeys));
  }, [visibleKeys.join("\u0000")]);

  // useAgents returns refs, so the group key carries what the bulk actions need to know about each selected chat.
  const rowKeyOf = (agent: PluginAgentSnapshot) => mode === "workspaces" ? agent.workspace.key : agent.ref.key;
  const selectedChats = useAgents({
    where: agent => selection !== null && selection.keys.has(rowKeyOf(agent)) && onShelves(agent),
    groupBy: agent => [
      rowKeyOf(agent), Number(isSettled(agent)), Number(canSnooze(agent, activityOf(agent))), Number(isPinned(agent)), wakeTime(agent) ?? "",
    ].join("\u0000"),
  }).flatMap(group => {
    const [row, settled, snoozable, pinned, wake] = group.key.split("\u0000");
    return group.items.map(reference => ({
      reference, row, settled: settled === "1", snoozable: settled !== "1" && snoozable === "1", pinned: pinned === "1",
      snoozedUntil: wake && Number(wake) > now ? Number(wake) : null,
    }));
  });
  const selectedWorkspaceKeys = new Set(selectedChats.map(chat => workspaceByAgent.get(chat.reference.key)));
  const selectedWorkspaces = workspaceGroups.flatMap(group => group.items).filter(item => selectedWorkspaceKeys.has(item.key));
  // Archive also stops the chats of these workspaces that are not selected.
  const runningInSelectedWorkspaces = useAgents({
    where: agent => isRunning(agent) && selectedWorkspaceKeys.has(agent.workspace.key) && workspaceByAgent.has(agent.ref.key),
  }).length;

  // Ends the selection at once, like the row actions, and then runs all writes. When some fail, it shows the first
  // reason and selects their rows again, unless the user started another selection or changed the mode meanwhile.
  // Resolves to true when all writes were stored.
  const runSelected = async (verb: string, unit: string, tasks: readonly BulkTask[]) => {
    exitSelection();
    setError("");
    const results = await Promise.allSettled(tasks.map(task => task.run()));
    const failures = results.flatMap((result, index) =>
      result.status === "rejected" ? [{ row: tasks[index].row, cause: result.reason as unknown }] : []);
    if (failures.length === 0) return true;
    if (modeRef.current === mode) setSelection(previous => previous ?? selectRows(failures.map(failure => failure.row)));
    const { cause } = failures[0];
    setError(`Could not ${verb} ${failures.length} of ${tasks.length} ${unit}. ` + (cause instanceof Error ? cause.message : String(cause)));
    return false;
  };

  // Like one row: settle the chats that are not settled, or restore them all when every chat is settled.
  const allSettled = selectedChats.length > 0 && selectedChats.every(chat => chat.settled);
  const settleSelected = async () => {
    const stored = await runSelected(allSettled ? "restore" : "settle", "chats", selectedChats
      .filter(chat => chat.settled === allSettled)
      .map(chat => ({ row: chat.row, run: () => storeSettled(chat.reference, !allSettled) })));
    // Like one workspace row: settling the open workspace on desktop leaves it. See WorkspaceCard.
    const open = activeWorkspaceRef.current;
    if (!stored || allSettled || mode !== "workspaces" || view.layout.compact || !open || !selectedWorkspaceKeys.has(open.key)) return;
    const project = projects.find(entry => entry.key === projectByWorkspace.get(open.key));
    if (project) view.navigation.openProject(project);
  };

  // A working row does not offer Snooze, also when some of its chats are idle. A waiting row does.
  const workingRows = new Set(mode === "workspaces" ? workspaceShelves.working
    .filter(row => row.state === "working").map(row => row.reference.key) : []);
  const snoozableChats = selectedChats.filter(chat => chat.snoozable && !workingRows.has(chat.row));
  const snoozedChats = selectedChats.filter(chat => chat.snoozedUntil !== null);
  const snoozeSelected = (until: Date | null) => runSelected(until ? "snooze" : "wake", "chats",
    (until ? snoozableChats : snoozedChats).map(chat => ({ row: chat.row, run: () => storeSnooze(chat.reference, until) })));

  // Pin the rows that are not pinned, or unpin them all when every row is pinned.
  const allPinned = selectedChats.length > 0 && selectedChats.every(chat => chat.pinned);
  const pinSelected = () => mode === "workspaces"
    ? runSelected(allPinned ? "unpin" : "pin", "workspaces", selectedWorkspaces
      .filter(workspace => pinnedKeys.has(workspace.key) === allPinned)
      .map(workspace => ({ row: workspace.key, run: () => paseo.workspaces.ref(workspace).setPinned(!allPinned) })))
    : runSelected(allPinned ? "unpin" : "pin", "chats", selectedChats
      .filter(chat => chat.pinned === allPinned)
      .map(chat => ({ row: chat.row, run: () => storePinned(chat.reference, !allPinned) })));

  const archiveSelected = async (force: boolean): Promise<ArchiveBlocked | null> => {
    setError("");
    const tasks = selectedWorkspaces.map(workspace => ({
      // In Chats mode keep a representative chat row selected when a workspace stays unarchived.
      row: selectedChats.find(chat => workspaceByAgent.get(chat.reference.key) === workspace.key)?.row ?? workspace.key,
      workspace,
    }));
    const results = await Promise.allSettled(tasks.map(task => archiveWorkspace(paseo, task.workspace, force)));
    const blockedRows: string[] = [];
    const warnings: string[] = [];
    const errors: { row: string; cause: unknown }[] = [];
    results.forEach((result, index) => {
      const { row } = tasks[index];
      if (result.status === "rejected") {
        errors.push({ row, cause: result.reason });
      } else if (result.value) {
        blockedRows.push(row);
        for (const message of result.value) {
          if (!warnings.includes(message)) warnings.push(message);
        }
      }
    });
    if (blockedRows.length === 0 && errors.length === 0) {
      exitSelection();
      return null;
    }
    const failure = errors.length === 0 ? null : `Could not archive ${errors.length} of ${tasks.length} workspaces. `
      + (errors[0].cause instanceof Error ? errors[0].cause.message : String(errors[0].cause));
    // Keep only the warned rows selected, so "Archive anyway" forces them and not the rows that failed.
    // The dialog shows the failure next to the warnings.
    const remaining = warnings.length > 0 ? blockedRows : errors.map(error => error.row);
    if (modeRef.current === mode) setSelection(selectRows(remaining));
    if (warnings.length > 0) return { warnings, error: failure };
    throw new Error(failure!);
  };

  const selectedCount = selection?.keys.size ?? 0;
  const selectedUnit = mode === "workspaces" ? "workspace" : "chat";
  const selectionSettle: MenuSettle = {
    settled: allSettled, chats: mode === "workspaces" ? selectedChats.length : undefined,
    pending: selectedChats.some(chat => pending.has(chat.reference.key)), run: () => void settleSelected(),
  };
  const selectionSnooze: MenuSnooze = {
    until: snoozedChats.length > 0 ? Math.min(...snoozedChats.map(chat => chat.snoozedUntil ?? Infinity)) : null,
    available: snoozableChats.length > 0,
    pending: selectedChats.some(chat => pendingSnooze.has(chat.reference.key)),
    chats: { snooze: snoozableChats.length, wake: snoozedChats.length, total: selectedChats.length },
    run: until => void snoozeSelected(until),
  };
  const showSelectionMenu = (snoozeTimes: boolean) =>
    selectionMenu.show(getPopoverPosition(headerRef.current, 232, 300), snoozeTimes);
  const selectOf = (key: string): RowSelect => {
    const checked = selection?.keys.has(key) ?? false;
    return {
      active: selection !== null, checked, showMenu: checked ? selectionMenu.show : null,
      press: range => setSelection(previous => range ? selectRange(previous, key, visibleKeys) : toggleRow(previous, key)),
    };
  };

  const resizable = Platform.OS === "web" && !view.layout.compact;
  const snoozedCount = shelfCount("snoozed");

  const captureDragSnapshot = (target: ResizableSection): DragSnapshot => {
    const { sections, inbox, working, settled, settledContent } = measuredHeightsRef.current;
    const held = { ...sectionHeights };
    // A stored height can be taller than the drawn one when the sidebar is short.
    if (target === "settled" && workingShown && held.working !== null) held.working = Math.round(working);
    // An automatic Settled section that is short of space would grow as Working shrinks, and the Working handle would
    // not follow the pointer.
    const settledSqueezed = inbox <= MIN_SECTION_HEIGHT + 1
      && settled + 1 < Math.min(settledContent, sections * AUTO_SECTION_SHARE);
    if (target === "working" && settledOpen && (held.settled !== null || settledSqueezed)) held.settled = Math.round(settled);
    const startHeight = Math.round(target === "working" ? working : settled);
    return {
      target,
      startHeight,
      maxHeight: startHeight + Math.max(0, Math.floor(inbox - MIN_SECTION_HEIGHT)),
      stored: sectionHeights,
      held,
    };
  };

  const beginResize = (target: ResizableSection) => {
    dragRef.current = { snapshot: captureDragSnapshot(target), latest: null };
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

  // The snapshot does not apply after a section opens or closes.
  React.useEffect(finishResize, [workingShown, settledOpen]);

  const commitHeights = (next: StoredSectionHeights) => {
    setSectionHeights(next);
    saveSectionHeights(next);
  };

  const resetSection = (target: ResizableSection) => {
    commitHeights({ ...sectionHeights, [target]: null });
  };

  const stepResize = (target: ResizableSection, deltaY: number) => {
    commitHeights(computeDragResize(captureDragSnapshot(target), deltaY));
  };

  const drawerStyle = (height: number | null) => !resizable ? s.drawer
    : height === null ? s.drawerAuto
    : [s.drawerSized, { flexBasis: height }];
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
      pinWorkspace={pinWorkspace}
      chatCount={chatCountByWorkspace.get(row.reference.key) ?? row.chats.length} knownLabels={knownLabels}
      pullRequest={findPullRequest(row.reference.hostId, row.reference.id)}
      pending={row.chats.some(chat => pending.has(chat.reference.key))}
      snoozeWorkspace={snoozeWorkspace} now={now} select={selectOf(row.reference.key)} shortcut={shortcutOf(row.reference.key)}
      snoozePending={row.chats.some(chat => pendingSnooze.has(chat.reference.key))} />)
    : shelves.find(group => group.key === shelf)?.items.map(reference =>
    <ThreadRow key={reference.key} reference={reference} shelf={shelf} pendingSettled={pending.get(reference.key)}
      pendingSnooze={pendingSnooze.get(reference.key)} pendingPin={pendingPin.get(reference.key)} now={now} snooze={snooze}
      activity={activityOf(reference)} findPullRequest={findPullRequest}
      chatCountByWorkspace={chatCountByWorkspace} knownLabels={knownLabels}
      change={change} pinChat={pinChat} select={selectOf(reference.key)} shortcut={shortcutOf(reference.key)} view={view} />);

  return <View testID="thread-inbox-layout"
    style={[s.panel, view.layout.compact && s.panelCompact]}>
    <View ref={headerRef} style={[s.sectionHeader, { minHeight: view.layout.compact ? 40 : 32 }]}>
      {selection ? <SelectionBar count={selectedCount} settleLabel={allSettled ? "Restore" : "Settle"}
        canSnooze={selectionSnooze.available && !selectionSnooze.pending}
        canAct={selectedChats.length > 0 && !selectionSettle.pending} compact={view.layout.compact} colors={colors}
        onSnooze={() => showSelectionMenu(true)} onSettle={selectionSettle.run} onMore={() => showSelectionMenu(false)}
        onExit={exitSelection} /> : <>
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
      {activeScope ? <View ref={filterRef} style={[s.filterChip, { backgroundColor: colors.surface2, borderColor: colors.border }]}>
        <Pressable accessibilityRole="button"
          accessibilityLabel={"Filter by project, " + activeScope.name}
          accessibilityState={{ expanded: picker }} onPress={togglePicker} hitSlop={{ top: 5, bottom: 5 }}
          style={[s.filterChipTrigger, view.layout.compact && s.filterChipTriggerCompact]}>
          <Icon name="ListFilter" size={12} color={colors.foregroundMuted} />
          <Text numberOfLines={1} style={[s.filterChipLabel, { color: colors.foreground }]}>{activeScope.name}</Text>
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
      </>}
    </View>
    {selection && <RowMenu key={selectionMenu.key} menu={selectionMenu} kind={selectedUnit} view={view}
      title={selectedCount + " " + selectedUnit + (selectedCount === 1 ? "" : "s")}
      target={{
        type: "selection", workspaces: selectedWorkspaces, runningCount: runningInSelectedWorkspaces,
        archive: archiveSelected,
        chatCount: selectedWorkspaces.reduce((count, workspace) => count + (chatCountByWorkspace.get(workspace.key) ?? 0), 0),
      }}
      settle={selectionSettle} snooze={selectionSnooze}
      pin={{
        pinned: allPinned, pending: selectedChats.some(chat => pendingPin.has(chat.reference.key)), run: () => void pinSelected(),
      }} />}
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
              selected={!activeScope} compact={view.layout.compact} colors={colors} onPress={() => { setScope(null); closePicker(); }} />}
            {showNoProjectOption && (!projectQuery || NO_PROJECT_LABEL.toLowerCase().includes(projectQuery)) && <PopoverOption
              icon={<Icon name="Folder" size={16} color={colors.foregroundMuted} />} label={NO_PROJECT_LABEL}
              selected={filteringNoProject} compact={view.layout.compact} colors={colors}
              onPress={() => { setScope({ key: noProjectKey, name: NO_PROJECT_LABEL }); closePicker(); }} />}
            {matchingProjects.map(project => <ProjectChoice key={project.key} project={project} compact={view.layout.compact} colors={colors}
              selected={selectedProject?.key === project.key} pick={name => { setScope({ key: project.key, name }); closePicker(); }} />)}
            {matchingProjects.length === 0 && projectQuery !== "" && !"all projects".includes(projectQuery)
              && !(showNoProjectOption && NO_PROJECT_LABEL.toLowerCase().includes(projectQuery)) &&
              <Text style={[s.message, { color: colors.foregroundMuted }]}>No matching projects</Text>}
            {projects.length === 0 && !showNoProjectOption && <Text style={[s.message, { color: colors.foregroundMuted }]}>No projects</Text>}
          </ScrollView>
        </View>
      </View>
    </Modal>
    <View style={s.sections} onLayout={event => { measuredHeightsRef.current.sections = event.nativeEvent.layout.height; }}>
      <ScrollView
        style={s.inboxScroll}
        contentContainerStyle={s.list}
        keyboardShouldPersistTaps="handled"
        onLayout={event => { measuredHeightsRef.current.inbox = event.nativeEvent.layout.height; }}
      >
        {rows("inbox")}
      </ScrollView>
      {!!error && <Text accessibilityRole="alert" accessibilityLiveRegion="polite"
        style={[s.message, { color: colors.statusDanger }]}>{error}</Text>}
      {workingCount > 0 && <>
        {resizable && workingOpen && renderHandle("working", "Resize Working section")}
        <ShelfButton label="Working" count={workingCount} open={workingOpen} toggle={() => setWorkingOpen(open => !open)} view={view} />
        {workingOpen && <ScrollView
          style={drawerStyle(sectionHeights.working)}
          contentContainerStyle={s.list}
          onLayout={event => { measuredHeightsRef.current.working = event.nativeEvent.layout.height; }}
        >{rows("working")}</ScrollView>}
      </>}
      {snoozedCount > 0 && <>
        <ShelfButton label="Snoozed" count={snoozedCount} open={snoozedOpen} toggle={() => setSnoozedOpen(open => !open)} view={view} />
        {snoozedOpen && <ScrollView
          style={drawerStyle(null)}
          contentContainerStyle={s.list}
          keyboardShouldPersistTaps="handled"
        >{rows("snoozed")}</ScrollView>}
      </>}
      {resizable && settledOpen && renderHandle("settled", "Resize Settled section")}
      <ShelfButton label="Settled" count={settledCount} open={settledOpen} toggle={() => setSettledOpen(open => !open)} view={view} />
      {settledOpen && <ScrollView
        style={drawerStyle(sectionHeights.settled)}
        contentContainerStyle={s.list}
        keyboardShouldPersistTaps="handled"
        onLayout={event => { measuredHeightsRef.current.settled = event.nativeEvent.layout.height; }}
        onContentSizeChange={(_width, height) => { measuredHeightsRef.current.settledContent = height; }}
      >
        {rows("settled")}
        {settledCount === 0 && <Text style={[s.message, { color: colors.foregroundMuted }]}>
          {"No settled " + (mode === "workspaces" ? "workspaces" : "chats") + (activeScope ? (filteringNoProject ? " without a project" : " in this project") : "")}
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
  rowFill: { ...StyleSheet.absoluteFillObject, borderRadius: 6 },
  activeBar: { position: "absolute", left: 0, top: 6, bottom: 6, width: 3, borderRadius: 2 },
  settledMuted: { opacity: 0.7 },
  rowBody: { flex: 1, minWidth: 0, gap: 2, paddingLeft: 8, paddingRight: 8, paddingVertical: 6 },
  rowBodyCompact: { paddingVertical: 10 },
  line: { flexDirection: "row", alignItems: "center", minHeight: 20, gap: 6 },
  metaLine: { minHeight: 18 },
  // The status icon and the project icon share this column, so the title and project name start together.
  iconSlot: { width: 14, height: 14, alignItems: "center", justifyContent: "center" },
  // One weight for every state, so the title does not shift when the row opens or its status changes.
  rowTitle: { fontSize: 14, lineHeight: 20, fontWeight: "500" },
  prBadge: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 },
  prComments: { flexDirection: "row", alignItems: "center", gap: 2 },
  prCommentCount: { fontWeight: "600" },
  time: { fontVariant: ["tabular-nums"] },
  workingTime: { minWidth: 24, textAlign: "right" },
  segment: { flexDirection: "row", borderRadius: 7, borderWidth: StyleSheet.hairlineWidth, padding: 2 },
  segmentOption: { minHeight: 22, paddingHorizontal: 9, borderRadius: 5, justifyContent: "center" },
  segmentOptionCompact: { minHeight: 32, paddingHorizontal: 12 },
  small: { fontSize: 11, lineHeight: 16 },
  // The settle zone fills the full row height at the end of the row. The divider and the hover background mark it
  // as a separate button. The fixed width keeps the dividers of all rows in line. Compact layouts use the 44pt target.
  action: { alignSelf: "stretch", alignItems: "center", justifyContent: "center", width: 38,
    borderLeftWidth: StyleSheet.hairlineWidth, borderTopRightRadius: 6, borderBottomRightRadius: 6 },
  actionCompact: { width: 44 },
  shortcutBadge: { minWidth: 20, alignItems: "center", paddingHorizontal: 4, borderRadius: 5, borderWidth: StyleSheet.hairlineWidth },
  toggle: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, borderTopWidth: StyleSheet.hairlineWidth },
  label: { fontSize: 12, fontWeight: "500" },
  sections: { flex: 1, minHeight: 0 },
  // The drawers shrink before the Inbox list drops below one row.
  inboxScroll: { flex: 1, minHeight: MIN_SECTION_HEIGHT, minWidth: 0 },
  resizeAnchor: { height: 0, zIndex: 10, overflow: "visible" },
  resizeHitArea: { position: "absolute", top: -4, left: 0, right: 0, height: 9, justifyContent: "center" },
  resizeLine: { height: 2, backgroundColor: "transparent" },
  drawer: { flexGrow: 0, flexShrink: 1, maxHeight: "40%" },
  // Desktop drawers. The large flexShrink makes automatic drawers give up their space before a section that the user
  // has resized.
  drawerAuto: { flexGrow: 0, flexShrink: 1000, minHeight: MIN_SECTION_HEIGHT, maxHeight: `${AUTO_SECTION_SHARE * 100}%` },
  drawerSized: { flexGrow: 0, flexShrink: 1, minHeight: MIN_SECTION_HEIGHT },
  message: { padding: 8, fontSize: 12 },
});

export default function contribute(client: PluginClientContext) {
  // The view uses the row actions, so add them first.
  const removeRowShortcuts = addRowShortcuts(client);
  const removeView = client.addSidebarView({ id: "inbox", title: "T3-Sidebar", Component: Inbox });
  return () => {
    void removeView();
    removeRowShortcuts();
  };
}
