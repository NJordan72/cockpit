// macOS notifications for panes that need the user: when one goes to
// needs-input or done while the window isn't focused, or while the pane is a
// background run nobody can see. Clicking one focuses that pane.
import { Notification } from 'electron'
import type { PaneStatus } from './tracker'

/**
 * A short wait before showing: the request's own text can arrive just after
 * the status changes, and a status that flips straight back isn't worth a
 * notification.
 */
const SETTLE_MS = 250
const MAX_BODY = 200

export interface NotificationSpec {
  title: string
  subtitle: string
  body: string
}

export interface NotificationHandle {
  show(): void
  close(): void
  on(event: 'click' | 'close', listener: () => void): unknown
  on(event: 'failed', listener: (_e: unknown, error: string) => void): unknown
}

export interface PaneDescription {
  name: string
  place: string
  /** User-given tab name, if renamed. */
  tabName?: string | null
}

export interface NotifierDeps {
  /** The user can see the pane already, or mustn't be interrupted (kids mode). */
  inView: (paneId: string) => boolean
  status: (paneId: string) => PaneStatus | null
  /** Preset name, directory, and optional renamed tab name. */
  describe: (paneId: string) => PaneDescription | null
  onClick: (paneId: string) => void
  /** macOS refused to show one (an unsigned build may not be allowed to). */
  onFailed: (error: string) => void
  /** Override settle debounce (tests). */
  settleMs?: number
  /** Override notification creation (tests). */
  createNotification?: (spec: NotificationSpec) => NotificationHandle | null
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_BODY ? flat.slice(0, MAX_BODY - 1) + '…' : flat
}

/** Build the title, subtitle, and body shown for a waiting or finished pane. */
export function formatNotification(pane: PaneDescription, s: PaneStatus): NotificationSpec {
  const waiting = s.status === 'needs-input'
  const trimmedTab = pane.tabName?.trim()
  const label = trimmedTab && trimmedTab.length > 0 ? trimmedTab : pane.name
  const body = waiting
    ? (s.message ?? 'Waiting for you')
    : s.doneMessage
      ? clip(s.doneMessage)
      : 'Finished its turn'
  return {
    title: `${label} ${waiting ? 'needs input' : 'is done'}`,
    subtitle: s.title ? `${pane.place} · ${s.title}` : pane.place,
    body
  }
}

export class Notifier {
  private timers = new Map<string, NodeJS.Timeout>()
  /** Shown notifications, kept so their click handlers stay alive. */
  private shown = new Map<string, NotificationHandle>()

  constructor(private readonly deps: NotifierDeps) {}

  changed(paneId: string, prev: PaneStatus | null, next: PaneStatus): void {
    if (prev?.status === next.status) return
    const timer = this.timers.get(paneId)
    if (timer) clearTimeout(timer)
    this.timers.delete(paneId)
    if (next.status !== 'needs-input' && next.status !== 'done') return
    const status = next.status
    this.timers.set(
      paneId,
      setTimeout(() => {
        this.timers.delete(paneId)
        const now = this.deps.status(paneId)
        if (now?.status === status && !this.deps.inView(paneId)) this.show(paneId, now)
      }, this.deps.settleMs ?? SETTLE_MS)
    )
  }

  /** The user is looking at the pane; its notification has nothing left to say. */
  dismiss(paneId: string): void {
    this.shown.get(paneId)?.close()
    this.shown.delete(paneId)
  }

  close(): void {
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
    for (const n of this.shown.values()) n.close()
    this.shown.clear()
  }

  private show(paneId: string, s: PaneStatus): void {
    const pane = this.deps.describe(paneId)
    if (!pane) return
    const spec = formatNotification(pane, s)
    let n: NotificationHandle | null
    if (this.deps.createNotification) {
      n = this.deps.createNotification(spec)
    } else {
      if (!Notification.isSupported()) return
      n = new Notification(spec)
    }
    if (!n) return
    n.on('click', () => {
      this.shown.delete(paneId)
      this.deps.onClick(paneId)
    })
    n.on('close', () => {
      if (this.shown.get(paneId) === n) this.shown.delete(paneId)
    })
    n.on('failed', (_e, error) => {
      if (this.shown.get(paneId) === n) this.shown.delete(paneId)
      this.deps.onFailed(error)
    })
    this.dismiss(paneId)
    this.shown.set(paneId, n)
    n.show()
  }
}
