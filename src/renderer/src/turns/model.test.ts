import { describe, expect, it } from 'bun:test'
import type { TurnInfo } from '@shared/turns'
import { reviewScopes, turnDot, turnMeta, turnTime } from './model'

const at = (h: number, m: number, day = 10): number => new Date(2026, 11, day, h, m).getTime()
const turn = (id: string, extra: Partial<TurnInfo> = {}): TurnInfo => ({
  id,
  kind: 'turn',
  paneId: 'p1',
  agent: 'codex',
  name: 'Codex',
  prompt: 'fix it',
  root: '~/dev/app',
  branch: 'main',
  startedAt: at(9, 5),
  endedAt: at(9, 6),
  end: 'done',
  stat: { files: 1, added: 2, removed: 0 },
  skipped: 0,
  error: null,
  restorable: true,
  ...extra
})

describe('turnMeta', () => {
  it('says when, how long, how it ended, and whose it was', () => {
    const now = at(12, 0)
    expect(turnMeta(turn('a'), 'p1', now)).toBe('09:05 · 1m 00s')
    expect(turnMeta(turn('a', { end: 'stopped' }), 'p2', now)).toBe(
      '09:05 · 1m 00s · stopped · Codex'
    )
    // Still running: counts up to now.
    expect(turnMeta(turn('a', { endedAt: null, end: null }), 'p1', at(9, 7))).toBe('09:05 · 2m 00s')
    // Putting files back takes no time worth showing.
    expect(turnMeta(turn('a', { kind: 'restore' }), 'p1', now)).toBe('09:05')
  })

  it('adds the day to a turn from another one', () => {
    expect(turnTime(at(9, 5), at(23, 0))).toBe('09:05')
    expect(turnTime(at(9, 5), at(1, 0, 11))).toBe('Dec 10 09:05')
  })
})

describe('turnDot', () => {
  it('tells apart running, done, failed, and stopped', () => {
    expect(turnDot(turn('a', { endedAt: null, end: null }))).toBe('working')
    expect(turnDot(turn('a'))).toBe('done')
    expect(turnDot(turn('a', { end: 'failed' }))).toBe('exited')
    expect(turnDot(turn('a', { end: 'stopped' }))).toBe('idle')
  })
})

describe('reviewScopes', () => {
  it("offers the branch and this checkout's turns that changed something", () => {
    const items = reviewScopes(
      [
        turn('old', { startedAt: at(8, 0) }),
        turn('same', { stat: { files: 0, added: 0, removed: 0 } }),
        turn('broken', { error: 'took too long' }),
        turn('elsewhere', { root: '~/dev/other' }),
        turn('new', { startedAt: at(10, 0), prompt: 'x'.repeat(90) })
      ],
      '~/dev/app',
      'old',
      'origin/main'
    )
    expect(items.map((i) => ('id' in i ? i.id : '-'))).toEqual(['branch', '-', 'new', 'old'])
    expect(items[0]).toMatchObject({ label: 'Whole branch, against origin/main', checked: false })
    expect(items[3]).toMatchObject({ checked: true })
    const label = items[2] && 'label' in items[2] ? items[2].label : ''
    expect(label).toContain('…')
    expect(label.length).toBeLessThan(110)
  })

  it('is only the branch with no turns', () => {
    expect(reviewScopes([], null, undefined, null)).toEqual([
      { id: 'branch', label: 'Whole branch', checked: true }
    ])
  })
})
