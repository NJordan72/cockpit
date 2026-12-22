// What the follow-up dialog says about the agents it's for. Pure, so it can
// be unit tested.
import type { FollowUpQueue } from '@shared/followUps'
import type { PaneSession } from '@shared/ipc'
import { sessionDisplayName } from '../sessions'

/** Panes a follow-up can go to, with the one asked about first. */
export function followUpTargets(
  sessions: readonly PaneSession[],
  firstId: string | null
): PaneSession[] {
  const agents = sessions.filter((s) => s.agent !== null && s.status !== 'exited')
  return [...agents.filter((s) => s.id === firstId), ...agents.filter((s) => s.id !== firstId)]
}

const folder = (cwd: string): string => cwd.split('/').filter(Boolean).pop() ?? cwd

/** "Claude Code · cockpit", with a team member's handle in front. */
export function targetName(s: PaneSession): string {
  const handle = s.team ? `@${s.team.memberId} ` : ''
  return `${handle}${sessionDisplayName(s)} · ${folder(s.cwd)}`
}

/** What main says about each pane's queue, by pane. */
export type Queues = ReadonlyMap<string, FollowUpQueue>

/** Whether a prompt queued for the pane goes out as soon as it's added. */
const free = (s: PaneSession, queues: Queues): boolean =>
  (s.status === 'idle' || s.status === 'done') && !s.followUps && !queues.get(s.id)?.waiting

/** When the prompt will go out, in a line. */
export function followUpHint(picked: readonly PaneSession[], queues: Queues): string {
  if (picked.length === 0) return 'Pick at least one agent.'
  const [first] = picked
  if (first && picked.length === 1) {
    if (first.followUps?.paused) return 'Waits with the others until you carry on.'
    // With prompts waiting already, the list says so.
    const waiting = first.followUps ? null : queues.get(first.id)?.waiting
    if (waiting) return `Can’t go out yet. ${waiting}.`
  }
  const now = picked.filter((s) => free(s, queues)).length
  if (now === picked.length) {
    return picked.length === 1
      ? 'It’s at its prompt, so this goes out now.'
      : 'They’re all at their prompts, so this goes out now.'
  }
  const later =
    picked.length === 1
      ? 'Goes out when its turn finishes. A turn that fails or that you stop holds it back.'
      : 'Goes to each one when its turn finishes. A turn that fails or that you stop holds it back.'
  return now === 0 ? later : `${later} ${String(now)} can take it now.`
}

export function submitLabel(picked: readonly PaneSession[], queues: Queues): string {
  return picked.length > 0 && picked.every((s) => free(s, queues)) ? 'Send' : 'Queue'
}

/** The tooltip on a pane's count of waiting prompts. */
export function queueTooltip(f: NonNullable<PaneSession['followUps']>): string {
  const n = `${String(f.count)} ${f.count === 1 ? 'follow-up' : 'follow-ups'}`
  const state = f.paused
    ? `held back: ${f.paused}`
    : f.waiting
      ? `waiting. ${f.waiting}`
      : 'waiting for the turn to finish'
  return `${n} ${state}\nNext: ${f.next}`
}
