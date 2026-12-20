---
"cockpit": minor
---

Tabs without a custom name now display the active terminal's OSC 0/2 title (with spinner prefixes stripped), and renamed tabs carry their name into Sessions, macOS notifications, the toolbar, plan dialogs, the HUD, and the command palette. Panes opened in background tabs size their PTY from workspace and split geometry before starting instead of starting at 80×24. Dragging a tab near the left or right edge scrolls overflowing tab bars, and switching tabs scrolls the active tab into view. Terminals gain a full right-click menu (Copy, Paste, Send selection to agent…, Find…, Clear terminal, Split right, Split down, Open folder in editor), hover tooltips on URLs, file paths, and OSC 8 links, and a `terminal.macOptionIsMeta` setting to toggle whether macOS Option acts as Meta.
