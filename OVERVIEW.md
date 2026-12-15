T3-Sidebar displays Paseo chats in an inbox sidebar with project filtering, a working section, and a settled section.

The Chats list shows every chat, including subagents. Agents started as background agents stay hidden. A settled chat that needs input or has an unread error shows outside Settled until you handle it.

Use the Chats / Workspaces toggle to show one row per chat or one row per workspace. A workspace row shows the most urgent state of its chats. Selecting it opens the most recently active chat in that state. When chats need input, it opens the chat that asked, or of several, the one with the oldest last activity. That is usually the one that has waited longest. Settling a workspace row settles all of its chats. If that workspace is open on desktop, the project's New workspace screen opens. On mobile, the sidebar stays open.

Use the checkmark on a chat to settle it. Settled chats remain accessible in the Settled section and can be restored. Chat and workspace rows use the same two-line layout: a status icon, the title, and a pull request icon, then the project name. Chat rows also show the provider icon. The time shows at the end of the project line. The checkmark fills the end of the row, after a divider. A pinned workspace row shows a pin in place of the checkmark. A click on the pin unpins the workspace. Settle a pinned workspace from its menu. Chat rows of a pinned workspace show a small pin beside the project name.

In the Inbox and Working sections, rows of pinned workspaces come first, then rows that need input. Inbox rows then show the most recent activity first. Working rows show the newest chat first, so streaming output does not move them. Settled rows show the most recent activity first and ignore pins.

Requires Paseo 0.21.2 or later. Select T3-Sidebar under Settings > Sidebar. Navigation and chat search use Paseo's standard sidebar controls.

The plugin reads projects, workspaces, pull request state, and agent status and metadata from connected Paseo hosts. It stores a settlement flag in agent metadata on the owning host. Filter and display choices are held in the client session. The plugin makes no external network requests.
