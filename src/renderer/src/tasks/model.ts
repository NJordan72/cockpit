// What the Tasks panel and the session list show about each task. Pure.
import type { PaneSession } from '@shared/ipc'
import {
  buildCleanupBadges,
  cleanupCandidateId,
  mergedAndClean,
  prLabel,
  taskAt,
  type CleanupCandidate,
  type CleanupSelection,
  type TaskInfo,
  type TaskPr
} from '@shared/tasks'
import { formatTelemetry, rollupTelemetry } from '../sessions'

/** The color a pull request's state gets: a theme token's name. */
export type PrTone = 'merged' | 'passing' | 'failing' | 'pending' | 'muted'

export function prTone(pr: TaskPr | null): PrTone {
  if (!pr) return 'muted'
  if (pr.state === 'merged') return 'merged'
  if (pr.state === 'closed' || pr.draft) return 'muted'
  if (pr.checks === 'failing' || pr.review === 'changes') return 'failing'
  if (pr.checks === 'pending') return 'pending'
  return 'passing'
}

/** "#12 merged", for the chip beside a task. */
export function prChip(pr: TaskPr): string {
  return `#${String(pr.number)} ${prLabel(pr)}`
}

/** The sessions open in each task's worktree, by the task's path. */
export function sessionsByTask(
  tasks: readonly TaskInfo[],
  sessions: readonly PaneSession[]
): Map<string, PaneSession[]> {
  const out = new Map<string, PaneSession[]>()
  for (const s of sessions) {
    const t = taskAt(tasks, s.cwd)
    if (t) out.set(t.path, [...(out.get(t.path) ?? []), s])
  }
  return out
}

/** The session to show for a task: the focused one, then one that wants the user, then the first. */
export function sessionToShow(sessions: readonly PaneSession[]): PaneSession | null {
  return (
    sessions.find((s) => s.focused) ??
    sessions.find((s) => s.status === 'needs-input' || s.status === 'done') ??
    sessions[0] ??
    null
  )
}

const basename = (p: string): string => p.split('/').filter(Boolean).pop() ?? p

const count = (n: number, one: string, many = `${one}s`): string =>
  `${String(n)} ${n === 1 ? one : many}`

/** The line under a task's branch: its repository, terminals, git state, and session telemetry. */
export function taskMeta(
  task: TaskInfo,
  terminals: number,
  sessions: readonly PaneSession[] = [],
  now = Date.now()
): string {
  const telemetry = sessions.length > 0 ? formatTelemetry(rollupTelemetry(sessions, now)) : null
  return [
    basename(task.repo),
    terminals > 0 ? count(terminals, 'terminal') : null,
    task.changed > 0 ? `${String(task.changed)} changed` : null,
    task.unpushed > 0 && task.pr?.state !== 'merged' ? `${String(task.unpushed)} unpushed` : null,
    telemetry
  ]
    .filter(Boolean)
    .join(' · ')
}

export interface CleanupRepoGroup {
  repo: string
  label: string
  items: CleanupCandidate[]
}

/** Groups cleanup candidates by repository, preserving candidate ordering within each repo. */
export function groupCleanupByRepo(candidates: readonly CleanupCandidate[]): CleanupRepoGroup[] {
  const byRepo = new Map<string, CleanupRepoGroup>()
  for (const item of candidates) {
    const existing = byRepo.get(item.repo)
    if (existing) existing.items.push(item)
    else byRepo.set(item.repo, { repo: item.repo, label: basename(item.repo), items: [item] })
  }
  return [...byRepo.values()]
}

/** Primary display label for a cleanup candidate row. */
export function cleanupTitle(c: CleanupCandidate): string {
  if (c.kind === 'branch') return c.branch ?? '(branch)'
  if (c.branch) return c.branch
  return c.path ? `(detached) ${basename(c.path)}` : '(detached)'
}

/** Secondary path/PR detail for a cleanup candidate row. */
export function cleanupSubtitle(c: CleanupCandidate): string {
  if (c.kind === 'branch') {
    return c.pr?.title ? `PR #${String(c.pr.number)}: ${c.pr.title}` : 'Unchecked-out local branch'
  }
  return c.path ?? ''
}

/**
 * Fallback candidates derived from merged, clean Cockpit tasks with no open
 * Cockpit panes, used before main-process repository scanning is wired.
 */
export function fallbackCleanupCandidates(
  tasks: readonly TaskInfo[],
  sessions: readonly PaneSession[]
): CleanupCandidate[] {
  const open = sessionsByTask(tasks, sessions)
  return tasks
    .filter((t) => mergedAndClean(t) && (open.get(t.path)?.length ?? 0) === 0)
    .map((t) => ({
      id: cleanupCandidateId('worktree', t.repo, t.path),
      kind: 'worktree' as const,
      repo: t.repo,
      path: t.path,
      branch: t.branch,
      deleteBranch: t.branch !== null,
      origin: 'cockpit' as const,
      reason: 'pr-merged' as const,
      pr: t.pr ? { number: t.pr.number, title: t.pr.title, url: t.pr.url } : null,
      recommended: true,
      badges: buildCleanupBadges({
        kind: 'worktree',
        origin: 'cockpit',
        reason: 'pr-merged',
        pr: t.pr,
        deleteBranch: t.branch !== null
      })
    }))
}

/** Converts checked candidate ids into CleanupSelection payloads for applyCleanup. */
export function toCleanupSelections(
  candidates: readonly CleanupCandidate[],
  selectedIds: ReadonlySet<string>
): CleanupSelection[] {
  return candidates
    .filter((c) => selectedIds.has(c.id))
    .map((c) => ({
      id: c.id,
      kind: c.kind,
      repo: c.repo,
      path: c.path,
      branch: c.branch,
      deleteBranch: c.deleteBranch
    }))
}
