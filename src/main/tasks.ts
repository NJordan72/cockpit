// Tasks: git worktrees Cockpit makes under ~/.cockpit/worktrees/<repo>/, one
// branch each, so agents in the same repository don't share a working tree.
// Every task is read again from git and gh when the list is refreshed. The
// only thing kept in between is a new worktree's setup command, until its
// first terminal starts.
import fs from 'node:fs/promises'
import path from 'node:path'
import type { PrChecks } from '@shared/prs'
import {
  buildCleanupBadges,
  classifyWorktreeOrigin,
  cleanupCandidateId,
  isProtectedBranch,
  isRepoPath,
  NON_COCKPIT_IDLE_MS,
  pathContains,
  sameWork,
  worktreeName,
  type CleanupApplyResult,
  type CleanupCandidate,
  type CleanupItemResult,
  type CleanupListOptions,
  type CleanupReason,
  type CleanupSelection,
  type NewTask,
  type NewTaskResult,
  type RepoSetupSuggestion,
  type RepoTaskSettings,
  type TaskInfo,
  type TaskPr
} from '@shared/tasks'
import { shQuote } from './agents/launch'
import { activeProcessCwds as readActiveProcessCwds } from './dirs'
import { gitRevParse, gitWorktreePrune, parseStatus, runGit, type GitRun } from './git'
import { abbreviateHome, expandHome } from './paths'
import { gh as runGh, review, rollup } from './prs'

export interface Worktree {
  path: string
  head: string | null
  /** Without refs/heads/; null when detached. */
  branch: string | null
  bare: boolean
  /** True when git reports the worktree directory is missing/prunable. */
  prunable?: boolean
}

/** `git worktree list --porcelain -z` output. The main checkout comes first. */
export function parseWorktrees(out: string): Worktree[] {
  const list: Worktree[] = []
  let cur: Worktree | null = null
  for (const field of out.split('\0')) {
    if (field.startsWith('worktree ')) {
      cur = { path: field.slice('worktree '.length), head: null, branch: null, bare: false }
      list.push(cur)
    } else if (cur && field.startsWith('HEAD ')) {
      cur.head = field.slice('HEAD '.length)
    } else if (cur && field.startsWith('branch ')) {
      cur.branch = field.slice('branch '.length).replace(/^refs\/heads\//, '')
    } else if (cur && field === 'bare') {
      cur.bare = true
    } else if (cur && (field === 'prunable' || field.startsWith('prunable '))) {
      cur.prunable = true
    }
  }
  return list
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

export const PR_FIELDS =
  'number,title,url,state,isDraft,reviewDecision,statusCheckRollup,headRefOid,baseRefName'

/**
 * `gh pr list --head <branch> --state all --limit 1 --json <PR_FIELDS>`
 * output: the branch's newest pull request, or null.
 */
export function parseTaskPr(list: unknown): TaskPr | null {
  const json: unknown = Array.isArray(list) ? list[0] : list
  if (!isObj(json) || typeof json.number !== 'number') return null
  const state = str(json.state)
  const checks: PrChecks = rollup(json.statusCheckRollup)
  return {
    number: json.number,
    title: str(json.title),
    url: str(json.url),
    state: state === 'MERGED' ? 'merged' : state === 'CLOSED' ? 'closed' : 'open',
    draft: json.isDraft === true,
    checks,
    review: review(str(json.reviewDecision)),
    head: str(json.headRefOid),
    base: str(json.baseRefName)
  }
}

/**
 * The command for a new worktree's first terminal: the repository's setup
 * command, then what the pane runs, or an interactive login shell. sh runs
 * it, so it reads the same whatever the login shell is, with the PATH that
 * shell set up. A failed setup is reported and the pane carries on.
 */
export function withSetup(setup: string, command: string | undefined): string {
  const script = [
    `printf '\\033[2m[cockpit] setting up: %s\\033[0m\\n' ${shQuote(setup)}`,
    `(\n${setup}\n)`,
    'code=$?',
    `[ "$code" -eq 0 ] || printf '\\033[33m[cockpit] setup exited with %s\\033[0m\\n' "$code"`,
    command ?? 'exec "$SHELL" -l'
  ].join('\n')
  return `/bin/sh -c ${shQuote(script)}`
}

/**
 * git with a longer limit than the Activity panel's. /usr/bin/git is an Xcode
 * shim that can take seconds to start on a cold machine, and a timeout here
 * would hide a task or fail to make one.
 */
const GIT_MS = 15_000

const git = (cwd: string, args: string[], timeoutMs = GIT_MS): Promise<GitRun> =>
  runGit(cwd, args, { timeoutMs })

const firstLine = (s: string): string => s.trim().split('\n')[0]?.trim() ?? ''

const exists = (p: string): Promise<boolean> =>
  fs.access(p).then(
    () => true,
    () => false
  )

async function readdir(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
  } catch {
    return []
  }
}

async function refExists(repo: string, ref: string): Promise<boolean> {
  return (await git(repo, ['show-ref', '--verify', '--quiet', ref])).code === 0
}

/** `origin`, or else the first remote, or null without any. */
async function pickRemote(repo: string): Promise<string | null> {
  const r = await git(repo, ['remote'])
  const remotes = r.code === 0 ? r.stdout.split('\n').filter(Boolean) : []
  return remotes.includes('origin') ? 'origin' : (remotes[0] ?? null)
}

/** Where a new branch starts: the remote's default branch, or else the main checkout's HEAD (null). */
async function baseRef(repo: string, remote: string | null): Promise<string | null> {
  if (!remote) return null
  const head = await git(repo, [
    'symbolic-ref',
    '--quiet',
    '--short',
    `refs/remotes/${remote}/HEAD`
  ])
  if (head.code === 0 && head.stdout.trim()) return head.stdout.trim()
  for (const b of ['main', 'master']) {
    if (await refExists(repo, `refs/remotes/${remote}/${b}`)) return `${remote}/${b}`
  }
  return null
}

/** The main checkout of the repository `dir` is in, or an error saying why there's none. */
export async function mainCheckout(
  dir: string
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const from = expandHome(dir.trim())
  if (!from || !(await exists(from)))
    return { ok: false, error: `${dir || 'That folder'} doesn't exist` }
  const list = await git(from, ['worktree', 'list', '--porcelain', '-z'])
  const main = list.code === 0 ? parseWorktrees(list.stdout)[0] : undefined
  if (!main) return { ok: false, error: `${abbreviateHome(from)} isn't in a git repository` }
  if (main.bare) return { ok: false, error: "Tasks can't be made in a bare repository" }
  return { ok: true, path: main.path }
}

const LOCKFILE_SETUPS: readonly [file: string, setup: string][] = [
  ['bun.lock', 'bun install'],
  ['pnpm-lock.yaml', 'pnpm install'],
  ['yarn.lock', 'yarn install'],
  ['package-lock.json', 'npm install']
]

/**
 * Inspect a repository's main checkout for untracked `.env*` files and a
 * package manager lockfile, suggesting `copy` and `setup` settings for
 * config.json's `tasks`. Returns null if `dir` isn't a git repo or nothing
 * was detected.
 */
export async function detectRepoSetup(
  dir: string,
  runGitCmd: (cwd: string, args: string[], timeoutMs?: number) => Promise<GitRun> = git
): Promise<RepoSetupSuggestion | null> {
  const main = await mainCheckout(dir)
  if (!main.ok) return null
  let entries: { name: string; isFile: () => boolean }[]
  try {
    entries = await fs.readdir(main.path, { withFileTypes: true })
  } catch {
    return null
  }
  const files = new Set(entries.filter((d) => d.isFile()).map((d) => d.name))
  const envCandidates = [...files].filter((name) => name.startsWith('.env')).sort()
  let copy: string[] = []
  if (envCandidates.length > 0) {
    const tracked = await runGitCmd(main.path, ['ls-files', '-z', '--', ...envCandidates])
    if (tracked.code === 0) {
      const trackedSet = new Set(tracked.stdout.split('\0').filter(Boolean))
      copy = envCandidates.filter((name) => !trackedSet.has(name) && isRepoPath(name))
    }
  }
  const setup = LOCKFILE_SETUPS.find(([file]) => files.has(file))?.[1]
  if (copy.length === 0 && !setup) return null
  return {
    repo: abbreviateHome(main.path),
    copy,
    ...(setup ? { setup } : {})
  }
}

/**
 * The name of the branch a new task's branch starts from in the repository
 * `dir` is in ("main"), or null when git can't say.
 */
export async function defaultBranch(dir: string): Promise<string | null> {
  const main = await mainCheckout(dir)
  if (!main.ok) return null
  const remote = await pickRemote(main.path)
  const base = await baseRef(main.path, remote)
  if (base && remote) return base.slice(remote.length + 1)
  const head = await git(main.path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  return head.code === 0 && head.stdout.trim() ? head.stdout.trim() : null
}

/** Whether nothing at HEAD is newer than the pull request: it's the PR's head or behind it. */
async function headInPr(
  worktree: string,
  head: string | null,
  pr: TaskPr | null
): Promise<boolean> {
  if (!head || !pr?.head) return false
  if (head === pr.head) return true
  return (await git(worktree, ['merge-base', '--is-ancestor', head, pr.head])).code === 0
}

type Gh = typeof runGh

export interface TaskStoreOptions {
  /** Where worktrees go: ~/.cockpit/worktrees. */
  dir: string
  /** config.json's settings for a repository, by its main checkout with ~ for home. */
  settings: (repo: string) => RepoTaskSettings | undefined
  onChange: (tasks: TaskInfo[]) => void
  /** How long an open pull request's state is kept before gh is asked again. */
  prMaxAgeMs?: number
  /** For tests. */
  gh?: Gh
  /** Active OS process cwds for non-Cockpit worktree safety; defaults to `lsof -d cwd`. */
  activeProcessCwds?: () => Promise<ReadonlySet<string>>
}

interface VerifiedCleanup {
  repoAbs: string
  kind: CleanupCandidate['kind']
  pathAbs: string | null
  branch: string | null
  headOid: string | null
  reason: CleanupReason
}

async function normalizePathSet(dirs: Iterable<string>): Promise<string[]> {
  const out = new Set<string>()
  for (const raw of dirs) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const abs = path.resolve(expandHome(trimmed))
    out.add(abs)
    const real = await fs.realpath(abs).catch(() => null)
    if (real) out.add(real)
  }
  return [...out]
}

async function worktreeLastTouchedMs(wtAbs: string): Promise<number> {
  const dirStat = await fs.stat(wtAbs).catch(() => null)
  let latest = dirStat?.mtimeMs ?? 0
  const dotGitPath = path.join(wtAbs, '.git')
  const dotGitText = await fs.readFile(dotGitPath, 'utf8').catch(() => '')
  const match = /^gitdir:\s*(.+)$/m.exec(dotGitText)
  if (match?.[1]) {
    const gitDir = path.resolve(wtAbs, match[1].trim())
    for (const file of ['HEAD', 'index']) {
      const st = await fs.stat(path.join(gitDir, file)).catch(() => null)
      if (st && st.mtimeMs > latest) latest = st.mtimeMs
    }
  }
  return latest
}

async function isAncestor(cwd: string, commit: string, ancestorOf: string): Promise<boolean> {
  return (await git(cwd, ['merge-base', '--is-ancestor', commit, ancestorOf])).code === 0
}

/**
 * True when `oid` lies on `ref`'s first-parent spine (e.g. a freshly branched
 * task that never added commits of its own, even if `ref` later advanced).
 * False for side-branch commits merged into `ref` via a merge commit.
 */
async function isOnFirstParent(
  cwd: string,
  oid: string,
  ref: string,
  refHeadOid: string | null
): Promise<boolean> {
  if (refHeadOid && oid === refHeadOid) return true
  const r = await git(cwd, ['rev-list', '--first-parent', '--parents', `${oid}..${ref}`])
  if (r.code !== 0) return false
  const lines = r.stdout.trim().split('\n').filter(Boolean)
  const oldest = lines.at(-1)
  if (!oldest) return true
  const [, firstParent] = oldest.split(' ')
  return firstParent === oid
}

async function countUnpushed(cwd: string, oid: string): Promise<number | null> {
  const r = await git(cwd, ['rev-list', '--count', oid, '--not', '--remotes'])
  if (r.code !== 0) return null
  const n = Number(r.stdout.trim())
  return Number.isFinite(n) && n >= 0 ? n : null
}

async function listLocalBranches(mainAbs: string): Promise<{ branch: string; oid: string }[]> {
  const r = await git(mainAbs, [
    'for-each-ref',
    '--format=%(refname:short)%00%(objectname)',
    'refs/heads'
  ])
  if (r.code !== 0) return []
  const out: { branch: string; oid: string }[] = []
  for (const line of r.stdout.split('\n')) {
    if (!line) continue
    const [branch = '', oid = ''] = line.split('\0')
    if (branch && oid) out.push({ branch, oid })
  }
  return out
}

async function fetchBranchPr(cwd: string, branch: string, gh: Gh): Promise<TaskPr | null> {
  const r = await gh(cwd, [
    'pr',
    'list',
    '--head',
    branch,
    '--state',
    'all',
    '--limit',
    '1',
    '--json',
    PR_FIELDS
  ])
  if (!('out' in r)) return null
  try {
    return parseTaskPr(JSON.parse(r.out))
  } catch {
    return null
  }
}

interface PrEntry {
  branch: string
  at: number
  pr: TaskPr | null
  error: string | null
}

export type RemoveResult = { ok: true } | { ok: false; error: string }

export interface RemoveOptions {
  force: boolean
  deleteBranch: boolean
  /** The task as the user was shown it (see `look`). It's left alone if it isn't like that any more. */
  agreed?: TaskInfo
}

/** gh calls at once. */
const GH_PARALLEL = 4
const FETCH_MS = 30_000
const ADD_MS = 120_000

export class TaskStore {
  private tasks: TaskInfo[] = []
  private sent = ''
  /** By the worktree's absolute path. */
  private readonly prs = new Map<string, PrEntry>()
  private readonly lookups = new Map<string, Promise<void>>()
  /** Setup commands waiting for their worktree's first terminal, by absolute path. */
  private readonly setups = new Map<string, string>()
  /** Verified candidates from the last `listCleanupCandidates` scan, for TOCTOU checks. */
  private verifiedCleanup = new Map<string, VerifiedCleanup>()
  private chain: Promise<unknown> = Promise.resolve()
  private realDir: string | null = null
  private scannedAt = 0

  constructor(private readonly opts: TaskStoreOptions) {}

  list(): TaskInfo[] {
    return this.tasks
  }

  /** When the worktrees were last read, in ms since the epoch. */
  get lastScan(): number {
    return this.scannedAt
  }

  /** The repository a directory's task belongs to (both with ~), or null outside a task. */
  repoOf(dir: string): string | null {
    return this.tasks.find((t) => dir === t.path || dir.startsWith(`${t.path}/`))?.repo ?? null
  }

  /** Whether a directory (with ~) is in the worktrees folder, as a task or what's left of one. */
  holds(dir: string): boolean {
    const abs = expandHome(dir)
    return [this.opts.dir, this.realDir].some((d) => d !== null && abs.startsWith(d + path.sep))
  }

  /**
   * Read the worktrees again, then ask gh about the pull requests not asked
   * about lately, or about all of them with `force` (just `only`'s, if given).
   * A merged pull request isn't asked about again unless forced.
   */
  async refresh(force = false, only?: string): Promise<TaskInfo[]> {
    await this.serial(() => this.scan())
    await this.lookUpPrs(force, only)
    return this.tasks
  }

  /**
   * These tasks as they are on disk now, to say exactly what removing them
   * loses: every file in a new folder counts. One that can't be read is left out.
   */
  look(paths: readonly string[]): Promise<TaskInfo[]> {
    return this.serial(async () => {
      const read = await Promise.all(paths.map((p) => this.readOne(expandHome(p), 'all')))
      return read.filter((t): t is TaskInfo => t !== null)
    })
  }

  /** A new worktree's setup command, once, for the first terminal that starts in it. */
  takeSetup(cwd: string): string | null {
    const setup = this.setups.get(cwd) ?? null
    this.setups.delete(cwd)
    return setup
  }

  /**
   * Makes a worktree for the branch in the repository `req.repo` is in, after
   * fetching from its remote. A branch that exists already is checked out;
   * one only on the remote tracks it; a new one starts at `req.base` or else
   * the remote's default branch, with no upstream, so the first push sets
   * its own.
   */
  create(req: NewTask): Promise<NewTaskResult> {
    return this.serial(async (): Promise<NewTaskResult> => {
      const fail = (error: string): NewTaskResult => ({ ok: false, error })
      const found = await mainCheckout(req.repo)
      if (!found.ok) return fail(found.error)
      const main = found

      const branchName = async (wanted: string): Promise<string | null> => {
        const checked = await git(main.path, ['check-ref-format', '--branch', wanted])
        const name = checked.stdout.trim()
        return wanted && !wanted.startsWith('-') && checked.code === 0 && name === wanted
          ? name
          : null
      }
      const wanted = req.branch.trim()
      const branch = await branchName(wanted)
      if (!branch) return fail(`"${wanted}" isn't a branch name git accepts`)
      const wantedBase = req.base?.trim()
      const baseName = wantedBase === undefined ? null : await branchName(wantedBase)
      if (wantedBase !== undefined && !baseName) {
        return fail(`"${wantedBase}" isn't a branch name git accepts`)
      }

      const root = await this.root()
      const list = await git(main.path, ['worktree', 'list', '--porcelain', '-z'])
      const worktrees = parseWorktrees(list.stdout)
      const open = worktrees.find((w) => w.branch === branch)
      const taken = `There's a branch ${branch} already`
      if (open) {
        if (req.fresh) return fail(taken)
        if (open.path.startsWith(root + path.sep)) {
          return { ok: true, path: abbreviateHome(open.path), existing: true }
        }
        return fail(`${branch} is checked out in ${abbreviateHome(open.path)} already`)
      }

      const remote = await pickRemote(main.path)
      if (remote) await git(main.path, ['fetch', '--quiet', remote], FETCH_MS)
      const local = await refExists(main.path, `refs/heads/${branch}`)
      const tracked =
        !local && remote && (await refExists(main.path, `refs/remotes/${remote}/${branch}`))
          ? `${remote}/${branch}`
          : null
      if (req.fresh && (local || tracked)) return fail(taken)

      let start: string | null = null
      if (!local && !tracked) {
        if (!baseName) start = await baseRef(main.path, remote)
        else if (remote && (await refExists(main.path, `refs/remotes/${remote}/${baseName}`))) {
          start = `${remote}/${baseName}`
        } else if (await refExists(main.path, `refs/heads/${baseName}`)) start = baseName
        else return fail(`There's no branch ${baseName} to start ${branch} from`)
      }

      const parent = path.join(root, worktreeName(path.basename(main.path)))
      let target = path.join(parent, worktreeName(branch))
      for (let n = 2; await exists(target); n++) {
        target = path.join(parent, `${worktreeName(branch)}-${String(n)}`)
      }
      await fs.mkdir(parent, { recursive: true })

      let args: string[]
      if (local) args = ['worktree', 'add', target, branch]
      else if (tracked) args = ['worktree', 'add', '--track', '-b', branch, target, tracked]
      else args = ['worktree', 'add', '--no-track', '-b', branch, target, ...(start ? [start] : [])]
      const added = await git(main.path, args, ADD_MS)
      if (added.code !== 0) {
        await fs.rmdir(parent).catch(() => undefined)
        return fail(firstLine(added.stderr) || 'git worktree add failed')
      }

      const repo = abbreviateHome(main.path)
      const settings = this.opts.settings(repo) ?? this.opts.settings(main.path)
      await copyInto(main.path, target, settings?.copy ?? [])
      if (settings?.setup) this.setups.set(target, settings.setup)
      await this.scan()
      return { ok: true, path: abbreviateHome(target), existing: false }
    })
  }

  /**
   * Removes a task's worktree, with `force` even when it has uncommitted
   * changes, and with `deleteBranch` its local branch too.
   */
  remove(taskPath: string, opts: RemoveOptions): Promise<RemoveResult> {
    return this.serial(async (): Promise<RemoveResult> => {
      const root = await this.root()
      const abs = expandHome(taskPath)
      const task = this.tasks.find((t) => t.path === taskPath)
      if (!task || !abs.startsWith(root + path.sep))
        return { ok: false, error: 'That task is gone' }
      const { agreed } = opts
      if (agreed) {
        const now = await this.readOne(abs, 'all')
        if (!now || !sameWork(now, agreed)) {
          return { ok: false, error: 'It changed after you were asked, so it was left alone' }
        }
      }
      const main = expandHome(task.repo)
      const r = await git(
        main,
        ['worktree', 'remove', ...(opts.force ? ['--force'] : []), abs],
        ADD_MS
      )
      if (r.code !== 0)
        return { ok: false, error: firstLine(r.stderr) || 'git worktree remove failed' }
      const branch = agreed ? agreed.branch : task.branch
      if (opts.deleteBranch && branch) {
        const tip = await git(main, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
        const moved = agreed !== undefined && tip.stdout.trim() !== agreed.head
        if (!moved) await git(main, ['branch', '-D', branch])
      }
      await gitWorktreePrune(main)
      // The repository's folder, once its last task is gone.
      await fs.rmdir(path.dirname(abs)).catch(() => undefined)
      this.prs.delete(abs)
      this.setups.delete(abs)
      await this.scan()
      return { ok: true }
    })
  }

  /**
   * Scans known task repositories (plus `repos` and any git repos under
   * `opts.projectsDir`) for safe cleanup candidates:
   *  (a) clean, merged non-main worktrees (Cockpit, .claude/worktrees, or external/temp),
   *  (b) stale/prunable worktree metadata whose checkout folders are gone, and
   *  (c) merged local branches not checked out in any worktree and not the default branch.
   * Never suggests dirty worktrees, unpushed commits, default/main branches,
   * remote branches, worktrees with an active Cockpit pane, or non-Cockpit
   * worktrees that are recently touched or hold an active OS process.
   */
  async listCleanupCandidates(
    repos: readonly string[] = [],
    activeCwds: readonly string[] = [],
    opts: CleanupListOptions = {}
  ): Promise<CleanupCandidate[]> {
    await this.serial(() => this.scan())
    const root = await this.root()
    const now = opts.now ?? Date.now()
    const minIdleMs = opts.minNonCockpitIdleMs ?? NON_COCKPIT_IDLE_MS
    const gh = this.opts.gh ?? runGh

    const repoDirs = new Set<string>()
    for (const t of this.tasks) repoDirs.add(t.repo)
    for (const r of repos) if (r.trim()) repoDirs.add(r)
    if (opts.projectsDir?.trim()) {
      const projRoot = expandHome(opts.projectsDir.trim())
      for (const name of await readdir(projRoot)) {
        repoDirs.add(path.join(projRoot, name))
      }
    }

    const canonicalRepos = new Set<string>()
    for (const dir of repoDirs) {
      const main = await mainCheckout(dir)
      if (!main.ok) continue
      const real = await fs.realpath(main.path).catch(() => path.resolve(main.path))
      canonicalRepos.add(real)
    }

    const activeAbs = await normalizePathSet(activeCwds)
    let externalAbs: string[] | null = null
    const getExternalCwds = async (): Promise<string[]> => {
      if (externalAbs !== null) return externalAbs
      const readExternal = this.opts.activeProcessCwds ?? readActiveProcessCwds
      const raw = await readExternal().catch(() => new Set<string>())
      externalAbs = await normalizePathSet(raw)
      return externalAbs
    }

    const candidates: CleanupCandidate[] = []
    const verified = new Map<string, VerifiedCleanup>()

    for (const mainAbs of [...canonicalRepos].sort()) {
      const repoAbbr = abbreviateHome(mainAbs)
      const list = await git(mainAbs, ['worktree', 'list', '--porcelain', '-z'])
      if (list.code !== 0) continue
      const worktrees = parseWorktrees(list.stdout)
      const mainWt = worktrees[0]
      if (!mainWt || mainWt.bare) continue

      const remote = await pickRemote(mainAbs)
      const defRef = await baseRef(mainAbs, remote)
      const defBranchName =
        defRef && remote ? defRef.slice(remote.length + 1) : (mainWt.branch ?? null)
      const defHeadOid = defRef ? await gitRevParse(mainAbs, `refs/remotes/${defRef}`) : null

      const checkedOutBranches = new Set<string>()
      for (const w of worktrees) {
        if (w.branch) checkedOutBranches.add(w.branch)
      }

      const prCache = new Map<string, TaskPr | null>()
      for (const [wtPath, entry] of this.prs.entries()) {
        if (
          entry.pr &&
          this.tasks.some((t) => expandHome(t.path) === wtPath && t.repo === repoAbbr)
        ) {
          prCache.set(entry.branch, entry.pr)
        }
      }
      const lookupPr = async (cwd: string, branch: string): Promise<TaskPr | null> => {
        if (prCache.has(branch)) return prCache.get(branch) ?? null
        if (!remote) return null
        const pr = await fetchBranchPr(cwd, branch, gh)
        prCache.set(branch, pr)
        return pr
      }

      // (a) & (b) Non-main worktrees and prunable worktree metadata.
      for (const w of worktrees.slice(1)) {
        if (w.bare) continue
        const folderExists = await exists(w.path)
        if (!folderExists) {
          const wtAbbr = abbreviateHome(w.path)
          const id = cleanupCandidateId('prunable-worktree', repoAbbr, wtAbbr)
          const origin = classifyWorktreeOrigin(w.path, root, mainAbs)
          candidates.push({
            id,
            kind: 'prunable-worktree',
            repo: repoAbbr,
            path: wtAbbr,
            branch: w.branch,
            deleteBranch: false,
            origin,
            reason: 'missing-dir',
            pr: null,
            recommended: true,
            badges: buildCleanupBadges({
              kind: 'prunable-worktree',
              origin,
              reason: 'missing-dir'
            })
          })
          verified.set(id, {
            repoAbs: mainAbs,
            kind: 'prunable-worktree',
            pathAbs: path.resolve(w.path),
            branch: w.branch,
            headOid: w.head,
            reason: 'missing-dir'
          })
          continue
        }
        if (w.prunable) continue

        const wtAbs = await fs.realpath(w.path).catch(() => path.resolve(w.path))
        if (wtAbs === mainAbs) continue
        if (activeAbs.some((cwd) => pathContains(wtAbs, cwd))) continue

        const status = await git(wtAbs, [
          'status',
          '--porcelain=v2',
          '--branch',
          '-z',
          '--untracked-files=normal'
        ])
        if (status.code !== 0 || parseStatus(status.stdout).changed > 0) continue

        const origin = classifyWorktreeOrigin(wtAbs, root, mainAbs)
        const mtimeMs = await worktreeLastTouchedMs(wtAbs)
        if (origin !== 'cockpit') {
          const ext = await getExternalCwds()
          if (ext.some((cwd) => pathContains(wtAbs, cwd))) continue
          if (now - mtimeMs < minIdleMs) continue
        }

        if (w.branch && isProtectedBranch(w.branch, defBranchName, mainWt.branch)) continue
        const headOid = (await gitRevParse(wtAbs, 'HEAD')) ?? w.head
        if (!headOid || !remote) continue

        const unpushed = await countUnpushed(wtAbs, headOid)
        let reason: CleanupReason | null = null
        let mergedPr: TaskPr | null = null

        const cachedPr = w.branch ? (prCache.get(w.branch) ?? null) : null
        if (cachedPr?.state === 'merged' && (await headInPr(wtAbs, headOid, cachedPr))) {
          reason = 'pr-merged'
          mergedPr = cachedPr
        } else if (defRef && unpushed === 0 && (await isAncestor(mainAbs, headOid, defRef))) {
          // A newly created Cockpit task starts on origin/<default>'s first-parent
          // spine with 0 commits of its own; keep it until it's idle even if default advances.
          const freshlyBranchedCockpit =
            origin === 'cockpit' &&
            now - mtimeMs < minIdleMs &&
            (await isOnFirstParent(mainAbs, headOid, defRef, defHeadOid))
          if (!freshlyBranchedCockpit) {
            reason = 'in-default'
          }
        }
        if (!reason && w.branch) {
          const pr = await lookupPr(wtAbs, w.branch)
          if (pr?.state === 'merged' && (await headInPr(wtAbs, headOid, pr))) {
            reason = 'pr-merged'
            mergedPr = pr
          }
        }
        if (!reason) continue

        const deleteBranch =
          w.branch !== null && !isProtectedBranch(w.branch, defBranchName, mainWt.branch)
        const wtAbbr = abbreviateHome(wtAbs)
        const id = cleanupCandidateId('worktree', repoAbbr, wtAbbr)
        candidates.push({
          id,
          kind: 'worktree',
          repo: repoAbbr,
          path: wtAbbr,
          branch: w.branch,
          deleteBranch,
          origin,
          reason,
          pr: mergedPr
            ? { number: mergedPr.number, title: mergedPr.title, url: mergedPr.url }
            : null,
          mtimeMs,
          recommended: true,
          badges: buildCleanupBadges({
            kind: 'worktree',
            origin,
            reason,
            pr: mergedPr,
            defaultBranch: defBranchName,
            deleteBranch
          })
        })
        verified.set(id, {
          repoAbs: mainAbs,
          kind: 'worktree',
          pathAbs: wtAbs,
          branch: w.branch,
          headOid,
          reason
        })
      }

      // (c) Merged local branches not checked out in any worktree and not the default branch.
      if (!remote) continue
      const localBranches = await listLocalBranches(mainAbs)
      const needsPrCheck: { branch: string; oid: string }[] = []

      for (const { branch, oid } of localBranches) {
        if (checkedOutBranches.has(branch)) continue
        if (isProtectedBranch(branch, defBranchName, mainWt.branch)) continue
        const unpushed = await countUnpushed(mainAbs, oid)
        if (defRef && unpushed === 0 && (await isAncestor(mainAbs, oid, defRef))) {
          const id = cleanupCandidateId('branch', repoAbbr, branch)
          candidates.push({
            id,
            kind: 'branch',
            repo: repoAbbr,
            path: null,
            branch,
            deleteBranch: true,
            reason: 'in-default',
            pr: null,
            recommended: true,
            badges: buildCleanupBadges({
              kind: 'branch',
              reason: 'in-default',
              defaultBranch: defBranchName
            })
          })
          verified.set(id, {
            repoAbs: mainAbs,
            kind: 'branch',
            pathAbs: null,
            branch,
            headOid: oid,
            reason: 'in-default'
          })
        } else {
          needsPrCheck.push({ branch, oid })
        }
      }

      // Query gh for non-ancestor branches (e.g., squash-merged PRs) with bounded concurrency.
      const queue = [...needsPrCheck]
      const worker = async (): Promise<void> => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          const pr = await lookupPr(mainAbs, next.branch)
          if (pr?.state !== 'merged') continue
          if (!(await headInPr(mainAbs, next.oid, pr))) continue
          const id = cleanupCandidateId('branch', repoAbbr, next.branch)
          candidates.push({
            id,
            kind: 'branch',
            repo: repoAbbr,
            path: null,
            branch: next.branch,
            deleteBranch: true,
            reason: 'pr-merged',
            pr: { number: pr.number, title: pr.title, url: pr.url },
            recommended: true,
            badges: buildCleanupBadges({
              kind: 'branch',
              reason: 'pr-merged',
              pr,
              defaultBranch: defBranchName
            })
          })
          verified.set(id, {
            repoAbs: mainAbs,
            kind: 'branch',
            pathAbs: null,
            branch: next.branch,
            headOid: next.oid,
            reason: 'pr-merged'
          })
        }
      }
      await Promise.all(Array.from({ length: Math.min(GH_PARALLEL, queue.length) }, worker))
    }

    const kindRank: Record<CleanupCandidate['kind'], number> = {
      'prunable-worktree': 0,
      worktree: 1,
      branch: 2
    }
    candidates.sort(
      (a, b) =>
        a.repo.localeCompare(b.repo) ||
        kindRank[a.kind] - kindRank[b.kind] ||
        (a.branch ?? a.path ?? '').localeCompare(b.branch ?? b.path ?? '')
    )
    this.verifiedCleanup = verified
    return candidates
  }

  /**
   * Safely removes the user-selected worktrees, prunable metadata, and merged
   * local branches, re-verifying cleanliness, active pane safety, default
   * branch protection, and unchanged HEADs immediately before each removal.
   * Never uses `git worktree remove --force` and never deletes remote branches.
   */
  cleanUpCandidates(
    selected: readonly CleanupSelection[],
    activeCwds: readonly string[] = []
  ): Promise<CleanupApplyResult> {
    return this.serial(async (): Promise<CleanupApplyResult> => {
      const root = await this.root()
      const gh = this.opts.gh ?? runGh
      const activeAbs = await normalizePathSet(activeCwds)
      let externalAbs: string[] | null = null
      const getExternalCwds = async (): Promise<string[]> => {
        if (externalAbs !== null) return externalAbs
        const readExternal = this.opts.activeProcessCwds ?? readActiveProcessCwds
        const raw = await readExternal().catch(() => new Set<string>())
        externalAbs = await normalizePathSet(raw)
        return externalAbs
      }
      const order: Record<CleanupSelection['kind'], number> = {
        'prunable-worktree': 0,
        worktree: 1,
        branch: 2
      }
      const ordered = [...selected].sort((a, b) => order[a.kind] - order[b.kind])
      const results: CleanupItemResult[] = []
      const prunedRepos = new Set<string>()
      const touchedRepos = new Set<string>()

      for (const item of ordered) {
        const fail = (error: string): void => {
          results.push({ id: item.id, ok: false, error })
        }
        const found = await mainCheckout(item.repo)
        if (!found.ok) {
          fail(found.error)
          continue
        }
        const mainAbs = await fs.realpath(found.path).catch(() => path.resolve(found.path))
        const list = await git(mainAbs, ['worktree', 'list', '--porcelain', '-z'])
        if (list.code !== 0) {
          fail('Could not list repository worktrees')
          continue
        }
        const worktrees = parseWorktrees(list.stdout)
        const mainWt = worktrees[0]
        if (!mainWt || mainWt.bare) {
          fail('Invalid repository checkout')
          continue
        }
        const remote = await pickRemote(mainAbs)
        const defRef = await baseRef(mainAbs, remote)
        const defBranchName =
          defRef && remote ? defRef.slice(remote.length + 1) : (mainWt.branch ?? null)
        const verified = this.verifiedCleanup.get(item.id)

        if (item.kind === 'prunable-worktree') {
          if (!item.path) {
            fail('Missing worktree path')
            continue
          }
          const wtAbs = path.resolve(expandHome(item.path))
          if (await exists(wtAbs)) {
            fail('Worktree folder still exists on disk')
            continue
          }
          const r = await gitWorktreePrune(mainAbs)
          if (r.code !== 0) {
            fail(firstLine(r.stderr) || 'git worktree prune failed')
            continue
          }
          prunedRepos.add(mainAbs)
          touchedRepos.add(mainAbs)
          this.verifiedCleanup.delete(item.id)
          results.push({ id: item.id, ok: true })
          continue
        }

        if (item.kind === 'worktree') {
          if (!item.path) {
            fail('Missing worktree path')
            continue
          }
          const resolved = path.resolve(expandHome(item.path))
          const wtAbs = await fs.realpath(resolved).catch(() => resolved)
          if (wtAbs === mainAbs) {
            fail('Cannot remove the main checkout')
            continue
          }
          const wtEntry = worktrees.slice(1).find((w) => {
            return path.resolve(w.path) === wtAbs || path.resolve(w.path) === resolved
          })
          if (!wtEntry) {
            fail('Worktree is no longer registered')
            continue
          }
          if (activeAbs.some((cwd) => pathContains(wtAbs, cwd))) {
            fail('Worktree has an active terminal')
            continue
          }
          if (classifyWorktreeOrigin(wtAbs, root, mainAbs) !== 'cockpit') {
            const ext = await getExternalCwds()
            if (ext.some((cwd) => pathContains(wtAbs, cwd))) {
              fail('Worktree has an active process')
              continue
            }
          }
          if (
            (item.branch && wtEntry.branch !== item.branch) ||
            (verified?.branch && wtEntry.branch !== verified.branch)
          ) {
            fail('Worktree branch changed since scan')
            continue
          }
          const status = await git(wtAbs, [
            'status',
            '--porcelain=v2',
            '--branch',
            '-z',
            '--untracked-files=normal'
          ])
          if (status.code !== 0 || parseStatus(status.stdout).changed > 0) {
            fail('Worktree has uncommitted changes')
            continue
          }
          const headOid = await gitRevParse(wtAbs, 'HEAD')
          if (!headOid) {
            fail('Could not read worktree HEAD')
            continue
          }
          if (verified?.headOid && headOid !== verified.headOid) {
            fail('Worktree HEAD changed since scan')
            continue
          }
          if (!verified) {
            // Direct invocation without prior scan: still enforce merged/unpushed safety.
            const unpushed = remote ? await countUnpushed(wtAbs, headOid) : null
            const inDef =
              defRef !== null && unpushed === 0 && (await isAncestor(mainAbs, headOid, defRef))
            let mergedPrOk = false
            if (!inDef && wtEntry.branch && remote) {
              const pr = await fetchBranchPr(wtAbs, wtEntry.branch, gh)
              mergedPrOk = pr?.state === 'merged' && (await headInPr(wtAbs, headOid, pr))
            }
            if (!inDef && !mergedPrOk) {
              fail('Worktree has unmerged or unpushed commits')
              continue
            }
          }

          const removed = await git(mainAbs, ['worktree', 'remove', wtAbs], ADD_MS)
          if (removed.code !== 0) {
            fail(firstLine(removed.stderr) || 'git worktree remove failed')
            continue
          }
          const branchToDelete = item.deleteBranch ? wtEntry.branch : null
          if (branchToDelete && !isProtectedBranch(branchToDelete, defBranchName, mainWt.branch)) {
            await git(mainAbs, ['branch', '-D', branchToDelete])
          }
          if (pathContains(root, wtAbs)) {
            await fs.rmdir(path.dirname(wtAbs)).catch(() => undefined)
          }
          this.prs.delete(wtAbs)
          this.setups.delete(wtAbs)
          this.verifiedCleanup.delete(item.id)
          touchedRepos.add(mainAbs)
          results.push({ id: item.id, ok: true })
          continue
        }

        // kind === 'branch'
        const branch = item.branch?.trim() ?? ''
        if (!branch) {
          fail('Missing branch name')
          continue
        }
        if (isProtectedBranch(branch, defBranchName, mainWt.branch)) {
          fail('Cannot delete the default branch')
          continue
        }
        if (worktrees.some((w) => w.branch === branch)) {
          fail(`Branch ${branch} is checked out in a worktree`)
          continue
        }
        const currentOid = await gitRevParse(mainAbs, `refs/heads/${branch}`)
        if (!currentOid) {
          fail(`Branch ${branch} does not exist`)
          continue
        }
        if (verified?.headOid && currentOid !== verified.headOid) {
          fail(`Branch ${branch} changed since scan`)
          continue
        }
        if (!verified) {
          const unpushed = remote ? await countUnpushed(mainAbs, currentOid) : null
          const inDef =
            defRef !== null && unpushed === 0 && (await isAncestor(mainAbs, currentOid, defRef))
          let mergedPrOk = false
          if (!inDef && remote) {
            const pr = await fetchBranchPr(mainAbs, branch, gh)
            mergedPrOk = pr?.state === 'merged' && (await headInPr(mainAbs, currentOid, pr))
          }
          if (!inDef && !mergedPrOk) {
            fail(`Branch ${branch} has unmerged or unpushed commits`)
            continue
          }
        }
        const del = await git(mainAbs, ['branch', '-D', branch])
        if (del.code !== 0) {
          fail(firstLine(del.stderr) || `git branch -D ${branch} failed`)
          continue
        }
        this.verifiedCleanup.delete(item.id)
        touchedRepos.add(mainAbs)
        results.push({ id: item.id, ok: true })
      }

      for (const mainAbs of touchedRepos) {
        if (!prunedRepos.has(mainAbs)) await gitWorktreePrune(mainAbs)
      }
      await this.scan()
      const removed = results.filter((r) => r.ok).length
      return { removed, failed: results.length - removed, results }
    })
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  private async root(): Promise<string> {
    if (this.realDir) return this.realDir
    await fs.mkdir(this.opts.dir, { recursive: true })
    this.realDir = await fs.realpath(this.opts.dir)
    return this.realDir
  }

  private emit(): void {
    const json = JSON.stringify(this.tasks)
    if (json === this.sent) return
    this.sent = json
    this.opts.onChange(this.tasks)
  }

  /** Every worktree two levels under the root that git lists as a worktree of its repository. */
  private async scan(): Promise<TaskInfo[]> {
    const root = await this.root()
    const candidates = (
      await Promise.all(
        (await readdir(root)).map(async (repo) =>
          (await readdir(path.join(root, repo))).map((name) => path.join(root, repo, name))
        )
      )
    ).flat()
    const read = await Promise.all(candidates.map((c) => this.readOne(c)))
    const tasks = read
      .filter((t): t is TaskInfo => t !== null)
      .sort((a, b) => b.createdAt - a.createdAt)
    const live = new Set(tasks.map((t) => expandHome(t.path)))
    for (const p of this.prs.keys()) if (!live.has(p)) this.prs.delete(p)
    this.tasks = tasks
    this.scannedAt = Date.now()
    this.emit()
    return tasks
  }

  /** `untracked`: 'normal' counts a new folder as one file, which is quicker. */
  private async readOne(
    dir: string,
    untracked: 'normal' | 'all' = 'normal'
  ): Promise<TaskInfo | null> {
    const dotGit = await fs.stat(path.join(dir, '.git')).catch(() => null)
    if (!dotGit?.isFile()) return null
    const [list, status, rev] = await Promise.all([
      git(dir, ['worktree', 'list', '--porcelain', '-z']),
      git(dir, ['status', '--porcelain=v2', '--branch', '-z', `--untracked-files=${untracked}`]),
      git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    ])
    if (list.code !== 0 || status.code !== 0) return null
    const worktrees = parseWorktrees(list.stdout)
    const main = worktrees[0]
    if (!main || main.path === dir || !worktrees.some((w) => w.path === dir)) return null
    const head = rev.code === 0 ? rev.stdout.trim() : null
    // Work merged into the main checkout locally isn't lost either.
    const unpushed = head
      ? await git(dir, [
          'rev-list',
          '--count',
          'HEAD',
          '--not',
          '--remotes',
          ...(main.head ? [main.head] : [])
        ])
      : null
    const s = parseStatus(status.stdout)
    const st = await fs.stat(dir).catch(() => null)
    if (!st) return null
    const known = this.prs.get(dir)
    const pr = known?.branch === s.branch ? known : null
    return {
      path: abbreviateHome(dir),
      repo: abbreviateHome(main.path),
      branch: s.branch,
      head,
      changed: s.changed,
      unpushed: unpushed?.code === 0 ? Number(unpushed.stdout.trim()) || 0 : 0,
      pr: pr?.pr ?? null,
      prError: pr?.error ?? null,
      inPr: await headInPr(dir, head, pr?.pr ?? null),
      createdAt: st.birthtimeMs || st.ctimeMs
    }
  }

  private async lookUpPrs(force: boolean, only?: string): Promise<void> {
    const now = Date.now()
    const maxAge = this.opts.prMaxAgeMs ?? 60_000
    const due = this.tasks.filter((t) => {
      if (!t.branch || (only !== undefined && t.path !== only)) return false
      const known = this.prs.get(expandHome(t.path))
      if (force || known?.branch !== t.branch) return true
      return known.pr?.state !== 'merged' && now - known.at >= maxAge
    })
    const queue = [...due]
    const worker = async (): Promise<void> => {
      for (let t = queue.shift(); t; t = queue.shift()) await this.lookUp(t)
    }
    await Promise.all(Array.from({ length: Math.min(GH_PARALLEL, queue.length) }, worker))
  }

  /** Asks gh for the branch's pull request and puts the answer in the list. */
  private lookUp(t: TaskInfo): Promise<void> {
    const abs = expandHome(t.path)
    const running = this.lookups.get(abs)
    if (running) return running
    const branch = t.branch ?? ''
    const gh = this.opts.gh ?? runGh
    const p = (async () => {
      // `pr view <branch>` would take a branch named 1234 for pull request #1234.
      const r = await gh(abs, [
        'pr',
        'list',
        '--head',
        branch,
        '--state',
        'all',
        '--limit',
        '1',
        '--json',
        PR_FIELDS
      ])
      let parsed: { ok: true; pr: TaskPr | null } | { ok: false; error: string }
      if ('out' in r) {
        let pr: TaskPr | null = null
        try {
          pr = parseTaskPr(JSON.parse(r.out))
        } catch {
          // left as no pull request
        }
        parsed = { ok: true, pr }
      } else {
        parsed = { ok: false, error: r.error }
      }
      const candidate = this.tasks.find((x) => x.path === t.path && x.branch === branch)
      const beforePr = this.prs.get(abs)
      const effectivePr = parsed.ok ? parsed.pr : beforePr?.branch === branch ? beforePr.pr : null
      const checkedHead = candidate?.head ?? null
      const checkedInPr = candidate ? await headInPr(abs, checkedHead, effectivePr) : false

      await this.serial(async () => {
        const cur = this.tasks.find((x) => x.path === t.path)
        if (cur?.branch !== branch) return
        const before = this.prs.get(abs)
        const entry: PrEntry = parsed.ok
          ? { branch, at: Date.now(), pr: parsed.pr, error: null }
          : {
              branch,
              at: Date.now(),
              pr: before?.branch === branch ? before.pr : null,
              error: parsed.error
            }
        this.prs.set(abs, entry)
        const inPr =
          cur.head === checkedHead && entry.pr === effectivePr
            ? checkedInPr
            : await headInPr(abs, cur.head, entry.pr)
        this.tasks = this.tasks.map((x) =>
          x.path === t.path && x.branch === branch
            ? { ...x, pr: entry.pr, prError: entry.error, inPr }
            : x
        )
        this.emit()
      })
    })().finally(() => this.lookups.delete(abs))
    this.lookups.set(abs, p)
    return p
  }
}

/** Copies config.json's `copy` paths from the main checkout into a new worktree. Missing ones are skipped. */
async function copyInto(main: string, target: string, paths: readonly string[]): Promise<void> {
  for (const rel of paths) {
    if (!isRepoPath(rel)) continue
    const from = path.join(main, rel)
    const to = path.join(target, rel)
    try {
      if (!(await exists(from)) || (await exists(to))) continue
      await fs.mkdir(path.dirname(to), { recursive: true })
      await fs.cp(from, to, { recursive: true, force: false, errorOnExist: false })
    } catch (err) {
      console.warn(`could not copy ${rel} into ${abbreviateHome(target)}:`, err)
    }
  }
}
