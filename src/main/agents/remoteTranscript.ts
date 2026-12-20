// Reads a remote Claude Code session's title and token count from its
// transcript JSONL over non-interactive SSH (`tail -c ... -- <path>`).
// Keeps main responsive even on dead or password-only hosts via BatchMode=yes,
// strict timeouts with SIGTERM->SIGKILL escalation, ControlMaster reuse,
// single-flight deduplication, and exponential failure backoff per pane.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validHost } from '@shared/config'
import { shQuote } from './launch'

/** Bytes read from the end of a remote transcript file (512 KB). */
export const REMOTE_TRANSCRIPT_TAIL_BYTES = 512 * 1024
/** Hard cap above tailBytes to protect main from unexpectedly huge stdout. */
const STDOUT_HEADROOM_BYTES = 64 * 1024
const MAX_STDERR_BYTES = 64 * 1024
const MAX_TRANSCRIPT_PATH_LENGTH = 4096

/** Per-SSH-invocation wall-clock timeout before SIGTERM -> SIGKILL. */
export const REMOTE_TRANSCRIPT_TIMEOUT_MS = 5_000
const DEFAULT_KILL_GRACE_MS = 200
/** Grace period after child `exit` for pipes to flush before settling on lingering fds. */
const EXIT_CLOSE_GRACE_MS = 150

const DEFAULT_POLL_INTERVAL_MS = 10_000
export const REMOTE_TRANSCRIPT_INITIAL_BACKOFF_MS = 2_000
export const REMOTE_TRANSCRIPT_MAX_BACKOFF_MS = 60_000

const DEFAULT_CONNECT_TIMEOUT_S = 3
const DEFAULT_SERVER_ALIVE_INTERVAL_S = 5
const DEFAULT_SERVER_ALIVE_COUNT_MAX = 1
const DEFAULT_CONTROL_PERSIST_S = 60

/**
 * macOS `sockaddr_un.sun_path` is 104 bytes (103 + NUL), and OpenSSH creates a
 * temporary `<ControlPath>.<16 random chars>` (+17 bytes) before renaming it.
 */
export const MAX_SSH_CONTROL_PATH_BYTES = 103 - 17

/**
 * Claude Code writes an error or an interrupted turn as an assistant entry
 * from this model, with every usage count at zero. It says nothing about the
 * context.
 */
const SYNTHETIC_MODEL = '<synthetic>'

export interface RemoteTranscriptInfo {
  title: string | null
  /** Tokens the last main-thread request sent and received. */
  tokens: number | null
  /** The model that answered that request, such as `claude-opus-5-5`. */
  model: string | null
}

export interface SshRunResult {
  ok: boolean
  /** Process exit code, or -1 on spawn error, timeout, abort, or oversized output. */
  code: number
  stdout: string
  /** Raw byte length of captured stdout (used to detect tail truncation). */
  stdoutBytes: number
  stderr: string
  timedOut?: boolean
  aborted?: boolean
}

export interface SshRunOptions {
  timeoutMs: number
  maxStdoutBytes: number
  signal?: AbortSignal
  /** Binary to spawn (defaults to `'ssh'`; overridable in tests). */
  command?: string
  /** Delay between SIGTERM and SIGKILL in ms (defaults to 200). */
  killGraceMs?: number
}

export type SshRunner = (args: string[], opts: SshRunOptions) => Promise<SshRunResult>

export interface SshArgsOptions {
  tailBytes?: number
  controlPath?: string | null
  connectTimeoutSec?: number
  serverAliveIntervalSec?: number
  serverAliveCountMax?: number
  controlPersistSec?: number
}

export interface RemoteTranscriptReaderOptions {
  /** Cockpit home directory (preferred location for `<home>/run` SSH control sockets). */
  home: string
  /** Called when a remote transcript read yields a title and/or token count. */
  onUpdate: (paneId: string, info: RemoteTranscriptInfo) => void
  /** Bytes to read from the tail of the remote transcript. Defaults to 512 KB. */
  tailBytes?: number
  /** Per-SSH-call timeout in ms. Defaults to 5000 ms. */
  timeoutMs?: number
  /** Periodic polling and non-urgent debounce interval in ms (0 disables periodic timer). */
  pollIntervalMs?: number
  /** Initial failure backoff in ms (doubles on consecutive failures). */
  initialBackoffMs?: number
  /** Maximum failure backoff in ms. Defaults to 60000 ms. */
  maxBackoffMs?: number
  /** Injectable SSH runner (defaults to spawning `ssh`). */
  runner?: SshRunner
  /** Injectable clock for deterministic tests. */
  now?: () => number
  /** Override temporary directory used for short control-socket fallback. */
  tmpdir?: string
  /**
   * Whether a pane is actively running a turn. When provided and returning
   * false, periodic ticks run at most once after the last hook (to catch
   * asynchronously written `ai-title`) and then pause until the next hook.
   */
  isActive?: (paneId: string) => boolean
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function normalizeTailBytes(tailBytes: number | undefined): number {
  if (typeof tailBytes !== 'number' || !Number.isFinite(tailBytes) || tailBytes <= 0) {
    return REMOTE_TRANSCRIPT_TAIL_BYTES
  }
  return Math.max(1, Math.floor(tailBytes))
}

/**
 * Validates a remote Claude transcript path before sending it over SSH.
 * Must be a non-empty absolute `.jsonl` path with no control characters,
 * NUL/newlines, or `..` traversal segments.
 */
export function validRemoteTranscriptPath(filePath: string): boolean {
  if (filePath.length === 0 || filePath.length > MAX_TRANSCRIPT_PATH_LENGTH) return false
  if (!filePath.startsWith('/') || !filePath.endsWith('.jsonl')) return false
  if (hasControlChar(filePath)) return false
  if (/(?:^|\/)\.\.(?:\/|$)/.test(filePath)) return false
  return true
}

/** Remote command that prints the last `tailBytes` of `transcriptPath`. */
export function remoteTailCommand(
  transcriptPath: string,
  tailBytes = REMOTE_TRANSCRIPT_TAIL_BYTES
): string {
  const bytes = normalizeTailBytes(tailBytes)
  return `tail -c ${bytes} -- ${shQuote(transcriptPath)}`
}

/**
 * Formats a `ControlPath` value for `ssh -o`: escapes `%` so OpenSSH doesn't
 * expand tokens, and wraps in double quotes when the path contains whitespace.
 */
export function formatControlPathOption(controlPath: string): string {
  const escaped = controlPath.replaceAll('%', '%%')
  const value = /\s/.test(escaped) ? `"${escaped}"` : escaped
  return `ControlPath=${value}`
}

function isUsableControlPath(p: string): boolean {
  return (
    p.length > 0 &&
    !p.includes('"') &&
    !hasControlChar(p) &&
    Buffer.byteLength(p, 'utf8') <= MAX_SSH_CONTROL_PATH_BYTES
  )
}

/**
 * Ordered candidate ControlPath locations for `host`, each short enough for
 * macOS's 104-byte Unix socket limit (leaving room for OpenSSH's 17-byte
 * temporary mux socket suffix).
 */
export function sshControlPathCandidates(
  home: string,
  host: string,
  opts: { tmpdir?: string; uid?: number } = {}
): string[] {
  if (!validHost(host)) return []
  const hash = createHash('sha256').update(host).digest('hex').slice(0, 16)
  const name = `cm-${hash}`
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0)
  const tmpdir = path.resolve(opts.tmpdir ?? os.tmpdir())
  const dirs = [path.join(path.resolve(home), 'run'), path.join(tmpdir, `ck-ssh-${uid}`)]
  const shortTmp = path.join('/tmp', `ck-ssh-${uid}`)
  if (!dirs.includes(shortTmp)) dirs.push(shortTmp)

  const seen = new Set<string>()
  const candidates: string[] = []
  for (const dir of dirs) {
    const full = path.join(dir, name)
    if (seen.has(full) || !isUsableControlPath(full)) continue
    seen.add(full)
    candidates.push(full)
  }
  return candidates
}

/** Creates or verifies a non-symlink `0o700` directory owned by the current user. */
function ensurePrivateDir(dir: string, uid: number | null): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const st = fs.lstatSync(dir)
    if (st.isSymbolicLink() || !st.isDirectory()) return false
    if (uid !== null && st.uid !== uid) return false
    if ((st.mode & 0o077) !== 0) {
      fs.chmodSync(dir, 0o700)
      const recheck = fs.lstatSync(dir)
      if (recheck.isSymbolicLink() || !recheck.isDirectory()) return false
      if (uid !== null && recheck.uid !== uid) return false
      if ((recheck.mode & 0o077) !== 0) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Picks the first safe, short ControlPath candidate whose parent directory is
 * a private `0o700` directory owned by this user, or null if none can be used.
 */
export function prepareControlPath(
  home: string,
  host: string,
  opts: { tmpdir?: string; uid?: number } = {}
): string | null {
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : null)
  for (const candidate of sshControlPathCandidates(home, host, {
    tmpdir: opts.tmpdir,
    uid: uid ?? 0
  })) {
    if (ensurePrivateDir(path.dirname(candidate), uid)) return candidate
  }
  return null
}

/**
 * Builds the non-interactive `ssh` argv for reading a remote transcript tail.
 * Returns null if `host` or `transcriptPath` fails validation.
 */
export function buildSshArgs(
  host: string,
  transcriptPath: string,
  opts: SshArgsOptions = {}
): string[] | null {
  if (!validHost(host) || !validRemoteTranscriptPath(transcriptPath)) return null
  const tailBytes = normalizeTailBytes(opts.tailBytes)
  const connectTimeout = opts.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_S
  const aliveInterval = opts.serverAliveIntervalSec ?? DEFAULT_SERVER_ALIVE_INTERVAL_S
  const aliveCount = opts.serverAliveCountMax ?? DEFAULT_SERVER_ALIVE_COUNT_MAX
  const persist = opts.controlPersistSec ?? DEFAULT_CONTROL_PERSIST_S

  const args: string[] = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${connectTimeout}`,
    '-o',
    `ServerAliveInterval=${aliveInterval}`,
    '-o',
    `ServerAliveCountMax=${aliveCount}`,
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'ExitOnForwardFailure=no',
    '-o',
    'LogLevel=ERROR'
  ]

  if (opts.controlPath && isUsableControlPath(opts.controlPath)) {
    args.push(
      '-o',
      'ControlMaster=auto',
      '-o',
      `ControlPersist=${persist}`,
      '-o',
      formatControlPathOption(opts.controlPath)
    )
  }

  args.push('--', host, remoteTailCommand(transcriptPath, tailBytes))
  return args
}

/** Exponential backoff in ms for consecutive SSH failures, capped at `maxMs`. */
export function computeBackoffMs(
  failures: number,
  initialMs = REMOTE_TRANSCRIPT_INITIAL_BACKOFF_MS,
  maxMs = REMOTE_TRANSCRIPT_MAX_BACKOFF_MS
): number {
  if (failures <= 0 || initialMs <= 0 || maxMs <= 0) return 0
  const exp = Math.min(failures - 1, 20)
  return Math.min(maxMs, Math.round(initialMs * 2 ** exp))
}

/**
 * Parses the newest session title (`custom-title` / `ai-title`), latest
 * main-thread assistant token usage, and answering model from Claude Code
 * transcript JSONL text. When `truncated` is true, drops the potentially
 * cut-off first line.
 */
export function parseRemoteTranscriptTail(text: string, truncated = false): RemoteTranscriptInfo {
  let body = text
  if (truncated) {
    const nl = body.indexOf('\n')
    if (nl === -1) return { title: null, tokens: null, model: null }
    body = body.slice(nl + 1)
  }
  let title: string | null = null
  let tokens: number | null = null
  let model: string | null = null
  const lines = body.split('\n')
  for (let i = lines.length - 1; i >= 0 && (title === null || tokens === null); i--) {
    const line = lines[i]?.trimEnd()
    if (!line?.startsWith('{')) continue
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObj(entry)) continue
    if (title === null) {
      if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') {
        title = entry.customTitle.trim() || null
      } else if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string') {
        title = entry.aiTitle.trim() || null
      }
    }
    if (
      tokens === null &&
      entry.type === 'assistant' &&
      entry.isSidechain !== true &&
      isObj(entry.message) &&
      isObj(entry.message.usage) &&
      entry.message.model !== SYNTHETIC_MODEL
    ) {
      const u = entry.message.usage
      tokens =
        num(u.input_tokens) +
        num(u.cache_creation_input_tokens) +
        num(u.cache_read_input_tokens) +
        num(u.output_tokens)
      model = typeof entry.message.model === 'string' ? entry.message.model || null : null
    }
  }
  return { title, tokens, model }
}

/**
 * Runs non-interactive `ssh` with `stdin: 'ignore'`, bounded stdout/stderr,
 * AbortSignal cancellation, and strict timeout with SIGTERM -> SIGKILL kill.
 * Never rejects.
 */
export function runSshCommand(args: string[], opts: SshRunOptions): Promise<SshRunResult> {
  if (opts.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      code: -1,
      stdout: '',
      stdoutBytes: 0,
      stderr: '',
      aborted: true
    })
  }

  return new Promise((resolve) => {
    const binary = opts.command ?? 'ssh'
    const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | null = null
    let exitCloseTimer: ReturnType<typeof setTimeout> | null = null
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err: unknown) {
      resolve({
        ok: false,
        code: -1,
        stdout: '',
        stdoutBytes: 0,
        stderr: err instanceof Error ? err.message : String(err)
      })
      return
    }

    const terminateChild = (): void => {
      child.stdout?.destroy()
      child.stderr?.destroy()
      if (child.exitCode !== null || child.signalCode !== null) return
      try {
        child.kill('SIGTERM')
      } catch {
        // Process already exited.
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL')
            } catch {
              // Process already exited.
            }
          }
        }, killGraceMs)
        killTimer.unref()
      }
    }

    const finish = (result: SshRunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (exitCloseTimer) {
        clearTimeout(exitCloseTimer)
        exitCloseTimer = null
      }
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort)
      resolve(result)
    }

    const onAbort = (): void => {
      finish({
        ok: false,
        code: -1,
        stdout: '',
        stdoutBytes: 0,
        stderr: '',
        aborted: true
      })
      terminateChild()
    }

    const timeoutTimer = setTimeout(() => {
      finish({
        ok: false,
        code: -1,
        stdout: '',
        stdoutBytes: 0,
        stderr: '',
        timedOut: true
      })
      terminateChild()
    }, opts.timeoutMs)
    timeoutTimer.unref()

    opts.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      stdoutBytes += chunk.length
      if (stdoutBytes > opts.maxStdoutBytes) {
        finish({
          ok: false,
          code: -1,
          stdout: '',
          stdoutBytes,
          stderr: 'remote transcript output exceeded buffer limit'
        })
        terminateChild()
        return
      }
      stdoutChunks.push(chunk)
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return
      if (stderrBytes >= MAX_STDERR_BYTES) return
      const remaining = MAX_STDERR_BYTES - stderrBytes
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining)
      stderrChunks.push(slice)
      stderrBytes += slice.length
    })

    child.once('error', (err) => {
      finish({
        ok: false,
        code: -1,
        stdout: '',
        stdoutBytes: 0,
        stderr: err.message
      })
    })

    child.once('exit', (code, signal) => {
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
      if (settled) return
      // A ControlPersist or ProxyCommand descendant can keep stderr open past
      // ssh's exit; settle once buffered pipes have had a moment to flush.
      exitCloseTimer = setTimeout(() => {
        exitCloseTimer = null
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish({
          ok: code === 0 && signal === null,
          code: code ?? -1,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stdoutBytes,
          stderr: Buffer.concat(stderrChunks).toString('utf8')
        })
      }, EXIT_CLOSE_GRACE_MS)
      exitCloseTimer.unref()
    })

    child.once('close', (code, signal) => {
      finish({
        ok: code === 0 && signal === null,
        code: code ?? -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stdoutBytes,
        stderr: Buffer.concat(stderrChunks).toString('utf8')
      })
    })
  })
}

interface PaneState {
  host: string
  transcriptPath: string
  lastAttemptAt: number
  inFlight: boolean
  abort: AbortController | null
  inflightPromise: Promise<void> | null
  pendingAgain: boolean
  failures: number
  backoffUntil: number
  timer: ReturnType<typeof setInterval> | null
  idleTicks: number
  gen: number
}

/**
 * Coordinates remote Claude transcript polling over SSH with per-pane
 * single-flight deduplication, exponential failure backoff, periodic ticks,
 * and immediate cancellation on pane exit/close.
 */
export class RemoteTranscriptReader {
  private readonly home: string
  private readonly onUpdate: (paneId: string, info: RemoteTranscriptInfo) => void
  private readonly tailBytes: number
  private readonly timeoutMs: number
  private readonly pollIntervalMs: number
  private readonly initialBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly runner: SshRunner
  private readonly now: () => number
  private readonly tmpdir: string | undefined
  private readonly isActive: ((paneId: string) => boolean) | undefined

  private panes = new Map<string, PaneState>()
  private controlPaths = new Map<string, string | null>()
  private closed = false

  constructor(opts: RemoteTranscriptReaderOptions) {
    this.home = opts.home
    this.onUpdate = opts.onUpdate
    this.tailBytes = normalizeTailBytes(opts.tailBytes)
    this.timeoutMs = opts.timeoutMs ?? REMOTE_TRANSCRIPT_TIMEOUT_MS
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.initialBackoffMs = opts.initialBackoffMs ?? REMOTE_TRANSCRIPT_INITIAL_BACKOFF_MS
    this.maxBackoffMs = opts.maxBackoffMs ?? REMOTE_TRANSCRIPT_MAX_BACKOFF_MS
    this.runner = opts.runner ?? runSshCommand
    this.now = opts.now ?? Date.now
    this.tmpdir = opts.tmpdir
    this.isActive = opts.isActive
  }

  /**
   * Registers or refreshes a remote pane's transcript and triggers a read when
   * allowed by single-flight deduplication, backoff, and throttling.
   */
  request(paneId: string, host: string, transcriptPath: string, urgent = false): void {
    if (this.closed) return
    if (!validHost(host) || !validRemoteTranscriptPath(transcriptPath)) return

    let state = this.panes.get(paneId)
    if (!state) {
      state = {
        host,
        transcriptPath,
        lastAttemptAt: 0,
        inFlight: false,
        abort: null,
        inflightPromise: null,
        pendingAgain: false,
        failures: 0,
        backoffUntil: 0,
        timer: null,
        idleTicks: 0,
        gen: 0
      }
      this.panes.set(paneId, state)
    } else if (state.host !== host || state.transcriptPath !== transcriptPath) {
      state.abort?.abort()
      state.gen++
      state.host = host
      state.transcriptPath = transcriptPath
      state.lastAttemptAt = 0
      state.inFlight = false
      state.abort = null
      state.inflightPromise = null
      state.pendingAgain = false
      state.failures = 0
      state.backoffUntil = 0
    }

    state.idleTicks = 0
    this.ensureTimer(paneId, state)
    this.maybeFetch(paneId, state, urgent, false)
  }

  /** Cancels any in-flight SSH read and periodic timer for `paneId`. */
  remove(paneId: string): void {
    const state = this.panes.get(paneId)
    if (!state) return
    this.stopTimer(state)
    state.gen++
    state.abort?.abort()
    state.abort = null
    state.inFlight = false
    state.inflightPromise = null
    state.pendingAgain = false
    this.panes.delete(paneId)
  }

  /** Stops all timers and aborts every in-flight SSH process. */
  close(): void {
    this.closed = true
    for (const paneId of [...this.panes.keys()]) this.remove(paneId)
    this.controlPaths.clear()
  }

  has(paneId: string): boolean {
    return this.panes.has(paneId)
  }

  isInFlight(paneId: string): boolean {
    return this.panes.get(paneId)?.inFlight === true
  }

  /** Waits until any in-flight remote read(s) finish (including queued follow-ups). */
  async whenIdle(paneId?: string): Promise<void> {
    for (;;) {
      const pending: Promise<void>[] = []
      if (paneId !== undefined) {
        const p = this.panes.get(paneId)?.inflightPromise
        if (p) pending.push(p)
      } else {
        for (const state of this.panes.values()) {
          if (state.inflightPromise) pending.push(state.inflightPromise)
        }
      }
      if (pending.length === 0) return
      await Promise.all(pending)
    }
  }

  private controlPathFor(host: string): string | null {
    if (this.controlPaths.has(host)) return this.controlPaths.get(host) ?? null
    const prepared = prepareControlPath(this.home, host, { tmpdir: this.tmpdir })
    this.controlPaths.set(host, prepared)
    return prepared
  }

  private ensureTimer(paneId: string, state: PaneState): void {
    if (this.closed || this.pollIntervalMs <= 0 || state.timer !== null) return
    state.timer = setInterval(() => {
      this.onTick(paneId)
    }, this.pollIntervalMs)
    state.timer.unref()
  }

  private stopTimer(state: PaneState): void {
    if (state.timer !== null) {
      clearInterval(state.timer)
      state.timer = null
    }
  }

  private onTick(paneId: string): void {
    if (this.closed) return
    const state = this.panes.get(paneId)
    if (!state) return
    if (this.isActive && !this.isActive(paneId)) {
      state.idleTicks++
      // Allow one post-turn poll to pick up asynchronously written ai-title,
      // then pause until the next hook arrives so idle panes don't keep SSH open.
      if (state.idleTicks > 1) {
        this.stopTimer(state)
        return
      }
    } else {
      state.idleTicks = 0
    }
    this.maybeFetch(paneId, state, false, true)
  }

  private maybeFetch(paneId: string, state: PaneState, urgent: boolean, fromTimer: boolean): void {
    if (this.closed || this.panes.get(paneId) !== state) return
    if (state.inFlight) {
      if (urgent) state.pendingAgain = true
      return
    }
    const now = this.now()
    if (state.backoffUntil > now) return
    if (!urgent && state.lastAttemptAt > 0 && this.pollIntervalMs > 0) {
      const minGap = fromTimer ? Math.floor(this.pollIntervalMs / 2) : this.pollIntervalMs
      if (now - state.lastAttemptAt < minGap) return
    }

    const args = buildSshArgs(state.host, state.transcriptPath, {
      tailBytes: this.tailBytes,
      controlPath: this.controlPathFor(state.host)
    })
    if (!args) return

    const gen = state.gen
    const abort = new AbortController()
    state.inFlight = true
    state.abort = abort
    state.lastAttemptAt = now

    const promise = this.runner(args, {
      timeoutMs: this.timeoutMs,
      maxStdoutBytes: this.tailBytes + STDOUT_HEADROOM_BYTES,
      signal: abort.signal
    })
      .catch((): SshRunResult => ({
        ok: false,
        code: -1,
        stdout: '',
        stdoutBytes: 0,
        stderr: ''
      }))
      .then((res) => {
        this.finishFetch(paneId, state, gen, res)
      })

    state.inflightPromise = promise
  }

  private finishFetch(paneId: string, state: PaneState, gen: number, res: SshRunResult): void {
    if (this.closed || this.panes.get(paneId) !== state || state.gen !== gen) return
    state.inFlight = false
    state.abort = null
    state.inflightPromise = null

    if (res.aborted) return

    if (!res.ok) {
      state.failures++
      const delay = computeBackoffMs(state.failures, this.initialBackoffMs, this.maxBackoffMs)
      state.backoffUntil = this.now() + delay
      state.pendingAgain = false
      return
    }

    state.failures = 0
    state.backoffUntil = 0

    const truncated = res.stdoutBytes >= this.tailBytes
    const info = parseRemoteTranscriptTail(res.stdout, truncated)
    if (info.title !== null || info.tokens !== null || info.model !== null) {
      this.onUpdate(paneId, info)
    }

    if (state.pendingAgain && this.panes.get(paneId) === state && state.gen === gen) {
      state.pendingAgain = false
      this.maybeFetch(paneId, state, true, false)
    }
  }
}
