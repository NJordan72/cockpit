import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { keepOne, startComparison, type KeepDeps, type KeepQuestion } from './compare'
import { expandHome } from './paths'
import { TaskStore } from './tasks'

// Each test makes several worktrees, which takes a while on a busy machine.
setDefaultTimeout(30_000)

let base: string
let repo: string
let tasks: TaskStore

const git = (...args: string[]): string =>
  execFileSync(
    'git',
    [
      '-C',
      repo,
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      '-c',
      'commit.gpgsign=false',
      ...args
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  )
const compareBranches = (): string[] =>
  git('for-each-ref', '--format=%(refname:short)', 'refs/heads/compare').split('\n').filter(Boolean)

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-cmp-')))
  repo = path.join(base, 'app')
  fs.mkdirSync(repo)
  git('init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n')
  git('add', '.')
  git('commit', '-qm', 'first')
  tasks = new TaskStore({
    dir: path.join(base, 'worktrees'),
    settings: () => undefined,
    onChange: () => undefined,
    gh: () => Promise.resolve({ error: 'gh is not installed' })
  })
})

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true })
})

describe('startComparison', () => {
  it('gives each agent a worktree of its own, all from the same commit', async () => {
    const r = await startComparison(
      { repo: path.join(repo), name: 'fix-it', presetIds: ['claude', 'codex', 'claude'] },
      tasks
    )
    if (!r.ok) throw new Error(r.error)
    expect(r.contenders.map((c) => [c.presetId, c.branch])).toEqual([
      ['claude', 'compare/fix-it/claude'],
      ['codex', 'compare/fix-it/codex'],
      ['claude', 'compare/fix-it/claude-2']
    ])
    const dirs = r.contenders.map((c) => expandHome(c.path))
    expect(new Set(dirs).size).toBe(3)
    for (const d of dirs) expect(fs.readFileSync(path.join(d, 'a.txt'), 'utf8')).toBe('a\n')
  })

  it("won't pick up where an old comparison left off", async () => {
    git('branch', 'compare/fix-it/codex')
    const req = { repo, name: 'fix-it', presetIds: ['claude', 'codex'] }
    expect(await startComparison(req, tasks)).toMatchObject({ ok: false })
    expect(compareBranches()).toEqual(['compare/fix-it/codex'])
    // Another name that only starts the same is fine.
    expect(await startComparison({ ...req, name: 'fix-it-2' }, tasks)).toMatchObject({ ok: true })
  })

  it('leaves nothing behind when one of them cannot be made', async () => {
    let n = 0
    const r = await startComparison(
      { repo, name: 'fix-it', presetIds: ['claude', 'codex'] },
      {
        create: (req) =>
          ++n === 2 ? Promise.resolve({ ok: false, error: 'disk full' }) : tasks.create(req),
        remove: (p, opts) => tasks.remove(p, opts)
      }
    )
    expect(r).toEqual({ ok: false, error: 'disk full' })
    expect(compareBranches()).toEqual([])
    expect(git('worktree', 'list').trim().split('\n')).toHaveLength(1)
  })

  it("doesn't take over a branch that turns up while it starts, or remove it again", async () => {
    // Someone else's work, on the branch the second agent would get.
    const theirs = await tasks.create({ repo, branch: 'compare/fix-it/codex' })
    if (!theirs.ok) throw new Error(theirs.error)
    fs.writeFileSync(path.join(expandHome(theirs.path), 'work.txt'), 'mine\n')
    // As if it wasn't there yet when the name was checked.
    const late: Pick<TaskStore, 'create' | 'remove'> = {
      create: (req) => tasks.create({ ...req, branch: req.branch.replace('late', 'fix-it') }),
      remove: (p, opts) => tasks.remove(p, opts)
    }
    const r = await startComparison({ repo, name: 'late', presetIds: ['claude', 'codex'] }, late)
    expect(r).toEqual({ ok: false, error: "There's a branch compare/fix-it/codex already" })
    expect(compareBranches()).toEqual(['compare/fix-it/codex'])
    expect(fs.readFileSync(path.join(expandHome(theirs.path), 'work.txt'), 'utf8')).toBe('mine\n')
  })

  it('says what is left over when it cannot clean up after itself', async () => {
    let n = 0
    const r = await startComparison(
      { repo, name: 'fix-it', presetIds: ['claude', 'codex'] },
      {
        create: (req) =>
          ++n === 2 ? Promise.resolve({ ok: false, error: 'disk full' }) : tasks.create(req),
        remove: () => Promise.resolve({ ok: false, error: 'busy' })
      }
    )
    expect(r.ok ? '' : r.error).toMatch(/^disk full\. .*claude.* is left over: busy$/)
  })

  it('refuses what it cannot compare', async () => {
    const two = ['claude', 'codex']
    for (const req of [
      { repo, name: 'x', presetIds: ['claude'] },
      { repo, name: 'x', presetIds: [...two, ...two, 'agy'] },
      { repo, name: '', presetIds: two },
      { repo, name: 'a b', presetIds: two },
      { repo, name: 'a/b', presetIds: two },
      { repo: base, name: 'x', presetIds: two }
    ]) {
      expect(await startComparison(req, tasks)).toMatchObject({ ok: false })
    }
    expect(compareBranches()).toEqual([])
  })
})

describe('keepOne', () => {
  let paths: Record<string, string>
  let asked: KeepQuestion[]
  let closed: string[]

  const file = (agent: string, name: string): string => path.join(paths[agent] ?? '', name)
  /** Keeps Claude's, with answers in order; each may do something first. */
  const keep = (
    answers: (() => boolean)[],
    extra: Partial<KeepDeps> = {}
  ): Promise<string[] | null> =>
    keepOne(shown('claude'), {
      tasks,
      terminals: () => 1,
      ask: (q) => {
        asked.push(q)
        return Promise.resolve(answers.shift()?.() ?? false)
      },
      close: (p) => closed.push(p),
      ...extra
    })
  const shown = (agent: string): string =>
    tasks.list().find((t) => t.branch === `compare/x/${agent}`)?.path ?? ''
  const yes = (): boolean => true

  beforeEach(async () => {
    asked = []
    closed = []
    const r = await startComparison(
      { repo, name: 'x', presetIds: ['claude', 'codex', 'agy'] },
      tasks
    )
    if (!r.ok) throw new Error(r.error)
    paths = Object.fromEntries(r.contenders.map((c) => [c.presetId, expandHome(c.path)]))
  })

  it('discards the others with their branches, after saying exactly what is in them', async () => {
    fs.mkdirSync(file('codex', 'new'))
    for (const n of ['1', '2', '3']) fs.writeFileSync(file('codex', `new/${n}`), n)
    fs.writeFileSync(file('claude', 'kept.txt'), 'kept\n')
    expect(await keep([yes])).toEqual([])
    // Each file in the new folder, not one folder.
    const lost = asked[0]?.others.map((t) => [t.branch, t.changed, t.unpushed]).sort()
    expect(lost).toEqual([
      ['compare/x/agy', 0, 0],
      ['compare/x/codex', 3, 0]
    ])
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ terminals: 2, again: false })
    expect(compareBranches()).toEqual(['compare/x/claude'])
    expect(fs.existsSync(paths.codex ?? '')).toBe(false)
    expect(fs.existsSync(paths.agy ?? '')).toBe(false)
    expect(fs.readFileSync(file('claude', 'kept.txt'), 'utf8')).toBe('kept\n')
  })

  it('does nothing when the answer is no, or nothing is left to discard', async () => {
    expect(await keep([() => false])).toBeNull()
    expect(closed).toEqual([])
    expect(compareBranches()).toHaveLength(3)
    expect(
      await keepOne('~/nowhere', {
        tasks,
        terminals: () => 0,
        ask: () => Promise.resolve(true),
        close: () => undefined
      })
    ).toBeNull()
    expect(await keep([yes])).toEqual([])
    expect(await keep([yes])).toBeNull()
    expect(asked).toHaveLength(2)
  })

  it('asks again when an agent went on working while the question was open', async () => {
    const works = (): boolean => {
      fs.writeFileSync(file('codex', 'late.txt'), 'late\n')
      return true
    }
    expect(await keep([works, () => false])).toBeNull()
    expect(asked.map((q) => [q.again, q.others.reduce((n, t) => n + t.changed, 0)])).toEqual([
      [false, 0],
      [true, 1]
    ])
    expect(fs.readFileSync(file('codex', 'late.txt'), 'utf8')).toBe('late\n')
    // A terminal opened meanwhile would close too, so that's another question.
    asked = []
    let open = 0
    expect(await keep([() => ++open > 0, yes], { terminals: () => open })).toEqual([])
    expect(asked.map((q) => q.terminals)).toEqual([0, 2])
  })

  it('leaves alone what changes after the last answer', async () => {
    const r = await keep([yes], {
      close: (p) => {
        if (p === shown('codex')) fs.writeFileSync(file('codex', 'last.txt'), 'last\n')
      }
    })
    expect(r).toEqual(['compare/x/codex: It changed after you were asked, so it was left alone'])
    expect(fs.readFileSync(file('codex', 'last.txt'), 'utf8')).toBe('last\n')
    expect(compareBranches()).toEqual(['compare/x/claude', 'compare/x/codex'])
  })

  it('leaves alone a worktree that has moved on to another branch', async () => {
    const inCodex = (...args: string[]): string =>
      execFileSync('git', ['-C', paths.codex ?? '', ...args], { encoding: 'utf8', stdio: 'pipe' })
    const branches = (): string[] =>
      git('for-each-ref', '--format=%(refname:short)', 'refs/heads').trim().split('\n')
    expect(
      await keep([
        () => {
          inCodex('switch', '-qc', 'codex-has-it')
          return true
        },
        yes
      ])
    ).toEqual([])
    expect(asked.map((q) => q.others.length)).toEqual([2, 1])
    expect(fs.existsSync(file('codex', 'a.txt'))).toBe(true)
    expect(branches()).toEqual(['codex-has-it', 'compare/x/claude', 'compare/x/codex', 'main'])
  })
})
