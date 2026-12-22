// Follows what the user types into an agent's prompt, to know whether there's
// anything in it that hasn't been sent. Cockpit types prompts of its own into
// the same place, and one on top of the user's text would send both.
//
// Only the keys are known, not what the agent makes of them. So whatever may
// put text there unseen (history, completion, yank), or moves the cursor so
// that a deletion can't be followed, makes the draft unsure. An unsure draft
// counts as text until it's sent or cleared.

export interface Draft {
  text: string
  sure: boolean
}

export const EMPTY: Draft = { text: '', sure: true }

/** What a paste starts with, in a terminal that marks them. */
export const PASTE = '\x1b[200~'

export const hasText = (d: Draft): boolean => d.text !== '' || !d.sure

/**
 * One key or report at a time: a paste; an OSC, DCS, or similar string, which
 * is the terminal answering a question; a CSI sequence; an SS3 one; Esc with
 * a key; or a character.
 */
const TOKEN =
  // eslint-disable-next-line no-control-regex
  /\x1b\[200~([\s\S]*?)(?:\x1b\[201~|$)|\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|$)|\x1b\[([0-?]*)[ -/]*([@-~])|\x1bO([ -~])|\x1b([\s\S])|([\s\S])/gu

/** Final letters of the arrow, Home, and End keys. */
const UP = 'A'
const MOVES = 'CDHF'

/** Control characters that change nothing in the prompt: Ctrl+D, L, O, T, and Esc by itself. */
const HARMLESS = '\x04\x0c\x0f\x14\x1b'
/** Ones that can put text in an empty prompt: Ctrl+G, Tab, Ctrl+P, R, S, V, X, Y, and Ctrl+_. */
const UNSEEN = '\x07\t\x10\x12\x13\x16\x18\x19\x1f'
/** A command, file, or skill being typed, which Tab completes. */
const COMPLETES = /^\/\S*$|(?:^|\s)[@$]\S*$/

const withoutLastWord = (s: string): string => s.replace(/\S+\s*$/u, '')
const withoutLastLine = (s: string): string => s.slice(0, s.lastIndexOf('\n') + 1)
const withoutLast = (s: string): string => s.replace(/.$/su, '')

/** What agents don't agree on. */
export interface Keys {
  /** Ctrl+C empties the prompt. It can also stop the turn instead, and leave the text. */
  clears: boolean
  /** Tab sends the prompt, as Enter does. */
  tabSends: boolean
}

/**
 * The draft after the user typed `data`, and whether that sent one. An Enter
 * on an empty prompt sends nothing.
 */
export function typed(
  draft: Draft,
  data: string,
  keys: Keys = { clears: true, tabSends: false }
): { draft: Draft; sent: boolean } {
  let { text, sure } = draft
  let sent = false
  const send = (): void => {
    sent ||= text !== '' || !sure
    text = ''
    sure = true
  }
  /** The cursor may not be at the end any more. */
  const moved = (): void => {
    if (text !== '') sure = false
  }
  for (const m of data.matchAll(TOKEN)) {
    const [, paste, params, csi, ss3, alt, char] = m
    const key = csi ?? ss3
    if (paste !== undefined) text += paste
    else if (key !== undefined) {
      // The terminal's own reports end in other letters, or have parameters no key has.
      if (params?.startsWith('?') || params?.startsWith('<')) continue
      if (key === UP) sure = false
      // Right accepts a suggestion on an empty prompt.
      else if (key === 'C' && text === '') sure = false
      else if (MOVES.includes(key) || key === '~' || key === 'u') moved()
    } else if (alt !== undefined) {
      if (alt === '\r' || alt === '\n') text += '\n'
      else if (alt === '\x7f' || alt === '\b') text = withoutLastWord(text)
      else if ('bfdBFD<>'.includes(alt)) moved()
    } else if (char === '\r') {
      // Claude Code takes a backslash before Enter as a new line.
      if (text.endsWith('\\')) text = `${text.slice(0, -1)}\n`
      else send()
    } else if (char === '\t' && keys.tabSends && !COMPLETES.test(text)) send()
    else if (char === '\x03') {
      if (!keys.clears) continue
      text = ''
      sure = true
    } else if (char === '\x7f' || char === '\b') text = withoutLast(text)
    else if (char === '\x17') text = withoutLastWord(text)
    else if (char === '\x15') text = withoutLastLine(text)
    else if (char === '\n') text += '\n'
    else if (char !== undefined && UNSEEN.includes(char)) sure = false
    else if (char !== undefined && char < ' ') {
      if (!HARMLESS.includes(char)) moved()
    } else text += char ?? ''
  }
  return { draft: { text, sure }, sent }
}
