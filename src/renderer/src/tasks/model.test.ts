import { describe, expect, it } from 'bun:test'
import type { PaneSession } from '@shared/ipc'
import type { TaskInfo, TaskPr } from '@shared/tasks'
import {
  cleanupSubtitle,
  cleanupTitle,
  fallbackCleanupCandidates,
  groupCleanupByRepo,
  prChip,
  prTone,
  sessionsByTask,
  sessionToShow,
  taskMeta,
  toCleanupSelections
} from './model'

const pr = (extra: Partial<TaskPr> = {}): TaskPr => ({
  number: 12,
  title: 't',
  url: 'u',
  state: 'open',
  draft: false,
  checks: 'passing',
  review: null,
  head: 'h',
  base: 'main',
  ...extra
})

const task = (path: string, extra: Partial<TaskInfo> = {}): TaskInfo => ({
  path,
  repo: '~/dev/app',
  branch: 'feat/x',
  head: 'h',
  changed: 0,
  unpushed: 0,
  pr: null,
  prError: null,
  inPr: false,
  createdAt: 0,
  ...extra
})

const session = (id: string, cwd: string, extra: Partial<PaneSession> = {}): PaneSession => ({
  id,
  tabId: 't',
  presetId: 'claude',
  name: 'Claude Code',
  cwd,
  branch: null,
  status: 'idle',
  since: 0,
  agent: 'claude',
  title: null,
  tokens: null,
  focused: false,
  message: null,
  labels: [],
  background: null,
  activeMs: 0,
  toolCalls: 0,
  model: null,
  ports: [],
  ...extra
})

describe('prTone and prChip', () => {
  it('colors a pull request by what it needs', () => {
    expect(prTone(null)).toBe('muted')
    expect(prTone(pr({ state: 'merged' }))).toBe('merged')
    expect(prTone(pr({ state: 'closed' }))).toBe('muted')
    expect(prTone(pr({ draft: true }))).toBe('muted')
    expect(prTone(pr({ checks: 'failing' }))).toBe('failing')
    expect(prTone(pr({ review: 'changes' }))).toBe('failing')
    expect(prTone(pr({ checks: 'pending' }))).toBe('pending')
    expect(prTone(pr())).toBe('passing')
    expect(prChip(pr({ state: 'merged' }))).toBe('#12 merged')
    expect(prChip(pr({ review: 'approved' }))).toBe('#12 approved')
    expect(prChip(pr({ checks: 'pending' }))).toBe('#12 checks')
  })
})

describe('sessions in tasks', () => {
  it('finds the sessions in each worktree, and the one to show', () => {
    const tasks = [task('~/.cockpit/worktrees/app/a'), task('~/.cockpit/worktrees/app/ab')]
    const sessions = [
      session('1', '~/.cockpit/worktrees/app/a'),
      session('2', '~/.cockpit/worktrees/app/a/src', { status: 'needs-input' }),
      session('3', '~/.cockpit/worktrees/app/ab', { focused: true }),
      session('4', '~/dev/app')
    ]
    const by = sessionsByTask(tasks, sessions)
    expect(by.get('~/.cockpit/worktrees/app/a')?.map((s) => s.id)).toEqual(['1', '2'])
    expect(by.get('~/.cockpit/worktrees/app/ab')?.map((s) => s.id)).toEqual(['3'])
    expect(sessionToShow(by.get('~/.cockpit/worktrees/app/a') ?? [])?.id).toBe('2')
    expect(sessionToShow(by.get('~/.cockpit/worktrees/app/ab') ?? [])?.id).toBe('3')
    expect(sessionToShow([])).toBeNull()
  })

  it('says what is open and unpushed, but not unpushed once merged', () => {
    expect(taskMeta(task('p', { changed: 2, unpushed: 1 }), 1)).toBe(
      'app · 1 terminal · 2 changed · 1 unpushed'
    )
    expect(taskMeta(task('p', { unpushed: 3, pr: pr({ state: 'merged' }) }), 0)).toBe('app')
  })

  it('rolls up active time, tool calls, and tokens from sessions in the task', () => {
    const here = [
      session('1', '~/.cockpit/worktrees/app/a', {
        status: 'working',
        since: 10_000,
        activeMs: 50_000,
        toolCalls: 4,
        tokens: 30_000
      }),
      session('2', '~/.cockpit/worktrees/app/a/src', {
        status: 'idle',
        activeMs: 60_000,
        toolCalls: 3,
        tokens: 20_000
      })
    ]
    expect(
      taskMeta(task('~/.cockpit/worktrees/app/a', { changed: 1 }), here.length, here, 20_000)
    ).toBe('app · 2 terminals · 1 changed · 2m · 7 tools · 50k tok')
  })

  it('groups cleanup candidates by repo and builds fallback selections excluding active panes', () => {
    const t1 = task('~/.cockpit/worktrees/app/a', {
      branch: 'feat/a',
      pr: pr({ state: 'merged', number: 5, title: 'Ship A' }),
      inPr: true
    })
    const t2 = task('~/.cockpit/worktrees/app/b', {
      branch: 'feat/b',
      pr: pr({ state: 'merged', number: 6, title: 'Ship B' }),
      inPr: true
    })
    const t3 = task('~/.cockpit/worktrees/web/c', {
      repo: '~/dev/web',
      branch: 'feat/c',
      pr: pr({ state: 'merged', number: 7, title: 'Ship C' }),
      inPr: true
    })
    // Active session in t2 excludes t2 from fallback cleanup candidates.
    const candidates = fallbackCleanupCandidates([t1, t2, t3], [session('s1', t2.path)])
    expect(candidates.map((c) => c.branch)).toEqual(['feat/a', 'feat/c'])
    const groups = groupCleanupByRepo(candidates)
    expect(groups.map((g) => [g.label, g.items.length])).toEqual([
      ['app', 1],
      ['web', 1]
    ])
    const first = candidates[0]
    if (!first) throw new Error('missing candidate')
    expect(cleanupTitle(first)).toBe('feat/a')
    expect(cleanupSubtitle(first)).toBe('~/.cockpit/worktrees/app/a')
    expect(toCleanupSelections(candidates, new Set([first.id]))).toEqual([
      {
        id: first.id,
        kind: 'worktree',
        repo: '~/dev/app',
        path: '~/.cockpit/worktrees/app/a',
        branch: 'feat/a',
        deleteBranch: true
      }
    ])
  })
})
