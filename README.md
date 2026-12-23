# Cockpit

[![check](https://github.com/NJordan72/cockpit/actions/workflows/check.yml/badge.svg)](https://github.com/NJordan72/cockpit/actions/workflows/check.yml)

A macOS app for running Claude Code, Codex, and Antigravity CLI side by side. Each agent runs in
its own terminal with its usual interface, and Cockpit adds what goes around
them: tabs, splits, and presets; a status for every pane (working, needs
input, done) with notifications; tasks, which give each agent a branch and a
git worktree of its own; an Activity panel that shows what each agent
read, changed, and ran, turn by turn; search over every past conversation with
any of them; and a sidebar of sandboxed widgets that can call out to services
like Shortcut. Layouts arrange the window, and themes style it.

It's a personal project, built around one person's setup. It runs on Apple
silicon Macs. It was built with Claude Code. Planned work and known gaps are
in [issues](https://github.com/NJordan72/cockpit/issues).

## Install

Download the `.dmg` from the
[latest release](https://github.com/NJordan72/cockpit/releases/latest), open
it, and drag Cockpit to Applications.

Releases from 0.3.0 on are signed with a Developer ID and notarized by Apple,
so they open like any other app. 0.2.0 isn't: the first time you open it,
macOS says it can't verify the app. Click **Done**, then open
**System Settings > Privacy & Security**, scroll down to the message about
Cockpit, and click **Open Anyway**.

### Updates

Cockpit checks for a new release a minute after it opens and every four hours
after that, and downloads it in the background. When the download is done,
it asks whether to restart into the new version. A restart closes every
terminal and ends what's running in it, so the dialog says how many terminals
are open and how many agents are working or waiting for you. When any are,
**Later** is the default. **Later** installs the update the next time you quit
Cockpit, and **Cockpit > Restart to Install** asks again. To check right away,
choose **Cockpit > Check for Updates…**.

Updates need a release signed with the same Developer ID as the copy you're
running, so 0.2.0, which has no updater, and builds from source don't update
themselves. Install 0.3.0 or later from the release page once, and updates
come by themselves after that.

### From source

Requires macOS, [mise](https://mise.jdx.dev), and Xcode Command Line Tools
(for the `node-pty` native build). `mise install` sets up the bun and Node
versions pinned in `mise.toml`; Node matches the version inside Electron.

```sh
mise install
bun install
```

`postinstall` downloads the Electron binary and rebuilds `node-pty` against
Electron's ABI. If the terminal fails to start after an Electron upgrade, run
`bun run postinstall` again.

## Run

```sh
bun run dev     # electron-vite dev server with hot reload
bun run build   # production build into out/
bun run start   # run the production build
```

Panes run their commands through a login shell (`$SHELL -l`), so `claude`,
`codex`, `agy`, and anything else on your login PATH work as usual.

Each pane's environment sets `TERM=xterm-256color`, `COLORTERM=truecolor`,
and `TERM_PROGRAM=Cockpit`. It also sets `CLAUDE_CODE_FORCE_SYNC_OUTPUT=1`:
Claude Code doesn't recognize Cockpit, so without it Claude redraws without
synchronized output and flickers. Only Claude Code reads it, so shell panes
get it too, and a `claude` started by hand there redraws the same way.

## Start screen

Cockpit opens on a list of your projects: the folders in `~/dev`, plus recent
directories elsewhere, most recently used first. "Used" counts a Cockpit pane
started there, and Claude Code, Codex, or Antigravity CLI run there from
anywhere. Cockpit reads when each last wrote to its transcripts in
`~/.claude/projects/`, its session logs in `~/.codex/sessions/`, and the
folder's latest conversation in `~/.gemini/antigravity-cli/conversations/`.
Each row says which agent ran last and how long ago.

The switch at the top picks the agent (`Tab` flips it), and `Enter` or a click
opens the selected project in a new tab with that agent. The switch remembers
the agent you launched last. Type to filter, type a path starting with `~`
or `/`, or type `host:~/path` to open a remote directory directly. Click
**SSH remote…** (or switch between **Remote path** and **Copy local dir** when
a remote preset is chosen) to pick a host from `~/.ssh/config` (including
`Include` files) or enter any `user@host` and remote directory. The switch
lists every preset with a command (Claude Code, Codex, and Antigravity CLI by
default).

If the last session left tabs open, **Restore last session** brings them back
fresh, and when any of those tabs ran an agent, **Restore & resume** brings
them back with their previous conversations resumed (`claude --resume <id>` for
Claude Code panes whose session id was captured, `codex resume --last` for
Codex, and `agy --continue` for Antigravity CLI, falling back cleanly to a
fresh session if a conversation no longer exists). Launching a project starts
fresh, and the old layout is gone. Closing the last tab returns to the start
screen.

## Past conversations

Press Cmd+Shift+F, or click **Search conversations…** on the start screen, to
search what you and your agents have said in any project: your prompts, the
agents' replies, conversation titles, and folder names. Every word has to
appear somewhere in the conversation, in any order and in any case. Put words
in "quotes" to keep them together. With nothing typed, the dialog lists your
latest conversations.

The arrow keys go through the results, and the preview shows the conversation
around the match. `Enter` resumes it in a new tab, with the same agent and in
the folder it ran in; `Shift+Enter` opens it in a split. A conversation that's
marked **open** is in a pane already, and `Enter` goes there. `Tab` switches
between agents, and **Only _project_** keeps to the focused pane's repository
and its tasks.

Cockpit reads the agents' own files when you search: `~/.claude/projects/`,
`~/.codex/sessions/`, and `~/.gemini/antigravity-cli/history.jsonl`. It writes
no index. What it read stays in memory until a minute after the dialog closes.
Some things aren't searched:

- Tool calls and their output, subagents' own transcripts, and text that Claude
  Code adds to a conversation itself, such as skills and reminders.
- Antigravity CLI's replies. Its log has only what you typed.
- Conversations on remote machines.

You can read a conversation whose folder is gone, but not resume it.

## Tabs, splits, presets

`Cmd+T` opens a picker: choose a preset with `Tab` (Shell, Claude Code, Codex,
Antigravity CLI by default), pick a directory (the current pane's, then the
start screen's list), and press `Enter`. Type to filter, type a path starting
with `~` or `/`, type `host:~/path`, or switch from **Local dir** to **SSH
remote** to pick an SSH host and remote directory. Split keys open the same
picker, starting in the focused pane's directory and preset. Drag a tab along
the tab bar to move it. When tabs overflow, dragging near the left or right
edge scrolls the tab bar, and switching tabs scrolls the active tab into view.
Double-click any split divider between panes to reset them to equal sizes.

Right-click a tab to rename it, give it a color strip, or pin it to the right
end of the tab bar (double-click also renames; an empty name goes back to the
automatic one). When a tab has no custom name, it displays the active
terminal's OSC 0/2 title (with spinner prefixes stripped) instead of its
automatic preset and folder name. Renaming a tab names its pane in the Sessions
list, macOS notifications, the toolbar, plan dialogs, the HUD, and the command
palette. Pinned tabs stay together on the right, have no close button, and are
numbered after the others for Cmd+1 … Cmd+9. Use them for tabs that run one
job for a long time, named for that job.

When tabs come from more than one project, the funnel after `+` filters them by
folder: uncheck a folder, or pick **Show only**, to hide its tabs. A tab's
folder is the one under `projectsDir` it started in (`~/dev/cockpit` for a
shell opened in `~/dev/cockpit/src`), or its directory outside `projectsDir`.
Paths using `~` and full home paths (such as `/Users/me/dev`) normalize to the
same folder, so the filter groups tabs consistently regardless of how
`projectsDir` is written. Pinned tabs always show, and so does the active tab,
in italics, while its folder is hidden. The tab shortcuts skip hidden tabs, the
button counts them, and opening a new tab in a hidden folder shows that folder
again. Each window keeps its own filter. In macOS full screen, the top bar
reclaims the space left for the window traffic lights.

The layout (tabs, splits, sizes, each pane's preset, directory, and last Claude
Code session id) is saved to `~/.cockpit/config.json` for each window, and the
start screen offers to restore it fresh or with **Restore & resume** on
relaunch. Processes and scrollback are not restored; each pane starts its
preset in the directory it was last in. Panes created in background tabs (such
as during Restore last session or Runs) calculate their initial terminal
dimensions from the workspace and split geometry before starting, avoiding an
80×24 reflow when you switch to them. When a pane's process exits, the pane
shows the exit status; press `Enter` to restart it.

A pane can also show a web page: Cmd+L (or Web in the toolbar) takes a URL, a
bare host (`example.com`, `localhost:5173`), or a file path
(`/Users/me/deck/dist/index.html`). The pane has back, forward, reload, an
address field, and ↗ to open the page in your browser. Pages run sandboxed
with no access to Cockpit. Browser permissions (camera, microphone,
notifications, and device access) are denied, `http(s)` pages cannot navigate
or redirect to `file:` URLs, cookies stay in their own partition, new windows
open in your browser, and pages reopen on restore where you left them. Cmd+R
reloads the focused page, and Cmd+L focuses the address field when a web pane
is active. The Cmd+T picker's Web option lists the 20 pages most recently
loaded in web panes; type to filter them, or type a new address.

A pane can also review a branch's diff: `Cmd+Shift+G` (or **± Diff** in the
toolbar), the **Tasks** panel's right-click menu (**Review diff** / **Review
diff in split**), or the **Activity** panel's **Git** and **Files** tabs open a
`review` pane. It shows changes since the branch's merge-base with the remote's
default branch plus uncommitted and untracked files, collapses large or binary
files, and refreshes as files change (`Cmd+R` refreshes on demand). When the
pane is narrower than 680 px, the file sidebar collapses automatically (toggle
it with **▾ Files** / **▸ Files**). Press `j` and `k` to move between files,
`n` and `p` to step through hunks, and `Cmd+F` or `/` to filter by file name or
diff content. Click any line (or `Shift+click` a range) to add a draft comment,
then click **Send to agent** (or **▾** to choose another agent pane) to format
all draft comments with their file, line range, and code excerpt into one
prompt. If the target agent is working, the prompt queues and sends
automatically once it becomes idle. The **vs origin/main ▾** button in the
header switches from the whole branch to what a single agent turn changed (see
[Turns](#turns)). Draft comments stay with the view they were made in.

When a terminal pane prints a local dev-server URL (`http(s)://localhost:<port>`,
`127.0.0.1:<port>`, or `[::1]:<port>`), Cockpit shows a clickable `:port` pill in
the toolbar and on the matching row in Sessions and Tasks. Clicking the pill opens
a split web pane beside that terminal (or focuses one already showing that origin).
When two different panes or worktrees advertise the same port, the pill highlights
in yellow with a warning tooltip naming the other pane. Detected ports clear when
the pane exits or is cleared.

| Key (default)       | Action                                      |
| ------------------- | ------------------------------------------- |
| Cmd+T               | New tab (picker)                            |
| Cmd+Shift+T         | New shell tab, no agent, in the same dir    |
| Cmd+Shift+N         | New task (see [Tasks](#tasks))              |
| Cmd+Shift+M         | New agent team (see [Teams](#teams))        |
| Cmd+Shift+J         | Run a [quick command](#quick-commands)      |
| Cmd+Shift+Enter     | Queue a [follow-up](#follow-ups)            |
| Cmd+Shift+F         | Search [conversations](#past-conversations) |
| Cmd+P               | Open the command palette                    |
| Cmd+Shift+U         | Jump to next waiting or done agent          |
| Cmd+L               | Open a web page (new tab, or ⇧⏎ to split)   |
| Cmd+R               | Reload the focused web page                 |
| Cmd+D / Cmd+Shift+D | Split right / down (picker)                 |
| Cmd+W               | Close pane (last pane: tab)                 |
| Cmd+Shift+Backspace | Clear pane: restart its preset fresh        |
| Cmd+Shift+R         | Resume: pick an old session for the pane    |
| Cmd+Shift+E         | Open the pane's project in your editor      |
| Cmd+Shift+G         | Open a diff review pane for the branch      |
| Cmd+Shift+P         | Read the pane's plan (see [Plans](#plans))  |
| Cmd+F               | Find in the focused terminal pane           |
| Cmd+Alt+Arrow       | Move focus between panes                    |
| Cmd+Shift+] / [     | Next / previous tab                         |
| Cmd+1 … Cmd+9       | Go to tab                                   |
| Cmd+B               | Hide or show every panel but the terminals  |
| Cmd+,               | Open Settings                               |

The toolbar along the bottom of the window shows the focused pane: its status,
preset (or renamed tab or Claude Code conversation title), directory, git
branch with commits ahead and behind and the number of changed files,
context-window pressure bar (with token count and percentage, shifting amber at
70% and red at 85%, plus one-click **Compact** and **Fresh** actions when
elevated), and a Plan button once its agent has proposed a plan (see
[Plans](#plans)). Its buttons open a new tab, a plain shell tab (no agent) in
the focused pane's directory, a new [task](#tasks), a new [agent team](#teams),
a [quick command](#quick-commands), the command palette (`Cmd+P`, which
fuzzy-searches open sessions, tasks, runs, teams, quick commands, slash
commands, layouts, themes, and app actions including **Open settings**,
**New agent team**, **Search conversations**, **Follow up**, **Review diff**,
**Find in pane**, **Next attention**, **Reload page**, and **Compare agents**,
with optional `>` commands and `@` sessions prefixes), split right or down,
clear the pane, settings (`Cmd+,`), and hide or show the panels, and its menu
switches layouts.
When the window narrows, secondary toolbar buttons collapse into a **⋯**
overflow menu. Clear ends the pane's process and starts its preset again in
the same directory, with a new terminal and an empty status, activity log, and
file list; the old conversation stays in the agent's own history. Resume
does the same, but starts the agent at its own list of past sessions in that
directory (`claude --resume`, `codex resume`) so you can pick one up again.
Antigravity CLI has no flag for its list, so Resume continues the directory's
latest conversation (`agy --continue`); type `/resume` there to pick another.
Editor opens the focused pane's project, which is its git repository or, outside
one, its directory, with the `editor` command from `config.json` (see
[Config](#config)). Hover a button to see its shortcut. The toolbar stays put
when Cmd+B hides the panels, so the Panels button can bring them back.

## Agent awareness

Every pane has a status: **idle**, **working**, **needs input**, **done**
(finished a turn you haven't looked at), or **exited**. A tab shows a dot for
the most urgent status among its panes (idle gets none), and the **Sessions**
panel shows every pane with its status, Claude Code's
title for the conversation, and a context-window pressure bar next to its token
count (amber at 70%, red at 85%). Click a session to jump to it, or right-click
(or click **Compact** when pressure is elevated) to send `/compact` or open a
fresh pane in the same directory. Press `Cmd+Shift+U` (or click the **N waiting**
badge that appears in the toolbar when any pane needs input) to jump to the oldest
pane waiting for input across windows and background runs, or the oldest done
pane when none are waiting; pressing it again cycles through the queue. In the
Sessions panel, a waiting pane also offers inline **Approve** (Enter), **Deny**
(Esc), **Reply**, and **Focus** actions (and the same on right-click) so simple
prompts can be answered without leaving your current tab. When a pane goes to needs input or done while
Cockpit's window isn't focused, macOS shows a notification; clicking it
focuses that pane. The Dock icon's badge counts the panes that need you.

How each kind of pane is followed:

- **Claude Code** (a preset whose command starts with `claude`): Cockpit adds
  `--settings ~/.cockpit/agents/claude-settings.json`, which registers hooks
  (SessionStart, UserPromptSubmit, PreToolUse, PermissionRequest, PostToolUse,
  Notification, Stop, and a few more) that run `~/.cockpit/agents/cockpit-hook`.
  The script sends each hook's payload to a Unix socket under
  `~/.cockpit/run/` and prints nothing, so Claude behaves exactly as before.
  These hooks add to your own; `~/.claude/settings.json` isn't touched.
  Claude holds hooks back in a folder you haven't trusted yet.
- **Codex** (a command starting with `codex`, 0.163.0 or later): Codex
  reports in [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status)
  sequences in any terminal when it's working, waiting for you, or back at
  its prompt, and Cockpit reads them from the pane's output. Cockpit passes
  no `-c` settings, so Codex keeps its shared background server and its
  sessions show up in `codex agents`. For local Codex panes, Cockpit also tails
  the session's JSONL log in `~/.codex/sessions/` (without editing
  `~/.codex/config.toml`) to fill the Activity **Log** and **Files** tabs.
  Codex doesn't say when a turn is done, or what it's asking, so a turn counts
  as done when Codex goes back to its prompt after a prompt you sent (or the
  first prompt of a new task), and its notifications say only that it's waiting
  or done. The few seconds Codex spends loading when it starts don't count as a
  turn.
- **Antigravity CLI** (a command starting with `agy`, 1.4.0 or later): Cockpit
  sets `AGY_CLI_OSC7501=on` in every pane's environment, so agy reports in
  [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status)
  sequences when it's working, waiting for you (with the command it wants to
  run or the question it's asking), done (with its last message), or failed,
  and Cockpit reads them from the pane's output. agy reads hooks only from
  `~/.gemini/config/hooks.json`, a trusted folder's `.agents/hooks.json`, and
  plugins, none of which Cockpit edits, so those reports are all it gets.
- **Anything else**: a pane that keeps printing for a second is working, and
  one that has been quiet for a few seconds is idle. Typing and redraws after
  a resize don't count.

A dialog counts as answered when you press Enter, Esc, or a number key (which
picks that option in Claude Code's and agy's dialogs), or when the tool call it asked
about finishes, and a reminder Claude sends after you answered doesn't bring
needs input back.

Local Shell panes also detect `claude`, `codex`, and `agy` started by hand.
Cockpit prepends a small shim (`~/.cockpit/agents/bin/claude`) to `PATH` in
local Shell panes so interactive `claude` runs pass Cockpit's `--settings`
hooks without editing `~/.claude/settings.json`. Non-interactive calls,
subcommands such as `claude mcp`, and invocations with an explicit `--settings`
flag pass through untouched. Cockpit also watches Shell panes for OSC 7501
status reports from `codex` and `agy`. When the agent exits, the pane returns
to plain Shell tracking. Running an agent by hand after typing `ssh` in a Shell
pane still gets the output heuristic only; pick a remote host in the launcher
or use a preset with a `host` instead (see [Remote machines](#remote-machines)).

Pressing `Esc` to interrupt a turn clears working state after about a second of
quiet output, and local Claude Code panes also listen to OSC 7501 status so
interrupted turns settle promptly. When you deny a permission prompt or turn
down a proposed plan, Cockpit infers the denial or rejection on the next
prompt, failure, or idle turn, logs `<tool> denied` in Activity, and marks the
plan **Rejected**.

### Remote machines

A preset with a `host` runs its command on that machine over ssh, in the
preset's `cwd` there:

```jsonc
{ "id": "box", "name": "Claude on box", "command": "claude", "cwd": "~/src", "host": "me@box" }
```

You can also connect to any SSH host without writing a preset first. Click
**SSH remote…** on the start screen, switch from **Local dir** to **SSH
remote** in the `Cmd+T` picker, or type `host:~/path` directly in either filter
box to choose a `Host` parsed from `~/.ssh/config` (including `Include` files)
or enter any `user@host` with a remote directory (`~/dev/repo` or `/srv/app`).
Reopening or restoring a layout reconnects to the same `host:dir`
automatically.

`host` is anything `ssh` takes as a destination, including a `Host` from
`~/.ssh/config`, so keys, ports, and jump hosts are set there. Cockpit runs
`ssh -t <host>`, which runs the command through the remote user's login shell
(`$SHELL -lc`) so it sees the PATH their profile sets. zsh reads `~/.zprofile`
in that shell but not `~/.zshrc`, so if `claude` is only on the PATH from
`~/.zshrc`, the pane ends with `command not found`; add the PATH line to
`~/.zprofile` too. Nothing is installed on the remote machine.

- **Claude Code** reports in OSC 7501 sequences once its terminal answers its
  probe (2.1.295 and later), and Cockpit answers in remote panes, so the status
  works with nothing forwarded. For the Activity panel and plans, Cockpit also
  forwards its event socket with `ssh -R` to `/tmp/cockpit-<session>.sock` on
  the remote machine and passes the hooks inline to `--settings`, each calling
  the remote `curl`. This needs the server's `AllowStreamLocalForwarding`
  (on by default). If the server refuses, ssh prints a warning and the agent
  runs anyway, with status but no Activity.
- **Codex** and **Antigravity CLI** get the same flags and environment as a
  local pane, and report through the terminal the same way.
- Every remote pane, shell panes included, gets `CLAUDE_CODE_FORCE_SYNC_OUTPUT=1`
  in the ssh command, since the remote shell doesn't inherit the local
  environment. `TERM` crosses with ssh; `COLORTERM` and `TERM_PROGRAM` don't.

A remote pane has no branch, PR pane, tasks, commands list, or file links,
since its directory is on the other machine. Remote Claude Code panes do show
conversation titles and context-window token counts in Sessions, the toolbar,
and the HUD by reading the tail of Claude's remote transcript over
non-interactive SSH (`BatchMode=yes` with SSH connection sharing, backing off
if the host cannot be reached). When the connection drops, ssh exits and the
pane shows that it ended, like any other process; Clear starts it again.

When a remote preset is selected in the start screen or `Cmd+T` picker, switch
between **Remote path** (open a directory already on that host) and **Copy
local dir** (copy a local directory over first). Picking a local directory in
**Copy local dir** copies it into `~/.cockpit/remote/<this Mac's name>` on the
remote machine, away from your files there and from other machines' copies,
then the agent starts in the copy: on a Mac named `studio`, `~/dev/app` goes to
`~/.cockpit/remote/studio/dev/app` there, and `/srv/app`, outside your home
folder, to `~/.cockpit/remote/studio/root/srv/app`. The name is the hostname
up to its first dot. The copy uses rsync over ssh and shows in the pane. It
leaves out what each `.gitignore` ignores (so `node_modules` stays behind) and
files that are newer on the remote machine, and it never deletes anything
there. It only goes one way: changes the agent makes stay on the remote
machine. Restarting the pane or restoring the layout reopens the same remote
directory without copying again. Picking your home folder opens the preset's
`cwd` instead, without copying. The remote machine needs rsync.

Notifications need macOS to allow them for the app. The unsigned development
build (`bun run dev`, `bun run start`) runs as "Electron", which macOS 27
refuses ("UNErrorDomain error 1"); Cockpit then bounces the Dock icon instead
and logs a warning once.

Set `COCKPIT_AGENT_LOG=/path/to/file` to log every agent event and what it
did to the pane's status (event names and statuses only; no payloads or
message text).

## Follow-ups

What you type into a working agent becomes part of the turn it's on. A
follow-up waits until that turn is over. Press Cmd+Shift+Enter, or right-click
a session and choose **Follow up…**, and write the next prompt. Follow-ups go
out one per finished turn, so a chain like "fix the bug", `/code-review`, "open
a pull request" runs without you watching. Pick several agents in the dialog to
send them all the same prompt, each when its own turn finishes. An agent that's
at its prompt gets it right away.

A turn that fails, on a usage limit for example, or that you stop holds the
rest back until you click **Carry on** in the dialog, since they were written
for work that didn't happen. Nothing is sent while an agent is asking for
something, while subagents it started in the background are still running, while
there's text in its prompt that you haven't sent, or during kids mode.

Cockpit sees the keys you press, not what's in the agent's prompt, so sometimes
it can't tell whether the prompt is empty: after the Up arrow brings back an
earlier prompt, after you stop Claude Code before it answered (it puts your
prompt back), or after a command such as `/model` that may still have a menu
open. The follow-up waits then, and the dialog says why. Look at the agent, and
click **Send now** if its prompt is empty.

The number waiting shows on the session's row and in the toolbar (⇥, or ⏸ when
held back). Click the toolbar's to see them, remove one, or send one now. They
live in memory, so closing the pane or quitting Cockpit drops them. Widgets
never see them.

## Activity

The **Activity** panel under the Sessions list shows what the focused pane's
agent has been doing. Click a session to switch to it. The panel has five
tabs, each with a count:

- **Log**: one line per event, newest at the bottom. It lists sessions
  starting and ending, your prompts, tool calls with their command or file,
  permission requests, failures, subagents starting and finishing,
  notifications, and finished turns. Calls made inside a subagent are marked
  ↳. Click a line to read all of it, such as a multi-line command or Claude's
  whole reply. **Events** and **Tools** filter the list, and the filter box
  narrows entries by tool name, command, file path, or text.
- **Turns**: what each prompt changed in the checkout. See [Turns](#turns).
- **Files**: the files the agent read or changed, most recent first, with lines
  added and removed. `A` marks a new file, `M` an edited one, and `R` one that
  was only read. Click a changed file in the repository to open its diff, or a
  read-only or external file to open it in your editor.
- **Agents**: the subagents Claude started, with the description Claude gave
  each one, its tool calls, how long it ran, and the first line of its result.
  `bg` marks a subagent that ran in the background.
- **Git**: the branch, how far it is ahead of or behind its upstream, changed
  and untracked files, and the last five commits. Cockpit reads them from the
  directory the agent works in (a shell's current directory, for Shell panes)
  a second after the agent does something, every 10 seconds while the panel
  shows, and when the window comes forward.

Claude Code panes fill every tab from the hooks that drive their status plus
SubagentStart and SubagentStop. Local Codex panes (both presets and
hand-started in a Shell pane) combine OSC 7501 status with
`~/.codex/sessions/` JSONL logs to fill **Log** (shell commands, file reads,
edits, writes, deletes, and failed commands) and **Files** (with added and
removed line counts from patches), leaving only **Agents** empty. Antigravity
CLI panes log turn starts, turn ends, and waiting prompts from OSC 7501, so
their **Files** and **Agents** tabs stay empty. **Turns** works for all three.
Shell panes only have Git, and other panes' turns in the same checkout, until
an agent starts in them. The log is kept in memory, never written to disk, and
never shown to widgets. Each pane keeps its newest 1,000 entries until the pane
closes or Cockpit quits.

Drag the line under the panel to resize it, or fold it with ▾. Its size, tab,
and folded state are saved with the layout (see [Themes and
layouts](#themes-and-layouts)). When no widget below it takes up height, the
panel fills its column.

Right-click a line in the Log for what you can do with it:

- A Bash or Shell call: **Copy command** copies the whole command. **Run in a
  new terminal** opens a Shell tab in the directory the agent ran it in and
  runs it there, as if you had pasted it at the prompt. If that directory is
  gone, the tab says so and runs nothing.
- A Read, Edit, Write, or Delete call: **Open in editor** or **Copy path**.
  Files in the Files and Git tabs have the same menu, plus the prompts in
  `itemActions.file` (see [Right-click prompts](#right-click-prompts)).
- An ExitPlanMode call: **Show plan** opens that plan (see [Plans](#plans)),
  and **Open in editor** and **Copy path** act on the plan file.
- One of your prompts: save it as a slash command (see below), or copy it.

### Turns

The **Turns** tab has a row for each prompt an agent worked on in the focused
pane's checkout, newest first, with how long it took and the files and lines
that changed meanwhile. Cockpit compares the files on disk instead of reading
the agent's tool calls, so it works the same for Claude Code, Codex, and
Antigravity CLI, and changes made by shell commands count too. So does
anything you or another agent changed in that checkout during the turn.
Antigravity CLI doesn't say what the prompt was, so its turns are listed under
the pane's name.

Click a turn to see its diff in a review pane beside the terminal, where you can
comment on lines and send them to an agent as usual. The focus stays on the
terminal, so you can click through one turn after another. Right-click a turn
to:

- **Ask another agent to review** it, in a running pane or a new split.
- **Copy prompt**.
- **Put files back to before this turn…** Cockpit asks first, listing the files
  it will write and delete, and asks again if there's more of that by the time
  you answer. It undoes later turns in the checkout too, and anything you
  changed since. Only files change: commits, branches, and what's staged stay
  as they are. The files as they were are kept first and get a row of their own
  (↺), so you can undo it the same way until Cockpit quits. Nothing is put back
  while an agent is working in that checkout, or while a merge, rebase,
  cherry-pick, or revert there is unfinished.

Cockpit leaves a file alone when it can't be sure what was in it before the
turn, or whether it was there at all, and the question names it. That's the case
for files that git ignores, files too large to keep, and files that go through a
git filter other than Git LFS, unless they had changes that weren't committed.

To do this, Cockpit saves the checkout's files before and after each turn in
`~/.cockpit/turns`. It writes nothing to your repository. Files over 50 MB are
left out, and so are untracked files that git ignores, that are over 5 MB, or
past the first 2,000 or 200 MB of them. The row's tooltip says how many were
left out. When one checkout's copies take up more than 500 MB, its oldest turns
lose theirs, and can't be shown or put back any more. The list lasts until
Cockpit quits, and the saved files are deleted the next time it starts. Folders
outside a git repository have no turns, and neither do remote panes. To turn
this off, clear **Keep track of what each agent turn changes** in Settings, or
set `turns` to `false` in `config.json`.

### Plans

When Claude Code finishes planning and asks you to approve its plan, Cockpit
keeps a copy for the rest of the session. A **▤ Plan** button appears in the
toolbar for that pane. Its mark is yellow while the plan waits for your answer,
green once you approve it, and muted red if you reject it. Click it, or press
Cmd+Shift+P, to read the plan over the window as formatted Markdown. Esc or a
click outside closes it.

The plan view shows when Claude proposed the plan, whether you approved it,
and how many rounds it took if you asked for changes. **Ask another agent…**
sends the plan Markdown with a review prompt to another open agent pane or to a
new split in the same directory running a chosen agent preset. **Open** opens
the plan file (`~/.claude/plans/<name>.md`) in your editor, and **Copy** copies
the Markdown; right-click for the same and to copy a selection. A session that
made more than one plan shows a count on the button and **1 of 2 ▾** to pick
another.

### Cross-agent handoff and comparison

- **Second opinion on a plan**: click **Ask another agent…** in the plan dialog
  (or right-click the plan) to send the plan Markdown with a concise review
  prompt to another running agent pane or a new split running a chosen preset.
- **Send terminal selection to an agent**: select text in any terminal pane and
  right-click to **Copy** or **Send selection to agent…** (targeting another
  running agent pane or a new split in the same directory).
- **Compare agents side by side**: click **⇄ Compare** in the toolbar to give
  two to four agents the same prompt, side by side in a new tab. Each gets a
  [task](#tasks) of its own, on a branch named `compare/<name>/<agent>` that
  starts from the remote's default branch, so they don't edit the same files.
  The name comes from the prompt unless you type one. When you have a favorite,
  right-click it in the Tasks panel and choose **Keep this one, discard the
  other…**. Cockpit says what each of the others has that isn't saved anywhere
  else, then deletes their worktrees and local branches. One that changes after
  you answered is left alone. Clear **Give each
  agent a worktree of its own** to run them all in one directory instead,
  which suits questions better than edits and is the only way to include an
  agent on another machine.

Plans stay through `/clear`, so a plan is still there while Claude carries it
out in a fresh conversation. Toolbar Clear and closing the pane drop them, as
does quitting Cockpit, though the plan files stay in `~/.claude/plans/`.
Claude Code sends no dedicated hook when you turn a plan down, so Cockpit marks
a proposed plan **Rejected** once you send another prompt or the turn finishes
without approving it. Raw HTML in a plan shows as text, images show as their
alt text, and only http(s) links open, in your browser.

## Pull requests and commands

Two panels share a tab group under Activity.

**Pull requests** lists the open pull requests of the focused pane's
repository, read with `gh pr list` every minute while it shows, so it uses your
own `gh` login. The dot is the checks (green passing, yellow running, red
failing), and the second line shows the author, draft, review state, and age.
**All**, **Mine**, **To review** (you're a requested reviewer), **Others**,
and **Bots** (authors gh marks as bots, or with `[bot]` or `app/` in the
name) filter it. Click a pull request to open it in a pane of its own, or
Shift-click to open it beside the focused pane. Right-click it to open it on
GitHub or to send a prompt about it to an agent. The prompts come from
`itemActions.pr` in `config.json` (see [Right-click
prompts](#right-click-prompts)), and the default is one, **Review**, which
sends `/code-review <url>` in a new agent tab or in the focused pane.

A **pull request pane** shows one pull request, read through `gh` when it
opens, every minute while it's on screen, after anything you do in it, and
on ⟳ or Cmd+R. Its tabs are:

- **Threads**: the inline review threads, open ones first, with the lines
  each one is about. Resolved and outdated threads start folded, and resolved
  ones are hidden until you ask for them. Reply to a thread, or resolve and
  unresolve it, from here.
- **Conversation**: the description, then the comments and reviews in order.
  Below them, write a comment, or approve or request changes on someone else's
  pull request.
- **Checks**: the checks on the latest commit, failing ones first.

**→ Agent** on a thread, comment, review, or failing check sends it to an
agent. Tick several and use **Send to an agent** to send them together. The
menu offers the agent working in the pull request's task, a new agent in that
task, or a new task on its branch (which opens the New task dialog filled
in). Then it lists every other agent pane, and a new agent tab in the
repository. The prompt lists each piece of feedback with its file and line,
its author, and its text. A failing GitHub Actions check goes with the end of
its failed log.

The header has **Ready for review**, **Merge** (with the methods the
repository allows), **Close**, and **Reopen**, as your access allows. Cockpit
asks before merging or closing. Merging keeps the branch. The pane is
restored on relaunch.

**Commands** lists Claude Code slash commands from the repository's
`.claude/commands/` and from `~/.claude/commands/`. Click one to run it in the
focused pane (or in a new tab, when the focused pane runs no agent);
right-click for more. **+ Save a prompt** offers the focused pane's last dozen
prompts. Saving opens a form for the name, an optional description (shown in
Claude's `/` menu), the prompt itself, and where it goes: everywhere or just
this repository. Cockpit writes an ordinary command file, so the command also
works in Claude Code outside Cockpit. The Activity log keeps the first 4,000
characters of a prompt, so a longer one is saved cut short.

A new agent tab opens in the focused pane's directory with its preset when
that pane runs an agent, and with the first Claude Code preset otherwise. It
starts with the prompt already sent. Sending to an existing pane pastes the
prompt and presses Enter.

These panels came after the built-in layouts were saved, so a layout you've
changed doesn't have them until View > Reset Layout (or until you add them by
hand; see [docs/layouts.md](docs/layouts.md)).

## Tasks

Two agents in the same checkout edit the same files and step on each other's
diffs. A task gives an agent a branch of its own in its own git worktree, so
several agents can work in one repository at once.

**New task** asks for a branch, a repository, an agent, and an optional first
prompt. The repository starts as the focused pane's. To open the dialog, press
Cmd+Shift+N, click the toolbar's **⎇ Task** or **+ New task** in the Tasks
panel, or press Cmd+Enter on a folder in the Cmd+T picker. Cockpit fetches
from the repository's remote, then makes the worktree in
`~/.cockpit/worktrees/<repository>/<branch>`:

- A new branch starts at the remote's default branch (`origin/main`, say),
  with no upstream, so the first `git push -u` sets one.
- A branch that exists locally is checked out as it is. A branch that's only
  on the remote is checked out tracking it.
- A branch that has a task already opens that task's worktree. A branch
  that's checked out anywhere else is refused.

The tab opens in the worktree with the agent and the prompt. In the Shortcut
widget, right-click a story and choose **Start story in a new task**. The
dialog opens with the widget's start prompt and the story's branch filled in.
The branch is the name Shortcut suggests for the story, which is also the name
`/start-story` uses.

A new worktree has only the files git tracks. `tasks` in `config.json` sets up
the rest for each repository, keyed by its main checkout:

```jsonc
"tasks": {
  "~/dev/cockpit": { "setup": "bun install", "copy": [".env", "apps/web/.env.local"] }
}
```

`copy` lists files and folders, relative to the repository, that are copied
from the main checkout into each new worktree. `setup` runs in the task's
first terminal before the agent starts, so you see its output. If it fails,
Cockpit says so and starts the agent anyway. When creating a task in a
repository that has no `tasks` entry yet, Cockpit checks the main checkout for
untracked `.env*` files and a lockfile (`bun.lock`, `pnpm-lock.yaml`,
`yarn.lock`, `package-lock.json`) and offers a one-click button to save the
suggested `copy` and `setup` settings to `config.json`. mise trusts a worktree of a
checkout it trusts, so tools pinned in `mise.toml` work there without another
`mise trust`. Claude Code, Codex, and Antigravity CLI may ask whether to trust
the new folder the first time an agent starts in it.

The **Tasks** panel, in the tab group with Pull requests, lists every task,
newest first. Each row shows the branch, the repository, how many terminals
are open in the worktree, how many files have uncommitted changes, how many
commits are on no remote, rolled-up active time, tool calls, and tokens from
its open sessions, and the pull request. Cockpit reads pull requests
with `gh pr list --head <branch>` about once a minute while a window is on
screen, and stops asking about a pull request once it has merged. Click a task to show
its pane, or to open its agent when no pane is open there. Right-click a task
to open another preset in it, open its pull request, open its folder in your
editor, copy its path or branch, or remove it. For a task from **⇄ Compare**,
you can also keep it and discard the ones it was compared with (see
[comparison](#cross-agent-handoff-and-comparison)). The prompts in
`itemActions.task` go in the same menu (see [Right-click
prompts](#right-click-prompts)).

Outside the panel, a session in a task shows its branch and pull request in
the Sessions list. A task's tabs belong to their repository's folder in the
tab bar's folder filter, and the start screen lists the repository instead of
each worktree.

**Remove…** deletes the worktree and closes its terminals. Cockpit asks first
when any of these is true:

- Files have uncommitted changes. Removing the task discards them.
- The branch has work GitHub hasn't merged. The branch is kept.
- Terminals are open in the worktree.

The local branch is deleted only when its pull request merged with nothing
newer on the branch. Squash merges count, because Cockpit compares the branch
with the pull request's head commit rather than with `main`. **Clean up
merged** removes every such task after one question.

**Clean up…** opens a guided review panel grouped by repository. It scans your
task repositories and `projectsDir` for finished Cockpit worktrees, external or
`.claude/worktrees/` worktrees, missing worktree folders whose git metadata can
be pruned, and merged local branches (both branches already in the default
branch and branches whose pull request squash-merged). Review the safety
badges, check the items to remove, and clean them in one step. Dirty worktrees,
unpushed commits, active Cockpit panes, non-Cockpit worktrees with an active OS
process or recent changes, and default branches are skipped and never
force-deleted.

A layout you changed before Tasks existed gets the panel once, next to Pull
requests, when Cockpit first reads it.

## Runs

A run is a set of tasks with the order they have to go in. Cockpit starts
every task that waits on nothing, each in a worktree of its own, and starts
each of the rest once the tasks it waits on are far enough along. The first
use is burning down a Shortcut epic: right-click a story in the epic in the
Shortcut widget and choose **Burn down epic**. A widget can also submit a run
with `cockpit.runs.submit` (see [docs/widgets.md](docs/widgets.md)), and a
script or an agent can with `cockpit-run`:

```sh
cockpit-run submit plan.json     # or pipe the JSON in
cockpit-run list                 # each run and its items' states
cockpit-run done <run> <item>    # mark an item done
```

A run is JSON. Each item becomes a task of its own, and an item's `after`
lists the ids of the items it waits on:

```jsonc
{
  "title": "Epic 812: Login revamp",
  "repo": "~/dev/app",
  "items": [
    {
      "id": "sc-101",
      "title": "Add the session table",
      "branch": "nick/sc-101/session-table",
      "prompt": "/start-story sc-101"
    },
    {
      "id": "sc-102",
      "title": "Issue tokens",
      "branch": "nick/sc-102/issue-tokens",
      "prompt": "/start-story sc-102",
      "after": ["sc-101", "sc-90"]
    },
    { "id": "sc-90", "title": "Publish the design tokens", "external": true }
  ]
}
```

An item with `"external": true` stands for work Cockpit waits on and never
starts, such as a story in another epic. It's done when someone marks it
done, or, if it names a pull request URL in `pr`, when that pull request
merges. An item's `repo` and `presetId` override the run's, so one run can
span a backend and a frontend repository. Cockpit refuses a run with two
items of one id, an `after` that names no item, or items that wait on each
other in a loop.

Nothing starts until you confirm the run. Cockpit shows a dialog with every
item in the order it can start, what it waits on, its repository, agent, and
branch, and its full prompt, plus a **List** / **Graph** toggle to inspect the
dependency DAG across topological tiers. There you pick the agent, how many
items work at once (3 unless the run says otherwise), whether to **Auto-fix
failing CI** (off by default, or set `"autoFixCi": true` in the run JSON), the
repository when the run doesn't name one, and the mode:

- **Wait for merges** starts an item once every item it waits on is done, on
  a branch from the default branch, which then has the merged work.
- **Stack pull requests** starts an item before its blockers merge, on top of
  one of them. The blocker it starts on must have an open pull request, and
  each of its other blockers must have merged or sit below that one in its
  stack. The item's branch starts from the blocker's branch. When an item's
  blockers have two open pull requests, neither stacked on the other, it
  waits until one of them merges.

After **Start**, Cockpit doesn't ask again for each item. It makes each
item's task as **New task** would, runs the repository's `setup`, and opens
the agent in a background tab, so it doesn't pull you away from the tab
you're in. A notification says which item started and what it was waiting
on. Cockpit adds a line to each prompt asking the agent to push the branch
and open a pull request against the item's base branch, since the pull
request is how Cockpit sees an item move to review and then to done.

The **Runs** panel, in the tab group with Tasks, shows each run's progress
and each item's state:

| State                | When                                                              |
| -------------------- | ----------------------------------------------------------------- |
| Waiting              | An item it waits on isn't far enough along. The row says which.   |
| Ready                | It could start, but as many items as the run allows are working.  |
| Working, Needs input | Its task is made and has no pull request yet.                     |
| In review            | Its pull request is open. An item in review frees its slot.       |
| Done                 | Its pull request merged, or someone marked it done.               |
| Stuck                | Its pull request closed, its worktree is gone, or git refused it. |

A finished turn doesn't make an item done, because agents also end turns to
ask questions. An item stays done after **Clean up merged** removes its
worktree. Each run in the **Runs** panel has a **Graph** / **List** toggle to
view its dependency DAG with live phase colors. Click an item (in either view)
to show its pane or its pull request. Right-click it for **Start now**, which
starts it even while it waits, **Mark done**, **Retry** for a stuck item,
**Open** for its link, and the prompts in `itemActions.runItem` (see
[Right-click prompts](#right-click-prompts)). The run's own menu has **Pause**,
which stops new items from starting and leaves running agents alone, **Auto-fix
failing CI**, **Cancel**, which ends the run and leaves its tasks in place, and
**Remove** once it's finished or cancelled.

When **Auto-fix failing CI** is enabled on a run and an **In review** item has
a failing check, Cockpit fetches the failed GitHub Actions log tail and sends
it to the item's worktree agent (opening one if needed). Attempts are capped at
2 per PR head commit SHA with a cooldown between retries, so a persistent
failure never loops infinitely, and reset automatically when a new commit is
pushed.

Cockpit saves each run to `~/.cockpit/runs/<id>.json`, so a run survives a
restart. Agents don't, because each pane starts a new process when Cockpit
relaunches. An item whose agent was working shows **No agent running**, and
clicking it resumes its last session in that worktree (falling back to a fresh
session if none exists; right-click for **Resume last session** or **Open fresh
session**). While a run has items working or in
review, Cockpit keeps reading their pull requests with no window on screen, so
a run left going overnight still sees its merges. Nothing starts while kids
mode is on.

When the pull request under a stacked item merges, Cockpit fetches the remote
and rebases the stacked branch onto the default branch (`git rebase --onto`)
once the worktree is clean and its agent is not actively writing, then
retargets any open pull request on that branch to the default branch. The Runs
panel and dependency graph show **Rebasing…**, **Rebased**, or **Rebase
conflict**. If the rebase hits a conflict, Cockpit runs `git rebase --abort`
right away so the worktree stays clean, and the item's right-click menu offers
**Ask agent to resolve rebase**.

`cockpit-run` lives in `~/.cockpit/agents/`, which Cockpit puts on the PATH
of every pane. A shell profile that sets `PATH` outright, rather than adding
to it, drops the folder; call `~/.cockpit/agents/cockpit-run` by its full path
then. Outside a Cockpit pane, `cockpit-run` talks to the one Cockpit that's
running, or to the one `COCKPIT_SOCKET` names.

## Teams

A team runs two to twelve agents across different CLI harnesses (Claude Code,
Codex, Antigravity CLI, custom CLI presets, or SSH presets) toward one goal,
with a shared message board and one delegated leader who steers the other
agents.

Press `Cmd+Shift+M`, click **◈ Team** in the toolbar, or click **+ New team**
in the **Teams** panel. Set the goal, pick the working directory (either one
shared directory or one isolated git worktree per agent), add agents across
whichever harnesses you want, and mark one agent as the leader.

Each built-in agent row (Claude Code, Codex, or Antigravity CLI) also accepts an
optional **Model** (`--model`) and **Effort** (`low`, `medium`, `high`, `xhigh`,
or `max`, passed as `--effort` to Claude Code and Antigravity CLI or
`-c model_reasoning_effort=<level>` to Codex). To skip interactive tool approval
prompts across the team, switch **Permissions** to **YOLO (skip approvals)**;
Cockpit then launches Claude Code and Antigravity CLI with
`--dangerously-skip-permissions` and Codex with
`--dangerously-bypass-approvals-and-sandbox` (custom CLI presets run as
configured). The dialog starts on **Ask** each time. With Ask, Codex needs your
approval to post to the board, because its sandbox blocks Cockpit's socket; add
`prefix_rule(pattern=["cockpit-team"], decision="allow")` to
`~/.codex/rules/default.rules` to let it post. Team permissions, models, and effort levels are saved in
`team.json` and reused whenever you restart, restore, or reopen a member pane.

An agent doesn't have to be there from the start. The menu at the end of its row
says how it joins:

- **When called**: its terminal opens with the team's, but it's told nothing and
  uses nothing until the leader steers it by name or a round names it. Then it
  gets the goal along with that message. Messages to `all`, and talk about it,
  don't bring it in.
- **Stranger**: it never sees the goal, the roster, or the board, so it can say
  whether something makes sense to someone who wasn't there. It gets only the
  text the leader (or you) steers to it, one message at a time, and Cockpit
  starts a new conversation (`/clear`) before each one, so one stranger can
  judge ten things without comparing them. Its answer goes to the leader. It
  works in `~/.cockpit/strangers`, an empty folder; the first time, the agent
  may ask in its terminal whether you trust that folder. A custom CLI preset
  keeps one conversation, since Cockpit doesn't know how to clear it.

If an agent that's needed hasn't got as far as its prompt, Cockpit types nothing
into it and notifies you.

### Rounds

Without rounds, the leader splits up the goal as it sees fit. To decide the
order of things yourself, click **+ Add round** in the dialog. Each round has:

- **Instructions** for the agents in it. They get them when the round starts,
  and don't see the rounds ahead.
- **Agents**: everyone who isn't sitting out, or the ones you pick. An agent the
  first round leaves out sits out until a round names it.
- **Open** or **Sealed**. In a sealed round, Cockpit keeps each agent's
  `cockpit-team report` off the board until everyone's is in, then shows them
  all, which wakes the leader once instead of once per agent. Sealing stops
  agents following each other's lead; it isn't a lock, and an agent that goes
  looking in `~/.cockpit/teams` can find the answers.
- **Stop for me**: the round ends only with your answer. The leader shows you
  the result with `cockpit-team ask`, Cockpit notifies you, and nothing more is
  delivered to anyone until you answer on the team's **Board**. There you also
  choose what comes next: the next round, the same one again, or an earlier one.
- **Notes for the leader**, which only the leader is given.

The leader moves the rounds along with `cockpit-team round next`, or runs one
once more with `round again`. You can do the same from the Board, and show a
sealed round's answers without waiting for the rest. Rounds are saved in
templates, and carried over by **New team from this one…**.

### Starting from something

You can start from something other than a blank dialog:

- **An earlier team**: right-click it in the **Teams** panel (or click its ⋯)
  and choose **New team from this one…**. The dialog opens with that team's
  goal, title, directory, roster, focuses, models, effort levels, and options.
  Nothing is launched until you launch it, and the earlier team isn't changed.
- **A template**: click **Save as template…** in the dialog to keep what's in it
  under a name, and pick it from **Start from** next time. A template saved
  without a goal keeps the goal you've typed and only changes the rest. Saving
  under a name you've used replaces that template, and **Delete template**
  removes the one picked. YOLO is saved too, so the dialog shows its warning
  when a template turns it on.
- **Where you left off**: closing the dialog without launching keeps what you
  typed until Cockpit quits. **Start over** clears it.

**Undo**, next to the line saying what filled the dialog in, puts back what was
there before.

### The board

When a team launches, Cockpit creates `~/.cockpit/teams/<id>/` with:

- `BOARD.md` and `board.jsonl`: the shared message board, updated on every post
  and readable by every harness and by you.
- `instructions/<handle>.md`: per-agent instructions written for that agent's
  role (leader or worker) and harness (Claude Code hooks, Codex shell and
  board fallback, Antigravity CLI shell commands, or `curl --unix-socket` for
  SSH panes).
- `COCKPIT_TEAM_*` environment variables and `cockpit-team` on every pane's
  `PATH` (and a forwarded event socket for remote SSH team panes).

Each harness talks to the shared board through `cockpit-team`:

```sh
cockpit-team info                                # goal, roster, and live agent states
cockpit-team read [--unread] [--since N]         # read messages on the shared board
cockpit-team post [--to handle|all] "Message"    # post and wake @mentioned teammates
cockpit-team report "Finished parser; tests ok"  # worker: report progress to the leader
cockpit-team block "Blocked on API schema"       # worker: alert the leader and notify you
cockpit-team steer <handle|all> "Directive"      # leader: steer a worker or everyone
cockpit-team nudge <handle>                      # leader: wake an idle teammate
cockpit-team ask "Which of these three?"         # leader: hold the team until you answer
cockpit-team round                               # the round under way
cockpit-team round next|again|show ["Note"]      # leader: next round, another pass, or show sealed answers
cockpit-team complete "Summary of verified work" # leader: mark the goal complete
```

Cockpit identifies each calling pane from its `COCKPIT_SESSION_ID` token on the
event socket, so only the delegated leader (or you) can run `steer`, `nudge`,
`round next`, or `complete`. When a message `@mentions` an agent, reports to the leader, or
steers a worker, Cockpit delivers the update into that agent's terminal once
the agent finishes its turn and becomes idle (skipping panes that are working
or waiting on a permission prompt, and skipping messages the agent already read
with `cockpit-team read`). A burst guardrail holds an agent's messages
after 12 deliveries in five minutes, in case agents are answering each other in
a loop. Cockpit notifies you, and delivers them once the five minutes have
passed, or sooner if you nudge the agent.

The **Teams** panel sits in the tab group with Pull requests, Tasks, Runs, and
Commands. Clicking a team opens its **Board** pane in the workspace, where you
can read the full Markdown message feed, filter by kind or agent, jump to any
agent's terminal, reopen closed panes, promote another agent to leader, switch
delivery mode (**Auto-deliver**, **Leader only**, or **Manual**), and post or
steer directly.

## Widgets

Widgets are small HTML pages, each in its own sandboxed iframe, that reach the network, secrets, and storage only through an
API that checks their manifest. Put a widget folder (or a symlink to one) in
`~/.cockpit/widgets/`; Cockpit picks it up and reloads it whenever its files
change. To install the examples:

```sh
examples/widgets/install.sh                    # all of them
examples/widgets/install.sh shortcut-stories   # just one
```

`hello` calls every API and is the place to start a new widget.
`shortcut-stories` lists your Shortcut stories. The first time it runs,
Cockpit asks for a Shortcut API token and keeps it encrypted; see
[its README](examples/widgets/shortcut-stories/README.md). Right-click a story
to start an agent on it, in a new tab, in any open agent pane, or in a new
[task](#tasks). The widget's
gear sets the prompt that sends and adds tabs of your own Shortcut searches.
When a pane's git branch names a story (`nick/sc-1234/fix-login`), a line at
the top of the pane shows the story's number, title, points, state, and
owners; hover it for more, and click it to open the story. Any widget with
`"sessions": "label"` can put a line there.

New widgets go into the layout's Widgets group, stacked by default. Each one
collapses from its header, and the line between two widgets drags to resize
them. The button at the right of the group's title switches it to one widget
per tab. All of that is saved with the layout, and a layout can put any
widget somewhere else.

Widgets can subscribe to live updates for the runs they submitted with
`cockpit.runs.subscribe`. On cross-origin redirects or `https:` to `http:`
downgrades, `cockpit.fetch` strips `Authorization`, `Cookie`, and
`Proxy-Authorization` headers. If a widget fails to load or does not send its
`hello` handshake within 5 seconds, Cockpit shows a diagnostic banner with a
**Reload** button. **Settings > Widgets** (`Cmd+,`) lists every installed
widget, its manifest errors, and its permissions, with **Reload Widgets** and
**Open Widgets Folder** actions.

Writing a widget, the manifest, and the full API: [docs/widgets.md](docs/widgets.md).

## Themes and layouts

View > Theme or **Settings > Appearance** (`Cmd+,`) switches between themes:
Midnight (the default), Amber (cream and amber on black, with CRT scanlines),
Paper (light), and any in `~/.cockpit/themes/`. A theme sets colors, fonts,
corners, panel spacing, and the terminal's palette, and can bring a stylesheet,
images, and fonts of its own. **Settings > Appearance** also previews themes
with color swatches and lets you adjust corner radius, panel spacing,
scanlines, glow, and vignette live. [docs/themes.md](docs/themes.md) explains
how to make one.

View > Layout or **Settings > Appearance** arranges the window:

- **Classic**: the tab bar across the top, the terminals, and on the right
  Sessions, Activity, and widgets.
- **Cockpit**: a banner and a clock across the top, Activity on the left, and
  Sessions, a System monitor, and widgets on the right. The banner is
  `~/.cockpit/images/banner` (a GIF, PNG, or other image) if you have one,
  and otherwise a head-up display whose traffic is your agent sessions, with
  lights for the ones working, waiting for you, and done. Click any traffic
  blip to focus that session, and click a lit `INPUT` light along the bottom
  edge to jump to the next pane waiting for input:

  ![The built-in banner: a head-up display with five agent sessions as traffic](docs/images/hud.png)

- **Panels (no terminals)**: for a second or third window (see [Windows and
  displays](#windows-and-displays)).

Drag any panel (other than the terminals and tab bar) by its title row, tab
pill, or drag grip to split it beside another panel or combine it into tabs. Every line between two panels drags to resize, and double-clicking a
split divider resets its panels to equal shares. Panels in a column fold from
their title. Changes are saved as your own copy of that layout; View > Layout >
Reset Layout (or **Reset layout** in Settings) goes back to the built-in one.
Layouts can also be written in `config.json`, from these panels: the terminals,
the tab bar, Sessions, Activity, Pull requests, Tasks, Runs, Teams, Commands,
any widget, a clock, an image or GIF from `~/.cockpit/images/`, and a System
monitor (CPU, memory, load, disk, uptime). Hand edits apply while Cockpit
runs, and terminals and widgets keep running when the layout changes.
[docs/layouts.md](docs/layouts.md) has the format.

View > Open Cockpit Folder opens `~/.cockpit` in Finder.

## Windows and displays

The ▭ 1 2 3 switch at the right of the toolbar (or Window > One, Two, Three
Windows) sets how many Cockpit windows are open and puts them on the displays:
one per display while there are enough, filling it, and side by side on the
biggest display past that. Windows that are already on a display stay on it.
Picking the number already selected arranges the windows again. Going down
closes the newest windows first, and asks before ending terminals in them.

Each window has its own tabs and its own layout, so a side display can run
**Panels**, a layout with no terminals: clock, Sessions, System, pull
requests, and commands on the left, Activity in the middle, widgets on the
right. Activity, pull requests, commands, and the toolbar there follow the
pane you last worked in, in whichever window. Shortcuts pressed in a Panels
window (Cmd+T, Cmd+D, ...) go to the window with terminals you used last.

A widget runs in one window only: the first whose layout places it. Widgets
no layout places go to the first window without terminals, or else the first
window. Two windows on the same layout share it, so dragging a divider in one
moves it in the other.

Every window's tabs, layout, and place are saved, and a relaunch reopens each
on the display it was on. When a display is unplugged, macOS moves its window
to another one; when the display comes back, the window goes back to it.
Closing a window with its red button ends its terminals and forgets it, except
the last one, which the start screen offers to restore as before.

While Cockpit is open, the Mac doesn't go to sleep on its own, so agents keep
working when you step away. The display still turns off on its usual
schedule, and closing the lid or choosing Apple menu > Sleep still sleeps.
Quitting Cockpit lets the Mac sleep again.

## Kids mode

Kids mode turns the window into a pretend terminal for a small child who wants
to work like you. Press Cmd+Shift+K or choose View > Kids Mode. The window goes
full screen in macOS kiosk mode, and a terminal in your font and colors takes
the terminals' place, with a welcome box and a `>` prompt. It has its own tab in
the tab bar. The rest of the window stays on screen but can't be clicked.

What the keys do:

- A letter shows big in the middle of the terminal, appears at the prompt in a
  random color, and brings out a character for that letter (B is a bear 🐻).
  The character walks, jumps, spins, dances, floats up, or zooms. After a
  pause in typing, a voice says "B is for bear".
- A digit shows that many of one character in a row, so 3 shows three of them
  to count. 0 shows ten.
- Enter submits the line. A spinner like Claude Code's runs for a second or two
  (`✻ Giggling…`), then the answer lists what was typed and those characters
  parade across the screen. A full line submits by itself.
- Space sends a character walking across, Backspace deletes, and other keys
  make sparkles. A click brings out a character where the pointer is.

Every key also plays a note. With `"sound": "songs"` (the default), each key
plays the next note of a nursery rhyme, so mashing keys plays Twinkle Twinkle,
then Mary Had a Little Lamb, Old MacDonald, Row Row Row Your Boat, and Itsy
Bitsy Spider. With `"notes"`, each key has its own note on a pentatonic scale,
rising from left to right like a xylophone.

To leave, type the exit word, `grownup` unless you change it. It's printed
small at the right end of the tab bar.

### Favorite characters

Put image files (PNG, JPEG, GIF, WebP, AVIF, or SVG) in `~/.cockpit/kids/`.
The file name is the character's name, and its first letter is the key that
brings it out. With `bluey.png` there, B brings out Bluey instead of the bear,
the voice says "B is for Bluey", and the answer line names Bluey. Animated GIFs
play. Space, digits, clicks, and empty-line parades pick from your pictures
most of the time. The folder is read each time kids mode starts, and files over
8 MB are skipped.

### What stays safe

Your panes keep running behind it. While kids mode is on:

- The main process drops all input to PTYs, so nothing typed reaches Claude
  Code, Codex, or a shell, even if a key got past kids mode.
- Kiosk mode turns off Cmd+Tab, force quit, hiding, and the Dock. The menu is
  replaced by one with no shortcuts, so Cmd+Q, Cmd+H, and Cmd+M do nothing, and
  Cockpit ignores its own shortcuts such as Cmd+W and Cmd+T.
- Panels and widgets stay on screen and keep updating, but they can't be
  clicked or focused, and a widget's secret prompt waits until you leave.
- Notifications aren't shown. A pane that finished or asked for permission
  meanwhile still has its badge when you leave.

Keys that macOS handles itself still work in kiosk mode, such as the volume
and brightness keys, Spotlight, and the power button. When more than one
display is connected, Cockpit opens blank themed cover windows over the other
displays while kids mode is on, updates them if displays are plugged in or
unplugged, and closes them when you leave kids mode.

### Settings

Under `kids` in `config.json`, read each time kids mode starts:

- `name`: shown in the welcome box ("Welcome, Ava!") and on the tab.
- `exitWord`: 5 to 32 lowercase letters. Anything shorter or invalid falls
  back to `grownup`, since a child mashing keys could type a short word by
  chance.
- `volume`: 0 to 1, for both the notes and the voice.
- `sound`: `songs` or `notes`.
- `speak`: `false` turns the voice off.

The `kidsMode` keybinding changes the shortcut.

## Config

Press `Cmd+,` (or choose **Cockpit > Settings…**, or click the toolbar gear
icon) to open the tabbed Settings dialog: **General** (editor, projects
directory, terminal font, size, scrollback, copy on select, turns),
**Appearance** (live theme cards, layout switcher and reset, corner radius, panel spacing,
scanlines, glow, and vignette overrides, a live terminal preview, and Option as
Meta), **Presets**, **Quick Commands**, **Item Actions**, **Tasks**,
**Widgets** (installed widgets, manifest errors, permission badges, **Reload
Widgets**, and **Open Widgets Folder**), and **Keybindings** (click a shortcut
to record a new chord, clear or reset bindings, and check for duplicate
shortcuts before saving). Changes are validated and written to
`~/.cockpit/config.json` and take effect immediately.

`~/.cockpit/config.json` is created on first launch with every option filled
in. Edits are picked up while the app runs (keybindings, presets, font).
Invalid values fall back to defaults; a file that isn't valid JSON is copied
to `config.json.broken-<time>` before being replaced.

```jsonc
{
  "presets": [
    { "id": "shell", "name": "Shell", "cwd": "~" },
    { "id": "claude", "name": "Claude Code", "command": "claude", "cwd": "~/dev" },
    { "id": "codex", "name": "Codex", "command": "codex", "cwd": "~/dev" },
    { "id": "agy", "name": "Antigravity CLI", "command": "agy", "cwd": "~/dev" }
  ],
  "keybindings": { "newTab": "Cmd+T", "splitRight": "Cmd+D" /* ... */ },
  "terminal": {
    "fontFamily": "...",
    "fontSize": 13,
    "scrollback": 5000,
    "copyOnSelect": true,
    "macOptionIsMeta": true
  },
  "appearance": {
    "theme": "midnight",
    "overrides": { "accent": "#ff9e64" },
    "layout": "classic",
    "layouts": {/* your changed or hand-written layouts */},
    "panelsHidden": false
  },
  "projectsDir": "~/dev",
  "launcher": { "presetId": "claude" },
  "kids": { "name": "", "exitWord": "grownup", "volume": 0.6, "sound": "songs", "speak": true },
  "editor": "zed",
  "itemActions": { "pr": [{ "label": "Review", "command": "/code-review" }], "task": [] },
  "quickCommands": [
    { "id": "standup", "label": "Standup", "preset": "claude", "prompt": "/standup" }
  ],
  "teamTemplates": [],
  "tasks": { "~/dev/cockpit": { "setup": "bun install", "copy": [".env"] } },
  "turns": true
}
```

Preset commands run as `$SHELL -l -c <command>`, so they get the PATH from
your login files (`.zprofile`, `.zshenv`), even when Cockpit is started from
the Dock. Keybindings take `Cmd`, `Ctrl`, `Alt`/`Option`, `Shift` plus a key
(`A`–`Z`, `0`–`9`, `F1`–`F20`, `Left`/`Right`/`Up`/`Down`, `Enter`, `Tab`,
`Esc`, `[`, `]`, and other punctuation); an empty string unbinds an action.
`terminal.fontFamily` is a CSS font stack. 0xProto Nerd Font Mono ships with
the app and is the default, and Symbols Nerd Font Mono is added to the end of
every stack, so Nerd Font prompt icons (Starship, Powerlevel10k) show up in
whatever font you pick. `terminal.macOptionIsMeta` (default `true`) makes the
macOS Option key send Meta escapes (`Alt+b`, `Alt+f`); set it to `false` to
type accented characters with Option instead.
`appearance.theme` picks a theme (also in View > Theme), and
`appearance.overrides` changes single tokens of it (`bg`, `fg`, `accent`,
`radius`, ...); see [docs/themes.md](docs/themes.md). `appearance.layout`
picks a layout, and `appearance.layouts` holds the ones you changed or wrote;
see [docs/layouts.md](docs/layouts.md). A config from before version 3 is kept
as `config.v2.json` when Cockpit first rewrites it; its sidebar settings become
your copy of the Classic layout.
`editor` is the command that opens files and projects from the Activity panel
and the toolbar (`zed`, `code -g`, `cursor`). It runs through the login shell
like a preset command, with the path added at the end. Leave it `null` (the
default) to open files in their default app and projects in Finder.
`itemActions` holds the prompts the panels' right-click menus can send to an
agent; see [Right-click prompts](#right-click-prompts).
`quickCommands` holds prompts to run from a shortcut, in the background or in
a tab; see [Quick commands](#quick-commands).
`teamTemplates` holds the team setups saved from the New agent team dialog, up
to 20; see [Teams](#teams).
`tasks` sets up each repository's new task worktrees; see [Tasks](#tasks).
`turns` keeps track of what each agent turn changes; see [Turns](#turns).
Set `COCKPIT_HOME` to use a different directory than `~/.cockpit`.

### Right-click prompts

`itemActions` adds entries to the right-click menus of the items in four
panels, and each entry types a prompt about its item into an agent. With the
config below, **Propose ship** on pull request #123 types `/propose-ship 123`
into the focused pane's agent:

```json
"itemActions": {
  "pr": [
    { "label": "Propose ship", "command": "/propose-ship {number}", "target": "here" },
    { "label": "Review", "command": "/code-review" }
  ],
  "task": [{ "label": "Ship", "command": "/ship-pr {pr.number}", "target": "worktree" }],
  "runItem": [],
  "file": [{ "label": "Explain", "command": "Explain what {path} does." }]
}
```

Each kind of item has a list of entries. An entry has a `label` for the menu
and a `command`. The command names the item's fields in braces, and Cockpit
fills them in from the item. The fields each kind has are:

| Kind      | Menu                                    | Fields                                                |
| --------- | --------------------------------------- | ----------------------------------------------------- |
| `pr`      | A row of the Pull requests panel        | `number`, `url`, `title`, `branch`, `author`, `repo`  |
| `task`    | A row of the Tasks panel                | `path`, `repo`, `branch`, `pr.number`, `pr.url`       |
| `runItem` | An item in the Runs panel               | `id`, `title`, `branch`, `url`, `pr.number`, `pr.url` |
| `file`    | A row of the Activity panel's Files tab | `path`                                                |

A pull request's `repo` is `owner/name`, and a task's is the path of the
repository's main checkout. A run item's `url` is the link it was submitted
with, such as its story, and `pr.url` is its pull request's.

A command that uses none of its kind's fields gets the item's URL (`pr`,
`runItem`) or path (`task`, `file`) added at the end, so `/code-review` sends
`/code-review https://github.com/owner/name/pull/123`. Braces around any
other word are left as typed. When an item lacks a field the command uses,
such as `{pr.number}` on a task with no pull request, its menu leaves the
entry out.

`target` says where the prompt goes:

- `here`: the focused pane's agent. In the Pull requests panel, it's the
  agent of the pane whose pull requests the panel lists. The entry is disabled
  while that pane runs no agent.
- `new`: a new agent tab, in the focused pane's folder.
- `worktree`, for tasks and run items: the agent running in the item's
  worktree. When none is running, Cockpit opens an agent there with the
  prompt. A run item gets its own agent, or its run's when it names none. A
  task gets the focused pane's agent, or Claude Code when the focused pane
  isn't an agent. The entry is disabled while a run item has no worktree.

An entry without a `target` opens a submenu of the places it can go: **In its
worktree** (tasks and run items), **In a new session**, and **In this
session**.

A kind's list replaces its default, so `"pr": []` takes **Review** away. A
kind left out keeps its default, which is **Review** for pull requests and
nothing for the rest. Labels are cut to 40 characters, and each kind keeps
its first 20 entries. Before version 7, the pull request entries were a
top-level `prActions` list. Cockpit moves that list to `itemActions.pr` and
keeps the file it read as `config.v6.json`.

### Quick commands

A quick command is a prompt you run often, with the agent, model, and effort
level to run it with. Cmd+Shift+J (or **⚡ Quick** in the toolbar) lists them.
Pick one with the arrow keys and `Enter`. If it takes input, type or paste it
and press `Enter` again. The dialog shows the prompt it will send, so a wrong
paste shows up before it runs.

```json
"quickCommands": [
  {
    "id": "approve-ship",
    "label": "Approve ship",
    "preset": "claude",
    "model": "claude-opus-5-5",
    "effort": "medium",
    "prompt": "/approve-ship --quick {input}",
    "input": { "label": "Slack link", "pattern": "^https://[^/]+\\.slack\\.com/" }
  }
]
```

- `id`: letters, digits, `-` and `_`. A pane remembers it, so restarting
  the pane keeps the model and effort.
- `label`: the name in the dialog, the Sessions panel, notifications, and the
  tab once the run is opened. Cut to 40 characters.
- `preset`: the preset that runs it, by id.
- `prompt`: the agent's first prompt. `{input}` is replaced by the value
  typed in. A command with an `input` but no `{input}` gets the value added
  at the end.
- `model`: passed as `--model` to Claude Code, Codex, and Antigravity CLI.
- `effort`: `low`, `medium`, `high`, `xhigh`, or `max`, passed as `--effort`
  to Claude Code and Antigravity CLI, or `-c model_reasoning_effort=<level>` to
  Codex. Leaving `effort` unset keeps Codex free of `-c` flags so it stays on
  its shared background server.
- `input`: a field to fill in before the command runs, with a `label` and
  an optional `pattern` (a JavaScript regular expression) the value must
  match. When the clipboard matches the pattern, the field starts filled in,
  so with a link copied a run takes Cmd+Shift+J, `Enter`, `Enter`. The value
  is put on one line. `"input": true` is a field labeled Input with no
  pattern.
- `cwd`: where it runs. The preset's `cwd` when left out.
- `background`: `true` (the default) runs it out of sight; `false` opens it
  in a new tab like any other.

A background run gets a tab that the tab bar leaves out. Its agent runs as it
would in any tab, with its status, activity, and notifications. The
**Sessions** panel lists background runs in a group of their own at the end,
named for the command and showing the input. When a run needs input or
finishes its turn, macOS notifies you even while Cockpit is the focused
window, and the Dock badge counts it. Click its row or its notification to
open the run as a tab in the tab bar. The × on its row closes it, and stops
it if it's still working.

A run that's still going keeps going on the start screen. Background runs
aren't restored on relaunch: their processes are gone, and their prompts
shouldn't run twice. **Restore last session** brings back the other tabs and
keeps any runs going. An entry without an `id`, `label`, `preset`, or
`prompt` is dropped, and so is a `model`, `effort`, or `pattern` Cockpit
can't use. The first 20 entries are kept.

## Terminal keys

| Key           | Does                                                                          |
| ------------- | ----------------------------------------------------------------------------- |
| Shift+Enter   | Newline without submitting (sends ESC CR, like Opt+Enter)                     |
| Option        | Acts as Meta (`Alt+b`, `Alt+f`, ...) while `terminal.macOptionIsMeta` is true |
| Cmd+C / Cmd+V | Copy selection / paste (bracketed paste when enabled)                         |
| Cmd+K         | Clear the screen and scrollback                                               |
| Cmd+F         | Find in terminal (Enter/Cmd+G next, Shift+Enter/⇧⌘G prev)                     |

Selecting text with the mouse copies it, as in iTerm2. Set
`terminal.copyOnSelect` to `false` to copy only with Cmd+C. Claude Code,
Codex and other full-screen programs read the mouse themselves, so hold
Option while dragging to select text in their panes. Right-clicking anywhere in
a terminal opens a context menu with **Copy** (when text is selected),
**Paste**, **Send selection to agent…**, **Find…**, **Clear terminal**,
**Split right**, **Split down**, and **Open folder in editor**.

Hover a URL, file path, or OSC 8 hyperlink to see a tooltip with its target.
Click a URL to open it in the browser. Click a file path (`~/deck/index.html`,
`/etc/hosts`, `src/app.ts:12`, `slides/`) to open it in its default app, or a
folder in Finder. Relative paths resolve against the pane's current directory,
and only paths that exist get underlined.

## Checks

```sh
bun check        # typecheck the node, web, and test projects
bun fmt          # format; bun fmt --check only reports
bun test         # run the tests; bun run test runs them in parallel
bun run lint     # ESLint
bun run lint:actions   # actionlint and zizmor on .github/
bun run lint:shell     # ShellCheck on the shell scripts
bun run verify   # all of the above, the way CI runs them
bun run build && bun run smoke   # launch the built app and run a command in a shell
bun run package:app && bun run smoke dist/mac-arm64/Cockpit.app   # the same, packaged
```

actionlint checks the workflows' syntax and expressions, and runs ShellCheck
on their `run:` steps. zizmor looks for security problems in them, such as
an action that isn't pinned to a commit or untrusted input expanded into a
script; with `GH_TOKEN` set, as in CI, it also checks the pinned actions
against GitHub's advisories. `mise.toml` pins all three tools, so `mise install`
sets them up.

`bun check`, `bun fmt`, and `bun test` are bun's built-in type checker,
formatter, and test runner. `bun fmt` follows `.prettierrc.json` and
`.prettierignore`, so its output matches Prettier's. Tests sit next to the code
they test as `*.test.ts` and import from `bun:test`. `test/setup.ts` stands in
for the `electron` module, which only works inside Electron. Test files are
typechecked as their own project, `tsconfig.test.json`, which is the only one
with Bun's types.

TypeScript runs in strict mode with `noUncheckedIndexedAccess`, and ESLint
uses typescript-eslint's `strictTypeChecked` rules with zero warnings allowed.

`bun run smoke` (`scripts/smoke.mjs`) starts the built app with a scratch HOME,
`COCKPIT_HOME`, and Chromium profile, opens a shell from the start screen, and
fails unless a command's output reaches the terminal and the renderer logs no
errors. It never touches your real config. Given the path to a packaged
`Cockpit.app`, it runs that instead, and also checks that the app can load its
icon from inside `app.asar`.

GitHub Actions runs:

- `check` on every pull request and push to `main`: `bun run verify`, the
  build, and the smoke test against `out/` and against the packaged app, on
  macOS. On pull requests, a `changeset` job also fails a PR that changes the
  app without a changeset (see [Releases](#releases)).
- `release` on every push to `main`: opens the Version Packages PR, or
  packages and publishes a release once that PR is merged.
- `audit` on changes to `package.json` or `bun.lock` and weekly: `bun audit`
  checks every package in `bun.lock` and fails on a high or critical advisory.
- `codeql` on pull requests, pushes to `main`, and weekly: CodeQL scanning of
  the TypeScript and the workflows. It skips while the repository is private.

[Renovate](https://docs.renovatebot.com/) proposes dependency updates on
Monday mornings, set up in `.github/renovate.json5`: one PR for all minor and
patch updates, one per major, and one that refreshes `bun.lock`. Security
fixes for direct dependencies come right away.

## Driving the app from a script

`scripts/drive.mjs` launches the built app through Playwright and takes
commands on stdin (`launch`, `relaunch`, `type`, `press`, `nkey`, `click`,
`drag`, `sleep`, `screen`, `panes`, `launcher`, `layout`, `size`, `ss`, `resize`,
`clipboard`, `eval`, `widgets`, `weval`, `wclick`, `wtext`, `secret`,
`stubopen`, `opened`, `sessions`, `stubnotify`, `watchnotify`, `notes`,
`clicknote`, `badge`, `blur`, `focus`, `focused`, `hide`, `unhide`, `quit`).
The `w` commands act inside a widget's frame, and `secret` answers the host's
secret prompt (`secret $VAR` reads the value from the environment without
printing it). `launcher` prints the start screen's agent and first rows.
`sessions` prints each pane's status. `stubnotify` records
notifications instead of showing them, `watchnotify` records them and shows
them for real (noting whether macOS did), `notes` lists them, and
`clicknote 0` clicks one. `blur` and `hide` take focus away from the window,
the way switching apps does. It starts the app with a bare, Dock-like environment
(`DRIVE_INHERIT_ENV=1` passes yours through; `COCKPIT_HOME` and
`COCKPIT_AGENT_LOG` always pass). Point `COCKPIT_HOME` at a scratch directory
to keep your real config out of it:

```sh
bun run build && COCKPIT_HOME=/tmp/cockpit-test node scripts/drive.mjs
driver> launch
driver> launcher
driver> press Meta+t
driver> press Enter
driver> type echo hi
driver> press Enter
driver> screen
```

The app opens on the start screen; `Meta+t` then `Enter` opens a shell in the
top project. Screenshots go to `out/shots/`.

## Releases

Versions and release notes come from [Changesets](https://changesets.dev). A
pull request that changes the app adds a changeset: a short Markdown file in
`.changeset/` that says what changed, written for someone using Cockpit.

```sh
bun run changeset          # pick patch, minor, or major, then write the note
bun run changeset --empty  # for a change that doesn't need a release note
```

The `changeset` check fails a pull request that changes anything under `src/`
or `resources/`, the dependencies, or the build and packaging config without
adding a changeset. Docs, tests, and CI changes don't need one, and Renovate's PRs are
exempt; the patterns are `changedFilePatterns` in `.changeset/config.json`.

To cut a release, open the **Version Packages** pull request, click **Approve
and run workflows** so its checks run, and merge it once they pass. GitHub
holds the checks on that PR until someone approves them, because
github-actions[bot] opened it. The `release` workflow keeps the PR up to date
while `main` has changesets. The PR bumps the version in `package.json` and
moves the notes into `CHANGELOG.md`. Once it's merged, the workflow packages the app on macOS,
runs the smoke test against the packaged app, and creates the `vX.Y.Z` tag and
a GitHub release with the `.dmg`, the `.zip`, and build provenance for both.
If a release fails partway, fix the cause and run the `release` workflow from
the Actions tab; it does nothing once the tag exists.

To package locally:

```sh
bun run package       # dist/Cockpit-<version>-arm64.dmg and the .zip
bun run package:app   # just dist/mac-arm64/Cockpit.app, in a few seconds
```

Packaging is set up in `electron-builder.config.ts`. Releases are signed with
a Developer ID and notarized, using these repository secrets: `CSC_LINK` (the
certificate as a base64-encoded `.p12`), `CSC_KEY_PASSWORD`, `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID`. Without them, as in a local
`bun run package`, the app is signed ad hoc. An ad-hoc build runs, but it
can't install updates, so it doesn't check for them, and its release notes
include the Open Anyway steps.

Each release also carries `latest-mac.yml` and the blockmaps that
electron-updater reads. `latest-mac.yml` names the new version and the `.zip`'s
checksum. After a copy has updated once, the blockmaps let it download only the
parts of the next `.zip` that changed; the first update downloads all of it.

## Contributing

Issues are welcome. For anything bigger than a small fix, open an issue before
a pull request, since Cockpit still changes shape as it gets used. Run
`bun run verify` before you send one, and add a changeset if it changes the app
(see [Releases](#releases)). CI runs the same checks, plus the smoke tests. To
report a security problem, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). The bundled fonts keep their own licenses, which are in
`src/renderer/src/fonts/`: 0xProto is under the SIL Open Font License 1.1, and
the Nerd Fonts symbols are under MIT.
