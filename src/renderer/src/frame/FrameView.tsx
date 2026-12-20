import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  activeChild,
  canMovePanel,
  dragDivider,
  equalizeSplit,
  findPanelSlot,
  isFolded,
  isShown,
  movePanel,
  reorderTabInFrame,
  setActiveTab,
  toggleCollapsed,
  toggleMode,
  type DragStart,
  type DropZone,
  type Edges,
  type FrameContainer,
  type FrameNode,
  type FramePanel,
  type FrameState,
  type FrameTabs,
  type PanelKind
} from '@shared/frame'
import type { WidgetInfo } from '@shared/widgets'
import { dragPointer } from '../drag'
import { reloadBrokenWidgets, type WidgetReloadApi } from '../widgets/diagnostics'
import { FrameActionsContext } from './hudContext'
import {
  cellSize,
  cellStyle,
  computeDropZone,
  DRAG_THRESHOLD_PX,
  dropOverlayRect,
  dropZoneLabel,
  isDraggablePanel,
  minSize,
  nodeLabel,
  panelLabel,
  slotName,
  type BoxRect,
  type SizingContext
} from './layout'

/** What a panel drawn by the app (not by the frame) needs to know about its place. */
export interface PanelPlace {
  edges: Edges
  /** On screen: shown, not folded, in the selected tab. */
  visible: boolean
  collapsed: boolean
  /** Folding works in column splits. */
  canCollapse: boolean
  toggleCollapsed: () => void
  /** Jump straight to a session pane, when wired by the host. */
  onFocusSession?: (paneId: string) => void
  /** Jump to the next session waiting on input, when wired by the host. */
  onNextAttention?: () => void
}

export interface FrameViewProps {
  tree: FrameNode
  state: FrameState
  visible: ReadonlySet<string>
  edges: ReadonlyMap<string, Edges>
  widgets: ReadonlyMap<string, WidgetInfo>
  sizing: SizingContext
  /** Heights reported by content-sized widgets, by widget id. */
  contentHeights: Readonly<Record<string, number>>
  onChange: (tree: FrameNode) => void
  onReloadWidget: (id: string) => void
  /** Rescan/reload widgets list, used when reloading a widget with a manifest error. */
  onReloadWidgets?: () => void
  /** Jump straight to a concrete session when a HUD traffic blip is clicked. */
  onFocusSession?: (paneId: string) => void
  /** Jump to the next session waiting on input when the HUD INPUT pill is clicked. */
  onNextAttention?: () => void
  /** Draws the panels the frame doesn't: the tab bar, sessions, activity, clock, image, monitor. */
  renderPanel: (p: FramePanel, place: PanelPlace) => React.ReactNode
}

const NO_EDGES: Edges = { top: false, left: false }

/** Panels that get the frame's title row, unless they sit in a tab group. */
const TITLED: readonly PanelKind[] = ['monitor', 'prs', 'tasks', 'runs', 'teams', 'commands']

/** Panels without a header bar that get a subtle hover drag grip when standalone. */
const HEADERLESS_DRAGGABLE: readonly PanelKind[] = ['clock', 'image']

const edgeClass = (e: Edges | undefined): string =>
  `${e?.top ? ' at-top' : ''}${e?.left ? ' at-left' : ''}`

type DropTarget =
  | {
      kind: 'panel'
      targetPanelId: string
      targetLabel: string
      zone: DropZone
      rect: BoxRect
    }
  | {
      kind: 'tab-reorder'
      tabsId: string
      targetTabId: string
      indicator: BoxRect
    }

interface ActiveDrag {
  panelId: string
  label: string
  sourceTabsId: string | null
  x: number
  y: number
  target: DropTarget | null
}

interface DragController {
  draggingPanelId: string | null
  beginDrag: (
    e: React.PointerEvent<HTMLElement>,
    panelId: string,
    label: string,
    sourceTabsId: string | null
  ) => void
  isClickSuppressed: () => boolean
}

const toBoxRect = (r: DOMRect): BoxRect => ({
  left: r.left,
  top: r.top,
  width: r.width,
  height: r.height
})

const inRect = (r: BoxRect, x: number, y: number): boolean =>
  r.width > 0 &&
  r.height > 0 &&
  x >= r.left &&
  x <= r.left + r.width &&
  y >= r.top &&
  y <= r.top + r.height

/**
 * The window's panels as nested flexboxes. Terminals and widgets aren't drawn
 * here: each gets an empty placeholder that the floating layer (Floating.tsx)
 * puts the real thing over, so moving a panel never reloads it.
 */
export function FrameView(props: FrameViewProps): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)
  const [refreshed, setRefreshed] = useState<{
    source: ReadonlyMap<string, WidgetInfo>
    map: ReadonlyMap<string, WidgetInfo>
  } | null>(null)
  const effectiveWidgets = refreshed?.source === props.widgets ? refreshed.map : props.widgets

  const treeRef = useRef(props.tree)
  const onChangeRef = useRef(props.onChange)
  const propsWidgetsRef = useRef(props.widgets)
  const widgetsRef = useRef(effectiveWidgets)
  const onReloadWidgetRef = useRef(props.onReloadWidget)
  const onReloadWidgetsRef = useRef(props.onReloadWidgets)
  const cleanupDragRef = useRef<(() => void) | null>(null)
  const suppressClickRef = useRef(false)
  const [drag, setDrag] = useState<ActiveDrag | null>(null)

  useEffect(() => {
    treeRef.current = props.tree
    onChangeRef.current = props.onChange
    propsWidgetsRef.current = props.widgets
    widgetsRef.current = effectiveWidgets
    onReloadWidgetRef.current = props.onReloadWidget
    onReloadWidgetsRef.current = props.onReloadWidgets
  })

  const handleReloadWidget = useCallback((id: string) => {
    const info = widgetsRef.current.get(id)
    if (info?.manifest) {
      onReloadWidgetRef.current(id)
      return
    }
    const widgetsApi = window.cockpit.widgets as WidgetReloadApi
    void reloadBrokenWidgets(widgetsApi, onReloadWidgetsRef.current).then((list) => {
      if (!list) return
      const nextMap = new Map(list.map((w) => [w.id, w]))
      setRefreshed({ source: propsWidgetsRef.current, map: nextMap })
      if (nextMap.get(id)?.manifest) onReloadWidgetRef.current(id)
    })
  }, [])

  const frameActions = useMemo(
    () => ({
      onFocusSession: props.onFocusSession,
      onNextAttention: props.onNextAttention
    }),
    [props.onFocusSession, props.onNextAttention]
  )

  useEffect(
    () => () => {
      cleanupDragRef.current?.()
    },
    []
  )

  const resolveDropTarget = useCallback(
    (
      clientX: number,
      clientY: number,
      sourcePanelId: string,
      sourceTabsId: string | null
    ): DropTarget | null => {
      const rootEl = rootRef.current
      if (!rootEl) return null
      const curTree = treeRef.current
      const curWidgets = widgetsRef.current

      // 1. Tab strip hit-test: reorder within same tab group, or tabify into another tab group.
      const strips = rootEl.querySelectorAll<HTMLElement>('[data-frame-tab-strip]')
      for (const strip of strips) {
        const stripRect = toBoxRect(strip.getBoundingClientRect())
        if (!inRect(stripRect, clientX, clientY)) continue
        const tabsId = strip.dataset.frameTabStrip
        if (!tabsId) continue

        if (tabsId === sourceTabsId) {
          const pills = [...strip.querySelectorAll<HTMLElement>('[data-frame-tab]')]
          const sourceIdx = pills.findIndex((p) => p.dataset.frameTab === sourcePanelId)
          let closest: { el: HTMLElement; idx: number; dist: number } | null = null
          for (let i = 0; i < pills.length; i++) {
            const pill = pills[i]
            if (!pill) continue
            const pr = pill.getBoundingClientRect()
            const mid = pr.left + pr.width / 2
            const dist = Math.abs(clientX - mid)
            if (!closest || dist < closest.dist) closest = { el: pill, idx: i, dist }
          }
          const targetTabId = closest?.el.dataset.frameTab
          if (!closest || !targetTabId || targetTabId === sourcePanelId) return null
          const pr = closest.el.getBoundingClientRect()
          const placeBefore =
            sourceIdx >= 0 ? closest.idx < sourceIdx : clientX < pr.left + pr.width / 2
          const edgeX = placeBefore ? pr.left : pr.right
          return {
            kind: 'tab-reorder',
            tabsId,
            targetTabId,
            indicator: {
              left: edgeX - 1,
              top: pr.top + 2,
              width: 2,
              height: Math.max(12, pr.height - 4)
            }
          }
        }

        // Dragging an external panel onto another tab group's header adds it as a tab there.
        const pills = [...strip.querySelectorAll<HTMLElement>('[data-frame-tab]')]
        const hoveredPill = pills.find((p) =>
          inRect(toBoxRect(p.getBoundingClientRect()), clientX, clientY)
        )
        const targetPanelId = hoveredPill?.dataset.frameTab ?? strip.dataset.frameActiveTab
        if (targetPanelId && canMovePanel(curTree, sourcePanelId, targetPanelId, 'tab')) {
          const slot = findPanelSlot(curTree, targetPanelId)
          const tabsBox = strip.closest<HTMLElement>('[data-frame-tabs]')
          const targetRect = toBoxRect((tabsBox ?? strip).getBoundingClientRect())
          return {
            kind: 'panel',
            targetPanelId,
            targetLabel: slot ? panelLabel(slot.panel, curWidgets) : targetPanelId,
            zone: 'tab',
            rect: targetRect
          }
        }
        return null
      }

      // 2. Visible panel slot hit-test (works reliably over floating terminals & widget iframes).
      const panelEls = rootEl.querySelectorAll<HTMLElement>('[data-frame-panel]')
      for (const el of panelEls) {
        const targetPanelId = el.dataset.framePanel
        if (!targetPanelId || targetPanelId === sourcePanelId) continue
        const rect = toBoxRect(el.getBoundingClientRect())
        if (!inRect(rect, clientX, clientY)) continue
        const slot = findPanelSlot(curTree, targetPanelId)
        if (!slot) continue
        const allowTab = isDraggablePanel(slot.panel)
        const zone = computeDropZone(rect, clientX, clientY, allowTab)
        if (!zone || !canMovePanel(curTree, sourcePanelId, targetPanelId, zone)) return null
        // When dropping onto a panel inside a tab group, preview against the whole tab group box.
        const tabsBox =
          slot.parent?.type === 'tabs' ? el.closest<HTMLElement>('[data-frame-tabs]') : null
        const previewRect = tabsBox ? toBoxRect(tabsBox.getBoundingClientRect()) : rect
        return {
          kind: 'panel',
          targetPanelId,
          targetLabel: panelLabel(slot.panel, curWidgets),
          zone,
          rect: previewRect
        }
      }
      return null
    },
    []
  )

  const beginDrag = useCallback(
    (
      e: React.PointerEvent<HTMLElement>,
      panelId: string,
      label: string,
      sourceTabsId: string | null
    ) => {
      if (e.button !== 0) return
      cleanupDragRef.current?.()
      const x0 = e.clientX
      const y0 = e.clientY
      let started = false

      const cleanup = (): void => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('keydown', onKey)
        if (cleanupDragRef.current === cleanup) cleanupDragRef.current = null
      }

      const onMove = (ev: PointerEvent): void => {
        if (!started) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_THRESHOLD_PX) return
          started = true
          window.getSelection()?.removeAllRanges()
        }
        const target = resolveDropTarget(ev.clientX, ev.clientY, panelId, sourceTabsId)
        setDrag({ panelId, label, sourceTabsId, x: ev.clientX, y: ev.clientY, target })
      }

      const endDrag = (commit: boolean, ev?: PointerEvent): void => {
        cleanup()
        if (!started) return
        suppressClickRef.current = true
        requestAnimationFrame(() => {
          suppressClickRef.current = false
        })
        if (commit && ev) {
          const target = resolveDropTarget(ev.clientX, ev.clientY, panelId, sourceTabsId)
          if (target?.kind === 'tab-reorder') {
            onChangeRef.current(
              reorderTabInFrame(treeRef.current, target.tabsId, panelId, target.targetTabId)
            )
          } else if (target?.kind === 'panel') {
            onChangeRef.current(
              movePanel(treeRef.current, panelId, target.targetPanelId, target.zone)
            )
          }
        }
        setDrag(null)
      }

      const onUp = (ev: PointerEvent): void => {
        endDrag(true, ev)
      }
      const onCancel = (): void => {
        endDrag(false)
      }
      const onKey = (ev: KeyboardEvent): void => {
        if (started && ev.key === 'Escape') {
          ev.preventDefault()
          endDrag(false)
        }
      }

      cleanupDragRef.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('keydown', onKey)
    },
    [resolveDropTarget]
  )

  const isClickSuppressed = useCallback(() => suppressClickRef.current, [])

  const dragCtrl: DragController = {
    draggingPanelId: drag?.panelId ?? null,
    beginDrag,
    isClickSuppressed
  }

  return (
    <FrameActionsContext.Provider value={frameActions}>
      <div ref={rootRef} className="frame-cell frame-top">
        <Node
          {...props}
          widgets={effectiveWidgets}
          onReloadWidget={handleReloadWidget}
          node={props.tree}
          parent={null}
          drag={dragCtrl}
        />
        {drag && <DragOverlay drag={drag} />}
      </div>
    </FrameActionsContext.Provider>
  )
}

function DragOverlay({ drag }: { drag: ActiveDrag }): React.JSX.Element {
  const panelOverlay =
    drag.target?.kind === 'panel' ? dropOverlayRect(drag.target.rect, drag.target.zone) : null

  return (
    <>
      {/* Transparent capture shield above floating terminals & widget iframes during active drag. */}
      <div
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 49,
          cursor: 'grabbing',
          background: 'transparent',
          userSelect: 'none'
        }}
      />
      {panelOverlay && drag.target?.kind === 'panel' && (
        <div
          data-drop-zone={drag.target.zone}
          style={{
            position: 'fixed',
            left: panelOverlay.left,
            top: panelOverlay.top,
            width: panelOverlay.width,
            height: panelOverlay.height,
            zIndex: 50,
            pointerEvents: 'none',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'color-mix(in srgb, var(--accent) 18%, transparent)',
            border: '2px solid var(--accent)',
            borderRadius: 'var(--radius)',
            transition: 'left 60ms ease, top 60ms ease, width 60ms ease, height 60ms ease'
          }}
        >
          <span
            style={{
              padding: '3px 8px',
              borderRadius: 'var(--radius)',
              background: 'var(--bg-raised)',
              border: '1px solid var(--accent)',
              color: 'var(--fg)',
              fontSize: 11,
              fontWeight: 600,
              letterSpacing: '0.02em',
              whiteSpace: 'nowrap',
              boxShadow: '0 4px 12px rgba(0, 0, 0, 0.28)'
            }}
          >
            {dropZoneLabel(drag.target.zone, drag.target.targetLabel)}
          </span>
        </div>
      )}
      {drag.target?.kind === 'tab-reorder' && (
        <div
          style={{
            position: 'fixed',
            left: drag.target.indicator.left,
            top: drag.target.indicator.top,
            width: drag.target.indicator.width,
            height: drag.target.indicator.height,
            zIndex: 50,
            pointerEvents: 'none',
            background: 'var(--accent)',
            borderRadius: 1
          }}
        />
      )}
      <div
        style={{
          position: 'fixed',
          left: drag.x + 12,
          top: drag.y + 12,
          zIndex: 51,
          pointerEvents: 'none',
          padding: '3px 8px',
          borderRadius: 'var(--radius)',
          background: 'var(--bg-raised)',
          border: '1px solid var(--border)',
          color: 'var(--fg)',
          fontSize: 11,
          letterSpacing: 'var(--header-tracking)',
          textTransform: 'var(--header-case)' as React.CSSProperties['textTransform'],
          boxShadow: '0 4px 14px rgba(0, 0, 0, 0.32)'
        }}
      >
        {drag.label}
      </div>
    </>
  )
}

interface NodeProps extends FrameViewProps {
  node: FrameNode
  parent: FrameContainer | null
  drag: DragController
}

function Node(props: NodeProps): React.JSX.Element {
  const { node } = props
  if (node.type === 'panel') return <Panel {...props} node={node} />
  if (node.type === 'tabs') return <Tabs {...props} node={node} />
  return <Split {...props} node={node} />
}

/** A title row: a group's name and the button that switches it between a column and tabs. */
function GroupHead({
  node,
  onChange,
  tree,
  children
}: {
  node: FrameContainer
  tree: FrameNode
  onChange: (t: FrameNode) => void
  children?: React.ReactNode
}): React.JSX.Element {
  const tabs = node.type === 'tabs'
  return (
    <header className="frame-head group-head">
      {children ?? <span className="frame-title">{node.title}</span>}
      {node.title && (
        <button
          type="button"
          tabIndex={-1}
          className="icon"
          title={tabs ? 'Show stacked' : 'Show as tabs'}
          onClick={() => onChange(toggleMode(tree, node.id))}
        >
          {tabs ? '☰' : '⧉'}
        </button>
      )}
    </header>
  )
}

function Split(
  props: NodeProps & { node: Extract<FrameNode, { type: 'split' }> }
): React.JSX.Element {
  const { node, state, tree, onChange, sizing } = props
  const shown = node.children.filter((c) => isShown(c, state))
  const dir = node.direction

  const startDrag = (e: React.PointerEvent<HTMLDivElement>, a: FrameNode, b: FrameNode): void => {
    const cellA = e.currentTarget.parentElement
    const cellB = cellA?.nextElementSibling
    if (!(cellB instanceof HTMLElement) || !cellA) return
    const px = (el: Element): number =>
      el instanceof HTMLElement ? (dir === 'row' ? el.offsetWidth : el.offsetHeight) : 0
    const start: DragStart = {
      px: [px(cellA), px(cellB)],
      min: [minSize(a, dir), minSize(b, dir)]
    }
    const autoSide =
      cellSize(a, sizing, dir) === 'auto' ? 0 : cellSize(b, sizing, dir) === 'auto' ? 1 : null
    if (autoSide !== null) {
      // The fixed side can grow by what the flexible siblings can give up.
      const cells = [...(cellA.parentElement?.children ?? [])]
      const slack = shown.reduce((sum, c, i) => {
        const cell = cells[i]
        if (!cell || cellSize(c, sizing, dir) !== 'flex' || c.collapsed) return sum
        return sum + Math.max(0, px(cell) - minSize(c, dir))
      }, 0)
      const fixed = autoSide === 0 ? 1 : 0
      start.auto = { side: autoSide, room: start.px[fixed] + slack }
    }
    const from = tree
    dragPointer(e, (dx, dy) => {
      onChange(dragDivider(from, node.id, [a.id, b.id], start, dir === 'row' ? dx : dy))
    })
  }

  return (
    <div
      className={`frame-node frame-split ${dir}${node.title ? ' titled' : ''}${edgeClass(props.edges.get(node.id))}`}
    >
      {node.title && <GroupHead node={node} tree={tree} onChange={onChange} />}
      <div className={`frame-children ${dir}`}>
        {shown.map((c, i) => {
          const next = shown[i + 1]
          const canDrag = next !== undefined && draggable(c, next, dir, sizing)
          return (
            <div key={c.id} className="frame-cell" style={cellStyle(c, node, shown, sizing)}>
              <Node {...props} node={c} parent={node} />
              {canDrag && (
                <div
                  className={`frame-divider ${dir}`}
                  role="separator"
                  aria-orientation={dir === 'row' ? 'vertical' : 'horizontal'}
                  title="Drag to resize · Double-click to equalize"
                  onPointerDown={(e) => startDrag(e, c, next)}
                  onDoubleClick={() => onChange(equalizeSplit(tree, node.id, [c.id, next.id]))}
                />
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

/**
 * A divider moves between two neighbours when both can change size, or when
 * one fits its content and the other has a pixel size.
 */
function draggable(
  a: FrameNode,
  b: FrameNode,
  dir: 'row' | 'column',
  sizing: SizingContext
): boolean {
  if (dir === 'column' && (a.collapsed === true || b.collapsed === true)) return false
  const sa = cellSize(a, sizing, dir)
  const sb = cellSize(b, sizing, dir)
  if (sa === 'auto' && sb === 'auto') return false
  if (sa === 'auto') return typeof sb === 'number'
  if (sb === 'auto') return typeof sa === 'number'
  return true
}

function Tabs(props: NodeProps & { node: FrameTabs }): React.JSX.Element {
  const { node, state, tree, onChange, widgets, onReloadWidget, drag } = props
  const shown = node.children.filter((c) => isShown(c, state))
  const active = activeChild(node, state)
  const activeWidget = active?.type === 'panel' ? active.widget : undefined
  return (
    <div
      data-frame-tabs={node.id}
      className={`frame-node frame-tabs${edgeClass(props.edges.get(node.id))}`}
    >
      <GroupHead node={node} tree={tree} onChange={onChange}>
        <div
          className="frame-tab-strip"
          role="tablist"
          data-frame-tab-strip={node.id}
          data-frame-active-tab={active?.type === 'panel' ? active.id : undefined}
        >
          {shown.map((c) => {
            const canDragTab = c.type === 'panel' && isDraggablePanel(c)
            const label = nodeLabel(c, widgets)
            return (
              <button
                type="button"
                tabIndex={-1}
                role="tab"
                key={c.id}
                data-frame-tab={c.id}
                aria-selected={c === active}
                className={c === active ? 'on' : ''}
                style={{
                  ...(canDragTab ? { cursor: 'grab' } : {}),
                  ...(drag.draggingPanelId === c.id ? { opacity: 0.45 } : {})
                }}
                onPointerDown={
                  canDragTab ? (e) => drag.beginDrag(e, c.id, label, node.id) : undefined
                }
                onClick={() => {
                  if (drag.isClickSuppressed()) return
                  onChange(setActiveTab(tree, node.id, c.id))
                }}
              >
                {label}
              </button>
            )
          })}
        </div>
        {activeWidget && (
          <button
            type="button"
            tabIndex={-1}
            className="icon"
            title="Reload widget"
            onClick={() => onReloadWidget(activeWidget)}
          >
            ↻
          </button>
        )}
      </GroupHead>
      {shown.map((c) => (
        <div key={c.id} className={`frame-cell tab-page${c === active ? '' : ' hidden'}`}>
          <Node {...props} node={c} parent={node} />
        </div>
      ))}
    </div>
  )
}

function Panel(props: NodeProps & { node: FramePanel }): React.JSX.Element {
  const { node, parent, tree, onChange, visible, widgets, contentHeights, onReloadWidget, drag } =
    props
  const edges = props.edges.get(node.id) ?? NO_EDGES
  const inTabs = parent?.type === 'tabs'
  const canCollapse = parent?.type === 'split' && parent.direction === 'column'
  const collapsed = isFolded(node, parent)
  const toggle = (): void => {
    onChange(toggleCollapsed(tree, node.id))
  }
  const canDragPanel = isDraggablePanel(node) && !inTabs
  const label = panelLabel(node, widgets)
  const isBeingDragged = drag.draggingPanelId === node.id
  const cls = `frame-node frame-panel panel-${node.panel}${collapsed ? ' collapsed' : ''}${edgeClass(edges)}`

  const onHeaderPointerDown = (e: React.PointerEvent<HTMLElement>): void => {
    if (!canDragPanel) return
    const target = e.target instanceof Element ? e.target : null
    if (!target) return
    if (target.closest('[data-frame-drag-handle]')) {
      drag.beginDrag(e, node.id, label, null)
      return
    }
    if (!target.closest('.frame-head')) return
    // Allow dragging Activity by its tab strip once the 5px threshold is crossed;
    // ignore action buttons and form controls.
    const inActivityTabs = Boolean(target.closest('.activity-tabs'))
    if (
      !inActivityTabs &&
      target.closest(
        'button, input, select, textarea, a, [role="button"], [role="tab"], .frame-divider'
      )
    ) {
      return
    }
    drag.beginDrag(e, node.id, label, null)
  }

  const onPanelClickCapture = (e: React.MouseEvent<HTMLElement>): void => {
    if (drag.isClickSuppressed()) {
      e.stopPropagation()
      e.preventDefault()
    }
  }

  if (node.panel === 'workspace') {
    return (
      <section className={cls} data-frame-panel={node.id}>
        <div className="frame-slot" style={{ ['--slot' as string]: slotName('workspace') }} />
      </section>
    )
  }

  if (node.panel === 'widget' && node.widget) {
    const id = node.widget
    const info = widgets.get(id)
    const height = contentHeights[id]
    const content = info?.manifest?.sizing === 'content'
    return (
      <section
        className={cls}
        data-widget={id}
        data-frame-panel={node.id}
        style={isBeingDragged ? { opacity: 0.55 } : undefined}
        onPointerDown={onHeaderPointerDown}
        onClickCapture={onPanelClickCapture}
      >
        {!inTabs && (
          <PanelHead
            label={label}
            title={info?.dir}
            collapsed={collapsed}
            draggable={canDragPanel}
            onToggle={canCollapse ? toggle : undefined}
          >
            <button
              type="button"
              tabIndex={-1}
              className="icon"
              title="Reload widget"
              onClick={() => onReloadWidget(id)}
            >
              ↻
            </button>
          </PanelHead>
        )}
        {!collapsed &&
          (info?.manifest ? (
            <div
              className={`frame-slot${content ? ' content' : ''}`}
              style={{
                ['--slot' as string]: slotName(`w-${id}`),
                ...(content ? { height: height ?? 80 } : {})
              }}
            />
          ) : (
            <div className="widget-error">
              <strong>{id} could not be loaded</strong>
              <p>{info?.error ?? 'It is not installed.'}</p>
              {info && <p className="widget-dir">{info.dir}</p>}
              <button
                type="button"
                onClick={() => onReloadWidget(id)}
                style={{
                  marginTop: 8,
                  padding: '3px 8px',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius)',
                  background: 'var(--bg-raised)',
                  color: 'var(--fg)',
                  fontSize: 11,
                  cursor: 'pointer'
                }}
              >
                ↻ Reload
              </button>
            </div>
          ))}
      </section>
    )
  }

  const place: PanelPlace = {
    edges,
    visible: visible.has(node.id),
    collapsed,
    canCollapse,
    toggleCollapsed: toggle,
    onFocusSession: props.onFocusSession,
    onNextAttention: props.onNextAttention
  }
  const titled = TITLED.includes(node.panel) && !inTabs
  // Sessions renders its own .frame-head (which inherits -webkit-app-region: drag
  // when at-top); place a no-drag grip left of its hide button so it can always drag.
  const gripPos =
    !inTabs && !titled && canDragPanel
      ? node.panel === 'sessions'
        ? { top: 5, right: 28 }
        : HEADERLESS_DRAGGABLE.includes(node.panel)
          ? { top: 4, right: 4 }
          : null
      : null
  return (
    <section
      className={cls}
      data-frame-panel={node.id}
      style={{
        ...(gripPos ? { position: 'relative' } : {}),
        ...(isBeingDragged ? { opacity: 0.55 } : {})
      }}
      onPointerDown={onHeaderPointerDown}
      onClickCapture={onPanelClickCapture}
    >
      {titled && (
        <PanelHead
          label={label}
          collapsed={collapsed}
          draggable={canDragPanel}
          onToggle={canCollapse ? toggle : undefined}
        />
      )}
      {gripPos && <FloatingDragGrip label={label} top={gripPos.top} right={gripPos.right} />}
      {!(titled && collapsed) && props.renderPanel(node, place)}
    </section>
  )
}

function FloatingDragGrip({
  label,
  top = 4,
  right = 4
}: {
  label: string
  top?: number
  right?: number
}): React.JSX.Element {
  const [hovered, setHovered] = useState(false)
  return (
    <span
      data-frame-drag-handle="true"
      title={`Drag to move ${label}`}
      aria-label={`Drag to move ${label}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={
        {
          position: 'absolute',
          top,
          right,
          zIndex: 4,
          padding: '1px 5px',
          borderRadius: 'var(--radius)',
          background: hovered ? 'var(--bg-raised)' : 'transparent',
          border: hovered ? '1px solid var(--border)' : '1px solid transparent',
          color: hovered ? 'var(--fg)' : 'var(--muted)',
          opacity: hovered ? 0.95 : 0.3,
          fontSize: 11,
          lineHeight: '14px',
          cursor: 'grab',
          userSelect: 'none',
          WebkitAppRegion: 'no-drag',
          transition: 'opacity 120ms ease, background 120ms ease'
        } as React.CSSProperties
      }
    >
      ⋮⋮
    </span>
  )
}

function PanelHead({
  label,
  title,
  collapsed,
  draggable,
  onToggle,
  children
}: {
  label: string
  title?: string
  collapsed: boolean
  draggable?: boolean
  onToggle?: () => void
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <header className="frame-head panel-head" style={draggable ? { cursor: 'grab' } : undefined}>
      {onToggle ? (
        <button
          type="button"
          tabIndex={-1}
          className="widget-toggle"
          aria-expanded={!collapsed}
          title={collapsed ? 'Expand' : 'Collapse'}
          onClick={onToggle}
        >
          {collapsed ? '▸' : '▾'}
        </button>
      ) : (
        <span className="panel-head-pad" />
      )}
      <span
        className="frame-title"
        title={title ?? (draggable ? `${label} — drag to move` : undefined)}
      >
        {label}
      </span>
      {draggable && (
        <span
          data-frame-drag-handle="true"
          title={`Drag to move ${label}`}
          style={
            {
              flex: 'none',
              padding: '0 3px',
              color: 'var(--muted)',
              opacity: 0.45,
              fontSize: 11,
              cursor: 'grab',
              WebkitAppRegion: 'no-drag'
            } as React.CSSProperties
          }
        >
          ⋮⋮
        </span>
      )}
      {children}
    </header>
  )
}
