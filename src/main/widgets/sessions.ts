import {
  isTerminalPane,
  type Layout,
  type LayoutNode,
  type PaneNode,
  type Preset
} from '@shared/config'
import type { FollowUpSummary } from '@shared/followUps'
import type { PaneSession } from '@shared/ipc'
import type { LocalServer } from '@shared/ports'
import type { PaneTeamInfo } from '@shared/teams'
import type { PaneLabel, SessionInfo } from '@shared/widgets'
import type { PaneStatus } from '../agents/tracker'

function panes(node: LayoutNode): PaneNode[] {
  return node.type === 'pane' ? [node] : node.children.flatMap(panes)
}

/** What widgets may see of a session: not tab names, prompts sent or waiting, labels, nor detected ports. */
export function widgetSession({
  tabName: _tabName,
  message: _message,
  labels: _labels,
  background: _background,
  activeMs: _activeMs,
  toolCalls: _toolCalls,
  model: _model,
  ports: _ports,
  team: _team,
  followUps: _followUps,
  ...info
}: PaneSession): SessionInfo {
  return info
}

/** What main knows about each pane beyond the layout. */
export interface PaneLookup {
  status: (paneId: string) => PaneStatus | null
  branch: (paneId: string) => string | null
  labels: (paneId: string) => PaneLabel[]
  ports?: (paneId: string) => LocalServer[]
  team?: (paneId: string) => PaneTeamInfo | null
  followUps?: (paneId: string) => FollowUpSummary | null
}

/** The active tab's focused pane. */
function activePane(layout: Layout): string | null {
  return layout.tabs.find((t) => t.id === layout.activeTabId)?.activePaneId ?? null
}

/**
 * One session per terminal pane in the layout, in tab order. A pane with no
 * process is exited. Web and pull request panes run nothing, so they aren't sessions. With
 * several windows, `layout` holds all their tabs and `focused` names the pane
 * the user last worked in.
 */
export function listSessions(
  layout: Layout,
  presets: readonly Preset[],
  lookup: PaneLookup,
  focused: string | null = activePane(layout)
): PaneSession[] {
  return layout.tabs.flatMap((tab) => {
    const trimmed = tab.name?.trim()
    const tabName = trimmed && trimmed.length > 0 ? trimmed : null
    return panes(tab.root)
      .filter(isTerminalPane)
      .map((p) => {
        const s = lookup.status(p.id)
        return {
          id: p.id,
          tabId: tab.id,
          presetId: p.presetId,
          name: presets.find((x) => x.id === p.presetId)?.name ?? p.presetId,
          tabName,
          cwd: p.cwd,
          branch: lookup.branch(p.id),
          status: s?.status ?? 'exited',
          since: s?.since ?? 0,
          agent: s?.agent ?? null,
          message: s?.message ?? null,
          title: s?.title ?? null,
          tokens: s?.tokens ?? null,
          focused: p.id === focused,
          labels: lookup.labels(p.id),
          background: tab.background ?? null,
          activeMs: s?.activeMs ?? 0,
          toolCalls: s?.toolCalls ?? 0,
          model: s?.model ?? null,
          ports: lookup.ports?.(p.id) ?? [],
          team: lookup.team?.(p.id) ?? null,
          followUps: lookup.followUps?.(p.id) ?? null
        }
      })
  })
}
