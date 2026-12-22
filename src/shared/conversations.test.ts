import { describe, expect, it } from 'bun:test'
import { queryTerms, snippetOf, splitMatches, termPattern } from './conversations'

describe('queryTerms', () => {
  it('splits words, keeps quoted phrases together, and drops repeats', () => {
    expect(queryTerms('  fix   the Parser parser ')).toEqual(['fix', 'the', 'Parser'])
    expect(queryTerms('"race  condition" retry')).toEqual(['race condition', 'retry'])
    // Still being typed.
    expect(queryTerms('retry "race cond')).toEqual(['retry', 'race cond'])
    expect(queryTerms('""')).toEqual([])
    expect(queryTerms('')).toEqual([])
  })
})

describe('matching', () => {
  it('takes a term literally, in any case, and a phrase across a line break', () => {
    expect(termPattern('a.b(c)').test('see A.B(C)')).toBe(true)
    expect(termPattern('a.b').test('axb')).toBe(false)
    expect(termPattern('race condition').test('a race\n  condition')).toBe(true)
  })

  it('splits text so every second part is a match', () => {
    expect(splitMatches('Fix the test suite test', ['test', 'test suite'])).toEqual([
      'Fix the ',
      'test suite',
      ' ',
      'test',
      ''
    ])
    expect(splitMatches('as it is', [])).toEqual(['as it is'])
  })
})

describe('snippetOf', () => {
  it('shows one line around the first match, from a word boundary', () => {
    const text = `${'lorem ipsum '.repeat(20)}\n\nthe   needle is here ${'dolor '.repeat(60)}`
    const s = snippetOf(text, ['needle'])
    expect(s).toStartWith('…')
    expect(s).toContain('the needle is here')
    expect(s).toEndWith('…')
    expect(s.length).toBeLessThan(230)
    expect(snippetOf('short needle', ['needle'])).toBe('short needle')
    expect(snippetOf('nothing to find', ['needle'])).toBe('nothing to find')
    expect(snippetOf('first\nline', [])).toBe('first line')
  })
})
