import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mergedAndClean, type RepoTaskSettings, type TaskInfo } from '@shared/tasks'
import {
  defaultBranch,
  detectRepoSetup,
  parseTaskPr,
  parseWorktrees,
  TaskStore,
  withSetup
} from './tasks'

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    'git',
    ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-C', cwd, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim()

const commit = (cwd: string, file: string, text: string, message = file): void => {
  fs.writeFileSync(path.join(cwd, file), text)
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-qm', message)
}

let tmp: string
/** A bare repository playing GitHub. */
let origin: string
/** The user's clone of it. */
let repo: string
let settings: Record<string, RepoTaskSettings>
let changes: TaskInfo[][]

const store = (gh?: ConstructorParameters<typeof TaskStore>[0]['gh']): TaskStore =>
  new TaskStore({
    dir: path.join(tmp, 'worktrees'),
    settings: (r) => settings[r],
    onChange: (t) => changes.push(t),
    gh: gh ?? (() => Promise.resolve({ out: '[]' }))
  })

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-tasks-')))
  origin = path.join(tmp, 'origin.git')
  repo = path.join(tmp, 'dev', 'app')
  const seed = path.join(tmp, 'seed')
  fs.mkdirSync(seed)
  git(seed, 'init', '-q', '-b', 'main')
  commit(seed, 'a.txt', 'a\n')
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin)
  git(seed, 'push', '-q', origin, 'main')
  git(tmp, 'clone', '-q', origin, repo)
  settings = {}
  changes = []
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('parseWorktrees', () => {
  it('reads the main checkout first, then branches, detached and bare entries', () => {
    const out = [
      'worktree /r',
      'HEAD aaa',
      'branch refs/heads/main',
      '',
      'worktree /w/x',
      'HEAD bbb',
      'detached',
      '',
      'worktree /b',
      'bare',
      ''
    ].join('\0')
    expect(parseWorktrees(out)).toEqual([
      { path: '/r', head: 'aaa', branch: 'main', bare: false },
      { path: '/w/x', head: 'bbb', branch: null, bare: false },
      { path: '/b', head: null, branch: null, bare: true }
    ])
  })
})

describe('parseTaskPr', () => {
  it('reads state, draft, checks, review, and head', () => {
    expect(
      parseTaskPr({
        number: 7,
        title: 't',
        url: 'https://github.com/o/r/pull/7',
        state: 'MERGED',
        isDraft: false,
        reviewDecision: 'APPROVED',
        statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
        headRefOid: 'abc',
        baseRefName: 'main'
      })
    ).toEqual({
      number: 7,
      title: 't',
      url: 'https://github.com/o/r/pull/7',
      state: 'merged',
      draft: false,
      checks: 'passing',
      review: 'approved',
      head: 'abc',
      base: 'main'
    })
    expect(parseTaskPr({ title: 'no number' })).toBeNull()
    expect(parseTaskPr([])).toBeNull()
    expect(parseTaskPr([{ number: 1, state: 'OPEN', isDraft: true }])).toMatchObject({
      number: 1,
      state: 'open',
      draft: true
    })
  })
})

describe('withSetup', () => {
  it('runs the setup, says when it fails, and then runs the command anyway', () => {
    const out = execFileSync('/bin/sh', ['-c', withSetup(`echo "it's set"; false`, 'echo next')], {
      encoding: 'utf8'
    })
    expect(out).toContain(`[cockpit] setting up: echo "it's set"; false`)
    expect(out).toContain("it's set")
    expect(out).toContain('setup exited with 1')
    expect(out.trim().endsWith('next')).toBe(true)
  })
})

describe('TaskStore', () => {
  it('starts a new branch at the remote default branch, fetched first, with no upstream', async () => {
    // Someone pushed after the clone, so the local main is behind.
    const other = path.join(tmp, 'other')
    git(tmp, 'clone', '-q', origin, other)
    commit(other, 'b.txt', 'b\n')
    git(other, 'push', '-q', 'origin', 'main')
    const remoteHead = git(other, 'rev-parse', 'HEAD')

    const tasks = store()
    const made = await tasks.create({
      repo: path.join(repo, 'sub-folder-that-is-ignored', '..'),
      branch: 'feat/x'
    })
    expect(made).toEqual({
      ok: true,
      path: path.join(tmp, 'worktrees', 'app', 'feat-x'),
      existing: false
    })
    const wt = path.join(tmp, 'worktrees', 'app', 'feat-x')
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(remoteHead)
    expect(git(wt, 'branch', '--show-current')).toBe('feat/x')
    expect(() => git(wt, 'rev-parse', '--abbrev-ref', '@{u}')).toThrow()
    expect(tasks.list()).toMatchObject([
      { path: wt, repo, branch: 'feat/x', head: remoteHead, changed: 0, unpushed: 0, pr: null }
    ])
    expect(changes.length).toBeGreaterThan(0)
    expect(tasks.repoOf(path.join(wt, 'src'))).toBe(repo)
    expect(tasks.repoOf(repo)).toBeNull()
  })

  it('opens the worktree a branch has, and refuses the main checkout, bad names, and non-repos', async () => {
    const tasks = store()
    const first = await tasks.create({ repo, branch: 'feat/x' })
    expect(first.ok).toBe(true)
    // From inside the task's own worktree, too.
    const wt = first.ok ? first.path : ''
    expect(await tasks.create({ repo: wt, branch: 'feat/x' })).toEqual({
      ok: true,
      path: wt,
      existing: true
    })
    expect(await tasks.create({ repo, branch: 'main' })).toEqual({
      ok: false,
      error: `main is checked out in ${repo} already`
    })
    for (const bad of ['two words', '-x', 'a..b', '']) {
      const r = await tasks.create({ repo, branch: bad })
      expect(r.ok).toBe(false)
    }
    const plain = path.join(tmp, 'plain')
    fs.mkdirSync(plain)
    expect(await tasks.create({ repo: plain, branch: 'x' })).toEqual({
      ok: false,
      error: `${plain} isn't in a git repository`
    })
    expect(tasks.list()).toHaveLength(1)
  })

  it('checks out a local branch as it is, and tracks one only on the remote', async () => {
    git(repo, 'branch', 'local-only')
    const other = path.join(tmp, 'other')
    git(tmp, 'clone', '-q', origin, other)
    git(other, 'switch', '-qc', 'theirs')
    commit(other, 'c.txt', 'c\n')
    git(other, 'push', '-q', 'origin', 'theirs')

    const tasks = store()
    const local = await tasks.create({ repo, branch: 'local-only' })
    const theirs = await tasks.create({ repo, branch: 'theirs' })
    if (!local.ok || !theirs.ok) throw new Error('not made')
    expect(git(local.path, 'branch', '--show-current')).toBe('local-only')
    expect(git(theirs.path, 'rev-parse', '--abbrev-ref', '@{u}')).toBe('origin/theirs')
    expect(fs.existsSync(path.join(theirs.path, 'c.txt'))).toBe(true)
  })

  it('starts a new branch from a base branch, on the remote or else local', async () => {
    const other = path.join(tmp, 'other')
    git(tmp, 'clone', '-q', origin, other)
    git(other, 'switch', '-qc', 'feat/a')
    commit(other, 'a2.txt', 'a2\n')
    git(other, 'push', '-q', 'origin', 'feat/a')
    git(repo, 'switch', '-qc', 'mine')
    commit(repo, 'm.txt', 'm\n')
    git(repo, 'switch', '-q', 'main')

    const tasks = store()
    const onRemote = await tasks.create({ repo, branch: 'feat/b', base: 'feat/a' })
    const onLocal = await tasks.create({ repo, branch: 'feat/c', base: 'mine' })
    if (!onRemote.ok || !onLocal.ok) throw new Error('not made')
    expect(git(onRemote.path, 'rev-parse', 'HEAD')).toBe(git(other, 'rev-parse', 'HEAD'))
    expect(git(onLocal.path, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'mine'))
    // No upstream, so the first push makes the branch's own.
    expect(() => git(onRemote.path, 'rev-parse', '--abbrev-ref', '@{u}')).toThrow()
  })

  it('refuses a base branch that is nowhere, and ignores one for a branch that exists', async () => {
    git(repo, 'branch', 'kept')
    const tasks = store()
    expect(await tasks.create({ repo, branch: 'feat/d', base: 'nope' })).toEqual({
      ok: false,
      error: "There's no branch nope to start feat/d from"
    })
    expect(fs.existsSync(path.join(tmp, 'worktrees', 'app'))).toBe(false)
    expect(await tasks.create({ repo, branch: 'feat/d', base: '-x' })).toMatchObject({ ok: false })
    const kept = await tasks.create({ repo, branch: 'kept', base: 'nope' })
    if (!kept.ok) throw new Error(kept.error)
    expect(git(kept.path, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'main'))
  })

  it("names the branch new tasks start from, from the remote's default branch", async () => {
    expect(await defaultBranch(repo)).toBe('main')
    expect(await defaultBranch(path.join(tmp, 'nowhere'))).toBeNull()
  })

  it('gives a branch a free folder when another took its name', async () => {
    const tasks = store()
    const a = await tasks.create({ repo, branch: 'a/b' })
    const b = await tasks.create({ repo, branch: 'a-b' })
    expect(a.ok && a.path).toBe(path.join(tmp, 'worktrees', 'app', 'a-b'))
    expect(b.ok && b.path).toBe(path.join(tmp, 'worktrees', 'app', 'a-b-2'))
  })

  it('copies the files config.json lists, and keeps the setup for the first terminal', async () => {
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n')
    fs.mkdirSync(path.join(repo, 'conf'))
    fs.writeFileSync(path.join(repo, 'conf', 'local.json'), '{}\n')
    settings[repo] = { setup: 'bun install', copy: ['.env', 'conf', 'missing.txt'] }
    const tasks = store()
    const made = await tasks.create({ repo, branch: 'x' })
    if (!made.ok) throw new Error(made.error)
    expect(fs.readFileSync(path.join(made.path, '.env'), 'utf8')).toBe('SECRET=1\n')
    expect(fs.existsSync(path.join(made.path, 'conf', 'local.json'))).toBe(true)
    expect(fs.existsSync(path.join(made.path, 'missing.txt'))).toBe(false)
    expect(tasks.takeSetup(made.path)).toBe('bun install')
    expect(tasks.takeSetup(made.path)).toBeNull()
  })

  it('counts changes and unpushed commits, and removes worktrees', async () => {
    const tasks = store()
    const made = await tasks.create({ repo, branch: 'work' })
    if (!made.ok) throw new Error(made.error)
    commit(made.path, 'mine.txt', 'mine\n')
    fs.writeFileSync(path.join(made.path, 'loose.txt'), 'loose\n')
    // Ignored files don't stop a removal.
    fs.writeFileSync(path.join(made.path, '.gitignore'), 'node_modules/\n')
    fs.mkdirSync(path.join(made.path, 'node_modules'))
    await tasks.refresh()
    expect(tasks.list()).toMatchObject([{ branch: 'work', changed: 2, unpushed: 1 }])

    const refused = await tasks.remove(made.path, { force: false, deleteBranch: false })
    expect(refused.ok).toBe(false)
    expect(fs.existsSync(made.path)).toBe(true)
    expect(await tasks.remove(made.path, { force: true, deleteBranch: false })).toEqual({
      ok: true
    })
    expect(fs.existsSync(made.path)).toBe(false)
    // Its repository's folder goes with its last task.
    expect(fs.existsSync(path.join(tmp, 'worktrees', 'app'))).toBe(false)
    expect(git(repo, 'branch', '--list', 'work')).toContain('work')
    expect(tasks.list()).toEqual([])

    const again = await tasks.create({ repo, branch: 'gone' })
    if (!again.ok) throw new Error(again.error)
    expect(await tasks.remove(again.path, { force: false, deleteBranch: true })).toEqual({
      ok: true
    })
    expect(git(repo, 'branch', '--list', 'gone')).toBe('')
    expect(await tasks.remove(again.path, { force: false, deleteBranch: true })).toEqual({
      ok: false,
      error: 'That task is gone'
    })
  })

  it('asks gh about the pull request, and sees work newer than a merged one', async () => {
    let answer: { out: string } | { error: string } = { out: '[]' }
    const asked: string[][] = []
    const tasks = store((_cwd, args) => {
      asked.push(args)
      return Promise.resolve(answer)
    })
    const made = await tasks.create({ repo, branch: 'feat/y' })
    if (!made.ok) throw new Error(made.error)
    commit(made.path, 'y.txt', 'y\n')
    const head = git(made.path, 'rev-parse', 'HEAD')
    await tasks.refresh(true)
    expect(tasks.list()).toMatchObject([{ pr: null, prError: null }])
    answer = {
      out: JSON.stringify([{ number: 3, title: 'Y', url: 'u', state: 'MERGED', headRefOid: head }])
    }
    await tasks.refresh(true)
    expect(asked.at(-1)?.slice(0, 7)).toEqual([
      'pr',
      'list',
      '--head',
      'feat/y',
      '--state',
      'all',
      '--limit'
    ])
    const [merged] = tasks.list()
    expect(merged).toMatchObject({ pr: { number: 3, state: 'merged' }, inPr: true, unpushed: 1 })
    if (merged) expect(mergedAndClean(merged)).toBe(true)

    // A merged pull request isn't asked about again unless forced.
    const count = asked.length
    await tasks.refresh()
    expect(asked.length).toBe(count)

    commit(made.path, 'later.txt', 'later\n')
    answer = { error: 'could not connect' }
    await tasks.refresh(true)
    const [later] = tasks.list()
    // What gh said before stays when it can't be reached.
    expect(later).toMatchObject({ pr: { number: 3 }, prError: 'could not connect', inPr: false })
    if (later) expect(mergedAndClean(later)).toBe(false)
  })

  it('survives a worktree disappearing mid-scan when fs.stat(dir) fails', async () => {
    const tasks = store()
    const a = await tasks.create({ repo, branch: 'feat/vanish' })
    const b = await tasks.create({ repo, branch: 'feat/stay' })
    if (!a.ok || !b.ok) throw new Error('not made')

    const realStat = fsp.stat.bind(fsp)
    const statSpy = spyOn(fsp, 'stat').mockImplementation(((
      p: Parameters<typeof fsp.stat>[0],
      opts?: Parameters<typeof fsp.stat>[1]
    ) => {
      if (String(p) === a.path) {
        const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return Promise.reject(err)
      }
      return realStat(p, opts)
    }) as typeof fsp.stat)
    try {
      const list = await tasks.refresh()
      expect(list.map((t) => t.branch)).toEqual(['feat/stay'])
    } finally {
      statSpy.mockRestore()
    }
  })

  it('keeps PR lookup results when a concurrent scan replaces task entries', async () => {
    let releaseGh = (): void => undefined
    let ghStarted = (): void => undefined
    const ghInFlight = new Promise<void>((r) => (ghStarted = r))
    const ghGate = new Promise<void>((r) => (releaseGh = r))
    let head = ''

    const tasks = store(async (_cwd, args) => {
      if (args.includes('feat/race')) {
        ghStarted()
        await ghGate
        return {
          out: JSON.stringify([
            {
              number: 11,
              title: 'Race PR',
              url: 'https://github.com/o/r/pull/11',
              state: 'OPEN',
              headRefOid: head
            }
          ])
        }
      }
      return { out: '[]' }
    })

    const first = await tasks.create({ repo, branch: 'feat/race' })
    if (!first.ok) throw new Error(first.error)
    commit(first.path, 'race.txt', 'race\n')
    head = git(first.path, 'rev-parse', 'HEAD')

    const refreshing = tasks.refresh(true)
    await ghInFlight

    // Trigger a concurrent scan (via create) while gh lookup for feat/race is in flight,
    // replacing all TaskInfo object references in this.tasks.
    const second = await tasks.create({ repo, branch: 'feat/other' })
    if (!second.ok) throw new Error(second.error)

    releaseGh()
    await refreshing

    const raced = tasks.list().find((t) => t.branch === 'feat/race')
    expect(raced).toMatchObject({
      branch: 'feat/race',
      pr: { number: 11, title: 'Race PR', state: 'open' },
      prError: null,
      inPr: true
    })
    expect(tasks.list().some((t) => t.branch === 'feat/other')).toBe(true)
  })
})

describe('detectRepoSetup', () => {
  it('returns null outside a git repo or when nothing is detected', async () => {
    const plain = path.join(tmp, 'plain')
    fs.mkdirSync(plain)
    fs.writeFileSync(path.join(plain, '.env'), 'A=1\n')
    expect(await detectRepoSetup(plain)).toBeNull()
    expect(await detectRepoSetup(repo)).toBeNull()
  })

  it('detects untracked .env* files (including gitignored) and skips tracked ones', async () => {
    commit(repo, '.gitignore', '.env\n.env.local\n')
    commit(repo, '.env.example', 'KEY=\n')
    fs.writeFileSync(path.join(repo, '.env'), 'KEY=secret\n')
    fs.writeFileSync(path.join(repo, '.env.local'), 'LOCAL=1\n')
    fs.writeFileSync(path.join(repo, '.env.development'), 'DEV=1\n')

    expect(await detectRepoSetup(repo)).toEqual({
      repo,
      copy: ['.env', '.env.development', '.env.local']
    })
  })

  it('detects lockfiles and maps them to install commands', async () => {
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{}\n')
    expect(await detectRepoSetup(repo)).toEqual({ repo, copy: [], setup: 'npm install' })

    fs.writeFileSync(path.join(repo, 'yarn.lock'), '')
    expect(await detectRepoSetup(repo)).toEqual({ repo, copy: [], setup: 'yarn install' })

    fs.writeFileSync(path.join(repo, 'pnpm-lock.yaml'), '')
    expect(await detectRepoSetup(repo)).toEqual({ repo, copy: [], setup: 'pnpm install' })

    fs.writeFileSync(path.join(repo, 'bun.lock'), '')
    fs.writeFileSync(path.join(repo, '.env'), 'X=1\n')
    expect(await detectRepoSetup(repo)).toEqual({
      repo,
      copy: ['.env'],
      setup: 'bun install'
    })
  })

  it('resolves the main checkout when called from a subdirectory', async () => {
    const sub = path.join(repo, 'packages', 'web')
    fs.mkdirSync(sub, { recursive: true })
    fs.writeFileSync(path.join(repo, 'bun.lock'), '')
    expect(await detectRepoSetup(sub)).toEqual({
      repo,
      copy: [],
      setup: 'bun install'
    })
  })

  it('does not suggest tracked .env files when git ls-files fails', async () => {
    commit(repo, '.env.example', 'KEY=\n')
    fs.writeFileSync(path.join(repo, '.env'), 'KEY=secret\n')
    const failGit = () => Promise.resolve({ code: 128, stdout: '', stderr: 'fatal' })

    // Without a lockfile, nothing should be suggested if git ls-files fails.
    expect(await detectRepoSetup(repo, failGit)).toBeNull()

    // With a lockfile, keep the setup command but leave copy empty.
    fs.writeFileSync(path.join(repo, 'bun.lock'), '')
    expect(await detectRepoSetup(repo, failGit)).toEqual({
      repo,
      copy: [],
      setup: 'bun install'
    })
  })
})
