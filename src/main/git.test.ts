import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import {
  gitIsClean,
  gitMergeBase,
  gitRebaseInProgress,
  gitRebaseOnto,
  gitRevParse,
  gitStatus,
  gitWorktreePrune,
  parseLog,
  parseStatus,
  runGit
} from './git'

describe('parseStatus', () => {
  it('reads branch, upstream, and every kind of entry', () => {
    const out = [
      '# branch.oid 42d0e8ab1c1d6f039d1fedb1643dc6d525e5a28a',
      '# branch.head feature/x',
      '# branch.upstream origin/feature/x',
      '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 2e65efe 2e65efe with space.txt',
      '1 A. N... 000000 100644 100644 0000000 1111111 src/new.ts',
      '2 R. N... 100644 100644 100644 63d8dbd 63d8dbd R100 sub/y.txt',
      'sub/x.txt',
      'u UU N... 100644 100644 100644 100644 a b c conflict.ts',
      '? untracked dir/',
      ''
    ].join('\0')
    expect(parseStatus(out)).toEqual({
      branch: 'feature/x',
      head: '42d0e8a',
      upstream: 'origin/feature/x',
      ahead: 2,
      behind: 1,
      changed: 5,
      files: [
        { path: 'with space.txt', from: null, index: '.', worktree: 'M' },
        { path: 'src/new.ts', from: null, index: 'A', worktree: '.' },
        { path: 'sub/y.txt', from: 'sub/x.txt', index: 'R', worktree: '.' },
        { path: 'conflict.ts', from: null, index: 'U', worktree: 'U' },
        { path: 'untracked dir/', from: null, index: '?', worktree: '?' }
      ]
    })
  })

  it('handles a detached HEAD and a repository with no commits', () => {
    expect(parseStatus('# branch.oid abcdef1234\0# branch.head (detached)\0')).toMatchObject({
      branch: null,
      head: 'abcdef1'
    })
    expect(parseStatus('# branch.oid (initial)\0# branch.head main\0')).toMatchObject({
      branch: 'main',
      head: null,
      upstream: null,
      changed: 0
    })
  })
})

describe('parseLog', () => {
  it('reads hash, time, and subject', () => {
    expect(parseLog('abc1234\x1f1700000000\x1ffeat: a\x1fb\n\n')).toEqual([
      { hash: 'abc1234', at: 1_700_000_000_000, subject: 'feat: a\x1fb' }
    ])
  })
})

describe('runGit', () => {
  it('resolves with -1 at timeoutMs even when the child ignores SIGTERM', async () => {
    const start = Date.now()
    const r = await runGit(
      os.tmpdir(),
      ['-c', 'alias.hang=!sh -c \'trap "" TERM; sleep 5\'', 'hang'],
      { timeoutMs: 150 }
    )
    expect(r.code).toBe(-1)
    expect(Date.now() - start).toBeLessThan(1500)
  })

  it('resolves with -1 at timeoutMs when a grandchild keeps stdout open', async () => {
    const start = Date.now()
    const r = await runGit(os.tmpdir(), ['-c', "alias.bg=!sh -c 'sleep 2 &'", 'bg'], {
      timeoutMs: 150
    })
    expect(r.code).toBe(-1)
    expect(Date.now() - start).toBeLessThan(1500)
  })
})

describe('gitStatus', () => {
  // A dozen or more real git processes, which can take longer than bun's
  // default 5 s when CI runs the test files in parallel on a small runner.
  // bun test 1.4.5 sometimes never reports that a process exited, mostly the
  // first ones a test file starts, and runGit then times out (#124).
  it(
    'reads a real repository, and returns null outside one',
    async () => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-git-')))
      try {
        expect(await gitStatus(dir)).toBeNull()
        const run = async (...args: string[]): Promise<void> => {
          const r = await runGit(dir, args)
          expect(r.code).toBe(0)
        }
        await run('init', '-q', '-b', 'main')
        fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n')
        await run('add', '.')
        await run(
          '-c',
          'user.email=t@t',
          '-c',
          'user.name=t',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-qm',
          'first'
        )
        fs.writeFileSync(path.join(dir, 'a.txt'), 'b\n')
        fs.mkdirSync(path.join(dir, 'sub'))
        fs.writeFileSync(path.join(dir, 'sub', 'new.txt'), 'n\n')
        const status = await gitStatus(path.join(dir, 'sub'))
        expect(status).toMatchObject({
          root: dir,
          branch: 'main',
          changed: 2,
          files: [
            { path: 'a.txt', index: '.', worktree: 'M' },
            { path: 'sub/', index: '?', worktree: '?' }
          ]
        })
        expect(status?.commits.map((c) => c.subject)).toEqual(['first'])
        // It mustn't leave a lock behind or take one.
        expect(fs.existsSync(path.join(dir, '.git', 'index.lock'))).toBe(false)

        // Nor run a program the repository's own config names.
        const marker = path.join(dir, 'fsmonitor-ran')
        await run('config', 'core.fsmonitor', `touch '${marker}'; false`)
        expect(await gitStatus(dir)).toMatchObject({ branch: 'main' })
        expect(fs.existsSync(marker)).toBe(false)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    { timeout: 30_000, retry: 2 }
  )
})

describe('gitRebaseOnto', () => {
  const gitSync = (cwd: string, ...args: string[]): string =>
    execFileSync(
      'git',
      [
        '-c',
        'user.email=t@t',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        '-C',
        cwd,
        ...args
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim()

  const commitFile = (cwd: string, file: string, content: string, msg: string): string => {
    fs.writeFileSync(path.join(cwd, file), content)
    gitSync(cwd, 'add', file)
    gitSync(cwd, 'commit', '-qm', msg)
    return gitSync(cwd, 'rev-parse', 'HEAD')
  }

  function setupStackedRepo(): {
    tmp: string
    origin: string
    repo: string
    wtA: string
    wtB: string
    aTip: string
  } {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-rebase-')))
    const origin = path.join(tmp, 'origin.git')
    const seed = path.join(tmp, 'seed')
    const repo = path.join(tmp, 'repo')
    fs.mkdirSync(seed)
    gitSync(seed, 'init', '-q', '-b', 'main')
    commitFile(seed, 'shared.txt', 'base\n', 'initial')
    gitSync(tmp, 'init', '-q', '--bare', '-b', 'main', origin)
    gitSync(seed, 'push', '-q', origin, 'main')
    gitSync(tmp, 'clone', '-q', origin, repo)
    // Configure local repo user identity for rebase committer metadata in sandboxed tests.
    gitSync(repo, 'config', 'user.email', 't@t')
    gitSync(repo, 'config', 'user.name', 't')
    gitSync(repo, 'config', 'commit.gpgsign', 'false')

    const wtA = path.join(tmp, 'wt-a')
    gitSync(repo, 'worktree', 'add', '-q', '-b', 'feat/a', wtA, 'origin/main')
    commitFile(wtA, 'a.txt', 'a1\n', 'feat a part 1')
    const aTip = commitFile(wtA, 'a.txt', 'a1\na2\n', 'feat a part 2')
    gitSync(wtA, 'push', '-q', 'origin', 'feat/a')

    const wtB = path.join(tmp, 'wt-b')
    gitSync(repo, 'worktree', 'add', '-q', '-b', 'feat/b', wtB, 'feat/a')
    commitFile(wtB, 'b.txt', 'b1\n', 'feat b part 1')
    commitFile(wtB, 'b.txt', 'b1\nb2\n', 'feat b part 2')

    return { tmp, origin, repo, wtA, wtB, aTip }
  }

  it('rebases a stacked branch onto a squash-merged default branch without replaying old base commits', async () => {
    const { tmp, origin, wtB, aTip } = setupStackedRepo()
    try {
      // Simulate GitHub squash-merging feat/a into main (plus an extra main commit).
      const squasher = path.join(tmp, 'squasher')
      gitSync(tmp, 'clone', '-q', origin, squasher)
      gitSync(squasher, 'merge', '--squash', 'origin/feat/a')
      gitSync(squasher, 'commit', '-qm', 'feat: a (#1)')
      const squashedMain = commitFile(squasher, 'other.txt', 'from-main\n', 'other main change')
      gitSync(squasher, 'push', '-q', 'origin', 'main')

      expect(await gitRevParse(wtB, 'HEAD')).toBe(gitSync(wtB, 'rev-parse', 'HEAD'))
      expect(await gitMergeBase(wtB, 'HEAD', 'feat/a')).toBe(aTip)

      const res = await gitRebaseOnto(wtB, {
        onto: 'origin/main',
        oldBase: aTip,
        branch: 'feat/b',
        fetchRemote: 'origin'
      })
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.newBaseSha).toBe(squashedMain)
      expect(await gitIsClean(wtB)).toBe(true)
      expect(await gitRebaseInProgress(wtB)).toBe(false)
      // feat/b now sits cleanly on top of squashedMain with only its own 2 commits replayed.
      const subjects = gitSync(wtB, 'log', '--format=%s', `${squashedMain}..HEAD`).split('\n')
      expect(subjects).toEqual(['feat b part 2', 'feat b part 1'])
      expect(fs.readFileSync(path.join(wtB, 'a.txt'), 'utf8')).toBe('a1\na2\n')
      expect(fs.readFileSync(path.join(wtB, 'b.txt'), 'utf8')).toBe('b1\nb2\n')
      expect(fs.readFileSync(path.join(wtB, 'other.txt'), 'utf8')).toBe('from-main\n')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }, 30_000)

  it('aborts immediately on conflict and leaves the worktree clean and uncorrupted', async () => {
    const { tmp, origin, wtB, aTip } = setupStackedRepo()
    try {
      commitFile(wtB, 'shared.txt', 'from-b\n', 'feat b edits shared')
      const headBefore = gitSync(wtB, 'rev-parse', 'HEAD')

      const mainUpdater = path.join(tmp, 'main-updater')
      gitSync(tmp, 'clone', '-q', origin, mainUpdater)
      gitSync(mainUpdater, 'merge', '--squash', 'origin/feat/a')
      gitSync(mainUpdater, 'commit', '-qm', 'feat: a (#1)')
      commitFile(mainUpdater, 'shared.txt', 'from-main-conflict\n', 'main edits shared')
      gitSync(mainUpdater, 'push', '-q', 'origin', 'main')

      const res = await gitRebaseOnto(wtB, {
        onto: 'origin/main',
        oldBase: aTip,
        branch: 'feat/b',
        fetchRemote: 'origin'
      })
      expect(res.ok).toBe(false)
      if (res.ok) return
      expect(res.reason).toBe('conflict')
      expect(res.aborted).toBe(true)
      // Worktree must be completely clean, no rebase in progress, HEAD unchanged.
      expect(await gitRebaseInProgress(wtB)).toBe(false)
      expect(await gitIsClean(wtB)).toBe(true)
      expect(gitSync(wtB, 'rev-parse', 'HEAD')).toBe(headBefore)
      expect(fs.readFileSync(path.join(wtB, 'shared.txt'), 'utf8')).toBe('from-b\n')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }, 30_000)

  it('refuses to rebase a dirty worktree or wrong branch without modifying files', async () => {
    const { tmp, wtB, aTip } = setupStackedRepo()
    try {
      fs.writeFileSync(path.join(wtB, 'untracked.txt'), 'wip\n')
      const dirty = await gitRebaseOnto(wtB, {
        onto: 'origin/main',
        oldBase: aTip,
        branch: 'feat/b'
      })
      expect(dirty).toMatchObject({ ok: false, reason: 'dirty' })
      expect(fs.readFileSync(path.join(wtB, 'untracked.txt'), 'utf8')).toBe('wip\n')

      fs.rmSync(path.join(wtB, 'untracked.txt'))
      const wrong = await gitRebaseOnto(wtB, {
        onto: 'origin/main',
        oldBase: aTip,
        branch: 'feat/other'
      })
      expect(wrong).toMatchObject({ ok: false, reason: 'wrong-branch' })
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('gitWorktreePrune', () => {
  it('prunes stale worktree entries after their directory is removed', async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-prune-')))
    try {
      const repo = path.join(tmp, 'repo')
      const wt = path.join(tmp, 'wt-gone')
      fs.mkdirSync(repo)
      const gitSync = (...args: string[]): string =>
        execFileSync(
          'git',
          [
            '-c',
            'user.email=t@t',
            '-c',
            'user.name=t',
            '-c',
            'commit.gpgsign=false',
            '-C',
            repo,
            ...args
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
        ).trim()
      gitSync('init', '-q', '-b', 'main')
      fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n')
      gitSync('add', '.')
      gitSync('commit', '-qm', 'init')
      gitSync('worktree', 'add', '-q', '-b', 'feat/gone', wt)
      fs.rmSync(wt, { recursive: true, force: true })

      expect(gitSync('worktree', 'list', '--porcelain')).toContain(wt)
      const r = await gitWorktreePrune(repo)
      expect(r.code).toBe(0)
      expect(gitSync('worktree', 'list', '--porcelain')).not.toContain(wt)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
