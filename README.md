# T3-Sidebar

<img src="assets/sidebar.png" alt="T3-Sidebar with private chat details covered" width="400">

A sidebar for Paseo with project filtering, working chats, and a settled shelf.

## What's new in 1.1.0

- Right-click a chat to open its context menu; left-click to open the chat.
- Settle or restore a chat, copy its workspace path, and manage workspace names, pins, labels, and archiving from the menu.
- Removed the sidebar divider lines for a cleaner layout.

Install from this repository with `paseo plugin install git:safouane2de-del/paseo-T3-Sidebar`, then select T3-Sidebar in Settings > Sidebar.

The checkmark settles a chat. Restore it from the Settled section. The Settled list and count follow the project filter.

The Chats list shows every chat, including subagents. Agents started as background agents stay hidden. A settled chat that needs input or has an unread error shows outside Settled until you handle it.

Use the Chats / Workspaces toggle in the header to switch between one row per chat and one row per workspace. A workspace row shows the most urgent state of its chats and the state of its pull request. Selecting a workspace row opens the most recently active chat in that state. When chats need input, it opens the chat that asked, or of several, the one with the oldest last activity. That is usually the one that has waited longest. Settling a workspace settles all of its chats. If that workspace is open on desktop, the project's New workspace screen opens. On mobile, the sidebar stays open. A new chat in a settled workspace moves the workspace back out of Settled.

Chat and workspace rows use the same two-line layout. The first line shows a status icon, the title, and the pull request icon of the workspace. The second line shows the project. Chat rows also show the provider icon. The second line ends with the time since the last activity, or the working time. The settle button fills the end of the row, after a divider, and gets its own background on hover. A pinned workspace row shows a pin in place of the settle button. A click on the pin unpins the workspace. Settle a pinned workspace from the menu. Chat rows of a pinned workspace show a small pin beside the project name.

In the Inbox and Working sections, rows of pinned workspaces come first, then rows that need input. Inbox rows then show the most recent activity first. Working rows show the newest chat first, so streaming output does not move them. Settled rows show the most recent activity first and ignore pins.

The status icon shows needs input, done, failed, working, idle, or settled. The pull request icon shows a draft, an open pull request with checks passing (green), running (blue), or failing or changes requested (red), a merged pull request (purple), or a closed pull request (red). A row without a pull request shows no pull request icon.

On desktop, right-click a chat for actions including settling, copying its workspace path, renaming or pinning its workspace, editing workspace labels, and archiving its workspace. Workspace actions affect all chats in that workspace. Left-click opens the chat. Workspace rows have the same menu. Their settle action settles every chat in the workspace.

Requires Paseo 0.21.2 or later. The sidebar relies on Paseo's built-in sidebar header and navigation controls. It stores settlement in agent metadata on the originating host and reads project, workspace, pull request, and agent data from connected hosts.

The initial sidebar design was informed by bb-plugin-t3sidebar, whose license is included in LICENSE.upstream.
