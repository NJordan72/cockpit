---
"cockpit": minor
---

Added YOLO mode and per-member model and reasoning effort overrides for cross-harness agent teams. Enable **YOLO (skip approvals)** in the New Agent Team dialog to launch Claude Code and Antigravity CLI with `--dangerously-skip-permissions` and Codex with `--dangerously-bypass-approvals-and-sandbox`, and set an optional **Model** and **Effort** (`low`, `medium`, `high`, `xhigh`, `max`) on each member row. Settings persist in `team.json` so restarts, session restores, and reopened panes keep them, and model/effort flags now also work for Antigravity CLI and Codex (`-c model_reasoning_effort=...` when explicitly set).
