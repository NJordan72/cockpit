// Turns: what changed in a checkout while an agent worked on one prompt.
// Main takes a snapshot of the files before and after each turn, so a turn
// can be reviewed on its own and the files put back. Kept until Cockpit quits.
import type { AgentKind } from './widgets'

/** How a turn ended: the agent finished it, it ended on an error, or it was cut short. */
export type TurnEnd = 'done' | 'failed' | 'stopped'

export interface TurnStat {
  files: number
  added: number
  removed: number
}

export interface TurnInfo {
  id: string
  /** `restore`: not an agent's turn, but files put back from before one. */
  kind: 'turn' | 'restore'
  paneId: string
  agent: AgentKind | null
  /** The pane's name at the time. */
  name: string
  /** What the turn was asked, on one line, or null when the agent doesn't say. */
  prompt: string | null
  /** The checkout's top level, with ~ for home. */
  root: string
  /** The branch it started on; null when HEAD was detached. */
  branch: string | null
  startedAt: number
  /** Null while the turn is running. */
  endedAt: number | null
  end: TurnEnd | null
  /** What changed in the checkout meanwhile. Null until both snapshots are in. */
  stat: TurnStat | null
  /** Files too large or too many to keep, or not readable, so not in the diff. */
  skipped: number
  /** Why there's no diff. */
  error: string | null
  /** The files as they were before it can be put back. */
  restorable: boolean
}

/** What putting files back would do, paths relative to the checkout. */
export interface RestorePlan {
  /** Changed or deleted since, to be written as they were. */
  write: string[]
  /** Made since, to be deleted. */
  remove: string[]
  /** Left alone, because there's no exact copy of what was there then, or of what's there now. */
  blocked: string[]
}

export type RestoreResult =
  /** `failed`: files that couldn't be written or deleted. */
  | { ok: true; files: number; blocked: number; failed: string[] }
  | { ok: false; cancelled?: true; error: string }

/** Turns kept, across every pane. */
export const MAX_TURNS = 200

/** "3 files, +20 −4", or what there is to say instead. */
export function turnChange(t: TurnInfo): string {
  if (!t.stat) return t.error ?? (t.endedAt === null ? 'running' : 'reading…')
  if (t.stat.files === 0) return 'no changes'
  const { files, added, removed } = t.stat
  return `${String(files)} ${files === 1 ? 'file' : 'files'}, +${String(added)} −${String(removed)}`
}

/** What a turn is called where there's room for a few words. */
export const turnLabel = (t: Pick<TurnInfo, 'prompt' | 'name'>): string =>
  t.prompt ?? `Turn in ${t.name}`

/** The turns of one checkout, newest first. */
export function turnsIn(turns: readonly TurnInfo[], root: string | null | undefined): TurnInfo[] {
  if (!root) return []
  return turns.filter((t) => t.root === root).sort((a, b) => b.startedAt - a.startedAt)
}

/** `turns` with one added or replaced, without the oldest past the limit. */
export function upsertTurn(turns: readonly TurnInfo[], turn: TurnInfo): TurnInfo[] {
  const known = turns.some((t) => t.id === turn.id)
  const next = known ? turns.map((t) => (t.id === turn.id ? turn : t)) : [...turns, turn]
  return next.length > MAX_TURNS ? next.slice(next.length - MAX_TURNS) : next
}

const list = (paths: readonly string[], max = 6): string =>
  paths.length <= max
    ? paths.join(', ')
    : `${paths.slice(0, max).join(', ')}, and ${String(paths.length - max)} more`

/** What the dialog asks before files are put back. `when` is the turn's start, as the user reads times. */
export function restoreQuestion(q: {
  turn: TurnInfo
  plan: RestorePlan
  later: number
  movedTo: string | null
  when: string
}): { message: string; detail: string } {
  const { plan, turn, later } = q
  const n = plan.write.length + plan.remove.length
  const lines = [
    `${turnLabel(turn)}\n${q.when} in ${turn.root}`,
    ...(plan.write.length > 0 ? [`Put back: ${list(plan.write)}`] : []),
    ...(plan.remove.length > 0 ? [`Deleted: ${list(plan.remove)}`] : []),
    later > 0
      ? `This also undoes ${later === 1 ? 'the turn' : `the ${String(later)} turns`} after it, and anything you changed since.`
      : 'Anything you changed since then goes too.',
    ...(q.movedTo
      ? [
          `The turn started on ${turn.branch ?? 'a detached HEAD'}. The checkout is on ${q.movedTo} now.`
        ]
      : []),
    ...(plan.blocked.length > 0
      ? [
          `Left alone, since there's no exact copy of them from then (they were ignored, too large, or go through a git filter): ${list(plan.blocked)}`
        ]
      : []),
    "Commits, branches, and what's staged stay. The files as they are now are kept until Cockpit quits, so you can undo this from the Turns tab."
  ]
  return {
    message: `Put ${n === 1 ? '1 file' : `${String(n)} files`} back to how ${n === 1 ? 'it was' : 'they were'} before this ${turn.kind === 'restore' ? 'restore' : 'turn'}?`,
    detail: lines.join('\n\n')
  }
}

/** What the dialog says after some files couldn't be put back. */
export function restoreLeftovers(
  failed: readonly string[],
  done: number
): { message: string; detail: string } {
  const n = failed.length
  return {
    message: `${n === 1 ? '1 file' : `${String(n)} files`} couldn't be put back`,
    detail: [
      list(failed, 12),
      `${n === 1 ? "It's as it was" : "They're as they were"}. Check that ${n === 1 ? "it isn't locked and its folder" : "they aren't locked and their folders"} can be written to.`,
      ...(done > 0
        ? [
            `The other ${done === 1 ? 'file was' : `${String(done)} files were`} put back. You can undo that from the Turns tab.`
          ]
        : [])
    ].join('\n\n')
  }
}

/** Main refuses prompts over 20,000 characters, so a longer diff goes as a command to read it with. */
const MAX_INLINE_DIFF = 14_000

/** Asks another agent what it makes of one turn's changes. */
export function turnReviewPrompt(turn: TurnInfo, diff: string, command: string): string {
  const fence = '`'.repeat(Math.max(3, ...[...diff.matchAll(/`+/g)].map((m) => m[0].length + 1)))
  return [
    `Please review the changes another agent (${turn.name}) just made in ${turn.root}. Look for bugs, missed cases, and anything that doesn't do what was asked. Don't change any files; report what you find, most serious first.`,
    ...(turn.prompt ? [`It was asked: ${turn.prompt}`] : []),
    diff.length <= MAX_INLINE_DIFF
      ? `${fence}diff\n${diff.trimEnd()}\n${fence}`
      : `The diff is long. Read it with:\n\n${fence}sh\n${command}\n${fence}`
  ].join('\n\n')
}
