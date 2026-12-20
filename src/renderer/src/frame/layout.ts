// How frame nodes become flexbox: the CSS each cell gets from its sizing and
// its siblings. Pure, so it can be tested without a DOM.
import {
  isShown,
  sizeOf,
  type DropZone,
  type FrameContainer,
  type FrameNode,
  type FramePanel,
  type FrameState
} from '@shared/frame'
import type { WidgetInfo } from '@shared/widgets'

/** Smallest a panel gets while dragging or squeezed. */
export const MIN_PANEL = 48
/** The terminals keep at least this much. */
export const MIN_WORKSPACE = { row: 320, column: 120 }

export interface SizingContext {
  /** Widgets that size to their content ("sizing": "content"). */
  contentWidgets: ReadonlySet<string>
  state: FrameState
}

export type CellSize = number | 'auto' | 'flex'

/**
 * A node's size along a split of direction `dir`, counting content-sized
 * widgets as 'auto'. A split stacked the same way whose shown children all
 * fit their content (or are folded) fits its content too, so a column of
 * folded widgets doesn't hold on to empty room.
 */
export function cellSize(n: FrameNode, ctx: SizingContext, dir?: 'row' | 'column'): CellSize {
  if (n.type === 'panel' && n.widget && ctx.contentWidgets.has(n.widget) && n.size === undefined)
    return 'auto'
  const own = sizeOf(n)
  if (own !== undefined) return own
  if (dir && n.type === 'split' && n.direction === dir && n.flex === undefined) {
    const shown = n.children.filter((c) => isShown(c, ctx.state))
    const fits = (c: FrameNode): boolean =>
      (dir === 'column' && c.collapsed === true) || cellSize(c, ctx, dir) === 'auto'
    if (shown.length > 0 && shown.every(fits)) return 'auto'
  }
  return 'flex'
}

const holdsWorkspace = (n: FrameNode): boolean =>
  n.type === 'panel' ? n.panel === 'workspace' : n.children.some((c) => holdsWorkspace(c))

export function minSize(n: FrameNode, direction: 'row' | 'column'): number {
  return holdsWorkspace(n) ? MIN_WORKSPACE[direction] : MIN_PANEL
}

/**
 * The flex style of a split's child. `shown` are the split's children that
 * take room. When none of them flexes, the fixed ones grow to fill the split,
 * so a column holding only fixed-size panels has no empty space at its end.
 */
export function cellStyle(
  n: FrameNode,
  parent: FrameContainer | null,
  shown: readonly FrameNode[],
  ctx: SizingContext
): React.CSSProperties {
  if (!parent || parent.type === 'tabs') return { flex: '1 1 0px' }
  const dir = parent.direction
  const main = dir === 'row' ? 'Width' : 'Height'
  if (n.collapsed && dir === 'column') return { flex: 'none' }
  const size = cellSize(n, ctx, dir)
  if (size === 'auto') {
    const style: React.CSSProperties = { flex: 'none' }
    if (n.max !== undefined) {
      style[`max${main}`] = n.max <= 1 ? `${String(n.max * 100)}%` : `${String(n.max)}px`
    }
    return style
  }
  const min = minSize(n, dir)
  if (typeof size === 'number') {
    const flexes = shown.some(
      (c) => cellSize(c, ctx, dir) === 'flex' && !(c.collapsed && dir === 'column')
    )
    return {
      flex: `${flexes ? '0' : '1'} 1 ${String(size)}px`,
      [`min${main}`]: Math.min(min, size)
    }
  }
  return { flex: `${String(n.flex ?? 1)} 1 0px`, [`min${main}`]: min }
}

/** What a tab or a title row calls a node. */
export function nodeLabel(n: FrameNode, widgets: ReadonlyMap<string, WidgetInfo>): string {
  if (n.type !== 'panel') return n.title ?? (n.type === 'tabs' ? 'Tabs' : 'Group')
  return panelLabel(n, widgets)
}

export function panelLabel(p: FramePanel, widgets: ReadonlyMap<string, WidgetInfo>): string {
  switch (p.panel) {
    case 'widget':
      return (p.widget && widgets.get(p.widget)?.manifest?.name) ?? p.widget ?? 'Widget'
    case 'workspace':
      return 'Terminals'
    case 'tabbar':
      return 'Tabs'
    case 'sessions':
      return 'Sessions'
    case 'activity':
      return 'Activity'
    case 'clock':
      return 'Clock'
    case 'image':
      return 'Image'
    case 'monitor':
      return 'System'
    case 'prs':
      return 'Pull requests'
    case 'tasks':
      return 'Tasks'
    case 'runs':
      return 'Runs'
    case 'teams':
      return 'Teams'
    case 'commands':
      return 'Commands'
  }
}

/** The CSS anchor name of a widget's or the workspace's placeholder. */
export const slotName = (key: string): string => `--slot-${key.replace(/[^a-z0-9-]/gi, '-')}`

/** Pointer travel in pixels before a press on a panel header or tab becomes a drag. */
export const DRAG_THRESHOLD_PX = 5

export interface BoxRect {
  left: number
  top: number
  width: number
  height: number
}

/** Whether a panel can be dragged to another place in the frame. */
export function isDraggablePanel(p: FramePanel): boolean {
  return p.panel !== 'workspace' && p.panel !== 'tabbar'
}

/**
 * Determine which drop zone of `rect` contains `(clientX, clientY)`: the
 * center `'tab'` zone when `allowTab` is true, or the nearest edge strip
 * (`'left' | 'right' | 'top' | 'bottom'`). Returns `null` outside `rect`.
 */
export function computeDropZone(
  rect: BoxRect,
  clientX: number,
  clientY: number,
  allowTab: boolean
): DropZone | null {
  if (rect.width <= 0 || rect.height <= 0) return null
  const dLeft = clientX - rect.left
  const dRight = rect.left + rect.width - clientX
  const dTop = clientY - rect.top
  const dBottom = rect.top + rect.height - clientY
  if (dLeft < 0 || dRight < 0 || dTop < 0 || dBottom < 0) return null

  if (allowTab) {
    const edgeX = Math.min(rect.width * 0.3, Math.max(18, Math.min(72, rect.width * 0.25)))
    const edgeY = Math.min(rect.height * 0.3, Math.max(18, Math.min(72, rect.height * 0.25)))
    if (dLeft >= edgeX && dRight >= edgeX && dTop >= edgeY && dBottom >= edgeY) return 'tab'
    const candidates: readonly [DropZone, number][] = [
      ['left', dLeft / edgeX],
      ['right', dRight / edgeX],
      ['top', dTop / edgeY],
      ['bottom', dBottom / edgeY]
    ]
    let best: [DropZone, number] = ['left', Number.POSITIVE_INFINITY]
    for (const c of candidates) {
      if (c[1] < best[1]) best = [c[0], c[1]]
    }
    return best[0]
  }

  const candidates: readonly [DropZone, number][] = [
    ['left', dLeft / rect.width],
    ['right', dRight / rect.width],
    ['top', dTop / rect.height],
    ['bottom', dBottom / rect.height]
  ]
  let best: [DropZone, number] = ['left', Number.POSITIVE_INFINITY]
  for (const c of candidates) {
    if (c[1] < best[1]) best = [c[0], c[1]]
  }
  return best[0]
}

/** Preview highlight rectangle for a drop zone inside a target panel's box. */
export function dropOverlayRect(rect: BoxRect, zone: DropZone): BoxRect {
  if (zone === 'tab') {
    const inset = 3
    return {
      left: rect.left + inset,
      top: rect.top + inset,
      width: Math.max(0, rect.width - inset * 2),
      height: Math.max(0, rect.height - inset * 2)
    }
  }
  if (zone === 'left') {
    return {
      left: rect.left,
      top: rect.top,
      width: Math.round(rect.width * 0.5),
      height: rect.height
    }
  }
  if (zone === 'right') {
    const half = Math.round(rect.width * 0.5)
    return {
      left: rect.left + half,
      top: rect.top,
      width: rect.width - half,
      height: rect.height
    }
  }
  if (zone === 'top') {
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: Math.round(rect.height * 0.5)
    }
  }
  const half = Math.round(rect.height * 0.5)
  return {
    left: rect.left,
    top: rect.top + half,
    width: rect.width,
    height: rect.height - half
  }
}

/** Short label shown inside the drop preview badge. */
export function dropZoneLabel(zone: DropZone, targetLabel: string): string {
  switch (zone) {
    case 'tab':
      return `Tab with ${targetLabel}`
    case 'left':
      return `Split left of ${targetLabel}`
    case 'right':
      return `Split right of ${targetLabel}`
    case 'top':
      return `Split above ${targetLabel}`
    case 'bottom':
      return `Split below ${targetLabel}`
  }
}
