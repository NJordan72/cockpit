// Codex reports its state with OSC 7501 Program Status reports (see
// programStatus.ts) in any terminal, without a probe or a flag. As of 0.163.0
// it sends idle, working, blocked, and clear (on exit), and never done: a
// finished turn goes from working straight back to idle, as does one the
// user stops. Its blocked reports carry no kind and no message, so an
// approval looks the same as a question.
//
// Codex also reports a few seconds of working right after it starts, while it
// loads, before anything was asked. So a stretch of work is a turn only when
// a prompt went in since Codex was last idle: typed and sent with Enter, or
// given on the command line. Going idle after a turn means it ended.
//
// For the Activity panel (commands and files), Codex writes each session's
// tool calls and outputs to ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl.
// CodexSessionTailer discovers and incrementally tails each pane's active
// session file without ever mutating ~/.codex/config.toml.
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BashCommand, FileChange } from '@shared/activity'
import { clip, displayPath } from './activity'
import type { AgentReport, AgentSignal } from './events'
import { parseCodexCwd } from './history'
import { shQuote } from './launch'
import { codexMessage } from './messages'
import type { ProgramStatus } from './osc'
import { programSignal, ProgramStatusReader } from './programStatus'

/** What Cockpit's terminal sends for Shift+Enter, which starts a new line in Codex's prompt. */
const NEWLINE = '\x1b\r'
// eslint-disable-next-line no-control-regex
const PASTE = /\x1b\[200~[\s\S]*?(\x1b\[201~|$)/g

/** Whether typing this sends Codex's prompt: an Enter, not Shift+Enter or a line break in a paste. */
export function sendsPrompt(data: string): boolean {
  return data.replace(PASTE, '').replaceAll(NEWLINE, '').includes('\r')
}

/** One Codex pane's terminal output, turned into reports. */
export class CodexWatcher {
  private reader: ProgramStatusReader
  /** The user sent a prompt since Codex was last idle. */
  private sent = false
  /** The command line gave Codex its first prompt, and that turn hasn't started. */
  private queued: boolean
  /** Codex is on a turn: working on a prompt, or asking for something. */
  private turn = false
  /** Codex is working on something that isn't a turn, like loading at startup. */
  private loading = false
  /** The user pressed Esc or Ctrl+C during the turn, which may have stopped it. */
  private stopping = false

  /** `prompted`: the command line gives Codex its first prompt. */
  constructor(prompted = false, reply?: (data: string) => void, onCwd?: (cwd: string) => void) {
    this.queued = prompted
    this.reader = new ProgramStatusReader(reply, onCwd)
  }

  /** What the user typed into the pane. */
  input(data: string): void {
    // Tab sends too, or queues during a turn.
    if (sendsPrompt(data) || (data === '\t' && !this.loading)) this.sent = true
    if (this.turn && (data === '\x1b' || data === '\x03')) this.stopping = true
  }

  /** Turns one parsed ProgramStatus report into zero or more AgentReports. */
  handle(report: ProgramStatus): AgentReport[] {
    const reports: AgentReport[] = []
    const add = (signal: AgentSignal): void => {
      reports.push({ signal, transcriptPath: null, title: null })
    }
    const wasTurn = this.turn
    switch (report.state) {
      case 'working':
        if (!wasTurn && !this.sent && !this.queued) {
          this.loading = true
          return reports
        }
        if (!wasTurn) this.stopping = false
        this.turn = true
        this.queued = false
        // Carrying on after a request is part of the same turn.
        add({ kind: 'working', clears: !wasTurn })
        break
      case 'blocked':
        // A request reaches the user even outside a turn they started.
        this.turn = true
        add(programSignal('codex', report, null))
        break
      default: {
        // Back at its prompt, or gone. Loading ends quietly, and a prompt
        // sent during it runs next, as a turn of its own.
        const loaded = this.loading && !wasTurn
        this.turn = false
        this.loading = false
        if (!loaded) this.sent = false
        if (report.state === 'done' || report.state === 'error') {
          add(programSignal('codex', report, null))
        } else if (wasTurn && report.state === 'idle') {
          add({ kind: 'done', message: null, ...(this.stopping ? { stopped: true } : {}) })
        } else if (!loaded) {
          add({ kind: 'idle', keepDone: true })
        }
      }
    }
    return reports
  }

  feed(chunk: string): AgentReport[] {
    const reports: AgentReport[] = []
    for (const report of this.reader.feed(chunk)) {
      reports.push(...this.handle(report))
    }
    return reports
  }
}

// ---------------------------------------------------------------------------
// Codex session JSONL parsing & incremental tailer (Issue #41)
// ---------------------------------------------------------------------------

/** Max bytes read per chunk when tailing a rollout file. */
const MAX_READ_CHUNK = 512 * 1024
/** Max total bytes consumed in a single poll tick per pane. */
const MAX_READ_PER_POLL = 1024 * 1024
/** Max bytes scanned from the tail when attaching to an older resumed rollout file. */
const MAX_RESUME_SCAN_BYTES = 256 * 1024
/** Bytes read from the head of a rollout file to extract session_meta.cwd. */
const CODEX_HEAD_BYTES = 8192
/** How many newest rollout files to inspect during session discovery. */
const DISCOVERY_LIMIT = 40
/** Tolerance between session file mtime and pane/agent start when matching cwd. */
const MATCH_GRACE_MS = 5_000
/** Files older than this before attach are treated as resumed sessions. */
const RESUME_AGE_MS = 60_000
/** Default polling interval while at least one Codex pane is active. */
export const CODEX_POLL_MS = 1500
/** Caps for per-pane dedupe sets and pending call map. */
const MAX_SEEN = 2000
const MAX_PENDING = 500
const MAX_COMMAND = 20_000

export interface CodexFileOp {
  /** Absolute path. */
  path: string
  change: FileChange
  added: number
  removed: number
  /** True when the operation deleted the file (for Activity Log labelling). */
  deleted?: boolean
}

export interface CodexToolCall {
  callId: string | null
  label: string
  text: string
  detail: string | null
  command: BashCommand | null
  file: string | null
  files: CodexFileOp[]
  /** True when the event already represents a completed call with no separate output item. */
  completed?: boolean
}

export interface CodexToolOutput {
  callId: string
  failed: boolean
  error: string | null
}

export type CodexRecord =
  | { kind: 'cwd'; cwd: string; timestampMs: number | null }
  /** What the user typed. */
  | { kind: 'prompt'; text: string; timestampMs: number | null }
  | { kind: 'call'; callId: string | null; calls: CodexToolCall[]; timestampMs: number | null }
  | { kind: 'output'; output: CodexToolOutput; timestampMs: number | null }

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

function parseTimestamp(v: unknown): number | null {
  if (typeof v !== 'string') return null
  const ms = Date.parse(v)
  return Number.isFinite(ms) ? ms : null
}

function resolveAgainst(raw: string, cwd: string | null, home: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/')) return path.join(home, trimmed.slice(2))
  if (path.isAbsolute(trimmed)) return path.normalize(trimmed)
  return cwd && path.isAbsolute(cwd) ? path.resolve(cwd, trimmed) : null
}

function normalizeDir(p: string): string {
  const trimmed = p.length > 1 ? p.replace(/\/+$/, '') : p
  try {
    return fsSync.realpathSync(trimmed)
  } catch {
    return trimmed
  }
}

function sameDir(a: string, b: string): boolean {
  const trimA = a.length > 1 ? a.replace(/\/+$/, '') : a
  const trimB = b.length > 1 ? b.replace(/\/+$/, '') : b
  if (trimA === trimB) return true
  return normalizeDir(trimA) === normalizeDir(trimB)
}

function addBoundedSet<T>(set: Set<T>, value: T, max: number): void {
  set.add(value)
  while (set.size > max) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * Parses Codex's `*** Begin Patch` ... `*** End Patch` format into file ops
 * with line addition/removal counts.
 */
export function parseCodexPatch(
  patch: string,
  cwd: string | null,
  home = os.homedir()
): CodexFileOp[] {
  const ops: CodexFileOp[] = []
  let current: CodexFileOp | null = null
  let mode: 'add' | 'update' | 'delete' | null = null

  const flush = (): void => {
    if (current) ops.push(current)
    current = null
    mode = null
  }

  for (const rawLine of patch.split(/\r?\n/)) {
    if (rawLine === '*** Begin Patch') {
      continue
    }
    if (rawLine === '*** End Patch') {
      flush()
      break
    }
    if (rawLine.startsWith('*** Add File: ')) {
      flush()
      const file = resolveAgainst(rawLine.slice('*** Add File: '.length), cwd, home)
      if (file) {
        current = { path: file, change: 'created', added: 0, removed: 0 }
        mode = 'add'
      }
      continue
    }
    if (rawLine.startsWith('*** Update File: ')) {
      flush()
      const file = resolveAgainst(rawLine.slice('*** Update File: '.length), cwd, home)
      if (file) {
        current = { path: file, change: 'edited', added: 0, removed: 0 }
        mode = 'update'
      }
      continue
    }
    if (rawLine.startsWith('*** Move to: ')) {
      if (current && mode === 'update') {
        const moved = resolveAgainst(rawLine.slice('*** Move to: '.length), cwd, home)
        if (moved) current.path = moved
      }
      continue
    }
    if (rawLine.startsWith('*** Delete File: ')) {
      flush()
      const file = resolveAgainst(rawLine.slice('*** Delete File: '.length), cwd, home)
      if (file) {
        current = { path: file, change: 'edited', added: 0, removed: 0, deleted: true }
        mode = 'delete'
      }
      continue
    }
    if (rawLine === '*** End of File' || rawLine.startsWith('@@')) {
      continue
    }
    if (!current || !mode) continue
    if (mode === 'add') {
      if (rawLine.startsWith('+')) current.added++
    } else if (mode === 'update') {
      if (rawLine.startsWith('+')) current.added++
      else if (rawLine.startsWith('-')) current.removed++
    } else {
      if (rawLine.startsWith('-')) current.removed++
    }
  }
  flush()
  return ops
}

/** Splits a simple shell command into unquoted tokens; returns null on complex syntax. */
function splitSimpleShell(segment: string): string[] | null {
  const tokens: string[] = []
  let cur = ''
  let quote: "'" | '"' | null = null
  let inToken = false

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] ?? ''
    if (quote === "'") {
      if (ch === "'") quote = null
      else cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < segment.length) {
        cur += segment[++i] ?? ''
      } else if (ch === '$' || ch === '`') {
        return null
      } else {
        cur += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      cur += segment[++i] ?? ''
      inToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur)
        cur = ''
        inToken = false
      }
      continue
    }
    // Reject shell expansions, globs, redirects, and subshells.
    if (/[;&<>()$`*?[\]{}]/.test(ch)) return null
    cur += ch
    inToken = true
  }
  if (quote !== null) return null
  if (inToken) tokens.push(cur)
  return tokens
}

const READ_VALUE_FLAGS: Record<string, Set<string>> = {
  head: new Set(['-n', '-c']),
  tail: new Set(['-n', '-c']),
  nl: new Set(['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w'])
}

/**
 * Conservatively extracts file paths read by simple read-only shell commands
 * Codex commonly runs (`cat`, `head`, `tail`, `nl`, `sed -n`).
 */
export function extractReadFilesFromShell(
  command: string,
  cwd: string | null,
  home = os.homedir()
): CodexFileOp[] {
  const trimmed = command.trim()
  if (!trimmed || /[\n\r]|&&|\|\||[;><`]|[$][(]/.test(trimmed)) return []
  // Only inspect the first stage of a simple pipeline (e.g. `nl -ba f.ts | sed -n '1,80p'`).
  const firstStage = trimmed.split('|', 1)[0]?.trim() ?? ''
  const tokens = splitSimpleShell(firstStage)
  if (!tokens || tokens.length < 2) return []

  const cmd = path.basename(tokens[0] ?? '')
  const args = tokens.slice(1)
  const rawFiles: string[] = []

  if (cmd === 'cat') {
    for (const a of args) {
      if (a === '--') continue
      if (a.startsWith('-')) continue
      rawFiles.push(a)
    }
  } else if (cmd === 'head' || cmd === 'tail' || cmd === 'nl') {
    const takesVal = READ_VALUE_FLAGS[cmd] ?? new Set<string>()
    let afterDashDash = false
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? ''
      if (!afterDashDash && a === '--') {
        afterDashDash = true
        continue
      }
      if (!afterDashDash && takesVal.has(a)) {
        i++
        continue
      }
      if (!afterDashDash && a.startsWith('-')) continue
      rawFiles.push(a)
    }
  } else if (cmd === 'sed') {
    let hasQuiet = false
    let hasInPlace = false
    let hasExprFlag = false
    let skippedScript = false
    let afterDashDash = false
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? ''
      if (!afterDashDash && a === '--') {
        afterDashDash = true
        continue
      }
      if (!afterDashDash && a.startsWith('-')) {
        if (a === '-n' || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a)) hasQuiet = true
        if (a === '-i' || a.startsWith('-i') || a === '--in-place' || a.startsWith('--in-place=')) {
          hasInPlace = true
        }
        if (a === '-e' || a === '-f') {
          hasExprFlag = true
          i++
        } else if (a.startsWith('--expression=')) {
          hasExprFlag = true
        }
        continue
      }
      if (!hasExprFlag && !skippedScript) {
        skippedScript = true
        continue
      }
      rawFiles.push(a)
    }
    if (!hasQuiet || hasInPlace) return []
  } else {
    return []
  }

  const seen = new Set<string>()
  const out: CodexFileOp[] = []
  for (const raw of rawFiles) {
    if (!raw || raw === '-' || raw === '/dev/null') continue
    const abs = resolveAgainst(raw, cwd, home)
    if (!abs || seen.has(abs)) continue
    seen.add(abs)
    out.push({ path: abs, change: 'read', added: 0, removed: 0 })
  }
  return out
}

const SHELL_BIN = /^(?:\/[\w/.-]+\/)?(?:ba|z|da|a)?sh$/
const SHELL_C_FLAG = /^-[a-zA-Z]*c$/

function unwrapShellArgv(argv: readonly string[]): { command: string; inlinePatch: string | null } {
  if (argv.length === 0) return { command: '', inlinePatch: null }
  const first = path.basename(argv[0] ?? '')
  if (first === 'apply_patch' && typeof argv[1] === 'string') {
    return { command: '', inlinePatch: argv[1] }
  }
  if (
    argv.length === 3 &&
    SHELL_BIN.test(argv[0] ?? '') &&
    SHELL_C_FLAG.test(argv[1] ?? '') &&
    typeof argv[2] === 'string'
  ) {
    return { command: argv[2], inlinePatch: null }
  }
  return { command: argv.map(shQuote).join(' '), inlinePatch: null }
}

/** Extracts an embedded `*** Begin Patch`...`*** End Patch` block from a shell command, if any. */
function extractEmbeddedPatch(command: string): string | null {
  const start = command.indexOf('*** Begin Patch')
  if (start === -1) return null
  const end = command.indexOf('*** End Patch', start)
  return end === -1 ? command.slice(start) : command.slice(start, end + '*** End Patch'.length)
}

function parseJsonObject(v: unknown): Obj {
  if (isObj(v)) return v
  if (typeof v !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(v)
    return isObj(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

const TELLING_FIELDS = [
  'description',
  'cmd',
  'command',
  'query',
  'url',
  'file_path',
  'path',
  'pattern',
  'prompt',
  'name',
  'title'
]

function firstString(obj: Obj): string | null {
  for (const k of TELLING_FIELDS) {
    const s = str(obj[k])
    if (s) return s
  }
  for (const v of Object.values(obj)) {
    const s = str(v)
    if (s) return s
  }
  return null
}

function patchToolCalls(
  patchText: string,
  callId: string | null,
  cwd: string | null,
  home: string,
  completed?: boolean
): CodexToolCall[] {
  const ops = parseCodexPatch(patchText, cwd, home)
  if (ops.length === 0) {
    return [
      {
        callId,
        label: 'Patch',
        ...clip(patchText),
        command: null,
        file: null,
        files: [],
        completed
      }
    ]
  }
  return ops.map((op) => ({
    callId,
    label: op.deleted ? 'Delete' : op.change === 'created' ? 'Write' : 'Edit',
    ...clip(displayPath(op.path, cwd, home)),
    command: null,
    file: op.path,
    files: [op],
    completed
  }))
}

function shellToolCalls(
  rawCommand: string,
  inlinePatch: string | null,
  workdir: string | null,
  callId: string | null,
  cwd: string | null,
  home: string,
  completed?: boolean
): CodexToolCall[] {
  const cmdCwd = (workdir ? resolveAgainst(workdir, cwd, home) : null) ?? cwd
  const patchText = inlinePatch ?? extractEmbeddedPatch(rawCommand)
  if (patchText) {
    const ops = parseCodexPatch(patchText, cmdCwd, home)
    if (ops.length > 0) return patchToolCalls(patchText, callId, cmdCwd, home, completed)
  }
  const text = rawCommand.trim()
  if (!text) return []
  const readFiles = extractReadFilesFromShell(text, cmdCwd, home)
  const command: BashCommand | null =
    text.length <= MAX_COMMAND ? { text: rawCommand, cwd: cmdCwd } : null
  return [
    {
      callId,
      label: 'Shell',
      ...clip(rawCommand),
      command,
      file: readFiles.length === 1 ? (readFiles[0]?.path ?? null) : null,
      files: readFiles,
      completed
    }
  ]
}

const SHELL_TOOLS = new Set([
  'exec_command',
  'shell_command',
  'shell',
  'local_shell',
  'container.exec'
])
const READ_FILE_TOOLS = new Set(['read_file', 'view_file', 'view_image'])
const WRITE_FILE_TOOLS = new Set(['write_file', 'create_file'])
const EDIT_FILE_TOOLS = new Set(['edit_file', 'replace_in_file'])

function parseFunctionOrCustomCall(
  payload: Obj,
  isCustom: boolean,
  cwd: string | null,
  home: string
): CodexToolCall[] {
  const name = str(payload.name)
  if (!name) return []
  const callId = str(payload.call_id) ?? str(payload.id)

  if (name === 'apply_patch') {
    const raw = isCustom
      ? typeof payload.input === 'string'
        ? payload.input
        : ''
      : typeof payload.arguments === 'string' && payload.arguments.trimStart().startsWith('*** ')
        ? payload.arguments
        : (() => {
            const args = parseJsonObject(payload.arguments)
            return str(args.patch) ?? str(args.input) ?? ''
          })()
    return raw ? patchToolCalls(raw, callId, cwd, home) : []
  }

  const args = isCustom ? parseJsonObject(payload.input) : parseJsonObject(payload.arguments)

  // Skip empty write_stdin polls Codex uses to check on long-running PTY sessions.
  if (name === 'write_stdin' && !str(args.chars)) return []

  if (SHELL_TOOLS.has(name)) {
    const workdir = str(args.workdir) ?? str(args.working_directory) ?? str(args.cwd)
    if (
      Array.isArray(args.command) &&
      args.command.every((x): x is string => typeof x === 'string')
    ) {
      const { command, inlinePatch } = unwrapShellArgv(args.command)
      return shellToolCalls(command, inlinePatch, workdir, callId, cwd, home)
    }
    const rawCmd =
      (typeof args.cmd === 'string' ? args.cmd : null) ??
      (typeof args.command === 'string' ? args.command : null) ??
      ''
    return shellToolCalls(rawCmd, null, workdir, callId, cwd, home)
  }

  if (READ_FILE_TOOLS.has(name)) {
    const rawPath = str(args.file_path) ?? str(args.path) ?? str(args.target_file)
    const abs = rawPath ? resolveAgainst(rawPath, cwd, home) : null
    return [
      {
        callId,
        label: 'Read',
        ...clip(abs ? displayPath(abs, cwd, home) : (rawPath ?? '')),
        command: null,
        file: abs,
        files: abs ? [{ path: abs, change: 'read', added: 0, removed: 0 }] : []
      }
    ]
  }

  if (WRITE_FILE_TOOLS.has(name)) {
    const rawPath = str(args.file_path) ?? str(args.path) ?? str(args.target_file)
    const abs = rawPath ? resolveAgainst(rawPath, cwd, home) : null
    const content = typeof args.content === 'string' ? args.content : ''
    const added = content ? content.replace(/\n$/, '').split('\n').length : 0
    return [
      {
        callId,
        label: 'Write',
        ...clip(abs ? displayPath(abs, cwd, home) : (rawPath ?? '')),
        command: null,
        file: abs,
        files: abs ? [{ path: abs, change: 'created', added, removed: 0 }] : []
      }
    ]
  }

  if (EDIT_FILE_TOOLS.has(name)) {
    const rawPath = str(args.file_path) ?? str(args.path) ?? str(args.target_file)
    const abs = rawPath ? resolveAgainst(rawPath, cwd, home) : null
    return [
      {
        callId,
        label: 'Edit',
        ...clip(abs ? displayPath(abs, cwd, home) : (rawPath ?? '')),
        command: null,
        file: abs,
        files: abs ? [{ path: abs, change: 'edited', added: 0, removed: 0 }] : []
      }
    ]
  }

  if (name === 'grep_files' || name === 'search_files') {
    const pattern = str(args.pattern) ?? str(args.query)
    const where = str(args.path)
    const text =
      pattern && where
        ? `${pattern} in ${displayPath(resolveAgainst(where, cwd, home) ?? where, cwd, home)}`
        : (pattern ?? where ?? '')
    return [{ callId, label: 'Grep', ...clip(text), command: null, file: null, files: [] }]
  }

  if (name === 'list_dir' || name === 'find_files') {
    const target = str(args.dir_path) ?? str(args.path) ?? str(args.pattern) ?? ''
    const abs = target ? resolveAgainst(target, cwd, home) : null
    return [
      {
        callId,
        label: name === 'list_dir' ? 'List' : 'Glob',
        ...clip(abs ? displayPath(abs, cwd, home) : target),
        command: null,
        file: null,
        files: []
      }
    ]
  }

  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  const label = mcp?.[2] ?? name
  const fallbackText =
    firstString(args) ??
    (isCustom && typeof payload.input === 'string' ? payload.input : null) ??
    mcp?.[1] ??
    ''
  return [{ callId, label, ...clip(fallbackText), command: null, file: null, files: [] }]
}

function extractOutputText(output: unknown): string {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) {
    const parts: string[] = []
    for (const item of output) {
      if (isObj(item) && typeof item.text === 'string') parts.push(item.text)
    }
    return parts.join('\n')
  }
  if (isObj(output) && typeof output.output === 'string') return output.output
  return ''
}

function firstMeaningfulLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || /^(Chunk ID|Wall time|Original token count|Output):/i.test(t)) continue
    return t
  }
  return null
}

/** Determines whether a Codex tool output represents a command/patch failure. */
export function parseCodexOutputFailure(output: unknown): {
  failed: boolean
  error: string | null
} {
  if (isObj(output)) {
    const meta = isObj(output.metadata) ? output.metadata : null
    const code =
      typeof meta?.exit_code === 'number'
        ? meta.exit_code
        : typeof output.exit_code === 'number'
          ? output.exit_code
          : null
    if (code !== null && code !== 0) {
      const body = typeof output.output === 'string' ? firstMeaningfulLine(output.output) : null
      return { failed: true, error: body ?? `Exited with code ${String(code)}` }
    }
    if (output.is_error === true) {
      return { failed: true, error: str(output.error) ?? 'Tool call failed' }
    }
  }

  const raw = extractOutputText(output).trim()
  if (!raw) return { failed: false, error: null }

  if (raw.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (isObj(parsed)) {
        const meta = isObj(parsed.metadata) ? parsed.metadata : null
        const code =
          typeof meta?.exit_code === 'number'
            ? meta.exit_code
            : typeof parsed.exit_code === 'number'
              ? parsed.exit_code
              : null
        if (code !== null && code !== 0) {
          const body = typeof parsed.output === 'string' ? firstMeaningfulLine(parsed.output) : null
          return { failed: true, error: body ?? `Exited with code ${String(code)}` }
        }
        if (parsed.is_error === true) {
          return { failed: true, error: str(parsed.error) ?? 'Tool call failed' }
        }
        return { failed: false, error: null }
      }
    } catch {
      // Not valid JSON; fall through to text checks.
    }
  }

  const exitMatch =
    /(?:Process|Command) exited with code (\d+)/i.exec(raw) ?? /^Exit code:\s*(\d+)/im.exec(raw)
  if (exitMatch) {
    return Number(exitMatch[1]) !== 0
      ? { failed: true, error: `Exited with code ${exitMatch[1] ?? '?'}` }
      : { failed: false, error: null }
  }

  if (
    /apply_patch verification failed:|Failed to find expected lines|Failed to apply patch|rejected by user|execution error:/i.test(
      raw
    )
  ) {
    return { failed: true, error: firstMeaningfulLine(raw) ?? 'Tool call failed' }
  }

  return { failed: false, error: null }
}

/** Parses one JSONL line from a Codex rollout file into an activity record, or null if irrelevant. */
export function parseCodexLine(
  line: string,
  cwd: string | null,
  home = os.homedir()
): CodexRecord | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isObj(parsed)) return null

  const timestampMs = parseTimestamp(parsed.timestamp)
  const type = str(parsed.type)
  const payload = isObj(parsed.payload) ? parsed.payload : parsed

  if (type === 'session_meta' || type === 'turn_context') {
    const dir = str(payload.cwd)
    return dir && path.isAbsolute(dir) ? { kind: 'cwd', cwd: dir, timestampMs } : null
  }

  if (type !== 'response_item') return null
  const itemType = str(payload.type)

  if (itemType === 'message') {
    const said = codexMessage(parsed)
    return said?.role === 'user' ? { kind: 'prompt', text: said.text, timestampMs } : null
  }

  if (itemType === 'function_call' || itemType === 'custom_tool_call') {
    const calls = parseFunctionOrCustomCall(payload, itemType === 'custom_tool_call', cwd, home)
    if (calls.length === 0) return null
    const callId = str(payload.call_id) ?? str(payload.id)
    return { kind: 'call', callId, calls, timestampMs }
  }

  if (itemType === 'local_shell_call') {
    const action = isObj(payload.action) ? payload.action : {}
    const workdir = str(action.working_directory) ?? str(action.workdir)
    const callId = str(payload.call_id) ?? str(payload.id)
    const completed = payload.status === 'completed'
    let calls: CodexToolCall[] = []
    if (
      Array.isArray(action.command) &&
      action.command.every((x): x is string => typeof x === 'string')
    ) {
      const { command, inlinePatch } = unwrapShellArgv(action.command)
      calls = shellToolCalls(command, inlinePatch, workdir, callId, cwd, home, completed)
    } else if (typeof action.command === 'string') {
      calls = shellToolCalls(action.command, null, workdir, callId, cwd, home, completed)
    }
    if (calls.length === 0) return null
    return { kind: 'call', callId, calls, timestampMs }
  }

  if (itemType === 'web_search_call') {
    const action = isObj(payload.action) ? payload.action : {}
    const query = str(action.query) ?? str(payload.query) ?? ''
    const callId = str(payload.call_id) ?? str(payload.id)
    return {
      kind: 'call',
      callId,
      calls: [
        {
          callId,
          label: 'WebSearch',
          ...clip(query),
          command: null,
          file: null,
          files: [],
          completed: true
        }
      ],
      timestampMs
    }
  }

  if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
    const callId = str(payload.call_id)
    if (!callId) return null
    const { failed, error } = parseCodexOutputFailure(payload.output)
    return { kind: 'output', output: { callId, failed, error }, timestampMs }
  }

  return null
}

// ---------------------------------------------------------------------------
// Session file discovery & incremental tailing
// ---------------------------------------------------------------------------

async function newestRolloutFiles(sessionsDir: string, limit: number): Promise<string[]> {
  const files: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch {
      return
    }
    names.sort().reverse()
    for (const name of names) {
      if (files.length >= limit) return
      const full = path.join(dir, name)
      if (depth < 3) {
        if (/^\d+$/.test(name)) await walk(full, depth + 1)
      } else if (name.startsWith('rollout-') && name.endsWith('.jsonl')) {
        files.push(full)
      }
    }
  }
  await walk(sessionsDir, 0)
  return files
}

async function readHeadCwd(file: string): Promise<string | null> {
  const fh = await fs.open(file, 'r')
  try {
    const buf = Buffer.alloc(CODEX_HEAD_BYTES)
    const { bytesRead } = await fh.read(buf, 0, CODEX_HEAD_BYTES, 0)
    return parseCodexCwd(buf.toString('utf8', 0, bytesRead))
  } finally {
    await fh.close()
  }
}

interface PendingCall {
  label: string
  files: CodexFileOp[]
  cwd: string | null
}

interface PaneTail {
  paneId: string
  startedAt: number
  paneSpawnedAt: number
  cwd: string | null
  cwdVersion: number
  sessionCwd: string | null
  file: string | null
  offset: number
  skipUntilNewline: boolean
  minTimestampMs: number | null
  pending: Map<string, PendingCall>
  seenCalls: Set<string>
  seenOutputs: Set<string>
  inflight: Promise<void> | null
  again: boolean
}

export interface CodexTailerOptions {
  /** Returns Codex's home directory (usually ~/.codex or CODEX_HOME). */
  codexHome: () => string
  /** Optional fallback to query a pane's current cwd when not provided at spawn/OSC 7. */
  resolveCwd?: (paneId: string) => string | null | Promise<string | null>
  /** Poll interval in ms while Codex panes are attached. */
  pollMs?: number
  /** Home directory used for ~ abbreviation in display paths. */
  home?: string
  onCwd: (paneId: string, cwd: string) => void
  onTool: (paneId: string, call: CodexToolCall) => void
  onToolFailed: (paneId: string, label: string, error: string) => void
  onFiles: (paneId: string, files: readonly CodexFileOp[], cwd: string | null) => void
  /** The user sent Codex a prompt. */
  onPrompt?: (paneId: string, text: string) => void
}

/**
 * Discovers and incrementally tails Codex's rollout JSONL files for active
 * Codex panes (both preset and hand-started), claiming each file exclusively
 * so multiple Codex panes in the same cwd don't steal each other's sessions.
 */
export class CodexSessionTailer {
  private panes = new Map<string, PaneTail>()
  /** Claimed rollout file path -> owning paneId. */
  private claimed = new Map<string, string>()
  private timer: NodeJS.Timeout | null = null
  private readonly pollMs: number
  private readonly home: string

  constructor(private readonly opts: CodexTailerOptions) {
    this.pollMs = opts.pollMs ?? CODEX_POLL_MS
    this.home = opts.home ?? os.homedir()
  }

  /** Starts tailing Codex sessions for `paneId`. */
  attach(
    paneId: string,
    cwd: string | null,
    timing: { startedAt?: number; paneSpawnedAt?: number } = {}
  ): void {
    this.detach(paneId)
    const now = Date.now()
    const startedAt = timing.startedAt ?? now
    const pane: PaneTail = {
      paneId,
      startedAt,
      paneSpawnedAt: timing.paneSpawnedAt ?? startedAt,
      cwd,
      cwdVersion: 0,
      sessionCwd: cwd,
      file: null,
      offset: 0,
      skipUntilNewline: false,
      minTimestampMs: null,
      pending: new Map(),
      seenCalls: new Set(),
      seenOutputs: new Set(),
      inflight: null,
      again: false
    }
    this.panes.set(paneId, pane)
    this.ensureTimer()
    void this.poll(paneId)
  }

  /** Updates the known working directory for a pane (e.g. from OSC 7). */
  setCwd(paneId: string, cwd: string): void {
    const pane = this.panes.get(paneId)
    if (!pane || !path.isAbsolute(cwd)) return
    pane.cwdVersion++
    pane.cwd = cwd
    if (!pane.file) pane.sessionCwd = cwd
    else pane.sessionCwd ??= cwd
  }

  /** Triggers an immediate discovery/read pass for `paneId`. */
  poke(paneId: string): void {
    if (this.panes.has(paneId)) void this.poll(paneId)
  }

  /** Releases `paneId` and any rollout file it claimed. */
  detach(paneId: string): void {
    const pane = this.panes.get(paneId)
    if (!pane) return
    if (pane.file && this.claimed.get(pane.file) === paneId) {
      this.claimed.delete(pane.file)
    }
    this.panes.delete(paneId)
    if (this.panes.size === 0 && this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** The pane reading a session's rollout file, if one is. */
  paneOf(sessionId: string): string | null {
    for (const [file, paneId] of this.claimed) {
      if (file.endsWith(`-${sessionId}.jsonl`)) return paneId
    }
    return null
  }

  /** The rollout file currently claimed by `paneId`, if any. */
  claimedFile(paneId: string): string | null {
    return this.panes.get(paneId)?.file ?? null
  }

  /** Runs a discovery/read pass for one pane or all attached panes. */
  async poll(paneId?: string): Promise<void> {
    if (paneId !== undefined) {
      const pane = this.panes.get(paneId)
      if (pane) await this.pollPane(pane)
      return
    }
    await Promise.all([...this.panes.values()].map((p) => this.pollPane(p)))
  }

  close(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.panes.clear()
    this.claimed.clear()
  }

  private ensureTimer(): void {
    if (this.timer || this.pollMs <= 0) return
    this.timer = setInterval(() => {
      void this.poll()
    }, this.pollMs)
  }

  private pollPane(pane: PaneTail): Promise<void> {
    if (pane.inflight) {
      pane.again = true
      return pane.inflight
    }
    const run = this.runPoll(pane)
    pane.inflight = run
    return run
  }

  private shouldContinue(pane: PaneTail): boolean {
    return pane.again && this.panes.get(pane.paneId) === pane
  }

  private async runPoll(pane: PaneTail): Promise<void> {
    try {
      do {
        pane.again = false
        if (this.panes.get(pane.paneId) !== pane) return
        if (!pane.file) await this.discover(pane)
        if (this.panes.get(pane.paneId) !== pane) return
        if (pane.file) await this.readNew(pane)
      } while (this.shouldContinue(pane))
    } finally {
      pane.inflight = null
    }
  }

  private async discover(pane: PaneTail): Promise<void> {
    if (this.opts.resolveCwd) {
      const versionBefore = pane.cwdVersion
      try {
        const resolved = await this.opts.resolveCwd(pane.paneId)
        if (
          this.panes.get(pane.paneId) === pane &&
          pane.cwdVersion === versionBefore &&
          resolved &&
          path.isAbsolute(resolved)
        ) {
          pane.cwd = resolved
          pane.sessionCwd = resolved
        }
      } catch {
        // ignore cwd lookup failures
      }
    }
    if (this.panes.get(pane.paneId) !== pane || pane.file) return

    const sessionsDir = path.join(this.opts.codexHome(), 'sessions')
    const candidates = await newestRolloutFiles(sessionsDir, DISCOVERY_LIMIT)
    if (candidates.length === 0 || this.panes.get(pane.paneId) !== pane || pane.file) return

    const minMtime = pane.cwd
      ? Math.max(pane.paneSpawnedAt - MATCH_GRACE_MS, pane.startedAt - MATCH_GRACE_MS)
      : Math.max(pane.paneSpawnedAt, pane.startedAt - 2000)

    const inspected = await Promise.all(
      candidates.map(async (file) => {
        if (this.claimed.has(file)) return null
        try {
          const st = await fs.stat(file)
          if (!st.isFile() || st.mtimeMs < minMtime) return null
          const cwd = await readHeadCwd(file)
          return { file, st, cwd }
        } catch {
          return null
        }
      })
    )

    if (this.panes.get(pane.paneId) !== pane || pane.file) return

    const matching = inspected
      .filter((item): item is NonNullable<typeof item> => {
        if (!item) return false
        // Re-check synchronously after async work so concurrent polls can't steal a claim.
        if (this.claimed.has(item.file)) return false
        if (pane.cwd) return item.cwd !== null && sameDir(item.cwd, pane.cwd)
        return true
      })
      .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)

    const chosen = matching[0]
    if (!chosen) return

    this.claimed.set(chosen.file, pane.paneId)
    pane.file = chosen.file
    if (chosen.cwd) {
      pane.sessionCwd = chosen.cwd
      this.opts.onCwd(pane.paneId, chosen.cwd)
    }

    // If attaching to a pre-existing older rollout (e.g. `codex resume`), scan
    // only the recent tail and skip historical entries older than this session.
    const isResumed =
      chosen.st.size > 0 &&
      chosen.st.birthtimeMs > 0 &&
      chosen.st.birthtimeMs < pane.startedAt - RESUME_AGE_MS
    if (isResumed) {
      pane.minTimestampMs = pane.startedAt - MATCH_GRACE_MS
      if (chosen.st.size > MAX_RESUME_SCAN_BYTES) {
        pane.offset = chosen.st.size - MAX_RESUME_SCAN_BYTES
        pane.skipUntilNewline = true
      }
    }
  }

  private async readNew(pane: PaneTail): Promise<void> {
    const file = pane.file
    if (!file) return

    let st: fsSync.Stats
    try {
      st = await fs.stat(file)
    } catch {
      // File disappeared; release claim so discovery can retry.
      if (this.claimed.get(file) === pane.paneId) this.claimed.delete(file)
      pane.file = null
      pane.offset = 0
      pane.skipUntilNewline = false
      return
    }

    if (st.size < pane.offset) {
      pane.offset = 0
      pane.skipUntilNewline = false
    }
    if (st.size === pane.offset) return

    let fh: fs.FileHandle
    try {
      fh = await fs.open(file, 'r')
    } catch {
      return
    }
    try {
      let consumed = 0
      while (consumed < MAX_READ_PER_POLL && pane.offset < st.size) {
        if (this.panes.get(pane.paneId) !== pane) return
        const toRead = Math.min(MAX_READ_CHUNK, st.size - pane.offset, MAX_READ_PER_POLL - consumed)
        if (toRead <= 0) break
        const buf = Buffer.allocUnsafe(toRead)
        const { bytesRead } = await fh.read(buf, 0, toRead, pane.offset)
        if (bytesRead <= 0) break

        let sliceStart = 0
        if (pane.skipUntilNewline) {
          const nl = buf.indexOf(0x0a, 0)
          if (nl === -1 || nl >= bytesRead) {
            pane.offset += bytesRead
            consumed += bytesRead
            continue
          }
          pane.skipUntilNewline = false
          sliceStart = nl + 1
        }

        const lastNl = buf.lastIndexOf(0x0a, bytesRead - 1)
        if (lastNl < sliceStart) {
          if (sliceStart > 0) {
            pane.offset += sliceStart
            consumed += sliceStart
            continue
          }
          if (bytesRead === MAX_READ_CHUNK) {
            // Single line exceeds MAX_READ_CHUNK: skip it safely without unbounded buffering.
            pane.offset += bytesRead
            consumed += bytesRead
            pane.skipUntilNewline = true
            continue
          }
          // Incomplete trailing line still being written; wait for the next poll.
          break
        }

        const text = buf.subarray(sliceStart, lastNl).toString('utf8')
        pane.offset += lastNl + 1
        consumed += lastNl + 1
        this.processChunk(pane, text)
      }
    } finally {
      await fh.close()
    }
  }

  private processChunk(pane: PaneTail, text: string): void {
    for (const line of text.split('\n')) {
      if (this.panes.get(pane.paneId) !== pane) return
      const record = parseCodexLine(line, pane.sessionCwd ?? pane.cwd, this.home)
      if (!record) continue
      if (record.kind === 'cwd') {
        pane.sessionCwd = record.cwd
        this.opts.onCwd(pane.paneId, record.cwd)
        continue
      }
      if (
        pane.minTimestampMs !== null &&
        record.timestampMs !== null &&
        record.timestampMs < pane.minTimestampMs
      ) {
        continue
      }
      if (record.kind === 'prompt') {
        this.opts.onPrompt?.(pane.paneId, record.text)
        continue
      }
      if (record.kind === 'call') {
        if (record.callId) {
          if (pane.seenCalls.has(record.callId)) continue
          addBoundedSet(pane.seenCalls, record.callId, MAX_SEEN)
        }
        const allFiles: CodexFileOp[] = []
        let completed = false
        for (const call of record.calls) {
          this.opts.onTool(pane.paneId, call)
          allFiles.push(...call.files)
          if (call.completed) completed = true
        }
        const cwd = pane.sessionCwd ?? pane.cwd
        if (completed || !record.callId) {
          if (allFiles.length > 0) this.opts.onFiles(pane.paneId, allFiles, cwd)
        } else {
          const label = record.calls.length === 1 ? (record.calls[0]?.label ?? 'Tool') : 'Patch'
          setBoundedMap(pane.pending, record.callId, { label, files: allFiles, cwd }, MAX_PENDING)
        }
      } else {
        const { callId, failed, error } = record.output
        if (pane.seenOutputs.has(callId)) continue
        addBoundedSet(pane.seenOutputs, callId, MAX_SEEN)
        const pending = pane.pending.get(callId)
        if (!pending) continue
        pane.pending.delete(callId)
        if (failed) {
          this.opts.onToolFailed(pane.paneId, pending.label, error ?? 'Tool call failed')
        } else if (pending.files.length > 0) {
          this.opts.onFiles(pane.paneId, pending.files, pending.cwd ?? pane.sessionCwd ?? pane.cwd)
        }
      }
    }
  }
}
