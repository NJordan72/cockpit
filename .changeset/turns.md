---
"cockpit": minor
---

Added a **Turns** tab to the Activity panel. It lists what each prompt changed in the checkout, for Claude Code, Codex, and Antigravity CLI. Click a turn to review only its diff, ask another agent to review it, or put the files back to how they were before it (Cockpit asks first, and you can undo it). Snapshots are kept in `~/.cockpit/turns`, never in your repository. Turn it off in Settings > General or with `"turns": false`.
