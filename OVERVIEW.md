T3-Sidebar displays Paseo chats in an inbox sidebar with project filtering, a working section, a snoozed section, and a settled section.

The Chats list shows every chat, including subagents. Agents started as background agents stay hidden. A settled chat that needs input or has an unread error shows outside Settled until you handle it.

Use the Chats / Workspaces toggle to show one row per chat or one row per workspace. A workspace row shows the most urgent state of its chats. Selecting it opens the most recently active chat in that state. When chats need input, it opens the chat that asked, or of several, the one with the oldest last activity. That is usually the one that has waited longest. Settling a workspace row settles all of its chats. If that workspace is open on desktop, the project's New workspace screen opens. On mobile, the sidebar stays open.

Snooze a chat or workspace row from its menu to set it aside until a time: 1 hour, 3 hours, tomorrow at 9 AM, next Monday at 9 AM, or a date and time that you pick. Snoozed rows go to the collapsed Snoozed section above Settled. They show when they wake, and the soonest to wake is first. When the time passes, the row returns to the top of the Inbox. Use the undo button on a snoozed row, or Wake now in its menu, to wake it early. A snoozed chat that needs input or has an unread error shows in the Inbox until you handle it. A snoozed chat that starts work moves to Working, and its snooze ends. Snoozing a workspace row snoozes each of its chats that is not settled or working. Settling a chat ends its snooze.

Select several rows to change them together. On desktop, Shift+click a row to start, then Shift+click another row to select the range. On a phone, long-press a row and choose Select. While rows are selected, a click or tap selects or deselects a row. The bar above the list, or the menu of a selected row, can snooze, wake, settle, restore, pin, unpin, or archive the selected rows. Escape or the X clears the selection. Snooze skips chats that are settled or working. Archive takes the whole workspace of each selected row, also its chats that are not selected. Rows that go out of view, for example in a section that you collapse, are deselected.

In the Paseo desktop app, hold Cmd (Ctrl on Windows and Linux) to show a number in place of the button at the end of the first nine rows. Press Cmd with the number to open that row. Rows count from top to bottom across the open sections. Change the keys in Settings > Shortcuts.

Use the checkmark on a chat to settle it. Settled chats remain accessible in the Settled section and can be restored. Chat and workspace rows use the same two-line layout: a status icon, the title, and a pull request icon, then the project name. Chat rows also show the provider icon. The time shows at the end of the project line. The checkmark fills the end of the row, after a divider. A pinned row shows a pin in place of the checkmark. A click on the pin unpins the row. Settle a pinned row from its menu.

Chats and workspaces have separate pins. Pin a chat or a workspace from the menu of its row. Chat pins order the Chats list, and workspace pins order the Workspaces list. Only T3-Sidebar shows chat pins.

In the Inbox and Working sections, pinned rows come first, then rows that need input. Inbox rows then show the most recent activity first. Working rows show the newest chat first, so streaming output does not move them. Snoozed and Settled rows ignore pins. Snoozed rows show the soonest wake time first, and Settled rows show the most recent activity first.

Requires Paseo 0.21.2 or later. Select T3-Sidebar under Settings > Sidebar. Navigation and chat search use Paseo's standard sidebar controls.

The plugin reads projects, workspaces, pull request state, and agent status and metadata from connected Paseo hosts. It stores a settlement flag, a chat pin, and a snooze wake time in agent metadata on the owning host. Filter and display choices are held in the client session. The plugin makes no external network requests.
