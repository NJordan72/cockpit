import { describe, expect, it } from 'bun:test'
import { DEFAULT_PRESETS, type Preset } from '@shared/config'
import type { ConversationHit, ConversationUpdate } from '@shared/conversations'
import {
  mergeFound,
  nextFilter,
  NOTHING_FOUND,
  openBlocker,
  progressLabel,
  resumePreset
} from './model'

const hit = (key: string, extra: Partial<ConversationHit> = {}): ConversationHit => ({
  key,
  agent: 'claude',
  id: key,
  title: key,
  cwd: '~/dev/app',
  gone: false,
  at: 0,
  snippet: '',
  index: 0,
  matches: 1,
  paneId: null,
  ...extra
})
const update = (searchId: number, keys: string[], done = false): ConversationUpdate => ({
  searchId,
  hits: keys.map((k) => hit(k)),
  read: 5,
  total: 10,
  done
})
const keys = (f: { hits: ConversationHit[] }): string[] => f.hits.map((h) => h.key)

describe('mergeFound', () => {
  it('adds batches, and keeps the last results up until the next search has some', () => {
    let f = mergeFound(NOTHING_FOUND, update(1, ['a']))
    f = mergeFound(f, update(1, ['b'], true))
    expect(keys(f)).toEqual(['a', 'b'])
    // A new search with nothing yet doesn't blank the list...
    f = mergeFound(f, update(2, []))
    expect(keys(f)).toEqual(['a', 'b'])
    // ...its first result replaces it, and so does finding nothing at all.
    expect(keys(mergeFound(f, update(2, ['c'])))).toEqual(['c'])
    expect(keys(mergeFound(f, update(2, [], true)))).toEqual([])
    // Late news from an older search is dropped.
    const two = mergeFound(f, update(2, ['c']))
    expect(mergeFound(two, update(1, ['z']))).toBe(two)
  })
})

describe('resumePreset', () => {
  const presets: Preset[] = [
    ...DEFAULT_PRESETS,
    { id: 'opus', name: 'Opus', command: 'claude --model opus', cwd: '~' },
    { id: 'far', name: 'Far', command: 'claude', cwd: '~', host: 'box' }
  ]
  it('prefers the preset last launched, and never one on another host', () => {
    expect(resumePreset(presets, 'claude', 'opus')?.id).toBe('opus')
    expect(resumePreset(presets, 'claude', 'codex')?.id).toBe('claude')
    expect(resumePreset(presets, 'claude', 'far')?.id).toBe('claude')
    expect(resumePreset(presets, 'codex', 'opus')?.id).toBe('codex')
    expect(resumePreset([], 'claude', 'opus')).toBeNull()
  })

  it('says why a conversation cannot be opened, except when it already is', () => {
    expect(openBlocker(hit('a'), presets)).toBeNull()
    expect(openBlocker(hit('a', { gone: true }), presets)).toContain('~/dev/app is gone')
    expect(openBlocker(hit('a', { gone: true, paneId: 'p1' }), presets)).toBeNull()
    expect(openBlocker(hit('a', { agent: 'codex' }), [])).toBe('No preset runs Codex here')
  })
})

describe('filters and progress', () => {
  it('goes around the agents both ways', () => {
    expect(nextFilter(null, 1)).toBe('claude')
    expect(nextFilter('agy', 1)).toBeNull()
    expect(nextFilter(null, -1)).toBe('agy')
  })

  it('says how far it is, and when there is more than it shows', () => {
    const f = { ...update(1, ['a']), read: 5, total: 10 }
    expect(progressLabel(f, true)).toBe('Searching… 5 of 10')
    expect(progressLabel({ ...f, done: true }, true)).toStartWith('Newest 1 conversation;')
    expect(progressLabel({ ...f, done: true, read: 10 }, true)).toBe('1 conversation')
    expect(progressLabel({ ...f, done: true, hits: [] }, true)).toBe('Nothing found')
    expect(progressLabel({ ...f, done: true, hits: [] }, false)).toBe('No conversations yet')
  })
})
