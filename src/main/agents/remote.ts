// Panes whose preset has a host run their command on that machine over ssh.
// Nothing is installed there first: everything the agent needs to report
// goes in the ssh command itself. Pure, so it can be tested.
//
// Codex's flags and agy's env var cross as they are, and both report through
// the terminal, which ssh carries. Claude Code's hooks post to Cockpit's
// event socket, so the socket is forwarded to the remote machine with
// `ssh -R`, and the hooks are passed inline to --settings, each one calling
// curl itself. A server that refuses the forward still runs the agent, and
// Claude's OSC 7501 reports (see programStatus.ts) keep its status.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { validHost, type SshHostEntry } from '@shared/config'
import { expandHome } from '../paths'
import { CLAUDE_HOOK_EVENTS } from './events'
import { shQuote } from './launch'

export type { SshHostEntry }

/**
 * Where the forwarded socket goes on the remote machine. sshd won't bind
 * over a socket an earlier connection left behind (unless the server sets
 * StreamLocalBindUnlink), so each pane's process gets its own path.
 */
export function remoteSocketPath(token: string): string {
  return `/tmp/cockpit-${token}.sock`
}

/**
 * One hook's command, for a machine without Cockpit's hook script. Like the
 * script, it prints nothing and always exits 0. curl is found on the remote
 * PATH, since it may not be in /usr/bin there.
 */
export function inlineHookCommand(event: string): string {
  return (
    '[ -n "$COCKPIT_SOCKET" ] && [ -n "$COCKPIT_SESSION_ID" ] || exit 0; ' +
    'curl -q -s -o /dev/null --max-time 2 --unix-socket "$COCKPIT_SOCKET" ' +
    `-H "X-Cockpit-Session: $COCKPIT_SESSION_ID" -H 'Content-Type: application/json' ` +
    `--data-binary @- http://cockpit/v1/events/claude/${event} 2>/dev/null; exit 0`
  )
}

/** Claude Code's settings for a remote pane, as the JSON string --settings accepts. */
export function remoteClaudeSettings(): string {
  const hooks = Object.fromEntries(
    CLAUDE_HOOK_EVENTS.map((event) => [
      event,
      [{ hooks: [{ type: 'command', command: inlineHookCommand(event), timeout: 5 }] }]
    ])
  )
  return JSON.stringify({ hooks })
}

/** A directory for the remote shell, with a leading ~ left for it to expand. */
export function remoteDir(dir: string): string {
  if (dir === '~') return '~'
  if (dir.startsWith('~/')) return dir.length > 2 ? `~/${shQuote(dir.slice(2))}` : '~'
  return shQuote(dir)
}

/**
 * This machine's name in the path of its copies on a remote machine: the
 * hostname up to its first dot, as one safe path segment.
 */
export function machineName(hostname: string): string {
  const name = (hostname.split('.')[0] ?? '').replace(/[^A-Za-z0-9_-]/g, '-')
  return name === '' ? 'local' : name
}

/**
 * Where a remote pane starts, and the local directory to copy there first.
 *
 * - `host:dir`, the directory a remote pane reports, opens `dir` again
 *   without copying, so restarting a pane never copies over the agent's
 *   edits.
 * - A local directory, as the launcher passes, is copied into
 *   ~/.cockpit/remote/<this machine> on the host, away from the user's own
 *   files there and from another machine's copies: `~/dev/app` goes to
 *   `~/.cockpit/remote/mac/dev/app`, and `/srv/app`, outside home, to
 *   `~/.cockpit/remote/mac/root/srv/app`. Home itself and / are too big to
 *   copy, so they open the preset's directory instead.
 * - Anything else opens the preset's directory.
 */
export function remoteTarget(
  host: string,
  cwd: string | undefined,
  fallback: string,
  here: { home: string; machine: string }
): { dir: string; copyFrom: string | null } {
  const none = { dir: fallback, copyFrom: null }
  if (!cwd) return none
  if (cwd.startsWith(`${host}:`)) {
    const dir = cwd.slice(host.length + 1)
    return dir ? { dir, copyFrom: null } : none
  }
  const { home } = here
  const local = (cwd === '~' || cwd.startsWith('~/') ? home + cwd.slice(1) : cwd).replace(
    /\/+$/,
    ''
  )
  if (!local.startsWith('/') || local === home) return none
  const copies = `~/.cockpit/remote/${machineName(here.machine)}`
  if (local.startsWith(`${home}/`))
    return { dir: `${copies}/${local.slice(home.length + 1)}`, copyFrom: local }
  return { dir: `${copies}/root${local}`, copyFrom: local }
}

const PLAIN_PATH = /^[A-Za-z0-9_./:@%+-]+$/

/**
 * Encodes a string as a POSIX printf format containing no quotes or spaces,
 * so macOS openrsync (which splits --rsync-path and strips quotes) and GNU
 * rsync (which passes --rsync-path verbatim) send the exact same command.
 */
function printfOctal(s: string): string {
  let out = ''
  for (const byte of Buffer.from(s, 'utf8')) {
    if (byte === 0x25) {
      out += '%%'
      continue
    }
    const ch = String.fromCharCode(byte)
    if (/^[A-Za-z0-9_./:@+-]$/.test(ch)) out += ch
    else out += '\\\\' + byte.toString(8).padStart(3, '0')
  }
  return out
}

function remoteMkdir(target: string): string {
  if (PLAIN_PATH.test(target) && !target.startsWith('-')) return `mkdir -p ${target}`
  return `(set -f; IFS=; mkdir -p -- $(printf -- ${printfOctal(target)}))`
}

/**
 * Copies a local directory to `dir` on the host with rsync, before ssh
 * starts the agent there. Files a .gitignore ignores are left out, and so
 * are files that are newer on the host (-u), so copying again doesn't undo
 * the agent's edits. Nothing on the host is deleted. rsync creates only the
 * last directory of the path, so the remote side runs `mkdir -p` first.
 * Works with macOS's openrsync as well as GNU rsync 2.x and 3.x:
 * RSYNC_OLD_ARGS=1 RSYNC_PROTECT_ARGS=0 makes rsync 3.2.4+ pass the sh-quoted
 * remote target to the remote shell the same way openrsync and older rsync do.
 */
export function copyCommand(host: string, local: string, dir: string): string {
  // rsync's remote paths are relative to the home folder there.
  const rawTarget = dir.startsWith('~/') ? dir.slice(2) : dir
  const target = rawTarget.startsWith('-') ? `./${rawTarget}` : rawTarget
  const note = `Copying ${local} to ${host}:${dir}`
  const rsync = [
    'rsync',
    '-a',
    '-u',
    '--filter=:- .gitignore',
    `--rsync-path=${remoteMkdir(target)} && rsync`,
    `${local}/`,
    `${host}:${shQuote(`${target}/`)}`
  ]
  return `printf '%s\\n' ${shQuote(note)} && RSYNC_OLD_ARGS=1 RSYNC_PROTECT_ARGS=0 ${rsync.map(shQuote).join(' ')}`
}

export interface RemoteCommandOptions {
  /** Passed to ssh as is; validHost has checked it. */
  host: string
  /** The directory on the remote machine. */
  dir: string
  /** The agent's command line, flags and all. Omit for an interactive shell. */
  command: string | undefined
  /** Set for the command on the remote machine. */
  env: Record<string, string>
  /** Cockpit's event socket, and where to forward it to on the remote machine. */
  forward: { local: string; remote: string } | null
}

/**
 * The local command that runs `command` on the host. It's read four times:
 * by the local login shell; by the remote user's shell, which ssh hands the
 * command to and which only has to start `sh -c`; by that sh; and by a
 * remote login shell (`$SHELL -lc`), started so the agent is on the PATH the
 * user's profile sets. The login shell's part holds in sh, bash, zsh, and fish.
 */
export function remoteCommand(o: RemoteCommandOptions): string {
  const run = o.command ?? 'exec "$SHELL" -l'
  const inner = `cd ${remoteDir(o.dir)} && ${run}`
  const env = [
    'SHELL="${SHELL:-/bin/sh}"',
    ...Object.entries(o.env).map(([k, v]) => `${k}=${shQuote(v)}`)
  ]
  const login = ['env', ...env, '"${SHELL:-/bin/sh}"', '-lc', shQuote(inner)].join(' ')
  // sshd leaves the forwarded socket behind when the session ends.
  const script = o.forward
    ? `${login}; s=$?; rm -f ${shQuote(o.forward.remote)}; exit $s`
    : `exec ${login}`
  const remote = `sh -c ${shQuote(script)}`
  const args = ['ssh', '-t']
  // An ssh config that sets ExitOnForwardFailure would end the session
  // over a forward the agent can do without.
  if (o.forward)
    args.push('-o', 'ExitOnForwardFailure=no', '-R', `${o.forward.remote}:${o.forward.local}`)
  args.push('--', o.host, remote)
  return args.map(shQuote).join(' ')
}

const MAX_INCLUDE_DEPTH = 10
const MAX_INCLUDE_FILES = 100
const MAX_SSH_CONFIG_BYTES = 1024 * 1024

/** Splits an ssh_config directive line into `[keyword, ...args]`, handling `=` and quotes. */
function tokenizeSshLine(line: string): string[] {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return []
  const tokens: string[] = []
  let i = 0
  const n = trimmed.length
  while (i < n) {
    while (i < n && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++
    if (i >= n) break
    // OpenSSH allows a single `=` separator after the keyword (`HostName=10.0.0.1` or `User = nick`).
    if (tokens.length === 1 && trimmed[i] === '=') {
      i++
      continue
    }
    let tok = ''
    if (trimmed[i] === '"') {
      i++
      while (i < n && trimmed[i] !== '"') {
        tok += trimmed.charAt(i)
        i++
      }
      if (i < n && trimmed[i] === '"') i++
    } else {
      while (
        i < n &&
        trimmed[i] !== ' ' &&
        trimmed[i] !== '\t' &&
        !(tokens.length === 0 && trimmed[i] === '=')
      ) {
        tok += trimmed.charAt(i)
        i++
      }
      if (tokens.length === 0 && trimmed[i] === '=') i++
    }
    if (tok) tokens.push(tok)
  }
  return tokens
}

function isConcreteSshAlias(pattern: string): boolean {
  if (!pattern || pattern.startsWith('!')) return false
  if (pattern.includes('*') || pattern.includes('?')) return false
  return validHost(pattern)
}

interface ParsedSshAction {
  kind: 'host' | 'match' | 'option' | 'include'
  values: string[]
  key?: 'hostname' | 'user' | 'port'
  value?: string
}

function parseSshActions(text: string): ParsedSshAction[] {
  const actions: ParsedSshAction[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const tokens = tokenizeSshLine(rawLine)
    if (tokens.length < 2) continue
    const keyword = (tokens[0] ?? '').toLowerCase()
    const rest = tokens.slice(1)
    if (keyword === 'host') {
      actions.push({ kind: 'host', values: rest })
    } else if (keyword === 'match') {
      actions.push({ kind: 'match', values: rest })
    } else if (keyword === 'include') {
      actions.push({ kind: 'include', values: rest })
    } else if (keyword === 'hostname' || keyword === 'user' || keyword === 'port') {
      const value = rest[0]
      if (value) actions.push({ kind: 'option', values: rest, key: keyword, value })
    }
  }
  return actions
}

interface SshAccumulator {
  entries: Map<string, SshHostEntry>
  active: string[]
}

function applySshAction(acc: SshAccumulator, action: ParsedSshAction): void {
  if (action.kind === 'host') {
    const concrete = action.values.filter(isConcreteSshAlias)
    acc.active = concrete
    for (const alias of concrete) {
      if (!acc.entries.has(alias)) acc.entries.set(alias, { alias })
    }
    return
  }
  if (action.kind === 'match') {
    acc.active = []
    return
  }
  if (action.kind === 'option' && action.key && action.value) {
    for (const alias of acc.active) {
      const entry = acc.entries.get(alias)
      if (!entry) continue
      if (action.key === 'hostname' && entry.hostName === undefined) {
        entry.hostName = action.value
      } else if (action.key === 'user' && entry.user === undefined) {
        entry.user = action.value
      } else if (action.key === 'port' && entry.port === undefined) {
        const port = Number(action.value)
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
          entry.port = port
        }
      }
    }
  }
}

/**
 * Parses an OpenSSH client config (`~/.ssh/config`) string into concrete Host
 * entries, filtering out wildcard and negated patterns (`*`, `?`, `!`),
 * ignoring `Match` blocks, extracting `HostName`, `User`, and `Port`, and
 * deduplicating aliases with first-value-wins semantics.
 */
export function parseSshConfig(text: string): SshHostEntry[] {
  const acc: SshAccumulator = { entries: new Map(), active: [] }
  for (const action of parseSshActions(text)) {
    if (action.kind !== 'include') applySshAction(acc, action)
  }
  return [...acc.entries.values()]
}

function globSegmentToRegex(segment: string): RegExp {
  let pattern = '^'
  for (const ch of segment) {
    if (ch === '*') pattern += '.*'
    else if (ch === '?') pattern += '.'
    else pattern += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${pattern}$`)
}

/** Expands simple `*` / `?` glob segments into sorted matching file paths. */
async function expandIncludePattern(pattern: string, sshDir: string): Promise<string[]> {
  const expanded = pattern.startsWith('~/') || pattern === '~' ? expandHome(pattern) : pattern
  const resolved = path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : path.resolve(sshDir, expanded)

  if (!resolved.includes('*') && !resolved.includes('?')) {
    const st = await fs.stat(resolved).catch(() => null)
    return st?.isFile() ? [resolved] : []
  }

  const parsed = path.parse(resolved)
  const rel = resolved.slice(parsed.root.length)
  const segments = rel.split(path.sep).filter(Boolean)
  let current = [parsed.root]

  for (const seg of segments) {
    const next: string[] = []
    if (!seg.includes('*') && !seg.includes('?')) {
      for (const base of current) {
        const candidate = path.join(base, seg)
        const st = await fs.stat(candidate).catch(() => null)
        if (st) next.push(candidate)
      }
    } else {
      const re = globSegmentToRegex(seg)
      for (const base of current) {
        const entries = await fs.readdir(base).catch(() => [])
        const matched = entries.filter((name) => re.test(name)).sort()
        for (const name of matched) next.push(path.join(base, name))
      }
    }
    current = next
    if (current.length === 0) break
  }

  const files: string[] = []
  for (const p of current) {
    const st = await fs.stat(p).catch(() => null)
    if (st?.isFile()) files.push(p)
  }
  return files
}

/**
 * Reads `~/.ssh/config` (or `<sshDir>/config`) and resolves `Include`
 * directives with cycle, depth, and file-count protection. Returns concrete,
 * deduplicated SSH host entries in encounter order (empty list if missing).
 */
export async function listSshHosts(
  sshDir = path.join(os.homedir(), '.ssh')
): Promise<SshHostEntry[]> {
  const rootDir = path.resolve(expandHome(sshDir))
  const mainConfig = path.join(rootDir, 'config')
  const acc: SshAccumulator = { entries: new Map(), active: [] }
  const stack = new Set<string>()
  const visited = new Set<string>()
  let filesRead = 0

  const readFileRecursive = async (filePath: string, depth: number): Promise<void> => {
    if (depth > MAX_INCLUDE_DEPTH || filesRead >= MAX_INCLUDE_FILES) return
    const st = await fs.stat(filePath).catch(() => null)
    if (!st?.isFile() || st.size > MAX_SSH_CONFIG_BYTES) return
    const canonical = await fs.realpath(filePath).catch(() => path.resolve(filePath))
    if (stack.has(canonical) || visited.has(canonical)) return

    stack.add(canonical)
    visited.add(canonical)
    filesRead++
    try {
      const text = await fs.readFile(canonical, 'utf8')
      for (const action of parseSshActions(text)) {
        if (action.kind === 'include') {
          // Include directives in OpenSSH apply at top-level (resetting active block after included files).
          const savedActive = acc.active
          acc.active = []
          for (const pat of action.values) {
            const matched = await expandIncludePattern(pat, rootDir)
            for (const inc of matched) {
              await readFileRecursive(inc, depth + 1)
            }
          }
          acc.active = savedActive
        } else {
          applySshAction(acc, action)
        }
      }
    } catch {
      // Ignore unreadable files cleanly.
    } finally {
      stack.delete(canonical)
    }
  }

  await readFileRecursive(mainConfig, 0)
  return [...acc.entries.values()]
}
