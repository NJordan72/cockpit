// Snapshots of a checkout's files, to show what changed between two of them
// and to put files back.
//
// Git's copy of a file isn't enough to put it back from. Git changes some
// bytes on the way in (line endings, filters), doesn't look at files flagged
// skip-worktree or assume-unchanged, and passes over what's ignored. So a
// snapshot has three parts:
//
// - `tree`: a git tree of the files as git sees them, for diffs. Its objects
//   go to a store of Cockpit's own that reads the repository's as an
//   alternate, and the index used is a copy. So nothing is written to the
//   repository: no objects, refs, or index entries, and no index.lock an
//   agent could trip on.
// - `exact`: byte-for-byte copies of the files that differ from the index.
// - `left`: what else was on disk, by name.
//
// A restore follows three rules. A file is saved byte for byte just before
// it's overwritten or deleted. One is deleted only when it surely wasn't
// there at the time. One is written only when what it held is surely known.
// Anything else is left alone, and the user is told.
import { createHash, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { RestorePlan, TurnStat } from '@shared/turns'
import { runGit, type GitRun } from './git'

const GIT_MS = 20_000
/** An untracked file larger than this is left out. */
const MAX_UNTRACKED_BYTES = 5 * 1024 * 1024
/** Untracked files in one snapshot, and how much of them. More is something that should be ignored. */
const MAX_UNTRACKED_FILES = 2000
const MAX_UNTRACKED_TOTAL = 200 * 1024 * 1024
/** Any file larger than this is left out, tracked or not. */
const MAX_BYTES = 50 * 1024 * 1024
/** Ignored files and folders remembered by name. With more, a restore deletes nothing. */
const MAX_LEFT = 50_000
/** How often a list of files is split to find the ones git can't read. */
const MAX_SPLITS = 40

/** Settings that would run a program from the repository, write beside its index, or hide a file. */
const SAFE = [
  'core.hooksPath=/dev/null',
  'core.splitIndex=false',
  'core.safecrlf=false',
  'core.sparseCheckout=false',
  'core.fsmonitor=false'
].flatMap((s) => ['-c', s])

/** A file as it was, byte for byte. A symlink only has where it points. */
export type Exact = { file: string; mode: number } | { link: string }

export interface Repo {
  /** The checkout's top level, absolute. */
  root: string
  gitDir: string
  /** Points git at the store, with the repository's own objects behind it. */
  env: Record<string, string>
  /** This checkout's part of the store. */
  dir: string
  /** The latest exact copy of each file, used again while the file stays as it is. */
  copies: Map<string, { stamp: string; copy: Exact }>
  /** Bytes copied since the store was last pruned. */
  copied: number
}

export interface Snapshot {
  tree: string
  /** Untracked files that are in the tree as they were. */
  untracked: ReadonlySet<string>
  exact: ReadonlyMap<string, Exact>
  /**
   * What was on disk that the snapshot doesn't hold: ignored files, other
   * repositories, and `skipped`. Folders end with a slash. In lower case,
   * since most Macs' disks don't tell names apart by it. Null when there was
   * too much to remember.
   */
  left: ReadonlySet<string> | null
  /** Files left out for their size, their number, or because they can't be read. */
  skipped: ReadonlySet<string>
  /** Folders that are repositories of their own, each with a slash at the end. */
  nested: readonly string[]
}

/** `slow`: git ran out of time, as it would again. `lost`: git has deleted files that `since` had. */
export type Taken =
  { ok: true; snapshot: Snapshot } | { ok: false; slow: boolean; lost?: true; error: string }

export interface TakeOptions {
  /** The snapshot before this one. Its untracked files go first when there are too many. */
  last?: Snapshot
  /**
   * The snapshot this one will be compared with. A file that only became
   * ignored in between, stopped being ignored, or grew too large would read
   * as deleted or added. So a file on disk both times is in both or neither.
   */
  since?: Snapshot
  /** Untracked files to hold at most (tests). */
  maxFiles?: number
}

const firstLine = (s: string): string => s.trim().split('\n')[0]?.trim() ?? ''
const fields = (out: string): string[] => out.split('\0').filter(Boolean)
const list = (paths: readonly string[]): string => paths.map((p) => `${p}\0`).join('')

/** GIT_ALTERNATE_OBJECT_DIRECTORIES is a colon-separated list; a quoted entry can hold a colon. */
const quoted = (p: string): string => `"${p.replace(/["\\]/g, '\\$&')}"`

function git(
  repo: Repo,
  args: string[],
  opts: { index?: string; input?: string } = {}
): Promise<GitRun> {
  return runGit(repo.root, [...SAFE, ...args], {
    timeoutMs: GIT_MS,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...repo.env, ...(opts.index ? { GIT_INDEX_FILE: opts.index } : {}) },
    ...(opts.input === undefined ? {} : { input: opts.input })
  })
}

/** Runs `step` for each item, a few at a time. */
async function each<T>(items: readonly T[], step: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values()
  const worker = async (): Promise<void> => {
    for (const item of queue) await step(item)
  }
  await Promise.all(Array.from({ length: Math.min(16, items.length) }, worker))
}

const statOf = (p: string): Promise<Stats | null> => fs.lstat(p).catch(() => null)
const isFile = (st: Stats | null): st is Stats => !!st && (st.isFile() || st.isSymbolicLink())

/** Throws unless every folder on the way to `p` that exists is a real one, inside the checkout. */
async function checkFolders(repo: Repo, p: string): Promise<void> {
  const parts = p.split('/')
  for (let i = 1; i < parts.length; i++) {
    const at = parts.slice(0, i).join('/')
    const st = await statOf(path.join(repo.root, at))
    if (!st) return
    if (!st.isDirectory()) throw new Error(`${at} isn't a folder`)
  }
}

/** The checkout `dir` is in, set up to keep its snapshots under `store`; null outside one. */
export async function openRepo(dir: string, store: string): Promise<Repo | null> {
  const r = await runGit(
    dir,
    ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-path', 'objects'],
    { timeoutMs: GIT_MS }
  )
  const [root, gitDir, objects] = r.stdout.split('\n')
  if (r.code !== 0 || !root || !gitDir || !objects) return null
  const own = path.join(store, createHash('sha256').update(root).digest('hex').slice(0, 16))
  for (const part of ['objects', 'files']) {
    await fs.mkdir(path.join(own, part), { recursive: true, mode: 0o700 })
  }
  return {
    root,
    gitDir,
    env: {
      GIT_OBJECT_DIRECTORY: path.join(own, 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: quoted(path.resolve(dir, objects))
    },
    dir: own,
    copies: new Map(),
    copied: 0
  }
}

async function withIndex<T>(fn: (index: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cockpit-index-'))
  try {
    return await fn(path.join(dir, 'index'))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

/** Starting from the repository's index means git only reads files that changed since. */
async function copyIndex(repo: Repo, index: string): Promise<void> {
  const from = path.join(repo.gitDir, 'index')
  try {
    const { mtimeMs } = await fs.stat(from)
    await fs.copyFile(from, index)
    // Git looks inside a file changed in the same moment as its index was
    // written. A copy with a later time would hide such a change.
    const at = Math.floor(mtimeMs / 1000)
    await fs.utimes(index, at, at)
  } catch {
    // A repository with nothing added yet has no index.
    await fs.rm(index, { force: true })
  }
}

/**
 * An exact copy of a file as it is now, or null when there's no file.
 * Throws when it can't be read or is too large, since then there isn't one.
 */
async function copyOf(repo: Repo, p: string): Promise<Exact | null> {
  const from = path.join(repo.root, p)
  const st = await fs.lstat(from, { bigint: true }).catch((err: unknown) => {
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return null
    throw err
  })
  if (!st || st.isDirectory()) return null
  if (st.isSymbolicLink()) return { link: await fs.readlink(from) }
  if (!st.isFile()) throw new Error(`${p} isn't a file`)
  if (st.size > BigInt(MAX_BYTES)) throw new Error(`${p} is too large`)
  const stamp = [st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':')
  const had = repo.copies.get(p)
  if (had?.stamp === stamp) return had.copy
  const file = path.join(repo.dir, 'files', randomUUID())
  await fs.copyFile(from, file)
  // The copy has the file's mode. A read-only one couldn't be cleaned up.
  await fs.chmod(file, 0o600)
  const copy = { file, mode: Number(st.mode & 0o777n) }
  repo.copies.set(p, { stamp, copy })
  repo.copied += Number(st.size)
  return copy
}

/** Whether something was at `p` that the snapshot doesn't hold, or may have been. */
export function leftOut(s: Snapshot, p: string): boolean {
  if (s.exact.has(p)) return false
  if (!s.left) return true
  const low = p.toLowerCase()
  if (s.left.has(low)) return true
  for (let i = low.indexOf('/'); i !== -1; i = low.indexOf('/', i + 1)) {
    if (s.left.has(low.slice(0, i + 1))) return true
  }
  return false
}

/** The size of each path that's a file git can read and small enough to keep. */
async function sizesOf(
  repo: Pick<Repo, 'root'>,
  paths: readonly string[]
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>()
  await each(paths, async (p) => {
    const at = path.join(repo.root, p)
    const st = await statOf(at)
    if (!isFile(st) || st.size > MAX_UNTRACKED_BYTES) return
    const readable =
      st.isSymbolicLink() ||
      (await fs.access(at, constants.R_OK).then(
        () => true,
        () => false
      ))
    if (readable) sizes.set(p, st.size)
  })
  return sizes
}

/** Which untracked files to keep: those `known` from earlier first, then the rest, within the limits. */
export async function pickUntracked(
  repo: Pick<Repo, 'root'>,
  paths: readonly string[],
  known: ReadonlySet<string>,
  max = MAX_UNTRACKED_FILES
): Promise<string[]> {
  const ordered = [...paths.filter((p) => known.has(p)), ...paths.filter((p) => !known.has(p))]
  const sizes = await sizesOf(repo, ordered.slice(0, max))
  let room = MAX_UNTRACKED_TOTAL
  return ordered.filter((p) => {
    const size = sizes.get(p)
    if (size === undefined || size > room) return false
    room -= size
    return true
  })
}

/**
 * Adds files to an index as they are on disk. One that git can't read, or
 * that vanishes meanwhile, stops it. So the list is split until such files
 * are found, and those are what comes back. Null when git gave up.
 */
async function addFiles(
  repo: Repo,
  index: string,
  paths: readonly string[]
): Promise<string[] | null> {
  const failed: string[] = []
  let splits = 0
  const add = async (some: readonly string[]): Promise<boolean> => {
    if (some.length === 0) return true
    const r = await git(repo, ['update-index', '--add', '--remove', '-z', '--stdin'], {
      index,
      input: list(some)
    })
    if (r.code === 0) return true
    if (r.code === -1 || ++splits > MAX_SPLITS) return false
    if (some.length === 1) {
      failed.push(...some)
      return true
    }
    const half = some.length >> 1
    return (await add(some.slice(0, half))) && add(some.slice(half))
  }
  return (await add(paths)) ? failed : null
}

interface RawChange {
  path: string
  change: 'add' | 'edit' | 'delete'
  /** What the first tree has. */
  mode: string
  oid: string
}

const SUBMODULE = '160000'

/** `git diff-tree -r -z --no-renames`, as what changes on the way from the first tree to the second. */
export function parseRaw(out: string): RawChange[] {
  const changes: RawChange[] = []
  const parts = out.split('\0')
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d+) (\d+) (\S+) \S+ ([A-Z])/.exec(parts[i] ?? '')
    const p = parts[i + 1]
    const [, mode, after, oid, letter] = m ?? []
    // A submodule's files aren't in the snapshot, only which commit it was on.
    if (!p || !mode || !oid || mode === SUBMODULE || after === SUBMODULE) continue
    const change = letter === 'A' ? 'add' : letter === 'D' ? 'delete' : 'edit'
    changes.push({ path: p, change, mode, oid })
  }
  return changes
}

/**
 * Finds the files that `since` has and that are still on disk, but that git
 * passed over: they're ignored now, too large, or in a repository of their
 * own. Adds each one to the index as it is, or if that can't be done, as it
 * was then. Those are `stale`.
 */
async function bringBack(
  repo: Repo,
  index: string,
  since: Snapshot,
  tree: string
): Promise<{ kept: string[]; stale: string[] } | null> {
  if (since.tree === tree) return { kept: [], stale: [] }
  const r = await git(repo, ['diff-tree', '-r', '-z', '--no-renames', since.tree, tree])
  if (r.code !== 0) return null
  const there: RawChange[] = []
  const gone = parseRaw(r.stdout).filter((c) => c.change === 'delete')
  await each(gone, async (c) => {
    // Not through a symlink that took a folder's place: that's another file.
    const reached = await checkFolders(repo, c.path).then(
      () => true,
      () => false
    )
    if (reached && isFile(await statOf(path.join(repo.root, c.path)))) there.push(c)
  })
  if (there.length === 0) return { kept: [], stale: [] }
  // A disk that ignores case still finds a renamed file under its old name.
  const names = await git(repo, ['ls-files', '-z'], { index })
  if (names.code !== 0) return null
  const now = new Set(fields(names.stdout).map((p) => p.toLowerCase()))
  const missing = there.filter((c) => !now.has(c.path.toLowerCase()))
  const fits = [
    ...(
      await sizesOf(
        repo,
        missing.map((c) => c.path)
      )
    ).keys()
  ]
  const failed = await addFiles(repo, index, fits)
  if (!failed) return null
  const kept = new Set(fits.filter((p) => !failed.includes(p)))
  const stale = missing.filter((c) => !kept.has(c.path))
  if (stale.length > 0) {
    const put = await git(repo, ['update-index', '-z', '--index-info'], {
      index,
      input: list(stale.map((c) => `${c.mode} ${c.oid}\t${c.path}`))
    })
    if (put.code !== 0) return null
  }
  return { kept: [...kept], stale: stale.map((c) => c.path) }
}

/** Takes a snapshot of the checkout as it is on disk now. */
export function takeSnapshot(
  repo: Repo,
  { last, since, maxFiles }: TakeOptions = {}
): Promise<Taken> {
  return withIndex(async (index) => {
    const fail = (r: GitRun, what: string): Taken => ({
      ok: false,
      slow: r.code === -1,
      error: r.code === -1 ? `${what} took too long` : firstLine(r.stderr) || `${what} failed`
    })
    const flag = (name: string, paths: readonly string[]): Promise<GitRun> =>
      git(repo, ['update-index', name, '-z', '--stdin'], { index, input: list(paths) })

    await copyIndex(repo, index)
    const [tracked, others, ignored] = await Promise.all([
      git(repo, ['ls-files', '-v', '-z'], { index }),
      git(repo, ['ls-files', '--others', '--exclude-standard', '-z'], { index }),
      git(repo, ['ls-files', '-o', '-i', '--exclude-standard', '--directory', '-z'], { index })
    ])
    for (const r of [tracked, others, ignored]) if (r.code !== 0) return fail(r, 'git ls-files')

    // Files git was told not to look at: ones with a change the user hides
    // from it, and ones a sparse checkout leaves out. In this copy of the
    // index it looks at them all, so the tree is what's really on disk.
    const flagged = fields(tracked.stdout)
      .filter((l) => /^[a-zS] /.test(l))
      .map((l) => l.slice(2))
    for (const name of flagged.length > 0 ? ['--no-skip-worktree', '--no-assume-unchanged'] : []) {
      const r = await flag(name, flagged)
      if (r.code !== 0) return fail(r, 'git update-index')
    }

    // The tracked files that aren't as the index has them. The first exits with 1 when there are any.
    const fresh = await git(repo, ['update-index', '-q', '--refresh'], { index })
    if (fresh.code === -1) return fail(fresh, 'git update-index')
    const diff = await git(repo, ['diff-files', '-z', '--name-only', '--no-renames'], { index })
    if (diff.code !== 0) return fail(diff, 'git diff-files')
    const changed: string[] = []
    const huge: string[] = []
    await each([...new Set(fields(diff.stdout))], async (p) => {
      const st = await statOf(path.join(repo.root, p))
      if (isFile(st)) (st.size > MAX_BYTES ? huge : changed).push(p)
    })
    if (huge.length > 0) {
      const r = await flag('--assume-unchanged', huge)
      if (r.code !== 0) return fail(r, 'git update-index')
    }
    // Exits with 1 when it couldn't read a file, having done the others.
    const added = await git(repo, ['add', '--update', '--ignore-errors'], { index })
    if (added.code !== 0 && added.code !== 1) return fail(added, 'git add')

    // A trailing slash is a repository of its own inside this one.
    const nested = fields(others.stdout).filter((p) => p.endsWith('/'))
    const loose = fields(others.stdout).filter((p) => !p.endsWith('/'))
    const wanted = loose.filter((p) => !since?.left || since.untracked.has(p) || !leftOut(since, p))
    const missed = [...wanted, ...loose.filter((p) => since?.skipped.has(p))]
    const known = (since ?? last)?.untracked ?? new Set<string>()
    const picked = await pickUntracked(repo, wanted, known, maxFiles)
    const refused = await addFiles(repo, index, picked)
    if (!refused) return { ok: false, slow: false, error: "Git couldn't read some files" }

    let tree = await git(repo, ['write-tree'], { index })
    if (tree.code !== 0) return fail(tree, 'git write-tree')
    let back: { kept: string[]; stale: string[] } | null = { kept: [], stale: [] }
    if (since) {
      back = await bringBack(repo, index, since, tree.stdout.trim())
      if (!back) {
        const error = 'Git has deleted the files from before the turn since then'
        return { ok: false, slow: false, lost: true, error }
      }
      if (back.kept.length + back.stale.length > 0) {
        tree = await git(repo, ['write-tree'], { index })
        if (tree.code !== 0) return fail(tree, 'git write-tree')
      }
    }

    const untracked = new Set([...picked, ...back.kept])
    for (const p of refused) untracked.delete(p)
    const exact = new Map<string, Exact>()
    const skipped = new Set([...huge, ...back.stale])
    await each([...new Set([...changed, ...untracked])], async (p) => {
      try {
        const copy = await copyOf(repo, p)
        if (copy) exact.set(p, copy)
        // It vanished while this ran, as a temporary file does.
        else untracked.delete(p)
      } catch {
        skipped.add(p)
      }
    })
    await each([...new Set(missed)], async (p) => {
      if (!untracked.has(p) && (await statOf(path.join(repo.root, p)))) skipped.add(p)
    })

    const left = new Set(
      [
        ...fields(ignored.stdout),
        ...nested,
        ...loose.filter((p) => !untracked.has(p)),
        ...skipped
      ].map((p) => p.toLowerCase())
    )
    // Nearly always the same as before, so the snapshots share one.
    const had = (since ?? last)?.left
    const same = had?.size === left.size && [...left].every((p) => had.has(p))
    return {
      ok: true,
      snapshot: {
        tree: tree.stdout.trim(),
        untracked,
        exact,
        left: left.size > MAX_LEFT ? null : same ? had : left,
        skipped,
        nested
      }
    }
  })
}

/** How much changed from one snapshot to another. */
export async function snapshotStat(repo: Repo, from: string, to: string): Promise<TurnStat | null> {
  if (from === to) return { files: 0, added: 0, removed: 0 }
  const r = await git(repo, ['diff-tree', '-r', '-M', '--numstat', '-z', from, to])
  return r.code === 0 ? parseNumstat(r.stdout) : null
}

/** `git diff --numstat -z`: a renamed file has an empty path, then its two names. */
export function parseNumstat(out: string): TurnStat {
  const stat: TurnStat = { files: 0, added: 0, removed: 0 }
  const parts = out.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(parts[i] ?? '')
    if (!m) continue
    stat.files++
    // Binary files have "-" for both.
    stat.added += Number(m[1]) || 0
    stat.removed += Number(m[2]) || 0
    if (m[3] === '') i += 2
  }
  return stat
}

/** Whether everything in a folder is about to be deleted. */
async function emptied(repo: Repo, dir: string, going: ReadonlySet<string>): Promise<boolean> {
  const entries = await fs
    .readdir(path.join(repo.root, dir), { withFileTypes: true })
    .catch(() => null)
  if (!entries) return false
  for (const e of entries) {
    const p = `${dir}/${e.name}`
    if (e.isDirectory() ? !(await emptied(repo, p, going)) : !going.has(p.toLowerCase())) {
      return false
    }
  }
  return true
}

/**
 * Whether something will still be at `p` once the files in `going` are
 * deleted. On a disk that ignores case, a file being renamed back is there
 * under its other name, so names are compared without it.
 */
async function occupied(repo: Repo, p: string, going: ReadonlySet<string>): Promise<boolean> {
  const parts = p.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join('/')
    if (going.has(at.toLowerCase())) return false
    const st = await statOf(path.join(repo.root, at))
    if (!st) return false
    if (st.isDirectory()) {
      if (i === parts.length) return !(await emptied(repo, at, going))
    } else return true
  }
  return true
}

/** Whether the file at `p` now is byte for byte what `was` has. */
async function unchanged(repo: Repo, p: string, was: Exact): Promise<boolean> {
  const at = path.join(repo.root, p)
  try {
    if ('link' in was) return (await fs.readlink(at)) === was.link
    const [a, b] = await Promise.all([fs.lstat(at), fs.stat(was.file)])
    if (!a.isFile() || a.size !== b.size) return false
    return (await fs.readFile(at)).equals(await fs.readFile(was.file))
  } catch {
    return false
  }
}

/** Of the paths, those that go through a filter whose way back may not give the same bytes. */
async function filtered(repo: Repo, tree: string, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  return withIndex(async (index) => {
    const read = await git(repo, ['read-tree', tree], { index })
    const r = await git(repo, ['check-attr', '--cached', '-z', '--stdin', 'filter'], {
      index,
      input: list(paths)
    })
    // Better to leave them all alone than to guess.
    if (read.code !== 0 || r.code !== 0) return new Set(paths)
    const found = new Map<string, string>()
    const out = r.stdout.split('\0')
    for (let i = 0; i + 2 < out.length; i += 3) {
      const [p = '', , name = ''] = out.slice(i, i + 3)
      // Git LFS stores the whole file, so its way back is exact.
      if (!['unspecified', 'unset', 'lfs'].includes(name)) found.set(p, name)
    }
    if (found.size === 0) return new Set()
    // A filter does nothing until it's set up in the user's config.
    const set = await git(repo, ['config', '-z', '--name-only', '--get-regexp', '^filter\\.'])
    return new Set(
      [...found]
        .filter(([, n]) => fields(set.stdout).some((k) => k.startsWith(`filter.${n}.`)))
        .map(([p]) => p)
    )
  })
}

/** What it takes to go from the files as they are (`now`, just taken) back to `target`. */
export async function planRestore(
  repo: Repo,
  now: Snapshot,
  target: Snapshot
): Promise<RestorePlan | null> {
  const [r, names] = await Promise.all([
    git(repo, ['diff-tree', '-r', '-z', '--no-renames', now.tree, target.tree]),
    git(repo, ['ls-tree', '-r', '-z', '--name-only', target.tree])
  ])
  if (r.code !== 0 || names.code !== 0) return null
  const changes = new Map(parseRaw(r.stdout).map((c) => [c.path, c.change]))
  // Git can see two files as the same when only their line endings differ.
  for (const [p, was] of target.exact) {
    if (changes.has(p) || now.exact.get(p) === was) continue
    if (!(await unchanged(repo, p, was))) changes.set(p, 'edit')
  }

  const then = new Map(fields(names.stdout).map((p) => [p.toLowerCase(), p]))
  const remove: string[] = []
  const blocked: string[] = []
  for (const [p, change] of changes) {
    if (change !== 'delete') continue
    // On a disk that ignores case, a name that differs only by that is the same file.
    const twin = then.get(p.toLowerCase())
    const wasThere = leftOut(target, p) || (twin !== undefined && !changes.has(twin))
    ;(wasThere || now.skipped.has(p) ? blocked : remove).push(p)
  }

  const going = new Set(remove.map((p) => p.toLowerCase()))
  const wanted = [...changes].filter(([, change]) => change !== 'delete')
  const fromGit = wanted.map(([p]) => p).filter((p) => !target.exact.has(p))
  const unsure = await filtered(repo, target.tree, fromGit)
  const write: string[] = []
  for (const [p, change] of wanted) {
    const unknown = target.skipped.has(p) || now.skipped.has(p) || unsure.has(p)
    const inTheWay = !unknown && change === 'add' && (await occupied(repo, p, going))
    ;(unknown || inTheWay ? blocked : write).push(p)
  }

  // Made since, and there's no copy of them to delete them by.
  for (const p of [...now.skipped, ...now.nested]) {
    const wasThere = then.has(p.toLowerCase()) || leftOut(target, p)
    if (!wasThere && !blocked.includes(p)) blocked.push(p)
  }
  return { write, remove, blocked }
}

export interface Applied {
  /** What each file that was touched held just before, or null where there was none. */
  had: Map<string, Exact | null>
  /** Files that couldn't be written or deleted. */
  failed: string[]
}

/** Moves a prepared file into place, in one step so nothing sees half of it. */
async function moveTo(from: string, dest: string): Promise<void> {
  if ((await statOf(dest))?.isDirectory()) await fs.rmdir(dest)
  try {
    await fs.rename(from, dest)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    // The checkout is on another disk than the store.
    const near = `${dest}.${randomUUID().slice(0, 8)}`
    try {
      const st = await fs.lstat(from)
      if (st.isSymbolicLink()) await fs.symlink(await fs.readlink(from), near)
      else {
        await fs.copyFile(from, near)
        await fs.chmod(near, st.mode & 0o777)
      }
      await fs.rename(near, dest)
    } finally {
      await fs.rm(near, { force: true })
    }
  }
}

/** Carries out a plan made for `target`. A file that can't be done doesn't stop the others. */
export async function applyRestore(
  repo: Repo,
  target: Snapshot,
  plan: RestorePlan
): Promise<Applied> {
  const had = new Map<string, Exact | null>()
  const failed: string[] = []
  const stage = await fs.mkdtemp(path.join(repo.dir, 'stage-'))
  const attempt = async (p: string, step: (dest: string) => Promise<void>): Promise<void> => {
    try {
      await checkFolders(repo, p)
      // Read now, not when the plan was made, so nothing written since is lost.
      had.set(p, await copyOf(repo, p))
      await step(path.join(repo.root, p))
    } catch {
      failed.push(p)
    }
  }
  try {
    const fromGit = plan.write.filter((p) => !target.exact.has(p))
    if (fromGit.length > 0) {
      await withIndex(async (index) => {
        await git(repo, ['read-tree', target.tree], { index })
        // One it can't write is found missing below.
        await git(repo, ['checkout-index', `--prefix=${stage}/git/`, '-z', '--stdin'], {
          index,
          input: list(fromGit)
        })
      })
    }

    for (const p of plan.remove) {
      await attempt(p, async (dest) => {
        await fs.rm(dest, { force: true })
        // Folders that only held files made since go with them.
        for (let dir = path.dirname(p); dir !== '.'; dir = path.dirname(dir)) {
          const gone = await fs.rmdir(path.join(repo.root, dir)).then(
            () => true,
            () => false
          )
          if (!gone) break
        }
      })
    }

    for (const p of plan.write) {
      await attempt(p, async (dest) => {
        const was = target.exact.get(p)
        const from = was ? path.join(stage, randomUUID()) : path.join(stage, 'git', p)
        if (was && 'link' in was) await fs.symlink(was.link, from)
        else if (was) {
          await fs.copyFile(was.file, from)
          await fs.chmod(from, was.mode)
        } else {
          const st = await fs.lstat(from)
          const now = had.get(p)
          if (st.isFile() && now && 'mode' in now) {
            // Git knows only whether a file can be run; the rest stays as it is.
            const runs = (st.mode & 0o111) !== 0
            const mode = runs ? now.mode | ((now.mode & 0o444) >> 2) : now.mode & ~0o111
            await fs.chmod(from, mode)
          }
        }
        await fs.mkdir(path.dirname(dest), { recursive: true })
        await moveTo(from, dest)
      })
    }
  } finally {
    await fs.rm(stage, { recursive: true, force: true })
  }
  return { had, failed }
}

/** Whether a merge, rebase, or the like is partway through, when putting files back would confuse it. */
export async function midMerge(repo: Repo): Promise<boolean> {
  const marks = ['rebase-merge', 'rebase-apply', 'sequencer']
  for (const name of [...marks, 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    if (await statOf(path.join(repo.gitDir, name))) return true
  }
  return false
}

export async function currentBranch(repo: Repo): Promise<string | null> {
  const r = await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  return r.code === 0 ? r.stdout.trim() || null : null
}

/** How much room the checkout's part of the store takes, in bytes. */
export async function storeSize(repo: Repo): Promise<number> {
  let total = 0
  const add = async (dir: string): Promise<void> => {
    await each(await fs.readdir(dir, { withFileTypes: true }), async (e) => {
      const at = path.join(dir, e.name)
      if (e.isDirectory()) await add(at)
      else {
        const st = await statOf(at)
        total += st?.size ?? 0
      }
    })
  }
  await add(repo.dir)
  return total
}

/** Deletes the parts of the store that none of the snapshots in `keep` needs. */
export async function pruneStore(repo: Repo, keep: readonly Snapshot[]): Promise<void> {
  const files = new Set<string>()
  for (const s of keep) for (const e of s.exact.values()) if ('file' in e) files.add(e.file)
  for (const [p, { copy }] of repo.copies) {
    if ('file' in copy && !files.has(copy.file)) repo.copies.delete(p)
  }
  const copies = path.join(repo.dir, 'files')
  await each(await fs.readdir(copies), async (name) => {
    const at = path.join(copies, name)
    if (!files.has(at)) await fs.rm(at, { force: true })
  })

  const needed = new Set<string>()
  const trees = [...new Set(keep.map((s) => s.tree))]
  if (trees.length > 0) {
    const reached = await git(
      repo,
      ['rev-list', '--objects', '--no-object-names', '--missing=allow-any', '--stdin'],
      { input: trees.map((t) => `${t}\n`).join('') }
    )
    if (reached.code !== 0) return
    for (const oid of reached.stdout.split('\n')) needed.add(oid)
  }
  const objects = path.join(repo.dir, 'objects')
  const folders = (await fs.readdir(objects)).filter((n) => /^[0-9a-f]{2}$/.test(n))
  await each(folders, async (folder) => {
    for (const rest of await fs.readdir(path.join(objects, folder))) {
      if (!/^[0-9a-f]{38,62}$/.test(rest) || needed.has(folder + rest)) continue
      await fs.rm(path.join(objects, folder, rest), { force: true })
    }
  })
}
