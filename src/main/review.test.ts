import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import type { TurnInfo } from '@shared/turns'
import { readReviewDiff, readTurnDiff, readTurnReview } from './review'
import { openRepo, takeSnapshot } from './snapshots'
import type { TurnRange } from './turns'

describe('readReviewDiff', () => {
  it('reads branch commits since merge-base plus uncommitted, untracked, and binary files', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-review-')))
    const remoteDir = path.join(root, 'remote.git')
    const repoDir = path.join(root, 'repo')
    try {
      // Non-repo returns an error.
      const outside = await readReviewDiff(root)
      expect(outside.ok).toBe(false)

      const git = (cwd: string, ...args: string[]): void => {
        execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' })
      }

      fs.mkdirSync(remoteDir)
      fs.mkdirSync(repoDir)
      git(remoteDir, 'init', '--bare', '-q', '-b', 'main')
      git(repoDir, 'init', '-q', '-b', 'main')
      git(repoDir, 'remote', 'add', 'origin', remoteDir)

      fs.writeFileSync(path.join(repoDir, 'a.txt'), 'line 1\nline 2\n')
      git(repoDir, 'add', '.')
      git(repoDir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
      git(repoDir, 'push', '-q', '-u', 'origin', 'main')
      git(repoDir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')

      // Feature branch with a committed change, an unstaged edit, an untracked text file, and an untracked binary.
      git(repoDir, 'checkout', '-qb', 'feat/review-test')
      fs.writeFileSync(path.join(repoDir, 'a.txt'), 'line 1\nline 2 updated\n')
      git(repoDir, 'add', 'a.txt')
      git(repoDir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'update a')

      // Unstaged edit on top of the commit.
      fs.writeFileSync(path.join(repoDir, 'a.txt'), 'line 1\nline 2 updated\nline 3\n')
      // Untracked text file.
      fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'hello\nworld\n')
      // Untracked binary file.
      fs.writeFileSync(path.join(repoDir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x00, 0x47]))

      const res = await readReviewDiff(repoDir)
      expect(res.ok).toBe(true)
      if (!res.ok) return

      expect(res.diff.branch).toBe('feat/review-test')
      expect(res.diff.base).toBe('origin/main')
      expect(res.diff.mergeBase).toBeTruthy()
      expect(res.diff.files.map((f) => [f.path, f.status, f.binary])).toEqual([
        ['a.txt', 'modified', false],
        ['bin.dat', 'untracked', true],
        ['untracked.txt', 'untracked', false]
      ])
      expect(res.diff.files[0]?.added).toBe(2)
      expect(res.diff.files[0]?.removed).toBe(1)
      expect(res.diff.files[2]?.added).toBe(2)
      expect(res.diff.files[2]?.hunks[0]?.lines.map((l) => l.text)).toEqual(['hello', 'world'])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('preserves accented, CJK, and emoji filenames across tracked diffs and untracked files', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-review-utf8-')))
    const repoDir = path.join(root, 'repo')
    try {
      const git = (cwd: string, ...args: string[]): void => {
        execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' })
      }
      fs.mkdirSync(repoDir)
      git(repoDir, 'init', '-q', '-b', 'main')
      // Explicitly enable core.quotePath=true in repo config to verify our override & decoder.
      git(repoDir, 'config', 'core.quotePath', 'true')
      fs.writeFileSync(path.join(repoDir, 'café.ts'), 'export const a = 1\n')
      fs.writeFileSync(path.join(repoDir, '日本語.ts'), 'export const b = 1\n')
      git(repoDir, 'add', '.')
      git(
        repoDir,
        '-c',
        'user.email=t@t',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'init'
      )

      // Modify accented & CJK files, add a staged emoji file, and leave an untracked emoji file.
      fs.writeFileSync(path.join(repoDir, 'café.ts'), 'export const a = 2\n')
      fs.writeFileSync(path.join(repoDir, '日本語.ts'), 'export const b = 2\n')
      fs.writeFileSync(path.join(repoDir, '🚀-launch.ts'), 'export const c = 3\n')
      git(repoDir, 'add', '🚀-launch.ts')
      fs.writeFileSync(path.join(repoDir, '🎉-new.txt'), 'yay\n')

      const res = await readReviewDiff(repoDir)
      expect(res.ok).toBe(true)
      if (!res.ok) return

      const byPath = new Map(res.diff.files.map((f) => [f.path.normalize('NFC'), f.status]))
      expect(byPath.get('café.ts')).toBe('modified')
      expect(byPath.get('日本語.ts')).toBe('modified')
      expect(byPath.get('🚀-launch.ts')).toBe('added')
      expect(byPath.get('🎉-new.txt')).toBe('untracked')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('one turn', () => {
  it('shows only what changed between its snapshots, and lets another agent read the same', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ck-review turn's-")))
    const dir = path.join(root, 'repo')
    const git = (...args: string[]): string =>
      execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
        encoding: 'utf8'
      })
    const put = (name: string, text: string): void => fs.writeFileSync(path.join(dir, name), text)
    try {
      fs.mkdirSync(dir)
      git('init', '-q', '-b', 'main')
      put('a.txt', 'one\n')
      git('add', '.')
      git('commit', '-qm', 'init')
      // From before the turn, so it isn't the turn's.
      put('mine.txt', 'mine\n')

      const repo = await openRepo(dir, path.join(root, 'store'))
      if (!repo) throw new Error('not a repository')
      const from = await takeSnapshot(repo)
      put('a.txt', 'one\ntwo\n')
      put('café.txt', 'new\n')
      // A commit during the turn doesn't hide what it did.
      git('add', 'a.txt')
      git('commit', '-qm', 'two')
      const to = await takeSnapshot(repo)
      if (!from.ok || !to.ok) throw new Error('no snapshots')
      const range: TurnRange = {
        repo,
        from: from.snapshot.tree,
        to: to.snapshot.tree,
        label: 'before the turn'
      }

      const r = await readTurnDiff(range)
      if (!r.ok) throw new Error(r.error)
      expect(r.diff).toMatchObject({
        branch: 'main',
        base: 'before the turn',
        mergeBase: null,
        totalAdded: 2,
        totalRemoved: 0
      })
      expect(r.diff.files.map((f) => [f.path, f.status])).toEqual([
        ['a.txt', 'modified'],
        ['café.txt', 'added']
      ])

      const turn = { name: 'Codex', root: dir, prompt: 'add two' } as TurnInfo
      expect(await readTurnReview(turn, range)).toContain('+two')
      expect(await readTurnReview(turn, { ...range, to: range.from })).toBeNull()

      // A long one goes as a command, which has to work in a shell without Cockpit's settings.
      put('long.txt', 'x\n'.repeat(20_000))
      const last = await takeSnapshot(repo)
      if (!last.ok) throw new Error('no snapshot')
      const prompt = await readTurnReview(turn, { ...range, to: last.snapshot.tree })
      const command = /```sh\n(.*)\n```/.exec(prompt ?? '')?.[1] ?? ''
      const out = execFileSync('sh', ['-c', command], { cwd: root, encoding: 'utf8' })
      expect(out).toContain('+two')
      expect(out).toContain('long.txt')
      // Nothing of this reached the repository.
      expect(git('count-objects', '-v')).toContain('count: 6\n')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})
