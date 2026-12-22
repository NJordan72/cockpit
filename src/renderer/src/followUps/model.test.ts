import { describe, expect, it } from 'bun:test'
import type { FollowUpQueue } from '@shared/followUps'
import type { PaneSession } from '@shared/ipc'
import { followUpHint, followUpTargets, queueTooltip, submitLabel, targetName } from './model'

const session = (id: string, extra: Partial<PaneSession> = {}): PaneSession => ({
  id,
  tabId: 't',
  presetId: 'claude',
  name: 'Claude Code',
  cwd: '~/dev/cockpit',
  status: 'working',
  since: 0,
  agent: 'claude',
  title: null,
  tokens: null,
  focused: false,
  message: null,
  branch: null,
  labels: [],
  background: null,
  activeMs: 0,
  toolCalls: 0,
  model: null,
  ports: [],
  ...extra
})

describe('followUpTargets', () => {
  it('offers running agents only, with the asked-for pane first', () => {
    const all = [
      session('a'),
      session('shell', { agent: null }),
      session('gone', { status: 'exited' }),
      session('b')
    ]
    expect(followUpTargets(all, 'b').map((s) => s.id)).toEqual(['b', 'a'])
    // Asked for from a shell: the agents are still there to pick from.
    expect(followUpTargets(all, 'shell').map((s) => s.id)).toEqual(['a', 'b'])
    expect(followUpTargets(all, null).map((s) => s.id)).toEqual(['a', 'b'])
  })
})

describe('what the dialog says', () => {
  const busy = session('a')
  const idle = session('b', { status: 'idle' })
  const none = new Map<string, FollowUpQueue>()

  it('tells sending now from waiting', () => {
    expect(submitLabel([idle], none)).toBe('Send')
    expect(submitLabel([busy], none)).toBe('Queue')
    expect(submitLabel([busy, idle], none)).toBe('Queue')
    expect(submitLabel([], none)).toBe('Queue')
    expect(followUpHint([idle], none)).toContain('goes out now')
    expect(followUpHint([busy], none)).toStartWith('Goes out when its turn finishes')
    expect(followUpHint([busy, idle], none)).toEndWith('1 can take it now.')
    expect(followUpHint([], none)).toBe('Pick at least one agent.')
  })

  it('says what is in the way of an agent that looks free', () => {
    const waiting = 'Waiting for background subagents'
    const queues = new Map([['b', { paneId: 'b', items: [], paused: null, waiting, stuck: null }]])
    expect(submitLabel([idle], queues)).toBe('Queue')
    expect(followUpHint([idle], queues)).toBe(`Can’t go out yet. ${waiting}.`)
    expect(followUpHint([idle, session('c', { status: 'done' })], queues)).toEndWith(
      '1 can take it now.'
    )
  })

  it('never promises to send at once past prompts that are already waiting', () => {
    const held = session('c', {
      status: 'idle',
      followUps: { count: 1, next: 'then this', paused: 'the turn failed', waiting: null }
    })
    expect(submitLabel([held], none)).toBe('Queue')
    expect(followUpHint([held], none)).toBe('Waits with the others until you carry on.')
  })

  it('names an agent by its folder, and a team member by its handle', () => {
    expect(targetName(busy)).toBe('Claude Code · cockpit')
    const f = { count: 2, next: 'run the tests', paused: null, waiting: null }
    expect(queueTooltip(f)).toBe('2 follow-ups waiting for the turn to finish\nNext: run the tests')
    expect(queueTooltip({ ...f, waiting: 'It has text in its prompt' })).toStartWith(
      '2 follow-ups waiting. It has text in its prompt\n'
    )
    expect(queueTooltip({ ...f, count: 1, paused: 'you stopped the turn' })).toStartWith(
      '1 follow-up held back: you stopped the turn'
    )
  })
})
