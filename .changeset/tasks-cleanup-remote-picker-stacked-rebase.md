---
"cockpit": minor
---

The Tasks panel adds **Clean up…**, a guided review panel grouped by repository for removing finished Cockpit worktrees, external or `.claude/worktrees/` worktrees, missing worktree metadata, and merged local branches while skipping dirty, active, or unpushed work. The start screen and `Cmd+T` picker add an SSH host and remote directory picker parsed from `~/.ssh/config` (with `Include` support, freeform `user@host`, direct `host:~/path` entry, and a **Remote path** / **Copy local dir** toggle for remote presets). When a pull request under a stacked Run item merges, Cockpit automatically runs `git rebase --onto` once the worktree is clean and idle, retargets the item's open pull request to the default branch, and aborts cleanly on conflict with **Ask agent to resolve rebase** in the item menu.
