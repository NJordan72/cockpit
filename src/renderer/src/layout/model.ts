// Pure operations on the split tree. A tab's root is either one pane or a
// split whose children are laid out in a row or a column.
import { normalizeSizes, type LayoutNode, type PaneNode, type SplitNode } from '@shared/config'
import type { PrRef } from '@shared/prs'
import type { ReviewRef } from '@shared/review'

export type Direction = 'left' | 'right' | 'up' | 'down'

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface Divider {
  splitId: string
  /** The divider sits between children[index] and children[index + 1]. */
  index: number
  direction: 'row' | 'column'
  /** The split's own rect, needed to turn a drag into new sizes. */
  splitRect: Rect
  /** Position of the divider along the split's main axis, as a fraction of the window. */
  at: number
}

export const newId = (prefix: string): string => `${prefix}-${crypto.randomUUID().slice(0, 8)}`

export function makePane(presetId: string, cwd: string): PaneNode {
  return { type: 'pane', id: newId('pane'), presetId, cwd }
}

/** A pane showing a web page. `cwd` is where a split or shell opened from it starts. */
export function makeWebPane(url: string, cwd: string): PaneNode {
  return { ...makePane('shell', cwd), url }
}

/** A pane showing a pull request. `cwd` is the checkout it was opened from. */
export function makePrPane(pr: PrRef, cwd: string, title?: string): PaneNode {
  return { ...makePane('shell', cwd), pr, ...(title ? { title } : {}) }
}

/** A pane reviewing a branch's diff. `cwd` is the worktree or checkout being reviewed. */
export function makeReviewPane(review: ReviewRef, title?: string): PaneNode {
  return { ...makePane('shell', review.dir), review, ...(title ? { title } : {}) }
}

/** A pane showing a cross-harness team's shared message board. */
export function makeTeamBoardPane(teamId: string, cwd: string, title?: string): PaneNode {
  return { ...makePane('shell', cwd), teamBoard: teamId, ...(title ? { title } : {}) }
}

/** The tab already showing a team's shared message board, and the pane that does. */
export function findTeamBoardPane(
  tabs: readonly { id: string; root: LayoutNode }[],
  teamId: string
): { tabId: string; paneId: string } | null {
  for (const tab of tabs) {
    const pane = allPanes(tab.root).find((p) => p.teamBoard === teamId)
    if (pane) return { tabId: tab.id, paneId: pane.id }
  }
  return null
}

/**
 * Arranges a team's terminal panes in a balanced split tree:
 * 2 panes side by side, 3 panes with the leader on the left and two stacked on
 * the right, and 4+ panes split across two balanced columns.
 */
export function buildTeamSplitTree(panes: readonly PaneNode[]): LayoutNode {
  if (panes.length === 0) return makePane('shell', '~')
  const first = panes[0]
  if (panes.length === 1 && first) return first
  if (panes.length === 2) {
    return {
      type: 'split',
      id: newId('split'),
      direction: 'row',
      children: [...panes],
      sizes: [0.5, 0.5]
    }
  }
  if (panes.length === 3 && first) {
    return {
      type: 'split',
      id: newId('split'),
      direction: 'row',
      children: [
        first,
        {
          type: 'split',
          id: newId('split'),
          direction: 'column',
          children: panes.slice(1),
          sizes: [0.5, 0.5]
        }
      ],
      sizes: [0.5, 0.5]
    }
  }
  const mid = Math.ceil(panes.length / 2)
  const left = panes.slice(0, mid)
  const right = panes.slice(mid)
  const columnOf = (group: readonly PaneNode[]): LayoutNode =>
    group.length === 1 && group[0]
      ? group[0]
      : {
          type: 'split',
          id: newId('split'),
          direction: 'column',
          children: [...group],
          sizes: group.map(() => 1 / group.length)
        }
  return {
    type: 'split',
    id: newId('split'),
    direction: 'row',
    children: [columnOf(left), columnOf(right)],
    sizes: [0.5, 0.5]
  }
}

/** The tab already showing this pull request, and the pane that does. */
export function findPrPane(
  tabs: readonly { id: string; root: LayoutNode }[],
  pr: PrRef
): { tabId: string; paneId: string } | null {
  for (const tab of tabs) {
    const pane = allPanes(tab.root).find((p) => p.pr?.repo === pr.repo && p.pr.number === pr.number)
    if (pane) return { tabId: tab.id, paneId: pane.id }
  }
  return null
}

/** The tab already reviewing this directory, and the pane that does. */
export function findReviewPane(
  tabs: readonly { id: string; root: LayoutNode }[],
  dir: string
): { tabId: string; paneId: string } | null {
  for (const tab of tabs) {
    const pane = allPanes(tab.root).find((p) => p.review?.dir === dir)
    if (pane) return { tabId: tab.id, paneId: pane.id }
  }
  return null
}

function sameWebOrigin(a: string, b: string): boolean {
  if (a === b) return true
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

/** A web pane already open in `root` for `url` (exact match or same origin). */
export function findWebPane(root: LayoutNode, url: string): PaneNode | null {
  return allPanes(root).find((p) => p.url !== undefined && sameWebOrigin(p.url, url)) ?? null
}

export function findPane(node: LayoutNode, id: string): PaneNode | null {
  if (node.type === 'pane') return node.id === id ? node : null
  for (const c of node.children) {
    const hit = findPane(c, id)
    if (hit) return hit
  }
  return null
}

export function allPanes(node: LayoutNode): PaneNode[] {
  return node.type === 'pane' ? [node] : node.children.flatMap(allPanes)
}

/**
 * Put `pane` next to `targetId`. Splitting right/down in a split that already
 * runs that way adds a sibling instead of nesting another split.
 */
export function splitPane(
  root: LayoutNode,
  targetId: string,
  direction: 'row' | 'column',
  pane: PaneNode
): LayoutNode {
  const visit = (node: LayoutNode): LayoutNode => {
    if (node.type === 'pane') {
      if (node.id !== targetId) return node
      return {
        type: 'split',
        id: newId('split'),
        direction,
        children: [node, pane],
        sizes: [0.5, 0.5]
      }
    }
    const idx = node.children.findIndex((c) => c.type === 'pane' && c.id === targetId)
    if (idx !== -1 && node.direction === direction) {
      const half = (node.sizes[idx] ?? 0) / 2
      const children = [...node.children]
      const sizes = [...node.sizes]
      children.splice(idx + 1, 0, pane)
      sizes.splice(idx, 1, half, half)
      return { ...node, children, sizes }
    }
    return { ...node, children: node.children.map(visit) }
  }
  return visit(root)
}

/** Remove a pane. Returns null when it was the last one. */
export function removePane(root: LayoutNode, id: string): LayoutNode | null {
  if (root.type === 'pane') return root.id === id ? null : root
  const children: LayoutNode[] = []
  const sizes: number[] = []
  root.children.forEach((c, i) => {
    const next = removePane(c, id)
    if (next) {
      children.push(next)
      sizes.push(root.sizes[i] ?? 0)
    }
  })
  if (children.length === 0) return null
  if (children.length === 1) return children[0] ?? null
  return { ...root, children, sizes: normalizeSizes(sizes, children.length) }
}

export function setSizes(root: LayoutNode, splitId: string, sizes: number[]): LayoutNode {
  if (root.type === 'pane') return root
  if (root.id === splitId) return { ...root, sizes: normalizeSizes(sizes, root.children.length) }
  return { ...root, children: root.children.map((c) => setSizes(c, splitId, sizes)) }
}

export function updatePane(
  root: LayoutNode,
  id: string,
  patch: Partial<Omit<PaneNode, 'type' | 'id'>>
): LayoutNode {
  if (root.type === 'pane') return root.id === id ? { ...root, ...patch } : root
  return { ...root, children: root.children.map((c) => updatePane(c, id, patch)) }
}

/** The same pane under a new id, so its terminal and session start over. */
export function renamePane(root: LayoutNode, id: string, to: string): LayoutNode {
  if (root.type === 'pane') return root.id === id ? { ...root, id: to } : root
  return { ...root, children: root.children.map((c) => renamePane(c, id, to)) }
}

export interface Arrangement {
  panes: Map<string, Rect>
  dividers: Divider[]
}

/** Lay the tree out in the unit square. */
export function arrange(root: LayoutNode): Arrangement {
  const panes = new Map<string, Rect>()
  const dividers: Divider[] = []
  const visit = (node: LayoutNode, r: Rect): void => {
    if (node.type === 'pane') {
      panes.set(node.id, r)
      return
    }
    let offset = 0
    node.children.forEach((child, i) => {
      const frac = node.sizes[i] ?? 0
      const childRect: Rect =
        node.direction === 'row'
          ? { x: r.x + offset * r.w, y: r.y, w: frac * r.w, h: r.h }
          : { x: r.x, y: r.y + offset * r.h, w: r.w, h: frac * r.h }
      visit(child, childRect)
      offset += frac
      if (i < node.children.length - 1) {
        dividers.push({
          splitId: node.id,
          index: i,
          direction: node.direction,
          splitRect: r,
          at: node.direction === 'row' ? r.x + offset * r.w : r.y + offset * r.h
        })
      }
    })
  }
  visit(root, { x: 0, y: 0, w: 1, h: 1 })
  return { panes, dividers }
}

const EPS = 1e-6

/** The pane you land on moving from `fromId` in `dir`, or null at the edge. */
export function neighbor(panes: Map<string, Rect>, fromId: string, dir: Direction): string | null {
  const from = panes.get(fromId)
  if (!from) return null
  const overlap = (a0: number, a1: number, b0: number, b1: number): number =>
    Math.max(0, Math.min(a1, b1) - Math.max(a0, b0))

  let best: { id: string; dist: number; overlap: number } | null = null
  for (const [id, r] of panes) {
    if (id === fromId) continue
    let dist: number
    let ov: number
    switch (dir) {
      case 'left':
        dist = from.x - (r.x + r.w)
        ov = overlap(from.y, from.y + from.h, r.y, r.y + r.h)
        break
      case 'right':
        dist = r.x - (from.x + from.w)
        ov = overlap(from.y, from.y + from.h, r.y, r.y + r.h)
        break
      case 'up':
        dist = from.y - (r.y + r.h)
        ov = overlap(from.x, from.x + from.w, r.x, r.x + r.w)
        break
      case 'down':
        dist = r.y - (from.y + from.h)
        ov = overlap(from.x, from.x + from.w, r.x, r.x + r.w)
        break
    }
    if (dist < -EPS || ov <= EPS) continue
    if (
      !best ||
      dist < best.dist - EPS ||
      (Math.abs(dist - best.dist) <= EPS && ov > best.overlap)
    ) {
      best = { id, dist, overlap: ov }
    }
  }
  return best?.id ?? null
}

/** New sizes for a split after dragging divider `index` to `pos` (window fraction). */
export function dragSizes(
  split: SplitNode,
  splitRect: Rect,
  index: number,
  pos: number,
  minFrac = 0.05
): number[] {
  const start = split.direction === 'row' ? splitRect.x : splitRect.y
  const len = split.direction === 'row' ? splitRect.w : splitRect.h
  const sizes = [...split.sizes]
  const a = sizes[index] ?? 0
  const b = sizes[index + 1] ?? 0
  const before = sizes.slice(0, index).reduce((s, n) => s + n, 0)
  const local = (pos - start) / len
  const newA = Math.min(Math.max(local - before, minFrac), a + b - minFrac)
  sizes[index] = newA
  sizes[index + 1] = a + b - newA
  return sizes
}

export function findSplit(node: LayoutNode, id: string): SplitNode | null {
  if (node.type === 'pane') return null
  if (node.id === id) return node
  for (const c of node.children) {
    const hit = findSplit(c, id)
    if (hit) return hit
  }
  return null
}

export interface Size {
  width: number
  height: number
}

export interface PaneRectOptions {
  /** Split divider thickness along each split's main axis, in CSS pixels. Defaults to 0 (overlay dividers). */
  dividerThickness?: number
}

export interface PaneChrome {
  /** Horizontal padding (left + right) inside `.terminal-host`, in CSS pixels. */
  paddingX?: number
  /** Vertical padding (top + bottom) inside `.terminal-host`, in CSS pixels. */
  paddingY?: number
  /** Scrollbar / overview-ruler width reserved by xterm's FitAddon (14px when scrollback > 0). */
  scrollbarWidth?: number
  /** Additional vertical chrome inside `.terminal-pane` (e.g. widget label strip). */
  extraHeight?: number
}

export interface CellMetrics {
  width: number
  height: number
}

export interface TerminalGridSize {
  cols: number
  rows: number
}

/** Matches `.terminal-host { padding: 6px 4px 4px 8px }` and `@xterm/addon-fit`. */
export const DEFAULT_TERMINAL_PADDING_X = 12
export const DEFAULT_TERMINAL_PADDING_Y = 10
export const DEFAULT_TERMINAL_SCROLLBAR_W = 14
/** Matches `.label-row` (16px line-height + 3px top + 3px bottom) and `.label-strip` 1px border. */
export const LABEL_ROW_HEIGHT = 22
export const LABEL_STRIP_BORDER = 1
export const MIN_TERMINAL_COLS = 2
export const MIN_TERMINAL_ROWS = 1

/** Estimated height in CSS pixels of the widget label strip above a terminal pane. */
export function labelStripHeight(labelCount: number): number {
  if (!Number.isFinite(labelCount) || labelCount <= 0) return 0
  return Math.floor(labelCount) * LABEL_ROW_HEIGHT + LABEL_STRIP_BORDER
}

/**
 * Lay out every pane in `root` as pixel rectangles inside a workspace of
 * `workspace.width × workspace.height`, honoring split ratios and optional
 * divider thickness along each split's main axis.
 */
export function panePixelRects(
  root: LayoutNode,
  workspace: Size,
  opts?: PaneRectOptions
): Map<string, Rect> {
  const width = Number.isFinite(workspace.width) ? Math.max(0, workspace.width) : 0
  const height = Number.isFinite(workspace.height) ? Math.max(0, workspace.height) : 0
  const divider =
    opts?.dividerThickness !== undefined && Number.isFinite(opts.dividerThickness)
      ? Math.max(0, opts.dividerThickness)
      : 0

  const panes = new Map<string, Rect>()
  const visit = (node: LayoutNode, r: Rect): void => {
    if (node.type === 'pane') {
      panes.set(node.id, r)
      return
    }
    const count = node.children.length
    if (count === 0) return
    const sizes = normalizeSizes(node.sizes, count)
    const axisLen = node.direction === 'row' ? r.w : r.h
    const totalDivider = Math.min(axisLen, divider * Math.max(0, count - 1))
    const usable = Math.max(0, axisLen - totalDivider)
    const stepDivider = count > 1 ? totalDivider / (count - 1) : 0
    let offset = 0
    node.children.forEach((child, i) => {
      const frac = sizes[i] ?? 0
      const childLen = usable * frac
      const childRect: Rect =
        node.direction === 'row'
          ? { x: r.x + offset, y: r.y, w: childLen, h: r.h }
          : { x: r.x, y: r.y + offset, w: r.w, h: childLen }
      visit(child, childRect)
      offset += childLen + stepDivider
    })
  }
  visit(root, { x: 0, y: 0, w: width, h: height })
  return panes
}

/** Usable xterm grid area (CSS pixels) inside a pane rectangle after chrome and padding. */
export function paneInnerSize(rect: Pick<Rect, 'w' | 'h'>, chrome: PaneChrome = {}): Size {
  const padX =
    chrome.paddingX !== undefined && Number.isFinite(chrome.paddingX)
      ? Math.max(0, chrome.paddingX)
      : DEFAULT_TERMINAL_PADDING_X
  const padY =
    chrome.paddingY !== undefined && Number.isFinite(chrome.paddingY)
      ? Math.max(0, chrome.paddingY)
      : DEFAULT_TERMINAL_PADDING_Y
  const scrollbar =
    chrome.scrollbarWidth !== undefined && Number.isFinite(chrome.scrollbarWidth)
      ? Math.max(0, chrome.scrollbarWidth)
      : DEFAULT_TERMINAL_SCROLLBAR_W
  const extraH =
    chrome.extraHeight !== undefined && Number.isFinite(chrome.extraHeight)
      ? Math.max(0, chrome.extraHeight)
      : 0
  const w = Number.isFinite(rect.w) ? rect.w : 0
  const h = Number.isFinite(rect.h) ? rect.h : 0
  return {
    width: Math.max(0, w - padX - scrollbar),
    height: Math.max(0, h - padY - extraH)
  }
}

/** Convert a pane's pixel dimensions and cell metrics into xterm cols/rows, matching FitAddon. */
export function paneGridSize(
  rect: Pick<Rect, 'w' | 'h'>,
  cell: CellMetrics,
  chrome: PaneChrome = {}
): TerminalGridSize | null {
  if (
    !Number.isFinite(rect.w) ||
    !Number.isFinite(rect.h) ||
    rect.w <= 0 ||
    rect.h <= 0 ||
    !Number.isFinite(cell.width) ||
    !Number.isFinite(cell.height) ||
    cell.width <= 0 ||
    cell.height <= 0
  ) {
    return null
  }
  const inner = paneInnerSize(rect, chrome)
  return {
    cols: Math.max(MIN_TERMINAL_COLS, Math.floor(inner.width / cell.width)),
    rows: Math.max(MIN_TERMINAL_ROWS, Math.floor(inner.height / cell.height))
  }
}

export interface EstimatePaneGridOptions extends PaneRectOptions {
  chrome?: PaneChrome
  /** Number of rows currently in the pane's widget label strip. */
  labelCount?: number
}

/**
 * Estimate initial cols/rows for a pane inside `root` given workspace bounds
 * and terminal cell metrics, so hidden background tabs start at accurate sizes.
 */
export function estimatePaneGridSize(
  root: LayoutNode,
  paneId: string,
  workspace: Size,
  cell: CellMetrics,
  opts?: EstimatePaneGridOptions
): TerminalGridSize | null {
  const rect = panePixelRects(root, workspace, opts).get(paneId)
  if (!rect) return null
  const labelH = labelStripHeight(opts?.labelCount ?? 0)
  const chrome: PaneChrome = {
    ...opts?.chrome,
    extraHeight: (opts?.chrome?.extraHeight ?? 0) + labelH
  }
  return paneGridSize(rect, cell, chrome)
}
