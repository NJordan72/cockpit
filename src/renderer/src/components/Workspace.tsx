import { useEffect, useMemo, useRef, useState } from 'react'
import type { ITheme } from '@xterm/xterm'
import { terminalFontStack, type Layout, type Preset, type TerminalSettings } from '@shared/config'
import type { PaneLabel } from '@shared/widgets'
import type { TeamMemberView, TeamView } from '@shared/teams'
import type { TurnInfo } from '@shared/turns'
import {
  allPanes,
  arrange,
  DEFAULT_TERMINAL_SCROLLBAR_W,
  dragSizes,
  estimatePaneGridSize,
  findSplit,
  type Divider,
  type Size,
  type TerminalGridSize
} from '../layout/model'
import type { LayoutAction } from '../layout/reducer'
import { measureCellMetrics, TERMINAL_LINE_HEIGHT } from '../terminal/metrics'
import { TerminalPane } from '../terminal/TerminalPane'
import { PrPane } from '../prs/PrPane'
import { ReviewPane } from '../review/ReviewPane'
import { TeamBoardPane } from '../teams/TeamBoardPane'
import { WebPane } from '../web/WebPane'

interface Props {
  layout: Layout
  presets: Preset[]
  settings: TerminalSettings
  theme: ITheme
  /** Widgets' labels by pane id. */
  labels: ReadonlyMap<string, PaneLabel[]>
  /** Optional file path to scroll to in a review pane, by pane id. */
  reviewFocusFiles?: Readonly<Record<string, string>>
  /** Agent turns a review pane can show on their own. */
  turns?: readonly TurnInfo[]
  /** Active cross-harness teams, for rendering team board panes. */
  teams?: readonly TeamView[]
  /** Focus an existing terminal pane from inside a team board pane. */
  onRevealPane?: (paneId: string) => void
  /** Reopen an offline member pane from inside a team board pane. */
  onReopenTeamMember?: (team: TeamView, member: TeamMemberView) => void
  /** Reports live terminal OSC 0/2 title updates without mutating saved layout. */
  onTerminalTitle?: (paneId: string, title: string | null) => void
  /** Open the split picker for a specific pane (e.g. from its right-click menu). */
  onSplitPane?: (paneId: string, direction: 'row' | 'column') => void
  dispatch: (a: LayoutAction) => void
}

const pct = (n: number): string => `${(n * 100).toFixed(4)}%`

/** Measure the workspace slot's pixel size even while hidden under the start screen. */
function readWorkspaceSize(el: HTMLElement | null): Size | null {
  if (!el) return null
  if (el.clientWidth > 0 && el.clientHeight > 0) {
    return { width: el.clientWidth, height: el.clientHeight }
  }
  const slot = el.closest<HTMLElement>('.floating-item')
  if (slot && slot.clientWidth > 0 && slot.clientHeight > 0) {
    return { width: slot.clientWidth, height: slot.clientHeight }
  }
  return null
}

/**
 * Every pane of every tab is rendered here as a flat, keyed list positioned
 * from the split tree. Splitting or closing a neighbour only moves a pane; it
 * never remounts it, so its terminal and PTY survive layout changes.
 */
export function Workspace({
  layout,
  presets,
  settings,
  theme,
  labels,
  reviewFocusFiles,
  turns = [],
  teams = [],
  onRevealPane,
  onReopenTeamMember,
  onTerminalTitle,
  onSplitPane,
  dispatch
}: Props): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [workspaceSize, setWorkspaceSize] = useState<Size | null>(null)

  useEffect(() => {
    const host = ref.current
    if (!host) return
    const update = (): void => {
      const next = readWorkspaceSize(host)
      if (!next) return
      setWorkspaceSize((prev) =>
        prev?.width === next.width && prev.height === next.height ? prev : next
      )
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(host)
    const slot = host.closest<HTMLElement>('.floating-item')
    if (slot) observer.observe(slot)
    return () => observer.disconnect()
  }, [])

  const fontStack = terminalFontStack(settings.fontFamily)
  const scrollbarWidth = settings.scrollback === 0 ? 0 : DEFAULT_TERMINAL_SCROLLBAR_W
  const cellMetrics = workspaceSize
    ? measureCellMetrics(fontStack, settings.fontSize, TERMINAL_LINE_HEIGHT)
    : null

  // Sorted by pane id so the order never follows the tabs. React moves keyed
  // siblings that change order, and moving a <webview> reloads its page, so
  // reordering tabs mustn't reorder the panes.
  const placed = useMemo(
    () =>
      layout.tabs
        .flatMap((tab) => {
          const { panes } = arrange(tab.root)
          return allPanes(tab.root).map((pane) => ({
            tab,
            pane,
            rect: panes.get(pane.id) ?? { x: 0, y: 0, w: 1, h: 1 }
          }))
        })
        .sort((a, b) => (a.pane.id < b.pane.id ? -1 : 1)),
    [layout.tabs]
  )

  const active = layout.tabs.find((t) => t.id === layout.activeTabId)
  const dividers = useMemo(() => (active ? arrange(active.root).dividers : []), [active])

  const startDrag = (d: Divider, e: React.PointerEvent<HTMLDivElement>): void => {
    const host = ref.current
    if (!host || !active) return
    e.preventDefault()
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    const box = host.getBoundingClientRect()
    const move = (ev: PointerEvent): void => {
      const split = findSplit(active.root, d.splitId)
      if (!split) return
      const pos =
        d.direction === 'row'
          ? (ev.clientX - box.left) / box.width
          : (ev.clientY - box.top) / box.height
      dispatch({
        type: 'resize',
        splitId: d.splitId,
        sizes: dragSizes(split, d.splitRect, d.index, pos)
      })
    }
    const up = (): void => {
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', up)
      target.removeEventListener('pointercancel', up)
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', up)
    target.addEventListener('pointercancel', up)
  }

  const equalizeSplit = (d: Divider): void => {
    if (!active) return
    const split = findSplit(active.root, d.splitId)
    if (!split || split.children.length === 0) return
    const equal = 1 / split.children.length
    dispatch({
      type: 'resize',
      splitId: d.splitId,
      sizes: split.children.map(() => equal)
    })
  }

  return (
    <div className="workspace" ref={ref}>
      {placed.map(({ tab, pane, rect }) => {
        const visible = tab.id === layout.activeTabId
        const multi = tab.root.type === 'split'
        const paneLabels = labels.get(pane.id)
        const labelCount = paneLabels?.length ?? 0
        const initialGrid =
          !pane.url && !pane.pr && !pane.review && !pane.teamBoard && workspaceSize && cellMetrics
            ? estimatePaneGridSize(tab.root, pane.id, workspaceSize, cellMetrics, {
                chrome: { scrollbarWidth },
                labelCount
              })
            : null
        const estimateInitialSize = (): TerminalGridSize | null => {
          const size = readWorkspaceSize(ref.current)
          if (!size) return null
          return estimatePaneGridSize(
            tab.root,
            pane.id,
            size,
            measureCellMetrics(fontStack, settings.fontSize, TERMINAL_LINE_HEIGHT),
            { chrome: { scrollbarWidth }, labelCount }
          )
        }
        return (
          <div
            key={pane.id}
            className="pane-slot"
            style={{
              left: pct(rect.x),
              top: pct(rect.y),
              width: pct(rect.w),
              height: pct(rect.h),
              display: visible ? 'block' : 'none'
            }}
          >
            {pane.url ? (
              <WebPane
                pane={{ ...pane, url: pane.url }}
                focused={tab.activePaneId === pane.id && (multi || visible)}
                visible={visible}
                onFocus={() => dispatch({ type: 'focusPane', paneId: pane.id })}
                onPage={(url, title) => dispatch({ type: 'setPage', paneId: pane.id, url, title })}
              />
            ) : pane.pr ? (
              <PrPane
                pane={{ ...pane, pr: pane.pr }}
                focused={tab.activePaneId === pane.id && (multi || visible)}
                visible={visible}
                onFocus={() => dispatch({ type: 'focusPane', paneId: pane.id })}
                onTitle={(title) => dispatch({ type: 'setPrTitle', paneId: pane.id, title })}
              />
            ) : pane.review ? (
              <ReviewPane
                pane={{ ...pane, review: pane.review }}
                focused={tab.activePaneId === pane.id && (multi || visible)}
                visible={visible}
                focusFile={reviewFocusFiles?.[pane.id] ?? null}
                turns={turns}
                onTurn={(turn) => dispatch({ type: 'setReviewTurn', paneId: pane.id, turn })}
                onFocus={() => dispatch({ type: 'focusPane', paneId: pane.id })}
                onTitle={(title, branch) =>
                  dispatch({ type: 'setReviewTitle', paneId: pane.id, title, branch })
                }
              />
            ) : pane.teamBoard ? (
              <TeamBoardPane
                pane={{ ...pane, teamBoard: pane.teamBoard }}
                team={teams.find((t) => t.id === pane.teamBoard) ?? null}
                focused={tab.activePaneId === pane.id && (multi || visible)}
                visible={visible}
                onFocus={() => dispatch({ type: 'focusPane', paneId: pane.id })}
                onTitle={(title) => dispatch({ type: 'setTeamBoardTitle', paneId: pane.id, title })}
                onRevealPane={(id) => onRevealPane?.(id)}
                onReopenMember={(team, member) => onReopenTeamMember?.(team, member)}
              />
            ) : (
              (() => {
                const preset = presets.find((p) => p.id === pane.presetId)
                return (
                  <TerminalPane
                    pane={pane}
                    presetName={preset?.name ?? pane.presetId}
                    isRemote={Boolean(preset?.host)}
                    settings={settings}
                    theme={theme}
                    focused={tab.activePaneId === pane.id && (multi || visible)}
                    visible={visible}
                    labels={paneLabels}
                    initialCols={initialGrid?.cols}
                    initialRows={initialGrid?.rows}
                    estimateInitialSize={estimateInitialSize}
                    onTitleChange={(title) => onTerminalTitle?.(pane.id, title)}
                    onSplit={onSplitPane ? (dir) => onSplitPane(pane.id, dir) : undefined}
                    onFocus={() => dispatch({ type: 'focusPane', paneId: pane.id })}
                    onStarted={(cwd) => dispatch({ type: 'setCwd', paneId: pane.id, cwd })}
                  />
                )
              })()
            )}
          </div>
        )
      })}
      {dividers.map((d) => {
        const r = d.splitRect
        const style: React.CSSProperties =
          d.direction === 'row'
            ? { left: pct(d.at), top: pct(r.y), height: pct(r.h) }
            : { top: pct(d.at), left: pct(r.x), width: pct(r.w) }
        return (
          <div
            key={`${d.splitId}:${d.index}`}
            role="separator"
            aria-orientation={d.direction === 'row' ? 'vertical' : 'horizontal'}
            aria-label="Resize panes (double-click to equalize)"
            title="Drag to resize · double-click to equalize"
            className={`divider ${d.direction}`}
            style={style}
            onPointerDown={(e) => startDrag(d, e)}
            onDoubleClick={() => equalizeSplit(d)}
          />
        )
      })}
    </div>
  )
}
