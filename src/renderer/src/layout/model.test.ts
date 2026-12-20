import { describe, expect, it } from 'bun:test'
import type { LayoutNode, PaneNode, SplitNode } from '@shared/config'
import {
  allPanes,
  arrange,
  buildTeamSplitTree,
  DEFAULT_TERMINAL_PADDING_X,
  DEFAULT_TERMINAL_PADDING_Y,
  DEFAULT_TERMINAL_SCROLLBAR_W,
  dragSizes,
  estimatePaneGridSize,
  findTeamBoardPane,
  findWebPane,
  LABEL_ROW_HEIGHT,
  LABEL_STRIP_BORDER,
  labelStripHeight,
  makeTeamBoardPane,
  makeWebPane,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  neighbor,
  paneGridSize,
  paneInnerSize,
  panePixelRects,
  removePane,
  splitPane
} from './model'

const pane = (id: string): PaneNode => ({ type: 'pane', id, presetId: 'shell', cwd: '~' })
const ids = (n: LayoutNode): string[] => allPanes(n).map((p) => p.id)

describe('splitPane', () => {
  it('turns a single pane into a split', () => {
    const root = splitPane(pane('a'), 'a', 'row', pane('b')) as SplitNode
    expect(root.type).toBe('split')
    expect(root.direction).toBe('row')
    expect(ids(root)).toEqual(['a', 'b'])
    expect(root.sizes).toEqual([0.5, 0.5])
  })

  it('adds a sibling when splitting the same direction, halving the target', () => {
    const one = splitPane(pane('a'), 'a', 'row', pane('b'))
    const two = splitPane(one, 'a', 'row', pane('c')) as SplitNode
    expect(ids(two)).toEqual(['a', 'c', 'b'])
    expect(two.sizes).toEqual([0.25, 0.25, 0.5])
  })

  it('nests when splitting the other direction', () => {
    const one = splitPane(pane('a'), 'a', 'row', pane('b'))
    const two = splitPane(one, 'b', 'column', pane('c')) as SplitNode
    expect(two.children[1]?.type).toBe('split')
    expect(ids(two)).toEqual(['a', 'b', 'c'])
  })
})

describe('removePane', () => {
  it('collapses a split left with one child', () => {
    const root = splitPane(pane('a'), 'a', 'row', pane('b'))
    expect(removePane(root, 'b')).toEqual(pane('a'))
  })

  it('renormalizes sizes', () => {
    const root: SplitNode = {
      type: 'split',
      id: 's',
      direction: 'row',
      children: [pane('a'), pane('b'), pane('c')],
      sizes: [0.5, 0.25, 0.25]
    }
    const after = removePane(root, 'a') as SplitNode
    expect(after.sizes).toEqual([0.5, 0.5])
  })

  it('returns null for the last pane', () => {
    expect(removePane(pane('a'), 'a')).toBeNull()
  })
})

describe('arrange and neighbor', () => {
  // a | (b / c)
  const root = splitPane(splitPane(pane('a'), 'a', 'row', pane('b')), 'b', 'column', pane('c'))
  const { panes, dividers } = arrange(root)

  it('lays out rects', () => {
    expect(panes.get('a')).toEqual({ x: 0, y: 0, w: 0.5, h: 1 })
    expect(panes.get('b')).toEqual({ x: 0.5, y: 0, w: 0.5, h: 0.5 })
    expect(panes.get('c')).toEqual({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 })
    expect(dividers).toHaveLength(2)
  })

  it('moves focus geometrically', () => {
    expect(neighbor(panes, 'a', 'right')).toBe('b')
    expect(neighbor(panes, 'c', 'left')).toBe('a')
    expect(neighbor(panes, 'b', 'down')).toBe('c')
    expect(neighbor(panes, 'c', 'up')).toBe('b')
    expect(neighbor(panes, 'a', 'left')).toBeNull()
    expect(neighbor(panes, 'b', 'up')).toBeNull()
  })
})

describe('dragSizes', () => {
  const split: SplitNode = {
    type: 'split',
    id: 's',
    direction: 'row',
    children: [pane('a'), pane('b')],
    sizes: [0.5, 0.5]
  }
  const rect = { x: 0, y: 0, w: 1, h: 1 }

  it('moves the divider to the pointer', () => {
    const [a, b] = dragSizes(split, rect, 0, 0.3)
    expect(a).toBeCloseTo(0.3)
    expect(b).toBeCloseTo(0.7)
  })

  it('clamps to a minimum size', () => {
    expect(dragSizes(split, rect, 0, -1)[0]).toBeCloseTo(0.05)
    expect(dragSizes(split, rect, 0, 2)[1]).toBeCloseTo(0.05)
  })

  it('works inside a nested split rect', () => {
    const [a] = dragSizes(split, { x: 0.5, y: 0, w: 0.5, h: 1 }, 0, 0.6)
    expect(a).toBeCloseTo(0.2)
  })
})

describe('findWebPane', () => {
  it('matches an open web pane by exact URL or same origin', () => {
    const web = makeWebPane('http://localhost:5173/settings', '~')
    const root = splitPane(pane('a'), 'a', 'row', web)
    expect(findWebPane(root, 'http://localhost:5173')).toEqual(web)
    expect(findWebPane(root, 'http://localhost:5173/settings')).toEqual(web)
    expect(findWebPane(root, 'http://localhost:3000')).toBeNull()
  })
})

describe('panePixelRects', () => {
  it('fills the entire workspace for a single pane', () => {
    const rects = panePixelRects(pane('a'), { width: 1000, height: 700 })
    expect(rects.get('a')).toEqual({ x: 0, y: 0, w: 1000, h: 700 })
  })

  it('computes nested split rects honoring uneven ratios', () => {
    const root: SplitNode = {
      type: 'split',
      id: 's1',
      direction: 'row',
      sizes: [0.3, 0.7],
      children: [
        pane('left'),
        {
          type: 'split',
          id: 's2',
          direction: 'column',
          sizes: [0.25, 0.75],
          children: [pane('top'), pane('bottom')]
        }
      ]
    }
    const rects = panePixelRects(root, { width: 1000, height: 800 })
    expect(rects.get('left')).toEqual({ x: 0, y: 0, w: 300, h: 800 })
    expect(rects.get('top')).toEqual({ x: 300, y: 0, w: 700, h: 200 })
    expect(rects.get('bottom')).toEqual({ x: 300, y: 200, w: 700, h: 600 })
  })

  it('subtracts divider thickness along each split axis', () => {
    const root: SplitNode = {
      type: 'split',
      id: 's1',
      direction: 'row',
      sizes: [0.5, 0.5],
      children: [
        pane('a'),
        {
          type: 'split',
          id: 's2',
          direction: 'column',
          sizes: [0.25, 0.5, 0.25],
          children: [pane('b1'), pane('b2'), pane('b3')]
        }
      ]
    }
    // Row usable width = 1004 - 4 = 1000 -> 500 each, b starts at x = 504.
    // Column usable height = 808 - 2*4 = 800 -> 200, 400, 200 with 4px gaps.
    const rects = panePixelRects(root, { width: 1004, height: 808 }, { dividerThickness: 4 })
    expect(rects.get('a')).toEqual({ x: 0, y: 0, w: 500, h: 808 })
    expect(rects.get('b1')).toEqual({ x: 504, y: 0, w: 500, h: 200 })
    expect(rects.get('b2')).toEqual({ x: 504, y: 204, w: 500, h: 400 })
    expect(rects.get('b3')).toEqual({ x: 504, y: 608, w: 500, h: 200 })
  })

  it('clamps zero, negative, non-finite bounds and oversized dividers safely', () => {
    const split: SplitNode = {
      type: 'split',
      id: 's',
      direction: 'row',
      sizes: [0.5, 0.5],
      children: [pane('a'), pane('b')]
    }
    expect(panePixelRects(split, { width: 0, height: -20 }).get('a')).toEqual({
      x: 0,
      y: 0,
      w: 0,
      h: 0
    })
    expect(panePixelRects(split, { width: Number.NaN, height: 400 }).get('b')).toEqual({
      x: 0,
      y: 0,
      w: 0,
      h: 400
    })
    // Divider larger than workspace width clamps usable space to 0 without negative widths.
    const cramped = panePixelRects(split, { width: 5, height: 100 }, { dividerThickness: 20 })
    expect(cramped.get('a')?.w).toBe(0)
    expect(cramped.get('b')?.w).toBe(0)
  })
})

describe('labelStripHeight and paneInnerSize', () => {
  it('computes label strip height for 0, positive, and invalid counts', () => {
    expect(labelStripHeight(0)).toBe(0)
    expect(labelStripHeight(-3)).toBe(0)
    expect(labelStripHeight(Number.NaN)).toBe(0)
    expect(labelStripHeight(1)).toBe(LABEL_ROW_HEIGHT + LABEL_STRIP_BORDER)
    expect(labelStripHeight(2)).toBe(2 * LABEL_ROW_HEIGHT + LABEL_STRIP_BORDER)
  })

  it('subtracts terminal padding, scrollbar width, and extra chrome height', () => {
    expect(paneInnerSize({ w: 800, h: 600 })).toEqual({
      width: 800 - DEFAULT_TERMINAL_PADDING_X - DEFAULT_TERMINAL_SCROLLBAR_W,
      height: 600 - DEFAULT_TERMINAL_PADDING_Y
    })
    expect(
      paneInnerSize(
        { w: 800, h: 600 },
        { paddingX: 10, paddingY: 8, scrollbarWidth: 0, extraHeight: 23 }
      )
    ).toEqual({ width: 790, height: 569 })
    // Clamps to 0 when chrome exceeds pane size.
    expect(paneInnerSize({ w: 10, h: 5 })).toEqual({ width: 0, height: 0 })
  })
})

describe('paneGridSize and estimatePaneGridSize', () => {
  const cell = { width: 8, height: 17 }

  it('matches FitAddon col/row calculation', () => {
    // 1000 - 12 (paddingX) - 14 (scrollbar) = 974 -> floor(974 / 8) = 121 cols
    // 700 - 10 (paddingY) = 690 -> floor(690 / 17) = 40 rows
    expect(paneGridSize({ w: 1000, h: 700 }, cell)).toEqual({ cols: 121, rows: 40 })
    // Without scrollbar (scrollback = 0): 1000 - 12 = 988 -> floor(988 / 8) = 123 cols
    expect(paneGridSize({ w: 1000, h: 700 }, cell, { scrollbarWidth: 0 })).toEqual({
      cols: 123,
      rows: 40
    })
  })

  it('clamps tiny positive panes to minimum grid dimensions', () => {
    expect(paneGridSize({ w: 10, h: 10 }, cell)).toEqual({
      cols: MIN_TERMINAL_COLS,
      rows: MIN_TERMINAL_ROWS
    })
  })

  it('returns null when rect or cell dimensions are zero or invalid', () => {
    expect(paneGridSize({ w: 0, h: 700 }, cell)).toBeNull()
    expect(paneGridSize({ w: 1000, h: 0 }, cell)).toBeNull()
    expect(paneGridSize({ w: 1000, h: 700 }, { width: 0, height: 17 })).toBeNull()
    expect(paneGridSize({ w: 1000, h: 700 }, { width: 8, height: Number.NaN })).toBeNull()
  })

  it('estimates split panes accurately with and without label strips', () => {
    const root: SplitNode = {
      type: 'split',
      id: 's1',
      direction: 'row',
      sizes: [0.4, 0.6],
      children: [pane('a'), pane('b')]
    }
    const ws = { width: 1000, height: 700 }
    // Pane a: w = 400 -> innerW = 374 -> floor(374 / 8) = 46; innerH = 690 -> floor(690 / 17) = 40
    expect(estimatePaneGridSize(root, 'a', ws, cell)).toEqual({ cols: 46, rows: 40 })
    // Pane b: w = 600 -> innerW = 574 -> floor(574 / 8) = 71; with 2 labels: innerH = 690 - 45 = 645 -> floor(645 / 17) = 37
    expect(estimatePaneGridSize(root, 'b', ws, cell, { labelCount: 2 })).toEqual({
      cols: 71,
      rows: 37
    })
    // Missing pane id returns null.
    expect(estimatePaneGridSize(root, 'missing', ws, cell)).toBeNull()
  })
})

describe('team layout helpers', () => {
  it('builds balanced split trees for 2, 3, and 4 agent teams', () => {
    const two = buildTeamSplitTree([pane('lead'), pane('codex')])
    expect(two.type).toBe('split')
    expect(ids(two)).toEqual(['lead', 'codex'])

    const three = buildTeamSplitTree([pane('lead'), pane('codex'), pane('agy')])
    expect(three.type).toBe('split')
    if (three.type === 'split') {
      expect(three.direction).toBe('row')
      expect(three.children[0]?.type).toBe('pane')
      expect(three.children[1]?.type).toBe('split')
    }
    expect(ids(three)).toEqual(['lead', 'codex', 'agy'])

    const four = buildTeamSplitTree([pane('a'), pane('b'), pane('c'), pane('d')])
    expect(ids(four)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('creates and locates team board panes across tabs', () => {
    const board = makeTeamBoardPane('t1', '~/dev/app', 'OAuth')
    expect(board.teamBoard).toBe('t1')
    expect(board.title).toBe('OAuth')
    expect(findTeamBoardPane([{ id: 'tab-1', root: board }], 't1')).toEqual({
      tabId: 'tab-1',
      paneId: board.id
    })
    expect(findTeamBoardPane([{ id: 'tab-1', root: board }], 't2')).toBeNull()
  })
})
