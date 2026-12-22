// The conversation search dialog's list: results merged as they arrive, and
// what it takes to open one. Pure, so it can be unit tested.
import type { Preset } from '@shared/config'
import type { ConversationHit, ConversationUpdate } from '@shared/conversations'
import type { AgentKind } from '@shared/widgets'
import { presetAgent } from '../agentSessions'

export type Found = Omit<ConversationUpdate, 'searchId'> & { searchId: number }

export const NOTHING_FOUND: Found = { searchId: 0, hits: [], read: 0, total: 0, done: true }

/** Adds a batch of results. The last search's stay up until the new one has something to say. */
export function mergeFound(prev: Found, u: ConversationUpdate): Found {
  if (u.searchId < prev.searchId) return prev
  if (u.searchId === prev.searchId) return { ...u, hits: [...prev.hits, ...u.hits] }
  // Nothing yet, and more to come: don't blank the list between two keystrokes.
  if (u.hits.length === 0 && !u.done) return prev
  return { ...u }
}

/** The agents to filter by, in the order Tab goes through them. Null is all of them. */
export const AGENT_FILTERS: readonly { agent: AgentKind | null; label: string }[] = [
  { agent: null, label: 'All' },
  { agent: 'claude', label: 'Claude' },
  { agent: 'codex', label: 'Codex' },
  { agent: 'agy', label: 'Antigravity' }
]

export function nextFilter(agent: AgentKind | null, delta: 1 | -1): AgentKind | null {
  const n = AGENT_FILTERS.length
  const i = AGENT_FILTERS.findIndex((f) => f.agent === agent)
  return AGENT_FILTERS[(i + delta + n) % n]?.agent ?? null
}

export const agentLabel = (agent: AgentKind): string =>
  AGENT_FILTERS.find((f) => f.agent === agent)?.label ?? agent

/**
 * The preset to resume with: the one last launched, if it runs that agent
 * here, or else the first that does. Conversations are on this machine, so
 * a preset for another host can't open them.
 */
export function resumePreset(
  presets: readonly Preset[],
  agent: AgentKind,
  lastUsedId: string
): Preset | null {
  const able = presets.filter((p) => !p.host && presetAgent(p.command) === agent)
  return able.find((p) => p.id === lastUsedId) ?? able[0] ?? null
}

/** Why a conversation can't be opened, or null when it can. */
export function openBlocker(hit: ConversationHit, presets: readonly Preset[]): string | null {
  if (hit.paneId) return null
  if (hit.gone) return `${hit.cwd} is gone, so it can't be picked up again`
  if (!resumePreset(presets, hit.agent, '')) return `No preset runs ${agentLabel(hit.agent)} here`
  return null
}

/** The line under the list: how far the search is, or what it found. */
export function progressLabel(f: Found, searching: boolean): string {
  if (!f.done) return `Searching… ${String(f.read)} of ${String(f.total)}`
  if (f.hits.length === 0) return searching ? 'Nothing found' : 'No conversations yet'
  const n = `${String(f.hits.length)} ${f.hits.length === 1 ? 'conversation' : 'conversations'}`
  if (!searching) return `Latest ${n}`
  return f.read < f.total ? `Newest ${n}; add a word to narrow it down` : n
}
