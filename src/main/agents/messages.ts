// What people and agents said, read out of the transcripts Claude Code and
// Codex keep. Both files also record as "user" messages things nobody typed:
// tool results, command output, reminders, and the context each agent adds
// for itself. Those are left out. Pure, so it can be tested.

export interface TranscriptMessage {
  role: 'user' | 'assistant'
  text: string
  /** ms since the epoch, or null when the record doesn't say. */
  at: number | null
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function time(v: unknown): number | null {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(ms) ? ms : null
}

/** The text blocks of a message's content, which is a string or a list of blocks. */
function contentText(content: unknown, types: readonly string[]): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is Obj => isObj(b) && types.includes(str(b.type)))
    .map((b) => str(b.text))
    .filter((t) => t.trim())
    .join('\n\n')
}

const tag = (text: string, name: string): string | null =>
  new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim() ?? null

const REMINDERS = /<system-reminder>[\s\S]*?<\/system-reminder>/g
/** Messages Claude Code writes itself: command output, notices to the model, other agents' mail. */
const CLAUDE_OWN =
  /^(?:<(?:local-command-[a-z]+|bash-std(?:out|err)|task-notification|teammate-message|agent-message|cross-session-message)[\s>]|\[Request interrupted by user)/

/**
 * What the user typed, given a Claude Code user message's text, or null when
 * they typed none of it. A slash command reads the way it was entered.
 */
export function claudePrompt(raw: string): string | null {
  const text = raw.replace(REMINDERS, '').trim()
  if (!text || CLAUDE_OWN.test(text)) return null
  if (/^<command-(?:name|message)>/.test(text)) {
    const name = tag(text, 'command-name')
    return name ? `${name} ${tag(text, 'command-args') ?? ''}`.trim() : null
  }
  if (text.startsWith('<bash-input>')) {
    const command = tag(text, 'bash-input')
    return command ? `! ${command}` : null
  }
  return text
}

/** A record of a Claude Code transcript, or null when nobody says anything in it. */
export function claudeMessage(entry: unknown): TranscriptMessage | null {
  if (!isObj(entry) || !isObj(entry.message) || entry.isSidechain === true) return null
  const { content } = entry.message
  const at = time(entry.timestamp)
  if (entry.type === 'assistant') {
    if (entry.isApiErrorMessage === true) return null
    const text = contentText(content, ['text']).trim()
    return text ? { role: 'assistant', text, at } : null
  }
  if (entry.type !== 'user' || entry.isMeta === true || entry.isCompactSummary === true) return null
  const text = claudePrompt(contentText(content, ['text']))
  return text ? { role: 'user', text, at } : null
}

/** Codex's IDE extension puts what's open in the editor ahead of the prompt. */
const IDE_REQUEST = /^# Context from my IDE setup:[\s\S]*?\n## My request for Codex:\s*/

/** What the user typed, given a Codex user message's text, or null when Codex wrote it. */
export function codexPrompt(raw: string): string | null {
  const text = raw.replace(IDE_REQUEST, '').trim()
  if (!text || text.startsWith('# AGENTS.md instructions')) return null
  // <environment_context>, <user_instructions>, <turn_aborted>, and so on, as the whole message.
  const wrapper = /^<([a-z][a-z_-]*)[\s>]/.exec(text)?.[1]
  return wrapper && text.endsWith(`</${wrapper}>`) ? null : text
}

/** A record of a Codex session file, or null when nobody says anything in it. */
export function codexMessage(entry: unknown): TranscriptMessage | null {
  if (!isObj(entry) || entry.type !== 'response_item' || !isObj(entry.payload)) return null
  const { payload } = entry
  if (payload.type !== 'message') return null
  const at = time(entry.timestamp)
  if (payload.role === 'assistant') {
    const text = contentText(payload.content, ['output_text', 'text']).trim()
    return text ? { role: 'assistant', text, at } : null
  }
  if (payload.role !== 'user') return null
  // Codex sends its own context as a separate block of the first message.
  const blocks = Array.isArray(payload.content) ? payload.content : [payload.content]
  const text = blocks
    .map((b) => (isObj(b) ? codexPrompt(str(b.text)) : codexPrompt(str(b))))
    .filter((t) => t !== null)
    .join('\n\n')
  return text ? { role: 'user', text, at } : null
}
