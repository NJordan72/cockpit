// Comparing agents: one prompt, given to two to four of them. In worktrees,
// each gets a task of its own on a branch named `compare/<name>/<agent>`, so
// they don't edit the same files, and the branch names are all it takes to
// know which tasks belong together. Pure, so the rules can be unit tested.
import type { TaskInfo } from './tasks'

export const MIN_COMPARE = 2
export const MAX_COMPARE = 4
const MAX_NAME = 40

export interface CompareRequest {
  /** A directory in the repository. */
  repo: string
  name: string
  /** One preset per agent; the same one can be in twice. */
  presetIds: string[]
}

export type CompareResult =
  | { ok: true; contenders: { presetId: string; path: string; branch: string }[] }
  | { ok: false; error: string }

const slug = (text: string): string =>
  text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

/** A name for a comparison, from its prompt: "Fix the login page!" is `fix-the-login-page`. */
export function compareName(prompt: string): string {
  const words = slug(prompt.split('\n').find((l) => l.trim()) ?? '')
  if (words.length <= MAX_NAME) return words
  const cut = words.slice(0, MAX_NAME + 1)
  return cut.slice(0, Math.max(cut.lastIndexOf('-'), MAX_NAME / 2)).replace(/-+$/, '')
}

/**
 * Each agent's branch, in order, and never the same one twice. A preset that's
 * in again gets the next number that isn't another preset's name.
 */
export function compareBranches(name: string, presetIds: readonly string[]): string[] {
  const agents = presetIds.map((id) => slug(id) || 'agent')
  const used = new Set<string>()
  return agents.map((agent) => {
    let own = agent
    for (let n = 2; used.has(own) || (own !== agent && agents.includes(own)); n++) {
      own = `${agent}-${String(n)}`
    }
    used.add(own)
    return `compare/${name}/${own}`
  })
}

const BRANCH = /^compare\/([^/]+)\/[^/]+$/

/** The comparison a branch is part of, or null. */
export const compareGroup = (branch: string | null): string | null =>
  branch ? (BRANCH.exec(branch)?.[1] ?? null) : null

/** The other tasks in a task's comparison. */
export function rivals(task: TaskInfo, tasks: readonly TaskInfo[]): TaskInfo[] {
  const group = compareGroup(task.branch)
  if (!group) return []
  return tasks.filter(
    (t) => t.path !== task.path && t.repo === task.repo && compareGroup(t.branch) === group
  )
}

const plural = (n: number, one: string): string => `${String(n)} ${one}${n === 1 ? '' : 's'}`

/** What goes with a task that's discarded, one line for the dialog that asks first. */
export function discardLine(t: TaskInfo): string {
  const lost = [
    ...(t.changed > 0 ? [plural(t.changed, 'uncommitted file')] : []),
    ...(t.unpushed > 0 ? [`${plural(t.unpushed, 'commit')} on no remote`] : [])
  ]
  const pr = t.pr?.state === 'open' ? `; pull request #${String(t.pr.number)} stays open` : ''
  return `${t.branch ?? t.path}: ${lost.length > 0 ? lost.join(', ') : 'nothing unsaved'}${pr}`
}
