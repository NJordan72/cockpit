import { describe, expect, it } from 'bun:test'
import { claudeMessage, claudePrompt, codexMessage, codexPrompt } from './messages'

const T = '2026-12-01T10:00:00.000Z'
const AT = Date.parse(T)

describe('claudeMessage', () => {
  const user = (content: unknown, extra: object = {}): unknown => ({
    type: 'user',
    timestamp: T,
    isSidechain: false,
    message: { role: 'user', content },
    ...extra
  })

  it('reads prompts and replies', () => {
    expect(claudeMessage(user('fix the parser'))).toEqual({
      role: 'user',
      text: 'fix the parser',
      at: AT
    })
    expect(
      claudeMessage(
        user([
          { type: 'image', source: { data: 'x' } },
          { type: 'text', text: 'what is this?' }
        ])
      )
    ).toMatchObject({ text: 'what is this?' })
    expect(
      claudeMessage({
        type: 'assistant',
        timestamp: T,
        message: {
          content: [
            { type: 'thinking', thinking: 'hmm' },
            { type: 'text', text: 'Done.' }
          ]
        }
      })
    ).toEqual({ role: 'assistant', text: 'Done.', at: AT })
  })

  it('leaves out what nobody said', () => {
    expect(claudeMessage(user([{ type: 'tool_result', content: 'ok' }]))).toBeNull()
    expect(claudeMessage(user('Caveat: …', { isMeta: true }))).toBeNull()
    expect(claudeMessage(user('This session is…', { isCompactSummary: true }))).toBeNull()
    expect(claudeMessage(user('do it', { isSidechain: true }))).toBeNull()
    expect(claudeMessage(user('[Request interrupted by user]'))).toBeNull()
    expect(
      claudeMessage({
        type: 'assistant',
        isApiErrorMessage: true,
        message: { content: [{ type: 'text', text: 'API Error' }] }
      })
    ).toBeNull()
    expect(claudeMessage({ type: 'ai-title', aiTitle: 'x' })).toBeNull()
    expect(claudeMessage(null)).toBeNull()
  })
})

describe('claudePrompt', () => {
  it('reads a slash command the way it was typed', () => {
    const wrapped = (args: string): string =>
      `<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>${args}</command-args>`
    expect(claudePrompt(wrapped('123'))).toBe('/review 123')
    expect(claudePrompt(wrapped(''))).toBe('/review')
    expect(claudePrompt('<bash-input>git status</bash-input>')).toBe('! git status')
  })

  it('drops reminders and output but keeps the prompt they came with', () => {
    expect(claudePrompt('<system-reminder>be nice</system-reminder>\nfix it')).toBe('fix it')
    expect(claudePrompt('<system-reminder>be nice</system-reminder>')).toBeNull()
    expect(claudePrompt('<local-command-stdout>ok</local-command-stdout>')).toBeNull()
    expect(claudePrompt('<task-notification><status>completed</status>')).toBeNull()
    // Something the user typed can start with a tag of its own.
    expect(claudePrompt('<div> is not closed, why?')).toBe('<div> is not closed, why?')
  })
})

describe('codexMessage', () => {
  const message = (role: string, content: unknown): unknown => ({
    type: 'response_item',
    timestamp: T,
    payload: { type: 'message', role, content }
  })

  it('reads prompts and replies, without the context Codex adds', () => {
    expect(
      codexMessage(
        message('user', [
          {
            type: 'input_text',
            text: '<environment_context>\n<cwd>/x</cwd>\n</environment_context>'
          },
          { type: 'input_text', text: 'add a test' }
        ])
      )
    ).toEqual({ role: 'user', text: 'add a test', at: AT })
    expect(codexMessage(message('assistant', [{ type: 'output_text', text: 'Added.' }]))).toEqual({
      role: 'assistant',
      text: 'Added.',
      at: AT
    })
    expect(codexMessage(message('developer', [{ type: 'input_text', text: 'x' }]))).toBeNull()
    expect(
      codexMessage(
        message('user', [{ type: 'input_text', text: '# AGENTS.md instructions for /x' }])
      )
    ).toBeNull()
    expect(codexMessage({ type: 'event_msg', payload: { type: 'message' } })).toBeNull()
  })

  it('takes the request out of what the IDE extension sends', () => {
    expect(
      codexPrompt(
        '# Context from my IDE setup:\n\n## Active file: a.ts\n\n## My request for Codex:\nrename it\n'
      )
    ).toBe('rename it')
    expect(codexPrompt('<div> is not closed')).toBe('<div> is not closed')
  })
})
