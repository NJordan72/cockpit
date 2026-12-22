// How a turn reads in the Turns tab and the review pane's menu. Pure, so it
// can be unit tested.
import { turnChange, turnLabel, turnsIn, type TurnInfo } from '@shared/turns'
import type { MenuItem } from '@shared/ipc'
import type { SessionStatus } from '@shared/widgets'
import { formatDuration } from '../activity/model'

const pad = (n: number): string => String(n).padStart(2, '0')

/** "14:05", or "Dec 3 14:05" when it wasn't today. */
export function turnTime(ms: number, now = Date.now()): string {
  const d = new Date(ms)
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return d.toDateString() === new Date(now).toDateString()
    ? clock
    : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${clock}`
}

/** The status dot that says how a turn ended. */
export function turnDot(t: TurnInfo): SessionStatus {
  if (t.endedAt === null) return 'working'
  return t.end === 'done' ? 'done' : t.end === 'failed' ? 'exited' : 'idle'
}

/** The row's second line: when, for how long, and by whom when that isn't the pane it's shown for. */
export function turnMeta(t: TurnInfo, paneId: string | null, now: number): string {
  const parts = [turnTime(t.startedAt, now)]
  if (t.kind === 'turn') {
    parts.push(formatDuration((t.endedAt ?? Math.max(now, t.startedAt)) - t.startedAt))
    if (t.end === 'failed' || t.end === 'stopped') parts.push(t.end)
  }
  if (t.paneId !== paneId) parts.push(t.name)
  return parts.join(' · ')
}

export function turnTooltip(t: TurnInfo): string {
  return [
    turnLabel(t),
    turnChange(t),
    ...(t.skipped > 0
      ? [
          `${String(t.skipped)} ${t.skipped === 1 ? "file is too large to keep or can't be read, so it isn't" : "files are too large to keep or can't be read, so they aren't"} in the diff`
        ]
      : []),
    ...(t.error ? [] : ['Click to see what changed · Right-click for more'])
  ].join('\n')
}

const MAX_CHOICES = 15

/** What a review pane can show: the whole branch, or one of the checkout's latest turns. */
export function reviewScopes(
  turns: readonly TurnInfo[],
  root: string | null,
  current: string | undefined,
  base: string | null
): MenuItem[] {
  const shown = turnsIn(turns, root).filter((t) => !t.error && t.stat?.files !== 0)
  return [
    {
      id: 'branch',
      label: base ? `Whole branch, against ${base}` : 'Whole branch',
      checked: !current
    },
    ...(shown.length > 0 ? [{ type: 'separator' } as const] : []),
    ...shown.slice(0, MAX_CHOICES).map((t): MenuItem => {
      const label = turnLabel(t)
      return {
        id: t.id,
        label: `${turnTime(t.startedAt)}  ${label.length > 60 ? `${label.slice(0, 59)}…` : label}  (${turnChange(t)})`,
        checked: t.id === current
      }
    })
  ]
}
