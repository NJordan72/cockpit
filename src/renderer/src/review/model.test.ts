import { describe, expect, it } from 'bun:test'
import type { PaneSession } from '@shared/ipc'
import type { DiffFile, DiffLine, ReviewDiff } from '@shared/review'
import type { TaskInfo } from '@shared/tasks'
import { findReviewPane, makeReviewPane } from '../layout/model'
import {
  buildLineExcerpt,
  collectHunkTargets,
  filterDiffFiles,
  findMatchingDiffFile,
  isEditableElement,
  NARROW_PANE_PX,
  nextFileIndex,
  notifyReviewFocus,
  resolveLineRange,
  resolveSidebarOpen,
  reviewDiffEqual,
  reviewDiffFingerprint,
  reviewHandOffChoices,
  sameReviewDir,
  soleAgentInDir,
  stepHunkTarget,
  subscribeReviewFocus
} from './model'

const session = (over: Partial<PaneSession> = {}): PaneSession => ({
  id: 'p1',
  tabId: 't1',
  presetId: 'claude',
  name: 'Claude Code',
  title: null,
  agent: 'claude',
  cwd: '~/dev/repo',
  branch: null,
  status: 'idle',
  focused: false,
  since: 0,
  tokens: null,
  message: null,
  labels: [],
  background: null,
  activeMs: 0,
  toolCalls: 0,
  model: null,
  ports: [],
  ...over
})

const task = (over: Partial<TaskInfo> = {}): TaskInfo => ({
  path: '~/.cockpit/worktrees/repo/feat-x',
  repo: '~/dev/repo',
  branch: 'feat/x',
  head: 'abc1234',
  changed: 1,
  unpushed: 0,
  pr: null,
  prError: null,
  inPr: false,
  createdAt: 0,
  ...over
})

describe('reviewHandOffChoices & soleAgentInDir', () => {
  it('puts the worktree agent first, then other agents, then a fresh agent', () => {
    const t = task()
    const inTask = session({ id: 'p-task', cwd: t.path, status: 'working' })
    const other = session({ id: 'p-other', cwd: '~/dev/other', name: 'Codex', agent: 'codex' })
    const exited = session({ id: 'p-dead', cwd: t.path, status: 'exited' })

    expect(soleAgentInDir(t.path, [inTask, other, exited], [t])?.id).toBe('p-task')

    const groups = reviewHandOffChoices(t.path, 'feat/x', [inTask, other, exited], [t])
    expect(groups).toHaveLength(3)
    expect(groups[0]?.[0]?.target).toEqual({ kind: 'pane', paneId: 'p-task' })
    expect(groups[0]?.[0]?.label).toContain('working')
    expect(groups[1]?.[0]?.target).toEqual({ kind: 'pane', paneId: 'p-other' })
    expect(groups[2]?.[0]?.target).toEqual({ kind: 'newSession', cwd: t.path })
  })

  it('offers a new agent in the task when none is running in it', () => {
    const t = task()
    expect(soleAgentInDir(t.path, [], [t])).toBeNull()
    const groups = reviewHandOffChoices(t.path, 'feat/x', [], [t])
    expect(groups[0]?.[0]?.target).toEqual({ kind: 'task', path: t.path })
  })
})

describe('buildLineExcerpt & resolveLineRange', () => {
  const lines: DiffLine[] = [
    { kind: 'context', oldLine: 10, newLine: 10, text: 'const a = 1' },
    { kind: 'del', oldLine: 11, newLine: null, text: 'const b = 2' },
    { kind: 'add', oldLine: null, newLine: 11, text: 'const b = 3' },
    { kind: 'add', oldLine: null, newLine: 12, text: 'const c = 4' }
  ]

  it('builds diff-prefixed excerpts regardless of selection direction', () => {
    expect(buildLineExcerpt(lines, 3, 1)).toBe('-const b = 2\n+const b = 3\n+const c = 4')
  })

  it('resolves new-side ranges when any new line is included, else old-side', () => {
    expect(resolveLineRange(lines, 1, 3)).toEqual({ startLine: 11, endLine: 12, side: 'new' })
    expect(resolveLineRange(lines, 1, 1)).toEqual({ startLine: 11, endLine: 11, side: 'old' })
  })
})

describe('findReviewPane', () => {
  it('finds an existing review pane by directory', () => {
    const p1 = makeReviewPane({ dir: '~/dev/a', branch: 'feat/a' })
    const p2 = makeReviewPane({ dir: '~/dev/b' })
    const tabs = [
      { id: 't1', root: p1 },
      { id: 't2', root: p2 }
    ]
    expect(findReviewPane(tabs, '~/dev/a')).toEqual({ tabId: 't1', paneId: p1.id })
    expect(findReviewPane(tabs, '~/dev/c')).toBeNull()
  })
})

const diffFile = (over: Partial<DiffFile> = {}): DiffFile => ({
  path: 'src/a.ts',
  oldPath: null,
  status: 'modified',
  binary: false,
  added: 1,
  removed: 0,
  totalLines: 2,
  truncated: false,
  hunks: [
    {
      header: '@@ -1,1 +1,2 @@ function init()',
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 2,
      lines: [
        { kind: 'context', oldLine: 1, newLine: 1, text: 'const x = 1' },
        { kind: 'add', oldLine: null, newLine: 2, text: 'const y = 2' }
      ]
    }
  ],
  ...over
})

const reviewDiff = (over: Partial<ReviewDiff> = {}): ReviewDiff => ({
  root: '~/dev/repo',
  branch: 'feat/polish',
  base: 'origin/main',
  mergeBase: 'abc1234',
  files: [diffFile()],
  totalAdded: 1,
  totalRemoved: 0,
  truncated: false,
  fetchedAt: 1_000,
  ...over
})

describe('reviewDiffFingerprint & reviewDiffEqual', () => {
  it('treats identical diffs with different fetchedAt timestamps as equal', () => {
    const a = reviewDiff({ fetchedAt: 1_000 })
    const b = reviewDiff({ fetchedAt: 99_000 })
    expect(reviewDiffFingerprint(a)).toBe(reviewDiffFingerprint(b))
    expect(reviewDiffEqual(a, b)).toBe(true)
  })

  it('detects changes in metadata, file stats, hunk headers, or line content', () => {
    const base = reviewDiff()
    const branchChanged = reviewDiff({ branch: 'feat/other' })
    const lineChanged = reviewDiff({
      files: [
        diffFile({
          hunks: [
            {
              header: '@@ -1,1 +1,2 @@ function init()',
              oldStart: 1,
              oldCount: 1,
              newStart: 1,
              newCount: 2,
              lines: [
                { kind: 'context', oldLine: 1, newLine: 1, text: 'const x = 1' },
                { kind: 'add', oldLine: null, newLine: 2, text: 'const y = 3' }
              ]
            }
          ]
        })
      ]
    })
    const statusChanged = reviewDiff({ files: [diffFile({ status: 'added' })] })
    const extraFile = reviewDiff({
      files: [diffFile(), diffFile({ path: 'src/b.ts' })],
      totalAdded: 2
    })

    for (const other of [branchChanged, lineChanged, statusChanged, extraFile]) {
      expect(reviewDiffEqual(base, other)).toBe(false)
      expect(reviewDiffFingerprint(base)).not.toBe(reviewDiffFingerprint(other))
    }
    expect(reviewDiffEqual(null, base)).toBe(false)
    expect(reviewDiffEqual(null, null)).toBe(true)
  })
})

describe('resolveSidebarOpen', () => {
  it('auto-collapses below NARROW_PANE_PX and respects manual overrides', () => {
    expect(resolveSidebarOpen(0, null)).toBe(true)
    expect(resolveSidebarOpen(NARROW_PANE_PX - 1, null)).toBe(false)
    expect(resolveSidebarOpen(NARROW_PANE_PX, null)).toBe(true)
    expect(resolveSidebarOpen(420, true)).toBe(true)
    expect(resolveSidebarOpen(1200, false)).toBe(false)
  })
})

describe('filterDiffFiles & findMatchingDiffFile', () => {
  const files: DiffFile[] = [
    diffFile({ path: 'src/review/ReviewPane.tsx' }),
    diffFile({
      path: 'src/panels/PrPanel.tsx',
      oldPath: 'src/panels/PullRequests.tsx',
      hunks: [
        {
          header: '@@ -10,2 +10,3 @@ export function PrPanel',
          oldStart: 10,
          oldCount: 2,
          newStart: 10,
          newCount: 3,
          lines: [{ kind: 'add', oldLine: null, newLine: 11, text: 'const reqId = ++reads' }]
        }
      ]
    })
  ]

  it('filters by path, oldPath, hunk header, and line text case-insensitively', () => {
    expect(filterDiffFiles(files, '')).toBe(files)
    expect(filterDiffFiles(files, '   ')).toBe(files)
    expect(filterDiffFiles(files, 'reviewpane').map((f) => f.path)).toEqual([
      'src/review/ReviewPane.tsx'
    ])
    expect(filterDiffFiles(files, 'pullrequests').map((f) => f.path)).toEqual([
      'src/panels/PrPanel.tsx'
    ])
    expect(filterDiffFiles(files, 'REQID').map((f) => f.path)).toEqual(['src/panels/PrPanel.tsx'])
    expect(filterDiffFiles(files, 'nomatch')).toEqual([])
  })

  it('matches exact and suffix file paths', () => {
    expect(findMatchingDiffFile(files, 'src/panels/PrPanel.tsx')?.path).toBe(
      'src/panels/PrPanel.tsx'
    )
    expect(findMatchingDiffFile(files, 'PrPanel.tsx')?.path).toBe('src/panels/PrPanel.tsx')
    expect(findMatchingDiffFile(files, '/abs/repo/src/review/ReviewPane.tsx')?.path).toBe(
      'src/review/ReviewPane.tsx'
    )
    expect(findMatchingDiffFile(files, 'missing.ts')).toBeNull()
  })
})

describe('file & hunk keyboard navigation', () => {
  const files: DiffFile[] = [
    diffFile({
      path: 'a.ts',
      hunks: [
        { header: '@@ -1 +1 @@', oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [] },
        { header: '@@ -20 +20 @@', oldStart: 20, oldCount: 1, newStart: 20, newCount: 1, lines: [] }
      ]
    }),
    diffFile({ path: 'logo.png', binary: true, hunks: [] }),
    diffFile({
      path: 'b.ts',
      hunks: [
        { header: '@@ -5 +5 @@', oldStart: 5, oldCount: 1, newStart: 5, newCount: 1, lines: [] }
      ]
    })
  ]

  it('steps file indices with clamping and sensible defaults from unset', () => {
    expect(nextFileIndex(-1, 0, 1)).toBe(-1)
    expect(nextFileIndex(-1, 3, 1)).toBe(0)
    expect(nextFileIndex(-1, 3, -1)).toBe(2)
    expect(nextFileIndex(0, 3, 1)).toBe(1)
    expect(nextFileIndex(2, 3, 1)).toBe(2)
    expect(nextFileIndex(0, 3, -1)).toBe(0)
    expect(nextFileIndex(2, 3, -1)).toBe(1)
  })

  it('collects non-binary hunk targets and steps across files', () => {
    const targets = collectHunkTargets(files)
    expect(targets.map((t) => t.key)).toEqual(['a.ts:0', 'a.ts:1', 'b.ts:0'])

    expect(stepHunkTarget(targets, null, 1)?.key).toBe('a.ts:0')
    expect(stepHunkTarget(targets, null, -1)?.key).toBe('b.ts:0')
    expect(stepHunkTarget(targets, 'a.ts:0', 1)?.key).toBe('a.ts:1')
    expect(stepHunkTarget(targets, 'a.ts:1', 1)?.key).toBe('b.ts:0')
    expect(stepHunkTarget(targets, 'b.ts:0', 1)?.key).toBe('b.ts:0')
    expect(stepHunkTarget(targets, 'b.ts:0', -1)?.key).toBe('a.ts:1')
    expect(stepHunkTarget(targets, 'a.ts:0', -1)?.key).toBe('a.ts:0')
    // Starts at active file when no hunk is active yet.
    expect(stepHunkTarget(targets, null, 1, 'b.ts')?.key).toBe('b.ts:0')
    expect(stepHunkTarget(targets, null, -1, 'a.ts')?.key).toBe('a.ts:1')
    expect(stepHunkTarget([], null, 1)).toBeNull()
  })

  it('identifies editable controls so typing in comments does not trigger shortcuts', () => {
    expect(isEditableElement({ tagName: 'TEXTAREA' })).toBe(true)
    expect(isEditableElement({ tagName: 'input' })).toBe(true)
    expect(isEditableElement({ tagName: 'SELECT' })).toBe(true)
    expect(isEditableElement({ tagName: 'DIV', isContentEditable: true })).toBe(true)
    expect(isEditableElement({ tagName: 'DIV', isContentEditable: false })).toBe(false)
    expect(isEditableElement({ tagName: 'BUTTON' })).toBe(false)
    expect(isEditableElement(null)).toBe(false)
  })

  it('broadcasts repeat file focus requests with increasing sequence numbers', () => {
    const received: { dir: string; file: string; seq: number }[] = []
    const off = subscribeReviewFocus((ev) => received.push(ev))
    notifyReviewFocus('~/dev/repo/', 'src/a.ts')
    notifyReviewFocus('~/dev/repo', 'src/a.ts')
    off()
    notifyReviewFocus('~/dev/repo', 'src/a.ts')

    expect(received).toHaveLength(2)
    expect(received[0]?.file).toBe('src/a.ts')
    expect(received[1]?.file).toBe('src/a.ts')
    expect((received[1]?.seq ?? 0) > (received[0]?.seq ?? 0)).toBe(true)
    expect(sameReviewDir('~/dev/repo/', '~/dev/repo')).toBe(true)
    expect(sameReviewDir('~/dev/a', '~/dev/b')).toBe(false)
  })
})
