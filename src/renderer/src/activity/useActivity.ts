import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { AgentPlan, GitStatus, PaneActivity } from '@shared/activity'
import { createGitStore, type GitStore } from './gitStore'
import { applyUpdate } from './model'

export { createGitStore, type GitStore, type GitStoreDeps } from './gitStore'

/** A pane's activity, kept current. null until main has answered for this pane. */
export function usePaneActivity(paneId: string): PaneActivity | null {
  const api = window.cockpit
  const [activity, setActivity] = useState<PaneActivity | null>(null)

  useEffect(() => {
    let current: PaneActivity | null = null
    let cancelled = false
    // IPC keeps order, so updates that arrive before the snapshot are already in it.
    const off = api.activity.onUpdate((u) => {
      if (!current || u.paneId !== paneId) return
      current = applyUpdate(current, u)
      setActivity(current)
    })
    void api.activity.get(paneId).then((a) => {
      if (cancelled) return
      current = a
      setActivity(a)
    })
    return () => {
      cancelled = true
      off()
    }
  }, [api, paneId])

  return activity?.paneId === paneId ? activity : null
}

/**
 * A pane's plans, newest first, kept current. null until main has answered.
 * Only updates that carry plans cause a render, so the toolbar can follow a
 * busy pane cheaply.
 */
export function usePanePlans(paneId: string | null): AgentPlan[] | null {
  const api = window.cockpit
  const [plans, setPlans] = useState<{ paneId: string; plans: AgentPlan[] } | null>(null)

  useEffect(() => {
    if (!paneId) return
    let loaded = false
    let cancelled = false
    // As in usePaneActivity: updates sent before the snapshot are already in it.
    const off = api.activity.onUpdate((u) => {
      if (!loaded || u.paneId !== paneId || !u.plans) return
      setPlans({ paneId, plans: u.plans })
    })
    void api.activity.get(paneId).then((a) => {
      if (cancelled) return
      loaded = true
      setPlans({ paneId, plans: a.plans })
    })
    return () => {
      cancelled = true
      off()
    }
  }, [api, paneId])

  return plans?.paneId === paneId ? plans.plans : null
}

let sharedGitStore: GitStore | null = null

function getSharedGitStore(): GitStore {
  sharedGitStore ??= createGitStore({
    fetchGit: (paneId) => window.cockpit.activity.git(paneId)
  })
  return sharedGitStore
}

/**
 * The pane's repository: undefined until it's been read, null when its
 * directory isn't in one. Read while `active`, and again shortly after
 * `changeKey` changes. Shared per `paneId` across callers so Toolbar and
 * ActivityPanel use a single poller without duplicate IPC calls.
 */
export function useGit(
  paneId: string,
  active: boolean,
  changeKey: string
): GitStatus | null | undefined {
  const store = getSharedGitStore()
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(paneId, listener),
    [store, paneId]
  )
  const getSnapshot = useCallback(() => store.getSnapshot(paneId), [store, paneId])
  const status = useSyncExternalStore(subscribe, getSnapshot)

  useEffect(() => {
    if (!active) return
    return store.activate(paneId)
  }, [store, paneId, active])

  const prevRef = useRef({ paneId, changeKey })
  useEffect(() => {
    const prev = prevRef.current
    prevRef.current = { paneId, changeKey }
    if (active && prev.paneId === paneId && prev.changeKey !== changeKey) {
      store.nudge(paneId)
    }
  }, [store, paneId, active, changeKey])

  return status
}

/** The time now, updated every `everyMs` (or held, when null). */
export function useNow(everyMs: number | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (everyMs === null) return
    const timer = setInterval(() => {
      setNow(Date.now())
    }, everyMs)
    return () => {
      clearInterval(timer)
    }
  }, [everyMs])
  return now
}
