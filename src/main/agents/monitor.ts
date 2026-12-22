// Ties agent awareness together: the event socket, the files Claude Code's
// hooks use (plus the local Shell `claude` shim), terminal reports (Codex's,
// agy's, Claude's, and passive OSC 7501 detection on Shell panes), Codex's
// session JSONL tailer, each pane's status and activity, notifications, and
// transcript details.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ActivityUpdate } from '@shared/activity'
import { validHost } from '@shared/config'
import type { AgentKind } from '@shared/widgets'
import { claudeHome, codexHome } from '../paths'
import { AGY_OSC7501_ENV, prependPath, stripPathDir, SYNC_OUTPUT_ENV } from '../ptyEnv'
import { ActivityLog, parseTaskNotification } from './activity'
import { CodexSessionTailer, CodexWatcher } from './codex'
import { parseClaudeHook, type AgentReport, type AgentSignal } from './events'
import { installAgentFiles, type AgentFiles } from './files'
import { agentEnv, agentLaunch, type AgentLaunch, type LaunchOptions } from './launch'
import { claudePrompt } from './messages'
import { Notifier, type NotifierDeps } from './notifier'
import { agentFromProgramApp, ProgramStatusReader, ProgramStatusWatcher } from './programStatus'
import { remoteClaudeSettings, remoteCommand, remoteSocketPath } from './remote'
import { RemoteTranscriptReader, type SshRunner } from './remoteTranscript'
import { StopGate } from './stopGate'
import {
  EventServer,
  socketPath,
  type IncomingEvent,
  type RunRequestHandler,
  type TeamRequestHandler
} from './server'
import { onTurn, StatusTracker, type PaneStatus } from './tracker'
import { readTranscript } from './transcript'

/** How often a running Claude session's transcript is read for its title and tokens. */
const TRANSCRIPT_EVERY_MS = 10_000

/**
 * COCKPIT_AGENT_LOG=<file> appends one line per agent report: the pane, the
 * event, and what it did to the status. Payloads aren't logged.
 */
function logReport(paneId: string | null, source: string, signal: AgentSignal): void {
  const file = process.env.COCKPIT_AGENT_LOG
  if (!file) return
  // Messages can quote the conversation or a command; leave them out.
  const fields = Object.entries(signal).filter(([k]) => k !== 'message')
  const line = JSON.stringify({
    t: new Date().toISOString(),
    pane: paneId,
    source,
    ...Object.fromEntries(fields)
  })
  fs.appendFile(file, line + '\n', { mode: 0o600 }, () => undefined)
}

export interface AgentMonitorOptions extends Omit<NotifierDeps, 'status'> {
  home: string
  /** A pane's status, title, or token count changed. */
  onChange: (paneId: string) => void
  /** A pane's status changed from `prev`; called before onChange. */
  onStatus?: (paneId: string, prev: PaneStatus | null, next: PaneStatus) => void
  /** An agent was sent a prompt. Claude Code and a local Codex say what it was. */
  onPrompt?: (paneId: string, text: string) => void
  /** An agent looks done with its turn, but it may be going on; `onWentOn` or its status tells. */
  onMaybeDone?: (paneId: string) => void
  /** It went on with the same turn. */
  onWentOn?: (paneId: string) => void
  /** What `started`, `asking`, or `holding` says may have changed, though the status is the same. */
  onFree?: (paneId: string) => void
  /** A pane's activity log, files, or subagents changed. */
  onActivity: (update: ActivityUpdate) => void
  /** Answers cockpit-run on the event socket. */
  runRequests?: RunRequestHandler
  /** Answers cockpit-team on the event socket. */
  teamRequests?: TeamRequestHandler
  /** Writes to a pane's input as its terminal would, to answer an agent's probe. */
  reply?: (paneId: string, data: string) => void
  /** Optional fallback for looking up a pane's current working directory (Codex JSONL discovery). */
  paneCwd?: (paneId: string) => string | null | Promise<string | null>
  /** Override Codex home directory (defaults to codexHome()). */
  codexHome?: string
  /** Override Codex JSONL polling interval in ms. */
  codexPollMs?: number
  /** How long an unclear Stop is watched (tests; see stopGate.ts). */
  decideMs?: number
  /** Injectable SSH runner for remote Claude transcript reads (tests). */
  remoteTranscriptRunner?: SshRunner
  /** Override remote Claude transcript polling interval in ms (0 disables periodic timer). */
  remoteTranscriptPollMs?: number
}

/** Reads an agent's reports out of its pane's output (Codex, agy, remote Claude). */
interface TerminalWatcher {
  feed(chunk: string): AgentReport[]
  /** What the user typed into the pane, for a watcher that needs it. */
  input?(data: string): void
}

type ShellWatcherEvent =
  | { kind: 'start'; agent: AgentKind }
  | { kind: 'report'; agent: AgentKind | null; report: AgentReport }
  | { kind: 'clear'; agent: AgentKind | null }

/**
 * Passively watches a Shell pane for OSC 7501 Program Status reports (and OSC 7
 * cwd notifications) so hand-started `codex`, `agy`, or `claude` sessions are
 * tracked automatically and revert cleanly to plain Shell mode on `state=clear`.
 */
class ShellProgramWatcher {
  private reader: ProgramStatusReader
  private active: {
    agent: AgentKind | null
    delegate: CodexWatcher | ProgramStatusWatcher
  } | null = null

  constructor(reply?: (data: string) => void, onCwd?: (cwd: string) => void) {
    this.reader = new ProgramStatusReader(reply, onCwd)
  }

  input(data: string): void {
    if (this.active?.delegate instanceof CodexWatcher) {
      this.active.delegate.input(data)
    }
  }

  reset(): void {
    this.active = null
    this.reader.reset()
  }

  feed(chunk: string): ShellWatcherEvent[] {
    const events: ShellWatcherEvent[] = []
    for (const status of this.reader.feed(chunk)) {
      if (status.state === 'clear') {
        if (!this.active) {
          this.reader.reset()
          continue
        }
        const prevAgent = this.active.agent
        this.active = null
        this.reader.reset()
        events.push({ kind: 'clear', agent: prevAgent })
        continue
      }
      const detected = agentFromProgramApp(status.app)
      if (!this.active || (detected !== null && this.active.agent !== detected)) {
        const delegate =
          detected === 'codex' ? new CodexWatcher(false) : new ProgramStatusWatcher(detected)
        this.active = { agent: detected, delegate }
        if (detected !== null) events.push({ kind: 'start', agent: detected })
      }
      for (const report of this.active.delegate.handle(status)) {
        events.push({ kind: 'report', agent: this.active.agent, report })
      }
    }
    return events
  }
}

interface Watched {
  /** Agent determined at pane spawn (null for Shell panes). */
  spawnAgent: AgentKind | null
  /** Currently active agent in the pane (promoted dynamically on Shell panes). */
  agent: AgentKind | null
  /** Timestamp when the pane was spawned. */
  spawnedAt: number
  /** Preset agent terminal watcher (null on Shell panes). */
  watcher: TerminalWatcher | null
  /** Passive OSC 7501 watcher (non-null on Shell panes). */
  shell: ShellProgramWatcher | null
  /** Claude's hooks got through, so they drive the status and its terminal reports don't. */
  hooked: boolean
  /** Last signal kind emitted by the terminal watcher. */
  lastSignal: AgentSignal['kind'] | null
  /** What the agent's terminal status says: working, asking for something, or at its prompt. Null until it says. */
  terminal: 'busy' | 'asking' | 'free' | null
  /** The agent has reported something, so it has started. */
  heard: boolean
  /** It was launched with a prompt, and that turn hasn't begun. */
  promptDue: boolean
  /** What the user sent Claude during its turn, which it takes up at the next chance. */
  ahead: string[]
}

/** A prompt an agent was launched with that starts no turn in this long isn't going to. */
const PROMPT_DUE_MS = 30_000

/** What every pane's watcher starts with. */
const unheard = (
  prompted: boolean
): Pick<Watched, 'hooked' | 'lastSignal' | 'terminal' | 'heard' | 'promptDue' | 'ahead'> => ({
  hooked: false,
  lastSignal: null,
  terminal: null,
  heard: false,
  promptDue: prompted,
  ahead: []
})

interface Transcript {
  path: string
  lastRead: number
  reading: boolean
  /** A turn ended during a read; read once more when it finishes. */
  again: boolean
}

export class AgentMonitor {
  readonly files: AgentFiles
  readonly activity: ActivityLog
  private readonly server: EventServer
  private readonly tracker: StatusTracker
  private readonly notifier: Notifier
  private readonly codexTailer: CodexSessionTailer
  private readonly remoteTranscripts: RemoteTranscriptReader
  private watchers = new Map<string, Watched>()
  /** Known working directory per local pane (from spawn, OSC 7, or Codex JSONL). */
  private paneCwds = new Map<string, string>()
  /** Panes whose agent runs on another machine; its files aren't on this one. */
  private remote = new Set<string>()
  /** SSH host per remote pane (recorded via spawn or remoteCommand). */
  private remoteHosts = new Map<string, string>()
  private transcripts = new Map<string, Transcript>()
  private focused: string | null = null
  /** True while tracker.report() is processing a Claude hook that activity.claude() will handle next. */
  private inClaudeHook = false

  private readonly onChange: (paneId: string) => void
  private readonly onPrompt: (paneId: string, text: string) => void
  private readonly onFree: (paneId: string) => void
  private readonly onMaybeDone: (paneId: string) => void
  private readonly onWentOn: (paneId: string) => void
  private readonly stops: StopGate
  private readonly reply: (paneId: string, data: string) => void

  constructor(opts: AgentMonitorOptions) {
    this.onChange = opts.onChange
    this.onPrompt = opts.onPrompt ?? (() => undefined)
    this.onFree = opts.onFree ?? (() => undefined)
    this.onMaybeDone = opts.onMaybeDone ?? (() => undefined)
    this.onWentOn = opts.onWentOn ?? (() => undefined)
    this.stops = new StopGate(opts.decideMs)
    this.reply = opts.reply ?? (() => undefined)
    this.files = installAgentFiles(opts.home)
    this.activity = new ActivityLog(opts.onActivity)
    this.notifier = new Notifier({ ...opts, status: (id) => this.tracker.get(id) })
    this.tracker = new StatusTracker(
      (paneId, prev, next) => {
        if (
          !this.inClaudeHook &&
          prev &&
          (prev.status === 'working' || prev.status === 'needs-input') &&
          next.status === 'idle'
        ) {
          this.activity.idle(paneId)
        }
        const watched = this.watchers.get(paneId)
        if (watched && onTurn(next)) watched.promptDue = false
        this.notifier.changed(paneId, prev, next)
        opts.onStatus?.(paneId, prev, next)
        opts.onChange(paneId)
      },
      undefined,
      (paneId) => paneId === this.focused
    )
    this.codexTailer = new CodexSessionTailer({
      codexHome: () => opts.codexHome ?? codexHome(),
      resolveCwd: opts.paneCwd,
      pollMs: opts.codexPollMs,
      onCwd: (paneId, dir) => {
        this.paneCwds.set(paneId, dir)
        this.activity.setCwd(paneId, dir)
      },
      onTool: (paneId, call) => {
        this.tracker.recordToolCall(paneId)
        this.activity.codexTool(paneId, {
          label: call.label,
          text: call.text,
          detail: call.detail,
          command: call.command,
          file: call.file
        })
      },
      onToolFailed: (paneId, label, error) => {
        this.activity.codexToolFailed(paneId, label, error)
      },
      onFiles: (paneId, files, cwd) => {
        this.activity.codexFiles(paneId, files, cwd)
      },
      onPrompt: (paneId, text) => this.onPrompt(paneId, text)
    })
    this.remoteTranscripts = new RemoteTranscriptReader({
      home: opts.home,
      pollIntervalMs: opts.remoteTranscriptPollMs ?? TRANSCRIPT_EVERY_MS,
      runner: opts.remoteTranscriptRunner,
      isActive: (paneId) => {
        const st = this.tracker.get(paneId)
        return st !== null && (st.status === 'working' || st.status === 'needs-input')
      },
      onUpdate: (paneId, info) => {
        if (!this.remote.has(paneId)) return
        this.tracker.annotate(paneId, info)
      }
    })
    this.server = new EventServer(
      socketPath(opts.home),
      (e) => this.onEvent(e),
      opts.runRequests,
      opts.teamRequests
    )
  }

  async start(): Promise<void> {
    await this.server.start()
  }

  close(): void {
    this.stops.close()
    this.server.close()
    this.codexTailer.close()
    this.remoteTranscripts.close()
    this.remoteHosts.clear()
    this.notifier.close()
    this.tracker.close()
    this.activity.close()
  }

  /**
   * The command to run for a preset, with whatever its agent needs to report
   * here. On a remote machine, Claude's hooks go inline, since the settings
   * file is on this one.
   */
  launch(command: string | undefined, opts: LaunchOptions = {}, remote = false): AgentLaunch {
    const files = remote ? { claudeSettings: remoteClaudeSettings() } : this.files
    return agentLaunch(command, files, opts)
  }

  /**
   * A pane's process is about to start. Returns the env vars that tie its
   * events to it, and any its agent needs to report at all. `prompted`: the
   * command gives the agent its first prompt (see AgentLaunch). `cwd`: optional
   * initial working directory for local panes (used to match Codex JSONL files).
   */
  spawn(
    paneId: string,
    agent: AgentKind | null,
    remote = false,
    prompted = false,
    cwd?: string,
    host?: string
  ): Record<string, string> {
    const token = randomUUID()
    const now = Date.now()
    this.transcripts.delete(paneId)
    this.remoteTranscripts.remove(paneId)
    this.remoteHosts.delete(paneId)
    this.codexTailer.detach(paneId)
    if (remote) {
      this.remote.add(paneId)
      if (host && validHost(host)) this.remoteHosts.set(paneId, host)
    } else {
      this.remote.delete(paneId)
    }
    if (!remote && cwd && path.isAbsolute(cwd)) this.paneCwds.set(paneId, cwd)
    else this.paneCwds.delete(paneId)

    const reply = (data: string): void => this.reply(paneId, data)
    const onCwd = remote ? undefined : (dir: string): void => this.setCwd(paneId, dir)
    if (agent === 'codex') {
      this.watchers.set(paneId, {
        spawnAgent: 'codex',
        agent: 'codex',
        spawnedAt: now,
        watcher: new CodexWatcher(prompted, reply, onCwd),
        shell: null,
        ...unheard(prompted)
      })
    } else if (agent === 'agy' || agent === 'claude') {
      this.watchers.set(paneId, {
        spawnAgent: agent,
        agent,
        spawnedAt: now,
        watcher: new ProgramStatusWatcher(agent, reply, onCwd),
        shell: null,
        ...unheard(prompted)
      })
    } else {
      this.watchers.set(paneId, {
        spawnAgent: null,
        agent: null,
        spawnedAt: now,
        watcher: null,
        shell: new ShellProgramWatcher(reply, onCwd),
        ...unheard(false)
      })
    }

    this.tracker.spawn(paneId, token, agent)
    this.activity.started(paneId, agent)
    if (!remote && cwd && path.isAbsolute(cwd)) this.activity.setCwd(paneId, cwd)
    if (agent === 'codex' && !remote) {
      this.codexTailer.attach(paneId, this.paneCwds.get(paneId) ?? null, {
        startedAt: now,
        paneSpawnedAt: now
      })
    }

    // Local Shell panes get the interactive `claude` shim ahead of PATH so
    // hand-started `claude` gets Cockpit hooks without editing user dotfiles.
    // Preset agent panes and remote panes only get the agents folder (`cockpit-run`).
    const localShell = agent === null && !remote
    const PATH = localShell
      ? prependPath(process.env.PATH, [this.files.binDir, this.files.dir])
      : prependPath(stripPathDir(process.env.PATH, this.files.binDir), [this.files.dir])
    return {
      ...AGY_OSC7501_ENV,
      ...agentEnv(agent),
      COCKPIT_SESSION_ID: token,
      COCKPIT_SOCKET: this.server.path,
      ...(localShell ? { COCKPIT_CLAUDE_SETTINGS: this.files.claudeSettings } : {}),
      PATH
    }
  }

  /** Updates a local pane's known working directory (e.g. from OSC 7 or host CWD lookup). */
  setCwd(paneId: string, cwd: string): void {
    if (this.remote.has(paneId) || !path.isAbsolute(cwd)) return
    this.paneCwds.set(paneId, cwd)
    this.activity.setCwd(paneId, cwd)
    this.codexTailer.setCwd(paneId, cwd)
  }

  /** Runs an immediate Codex JSONL discovery/read pass (useful in tests or on demand). */
  pollCodex(paneId?: string): Promise<void> {
    return this.codexTailer.poll(paneId)
  }

  /** Waits for any in-flight remote Claude transcript fetches to settle (useful in tests). */
  waitForRemoteTranscript(paneId?: string): Promise<void> {
    return this.remoteTranscripts.whenIdle(paneId)
  }

  /** Whether the pane's agent has started, and taken up the prompt it was launched with. */
  started(paneId: string): boolean {
    const w = this.watchers.get(paneId)
    return w !== undefined && w.heard && !w.promptDue
  }

  /**
   * Whether the agent has a dialog open. Its status here moves on as soon as
   * the user presses a key that may answer one; the terminal knows for sure.
   */
  asking(paneId: string): boolean {
    return (
      this.tracker.get(paneId)?.status === 'needs-input' ||
      this.watchers.get(paneId)?.terminal === 'asking'
    )
  }

  /** Why nothing should be typed for the user yet, though the agent looks idle; null when it can be. */
  holding(paneId: string): string | null {
    if (!this.started(paneId)) return 'Waiting for the agent to start'
    // Its terminal knows better than its hooks when a turn is really over.
    return this.watchers.get(paneId)?.terminal === 'busy' ? 'Waiting for the agent to finish' : null
  }

  /** The directory a pane on this machine works in, as last reported; null for a remote pane. */
  localCwd(paneId: string): string | null {
    return this.remote.has(paneId) ? null : this.activity.cwd(paneId)
  }

  /** The pane an agent's conversation is open in, or null. Antigravity CLI doesn't say. */
  conversationPane(agent: AgentKind, sessionId: string): string | null {
    if (agent === 'codex') return this.codexTailer.paneOf(sessionId)
    return agent === 'claude' ? this.tracker.paneInSession(sessionId) : null
  }

  /** Returns the live pane id that owns `token` (`COCKPIT_SESSION_ID`), or null. */
  paneForToken(token: string): string | null {
    return this.tracker.paneFor(token)
  }

  /**
   * The local command for a remote pane (see remote.ts). `env` is what spawn
   * returned; the remote machine gets SYNC_OUTPUT_ENV and AGY_OSC7501_ENV,
   * which ssh doesn't carry, its agent's own vars and, for Claude or team
   * panes, the session token and the forwarded socket.
   */
  remoteCommand(
    host: string,
    dir: string,
    launch: AgentLaunch,
    env: Record<string, string>
  ): string {
    const token = env.COCKPIT_SESSION_ID ?? ''
    const paneId = token ? this.tracker.paneFor(token) : null
    if (paneId && this.remote.has(paneId) && validHost(host)) {
      this.remoteHosts.set(paneId, host)
    }
    const isTeam = Boolean(env.COCKPIT_TEAM_ID)
    // ssh -R splits its argument at ":", so a socket path holding one can't be forwarded.
    const forward =
      (launch.agent === 'claude' || isTeam) && token && !this.server.path.includes(':')
        ? { local: this.server.path, remote: remoteSocketPath(token) }
        : null
    const teamEnv: Record<string, string> = {}
    for (const k of [
      'COCKPIT_TEAM_ID',
      'COCKPIT_TEAM_AGENT',
      'COCKPIT_TEAM_ROLE',
      'COCKPIT_TEAM_LEADER'
    ] as const) {
      const val = env[k]
      if (val) teamEnv[k] = val
    }
    return remoteCommand({
      host,
      dir,
      command: launch.command,
      env: {
        ...SYNC_OUTPUT_ENV,
        ...AGY_OSC7501_ENV,
        ...agentEnv(launch.agent),
        ...teamEnv,
        ...(forward ? { COCKPIT_SESSION_ID: token, COCKPIT_SOCKET: forward.remote } : {})
      },
      forward
    })
  }

  status(paneId: string): PaneStatus | null {
    return this.tracker.get(paneId)
  }

  output(paneId: string, data: string): void {
    this.tracker.output(paneId)
    this.stops.drew(paneId)
    const watched = this.watchers.get(paneId)
    if (!watched) return

    if (watched.shell) {
      for (const ev of watched.shell.feed(data)) {
        if (ev.kind === 'start') {
          if (watched.hooked) continue
          const prevAgent = watched.agent
          watched.agent = ev.agent
          this.tracker.promote(paneId, ev.agent)
          if (prevAgent !== ev.agent) {
            this.activity.agentStarted(paneId, ev.agent)
            if (ev.agent === 'codex' && !this.remote.has(paneId)) {
              this.codexTailer.attach(paneId, this.paneCwds.get(paneId) ?? null, {
                startedAt: Date.now(),
                paneSpawnedAt: watched.spawnedAt
              })
            } else {
              this.codexTailer.detach(paneId)
            }
          }
          continue
        }
        if (ev.kind === 'clear') {
          this.demoteShellPane(paneId, watched, true)
          continue
        }
        this.applyTerminalReport(paneId, watched, ev.report)
      }
      return
    }

    if (!watched.watcher) return
    for (const r of watched.watcher.feed(data)) {
      this.applyTerminalReport(paneId, watched, r)
    }
  }

  input(paneId: string, data: string): void {
    const watched = this.watchers.get(paneId)
    watched?.watcher?.input?.(data)
    watched?.shell?.input(data)
    this.tracker.input(paneId, data)
  }

  resized(paneId: string): void {
    this.tracker.resized(paneId)
  }

  exited(paneId: string): void {
    this.stops.drop(paneId)
    this.watchers.delete(paneId)
    this.paneCwds.delete(paneId)
    this.remote.delete(paneId)
    this.remoteHosts.delete(paneId)
    this.transcripts.delete(paneId)
    this.remoteTranscripts.remove(paneId)
    this.codexTailer.detach(paneId)
    this.tracker.exit(paneId)
    this.activity.exited(paneId)
  }

  killed(paneId: string): void {
    this.stops.drop(paneId)
    this.watchers.delete(paneId)
    this.paneCwds.delete(paneId)
    this.remote.delete(paneId)
    this.remoteHosts.delete(paneId)
    this.transcripts.delete(paneId)
    this.remoteTranscripts.remove(paneId)
    this.codexTailer.detach(paneId)
    this.notifier.dismiss(paneId)
    this.tracker.remove(paneId)
    this.activity.remove(paneId)
    this.onChange(paneId)
  }

  /** The pane the user is looking at (null when the window isn't focused). */
  setFocused(paneId: string | null): void {
    if (paneId === this.focused) return
    this.focused = paneId
    if (paneId) {
      this.tracker.seen(paneId)
      this.notifier.dismiss(paneId)
    }
  }

  private applyTerminalReport(paneId: string, watched: Watched, r: AgentReport): void {
    const prevSignal = watched.lastSignal
    watched.lastSignal = r.signal.kind
    this.hear(paneId, watched)
    const { kind } = r.signal
    const was = watched.terminal
    watched.terminal = kind === 'working' ? 'busy' : kind === 'waiting' ? 'asking' : 'free'
    if (watched.terminal === 'free') this.stops.over(paneId)
    if (was !== watched.terminal) queueMicrotask(() => this.onFree(paneId))
    const source = watched.agent ?? 'program'
    if (watched.hooked) {
      // Hooks drive working/waiting/done, but Claude sends no hook on Esc
      // interrupt or refused dialog — OSC 7501 idle clears stuck state.
      // Skip idle that follows OSC done so it cannot race the next turn.
      if (r.signal.kind === 'idle' && prevSignal !== 'done') {
        logReport(paneId, `${source}:osc`, r.signal)
        this.tracker.reportPane(paneId, r)
      }
      return
    }
    logReport(paneId, source, r.signal)
    this.tracker.reportPane(paneId, r)
    this.activity.terminal(paneId, r.signal)
    if (watched.agent === 'codex' && !this.remote.has(paneId)) {
      this.codexTailer.poke(paneId)
    }
  }

  /** Reverts a Shell pane back to plain Shell mode once a hand-started agent exits. */
  private demoteShellPane(paneId: string, watched: Watched, logEnded: boolean): void {
    if (watched.spawnAgent !== null) return
    this.codexTailer.detach(paneId)
    this.transcripts.delete(paneId)
    this.remoteTranscripts.remove(paneId)
    watched.agent = null
    watched.hooked = false
    watched.lastSignal = null
    watched.shell?.reset()
    if (logEnded) this.activity.agentEnded(paneId)
    this.tracker.demote(paneId)
  }

  /** The agent's first report: it has started. */
  private hear(paneId: string, watched: Watched): void {
    if (watched.heard) return
    watched.heard = true
    queueMicrotask(() => this.onFree(paneId))
    if (!watched.promptDue) return
    setTimeout(() => {
      if (!watched.promptDue) return
      watched.promptDue = false
      if (this.watchers.get(paneId) === watched) this.onFree(paneId)
    }, PROMPT_DUE_MS).unref()
  }

  private onEvent(e: IncomingEvent): boolean {
    const paneId = this.tracker.paneFor(e.token)
    const watched = paneId ? this.watchers.get(paneId) : undefined
    if (e.agent !== 'claude' || !paneId || !watched) return this.applyEvent(e)
    if (e.event !== 'Stop') {
      const byItself = e.event === 'PreToolUse' && !this.activity.hasBackgroundRuns(paneId)
      if (byItself) this.stops.wentOn(paneId)
      else this.stops.over(paneId)
      return this.applyEvent(e)
    }
    // Subagents in the background keep the terminal's status at working too.
    const unsure =
      !this.activity.hasBackgroundRuns(paneId) &&
      (watched.terminal === null ? watched.ahead.length > 0 : watched.terminal !== 'free')
    if (!unsure) return this.applyEvent(e)
    this.onMaybeDone(paneId)
    this.stops.hold(
      paneId,
      () => this.applyEvent(e),
      () => this.goOn(e, paneId, watched)
    )
    return true
  }

  /** Claude's Stop wasn't the end of its work (see stopGate.ts). */
  private goOn(e: IncomingEvent, paneId: string, watched: Watched): void {
    const ahead = watched.ahead.splice(0)
    if (ahead.length === 0) {
      // Another hook sent it back to work on the same prompt.
      this.activity.claude(paneId, 'Stop', e.payload)
      this.onWentOn(paneId)
      return
    }
    this.applyEvent(e)
    this.tracker.report(e.token, {
      signal: { kind: 'working', clears: true },
      transcriptPath: null,
      title: null
    })
    this.onPrompt(paneId, ahead.join('\n'))
  }

  private applyEvent(e: IncomingEvent): boolean {
    if (e.agent !== 'claude' || !e.event) return false
    const report = parseClaudeHook(e.event, e.payload)
    const paneId = this.tracker.paneFor(e.token)
    logReport(paneId, `claude:${e.event}`, report.signal)
    if (!paneId) return false

    const payload =
      typeof e.payload === 'object' && e.payload !== null && !Array.isArray(e.payload)
        ? (e.payload as Record<string, unknown>)
        : {}
    const eventName =
      typeof payload.hook_event_name === 'string' && payload.hook_event_name.trim()
        ? payload.hook_event_name.trim()
        : e.event
    const isRealSessionEnd = eventName === 'SessionEnd' && payload.reason !== 'clear'
    const watched = this.watchers.get(paneId)

    // Hand-started Claude in a Shell pane exiting back to the shell: record the
    // end in Activity, then demote cleanly back to plain Shell mode.
    if (watched?.spawnAgent === null && isRealSessionEnd) {
      this.activity.claude(paneId, e.event, e.payload)
      this.demoteShellPane(paneId, watched, false)
      return true
    }

    if (watched?.spawnAgent === null && !isRealSessionEnd) {
      if (watched.agent !== 'claude') {
        this.codexTailer.detach(paneId)
        watched.agent = 'claude'
        this.tracker.promote(paneId, 'claude')
      }
      watched.hooked = true
    }

    const during = this.tracker.get(paneId)
    this.inClaudeHook = true
    let ok: boolean
    try {
      ok = this.tracker.report(e.token, report)
    } finally {
      this.inClaudeHook = false
    }
    if (!ok) return false
    if (watched) {
      watched.hooked = true
      this.hear(paneId, watched)
      if (eventName === 'Stop') watched.ahead = []
    }
    if (eventName === 'UserPromptSubmit' && typeof payload.prompt === 'string') {
      const typed = claudePrompt(payload.prompt)
      const ahead = during !== null && onTurn(during)
      if (watched && typed) watched.ahead = ahead ? [...watched.ahead, typed] : []
      if (typed) this.onPrompt(paneId, typed)
      else if (parseTaskNotification(payload.prompt)) {
        this.onPrompt(paneId, 'A background task finished')
      }
    }
    this.activity.claude(paneId, e.event, e.payload)
    if (report.signal.kind === 'idle' && report.signal.fresh) {
      this.transcripts.delete(paneId)
      this.remoteTranscripts.remove(paneId)
    }
    if (isRealSessionEnd) {
      this.transcripts.delete(paneId)
      this.remoteTranscripts.remove(paneId)
      return true
    }
    if (report.transcriptPath) {
      const kind = report.signal.kind
      const urgent = kind === 'done' || kind === 'idle'
      if (this.remote.has(paneId)) {
        const host = this.remoteHosts.get(paneId)
        if (host) {
          this.remoteTranscripts.request(paneId, host, report.transcriptPath, urgent)
        }
      } else {
        this.readTranscript(paneId, report.transcriptPath, urgent)
      }
    }
    return true
  }

  private readTranscript(paneId: string, file: string, now: boolean): void {
    let t = this.transcripts.get(paneId)
    if (t?.path !== file) {
      t = { path: file, lastRead: 0, reading: false, again: false }
      this.transcripts.set(paneId, t)
    }
    if (t.reading) {
      t.again ||= now
      return
    }
    if (!now && Date.now() - t.lastRead < TRANSCRIPT_EVERY_MS) return
    t.reading = true
    t.lastRead = Date.now()
    const entry = t
    void readTranscript(file, claudeHome()).then((info) => {
      entry.reading = false
      if (this.transcripts.get(paneId) !== entry) return
      if (info) this.tracker.annotate(paneId, info)
      if (entry.again) {
        entry.again = false
        this.readTranscript(paneId, file, true)
      }
    })
  }
}
