# T3-Sidebar

<img src="assets/sidebar.png" alt="T3-Sidebar with private chat details covered" width="400">

A sidebar for Paseo with project filtering, working chats, snoozed chats, and a settled shelf.

## What's new in 1.1.0

- Right-click a chat to open its context menu; left-click to open the chat.
- Settle or restore a chat, copy its workspace path, and manage workspace names, pins, labels, and archiving from the menu.
- Removed the sidebar divider lines for a cleaner layout.

Install from this repository with `paseo plugin install git:safouane2de-del/paseo-T3-Sidebar`, then select T3-Sidebar in Settings > Sidebar.

The checkmark settles a chat. Restore it from the Settled section. The Settled list and count follow the project filter.

The Chats list shows every chat, including subagents. Agents started as background agents stay hidden. A settled chat that needs input or has an unread error shows outside Settled until you handle it. A settled chat that starts work moves to Working and is no longer settled. A chat that you settle while it works stays settled until it gets new work, for example a new message or a report from a subagent. If no sidebar is open while a settled chat works, the chat stays settled. Settling a chat also stops the background shells and monitors that it started, such as a dev server, because their end would start the chat again. If the chat is working, they stop when its turn ends, while a sidebar is open. Restore does not start them again. Heartbeats, pull request watches, terminals, and workspace scripts keep running.

Snooze a chat or workspace from its menu to set it aside until a time: 1 hour, 3 hours, tomorrow at 9 AM, next Monday at 9 AM, or a date and time that you pick. Snoozed rows go to the collapsed Snoozed section above Settled, show when they wake, and come back to the top of the Inbox at that time. The undo button on a snoozed row, or Wake now in its menu, wakes it early. A request for input or an unread error that the chat already has when you snooze it stays snoozed with it. A new request or error shows the snoozed chat in the Inbox until you handle it. A snoozed chat that starts work moves to Working, and its snooze ends. If no sidebar is open while a snoozed chat works, the chat stays snoozed until its wake time. Snoozing a workspace snoozes each of its chats that is not settled or working. Settling a chat ends its snooze.

Select several rows to change them together. On desktop, Shift+click or Cmd+click (Ctrl+click on Windows and Linux) a row to start, then Shift+click another row to select the range. On a phone, long-press a row and choose Select. While rows are selected, a click or tap selects or deselects a row. The bar above the list, or the menu of a selected row, can snooze, wake, settle, restore, pin, unpin, or archive the selected rows. Escape or the X clears the selection. Snooze skips chats that are settled or working. Archive takes the whole workspace of each selected row, also its chats that are not selected. Rows that go out of view, for example in a section that you collapse, are deselected.

In the Paseo desktop app, hold Cmd (Ctrl on Windows and Linux) to show a number in place of the button at the end of the first nine rows. Press Cmd with the number to open that row. Rows count from top to bottom across the open sections. On Windows and Linux, a focused terminal keeps these keys. Change or remove the keys in Settings > Shortcuts, for example to use Cmd with a number for another action, because the row keys win over other actions. The numbers always show the default keys, also after you change them.

Use the Chats / Workspaces toggle in the header to switch between one row per chat and one row per workspace. A workspace row shows the most urgent state of its chats and the state of its pull request. Selecting a workspace row opens the most recently active chat in that state. When chats need input, it opens the chat that asked, or of several, the one with the oldest last activity. That is usually the one that has waited longest. Settling a workspace settles all of its chats. If that workspace is open on desktop, the project's New workspace screen opens. On mobile, the sidebar stays open. A new chat in a settled workspace moves the workspace back out of Settled.

A workspace row also shows in Working while only a subagent of a chat runs, for example a review that the main agent started before its turn ended. A snoozed workspace row shows in Working for that time, and its snooze stays. A chat that waits for other agents to report back shows in Working with an hourglass, also when those agents are in another workspace. A snoozed chat that waits stays in Snoozed. Workspace scripts and background shells, such as a dev server, do not move the chat or workspace that started them to Working.

Chat and workspace rows use the same two-line layout. The first line shows a status icon and the title. The second line shows the project and the pull request badge of the workspace. Chat rows also show the provider icon. The second line ends with the time since the last activity, or the working time. The settle button fills the end of the row, after a divider, and gets its own background on hover. A pinned row shows a pin in place of the settle button. A click on the pin unpins the row. Settle a pinned row from the menu.

Chats and workspaces have separate pins. The menu of a chat row pins the chat, and the menu of a workspace row pins the workspace. Chat pins order the Chats list, and workspace pins order the Workspaces list. Only T3-Sidebar shows chat pins.

In the Inbox and Working sections, pinned rows come first, then rows that need input. Inbox rows then show the most recent activity first. Working rows show the newest chat first, so streaming output does not move them. Snoozed and Settled rows ignore pins. Snoozed rows show the soonest wake time first, and Settled rows show the most recent activity first.

The status icon shows needs input, done, failed, working, waiting for other agents, idle, snoozed, or settled. The pull request badge shows a draft (muted), an open pull request with checks passing (green), running (blue), or failing or changes requested (red), a merged pull request (purple), or a closed or abandoned pull request (red). For Azure DevOps pull requests published by `paseo-ado` in workspace metadata, the badge also shows the unresolved comment count when greater than zero. A row without a pull request shows no pull request badge.

On desktop, right-click a chat for actions including settling, snoozing, copying its workspace path, pinning the chat, renaming its workspace, editing workspace labels, and archiving its workspace. Workspace actions affect all chats in that workspace. Left-click opens the chat. Workspace rows have the same menu, but pin the workspace. Their settle action settles every chat in the workspace.

Requires Paseo 0.21.2 or later. The sidebar relies on Paseo's built-in sidebar header and navigation controls. It stores settlement, chat pins, and snooze wake times in agent metadata on the originating host and reads project, workspace, pull request, and agent data from connected hosts.

The initial sidebar design was informed by bb-plugin-t3sidebar, whose license is included in LICENSE.upstream.
