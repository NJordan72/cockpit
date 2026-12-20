import { useEffect, useState } from 'react'
import type { TeamView } from '@shared/teams'

/** Live list of cross-harness teams kept in sync with the main process. */
export function useTeams(): TeamView[] {
  const [teams, setTeams] = useState<TeamView[]>([])
  useEffect(() => {
    const api = window.cockpit
    let cancelled = false
    let pushed = false
    const off = api.teams.onChange((list) => {
      pushed = true
      setTeams(list)
    })
    void api.teams.list().then((list) => {
      if (!cancelled && !pushed) setTeams(list)
    })
    return () => {
      cancelled = true
      off()
    }
  }, [])
  return teams
}
