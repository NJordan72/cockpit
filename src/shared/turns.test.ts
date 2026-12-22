import { describe, expect, it } from 'bun:test'
import {
  MAX_TURNS,
  restoreLeftovers,
  restoreQuestion,
  turnChange,
  turnReviewPrompt,
  turnsIn,
  upsertTurn,
  type TurnInfo
} from './turns'

const turn = (id: string, extra: Partial<TurnInfo> = {}): TurnInfo => ({
  id,
  kind: 'turn',
  paneId: 'p1',
  agent: 'claude',
  name: 'Claude Code',
  prompt: 'fix the login page',
  root: '~/dev/app',
  branch: 'main',
  startedAt: 1000,
  endedAt: 2000,
  end: 'done',
  stat: { files: 2, added: 5, removed: 1 },
  skipped: 0,
  error: null,
  restorable: true,
  ...extra
})

describe('turn lists', () => {
  it("keeps one checkout's turns apart from another's, newest first", () => {
    const all = [
      turn('a', { startedAt: 1 }),
      turn('b', { startedAt: 3 }),
      turn('c', { root: '~/dev/app-two' }),
      turn('d', { startedAt: 2, paneId: 'p2' })
    ]
    expect(turnsIn(all, '~/dev/app').map((t) => t.id)).toEqual(['b', 'd', 'a'])
    expect(turnsIn(all, null)).toEqual([])
  })

  it('replaces a turn in place, and drops the oldest past the limit', () => {
    const list = [turn('a'), turn('b')]
    expect(upsertTurn(list, turn('a', { end: 'failed' })).map((t) => [t.id, t.end])).toEqual([
      ['a', 'failed'],
      ['b', 'done']
    ])
    const full = Array.from({ length: MAX_TURNS }, (_, i) => turn(String(i)))
    const next = upsertTurn(full, turn('new'))
    expect(next).toHaveLength(MAX_TURNS)
    expect([next[0]?.id, next.at(-1)?.id]).toEqual(['1', 'new'])
  })

  it('says what a turn changed, or why that is not known', () => {
    expect(turnChange(turn('a'))).toBe('2 files, +5 −1')
    expect(turnChange(turn('a', { stat: { files: 0, added: 0, removed: 0 } }))).toBe('no changes')
    expect(turnChange(turn('a', { stat: null, endedAt: null }))).toBe('running')
    expect(turnChange(turn('a', { stat: null }))).toBe('reading…')
    const error = 'git add took too long'
    expect(turnChange(turn('a', { stat: null, error }))).toBe(error)
    // The counts outlive the files they were made from.
    expect(turnChange(turn('a', { error: 'Its files are gone' }))).toBe('2 files, +5 −1')
  })
})

describe('restoreLeftovers', () => {
  it('names what is still as it was, and what can be undone', () => {
    const one = restoreLeftovers(['a.txt'], 0)
    expect(one.message).toBe("1 file couldn't be put back")
    expect(one.detail).toStartWith("a.txt\n\nIt's as it was.")
    expect(one.detail).not.toContain('undo')
    const more = restoreLeftovers(['a', 'b'], 3)
    expect(more.message).toBe("2 files couldn't be put back")
    expect(more.detail).toContain('The other 3 files were put back.')
  })
})

describe('restoreQuestion', () => {
  const ask = (extra: Partial<Parameters<typeof restoreQuestion>[0]> = {}): string => {
    const q = restoreQuestion({
      turn: turn('a'),
      plan: { write: ['src/a.ts'], remove: [], blocked: [] },
      later: 0,
      movedTo: null,
      when: '10:05',
      ...extra
    })
    return `${q.message}\n${q.detail}`
  }

  it('names what is overwritten, deleted, and left alone', () => {
    const q = ask({ plan: { write: ['src/a.ts'], remove: ['new.txt'], blocked: ['.env'] } })
    expect(q).toContain('Put 2 files back to how they were before this turn?')
    expect(q).toContain('Put back: src/a.ts')
    expect(q).toContain('Deleted: new.txt')
    expect(q).toMatch(/Left alone.*: \.env/)
    expect(ask()).toContain('Put 1 file back to how it was before this turn?')
    expect(ask()).not.toContain('Deleted:')
  })

  it('says when later turns go too, and when the branch has changed since', () => {
    expect(ask({ later: 1 })).toContain('also undoes the turn after it')
    expect(ask({ later: 3 })).toContain('also undoes the 3 turns after it')
    expect(ask({ movedTo: 'fix' })).toContain('started on main. The checkout is on fix now')
    expect(ask()).not.toContain('The checkout is on')
  })

  it('shortens a long list', () => {
    const write = Array.from({ length: 9 }, (_, i) => `f${String(i)}`)
    expect(ask({ plan: { write, remove: [], blocked: [] } })).toContain('f5, and 3 more')
  })
})

describe('turnReviewPrompt', () => {
  it('fences a small diff so nothing in it can end the fence', () => {
    const p = turnReviewPrompt(turn('a'), '+```js\n+````\n', 'git diff a b')
    expect(p).toContain('It was asked: fix the login page')
    expect(p).toContain('`````diff\n+```js\n+````\n`````')
    expect(p).not.toContain('git diff a b')
  })

  it('gives a command for a long one, which keeps the prompt small enough to send', () => {
    const p = turnReviewPrompt(turn('a', { prompt: null }), '+x\n'.repeat(20_000), 'git diff a b')
    expect(p).toContain('git diff a b')
    expect(p).not.toContain('It was asked')
    expect(p.length).toBeLessThan(2000)
  })
})
