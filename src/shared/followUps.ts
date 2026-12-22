// Follow-ups: prompts queued for an agent pane. Each one is sent when the
// turn before it finishes, so a chain like "implement it", "/code-review",
// "open a PR" runs without anyone watching. Kept in memory only.

export interface FollowUp {
  id: string
  text: string
}

export interface FollowUpQueue {
  paneId: string
  /** In the order they'll be sent. */
  items: FollowUp[]
  /** Why nothing is being sent until the user says so, or null while the queue runs. */
  paused: string | null
  /**
   * What a prompt has to wait for though no turn is going, or null. Given for
   * an empty queue too, for one about to be added.
   */
  waiting: string | null
  /** Why not even "Send now" can send one, or null when it can. */
  stuck: string | null
}

/** What the Sessions panel and the toolbar show about a pane's queue. */
export interface FollowUpSummary {
  count: number
  /** The first line of the next prompt. */
  next: string
  paused: string | null
  waiting: string | null
}

export type FollowUpResult = { ok: true; sent: boolean } | { ok: false; error: string }

/** Prompts one pane can have waiting. */
export const MAX_FOLLOW_UPS = 20

/** What the user can do to a queue besides adding to it. */
export const FOLLOW_UP_ACTIONS = ['remove', 'sendNow', 'resume', 'clear'] as const
export type FollowUpAction = (typeof FOLLOW_UP_ACTIONS)[number]

/** The first line that says something, for a row that has room for one. */
export function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? ''
  )
}

export function followUpSummary(q: FollowUpQueue | null): FollowUpSummary | null {
  const next = q?.items[0]
  if (!q || !next) return null
  const { paused, waiting } = q
  return { count: q.items.length, next: firstLine(next.text), paused, waiting }
}
