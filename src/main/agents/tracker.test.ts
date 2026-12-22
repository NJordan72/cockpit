import { afterEach, beforeEach, describe, expect, it, vi, setSystemTime } from 'bun:test'
import type { AgentReport, AgentSignal } from './events'
import { DEFAULT_TIMINGS, onTurn, StatusTracker, type PaneStatus } from './tracker'

const report = (
  signal: AgentSignal,
  title: string | null = null,
  sessionId: string | null = null
): AgentReport => ({
  signal,
  transcriptPath: null,
  title,
  sessionId
})

let changes: [string, string | null, string][]
let tracker: StatusTracker

const status = (id = 'p1'): string | undefined => tracker.get(id)?.status
const state = (id = 'p1'): PaneStatus => {
  const s = tracker.get(id)
  if (!s) throw new Error(`no pane ${id}`)
  return s
}

/** Output every 100 ms for `ms`, like a spinner or a busy build. */
function stream(ms: number, id = 'p1'): void {
  for (let t = 0; t < ms; t += 100) {
    tracker.output(id)
    vi.advanceTimersByTime(100)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  setSystemTime(1_000_000)
  changes = []
  tracker = new StatusTracker((id, prev, next) => {
    changes.push([id, prev?.status ?? null, next.status])
  })
})

afterEach(() => {
  tracker.close()
  vi.useRealTimers()
})

describe('without hooks (output heuristic)', () => {
  beforeEach(() => {
    tracker.spawn('p1', 't1', null)
  })

  it('is working while output keeps coming and idle once it stops', () => {
    stream(500)
    expect(status()).toBe('idle')
    stream(800)
    expect(status()).toBe('working')
    // The last output came 100 ms before stream() returned.
    vi.advanceTimersByTime(DEFAULT_TIMINGS.quietMs - 200)
    expect(status()).toBe('working')
    vi.advanceTimersByTime(200)
    expect(status()).toBe('idle')
  })

  it('ignores a single burst, like a prompt redrawing', () => {
    tracker.output('p1')
    vi.advanceTimersByTime(900)
    tracker.output('p1')
    vi.advanceTimersByTime(50)
    tracker.output('p1')
    expect(status()).toBe('idle')
  })

  it("doesn't count typing echo or redraws after a resize", () => {
    for (let i = 0; i < 30; i++) {
      tracker.input('p1', 'a')
      vi.advanceTimersByTime(50)
      tracker.output('p1')
      vi.advanceTimersByTime(50)
    }
    expect(status()).toBe('idle')
    tracker.resized('p1')
    tracker.output('p1')
    expect(status()).toBe('idle')
  })

  it('is exited once the process ends, and ignores output after that', () => {
    tracker.exit('p1')
    expect(status()).toBe('exited')
    stream(2000)
    expect(status()).toBe('exited')
  })
})

describe('with hooks', () => {
  beforeEach(() => {
    tracker.spawn('p1', 't1', 'claude')
  })

  it('follows a turn that asks for permission', () => {
    expect(tracker.report('t1', report({ kind: 'idle' }))).toBe(true)
    tracker.report('t1', report({ kind: 'working', clears: true }))
    expect(status()).toBe('working')
    tracker.report('t1', report({ kind: 'waiting', key: 'Bash:1', message: 'May I?' }))
    expect(state()).toMatchObject({ status: 'needs-input', message: 'May I?' })
    tracker.report('t1', report({ kind: 'working', resolves: 'Bash:1' }))
    expect(state()).toMatchObject({ status: 'working', message: null })
    tracker.report('t1', report({ kind: 'done', message: 'All set' }))
    expect(state()).toMatchObject({ status: 'done', doneMessage: 'All set' })
    // The second is the first report: until then, idle was a guess.
    const seen = ['idle', 'idle', 'working', 'needs-input', 'working', 'done']
    expect(changes.map((c) => c[2])).toEqual(seen)
  })

  it('keeps needs-input while another tool finishes during the dialog', () => {
    tracker.report('t1', report({ kind: 'waiting', key: 'Bash:1', message: 'May I?' }))
    tracker.report('t1', report({ kind: 'working', resolves: 'Read:9' }))
    tracker.report('t1', report({ kind: 'working' }))
    expect(status()).toBe('needs-input')
    tracker.report('t1', report({ kind: 'working', resolves: 'Bash:1' }))
    expect(status()).toBe('working')
  })

  it('settles a dialog when its call finishes with different input', () => {
    // Plan approval, answered with keys that don't read as an answer.
    const plan = { id: 'toolu_1', scope: 'ExitPlanMode@main' }
    tracker.report('t1', report({ kind: 'working', starts: plan }))
    tracker.report(
      't1',
      report({ kind: 'waiting', key: 'ExitPlanMode:1', scope: plan.scope, message: 'Approve?' })
    )
    tracker.report(
      't1',
      report({ kind: 'waiting', key: null, message: 'Claude needs you', reminder: true })
    )
    tracker.input('p1', '\x1b[B')
    tracker.report('t1', report({ kind: 'working', resolves: 'ExitPlanMode:2', ends: plan }))
    expect(status()).toBe('working')
    tracker.report('t1', report({ kind: 'working', starts: { id: 'toolu_2', scope: 'Bash@main' } }))
    expect(status()).toBe('working')
  })

  it('keeps needs-input while another call to the same tool finishes', () => {
    const asking = { id: 'toolu_1', scope: 'WebFetch@main' }
    const other = { id: 'toolu_2', scope: 'WebFetch@main' }
    const subagent = { id: 'toolu_3', scope: 'WebFetch@a1' }
    for (const call of [asking, other, subagent]) {
      tracker.report('t1', report({ kind: 'working', starts: call }))
    }
    tracker.report(
      't1',
      report({ kind: 'waiting', key: 'WebFetch:1', scope: asking.scope, message: 'Fetch?' })
    )
    tracker.report('t1', report({ kind: 'working', resolves: 'WebFetch:2', ends: other }))
    tracker.report('t1', report({ kind: 'working', resolves: 'WebFetch:3', ends: subagent }))
    expect(status()).toBe('needs-input')
    tracker.report('t1', report({ kind: 'working', resolves: 'WebFetch:4', ends: asking }))
    expect(status()).toBe('working')
  })

  it('forgets a refused call once the user moves on', () => {
    const refused = { id: 'toolu_1', scope: 'AskUserQuestion@main' }
    tracker.report(
      't1',
      report({ kind: 'waiting', key: 'Ask:1', scope: refused.scope, starts: refused, message: '?' })
    )
    // Refused: the call never finishes, and the user sends a new prompt.
    tracker.report('t1', report({ kind: 'working', clears: true }))
    const next = { id: 'toolu_2', scope: refused.scope }
    tracker.report(
      't1',
      report({ kind: 'waiting', key: 'Ask:2', scope: next.scope, starts: next, message: '?' })
    )
    tracker.report('t1', report({ kind: 'working', resolves: 'Ask:3', ends: next }))
    expect(status()).toBe('working')
  })

  it('keeps the specific request over a reminder, but takes a newer specific one', () => {
    tracker.report('t1', report({ kind: 'waiting', key: 'Bash:1', message: 'Use Bash?' }))
    tracker.report(
      't1',
      report({ kind: 'waiting', key: null, message: 'Claude needs you', reminder: true })
    )
    expect(state().message).toBe('Use Bash?')
    tracker.report('t1', report({ kind: 'waiting', key: null, message: null }))
    expect(state().message).toBe('Use Bash?')
    tracker.report('t1', report({ kind: 'waiting', key: null, message: 'Approval requested: ls' }))
    expect(state().message).toBe('Approval requested: ls')
  })

  it('treats Enter or Esc in a dialog as an answer', () => {
    tracker.report('t1', report({ kind: 'waiting', key: 'Bash:1', message: 'May I?' }))
    tracker.input('p1', '\x1b[B') // moving through the options isn't an answer
    tracker.input('p1', '\x1b[O') // nor is the window losing focus
    expect(status()).toBe('needs-input')
    tracker.input('p1', '\r')
    expect(status()).toBe('working')
    // Refused: no more events, the spinner stops, and the turn times out.
    vi.advanceTimersByTime(DEFAULT_TIMINGS.hookedQuietMs + 10)
    expect(status()).toBe('idle')
  })

  it('treats a number key in a dialog as an answer', () => {
    tracker.report('t1', report({ kind: 'waiting', key: 'Bash:1', message: 'May I?' }))
    tracker.input('p1', '12') // pasted text isn't a keypress
    expect(status()).toBe('needs-input')
    tracker.input('p1', '1')
    expect(status()).toBe('working')
  })

  it('ignores a reminder that arrives after the user answered', () => {
    const reminder = report({
      kind: 'waiting',
      key: null,
      message: 'Claude needs you',
      reminder: true
    })
    tracker.report('t1', report({ kind: 'waiting', key: 'Bash:1', message: 'May I?' }))
    tracker.input('p1', '\r')
    tracker.report('t1', reminder)
    expect(status()).toBe('working')
    // The next request counts again, and so do reminders about it.
    tracker.report('t1', report({ kind: 'waiting', key: 'Edit:2', message: 'Edit?' }))
    tracker.input('p1', '\x1b[B')
    tracker.report('t1', reminder)
    expect(state()).toMatchObject({ status: 'needs-input', message: 'Edit?' })
  })

  it('stays working while the spinner animates, and ends an interrupted turn on silence', () => {
    tracker.report('t1', report({ kind: 'working', clears: true }))
    stream(DEFAULT_TIMINGS.hookedQuietMs * 2)
    expect(status()).toBe('working')
    vi.advanceTimersByTime(DEFAULT_TIMINGS.hookedQuietMs + 10)
    expect(status()).toBe('idle')
  })

  it('stays working while the user types ahead during a long tool call', () => {
    tracker.report('t1', report({ kind: 'working', clears: true }))
    for (let i = 0; i < 150; i++) {
      tracker.input('p1', 'x')
      vi.advanceTimersByTime(50)
      tracker.output('p1') // the spinner, and the echo
      vi.advanceTimersByTime(50)
    }
    expect(status()).toBe('working')
  })

  it("doesn't let output alone start work once hooks report", () => {
    tracker.report('t1', report({ kind: 'idle' }))
    stream(3000)
    expect(status()).toBe('idle')
  })

  it('counts a finished turn as seen when the pane is focused or typed into', () => {
    tracker.report('t1', report({ kind: 'done', message: null }))
    tracker.input('p1', '\x1b[I')
    expect(status()).toBe('done')
    tracker.seen('p1')
    expect(status()).toBe('idle')
    tracker.report('t1', report({ kind: 'done', message: null }))
    tracker.input('p1', 'n')
    expect(status()).toBe('idle')
  })

  it("keeps done when the agent's prompt comes back (keepDone)", () => {
    tracker.report('t1', report({ kind: 'done', message: null }))
    tracker.report('t1', report({ kind: 'idle', keepDone: true }))
    expect(status()).toBe('done')
    tracker.report('t1', report({ kind: 'working', clears: true }))
    tracker.report('t1', report({ kind: 'idle', keepDone: true }))
    expect(status()).toBe('idle')
  })

  it('keeps the title, tokens, and session id through status changes', () => {
    tracker.report('t1', report({ kind: 'idle' }, 'Fix login', 'sess-1'))
    tracker.annotate('p1', { tokens: 1234 })
    tracker.report('t1', report({ kind: 'working', clears: true }))
    expect(state()).toMatchObject({ title: 'Fix login', tokens: 1234, sessionId: 'sess-1' })
  })

  it('drops the title and tokens and replaces the session id when the session is cleared', () => {
    tracker.report('t1', report({ kind: 'idle' }, 'Fix login', 'sess-1'))
    tracker.annotate('p1', { tokens: 1234 })
    tracker.report('t1', report({ kind: 'done', message: 'Fixed' }))
    tracker.report('t1', report({ kind: 'idle', fresh: true }, null, 'sess-2'))
    expect(state()).toMatchObject({
      status: 'idle',
      title: null,
      tokens: null,
      sessionId: 'sess-2'
    })
    tracker.report('t1', report({ kind: 'idle', fresh: true }))
    expect(state().sessionId).toBeNull()
    tracker.annotate('p1', { title: null, tokens: null })
    expect(state()).toMatchObject({ title: null, tokens: null })
    tracker.annotate('p1', { title: 'Next thing', tokens: 900 })
    expect(state()).toMatchObject({ title: 'Next thing', tokens: 900 })
  })

  it('refuses tokens from other panes, an earlier run, or an exited process', () => {
    expect(tracker.report('nope', report({ kind: 'done', message: null }))).toBe(false)
    tracker.spawn('p1', 't2', 'claude')
    expect(tracker.report('t1', report({ kind: 'done', message: null }))).toBe(false)
    expect(status()).toBe('idle')
    tracker.exit('p1')
    expect(tracker.report('t2', report({ kind: 'done', message: null }))).toBe(false)
    expect(status()).toBe('exited')
  })

  it('forgets a removed pane without reporting it', () => {
    const before = changes.length
    tracker.remove('p1')
    expect(tracker.get('p1')).toBeNull()
    expect(changes.length).toBe(before)
    expect(tracker.report('t1', report({ kind: 'idle' }))).toBe(false)
  })

  it('accumulates active working duration and tool calls, and resets them on /clear', () => {
    expect(state()).toMatchObject({ activeMs: 0, toolCalls: 0 })

    // First working stretch: 5 seconds, 2 tool calls (one via starts, one via toolCall flag).
    tracker.report('t1', report({ kind: 'working', clears: true }))
    vi.advanceTimersByTime(2000)
    tracker.report('t1', report({ kind: 'working', starts: { id: 'toolu_1', scope: 'Bash@main' } }))
    vi.advanceTimersByTime(3000)
    tracker.report('t1', {
      signal: { kind: 'waiting', key: 'Ask:1', message: 'Question?' },
      transcriptPath: null,
      title: null,
      toolCall: true
    })
    expect(state()).toMatchObject({ status: 'needs-input', activeMs: 5000, toolCalls: 2 })

    // Time spent waiting for input is not counted as active working time.
    vi.advanceTimersByTime(10_000)
    tracker.report('t1', report({ kind: 'working', resolves: 'Ask:1' }))
    expect(state()).toMatchObject({ status: 'working', activeMs: 5000, toolCalls: 2 })

    // Second working stretch: 4 seconds, then done.
    vi.advanceTimersByTime(4000)
    tracker.report('t1', report({ kind: 'done', message: 'Done' }))
    expect(state()).toMatchObject({ status: 'done', activeMs: 9000, toolCalls: 2 })

    // /clear (fresh: true) resets both activeMs and toolCalls.
    tracker.report('t1', report({ kind: 'idle', fresh: true }))
    expect(state()).toMatchObject({ status: 'idle', activeMs: 0, toolCalls: 0 })
  })

  it('counts active working time when a working process exits', () => {
    tracker.report('t1', report({ kind: 'working', clears: true }))
    vi.advanceTimersByTime(3500)
    tracker.exit('p1')
    expect(state()).toMatchObject({ status: 'exited', activeMs: 3500 })
  })

  it('does not drop a hooked pane to idle on hookedQuietMs while a tool is running', () => {
    const call = { id: 'toolu_1', scope: 'Bash@main' }
    tracker.report('t1', report({ kind: 'working', clears: true }))
    tracker.report('t1', report({ kind: 'working', starts: call }))
    // Even long silence during a quiet Bash build/test keeps working.
    vi.advanceTimersByTime(DEFAULT_TIMINGS.hookedQuietMs * 3)
    expect(status()).toBe('working')

    // Once the tool finishes, normal hookedQuietMs applies again.
    tracker.report('t1', report({ kind: 'working', ends: call }))
    expect(status()).toBe('working')
    vi.advanceTimersByTime(DEFAULT_TIMINGS.hookedQuietMs + 10)
    expect(status()).toBe('idle')
  })

  it('clears stuck working state promptly on Esc, including active running tools', () => {
    const call = { id: 'toolu_1', scope: 'Bash@main' }
    tracker.report('t1', report({ kind: 'working', clears: true }))
    tracker.report('t1', report({ kind: 'working', starts: call }))
    // Bare Esc starts the short interrupt window (even with a running tool).
    tracker.input('p1', '\x1b')
    // Brief "Interrupted" redraw refreshes it, then silence ends the turn promptly.
    vi.advanceTimersByTime(100)
    tracker.output('p1')
    vi.advanceTimersByTime((DEFAULT_TIMINGS.interruptQuietMs ?? 1000) - 50)
    expect(status()).toBe('working')
    vi.advanceTimersByTime(100)
    expect(status()).toBe('idle')

    // Stale running tool was cleared: a new turn without a tool times out normally.
    tracker.report('t1', report({ kind: 'working', clears: true }))
    vi.advanceTimersByTime(DEFAULT_TIMINGS.hookedQuietMs + 10)
    expect(status()).toBe('idle')
  })

  it('does not false-idle on Esc if output keeps streaming or another hook arrives', () => {
    const call = { id: 'toolu_1', scope: 'Bash@main' }
    tracker.report('t1', report({ kind: 'working', clears: true }))
    tracker.report('t1', report({ kind: 'working', starts: call }))
    tracker.input('p1', '\x1b')
    // Spinner keeps animating (e.g. Esc in vim mode didn't interrupt).
    stream(2000)
    expect(status()).toBe('working')
    // Next hook clears the interrupted flag and restores the running-tool guard.
    tracker.report('t1', report({ kind: 'working', starts: { id: 'toolu_2', scope: 'Read@main' } }))
    vi.advanceTimersByTime(DEFAULT_TIMINGS.hookedQuietMs * 2)
    expect(status()).toBe('working')
  })

  it('clears a permission dialog promptly on bare Esc and clears stale tools on Stop/UserPromptSubmit/idle', () => {
    const call = { id: 'toolu_1', scope: 'Bash@main' }
    tracker.report('t1', report({ kind: 'working', starts: call }))
    tracker.report(
      't1',
      report({ kind: 'waiting', key: 'Bash:1', scope: call.scope, message: 'May I?' })
    )
    expect(status()).toBe('needs-input')
    tracker.input('p1', '\x1b')
    expect(status()).toBe('working')
    vi.advanceTimersByTime((DEFAULT_TIMINGS.interruptQuietMs ?? 1000) + 10)
    expect(status()).toBe('idle')

    // Unresolved PermissionRequest cleared immediately by UserPromptSubmit or Stop or OSC idle.
    tracker.report('t1', report({ kind: 'working', starts: call }))
    tracker.report(
      't1',
      report({ kind: 'waiting', key: 'Bash:1', scope: call.scope, message: 'May I?' })
    )
    tracker.report('t1', report({ kind: 'working', clears: true }))
    expect(status()).toBe('working')
    // Stale running tool from previous turn was cleared by clears: true.
    vi.advanceTimersByTime(DEFAULT_TIMINGS.hookedQuietMs + 10)
    expect(status()).toBe('idle')

    // OSC 7501 idle clears stuck working + running tool immediately.
    tracker.report('t1', report({ kind: 'working', starts: call }))
    tracker.reportPane('p1', report({ kind: 'idle', keepDone: true }))
    expect(status()).toBe('idle')
  })

  it('transitions straight to idle without flashing done when the pane is focused', () => {
    const focusedChanges: [string, string | null, string][] = []
    const t = new StatusTracker(
      (id, prev, next) => focusedChanges.push([id, prev?.status ?? null, next.status]),
      DEFAULT_TIMINGS,
      (id) => id === 'p1'
    )
    t.spawn('p1', 'tok', 'claude')
    t.report('tok', report({ kind: 'working', clears: true }))
    vi.advanceTimersByTime(2500)
    t.report('tok', report({ kind: 'done', message: 'Finished' }))
    expect(t.get('p1')).toMatchObject({ status: 'idle', activeMs: 2500, doneMessage: null })
    expect(focusedChanges).toEqual([
      ['p1', null, 'idle'],
      ['p1', 'idle', 'working'],
      ['p1', 'working', 'idle']
    ])
    t.close()
  })

  it('promotes a Shell pane to an agent and demotes back to output heuristic cleanly', () => {
    tracker.spawn('sh1', 'tok-sh', null)
    expect(state('sh1').agent).toBeNull()

    tracker.promote('sh1', 'codex')
    expect(state('sh1').agent).toBe('codex')
    tracker.reportPane('sh1', report({ kind: 'working', clears: true }, 'Fix bug', 's-1'))
    tracker.annotate('sh1', { tokens: 120_000, model: 'claude-opus-5-5' })
    tracker.recordToolCall('sh1', 3)
    expect(state('sh1')).toMatchObject({
      status: 'working',
      agent: 'codex',
      title: 'Fix bug',
      tokens: 120_000,
      model: 'claude-opus-5-5',
      sessionId: 's-1',
      toolCalls: 3
    })

    // Demoting restores plain Shell state and the output-silence heuristic.
    tracker.demote('sh1')
    expect(state('sh1')).toMatchObject({
      status: 'idle',
      agent: null,
      title: null,
      tokens: null,
      model: null,
      sessionId: null,
      activeMs: 0,
      toolCalls: 0
    })
    stream(1200, 'sh1')
    expect(status('sh1')).toBe('working')
    vi.advanceTimersByTime(DEFAULT_TIMINGS.quietMs + 50)
    expect(status('sh1')).toBe('idle')
  })
})

describe('how a turn ended', () => {
  const last = (): [number, string | null] => [state().turns, state().lastTurn]

  beforeEach(() => {
    tracker.spawn('p1', 't1', 'claude')
  })

  it('counts turns the agent finished, failed, or was stopped in', () => {
    expect(last()).toEqual([0, null])
    tracker.report('t1', report({ kind: 'working', clears: true }))
    expect(last()).toEqual([0, null])
    tracker.report('t1', report({ kind: 'done', message: null }))
    expect(last()).toEqual([1, 'done'])
    // Looking at the pane isn't another turn.
    tracker.seen('p1')
    expect(last()).toEqual([1, 'done'])

    tracker.report('t1', report({ kind: 'working', clears: true }))
    tracker.report('t1', report({ kind: 'done', message: 'rate_limit', failed: true }))
    expect(last()).toEqual([2, 'failed'])

    tracker.report('t1', report({ kind: 'working', clears: true }))
    tracker.report('t1', report({ kind: 'waiting', key: 'k', message: 'May I?' }))
    expect(last()).toEqual([2, 'failed'])
    tracker.report('t1', report({ kind: 'idle' }))
    expect(last()).toEqual([3, 'stopped'])
  })

  it('takes a turn that goes quiet for stopped, and corrects that if it finishes', () => {
    tracker.report('t1', report({ kind: 'working', clears: true }))
    vi.advanceTimersByTime(DEFAULT_TIMINGS.hookedQuietMs + 1)
    expect(last()).toEqual([1, 'stopped'])
    tracker.report('t1', report({ kind: 'done', message: null }))
    expect(last()).toEqual([2, 'done'])
  })

  it("doesn't take an agent that's drawing its first screen for one on a turn", () => {
    stream(1200)
    expect(status()).toBe('working')
    expect(onTurn(state())).toBe(false)
    // It never said a thing, and went quiet.
    vi.advanceTimersByTime(DEFAULT_TIMINGS.quietMs + 50)
    expect(status()).toBe('idle')
    expect(last()).toEqual([0, null])
    // Or it says that it's ready.
    stream(1200)
    tracker.report('t1', report({ kind: 'idle' }))
    expect(status()).toBe('idle')
    expect(last()).toEqual([0, null])
    tracker.report('t1', report({ kind: 'working', clears: true }))
    expect(onTurn(state())).toBe(true)
  })

  it('has a turn begin with the first report when output already looked like one', () => {
    stream(1200)
    expect(onTurn(state())).toBe(false)
    tracker.report('t1', report({ kind: 'working', clears: true }))
    expect(onTurn(state())).toBe(true)
    tracker.report('t1', report({ kind: 'done', message: null }))
    expect(last()).toEqual([1, 'done'])
  })

  it('counts a /compact the user ran as finished', () => {
    tracker.report('t1', report({ kind: 'working' }))
    tracker.report('t1', report({ kind: 'idle', finished: true }))
    expect(last()).toEqual([1, 'done'])
  })

  it('says so for a turn that ends while the user is looking', () => {
    tracker.close()
    tracker = new StatusTracker(
      () => undefined,
      undefined,
      () => true
    )
    tracker.spawn('p1', 't1', 'codex')
    tracker.reportPane('p1', report({ kind: 'working', clears: true }))
    tracker.reportPane('p1', report({ kind: 'done', message: null, stopped: true }))
    expect(status()).toBe('idle')
    expect(last()).toEqual([1, 'stopped'])
  })
})
