// Each pane's status. Agents that report through hooks drive it directly;
// everything else gets an output heuristic: a pane that keeps printing is
// working, and one that goes quiet again is idle.
import type { TurnEnd } from '@shared/turns'
import type { AgentKind, SessionStatus } from '@shared/widgets'
import type { AgentReport, ToolCall } from './events'

export interface PaneStatus {
  status: SessionStatus
  /** When status last changed (ms since the epoch). */
  since: number
  agent: AgentKind | null
  /** What the agent is waiting for, while needs-input. */
  message: string | null
  title: string | null
  tokens: number | null
  /** The model behind `tokens`, from the transcript (Claude Code only). */
  model: string | null
  /** The last thing the agent said it finished with; not shared with widgets. */
  doneMessage: string | null
  /** Cumulative ms spent in working status before any current working stretch. */
  activeMs: number
  /** Cumulative tool calls started in this session. */
  toolCalls: number
  /** The agent's conversation id, for resuming on restore; not shared with widgets. */
  sessionId: string | null
  /** The agent itself reports. Until it does, the status is a guess from its output. */
  reported: boolean
  /** Turns that have ended since the process started. */
  turns: number
  /** How the last one ended, or null before the first does. */
  lastTurn: TurnEnd | null
}

/**
 * On a turn: working, or blocked on the user partway through one. Only an
 * agent that reports has turns; one that's drawing its first screen looks
 * like it's working too.
 */
export const onTurn = (s: Pick<PaneStatus, 'status' | 'reported'>): boolean =>
  s.reported && (s.status === 'working' || s.status === 'needs-input')

export interface TrackerTimings {
  /** Output this soon after input or a resize is an echo or a redraw, not work. */
  echoMs: number
  /** Without hooks, output has to keep coming this long to count as work... */
  streakMs: number
  /** ...with no gap longer than this. */
  gapMs: number
  /** Without hooks, this much quiet after work means idle. */
  quietMs: number
  /**
   * With hooks, a turn the user interrupts sends no event. Agents animate a
   * spinner for as long as a turn runs, so this much quiet ends it.
   */
  hookedQuietMs: number
  /**
   * After a bare Esc on a hooked pane, wait this long for the turn to go quiet
   * instead of the full hookedQuietMs.
   */
  interruptQuietMs?: number
}

const DEFAULT_INTERRUPT_QUIET_MS = 1000

export const DEFAULT_TIMINGS: TrackerTimings = {
  echoMs: 250,
  streakMs: 1000,
  gapMs: 750,
  quietMs: 2500,
  hookedQuietMs: 10_000,
  interruptQuietMs: DEFAULT_INTERRUPT_QUIET_MS
}

interface Pane {
  id: string
  token: string
  state: PaneStatus
  /** The agent has reported at least once; output stops driving the status then. */
  hooked: boolean
  /** Requests the agent is blocked on: each one's scope, by key (see AgentSignal). */
  pending: Map<string, string | null>
  /** Tool calls that started this turn and haven't finished: each one's scope, by id. */
  running: Map<string, string>
  /** The user answered a dialog since the agent last asked for something. */
  answered: boolean
  /** The user pressed bare Esc while working or in a dialog, awaiting silence or a hook. */
  interrupted: boolean
  lastInput: number
  lastOutput: number
  streakStart: number
  quiet: NodeJS.Timeout | null
}

const AGENT_NAMES: Record<AgentKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Antigravity'
}

export function agentName(agent: AgentKind | null): string {
  return agent ? AGENT_NAMES[agent] : 'The program'
}

export type StatusListener = (paneId: string, prev: PaneStatus | null, next: PaneStatus) => void

/** Terminal focus reports (CSI I / CSI O) are written to the PTY but aren't typing. */
const isFocusReport = (data: string): boolean =>
  data.length > 0 && data.replaceAll('\x1b[I', '').replaceAll('\x1b[O', '') === ''
/**
 * Keys that close an agent's dialog either way: Enter, a bare Esc, or a
 * number on its own, which picks that option in Claude Code's dialogs.
 */
const ANSWERS_DIALOG = (data: string): boolean =>
  data.includes('\r') || data === '\x1b' || /^[1-9]$/.test(data)

export class StatusTracker {
  private panes = new Map<string, Pane>()
  private byToken = new Map<string, Pane>()

  constructor(
    private readonly onChange: StatusListener,
    private readonly t: TrackerTimings = DEFAULT_TIMINGS,
    private readonly isFocused: (paneId: string) => boolean = () => false
  ) {}

  get(paneId: string): PaneStatus | null {
    return this.panes.get(paneId)?.state ?? null
  }

  /** A pane's process started (again). `token` is its COCKPIT_SESSION_ID. */
  spawn(paneId: string, token: string, agent: AgentKind | null): void {
    const old = this.panes.get(paneId)
    if (old) this.drop(old)
    const pane: Pane = {
      id: paneId,
      token,
      state: {
        status: 'idle',
        since: Date.now(),
        agent,
        message: null,
        title: null,
        tokens: null,
        model: null,
        doneMessage: null,
        activeMs: 0,
        toolCalls: 0,
        sessionId: null,
        reported: false,
        turns: 0,
        lastTurn: null
      },
      hooked: false,
      pending: new Map(),
      running: new Map(),
      answered: false,
      interrupted: false,
      lastInput: 0,
      lastOutput: 0,
      streakStart: 0,
      quiet: null
    }
    this.panes.set(paneId, pane)
    this.byToken.set(token, pane)
    this.onChange(paneId, old?.state ?? null, pane.state)
  }

  exit(paneId: string): void {
    const pane = this.panes.get(paneId)
    if (!pane) return
    this.byToken.delete(pane.token)
    this.set(pane, 'exited')
  }

  /** The pane is gone; forget it without reporting a change. */
  remove(paneId: string): void {
    const pane = this.panes.get(paneId)
    if (pane) this.drop(pane)
  }

  input(paneId: string, data: string): void {
    const pane = this.panes.get(paneId)
    if (!pane || pane.state.status === 'exited') return
    pane.lastInput = Date.now()
    if (isFocusReport(data)) return
    const { status } = pane.state
    if (status === 'done') {
      this.set(pane, 'idle')
    } else if (status === 'needs-input' && ANSWERS_DIALOG(data)) {
      // The user answered. If they allowed it, the agent carries on and its
      // next event confirms; if they refused, it goes quiet and times out.
      // Bare Esc always cancels/refuses, so use the shorter interrupt window.
      pane.pending.clear()
      pane.answered = true
      pane.interrupted = data === '\x1b'
      this.set(pane, 'working')
    } else if (pane.hooked && status === 'working' && data === '\x1b') {
      // Esc interrupts a turn without firing a hook; shorten the quiet window
      // so stuck working state (including active tools) clears promptly.
      pane.interrupted = true
      this.armQuiet(pane, 'working')
    }
  }

  /** A resize makes full-screen programs redraw; that isn't work either. */
  resized(paneId: string): void {
    const pane = this.panes.get(paneId)
    if (pane) pane.lastInput = Date.now()
  }

  output(paneId: string): void {
    const pane = this.panes.get(paneId)
    if (!pane || pane.state.status === 'exited') return
    const { status } = pane.state
    // With hooks, output only keeps a turn alive, and any output will do:
    // typing ahead during a long tool call mustn't let the turn time out.
    if (pane.hooked) {
      if (status === 'working') pane.quiet?.refresh()
      return
    }
    const now = Date.now()
    if (now - pane.lastInput < this.t.echoMs) return
    if (now - pane.lastOutput > this.t.gapMs) pane.streakStart = now
    pane.lastOutput = now
    if (status === 'working') pane.quiet?.refresh()
    else if (now - pane.streakStart >= this.t.streakMs) this.set(pane, 'working')
  }

  /** The user looked at the pane, so a finished turn has been seen. */
  seen(paneId: string): void {
    const pane = this.panes.get(paneId)
    if (pane?.state.status === 'done') this.set(pane, 'idle')
  }

  /** A hook reported. Returns false if the token belongs to no live pane. */
  report(token: string, report: AgentReport): boolean {
    const pane = this.byToken.get(token)
    if (!pane) return false
    this.apply(pane, report)
    return true
  }

  /** The agent reported through the pane's own output (Codex, agy). */
  reportPane(paneId: string, report: AgentReport): void {
    const pane = this.panes.get(paneId)
    if (pane && pane.state.status !== 'exited') this.apply(pane, report)
  }

  /**
   * Promotes a Shell pane to an agent once hooks or OSC 7501 reports arrive
   * from a hand-started Claude, Codex, or Antigravity CLI session.
   */
  promote(paneId: string, agent: AgentKind): void {
    const pane = this.panes.get(paneId)
    if (!pane || pane.state.status === 'exited' || pane.state.agent === agent) return
    this.update(pane, { agent })
  }

  /**
   * Reverts a Shell pane back to plain shell mode (output heuristic) when a
   * hand-started agent exits back to the shell prompt.
   */
  demote(paneId: string): void {
    const pane = this.panes.get(paneId)
    if (!pane || pane.state.status === 'exited') return
    this.endTurn(pane)
    pane.hooked = false
    pane.lastOutput = 0
    pane.streakStart = 0
    this.set(pane, 'idle', {
      agent: null,
      title: null,
      tokens: null,
      model: null,
      sessionId: null,
      activeMs: 0,
      toolCalls: 0,
      reported: false,
      turns: 0,
      lastTurn: null
    })
  }

  /** Increments tool-call telemetry for agents whose tool calls arrive outside hooks (e.g. Codex JSONL). */
  recordToolCall(paneId: string, count = 1): void {
    const pane = this.panes.get(paneId)
    if (!pane || pane.state.status === 'exited' || count <= 0) return
    this.update(pane, { toolCalls: pane.state.toolCalls + count })
  }

  private apply(pane: Pane, report: AgentReport): void {
    pane.hooked = true
    const extra: Partial<PaneStatus> = { reported: true }
    if (report.title) extra.title = report.title
    if (report.sessionId) extra.sessionId = report.sessionId
    const { signal } = report
    const isToolCall =
      report.toolCall === true ||
      ((signal.kind === 'working' || signal.kind === 'waiting') && signal.starts !== undefined)
    if (isToolCall) extra.toolCalls = pane.state.toolCalls + 1
    switch (signal.kind) {
      case 'idle':
        this.endTurn(pane)
        // The new conversation's transcript supplies these once it has them.
        if (signal.fresh) {
          extra.title = report.title
          extra.tokens = null
          extra.model = null
          extra.activeMs = 0
          extra.toolCalls = 0
          extra.sessionId = report.sessionId ?? null
        }
        if (signal.finished) extra.lastTurn = 'done'
        if (signal.keepDone && pane.state.status === 'done') this.update(pane, extra)
        else this.set(pane, 'idle', extra)
        break
      case 'working':
        if (signal.clears) this.endTurn(pane)
        pane.interrupted = false
        if (signal.starts || signal.ends || signal.resolves) pane.answered = false
        if (signal.starts) pane.running.set(signal.starts.id, signal.starts.scope)
        if (signal.resolves) pane.pending.delete(signal.resolves)
        if (signal.ends) this.ended(pane, signal.ends)
        // Another tool finishing doesn't close a dialog that is still open.
        if (pane.pending.size === 0) this.set(pane, 'working', extra)
        else this.update(pane, extra)
        break
      case 'waiting': {
        pane.interrupted = false
        if (signal.starts) pane.running.set(signal.starts.id, signal.starts.scope)
        // A reminder that arrives after the user answered is about that
        // answered request, not a new one.
        if (signal.reminder && pane.answered) {
          this.update(pane, extra)
          break
        }
        if (!signal.reminder) pane.answered = false
        if (signal.key) pane.pending.set(signal.key, signal.scope ?? null)
        const shown = pane.state.status === 'needs-input' ? pane.state.message : null
        const message =
          (signal.reminder ? shown : null) ??
          signal.message ??
          shown ??
          `${agentName(pane.state.agent)} is waiting for you`
        this.set(pane, 'needs-input', { ...extra, message })
        break
      }
      case 'done':
        this.endTurn(pane)
        extra.lastTurn = signal.failed ? 'failed' : signal.stopped ? 'stopped' : 'done'
        // A turn that ends while the user is looking at it has been seen;
        // go straight to idle without flashing "done" to listeners or the Dock.
        if (this.isFocused(pane.id)) this.set(pane, 'idle', extra)
        else this.set(pane, 'done', { ...extra, doneMessage: signal.message })
        break
      case 'none':
        this.update(pane, extra)
        break
    }
  }

  /**
   * A tool call finished. Its input can differ from what the dialog was shown
   * (AskUserQuestion's answers are added to it), so its key may not match the
   * request. Once no call in its scope is still running, though, nothing in
   * that scope can still be asking.
   */
  private ended(pane: Pane, call: ToolCall): void {
    pane.running.delete(call.id)
    for (const scope of pane.running.values()) if (scope === call.scope) return
    for (const [key, scope] of pane.pending) if (scope === call.scope) pane.pending.delete(key)
  }

  /**
   * No dialog is open at a turn's edge. A call the user refused never
   * finishes, so forget running calls too.
   */
  private endTurn(pane: Pane): void {
    pane.pending.clear()
    pane.running.clear()
    pane.interrupted = false
    pane.answered = false
  }

  /** Title and token counts read from the agent's transcript. */
  annotate(
    paneId: string,
    info: { title?: string | null; tokens?: number | null; model?: string | null }
  ): void {
    const pane = this.panes.get(paneId)
    if (!pane) return
    const extra: Partial<PaneStatus> = {}
    if (info.title) extra.title = info.title
    if (info.tokens !== undefined && info.tokens !== null) extra.tokens = info.tokens
    if (info.model) extra.model = info.model
    this.update(pane, extra)
  }

  /** The pane whose agent is in the conversation `sessionId`, or null. */
  paneInSession(sessionId: string): string | null {
    for (const { id, state } of this.panes.values()) {
      if (state.sessionId === sessionId && state.status !== 'exited') return id
    }
    return null
  }

  /** The pane a token belongs to. */
  paneFor(token: string): string | null {
    return this.byToken.get(token)?.id ?? null
  }

  close(): void {
    for (const pane of this.panes.values()) this.drop(pane)
  }

  private drop(pane: Pane): void {
    if (pane.quiet) clearTimeout(pane.quiet)
    this.panes.delete(pane.id)
    if (this.byToken.get(pane.token) === pane) this.byToken.delete(pane.token)
  }

  private armQuiet(pane: Pane, status: SessionStatus): void {
    if (pane.quiet) clearTimeout(pane.quiet)
    pane.quiet = null
    if (status !== 'working') return
    // Don't drop a hooked pane to idle while a tool call (PreToolUse with no
    // PostToolUse yet) is still running, unless interrupted or awaiting an unconfirmed dialog answer.
    if (pane.hooked && pane.running.size > 0 && !pane.interrupted && !pane.answered) return
    const ms = !pane.hooked
      ? this.t.quietMs
      : pane.interrupted
        ? (this.t.interruptQuietMs ?? DEFAULT_INTERRUPT_QUIET_MS)
        : this.t.hookedQuietMs
    pane.quiet = setTimeout(() => {
      pane.quiet = null
      if (pane.state.status === 'working') {
        this.endTurn(pane)
        this.set(pane, 'idle')
      }
    }, ms)
  }

  private set(pane: Pane, status: SessionStatus, extra: Partial<PaneStatus> = {}): void {
    this.armQuiet(pane, status)
    const now = Date.now()
    const prev = pane.state
    const activeMs =
      extra.activeMs ??
      (prev.status === 'working' && status !== 'working'
        ? prev.activeMs + Math.max(0, now - prev.since)
        : prev.activeMs)
    // Leaving a turn without being told how it ended means it was cut short.
    // A turn already given up on (it went quiet) can still report how it ended.
    const left = onTurn(prev) && !onTurn({ status, reported: true })
    const ended = extra.lastTurn ?? (left ? 'stopped' : null)
    const next: PaneStatus = {
      ...prev,
      ...extra,
      ...(ended && extra.turns === undefined ? { turns: prev.turns + 1, lastTurn: ended } : {}),
      activeMs,
      status,
      since: status === prev.status ? prev.since : now,
      message: status === 'needs-input' ? (extra.message ?? prev.message) : null
    }
    if (status !== 'done') next.doneMessage = status === prev.status ? prev.doneMessage : null
    this.commit(pane, next)
  }

  private update(pane: Pane, extra: Partial<PaneStatus>): void {
    if (Object.keys(extra).length > 0) this.commit(pane, { ...pane.state, ...extra })
  }

  private commit(pane: Pane, next: PaneStatus): void {
    const prev = pane.state
    const changed = (Object.keys(next) as (keyof PaneStatus)[]).some((k) => next[k] !== prev[k])
    if (!changed) return
    pane.state = next
    this.onChange(pane.id, prev, next)
  }
}
