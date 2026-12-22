// Search over every past conversation with Claude Code, Codex, and
// Antigravity CLI on this machine. Main reads the agents' own files and keeps
// no copy on disk. What a query means and where it matches is worked out
// here, so main's results and the dialog's highlights agree.
import type { AgentKind } from './widgets'

export interface ConversationQuery {
  /** Words that must all appear, in any order; "quoted words" stay together. Empty lists the latest. */
  text: string
  agent: AgentKind | null
  /** Only conversations in these folders (with ~) or below them. */
  dirs: string[] | null
}

export interface ConversationHit {
  /** Names the conversation to main. */
  key: string
  agent: AgentKind
  /** The agent's own id for it, which resumes it. */
  id: string
  title: string
  /** Where it ran, with ~ for home. */
  cwd: string
  /** That folder is gone, so the agent can't pick the conversation up again. */
  gone: boolean
  /** When it was last written to, in ms since the epoch. */
  at: number
  /** The best match and a little around it, or the last prompt when nothing was searched for. */
  snippet: string
  /** Which message the snippet is from. */
  index: number
  /** How many messages match as well as that one. */
  matches: number
  /** The pane it's open in now. */
  paneId: string | null
}

/** Results found since the last update, newest conversation first. */
export interface ConversationUpdate {
  searchId: number
  hits: ConversationHit[]
  /** Conversations looked at, of how many. */
  read: number
  total: number
  done: boolean
}

export interface ConversationMessage {
  role: 'user' | 'assistant'
  text: string
  at: number | null
}

/** Part of a conversation, for the preview. */
export interface ConversationPart {
  key: string
  messages: ConversationMessage[]
  /** Messages before the first one here, and in the whole conversation. */
  offset: number
  total: number
}

const MAX_TERMS = 8
export const MAX_QUERY = 200

/** The words and quoted phrases of a query, without repeats. */
export function queryTerms(text: string): string[] {
  const terms: string[] = []
  // A quote that isn't closed yet runs to the end, as it's being typed.
  for (const m of text.slice(0, MAX_QUERY).matchAll(/"([^"]*)(?:"|$)|(\S+)/g)) {
    const term = (m[1] ?? m[2] ?? '').replace(/\s+/g, ' ').trim()
    if (term && !terms.some((t) => t.toLowerCase() === term.toLowerCase())) terms.push(term)
  }
  return terms.slice(0, MAX_TERMS)
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Matches one term wherever it is, in any case. A phrase's spaces match line breaks too. */
export const termPattern = (term: string): RegExp =>
  new RegExp(escape(term).replace(/ /g, '\\s+'), 'i')

/** Splits text at every place a term matches: odd parts are the matches. */
export function splitMatches(text: string, terms: readonly string[]): string[] {
  if (terms.length === 0) return [text]
  // The longest first, so "test suite" isn't cut short by "test".
  const all = [...terms].sort((a, b) => b.length - a.length)
  return text.split(new RegExp(`(${all.map((t) => termPattern(t).source).join('|')})`, 'gi'))
}

const BEFORE = 50
const LENGTH = 220

/** One line of `text` around the first place a term matches. */
export function snippetOf(text: string, terms: readonly string[]): string {
  const at = Math.min(
    ...terms.map((t) => {
      const i = text.search(termPattern(t))
      return i === -1 ? text.length : i
    }),
    text.length
  )
  const found = at < text.length
  let start = found && at > BEFORE ? at - BEFORE : 0
  // Not from the middle of a word.
  if (start > 0) start += Math.max(0, text.slice(start, at).search(/\s/) + 1)
  const cut = text
    .slice(start, start + LENGTH * 2)
    .replace(/\s+/g, ' ')
    .trim()
  const line = cut.length > LENGTH ? `${cut.slice(0, LENGTH).trimEnd()}…` : cut
  return start > 0 ? `…${line}` : line
}
