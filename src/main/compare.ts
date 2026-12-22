// Starts a comparison, a task for each agent, all or none; and ends one, by
// keeping one task and discarding the others.
import {
  compareBranches,
  MAX_COMPARE,
  MIN_COMPARE,
  rivals,
  type CompareRequest,
  type CompareResult
} from '@shared/compare'
import { sameWork, validBranch, type TaskInfo } from '@shared/tasks'
import { runGit } from './git'
import { mainCheckout, type TaskStore } from './tasks'

/** Whether a comparison by this name left branches, here or on a remote. */
async function nameTaken(repo: string, name: string): Promise<boolean> {
  const r = await runGit(
    repo,
    [
      'for-each-ref',
      '--count=1',
      '--format=%(refname)',
      `refs/heads/compare/${name}/*`,
      `refs/remotes/*/compare/${name}/*`
    ],
    { timeoutMs: 15_000 }
  )
  return r.stdout.trim() !== ''
}

/** Makes a worktree and branch for each agent. When one can't be made, the others are removed again. */
export async function startComparison(
  req: CompareRequest,
  tasks: Pick<TaskStore, 'create' | 'remove'>
): Promise<CompareResult> {
  const fail = (error: string): CompareResult => ({ ok: false, error })
  const { presetIds } = req
  const name = req.name.trim()
  if (presetIds.length < MIN_COMPARE || presetIds.length > MAX_COMPARE) {
    return fail(`Compare ${String(MIN_COMPARE)} to ${String(MAX_COMPARE)} agents`)
  }
  const branches = compareBranches(name, presetIds)
  if (!name || name.includes('/') || !branches.every(validBranch)) {
    return fail(`"${name}" can't be part of a branch name`)
  }
  const main = await mainCheckout(req.repo)
  if (!main.ok) return fail(main.error)
  if (await nameTaken(main.path, name)) {
    return fail(`There's a comparison named "${name}" already. Give this one another name.`)
  }

  const made: { presetId: string; path: string; branch: string }[] = []
  for (const [i, branch] of branches.entries()) {
    const r = await tasks.create({ repo: main.path, branch, fresh: true })
    if (r.ok && !r.existing) {
      made.push({ presetId: presetIds[i] ?? '', path: r.path, branch })
      continue
    }
    const errors = [r.ok ? `There's a task for ${branch} already` : r.error]
    // Made a moment ago and never opened, so there's nothing in them to lose.
    for (const c of made) {
      const gone = await tasks.remove(c.path, { force: true, deleteBranch: true })
      if (!gone.ok) errors.push(`${c.path} is left over: ${gone.error}`)
    }
    return fail(errors.join('. '))
  }
  return { ok: true, contenders: made }
}

/** What's asked before a comparison ends. */
export interface KeepQuestion {
  keep: TaskInfo
  /** The tasks that go, as they are on disk now. */
  others: TaskInfo[]
  /** Terminals in them, which close. */
  terminals: number
  /** It was asked before, and something in them changed since. */
  again: boolean
}

export interface KeepDeps {
  tasks: Pick<TaskStore, 'refresh' | 'look' | 'remove'>
  /** How many terminals run in a task's folder. */
  terminals: (path: string) => number
  ask: (q: KeepQuestion) => Promise<boolean>
  /** Closes a task's panes, and ends what runs in them. */
  close: (path: string) => void
}

const sameQuestion = (a: KeepQuestion, b: KeepQuestion): boolean =>
  a.terminals === b.terminals &&
  a.others.length === b.others.length &&
  a.others.every((t) => b.others.some((o) => o.path === t.path && sameWork(t, o)))

/**
 * Keeps one task of a comparison and discards the others: their worktrees and
 * local branches, whatever is in them. An agent may still be at work in one,
 * so what goes is only what the user was shown: it asks again when something
 * changed while the question was open, and leaves alone what changes after.
 * Says what it couldn't discard, or null when nothing was to be.
 */
export async function keepOne(taskPath: string, deps: KeepDeps): Promise<string[] | null> {
  let agreed: KeepQuestion | null = null
  for (;;) {
    const tasks: TaskInfo[] = await deps.tasks.refresh(agreed === null, taskPath)
    const keep = tasks.find((t) => t.path === taskPath)
    if (!keep) return null
    const found = await deps.tasks.look(rivals(keep, tasks).map((t) => t.path))
    // Read again, one may be on another branch by now.
    const others = rivals(keep, found)
    if (others.length === 0) return null
    const now: KeepQuestion = {
      keep,
      others,
      terminals: others.reduce((n, t) => n + deps.terminals(t.path), 0),
      again: agreed !== null
    }
    if (agreed && sameQuestion(now, agreed)) break
    if (!(await deps.ask(now))) return null
    agreed = now
  }
  for (const t of agreed.others) deps.close(t.path)
  const failed: string[] = []
  for (const t of agreed.others) {
    const r = await deps.tasks.remove(t.path, { force: true, deleteBranch: true, agreed: t })
    if (!r.ok) failed.push(`${t.branch ?? t.path}: ${r.error}`)
  }
  return failed
}
