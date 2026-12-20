import type { MenuItem } from '@shared/ipc'
import type { AgentHandoffTarget } from '../handoff/model'

export interface TerminalContextMenuOptions {
  /** Non-empty terminal text selection (empty string when nothing is selected). */
  selection: string
  /** Submenu for sending the selection to another agent, when targets exist. */
  handoff: { items: MenuItem[]; targets: ReadonlyMap<string, AgentHandoffTarget> } | null
  /** True when the pane's process has exited (disables Paste). */
  exited: boolean
  /** True when split callbacks are wired up. */
  canSplit: boolean
  /** True when the pane's local folder can be opened in the configured editor. */
  canOpenEditor: boolean
}

/**
 * Build the native right-click context menu for a terminal pane, both with and
 * without an active selection.
 */
export function buildTerminalContextMenu({
  selection,
  handoff,
  exited,
  canSplit,
  canOpenEditor
}: TerminalContextMenuOptions): MenuItem[] {
  const hasSelection = selection.length > 0
  const hasTrimmedSelection = selection.trim().length > 0
  const items: MenuItem[] = []

  if (hasSelection) {
    items.push({ id: 'copy', label: 'Copy' })
  }
  items.push({ id: 'paste', label: 'Paste', enabled: !exited })

  if (hasTrimmedSelection && handoff && handoff.items.length > 0) {
    items.push({ type: 'separator' })
    items.push({ label: 'Send selection to agent…', submenu: handoff.items })
  }

  items.push({ type: 'separator' })
  items.push({ id: 'find', label: 'Find…' })
  items.push({ id: 'clear', label: 'Clear terminal' })

  if (canSplit) {
    items.push({ type: 'separator' })
    items.push({ id: 'splitRight', label: 'Split right' })
    items.push({ id: 'splitDown', label: 'Split down' })
  }

  items.push({ type: 'separator' })
  items.push({ id: 'openEditor', label: 'Open folder in editor', enabled: canOpenEditor })

  return items
}
