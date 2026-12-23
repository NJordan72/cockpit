// Files Cockpit writes under ~/.cockpit/agents/: the hook script and a
// settings file that registers it with Claude Code, and cockpit-run. The
// folder is on every pane's PATH. The files are rewritten at every launch,
// so they always match the running version.
import fs from 'node:fs'
import path from 'node:path'
import { CLAUDE_HOOK_EVENTS } from './events'
import { shQuote } from './launch'

export interface AgentFiles {
  /** The folder the files are in. */
  dir: string
  /** Folder holding interactive agent shims (prepended to PATH in local Shell panes only). */
  binDir: string
  hook: string
  claudeSettings: string
  claudeShim: string
  run: string
  team: string
}

/**
 * Forwards one hook to Cockpit's event socket. It prints nothing and always
 * exits 0: Claude Code reads stdout from some hooks as context, and exit
 * code 2 would block the action the hook is about. curl's -q (first) skips
 * ~/.curlrc, which could otherwise make it print.
 */
export const HOOK_SCRIPT = `#!/bin/sh
# Written by Cockpit, which replaces it at every launch.
#
#   cockpit-hook claude <HookEvent>    (the hook's JSON payload on stdin)
#
# Claude Code runs it through the hooks Cockpit passes with --settings. It
# sends the payload to Cockpit's socket, prints nothing, and always exits 0,
# so it never changes what Claude does. Outside a Cockpit pane it does nothing.
[ -n "$COCKPIT_SOCKET" ] && [ -n "$COCKPIT_SESSION_ID" ] || exit 0
/usr/bin/curl -q -s -o /dev/null --max-time 2 --unix-socket "$COCKPIT_SOCKET" \\
  -H "X-Cockpit-Session: $COCKPIT_SESSION_ID" -H 'Content-Type: application/json' \\
  --data-binary @- "http://cockpit/v1/events/$1/$2" 2>/dev/null
exit 0
`

/**
 * Submits a run to Cockpit, lists runs, or marks an item done, through the
 * event socket. In a Cockpit pane it uses that Cockpit's socket; elsewhere,
 * the one Cockpit that's running. curl's -q (first) skips ~/.curlrc.
 */
export const RUN_SCRIPT = `#!/bin/sh
# Written by Cockpit, which replaces it at every launch.
#
#   cockpit-run submit [file]       Submit a run's JSON, from the file or stdin.
#                                   Cockpit asks you to confirm it before
#                                   starting anything.
#   cockpit-run list                Print each run and its items' states.
#   cockpit-run done <run> <item>   Mark an item done.
usage() {
  echo 'usage: cockpit-run submit [file] | cockpit-run list | cockpit-run done <run> <item>' >&2
  exit 2
}
sock=\${COCKPIT_SOCKET:-}
if [ -z "$sock" ]; then
  for s in "\${COCKPIT_HOME:-$HOME/.cockpit}"/run/cockpit-*.sock; do
    [ -S "$s" ] || continue
    if [ -n "$sock" ]; then
      echo 'cockpit-run: more than one Cockpit is running; set COCKPIT_SOCKET to one of their sockets' >&2
      exit 1
    fi
    sock=$s
  done
  if [ -z "$sock" ]; then
    echo 'cockpit-run: Cockpit is not running' >&2
    exit 1
  fi
fi
req() {
  /usr/bin/curl -q -s --fail-with-body --max-time 30 --unix-socket "$sock" "$@"
  code=$?
  [ "$code" -eq 0 ] && return 0
  [ "$code" -eq 22 ] || echo "cockpit-run: could not reach Cockpit at $sock" >&2
  exit 1
}
case "\${1:-}" in
  submit)
    file=\${2:--}
    if [ "$file" != - ] && [ ! -f "$file" ]; then
      echo "cockpit-run: there's no file $file" >&2
      exit 1
    fi
    req -H 'Content-Type: application/json' --data-binary "@$file" http://cockpit/v1/runs
    ;;
  list)
    req http://cockpit/v1/runs
    ;;
  done)
    [ $# -eq 3 ] || usage
    req -X POST "http://cockpit/v1/runs/$2/items/$3/done"
    ;;
  *)
    usage
    ;;
esac
`

/**
 * Cross-harness CLI for reading and posting to a team's shared message board,
 * checking live teammate status, steering workers (leader only), and marking
 * a goal complete. Installed on every pane's PATH alongside cockpit-run.
 */
export const TEAM_SCRIPT = `#!/bin/sh
# Written by Cockpit, which replaces it at every launch.
#
#   cockpit-team [--team <id>] list
#   cockpit-team [--team <id>] info | status | members
#   cockpit-team [--team <id>] read [--unread] [--all] [--since <seq>] [--limit <n>]
#   cockpit-team [--team <id>] post [--to <handles>] [--reply <seq>] [--kind <post|status>] [message... | -]
#   cockpit-team [--team <id>] report [--reply <seq>] [message... | -]
#   cockpit-team [--team <id>] block [--reply <seq>] [message... | -]
#   cockpit-team [--team <id>] steer <handle|all> [--reply <seq>] [message... | -]
#   cockpit-team [--team <id>] nudge <handle>
#   cockpit-team [--team <id>] ask [question... | -]
#   cockpit-team [--team <id>] round [next | again | show] [note... | -]
#   cockpit-team [--team <id>] complete [summary... | -]
usage() {
  cat >&2 <<'EOF'
usage: cockpit-team [--team <id>] <command> [args]
  list                                           List teams
  info | status | members                        Show goal, roster, and live agent states
  read [--unread] [--all] [--since N] [--limit N] Read shared board messages
  post [--to H] [--reply N] [--kind K] [msg|-]   Post a message to the board
  report [--reply N] [msg|-]                     Report progress/completion to the leader
  block [--reply N] [msg|-]                      Alert the leader to a blocker
  steer <handle|all> [--reply N] [msg|-]         Leader: steer a worker (or all)
  nudge <handle>                                 Leader: wake an idle teammate
  ask [question|-]                               Leader: hold the team until the user answers
  round                                          Show the round under way
  round next|again|show [note|-]                 Leader: next round, another pass, or show sealed answers
  complete [summary|-]                           Leader: mark the goal complete
EOF
  exit 2
}

clean_hdr() {
  printf '%s' "$1" | tr -d '\\r\\n'
}

team=\${COCKPIT_TEAM_ID:-}
while [ $# -gt 0 ]; do
  case "$1" in
    --team)
      [ $# -ge 2 ] || usage
      team=$2
      shift 2
      ;;
    --team=*)
      team=\${1#--team=}
      shift
      ;;
    -h|--help)
      usage
      ;;
    *)
      break
      ;;
  esac
done

cmd=\${1:-}
[ -n "$cmd" ] || usage
shift

sock=\${COCKPIT_SOCKET:-}
if [ -z "$sock" ]; then
  for s in "\${COCKPIT_HOME:-$HOME/.cockpit}"/run/cockpit-*.sock; do
    [ -S "$s" ] || continue
    if [ -n "$sock" ]; then
      echo 'cockpit-team: more than one Cockpit is running; set COCKPIT_SOCKET to one of their sockets' >&2
      exit 1
    fi
    sock=$s
  done
fi

need_team() {
  if [ -z "$team" ]; then
    echo 'cockpit-team: no team selected; run inside a team pane or pass --team <id>' >&2
    exit 2
  fi
}

req() {
  if [ -z "$sock" ]; then
    echo 'cockpit-team: Cockpit is not running' >&2
    return 12
  fi
  if [ -n "\${COCKPIT_SESSION_ID:-}" ]; then
    /usr/bin/curl -q -s --fail-with-body --max-time 30 --unix-socket "$sock" \\
      -H "X-Cockpit-Session: $(clean_hdr "$COCKPIT_SESSION_ID")" "$@"
  else
    /usr/bin/curl -q -s --fail-with-body --max-time 30 --unix-socket "$sock" "$@"
  fi
  code=$?
  [ "$code" -eq 0 ] && return 0
  if [ "$code" -ne 22 ]; then
    echo "cockpit-team: could not reach Cockpit at $sock" >&2
    return 12
  fi
  return 1
}

read_body() {
  if [ $# -eq 1 ] && [ "$1" = "-" ]; then
    cat
    return 0
  fi
  if [ $# -gt 0 ]; then
    printf '%s' "$*"
    return 0
  fi
  if [ ! -t 0 ]; then
    cat
    return 0
  fi
  return 1
}

send_message() {
  kind=$1
  to_hdr=$2
  reply_hdr=$3
  shift 3
  need_team
  body=$(read_body "$@") || {
    echo "cockpit-team: provide a message argument or pipe text on stdin" >&2
    exit 2
  }
  if [ -z "$body" ]; then
    echo "cockpit-team: message cannot be empty" >&2
    exit 2
  fi
  set -- -X POST -H 'Content-Type: text/plain; charset=utf-8' -H "X-Cockpit-Kind: $(clean_hdr "$kind")"
  if [ -n "$to_hdr" ]; then
    set -- "$@" -H "X-Cockpit-To: $(clean_hdr "$to_hdr")"
  fi
  if [ -n "$reply_hdr" ]; then
    set -- "$@" -H "X-Cockpit-Reply-To: $(clean_hdr "$reply_hdr")"
  fi
  printf '%s' "$body" | req "$@" --data-binary @- "http://cockpit/v1/teams/$team/messages" || exit 1
}

case "$cmd" in
  list)
    req http://cockpit/v1/teams || exit 1
    ;;
  info|members)
    need_team
    req "http://cockpit/v1/teams/$team/info" || exit 1
    ;;
  status)
    need_team
    req "http://cockpit/v1/teams/$team/status" || exit 1
    ;;
  read)
    need_team
    qs=""
    add_q() {
      if [ -n "$qs" ]; then qs="$qs&$1"; else qs="?$1"; fi
    }
    while [ $# -gt 0 ]; do
      case "$1" in
        --unread) add_q "unread=1"; shift ;;
        --all) add_q "all=1"; shift ;;
        --since) [ $# -ge 2 ] || usage; add_q "since=$2"; shift 2 ;;
        --since=*) add_q "since=\${1#--since=}"; shift ;;
        --limit) [ $# -ge 2 ] || usage; add_q "limit=$2"; shift 2 ;;
        --limit=*) add_q "limit=\${1#--limit=}"; shift ;;
        *) usage ;;
      esac
    done
    rc=0
    req "http://cockpit/v1/teams/$team/messages$qs" || rc=$?
    if [ "$rc" -eq 0 ]; then
      exit 0
    fi
    if [ "$rc" -eq 12 ] && [ -n "\${COCKPIT_TEAM_BOARD:-}" ] && [ -r "$COCKPIT_TEAM_BOARD" ]; then
      echo "cockpit-team: socket unavailable; showing $COCKPIT_TEAM_BOARD" >&2
      cat "$COCKPIT_TEAM_BOARD"
      exit 0
    fi
    exit 1
    ;;
  post)
    to_hdr=""
    reply_hdr=""
    kind="post"
    while [ $# -gt 0 ]; do
      case "$1" in
        --to) [ $# -ge 2 ] || usage; to_hdr=$2; shift 2 ;;
        --to=*) to_hdr=\${1#--to=}; shift ;;
        --reply) [ $# -ge 2 ] || usage; reply_hdr=$2; shift 2 ;;
        --reply=*) reply_hdr=\${1#--reply=}; shift ;;
        --kind) [ $# -ge 2 ] || usage; kind=$2; shift 2 ;;
        --kind=*) kind=\${1#--kind=}; shift ;;
        --) shift; break ;;
        -*)
          if [ "$1" = "-" ]; then break; fi
          usage
          ;;
        *) break ;;
      esac
    done
    send_message "$kind" "$to_hdr" "$reply_hdr" "$@"
    ;;
  report|block)
    reply_hdr=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --reply) [ $# -ge 2 ] || usage; reply_hdr=$2; shift 2 ;;
        --reply=*) reply_hdr=\${1#--reply=}; shift ;;
        --) shift; break ;;
        -*)
          if [ "$1" = "-" ]; then break; fi
          usage
          ;;
        *) break ;;
      esac
    done
    kind="report"
    [ "$cmd" = "block" ] && kind="blocker"
    send_message "$kind" "" "$reply_hdr" "$@"
    ;;
  steer)
    [ $# -ge 1 ] || usage
    target=\${1#@}
    shift
    reply_hdr=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --reply) [ $# -ge 2 ] || usage; reply_hdr=$2; shift 2 ;;
        --reply=*) reply_hdr=\${1#--reply=}; shift ;;
        --) shift; break ;;
        -*)
          if [ "$1" = "-" ]; then break; fi
          usage
          ;;
        *) break ;;
      esac
    done
    send_message "directive" "$target" "$reply_hdr" "$@"
    ;;
  nudge)
    need_team
    [ $# -eq 1 ] || usage
    target=\${1#@}
    req -X POST "http://cockpit/v1/teams/$team/nudge/$target" || exit 1
    ;;
  ask)
    need_team
    question=$(read_body "$@") || {
      echo "cockpit-team: say what the user should decide" >&2
      exit 2
    }
    printf '%s' "$question" | req -X POST -H 'Content-Type: text/plain; charset=utf-8' --data-binary @- "http://cockpit/v1/teams/$team/ask" || exit 1
    ;;
  round)
    need_team
    if [ $# -eq 0 ]; then
      req "http://cockpit/v1/teams/$team/round" || exit 1
      exit 0
    fi
    move=$1
    shift
    case "$move" in
      next|again|show) ;;
      *) usage ;;
    esac
    note=""
    [ $# -eq 0 ] || note=$(read_body "$@")
    printf '%s' "$note" | req -X POST -H 'Content-Type: text/plain; charset=utf-8' --data-binary @- "http://cockpit/v1/teams/$team/round/$move" || exit 1
    ;;
  complete)
    need_team
    summary=$(read_body "$@") || summary=""
    printf '%s' "$summary" | req -X POST -H 'Content-Type: text/plain; charset=utf-8' --data-binary @- "http://cockpit/v1/teams/$team/complete" || exit 1
    ;;
  *)
    usage
    ;;
esac
`

/**
 * Interactive `claude` shim placed in ~/.cockpit/agents/bin/claude and
 * prepended to PATH only in local Cockpit Shell panes. Strips its own folder
 * from PATH before resolving the real `claude` binary, passes non-interactive,
 * meta, subcommand, or explicit-`--settings` invocations through untouched,
 * and otherwise execs `claude --settings "$COCKPIT_CLAUDE_SETTINGS" "$@"`.
 */
export const CLAUDE_SHIM_SCRIPT = `#!/bin/sh
# Written by Cockpit, which replaces it at every launch.
#
# Prepended to PATH in local Cockpit Shell panes so hand-started interactive
# \`claude\` sessions get Cockpit's hooks without touching ~/.claude/settings.json.

raw_dir=$(dirname -- "$0")
self_dir=$(CDPATH='' cd -- "$raw_dir" 2>/dev/null && pwd -P) || self_dir=""

# Strip this shim's folder from PATH before resolving the real binary.
rest=\${PATH:-}
new_path=""
while :; do
  case "$rest" in
    *:*)
      dir=\${rest%%:*}
      rest=\${rest#*:}
      ;;
    *)
      dir=$rest
      rest=""
      ;;
  esac
  if [ -n "$dir" ]; then
    resolved=$(CDPATH='' cd -- "$dir" 2>/dev/null && pwd -P) || resolved=$dir
    if [ "$dir" != "$raw_dir" ] && { [ -z "$self_dir" ] || [ "$resolved" != "$self_dir" ]; }; then
      if [ -n "$new_path" ]; then
        new_path="$new_path:$dir"
      else
        new_path=$dir
      fi
    fi
  fi
  [ -n "$rest" ] || break
done

PATH=$new_path
export PATH

real_claude=$(command -v claude 2>/dev/null) || {
  echo 'claude: command not found' >&2
  exit 127
}

pass_through=0

if [ ! -t 0 ] || [ ! -t 1 ] || [ -z "\${COCKPIT_CLAUDE_SETTINGS:-}" ] || [ ! -f "$COCKPIT_CLAUDE_SETTINGS" ] || [ -z "\${COCKPIT_SOCKET:-}" ] || [ -z "\${COCKPIT_SESSION_ID:-}" ]; then
  pass_through=1
fi

if [ "$pass_through" -eq 0 ] && [ $# -gt 0 ]; then
  case "$1" in
    mcp|doctor|config|update|install|setup-token|auth|plugin)
      pass_through=1
      ;;
  esac
fi

if [ "$pass_through" -eq 0 ]; then
  for arg in "$@"; do
    case "$arg" in
      --)
        break
        ;;
      -p|--print|-h|--help|-v|--version|--settings|--settings=*)
        pass_through=1
        break
        ;;
    esac
  done
fi

if [ "$pass_through" -eq 1 ]; then
  exec "$real_claude" "$@"
fi

exec "$real_claude" --settings "$COCKPIT_CLAUDE_SETTINGS" "$@"
`

/**
 * Hooks for every event the status needs. They run synchronously (not
 * `async`) so they reach Cockpit in the order Claude fires them; each one
 * takes a few milliseconds.
 */
export function claudeSettings(hook: string): object {
  const hooks = Object.fromEntries(
    CLAUDE_HOOK_EVENTS.map((event) => [
      event,
      [{ hooks: [{ type: 'command', command: `${shQuote(hook)} claude ${event}`, timeout: 5 }] }]
    ])
  )
  return { hooks }
}

function writeIfChanged(file: string, text: string, mode: number): void {
  try {
    if (fs.readFileSync(file, 'utf8') === text) {
      fs.chmodSync(file, mode)
      return
    }
  } catch {
    // missing; write it
  }
  const tmp = `${file}.${process.pid.toString()}.tmp`
  fs.writeFileSync(tmp, text, { mode })
  fs.renameSync(tmp, file)
}

export function installAgentFiles(home: string): AgentFiles {
  const dir = path.join(home, 'agents')
  const binDir = path.join(dir, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const hook = path.join(dir, 'cockpit-hook')
  const settings = path.join(dir, 'claude-settings.json')
  const claudeShim = path.join(binDir, 'claude')
  const run = path.join(dir, 'cockpit-run')
  const team = path.join(dir, 'cockpit-team')
  writeIfChanged(hook, HOOK_SCRIPT, 0o755)
  writeIfChanged(settings, JSON.stringify(claudeSettings(hook), null, 2) + '\n', 0o644)
  writeIfChanged(claudeShim, CLAUDE_SHIM_SCRIPT, 0o755)
  writeIfChanged(run, RUN_SCRIPT, 0o755)
  writeIfChanged(team, TEAM_SCRIPT, 0o755)
  return { dir, binDir, hook, claudeSettings: settings, claudeShim, run, team }
}
