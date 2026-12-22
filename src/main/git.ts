// The git state of a pane's directory for the Activity panel: branch,
// upstream, changed files, and the latest commits. Runs git without optional
// locks, so it never takes index.lock out from under an agent using git, and
// with core.fsmonitor off, so a repository's config can't name a program for
// Cockpit to run every few seconds just because a pane is in it.
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { GIT_MAX_FILES, type GitCommit, type GitFile, type GitStatus } from '@shared/activity'
import { abbreviateHome } from './paths'

const TIMEOUT_MS = 3000
const KILL_GRACE_MS = 200
const COMMITS = 5

export interface GitRun {
  /** The exit code; -1 when git couldn't run or timed out. */
  code: number
  stdout: string
  stderr: string
}

export interface GitOptions {
  timeoutMs?: number
  maxBuffer?: number
  env?: Record<string, string>
  /** Written to git's stdin, for commands that read a list of paths. */
  input?: string
}

/**
 * Runs git in `cwd` without optional locks and with core.fsmonitor off. Never
 * rejects. Git can't ask for a password here: there's no terminal to ask in.
 * Enforces its own timeout so an unkillable child or a grandchild holding
 * stdout/stderr open can't hang the caller past `timeoutMs`.
 */
export function runGit(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitRun> {
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS
  return new Promise((resolve) => {
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const finish = (result: GitRun): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const child = execFile(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', cwd, ...args],
      {
        maxBuffer: opts.maxBuffer ?? 8 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
          ...opts.env
        }
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0
        finish({ code, stdout, stderr })
      }
    )

    // Git can exit before it has read everything; its exit code says why.
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(opts.input)
    child.once('exit', () => {
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
    })

    const timer = setTimeout(() => {
      finish({ code: -1, stdout: '', stderr: '' })
      child.stdout?.destroy()
      child.stderr?.destroy()
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM')
        } catch {
          // Process already exited.
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // Process already exited.
          }
        }, KILL_GRACE_MS)
        killTimer.unref()
      }
    }, timeoutMs)
  })
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  const r = await runGit(cwd, args)
  return r.code === 0 ? r.stdout : null
}

export interface ParsedStatus {
  branch: string | null
  head: string | null
  upstream: string | null
  ahead: number
  behind: number
  files: GitFile[]
  changed: number
}

/** `git status --porcelain=v2 --branch -z` output. */
export function parseStatus(out: string): ParsedStatus {
  const s: ParsedStatus = {
    branch: null,
    head: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    files: [],
    changed: 0
  }
  const fields = out.split('\0')
  const add = (f: GitFile): void => {
    s.changed++
    if (s.files.length < GIT_MAX_FILES) s.files.push(f)
  }
  // The path is everything after a fixed number of space-separated fields.
  const pathAfter = (rec: string, n: number): string => rec.split(' ').slice(n).join(' ')
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i] ?? ''
    if (rec.startsWith('# ')) {
      const [, key, ...rest] = rec.split(' ')
      const value = rest.join(' ')
      if (key === 'branch.oid') s.head = value === '(initial)' ? null : value.slice(0, 7)
      else if (key === 'branch.head') s.branch = value === '(detached)' ? null : value
      else if (key === 'branch.upstream') s.upstream = value
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value)
        if (m) {
          s.ahead = Number(m[1])
          s.behind = Number(m[2])
        }
      }
    } else if (rec.startsWith('1 ') || rec.startsWith('u ')) {
      const xy = rec.slice(2, 4)
      add({
        path: pathAfter(rec, rec.startsWith('1 ') ? 8 : 10),
        from: null,
        index: xy[0] ?? '.',
        worktree: xy[1] ?? '.'
      })
    } else if (rec.startsWith('2 ')) {
      // Renames and copies: with -z, the original path is the next field.
      const xy = rec.slice(2, 4)
      const from = fields[++i] ?? null
      add({ path: pathAfter(rec, 9), from, index: xy[0] ?? '.', worktree: xy[1] ?? '.' })
    } else if (rec.startsWith('? ')) {
      add({ path: rec.slice(2), from: null, index: '?', worktree: '?' })
    }
  }
  return s
}

/** `git log --format=%h%x1f%ct%x1f%s` output. */
export function parseLog(out: string): GitCommit[] {
  return out
    .split('\n')
    .map((line) => line.split('\x1f'))
    .filter((parts) => parts.length >= 3 && parts[0])
    .map(([hash = '', at = '0', ...subject]) => ({
      hash,
      at: Number(at) * 1000,
      subject: subject.join('\x1f')
    }))
}

/** The top level of the directory's repository, or null when it isn't in one. */
export async function gitRoot(cwd: string): Promise<string | null> {
  return (await git(cwd, ['rev-parse', '--show-toplevel']))?.trim() ?? null
}

/** The directory's repository, or null when it isn't in one (or git isn't installed). */
export async function gitStatus(cwd: string): Promise<GitStatus | null> {
  const [root, status, log] = await Promise.all([
    git(cwd, ['rev-parse', '--show-toplevel']),
    git(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal']),
    git(cwd, ['log', '-n', String(COMMITS), '--format=%h%x1f%ct%x1f%s'])
  ])
  if (root === null || status === null) return null
  return {
    root: abbreviateHome(root.trim()),
    ...parseStatus(status),
    // Fails before the first commit.
    commits: log === null ? [] : parseLog(log)
  }
}

const firstLine = (s: string): string => s.trim().split('\n')[0]?.trim() ?? ''

/** Prunes stale worktree administrative metadata whose checkout folders are gone. */
export function gitWorktreePrune(cwd: string, opts: GitOptions = {}): Promise<GitRun> {
  return runGit(cwd, ['worktree', 'prune'], { timeoutMs: 15_000, ...opts })
}

/** Resolves a git revision to its full object SHA, or null if it doesn't exist. */
export async function gitRevParse(
  cwd: string,
  rev: string,
  opts: GitOptions = {}
): Promise<string | null> {
  const r = await runGit(cwd, ['rev-parse', '--verify', '--quiet', rev], {
    timeoutMs: 15_000,
    ...opts
  })
  const sha = r.code === 0 ? r.stdout.trim() : ''
  return sha || null
}

/** Finds the best common ancestor commit SHA of two refs, or null. */
export async function gitMergeBase(
  cwd: string,
  a: string,
  b: string,
  opts: GitOptions = {}
): Promise<string | null> {
  const r = await runGit(cwd, ['merge-base', a, b], { timeoutMs: 15_000, ...opts })
  const sha = r.code === 0 ? r.stdout.trim() : ''
  return sha || null
}

/** True when `cwd` is a git worktree with no staged, unstaged, or untracked changes. */
export async function gitIsClean(cwd: string, opts: GitOptions = {}): Promise<boolean> {
  const r = await runGit(
    cwd,
    ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'],
    { timeoutMs: 15_000, ...opts }
  )
  return r.code === 0 && parseStatus(r.stdout).changed === 0
}

/** True when a git rebase (merge or apply backend) is currently in progress in `cwd`. */
export async function gitRebaseInProgress(cwd: string, opts: GitOptions = {}): Promise<boolean> {
  for (const name of ['rebase-merge', 'rebase-apply']) {
    const r = await runGit(cwd, ['rev-parse', '--git-path', name], { timeoutMs: 15_000, ...opts })
    if (r.code !== 0 || !r.stdout.trim()) continue
    const full = path.resolve(cwd, r.stdout.trim())
    const present = await fs.access(full).then(
      () => true,
      () => false
    )
    if (present) return true
  }
  return false
}

export interface RebaseOntoOptions {
  /** Target ref to rebase onto (e.g. "origin/main" or "main"). */
  onto: string
  /** Starting base commit SHA whose commits should not be replayed. */
  oldBase: string
  /** Branch expected to be checked out in `cwd` and rebased. */
  branch: string
  /** Optional remote to fetch before rebasing (e.g. "origin"). */
  fetchRemote?: string
  /** Timeout for `git rebase --onto`, in ms (defaults to 60s). */
  timeoutMs?: number
}

export type RebaseOntoResult =
  | { ok: true; newBaseSha: string; headSha: string }
  | {
      ok: false
      reason: 'dirty' | 'in-progress' | 'wrong-branch' | 'conflict' | 'fetch-failed' | 'error'
      error: string
      aborted?: boolean
    }

/**
 * Safely rebases a clean worktree's `branch` onto `onto`, replaying only commits
 * strictly after `oldBase` (`git rebase --onto <onto> <oldBase> <branch>`).
 * Handles squash merges cleanly. If a conflict occurs, immediately runs
 * `git rebase --abort` so the worktree is always left clean.
 */
export async function gitRebaseOnto(
  cwd: string,
  opts: RebaseOntoOptions
): Promise<RebaseOntoResult> {
  if (await gitRebaseInProgress(cwd)) {
    return { ok: false, reason: 'in-progress', error: 'A rebase is already in progress' }
  }

  const headRef = await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    timeoutMs: 15_000
  })
  if (headRef.code !== 0 || headRef.stdout.trim() !== opts.branch) {
    return {
      ok: false,
      reason: 'wrong-branch',
      error: `Worktree is not on branch ${opts.branch}`
    }
  }

  const status = await runGit(
    cwd,
    ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'],
    { timeoutMs: 15_000 }
  )
  if (status.code !== 0) {
    return { ok: false, reason: 'error', error: firstLine(status.stderr) || 'git status failed' }
  }
  if (parseStatus(status.stdout).changed > 0) {
    return { ok: false, reason: 'dirty', error: 'Worktree has uncommitted changes' }
  }

  if (opts.fetchRemote) {
    const fetched = await runGit(cwd, ['fetch', '--quiet', opts.fetchRemote], { timeoutMs: 30_000 })
    if (fetched.code !== 0) {
      return {
        ok: false,
        reason: 'fetch-failed',
        error: firstLine(fetched.stderr) || `git fetch ${opts.fetchRemote} failed`
      }
    }
  }

  const [newBaseSha, oldBaseSha] = await Promise.all([
    gitRevParse(cwd, `${opts.onto}^{commit}`),
    gitRevParse(cwd, `${opts.oldBase}^{commit}`)
  ])
  if (!newBaseSha) {
    return { ok: false, reason: 'error', error: `Target ref ${opts.onto} not found` }
  }
  if (!oldBaseSha) {
    return { ok: false, reason: 'error', error: `Base commit ${opts.oldBase} not found` }
  }

  const res = await runGit(cwd, ['rebase', '--onto', opts.onto, oldBaseSha, opts.branch], {
    timeoutMs: opts.timeoutMs ?? 60_000,
    env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' }
  })
  if (res.code === 0) {
    const headSha = (await gitRevParse(cwd, 'HEAD')) ?? newBaseSha
    return { ok: true, newBaseSha, headSha }
  }

  const inProgress = await gitRebaseInProgress(cwd)
  let aborted = false
  if (inProgress) {
    const abortRes = await runGit(cwd, ['rebase', '--abort'], { timeoutMs: 15_000 })
    aborted = abortRes.code === 0
  }
  const combined = `${res.stdout}\n${res.stderr}`
  const isConflict =
    inProgress || /CONFLICT|could not apply|Resolve all conflicts|merge conflict/i.test(combined)
  const conflictLine = combined
    .split('\n')
    .map((l) => l.trim())
    .find((l) => /^CONFLICT\b|could not apply|error:|fatal:/i.test(l))
  const fallbackErr = firstLine(res.stderr) || firstLine(res.stdout) || 'git rebase failed'
  const detail = conflictLine ?? fallbackErr
  return {
    ok: false,
    reason: isConflict ? 'conflict' : 'error',
    error: detail,
    aborted
  }
}
