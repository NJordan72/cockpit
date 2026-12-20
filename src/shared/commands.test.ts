import { describe, expect, it } from 'bun:test'
import { COMMAND_NAME, suggestName } from './commands'

describe('COMMAND_NAME', () => {
  it('accepts valid Claude command names and rejects traversal or invalid characters', () => {
    expect(COMMAND_NAME.test('a')).toBe(true)
    expect(COMMAND_NAME.test('fix-lint_2')).toBe(true)
    expect(COMMAND_NAME.test('a'.repeat(64))).toBe(true)

    expect(COMMAND_NAME.test('')).toBe(false)
    expect(COMMAND_NAME.test('-leading')).toBe(false)
    expect(COMMAND_NAME.test('_leading')).toBe(false)
    expect(COMMAND_NAME.test('UpperCase')).toBe(false)
    expect(COMMAND_NAME.test('../evil')).toBe(false)
    expect(COMMAND_NAME.test('has space')).toBe(false)
    expect(COMMAND_NAME.test('a'.repeat(65))).toBe(false)
  })
})

describe('suggestName', () => {
  it('derives a slug from the first four words, strips punctuation, and caps length', () => {
    expect(suggestName('Run the tests, then fix what fails!')).toBe('run-the-tests-then')
    expect(suggestName('   !!!   ')).toBe('')
    expect(suggestName('a'.repeat(60))).toBe('a'.repeat(40))
    expect(suggestName('word- '.repeat(20)).endsWith('-')).toBe(false)
  })
})
