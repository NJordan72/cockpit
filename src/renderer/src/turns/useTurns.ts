import { useEffect, useState } from 'react'
import { upsertTurn, type TurnInfo } from '@shared/turns'

/** Every agent turn since Cockpit started, kept up to date. */
export function useTurns(): TurnInfo[] {
  const [turns, setTurns] = useState<TurnInfo[]>([])
  useEffect(() => {
    const api = window.cockpit
    let cancelled = false
    // IPC keeps order, so changes that arrive before the list are already in it.
    let loaded = false
    const off = api.turns.onChange((turn) => {
      if (loaded) setTurns((list) => upsertTurn(list, turn))
    })
    void api.turns.list().then((list) => {
      if (cancelled) return
      loaded = true
      setTurns(list)
    })
    return () => {
      cancelled = true
      off()
    }
  }, [])
  return turns
}
