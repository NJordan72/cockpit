import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { DEFAULT_PRESETS } from '@shared/config'
import { claudeProjectDir } from './agents/history'
import {
  activeProcessCwds,
  foldTaskDirs,
  listDirs,
  normalizeAbsolutePath,
  parseLsofCwds,
  parseLsofError,
  processCwdsSync,
  processCwdSync,
  resolveCwd
} from './dirs'

const T = Date.UTC(2026, 9, 17)

describe('listDirs', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-dirs-'))
  })
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  const touch = (p: string, ms: number): void => {
    fs.utimesSync(p, ms / 1000, ms / 1000)
  }

  it('sorts by the latest use from Cockpit, Claude Code, Codex, or agy, then by mtime', async () => {
    const dev = path.join(root, 'dev')
    const at = (name: string): string => path.join(dev, name)
    for (const name of ['a', 'b', 'c', 'd', 'old', 'older'])
      fs.mkdirSync(at(name), { recursive: true })
    fs.mkdirSync(path.join(root, 'elsewhere'))

    const claude = path.join(root, 'claude')
    const transcript = path.join(claude, 'projects', claudeProjectDir(at('b')), 's.jsonl')
    fs.mkdirSync(path.dirname(transcript), { recursive: true })
    fs.writeFileSync(transcript, '{}')
    touch(transcript, T - 2000)

    const codex = path.join(root, 'codex')
    const rollout = path.join(codex, 'sessions', '2026', '10', '17', 'rollout-2026-10-17-x.jsonl')
    fs.mkdirSync(path.dirname(rollout), { recursive: true })
    fs.writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { cwd: at('c') } }))
    touch(rollout, T - 1000)

    const agy = path.join(root, 'agy')
    const latest = path.join(agy, 'cache', 'last_conversations.json')
    const conversation = path.join(agy, 'conversations', 'conv-d.db')
    fs.mkdirSync(path.dirname(latest), { recursive: true })
    fs.mkdirSync(path.dirname(conversation), { recursive: true })
    fs.writeFileSync(latest, JSON.stringify({ [at('d')]: 'conv-d' }))
    fs.writeFileSync(conversation, '')
    touch(conversation, T - 500)

    touch(at('old'), T - 10_000)
    touch(at('older'), T - 20_000)

    const dirs = await listDirs(
      {
        projectsDir: dev,
        presets: DEFAULT_PRESETS,
        recentDirs: [
          { path: at('a'), presetId: 'shell', at: T - 3000 },
          { path: path.join(root, 'elsewhere'), presetId: 'codex', at: T - 4000 },
          { path: path.join(root, 'gone'), presetId: 'claude', at: T },
          // From before times were kept: counts as never used.
          { path: at('old'), at: 0 }
        ]
      },
      { claude, codex, agy }
    )

    expect(dirs.map((d) => [d.name, d.usedMs && T - d.usedMs, d.usedPresetId])).toEqual([
      ['d', 500, 'agy'],
      ['c', 1000, 'codex'],
      ['b', 2000, 'claude'],
      ['a', 3000, 'shell'],
      ['elsewhere', 4000, 'codex'],
      ['old', 0, null],
      ['older', 0, null]
    ])
  })

  it('leaves the agent out when no preset runs it', async () => {
    const dev = path.join(root, 'dev')
    fs.mkdirSync(path.join(dev, 'a'), { recursive: true })
    const claude = path.join(root, 'claude')
    const transcript = path.join(
      claude,
      'projects',
      claudeProjectDir(path.join(dev, 'a')),
      's.jsonl'
    )
    fs.mkdirSync(path.dirname(transcript), { recursive: true })
    fs.writeFileSync(transcript, '{}')

    const [dir] = await listDirs(
      { projectsDir: dev, presets: [{ id: 'shell', name: 'Shell', cwd: '~' }], recentDirs: [] },
      { claude, codex: path.join(root, 'codex'), agy: path.join(root, 'agy') }
    )
    expect(dir?.usedMs).toBeGreaterThan(0)
    expect(dir?.usedPresetId).toBeNull()
  })
})

describe('foldTaskDirs', () => {
  it("counts a task's use for its repository and leaves worktrees off the list", () => {
    const tasks = {
      repoOf: (d: string) => (d.startsWith('~/.cockpit/worktrees/app/') ? '~/dev/app' : null),
      holds: (d: string) => d.startsWith('~/.cockpit/worktrees/')
    }
    expect(
      foldTaskDirs(
        [
          { path: '~/.cockpit/worktrees/app/feat-x', presetId: 'codex', at: 30 },
          { path: '~/dev/app', presetId: 'claude', at: 10 },
          { path: '~/.cockpit/worktrees/app/feat-y', presetId: 'claude', at: 20 },
          { path: '~/.cockpit/worktrees/gone/old', presetId: 'claude', at: 40 },
          { path: '~/dev/other', at: 5 }
        ],
        tasks
      )
    ).toEqual([
      { path: '~/dev/app', presetId: 'codex', at: 30 },
      { path: '~/dev/other', at: 5 }
    ])
  })
})

describe('resolveCwd', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-resolve-cwd-'))
  })
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('rejects relative paths and falls back to an existing absolute directory or home', async () => {
    expect(normalizeAbsolutePath('.')).toBeNull()
    expect(normalizeAbsolutePath('foo/bar')).toBeNull()
    expect(normalizeAbsolutePath('./src')).toBeNull()
    expect(normalizeAbsolutePath('   ')).toBeNull()

    expect(await resolveCwd('.', root)).toBe(root)
    expect(await resolveCwd('src', root)).toBe(root)
    expect(await resolveCwd('./relative', 'also/relative')).toBe(path.resolve(os.homedir()))
  })

  it('normalizes trailing slashes consistently while preserving root', async () => {
    const sub = path.join(root, 'proj')
    fs.mkdirSync(sub)
    expect(await resolveCwd(`${sub}/`, root)).toBe(sub)
    expect(await resolveCwd(`${sub}///`, root)).toBe(sub)
    expect(await resolveCwd(`${sub}/./`, root)).toBe(sub)
    expect(await resolveCwd('/', root)).toBe('/')
    expect(await resolveCwd('~/', root)).toBe(path.resolve(os.homedir()))
  })

  it('skips files and missing directories in favor of fallback', async () => {
    const file = path.join(root, 'note.txt')
    fs.writeFileSync(file, 'hi')
    expect(await resolveCwd(file, root)).toBe(root)
    expect(await resolveCwd(path.join(root, 'missing'), `${root}/`)).toBe(root)
  })
})

describe('parseLsofCwds and processCwdsSync', () => {
  it('parses batched lsof -Fn output across multiple PIDs and skips non-cwd descriptors', () => {
    const out = [
      'p101',
      'fcwd',
      'n/Users/nick/dev/cockpit',
      'p202',
      'fcwd',
      'n/Users/nick/dev/My App',
      'p303',
      'ftxt',
      'n/bin/zsh',
      'fcwd',
      'n/tmp',
      'p0',
      'fcwd',
      'n/invalid-pid',
      'p404',
      'fcwd',
      'n'
    ].join('\n')
    expect(parseLsofCwds(out)).toEqual(
      new Map([
        [101, '/Users/nick/dev/cockpit'],
        [202, '/Users/nick/dev/My App'],
        [303, '/tmp']
      ])
    )
  })

  it('batches live PIDs in one lsof call and recovers live entries when another PID is dead', () => {
    expect(processCwdsSync([])).toEqual(new Map())
    expect(processCwdsSync([-1, 0, 1.5])).toEqual(new Map())
    const expected = fs.realpathSync(process.cwd())
    const map = processCwdsSync([process.pid, 999_999_999, process.pid])
    const got = map.get(process.pid)
    expect(got).toBeDefined()
    if (got) expect(fs.realpathSync(got)).toBe(expected)
    expect(map.has(999_999_999)).toBe(false)
    const single = processCwdSync(process.pid)
    expect(single).toBeDefined()
    if (single) expect(fs.realpathSync(single)).toBe(expected)
  })

  it('recovers partial lsof output only on clean status 1 exits, never on timeout or signal', () => {
    const stdout = 'p101\nfcwd\nn/Users/nick/dev/app\n'
    expect(parseLsofError({ status: 1, signal: null, stdout })).toEqual(
      new Map([[101, '/Users/nick/dev/app']])
    )
    // Node execFileSync timeout error: status is null, signal is SIGTERM, code is ETIMEDOUT, killed is undefined.
    expect(parseLsofError({ status: null, signal: 'SIGTERM', code: 'ETIMEDOUT', stdout })).toEqual(
      new Map()
    )
    expect(parseLsofError({ status: 1, signal: 'SIGTERM', stdout })).toEqual(new Map())
    expect(parseLsofError({ status: 1, code: 'ETIMEDOUT', stdout })).toEqual(new Map())
    expect(parseLsofError({ status: 1, killed: true, stdout })).toEqual(new Map())
    expect(parseLsofError({ status: 2, signal: null, stdout })).toEqual(new Map())
    expect(parseLsofError(null)).toEqual(new Map())
  })

  it('lists active process cwds including the current process cwd', async () => {
    const cwds = await activeProcessCwds()
    for (const dir of cwds) expect(dir.startsWith('/')).toBe(true)
    const expected = fs.realpathSync(process.cwd())
    const normalized = new Set(
      [...cwds].map((d) => {
        try {
          return fs.realpathSync(d)
        } catch {
          return d
        }
      })
    )
    expect(normalized.has(expected)).toBe(true)
  })
})
