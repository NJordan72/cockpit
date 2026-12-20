import { createContext, useContext } from 'react'

export interface FrameActions {
  /** Jump straight to a concrete session pane (e.g. clicking a HUD traffic blip). */
  onFocusSession?: (paneId: string) => void
  /** Jump to the next session waiting on user input (e.g. clicking the HUD INPUT pill). */
  onNextAttention?: () => void
}

const EMPTY: FrameActions = {}

export const FrameActionsContext = createContext<FrameActions>(EMPTY)

export function useFrameActions(): FrameActions {
  return useContext(FrameActionsContext)
}
