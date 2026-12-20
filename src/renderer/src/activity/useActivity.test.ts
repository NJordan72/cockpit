import { describe, expect, it } from 'bun:test'
import type { GitStatus } from '@shared/activity'
import { createGitStore } from './gitStore'

const status = (over: Partial<GitStatus> = {}): GitStatus => ({
  root: '~/dev/repo',
  branch: 'main',
  head: 'abc1234',
  upstream: 'origin/main',
  ahead: 0,
  behind: 0,
  files: [],
  changed: 0,
  commits: [],
  ...over
})

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeHarness() {
  let nextId = 1
  const intervals = new Map<number, { fn: () => void; ms: number }>()
  const timeouts = new Map<number, { fn: () => void; ms: number }>()
  const focusListeners = new Set<() => void>()
  const pending: { paneId: string; d: Deferred<GitStatus | null> }[] = []

  const store = createGitStore({
    fetchGit: (paneId) => {
      const d = deferred<GitStatus | null>()
      pending.push({ paneId, d })
      return d.promise
    },
    setInterval: (fn, ms) => {
      const id = nextId++
      intervals.set(id, { fn, ms })
      return id
    },
    clearInterval: (id) => {
      intervals.delete(id as number)
    },
    setTimeout: (fn, ms) => {
      const id = nextId++
      timeouts.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => {
      timeouts.delete(id as number)
    },
    onWindowFocus: (fn) => {
      focusListeners.add(fn)
      return () => {
        focusListeners.delete(fn)
      }
    }
  })

  const flushTimeouts = (): void => {
    for (const [id, { fn }] of [...timeouts.entries()]) {
      timeouts.delete(id)
      fn()
    }
  }

  return { store, intervals, timeouts, focusListeners, pending, flushTimeouts }
}

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('createGitStore (shared per-pane useGit cache)', () => {
  it('shares a single poller, focus listener, and IPC read across two active consumers', async () => {
    const h = makeHarness()
    let toolbarNotified = 0
    let activityNotified = 0

    const unsub1 = h.store.subscribe('p1', () => {
      toolbarNotified++
    })
    const unsub2 = h.store.subscribe('p1', () => {
      activityNotified++
    })
    expect(h.store.getSnapshot('p1')).toBeUndefined()

    const deact1 = h.store.activate('p1')
    const deact2 = h.store.activate('p1')

    expect(h.pending).toHaveLength(1)
    expect(h.intervals.size).toBe(1)
    expect(h.focusListeners.size).toBe(1)

    const initial = status({ branch: 'feat/shared', changed: 2 })
    h.pending[0]?.d.resolve(initial)
    await flushMicrotasks()

    expect(h.store.getSnapshot('p1')).toBe(initial)
    expect(toolbarNotified).toBe(1)
    expect(activityNotified).toBe(1)

    // Deactivating one consumer keeps polling alive for the other.
    deact1()
    expect(h.intervals.size).toBe(1)
    expect(h.focusListeners.size).toBe(1)

    // Focus event fires a single refresh for the shared pane.
    for (const fn of h.focusListeners) fn()
    expect(h.pending).toHaveLength(2)

    const updated = status({ branch: 'feat/shared', changed: 3 })
    h.pending[1]?.d.resolve(updated)
    await flushMicrotasks()
    expect(h.store.getSnapshot('p1')).toBe(updated)

    // Deactivating the last consumer stops the interval and focus listener.
    deact2()
    expect(h.intervals.size).toBe(0)
    expect(h.focusListeners.size).toBe(0)

    // Unsubscribing both cleans up the cached entry.
    unsub1()
    unsub2()
    expect(h.store.getSnapshot('p1')).toBeUndefined()
  })

  it('coalesces concurrent settle nudges from multiple callers into one IPC call', async () => {
    const h = makeHarness()
    const unsub = h.store.subscribe('p1', () => undefined)
    const deact = h.store.activate('p1')

    h.pending[0]?.d.resolve(status())
    await flushMicrotasks()
    expect(h.pending).toHaveLength(1)

    h.store.nudge('p1')
    h.store.nudge('p1')
    h.store.nudge('p1')
    expect(h.timeouts.size).toBe(1)

    // Run the single coalesced settle timeout.
    h.flushTimeouts()
    expect(h.timeouts.size).toBe(0)
    expect(h.pending).toHaveLength(2)

    deact()
    unsub()
  })

  it('queues one follow-up read when a refresh arrives while a read is in flight', async () => {
    const h = makeHarness()
    const unsub = h.store.subscribe('p1', () => undefined)
    const deact = h.store.activate('p1')
    expect(h.pending).toHaveLength(1)

    // Trigger interval tick while initial read is still in flight.
    for (const { fn } of h.intervals.values()) fn()
    expect(h.pending).toHaveLength(1)

    h.pending[0]?.d.resolve(status({ changed: 1 }))
    await flushMicrotasks()
    expect(h.pending).toHaveLength(2)

    h.pending[1]?.d.resolve(status({ changed: 2 }))
    await flushMicrotasks()
    expect(h.store.getSnapshot('p1')?.changed).toBe(2)

    deact()
    unsub()
  })

  it('ignores stale in-flight responses after all consumers unsubscribe', async () => {
    const h = makeHarness()
    let notified = 0
    const unsub = h.store.subscribe('p1', () => {
      notified++
    })
    const deact = h.store.activate('p1')
    expect(h.pending).toHaveLength(1)

    deact()
    unsub()

    h.pending[0]?.d.resolve(status({ branch: 'stale' }))
    await flushMicrotasks()
    expect(notified).toBe(0)
    expect(h.store.getSnapshot('p1')).toBeUndefined()
  })

  it('keeps distinct panes independent', async () => {
    const h = makeHarness()
    const unsub1 = h.store.subscribe('p1', () => undefined)
    const unsub2 = h.store.subscribe('p2', () => undefined)
    const d1 = h.store.activate('p1')
    const d2 = h.store.activate('p2')

    expect(h.pending.map((p) => p.paneId)).toEqual(['p1', 'p2'])
    expect(h.intervals.size).toBe(2)

    const s1 = status({ branch: 'branch-1' })
    const s2 = status({ branch: 'branch-2' })
    h.pending[0]?.d.resolve(s1)
    h.pending[1]?.d.resolve(s2)
    await flushMicrotasks()

    expect(h.store.getSnapshot('p1')?.branch).toBe('branch-1')
    expect(h.store.getSnapshot('p2')?.branch).toBe('branch-2')

    d1()
    expect(h.intervals.size).toBe(1)
    d2()
    expect(h.intervals.size).toBe(0)
    unsub1()
    unsub2()
  })
})
