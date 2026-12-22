import { describe, expect, it } from 'bun:test'
import { EMPTY, hasText, typed, type Draft } from './draft'

/** What's left after typing each of these. */
const after = (...keys: string[]): Draft => keys.reduce<Draft>((d, k) => typed(d, k).draft, EMPTY)
const left = (...keys: string[]): string | null => {
  const d = after(...keys)
  return d.sure ? d.text : null
}
const UNSURE = null

describe('typed', () => {
  it('follows text as it is typed, pasted, and deleted', () => {
    expect(left('h', 'i')).toBe('hi')
    expect(left('one two', '\x7f')).toBe('one tw')
    expect(left('one two', '\x17')).toBe('one ')
    expect(left('one two ', '\x1b\x7f')).toBe('one ')
    expect(left('oops', '\x1b\x7f')).toBe('')
    expect(left('one\\', '\r', 'two', '\x15')).toBe('one\n')
    expect(left('one', '\x1b\r', 'two')).toBe('one\ntwo')
    expect(left('see ', '\x1b[200~a\rb\nc\x1b[201~')).toBe('see a\rb\nc')
    expect(left('😀', '\x7f')).toBe('')
    expect(left('anything', '\x03')).toBe('')
    expect(left('\x7f', '\x17', '\x15')).toBe('')
  })

  it('is empty once sent, and an Enter on nothing sends nothing', () => {
    expect(typed(after('hi'), '\r')).toEqual({ draft: EMPTY, sent: true })
    expect(typed(EMPTY, '\r')).toEqual({ draft: EMPTY, sent: false })
    expect(typed(EMPTY, 'hi\r')).toEqual({ draft: EMPTY, sent: true })
    expect(typed(after('hi'), '\x1b\r').sent).toBe(false)
    expect(typed(after('hi\\'), '\r').sent).toBe(false)
    expect(typed(EMPTY, '\x1b[200~a\rb\x1b[201~').sent).toBe(false)
  })

  it("doesn't take what the terminal answers for typing", () => {
    for (const reply of [
      '\x1b]10;rgb:cccc/cccc/cccc\x1b\\',
      '\x1b]11;rgb:1e1e/1e1e/1e1e\x07',
      '\x1b]7501;?\x1b\\',
      '\x1b[?1;2c',
      '\x1b[>0;276;0c',
      '\x1b[12;40R',
      '\x1b[?2026;2$y',
      '\x1b[8;34;110t',
      '\x1bP>|xterm.js(5.5.0)\x1b\\',
      '\x1b[I',
      '\x1b[O',
      '\x1b[<0;10;5M',
      '\x1b[<35;10;5m',
      '\x1b[?0u'
    ]) {
      expect([reply, left(reply)]).toEqual([reply, ''])
      expect([reply, left('hi', reply)]).toEqual([reply, 'hi'])
    }
  })

  it('goes by what the agent does with Ctrl+C and Tab', () => {
    const codex = { clears: true, tabSends: true }
    const working = { clears: false, tabSends: false }
    expect(typed(after('half'), '\x03', working)).toEqual({ draft: after('half'), sent: false })
    expect(typed(after('later'), '\t', codex)).toEqual({ draft: EMPTY, sent: true })
    expect(typed(EMPTY, '\t', codex)).toEqual({ draft: EMPTY, sent: false })
    for (const name of ['/mod', 'look at @src/ma', 'use $rev']) {
      expect(typed(after(name), '\t', codex)).toEqual({
        draft: { text: name, sure: false },
        sent: false
      })
    }
  })

  it('is unsure once something may be there that was never typed', () => {
    // History, with either kind of arrow key, and even after some Backspaces.
    expect(left('\x1b[A')).toBe(UNSURE)
    expect(left('\x1bOA', '\x7f', '\x7f')).toBe(UNSURE)
    for (const key of ['\x10', '\x12', '\x13', '\x18', '\x19', '\x16', '\t', '\x1b[C']) {
      expect([key, left(key)]).toEqual([key, UNSURE])
    }
    // Deleting from the middle can leave the end.
    expect(left('one two', '\x1b[D', '\x15')).toBe(UNSURE)
    expect(left('one two', '\x01', '\x7f\x7f\x7f\x7f\x7f\x7f\x7f')).toBe(UNSURE)
    expect(left('one two', '\x1bb')).toBe(UNSURE)
    // Until it's sent, or cleared as a whole.
    expect(typed(after('\x1b[A'), '\r')).toEqual({ draft: EMPTY, sent: true })
    expect(left('\x1b[A', '\x03')).toBe('')
  })

  it('stays sure through keys that do nothing to an empty prompt', () => {
    for (const key of [
      '\x1b[B',
      '\x1b[D',
      '\x1b[H',
      '\x1b',
      '\x0c',
      '\x0f',
      '\x1b[Z',
      '\x1b[5~',
      '\x01',
      '\x1bb'
    ]) {
      expect([key, left(key)]).toEqual([key, ''])
    }
    expect(hasText(EMPTY)).toBe(false)
    expect(hasText(after('x'))).toBe(true)
    expect(hasText(after('\x1b[A'))).toBe(true)
  })
})
