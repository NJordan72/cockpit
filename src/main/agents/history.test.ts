import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from 'bun:test'
import {
  agyLastUsed,
  claudeLastUsed,
  claudeProjectDir,
  CODEX_SCAN_TTL_MS,
  codexLastUsed,
  hasAgentSession,
  parseAgyLatest,
  parseCodexCwd,
  setBounded
} from './history'

const T = Date.UTC(2026, 9, 17) / 1000

/** Write a file and set its mtime (seconds). */
function put(file: string, text: string, mtime: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  fs.utimesSync(file, mtime, mtime)
}

const meta = (cwd: string): string =>
  JSON.stringify({
    timestamp: '2026-10-17T12:00:00.000Z',
    type: 'session_meta',
    payload: { id: 'x', cwd, base_instructions: { text: 'y'.repeat(20_000) } }
  }) + '\n{"type":"event_msg"}\n'

describe('claudeProjectDir', () => {
  it('replaces every character but letters and digits', () => {
    expect(claudeProjectDir('/Users/me/dev/cockpit')).toBe('-Users-me-dev-cockpit')
    expect(claudeProjectDir('/Users/me/dev/web/.claude/worktrees/sc_1')).toBe(
      '-Users-me-dev-web--claude-worktrees-sc-1'
    )
  })

  it('resolves symlinks with realpathSync and falls back for missing paths', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-sym-'))
    const real = path.join(tmp, 'real-proj')
    const link = path.join(tmp, 'link-proj')
    fs.mkdirSync(real)
    fs.symlinkSync(real, link)
    expect(claudeProjectDir(link)).toBe(claudeProjectDir(real))
    fs.rmSync(tmp, { recursive: true, force: true })
  })
})

describe('parseCodexCwd', () => {
  it('reads the cwd from a session_meta line cut off partway', () => {
    expect(parseCodexCwd(meta('/Users/me/dev/a "b"').slice(0, 300))).toBe('/Users/me/dev/a "b"')
  })

  it('allows whitespace around the colon in type and cwd fields', () => {
    expect(
      parseCodexCwd('{ "type" : "session_meta", "payload": { "cwd" : "/Users/me/dev/app" } }')
    ).toBe('/Users/me/dev/app')
  })

  it('ignores other first lines and relative paths', () => {
    expect(parseCodexCwd('{"type":"event_msg","payload":{"cwd":"/x"}}')).toBeNull()
    expect(parseCodexCwd(meta('relative'))).toBeNull()
    expect(parseCodexCwd('')).toBeNull()
  })
})

describe('setBounded', () => {
  it('bounds map size with LRU eviction', () => {
    const map = new Map<string, number>()
    setBounded(map, 'a', 1, 2)
    setBounded(map, 'b', 2, 2)
    // Touch 'a' so 'b' becomes the oldest entry.
    setBounded(map, 'a', 1, 2)
    setBounded(map, 'c', 3, 2)
    expect([...map.entries()]).toEqual([
      ['a', 1],
      ['c', 3]
    ])
  })
})

describe('parseAgyLatest', () => {
  it('keeps absolute directories whose ids are plain file names', () => {
    expect(
      parseAgyLatest({
        '/dev/a': 'b4904bc1-79b3-448a-9dac-1d79c8149886',
        relative: 'abc',
        '/dev/b': '../../etc/passwd',
        '/dev/c': 42
      })
    ).toEqual([['/dev/a', 'b4904bc1-79b3-448a-9dac-1d79c8149886']])
    expect(parseAgyLatest(['/dev/a'])).toEqual([])
    expect(parseAgyLatest(null)).toEqual([])
  })
})

describe('usage history', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-history-'))
  })
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('takes the newest Claude transcript per directory', async () => {
    const claude = path.join(root, 'claude')
    const folder = path.join(claude, 'projects', '-dev-a')
    put(path.join(folder, 'one.jsonl'), '{}', T - 100)
    put(path.join(folder, 'two.jsonl'), '{}', T - 10)
    // Other files in the folder (tool results, memory) don't count.
    put(path.join(folder, 'memory', 'notes.md'), 'x', T)
    const used = await claudeLastUsed(['/dev/a', '/dev/b'], claude)
    expect([...used]).toEqual([['/dev/a', (T - 10) * 1000]])
  })

  it('maps recent Codex sessions to their directories', async () => {
    const codex = path.join(root, 'codex')
    const day = (d: string): string => path.join(codex, 'sessions', '2026', '10', d)
    put(path.join(day('16'), 'rollout-2026-10-16T09-00-00-a.jsonl'), meta('/dev/a'), T - 500)
    put(path.join(day('17'), 'rollout-2026-10-17T08-00-00-b.jsonl'), meta('/dev/a'), T - 50)
    put(path.join(day('17'), 'rollout-2026-10-17T09-00-00-c.jsonl'), meta('/dev/b'), T - 5)
    put(path.join(day('17'), 'rollout-2026-10-17T10-00-00-d.jsonl'), '', T)
    put(path.join(day('17'), 'notes.txt'), meta('/dev/c'), T)

    const used = await codexLastUsed(codex)
    expect(Object.fromEntries(used)).toEqual({
      '/dev/a': (T - 50) * 1000,
      '/dev/b': (T - 5) * 1000
    })

    // Only the newest files are read.
    const newest = await codexLastUsed(codex, 2)
    expect(Object.fromEntries(newest)).toEqual({ '/dev/b': (T - 5) * 1000 })
  })

  it("takes each directory's latest agy conversation, counting its write-ahead log", async () => {
    const agy = path.join(root, 'agy')
    const conversations = path.join(agy, 'conversations')
    put(
      path.join(agy, 'cache', 'last_conversations.json'),
      JSON.stringify({ '/dev/a': 'conv-a', '/dev/b': 'conv-b', '/dev/c': 'conv-gone' }),
      T
    )
    put(path.join(conversations, 'conv-a.db'), '', T - 100)
    put(path.join(conversations, 'conv-b.db'), '', T - 300)
    put(path.join(conversations, 'conv-b.db-wal'), '', T - 30)
    // Older conversations in a directory don't matter; the cache names the latest.
    put(path.join(conversations, 'conv-old.db'), '', T)

    expect(Object.fromEntries(await agyLastUsed(agy))).toEqual({
      '/dev/a': (T - 100) * 1000,
      '/dev/b': (T - 30) * 1000
    })
  })

  it('finds nothing when the agents have no files', async () => {
    expect((await claudeLastUsed(['/dev/a'], path.join(root, 'none'))).size).toBe(0)
    expect((await codexLastUsed(path.join(root, 'none'))).size).toBe(0)
    expect((await agyLastUsed(path.join(root, 'none'))).size).toBe(0)
  })

  it('checks whether each agent has a resumable session on disk', async () => {
    const homes = {
      claude: path.join(root, 'claude'),
      codex: path.join(root, 'codex'),
      agy: path.join(root, 'agy')
    }
    put(path.join(homes.claude, 'projects', '-dev-a', 'sess-1.jsonl'), '{}', T)
    put(
      path.join(homes.codex, 'sessions', '2026', '10', '17', 'rollout-2026-10-17T09-00-00-a.jsonl'),
      meta('/dev/a'),
      T
    )
    put(
      path.join(homes.agy, 'cache', 'last_conversations.json'),
      JSON.stringify({ '/dev/a': 'conv-a' }),
      T
    )
    put(path.join(homes.agy, 'conversations', 'conv-a.db'), '', T)

    expect(await hasAgentSession('claude', '/dev/a', homes, 'sess-1')).toBe(true)
    expect(await hasAgentSession('claude', '/dev/a', homes, 'missing')).toBe(false)
    expect(await hasAgentSession('claude', '/dev/a', homes, '../escape')).toBe(false)
    expect(await hasAgentSession('claude', '/dev/a', homes)).toBe(true)
    expect(await hasAgentSession('claude', '/dev/b', homes)).toBe(false)
    expect(await hasAgentSession('codex', '/dev/a', homes)).toBe(true)
    expect(await hasAgentSession('codex', '/dev/b', homes)).toBe(false)
    expect(await hasAgentSession('agy', '/dev/a', homes)).toBe(true)
    expect(await hasAgentSession('agy', '/dev/b', homes)).toBe(false)
    // A session named by its id is looked for by that, not by what else ran there.
    expect(await hasAgentSession('codex', '/dev/a', homes, 'a')).toBe(true)
    expect(await hasAgentSession('codex', '/dev/a', homes, 'missing')).toBe(false)
    expect(await hasAgentSession('agy', '/dev/b', homes, 'conv-a')).toBe(true)
    expect(await hasAgentSession('agy', '/dev/a', homes, 'missing')).toBe(false)
    expect(await hasAgentSession('agy', '/dev/a', homes, '../escape')).toBe(false)
  })

  it('finds Claude sessions through a symlinked working directory', async () => {
    const homes = {
      claude: path.join(root, 'claude'),
      codex: path.join(root, 'codex'),
      agy: path.join(root, 'agy')
    }
    const real = path.join(root, 'real-repo')
    const link = path.join(root, 'link-repo')
    fs.mkdirSync(real)
    fs.symlinkSync(real, link)
    put(path.join(homes.claude, 'projects', claudeProjectDir(real), 'sess-1.jsonl'), '{}', T)

    expect(await hasAgentSession('claude', link, homes)).toBe(true)
    expect(await hasAgentSession('claude', link, homes, 'sess-1')).toBe(true)
    expect((await claudeLastUsed([link], homes.claude)).get(link)).toBe(T * 1000)
  })

  it('batches and caches codexLastUsed across concurrent and rapid hasAgentSession checks', async () => {
    const homes = {
      claude: path.join(root, 'claude'),
      codex: path.join(root, 'codex'),
      agy: path.join(root, 'agy')
    }
    const day = path.join(homes.codex, 'sessions', '2026', '10', '17')
    put(path.join(day, 'rollout-2026-10-17T09-00-00-a.jsonl'), meta('/dev/a'), T)

    const readdirSpy = vi.spyOn(fsPromises, 'readdir')
    try {
      const now = 10_000_000
      setSystemTime(now)
      const [a, b, c] = await Promise.all([
        hasAgentSession('codex', '/dev/a', homes),
        hasAgentSession('codex', '/dev/b', homes),
        hasAgentSession('codex', '/dev/c', homes)
      ])
      expect([a, b, c]).toEqual([true, false, false])
      const callsAfterFirst = readdirSpy.mock.calls.length
      expect(callsAfterFirst).toBeGreaterThan(0)

      // Sequential call within TTL reuses the cached scan without touching disk again.
      expect(await hasAgentSession('codex', '/dev/a', homes)).toBe(true)
      expect(readdirSpy.mock.calls.length).toBe(callsAfterFirst)

      // After TTL expires, a new session written to disk is discovered.
      put(path.join(day, 'rollout-2026-10-17T10-00-00-b.jsonl'), meta('/dev/b'), T + 10)
      setSystemTime(now + CODEX_SCAN_TTL_MS + 10)
      expect(await hasAgentSession('codex', '/dev/b', homes)).toBe(true)
      expect(readdirSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst)
    } finally {
      readdirSpy.mockRestore()
      setSystemTime()
    }
  })
})
