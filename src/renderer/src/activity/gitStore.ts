import type { GitStatus } from '@shared/activity'

/** How often git is read while a consumer is active. */
export const GIT_POLL_MS = 10_000
/** How long after the agent did something git is read again (it may have edited or committed). */
export const GIT_SETTLE_MS = 1200

export interface GitStoreDeps {
  fetchGit: (paneId: string) => Promise<GitStatus | null>
  pollMs?: number
  settleMs?: number
  setInterval?: (fn: () => void, ms: number) => unknown
  clearInterval?: (id: unknown) => void
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (id: unknown) => void
  /** Subscribe to window focus events; returns an unsubscribe callback. */
  onWindowFocus?: (fn: () => void) => () => void
}

export interface GitStore {
  subscribe: (paneId: string, listener: () => void) => () => void
  getSnapshot: (paneId: string) => GitStatus | null | undefined
  activate: (paneId: string) => () => void
  nudge: (paneId: string) => void
}

interface PaneGitEntry {
  hasValue: boolean
  status: GitStatus | null
  listeners: Set<() => void>
  activeCount: number
  busy: boolean
  pendingRead: boolean
  disposed: boolean
  pollTimer: unknown
  settleTimer: unknown
  offFocus: (() => void) | null
}

/**
 * Shared per-pane git status subscription cache. Multiple callers (e.g.
 * Toolbar and ActivityPanel) watching the same `paneId` share one 10s poll
 * interval, one window-focus listener, and one coalesced settle timer.
 */
export function createGitStore(deps: GitStoreDeps): GitStore {
  const pollMs = deps.pollMs ?? GIT_POLL_MS
  const settleMs = deps.settleMs ?? GIT_SETTLE_MS
  const setInt = deps.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms))
  const clearInt =
    deps.clearInterval ?? ((id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>))
  const setTo = deps.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms))
  const clearTo =
    deps.clearTimeout ?? ((id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>))
  const onFocus =
    deps.onWindowFocus ??
    ((fn: () => void) => {
      if (typeof window === 'undefined') return () => undefined
      window.addEventListener('focus', fn)
      return () => {
        window.removeEventListener('focus', fn)
      }
    })

  const entries = new Map<string, PaneGitEntry>()

  const getOrCreate = (paneId: string): PaneGitEntry => {
    const existing = entries.get(paneId)
    if (existing) return existing
    const entry: PaneGitEntry = {
      hasValue: false,
      status: null,
      listeners: new Set(),
      activeCount: 0,
      busy: false,
      pendingRead: false,
      disposed: false,
      pollTimer: null,
      settleTimer: null,
      offFocus: null
    }
    entries.set(paneId, entry)
    return entry
  }

  const stopPolling = (entry: PaneGitEntry): void => {
    if (entry.pollTimer !== null) {
      clearInt(entry.pollTimer)
      entry.pollTimer = null
    }
    if (entry.settleTimer !== null) {
      clearTo(entry.settleTimer)
      entry.settleTimer = null
    }
    if (entry.offFocus !== null) {
      entry.offFocus()
      entry.offFocus = null
    }
    entry.pendingRead = false
  }

  const maybeDispose = (paneId: string, entry: PaneGitEntry): void => {
    if (entry.listeners.size === 0 && entry.activeCount === 0) {
      entry.disposed = true
      stopPolling(entry)
      if (entries.get(paneId) === entry) entries.delete(paneId)
    }
  }

  const read = (paneId: string, entry: PaneGitEntry): void => {
    if (entry.disposed || entry.activeCount === 0) return
    if (entry.busy) {
      entry.pendingRead = true
      return
    }
    entry.busy = true
    entry.pendingRead = false
    void deps.fetchGit(paneId).then(
      (status) => {
        entry.busy = false
        if (entry.disposed) return
        const unchanged = entry.hasValue && entry.status === null && status === null
        entry.hasValue = true
        entry.status = status
        if (!unchanged) {
          for (const listener of entry.listeners) listener()
        }
        if (entry.pendingRead && entry.activeCount > 0) read(paneId, entry)
      },
      () => {
        entry.busy = false
        if (!entry.disposed && entry.pendingRead && entry.activeCount > 0) read(paneId, entry)
      }
    )
  }

  return {
    subscribe(paneId, listener) {
      const entry = getOrCreate(paneId)
      entry.listeners.add(listener)
      return () => {
        entry.listeners.delete(listener)
        maybeDispose(paneId, entry)
      }
    },

    getSnapshot(paneId) {
      const entry = entries.get(paneId)
      return entry?.hasValue ? entry.status : undefined
    },

    activate(paneId) {
      const entry = getOrCreate(paneId)
      entry.activeCount++
      if (entry.activeCount === 1) {
        const trigger = (): void => read(paneId, entry)
        entry.pollTimer = setInt(trigger, pollMs)
        entry.offFocus = onFocus(trigger)
        trigger()
      }
      let released = false
      return () => {
        if (released) return
        released = true
        entry.activeCount = Math.max(0, entry.activeCount - 1)
        if (entry.activeCount === 0) stopPolling(entry)
        maybeDispose(paneId, entry)
      }
    },

    nudge(paneId) {
      const entry = entries.get(paneId)
      if (!entry || entry.disposed || entry.activeCount === 0) return
      if (entry.settleTimer !== null) clearTo(entry.settleTimer)
      entry.settleTimer = setTo(() => {
        entry.settleTimer = null
        read(paneId, entry)
      }, settleMs)
    }
  }
}
