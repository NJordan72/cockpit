---
"cockpit": minor
---

Local Shell panes now detect `claude`, `codex`, and `agy` started by hand and return to plain Shell tracking when the agent exits. Cockpit prepends a `claude` shim in `~/.cockpit/agents/bin/claude` to local Shell `PATH` without editing `~/.claude/settings.json`, sets `AGY_CLI_OSC7501=on` across panes, and watches Shell output for OSC 7501 status reports. Local Codex panes also tail `~/.codex/sessions/` JSONL logs to populate the Activity **Log** and **Files** tabs with commands, file changes, and line counts. Remote Claude Code panes read the tail of Claude's remote transcript over non-interactive SSH to show conversation titles and context-window token counts. Interrupting a turn with Esc clears working state after about a second, denied permissions log `<tool> denied`, and plans turned down without approval show as **Rejected**.
