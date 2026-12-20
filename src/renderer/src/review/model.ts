// Pure helpers for the diff review pane: choosing which agent pane receives
// comments, building line-range excerpts, diff equality/fingerprinting, and
// keyboard file/hunk navigation.
import type { PaneSession } from '@shared/ipc'
import type { DiffFile, DiffLine, ReviewDiff } from '@shared/review'
import type { TaskInfo } from '@shared/tasks'
import type { HandOffChoice } from '../prs/model'

/** Width below which the file sidebar auto-collapses unless manually toggled. */
export const NARROW_PANE_PX = 680

const inside = (cwd: string, dir: string): boolean => cwd === dir || cwd.startsWith(`${dir}/`)

const running = (s: PaneSession): boolean => s.agent !== null && s.status !== 'exited'

/** Whether the file sidebar should be shown for the pane's width and manual override. */
export function resolveSidebarOpen(widthPx: number, userOverride: boolean | null): boolean {
  if (userOverride !== null) return userOverride
  if (widthPx <= 0) return true
  return widthPx >= NARROW_PANE_PX
}

const FNV_OFFSET = 0x811c9dc5
const FNV_PRIME = 0x01000193

function hashInt(h: number, n: number): number {
  let x = (h ^ (n & 0xff)) >>> 0
  x = Math.imul(x, FNV_PRIME) >>> 0
  x = (x ^ ((n >>> 8) & 0xff)) >>> 0
  x = Math.imul(x, FNV_PRIME) >>> 0
  x = (x ^ ((n >>> 16) & 0xff)) >>> 0
  x = Math.imul(x, FNV_PRIME) >>> 0
  x = (x ^ ((n >>> 24) & 0xff)) >>> 0
  return Math.imul(x, FNV_PRIME) >>> 0
}

function hashStr(h: number, s: string | null): number {
  if (s === null) return hashInt(h, -1)
  let x = hashInt(h, s.length)
  for (let i = 0; i < s.length; i++) {
    x = (x ^ s.charCodeAt(i)) >>> 0
    x = Math.imul(x, FNV_PRIME) >>> 0
  }
  return x
}

/**
 * Lightweight content fingerprint for a ReviewDiff, ignoring `fetchedAt`.
 * Used to short-circuit redundant poll updates before deep equality checking.
 */
export function reviewDiffFingerprint(diff: ReviewDiff): string {
  let h = FNV_OFFSET
  h = hashStr(h, diff.root)
  h = hashStr(h, diff.branch)
  h = hashStr(h, diff.base)
  h = hashStr(h, diff.mergeBase)
  h = hashInt(h, diff.totalAdded)
  h = hashInt(h, diff.totalRemoved)
  h = hashInt(h, diff.truncated ? 1 : 0)
  h = hashInt(h, diff.files.length)
  for (const file of diff.files) {
    h = hashStr(h, file.path)
    h = hashStr(h, file.oldPath)
    h = hashStr(h, file.status)
    h = hashInt(h, (file.binary ? 1 : 0) | (file.truncated ? 2 : 0))
    h = hashInt(h, file.added)
    h = hashInt(h, file.removed)
    h = hashInt(h, file.totalLines)
    h = hashInt(h, file.hunks.length)
    for (const hunk of file.hunks) {
      h = hashStr(h, hunk.header)
      h = hashInt(h, hunk.oldStart)
      h = hashInt(h, hunk.oldCount)
      h = hashInt(h, hunk.newStart)
      h = hashInt(h, hunk.newCount)
      h = hashInt(h, hunk.lines.length)
      for (const line of hunk.lines) {
        h = hashStr(h, line.kind)
        h = hashInt(h, line.oldLine ?? -1)
        h = hashInt(h, line.newLine ?? -1)
        h = hashStr(h, line.text)
      }
    }
  }
  return `${diff.files.length}:${diff.totalAdded}:${diff.totalRemoved}:${h.toString(36)}`
}

/** Exact content equality for two ReviewDiff snapshots, ignoring `fetchedAt`. */
export function reviewDiffEqual(a: ReviewDiff | null, b: ReviewDiff | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (
    a.root !== b.root ||
    a.branch !== b.branch ||
    a.base !== b.base ||
    a.mergeBase !== b.mergeBase ||
    a.totalAdded !== b.totalAdded ||
    a.totalRemoved !== b.totalRemoved ||
    a.truncated !== b.truncated ||
    a.files.length !== b.files.length
  ) {
    return false
  }
  for (let i = 0; i < a.files.length; i++) {
    const fa = a.files[i]
    const fb = b.files[i]
    if (!fa || !fb) return false
    if (
      fa.path !== fb.path ||
      fa.oldPath !== fb.oldPath ||
      fa.status !== fb.status ||
      fa.binary !== fb.binary ||
      fa.added !== fb.added ||
      fa.removed !== fb.removed ||
      fa.totalLines !== fb.totalLines ||
      fa.truncated !== fb.truncated ||
      fa.hunks.length !== fb.hunks.length
    ) {
      return false
    }
    for (let j = 0; j < fa.hunks.length; j++) {
      const ha = fa.hunks[j]
      const hb = fb.hunks[j]
      if (!ha || !hb) return false
      if (
        ha.header !== hb.header ||
        ha.oldStart !== hb.oldStart ||
        ha.oldCount !== hb.oldCount ||
        ha.newStart !== hb.newStart ||
        ha.newCount !== hb.newCount ||
        ha.lines.length !== hb.lines.length
      ) {
        return false
      }
      for (let k = 0; k < ha.lines.length; k++) {
        const la = ha.lines[k]
        const lb = hb.lines[k]
        if (!la || !lb) return false
        if (
          la.kind !== lb.kind ||
          la.oldLine !== lb.oldLine ||
          la.newLine !== lb.newLine ||
          la.text !== lb.text
        ) {
          return false
        }
      }
    }
  }
  return true
}

/** Find a file in a diff matching an exact or suffix path from Activity Git/Files. */
export function findMatchingDiffFile(
  files: readonly DiffFile[],
  focusFile: string
): DiffFile | null {
  return (
    files.find((f) => f.path === focusFile) ??
    files.find((f) => focusFile.endsWith(`/${f.path}`) || f.path.endsWith(`/${focusFile}`)) ??
    null
  )
}

export interface ReviewFocusEvent {
  dir: string
  file: string
  seq: number
}

type ReviewFocusListener = (event: ReviewFocusEvent) => void

const focusListeners = new Set<ReviewFocusListener>()
let focusSeq = 0

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') : p)

export function sameReviewDir(a: string, b: string): boolean {
  return trimSlash(a) === trimSlash(b)
}

/**
 * Notify any mounted ReviewPane showing `dir` to scroll to `file`, even when
 * clicking the exact same file again after scrolling away.
 */
export function notifyReviewFocus(dir: string, file: string): void {
  const event: ReviewFocusEvent = { dir, file, seq: ++focusSeq }
  for (const listener of focusListeners) listener(event)
}

export function subscribeReviewFocus(listener: ReviewFocusListener): () => void {
  focusListeners.add(listener)
  return () => {
    focusListeners.delete(listener)
  }
}

/** True when `file` matches a case-insensitive query against its path, oldPath, or diff content. */
export function matchesDiffQuery(file: DiffFile, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  if (file.path.toLowerCase().includes(q)) return true
  if (file.oldPath?.toLowerCase().includes(q)) return true
  for (const hunk of file.hunks) {
    if (hunk.header.toLowerCase().includes(q)) return true
    for (const line of hunk.lines) {
      if (line.text.toLowerCase().includes(q)) return true
    }
  }
  return false
}

export function filterDiffFiles(files: readonly DiffFile[], query: string): readonly DiffFile[] {
  if (!query.trim()) return files
  return files.filter((f) => matchesDiffQuery(f, query))
}

/** Step a file index forward (`1`) or backward (`-1`), clamped to `[0, count - 1]`. */
export function nextFileIndex(current: number, count: number, delta: 1 | -1): number {
  if (count <= 0) return -1
  if (current < 0 || current >= count) return delta > 0 ? 0 : count - 1
  return Math.max(0, Math.min(count - 1, current + delta))
}

export interface HunkTarget {
  filePath: string
  fileIndex: number
  hunkIndex: number
  key: string
}

export const hunkKey = (filePath: string, hunkIndex: number): string =>
  `${filePath}:${String(hunkIndex)}`

/** Flatten all non-binary diff hunks across `files` in reading order. */
export function collectHunkTargets(files: readonly DiffFile[]): HunkTarget[] {
  const out: HunkTarget[] = []
  for (const [fileIndex, file] of files.entries()) {
    if (file.binary) continue
    for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) {
      out.push({
        filePath: file.path,
        fileIndex,
        hunkIndex,
        key: hunkKey(file.path, hunkIndex)
      })
    }
  }
  return out
}

/** Step to the next (`1`) or previous (`-1`) hunk target across the visible diff. */
export function stepHunkTarget(
  targets: readonly HunkTarget[],
  currentKey: string | null,
  delta: 1 | -1,
  activeFilePath: string | null = null
): HunkTarget | null {
  if (targets.length === 0) return null
  if (currentKey !== null) {
    const idx = targets.findIndex((t) => t.key === currentKey)
    if (idx !== -1) {
      const nextIdx = Math.max(0, Math.min(targets.length - 1, idx + delta))
      return targets[nextIdx] ?? null
    }
  }
  if (activeFilePath !== null) {
    const inFile = targets.filter((t) => t.filePath === activeFilePath)
    if (inFile.length > 0) {
      return (delta > 0 ? inFile[0] : inFile[inFile.length - 1]) ?? null
    }
  }
  return (delta > 0 ? targets[0] : targets[targets.length - 1]) ?? null
}

/** True when keyboard focus is inside a text-entry control where single-key shortcuts must not fire. */
export function isEditableElement(
  el: { tagName?: string; isContentEditable?: boolean } | null | undefined
): boolean {
  if (!el) return false
  if (el.isContentEditable) return true
  const tag = el.tagName?.toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

/**
 * Where review comments can be sent, in menu groups:
 * 1. Running agent panes in the reviewed worktree/directory (or a new agent in its task).
 * 2. Other running agent panes.
 * 3. A new agent tab in the reviewed directory.
 */
export function reviewHandOffChoices(
  dir: string,
  branch: string | null,
  sessions: readonly PaneSession[],
  tasks: readonly TaskInfo[]
): HandOffChoice[][] {
  const task = tasks.find((t) => inside(dir, t.path)) ?? null
  const scope = task?.path ?? dir
  const inScope = sessions.filter((s) => running(s) && inside(s.cwd, scope))
  const own: HandOffChoice[] = inScope.map((s) => ({
    label: `${s.title ?? s.name}${branch ? ` (${branch})` : ''}${s.status === 'working' ? ' · working' : ''}`,
    target: { kind: 'pane', paneId: s.id }
  }))
  if (task && inScope.length === 0) {
    own.push({
      label: `New agent in task${branch ? ` ${branch}` : ''}`,
      target: { kind: 'task', path: task.path }
    })
  }
  const others = sessions
    .filter((s) => running(s) && !inScope.includes(s))
    .map((s): HandOffChoice => ({
      label: `${s.title ?? s.name} · ${s.cwd}`,
      target: { kind: 'pane', paneId: s.id }
    }))
  const fresh: HandOffChoice[] = [
    { label: `New agent in ${dir}`, target: { kind: 'newSession', cwd: dir } }
  ]
  return [own, others, fresh].filter((g) => g.length > 0)
}

/** The single obvious running agent pane in `dir` (or its task), or null if 0 or >1. */
export function soleAgentInDir(
  dir: string,
  sessions: readonly PaneSession[],
  tasks: readonly TaskInfo[]
): PaneSession | null {
  const task = tasks.find((t) => inside(dir, t.path)) ?? null
  const scope = task?.path ?? dir
  const matches = sessions.filter((s) => running(s) && inside(s.cwd, scope))
  return matches.length === 1 ? (matches[0] ?? null) : null
}

/** Build a diff-prefixed excerpt for lines [fromIdx..toIdx] within a hunk. */
export function buildLineExcerpt(
  lines: readonly DiffLine[],
  fromIdx: number,
  toIdx: number
): string {
  const lo = Math.max(0, Math.min(fromIdx, toIdx))
  const hi = Math.min(lines.length - 1, Math.max(fromIdx, toIdx))
  const out: string[] = []
  for (let i = lo; i <= hi; i++) {
    const l = lines[i]
    if (!l || l.kind === 'meta') continue
    const prefix = l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '
    out.push(`${prefix}${l.text}`)
  }
  return out.join('\n')
}

/** Resolve the 1-based start/end line numbers and side for a hunk line range. */
export function resolveLineRange(
  lines: readonly DiffLine[],
  fromIdx: number,
  toIdx: number
): { startLine: number; endLine: number; side: 'new' | 'old' } | null {
  const lo = Math.max(0, Math.min(fromIdx, toIdx))
  const hi = Math.min(lines.length - 1, Math.max(fromIdx, toIdx))
  const slice = lines.slice(lo, hi + 1).filter((l) => l.kind !== 'meta')
  if (slice.length === 0) return null
  const newNums = slice.map((l) => l.newLine).filter((n): n is number => n !== null)
  if (newNums.length > 0) {
    return {
      startLine: Math.min(...newNums),
      endLine: Math.max(...newNums),
      side: 'new'
    }
  }
  const oldNums = slice.map((l) => l.oldLine).filter((n): n is number => n !== null)
  if (oldNums.length > 0) {
    return {
      startLine: Math.min(...oldNums),
      endLine: Math.max(...oldNums),
      side: 'old'
    }
  }
  return null
}
