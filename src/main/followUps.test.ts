import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import type { TurnEnd } from '@shared/turns'
import { DEFAULT_TIMINGS, StatusTracker, type PaneStatus } from './agents/tracker'
import { FollowUps } from './followUps'

const wait = (ms: number): void => {
  vi.advanceTimersByTime(ms)
}
const SETTLE = 1000
const START = 15_000

let tracker: StatusTracker
let queue: FollowUps
let sent: string[]
let holding: string | null
let dialog: boolean
let started: boolean
let allowed: boolean
let works: boolean
let changes: number

/** What each agent's reports do to the tracker, without the agents. */
const starts = (): void =>
  tracker.reportPane('p', {
    signal: { kind: 'working', clears: true },
    transcriptPath: null,
    title: null
  })
const ends = (how: TurnEnd = 'done'): void =>
  tracker.reportPane('p', {
    signal:
      how === 'stopped'
        ? { kind: 'idle' }
        : { kind: 'done', message: null, ...(how === 'failed' ? { failed: true } : {}) },
    transcriptPath: null,
    title: null
  })
const type = (data: string): void => {
  queue.input('p', data)
  tracker.input('p', data)
}
const texts = (): string[] => queue.get('p').items.map((i) => i.text)
const settled = (): void => wait(SETTLE + 1)

beforeEach(() => {
  vi.useFakeTimers()
  sent = []
  holding = null
  dialog = false
  started = true
  allowed = true
  works = true
  changes = 0
  tracker = new StatusTracker((id, prev: PaneStatus | null, next) =>
    queue.statusChanged(id, prev, next)
  )
  queue = new FollowUps({
    status: (id) => tracker.get(id),
    started: () => started,
    asking: (id) => dialog || tracker.get(id)?.status === 'needs-input',
    holding: () => holding,
    canSend: () => allowed,
    send: (_id, text) => {
      if (works) sent.push(text)
      return works
    },
    onChange: () => changes++,
    settleMs: SETTLE,
    startMs: START
  })
  tracker.spawn('p', 'token', 'claude')
})

afterEach(() => {
  queue.close()
  tracker.close()
  vi.useRealTimers()
})

describe('FollowUps', () => {
  it('sends one prompt per finished turn, in order', () => {
    starts()
    expect(queue.add('p', 'review it')).toEqual({ ok: true, sent: false })
    expect(queue.add('p', '  open a PR\n')).toEqual({ ok: true, sent: false })
    settled()
    expect(sent).toEqual([])
    ends()
    settled()
    expect(sent).toEqual(['review it'])
    expect(texts()).toEqual(['open a PR'])
    starts()
    settled()
    expect(sent).toEqual(['review it'])
    ends()
    settled()
    expect(sent).toEqual(['review it', 'open a PR'])
    expect(queue.summary('p')).toBeNull()
  })

  it('sends at once to an agent at its prompt, and holds the next until that turn ends', () => {
    expect(queue.add('p', 'one')).toEqual({ ok: true, sent: true })
    // The agent hasn't reported the turn yet.
    expect(queue.add('p', 'two')).toEqual({ ok: true, sent: false })
    settled()
    expect(sent).toEqual(['one'])
    starts()
    ends()
    settled()
    expect(sent).toEqual(['one', 'two'])
  })

  it('waits through a permission request', () => {
    starts()
    queue.add('p', 'next')
    tracker.reportPane('p', {
      signal: { kind: 'waiting', key: 'k', message: 'May I?' },
      transcriptPath: null,
      title: null
    })
    settled()
    expect(sent).toEqual([])
    // Picking an option isn't a draft of the user's own.
    type('1')
    ends()
    settled()
    expect(sent).toEqual(['next'])
  })

  it('pauses when a turn fails or is stopped, until resumed', () => {
    starts()
    queue.add('p', 'one')
    queue.add('p', 'two')
    ends('failed')
    settled()
    expect(sent).toEqual([])
    expect(queue.summary('p')).toEqual({
      count: 2,
      next: 'one',
      paused: 'The last turn failed',
      waiting: null
    })
    queue.resume('p')
    expect(sent).toEqual(['one'])
    starts()
    ends('stopped')
    settled()
    expect(sent).toEqual(['one'])
    expect(queue.get('p').paused).toBe('The last turn was stopped')
  })

  it('carries on when a turn it took for stopped turns out to have finished', () => {
    starts()
    queue.add('p', 'next')
    ends('stopped')
    expect(queue.get('p').paused).not.toBeNull()
    ends('done')
    settled()
    expect(sent).toEqual(['next'])
  })

  it('never sends on top of what the user has typed', () => {
    starts()
    queue.add('p', 'next')
    type('fix the')
    ends()
    settled()
    expect(sent).toEqual([])
    expect(queue.get('p').waiting).toContain("text in the agent's prompt")
    // Their own prompt goes first; the follow-up waits for that turn.
    type('\r')
    starts()
    settled()
    expect(sent).toEqual([])
    ends()
    settled()
    expect(sent).toEqual(['next'])
  })

  it('goes on once the user clears what they typed', () => {
    starts()
    queue.add('p', 'next')
    type('no')
    ends()
    type('\x7f')
    type('\x7f')
    settled()
    expect(sent).toEqual(['next'])
  })

  it('waits for background subagents, whose results start another turn', () => {
    starts()
    queue.add('p', 'next')
    holding = 'Waiting for background subagents'
    ends()
    settled()
    expect(sent).toEqual([])
    expect(queue.get('p').waiting).toContain('subagents')
    holding = null
    queue.poke('p')
    settled()
    expect(sent).toEqual(['next'])
  })

  it('sends nothing during kids mode, and carries on after it', () => {
    starts()
    queue.add('p', 'next')
    allowed = false
    ends()
    settled()
    expect(sent).toEqual([])
    allowed = true
    queue.poke()
    settled()
    expect(sent).toEqual(['next'])
  })

  it('follows /clear, which starts no turn, but asks about anything else that starts none', () => {
    queue.add('p', '/clear')
    queue.add('p', '/model')
    queue.add('p', 'last')
    wait(SETTLE * 8)
    expect(sent).toEqual(['/clear', '/model'])
    wait(START * 2)
    expect(sent).toEqual(['/clear', '/model'])
    expect(queue.get('p').paused).toContain('/model')
    expect(texts()).toEqual(['last'])
  })

  it('keeps the prompt when it could not be typed', () => {
    works = false
    expect(queue.add('p', 'one')).toEqual({ ok: true, sent: false })
    expect(queue.get('p').paused).not.toBeNull()
    expect(texts()).toEqual(['one'])
    works = true
    queue.resume('p')
    settled()
    expect(sent).toEqual(['one'])
  })

  it('keeps the queue when the agent exits, and drops it with the pane', () => {
    starts()
    queue.add('p', 'next')
    tracker.exit('p')
    expect(queue.get('p').paused).toBe('The agent exited')
    expect(queue.add('p', 'more')).toMatchObject({ ok: false })
    // Restarting the pane doesn't send a prompt meant for the old conversation.
    tracker.spawn('p', 'again', 'claude')
    expect(sent).toEqual([])
    expect(texts()).toEqual(['next'])
    queue.removed('p')
    expect(queue.summary('p')).toBeNull()
  })

  it('sends one out of turn, removes one, and clears', () => {
    starts()
    for (const t of ['one', 'two', 'three']) queue.add('p', t)
    const [, two, three] = queue.get('p').items
    expect(queue.sendNow('p', two?.id ?? '')).toBe(true)
    expect(sent).toEqual(['two'])
    queue.remove('p', three?.id ?? '')
    expect(texts()).toEqual(['one'])
    queue.clear('p')
    expect(queue.summary('p')).toBeNull()
  })

  it("won't send now while the agent asks for something, as Enter would allow it", () => {
    starts()
    queue.add('p', 'then deploy')
    const id = queue.get('p').items[0]?.id ?? ''
    tracker.reportPane('p', {
      signal: { kind: 'waiting', key: 'k', message: 'Claude needs permission to use Bash' },
      transcriptPath: null,
      title: null
    })
    expect(queue.sendNow('p', id)).toBe(false)
    expect(sent).toEqual([])
    expect(texts()).toEqual(['then deploy'])
    type('1')
    expect(queue.sendNow('p', id)).toBe(true)
    expect(sent).toEqual(['then deploy'])
  })

  const asks = (): void =>
    tracker.reportPane('p', {
      signal: { kind: 'waiting', key: 'k', message: 'May I?' },
      transcriptPath: null,
      title: null
    })
  /** The user answers, and the agent goes on. */
  const answer = (key: string): void => {
    type(key)
    tracker.reportPane('p', {
      signal: { kind: 'working', clears: false, resolves: 'k' },
      transcriptPath: null,
      title: null
    })
  }

  it("stays held back through turns of the user's own, until they say to carry on", () => {
    starts()
    queue.add('p', 'commit everything and open a PR')
    type('\x1b')
    ends('stopped')
    type('why did you delete that file?')
    type('\r')
    starts()
    ends()
    settled()
    expect(sent).toEqual([])
    expect(queue.get('p').paused).toBe('The last turn was stopped')
    // A second one stopped isn't a turn that may yet turn out fine either.
    starts()
    ends('stopped')
    ends('done')
    settled()
    expect(sent).toEqual([])
    queue.resume('p')
    expect(sent).toEqual(['commit everything and open a PR'])
  })

  it('stays held back when the agent is restarted', () => {
    starts()
    queue.add('p', 'now delete the old tables')
    tracker.exit('p')
    tracker.spawn('p', 'again', 'claude')
    type('something else entirely')
    type('\r')
    starts()
    ends()
    settled()
    expect(sent).toEqual([])
  })

  it('remembers text that was in the prompt before a dialog', () => {
    tracker.spawn('p', 'token', 'codex')
    starts()
    queue.add('p', 'open a PR')
    type('also fix the ')
    asks()
    // Enter allows it. Codex keeps the text.
    answer('\r')
    ends()
    settled()
    expect(sent).toEqual([])
    type('\x03')
    settled()
    expect(sent).toEqual(['open a PR'])
  })

  it('knows Claude Code sends the text first, and only then takes the answer', () => {
    starts()
    queue.add('p', 'open a PR')
    type('also fix the docs')
    dialog = true
    asks()
    type('\r')
    // Its status says working again, but the dialog is still there.
    expect(tracker.get('p')?.status).toBe('working')
    answer('1')
    dialog = false
    ends()
    settled()
    expect(sent).toEqual(['open a PR'])
  })

  it('knows a paste goes to the prompt in Claude Code, even with a dialog open', () => {
    const paste = '\x1b[200~also fix the docs\x1b[201~'
    starts()
    queue.add('p', 'open a PR')
    asks()
    // These go to the dialog, or nowhere.
    type('h')
    asks()
    type('\t')
    asks()
    type(paste)
    answer('1')
    ends()
    settled()
    expect(sent).toEqual([])
    expect(queue.get('p').waiting).toContain("text in the agent's prompt")
    type('\x03')
    settled()
    expect(sent).toEqual(['open a PR'])
  })

  it('never sends on top of text, and leaves it to the user when it may be there', () => {
    starts()
    queue.add('p', 'open a PR')
    const id = queue.get('p').items[0]?.id ?? ''
    type('half a thought')
    expect(queue.get('p').stuck).toContain('Ctrl+C')
    expect(queue.sendNow('p', id)).toBe(false)
    type('\r')
    // From history, which only the agent can see.
    type('\x1b[A')
    type('\x7f')
    ends()
    settled()
    expect(sent).toEqual([])
    expect(queue.get('p')).toMatchObject({ stuck: null })
    expect(queue.get('p').waiting).toContain('There may be text')
    expect(queue.sendNow('p', id)).toBe(true)
    expect(queue.get('p').waiting).toBeNull()
  })

  it('knows Claude Code puts a prompt back when it is stopped before it answered', () => {
    const stop = (): void => {
      type('\x1b')
      ends('stopped')
      queue.resume('p')
    }
    starts()
    queue.add('p', 'one')
    stop()
    settled()
    expect(sent).toEqual([])
    expect(queue.get('p').waiting).toContain('There may be text')
    type('\x03')
    settled()
    expect(sent).toEqual(['one'])

    // It had answered, at least with a tool call.
    starts()
    queue.add('p', 'two')
    tracker.recordToolCall('p')
    stop()
    settled()
    expect(sent).toEqual(['one', 'two'])
  })

  it('knows Codex leaves its prompt empty then', () => {
    tracker.spawn('p', 'token', 'codex')
    starts()
    queue.add('p', 'one')
    type('\x1b')
    ends('stopped')
    queue.resume('p')
    settled()
    expect(sent).toEqual(['one'])
  })

  it('takes Enter after a stop for sending what was put back', () => {
    starts()
    ends('stopped')
    type('\r')
    expect(queue.add('p', 'next')).toEqual({ ok: true, sent: false })
    expect(queue.get('p').waiting).toContain('may still be open')
    starts()
    expect(queue.get('p').waiting).toBeNull()
  })

  it('knows what Ctrl+C does to text during a turn', () => {
    for (const [agent, text] of [
      ['claude', true],
      ['agy', true],
      ['codex', false]
    ] as const) {
      tracker.spawn('p', 'token', agent)
      starts()
      type('half')
      type('\x03')
      queue.add('p', 'next')
      expect([agent, queue.get('p').stuck !== null]).toEqual([agent, text])
      queue.clear('p')
    }
  })

  it('takes Tab for Enter in Codex, unless it completes a name', () => {
    tracker.spawn('p', 'token', 'codex')
    starts()
    queue.add('p', 'one')
    queue.add('p', 'two')
    type('and the docs')
    type('\t')
    ends()
    settled()
    expect(sent).toEqual(['one'])

    starts()
    type('look at @src/ma')
    type('\t')
    ends()
    settled()
    expect(sent).toEqual(['one'])
    expect(queue.get('p').waiting).toContain('There may be text')
  })

  it('counts a turn that ended as begun, though nobody saw it begin', () => {
    type('first')
    type('\r')
    expect(queue.add('p', 'next').ok).toBe(true)
    tracker.reportPane('p', {
      signal: { kind: 'done', message: null },
      transcriptPath: null,
      title: null
    })
    settled()
    expect(sent).toEqual(['next'])
  })

  it("isn't held up by the terminal's own answers, or by a word deleted whole", () => {
    starts()
    queue.add('p', 'next')
    type('\x1b[I')
    type('\x1b]10;rgb:cccc/cccc/cccc\x1b\\')
    type('oops')
    type('\x1b\x7f')
    ends()
    settled()
    expect(sent).toEqual(['next'])
  })

  it('waits for the turn the user started, not for the moment they pressed Enter', () => {
    starts()
    queue.add('p', 'open a PR')
    type('/model')
    ends()
    type('\r')
    // It shows a picker, and no agent says so.
    wait(SETTLE * 8)
    expect(sent).toEqual([])
    expect(queue.get('p').waiting).toContain('may still be open')
    const id = queue.get('p').items[0]?.id ?? ''
    expect(queue.sendNow('p', id)).toBe(true)
    expect(sent).toEqual(['open a PR'])
  })

  it('sends the next one after the turn that Send now started, and not before', () => {
    type('/model')
    type('\r')
    queue.add('p', 'one')
    queue.add('p', 'two')
    expect(queue.sendNow('p', queue.get('p').items[0]?.id ?? '')).toBe(true)
    // The agent hasn't said a thing yet.
    queue.poke('p')
    settled()
    expect(sent).toEqual(['one'])
    starts()
    ends()
    settled()
    expect(sent).toEqual(['one', 'two'])
  })

  it('expects one sent now during a turn back in the prompt when that is stopped', () => {
    starts()
    queue.add('p', 'one')
    queue.add('p', 'two')
    queue.sendNow('p', queue.get('p').items[0]?.id ?? '')
    tracker.recordToolCall('p')
    type('\x1b')
    ends('stopped')
    queue.resume('p')
    settled()
    expect(sent).toEqual(['one'])
    expect(queue.get('p').waiting).toContain('There may be text')
  })

  it("doesn't send into whatever the user just opened when one is added", () => {
    type('/model')
    type('\r')
    expect(queue.add('p', 'fix it')).toEqual({ ok: true, sent: false })
    expect(sent).toEqual([])
    // A new conversation closes it.
    tracker.reportPane('p', {
      signal: { kind: 'idle', fresh: true },
      transcriptPath: null,
      title: null,
      sessionId: 'new'
    })
    expect(queue.get('p').waiting).toBeNull()
  })

  it('expects what was typed ahead back in the prompt when the turn is stopped', () => {
    starts()
    queue.add('p', 'open a PR')
    type('and one more thing')
    type('\r')
    // It had answered, so its own prompt isn't what comes back.
    tracker.recordToolCall('p')
    type('\x1b')
    ends('stopped')
    queue.resume('p')
    settled()
    expect(sent).toEqual([])
    expect(queue.get('p').waiting).toContain("text in the agent's prompt")
  })

  it('waits for the agent to start before it sends anything', () => {
    started = false
    expect(queue.add('p', 'then run the tests')).toEqual({ ok: true, sent: false })
    expect(queue.get('p').stuck).toBe("The agent hasn't said it's ready yet")
    expect(queue.sendNow('p', queue.get('p').items[0]?.id ?? '')).toBe(false)
    started = true
    queue.poke('p')
    settled()
    expect(sent).toEqual(['then run the tests'])
  })

  it("doesn't take an agent's first screen for a turn that was stopped", () => {
    tracker.close()
    // It draws for a second and a half before it says that it's ready.
    tracker = new StatusTracker((id, prev, next) => queue.statusChanged(id, prev, next), {
      ...DEFAULT_TIMINGS,
      streakMs: 5,
      echoMs: 0
    })
    tracker.spawn('p', 'token', 'claude')
    started = false
    for (let i = 0; i < 4; i++) {
      tracker.output('p')
      wait(3)
    }
    expect(tracker.get('p')?.status).toBe('working')
    queue.add('p', 'review the last commit')
    tracker.reportPane('p', { signal: { kind: 'idle' }, transcriptPath: null, title: null })
    expect(queue.get('p').paused).toBeNull()
    started = true
    queue.poke('p')
    settled()
    expect(sent).toEqual(['review the last commit'])
  })

  it('says when what it waits for changes', () => {
    starts()
    queue.add('p', 'next')
    changes = 0
    asks()
    expect(changes).toBe(1)
    type('2')
    expect(changes).toBe(2)
    type('x')
    expect(changes).toBe(3)
    // Not for every key.
    type('y')
    expect(changes).toBe(3)
  })

  it('refuses empty prompts, shells, and panes it does not know', () => {
    expect(queue.add('p', ' \n')).toMatchObject({ ok: false })
    expect(queue.add('nope', 'hi')).toMatchObject({ ok: false })
    tracker.spawn('sh', 't2', null)
    expect(queue.add('sh', 'hi')).toMatchObject({ ok: false })
  })
})
