import { describe, expect, it } from 'bun:test'
import {
  canMovePanel,
  dragDivider,
  edges,
  equalizeSplit,
  findNode,
  findPanelSlot,
  hasTerminals,
  isShown,
  movePanel,
  normalizeFrame,
  panel,
  panels,
  placeWidgets,
  readFrame,
  reorderTabInFrame,
  setActiveTab,
  toggleCollapsed,
  toggleMode,
  visiblePanels,
  widgetHomes,
  type DropZone,
  type FrameNode,
  type FrameState
} from './frame'
import { BUILT_IN_LAYOUTS, builtInLayout } from './layouts'

const NONE: FrameState = { absent: new Set(), panelsHidden: false }

const kinds = (n: FrameNode): string[] => panels(n).map((p) => p.widget ?? p.panel)

describe('readFrame', () => {
  it('keeps the built-in layouts as they are', () => {
    for (const l of BUILT_IN_LAYOUTS) expect(readFrame(l.tree)).toEqual(l.tree)
  })

  it('reads its own output back the same, generated ids included', () => {
    const raw = {
      type: 'split',
      direction: 'row',
      children: [
        { type: 'panel', panel: 'clock' },
        { type: 'panel', panel: 'workspace' },
        { type: 'panel', panel: 'tabbar' }
      ]
    }
    const once = readFrame(raw)
    expect(readFrame(once)).toEqual(once)
    expect(findNode(once, 'n0-0')?.type).toBe('panel')
  })

  it('makes a usable tree out of nothing', () => {
    for (const raw of [undefined, null, 'x', [], {}, { type: 'split', children: [] }]) {
      const tree = readFrame(raw)
      expect(kinds(tree)).toContain('workspace')
      expect(kinds(tree)).toContain('tabbar')
    }
  })

  it('adds a tab bar above the terminals when the layout has none', () => {
    const tree = readFrame({
      type: 'split',
      direction: 'row',
      children: [
        { type: 'panel', panel: 'workspace', size: 500 },
        { type: 'panel', panel: 'clock' }
      ]
    })
    const terminals = findNode(tree, 'n-terminals')
    expect(terminals).toMatchObject({ type: 'split', direction: 'column', size: 500 })
    expect(terminals?.type === 'split' && kinds(terminals)).toEqual(['tabbar', 'workspace'])
    expect(findNode(tree, 'workspace')?.size).toBeUndefined()
  })

  it('keeps one workspace, one tab bar, and each widget once', () => {
    const tree = readFrame({
      type: 'split',
      direction: 'column',
      children: [
        { type: 'panel', panel: 'tabbar' },
        { type: 'panel', panel: 'workspace' },
        { type: 'panel', panel: 'workspace' },
        { type: 'panel', panel: 'tabbar' },
        { type: 'panel', panel: 'widget', widget: 'hello' },
        { type: 'panel', panel: 'widget', widget: 'hello', id: 'other' }
      ]
    })
    expect(kinds(tree).filter((k) => k === 'workspace')).toHaveLength(1)
    expect(kinds(tree).filter((k) => k === 'tabbar')).toHaveLength(1)
    expect(kinds(tree).filter((k) => k === 'hello')).toHaveLength(1)
  })

  it('drops unknown panels, bad widget ids, and unsafe ids', () => {
    const tree = readFrame({
      type: 'split',
      direction: 'column',
      children: [
        { type: 'panel', panel: 'tabbar' },
        { type: 'panel', panel: 'workspace' },
        { type: 'panel', panel: 'aquarium' },
        { type: 'panel', panel: 'widget', widget: '../x' },
        { type: 'panel', panel: 'clock', id: '"><script>' }
      ]
    })
    expect(kinds(tree)).toEqual(['tabbar', 'workspace', 'clock'])
    expect(panels(tree).map((p) => p.id)).not.toContain('"><script>')
  })

  it('unwraps a plain split of one child, keeping the split’s size', () => {
    const tree = readFrame({
      type: 'split',
      direction: 'row',
      children: [
        { type: 'panel', panel: 'tabbar' },
        { type: 'panel', panel: 'workspace' },
        {
          type: 'split',
          direction: 'column',
          size: 300,
          children: [{ type: 'panel', panel: 'clock', size: 99 }]
        }
      ]
    })
    expect(panels(tree).find((p) => p.panel === 'clock')?.size).toBe(300)
  })

  it('clamps sizes and reads auto, flex, max, and collapsed', () => {
    const tree = readFrame({
      type: 'split',
      direction: 'column',
      children: [
        { type: 'panel', panel: 'tabbar' },
        { type: 'panel', panel: 'workspace' },
        { type: 'panel', panel: 'clock', size: 1e9 },
        { type: 'panel', panel: 'monitor', size: 'auto', max: 0.5, collapsed: true },
        { type: 'panel', panel: 'image', flex: -1, size: 2 }
      ]
    })
    const [, , clock, monitor, image] = panels(tree)
    expect(clock?.size).toBe(4000)
    expect(monitor).toMatchObject({ size: 'auto', max: 0.5, collapsed: true })
    expect(image?.flex).toBeUndefined()
    expect(image?.size).toBe(24)
  })

  it('reads panel options and ignores bad ones', () => {
    const tree = readFrame({
      type: 'split',
      direction: 'column',
      children: [
        { type: 'panel', panel: 'tabbar' },
        { type: 'panel', panel: 'workspace' },
        { type: 'panel', panel: 'activity', tab: 'git' },
        { type: 'panel', panel: 'activity', tab: 'diary' },
        { type: 'panel', panel: 'image', src: 'cat.gif', fit: 'contain', position: 'top left' },
        { type: 'panel', panel: 'image', position: 'url(x)', fit: 'stretch' },
        { type: 'panel', panel: 'clock', seconds: false, hour12: 'yes' }
      ]
    })
    const [, , a1, a2, i1, i2, c] = panels(tree)
    expect(a1?.tab).toBe('git')
    expect(a2?.tab).toBeUndefined()
    expect(i1).toMatchObject({ src: 'cat.gif', fit: 'contain', position: 'top left' })
    expect(i2?.position).toBeUndefined()
    expect(i2?.fit).toBeUndefined()
    expect(c).toMatchObject({ seconds: false })
    expect(c?.hour12).toBeUndefined()
  })

  it('always has a group for new widgets', () => {
    // The group with the most widgets gets it.
    const tree = readFrame({
      type: 'split',
      direction: 'row',
      children: [
        { type: 'panel', panel: 'tabbar' },
        { type: 'panel', panel: 'workspace' },
        {
          type: 'split',
          id: 'right',
          direction: 'column',
          children: [
            { type: 'panel', panel: 'widget', widget: 'a' },
            { type: 'panel', panel: 'widget', widget: 'b' }
          ]
        }
      ]
    })
    expect(findNode(tree, 'right')).toMatchObject({ widgets: 'rest' })
    // With nowhere obvious, a column is added on the right.
    const bare = readFrame({ type: 'panel', panel: 'workspace' })
    expect(findNode(bare, 'n-widgets')).toMatchObject({ widgets: 'rest', title: 'Widgets' })
  })

  it('keeps only the first group marked for new widgets', () => {
    const tree = readFrame({
      type: 'split',
      direction: 'row',
      children: [
        { type: 'panel', panel: 'tabbar' },
        { type: 'panel', panel: 'workspace' },
        { type: 'split', id: 'a', direction: 'column', widgets: 'rest', children: [] },
        { type: 'split', id: 'b', direction: 'column', widgets: 'rest', children: [] }
      ]
    })
    expect(findNode(tree, 'a')?.type !== 'panel' && findNode(tree, 'a')).toMatchObject({
      widgets: 'rest'
    })
    // b had nothing else in it, so it's gone.
    expect(findNode(tree, 'b')).toBeNull()
  })

  it('stops at a depth limit', () => {
    let deep: unknown = { type: 'panel', panel: 'clock' }
    for (let i = 0; i < 20; i++) {
      deep = { type: 'split', direction: 'row', title: 'x', children: [deep] }
    }
    expect(kinds(readFrame(deep))).not.toContain('clock')
  })

  it('points a tabs node at a child that exists', () => {
    const tree = readFrame({
      type: 'tabs',
      id: 't',
      active: 'nope',
      children: [
        { type: 'panel', panel: 'workspace' },
        { type: 'panel', panel: 'tabbar' }
      ]
    })
    expect(findNode(tree, 't')).toMatchObject({ active: 'workspace' })
  })
})

describe('placeWidgets', () => {
  const tree = builtInLayout('classic') ?? readFrame(null)

  it('adds unplaced widgets to the group for them, and returns the same tree when none are', () => {
    const placed = placeWidgets(tree, ['hello', 'shortcut-stories'])
    expect(
      findNode(placed, 'widgets')?.type !== 'panel' && kinds(findNode(placed, 'widgets') ?? tree)
    ).toEqual(['hello', 'shortcut-stories'])
    expect(placeWidgets(placed, ['hello'])).toBe(placed)
  })

  it('selects the first new widget in an empty tabs group', () => {
    const tabs = toggleMode(tree, 'widgets')
    const placed = placeWidgets(tabs, ['hello'])
    expect(findNode(placed, 'widgets')).toMatchObject({ type: 'tabs', active: 'widget:hello' })
  })
})

describe('visibility', () => {
  const tree = placeWidgets(builtInLayout('classic') ?? readFrame(null), ['a', 'b'])

  it('shows everything present and expanded', () => {
    const v = visiblePanels(tree, NONE)
    for (const id of ['tabbar', 'workspace', 'sessions', 'activity', 'widget:a', 'widget:b'])
      expect(v.has(id)).toBe(true)
  })

  it('hides collapsed panels and leaves absent ones out', () => {
    const t = toggleCollapsed(tree, 'widget:a')
    const v = visiblePanels(t, { absent: new Set(['activity']), panelsHidden: false })
    expect(v.has('widget:a')).toBe(false)
    expect(v.has('activity')).toBe(false)
    expect(v.has('widget:b')).toBe(true)
  })

  it('shows only the selected tab', () => {
    const t = setActiveTab(toggleMode(tree, 'widgets'), 'widgets', 'widget:b')
    const v = visiblePanels(t, NONE)
    expect(v.has('widget:a')).toBe(false)
    expect(v.has('widget:b')).toBe(true)
  })

  it('falls back to the first present tab when the selected one is absent', () => {
    const t = setActiveTab(toggleMode(tree, 'widgets'), 'widgets', 'widget:b')
    const v = visiblePanels(t, { absent: new Set(['widget:b']), panelsHidden: false })
    expect(v.has('widget:a')).toBe(true)
  })

  it('keeps only the terminals and the tab bar while panels are hidden', () => {
    const st = { absent: new Set<string>(), panelsHidden: true }
    expect([...visiblePanels(tree, st)].sort()).toEqual(['tabbar', 'workspace'])
    expect(isShown(findNode(tree, 'sidebar') ?? tree, st)).toBe(false)
  })

  it('counts a group with nothing present as not shown', () => {
    const st = { absent: new Set(['widget:a', 'widget:b']), panelsHidden: false }
    expect(isShown(findNode(tree, 'widgets') ?? tree, st)).toBe(false)
  })
})

describe('edges', () => {
  it('finds what touches the top and left of the window', () => {
    const classic = builtInLayout('classic') ?? readFrame(null)
    const e = edges(classic, NONE)
    expect(e.get('tabbar')).toEqual({ top: true, left: true })
    expect(e.get('workspace')).toEqual({ top: false, left: true })
    expect(e.get('sessions')).toEqual({ top: false, left: false })

    const cockpit = builtInLayout('cockpit') ?? readFrame(null)
    const c = edges(cockpit, NONE)
    expect(c.get('image')).toEqual({ top: true, left: true })
    expect(c.get('clock')).toEqual({ top: true, left: false })
    expect(c.get('tabbar')).toEqual({ top: false, left: true })
  })

  it('moves the top edge down when the banner is hidden', () => {
    const cockpit = builtInLayout('cockpit') ?? readFrame(null)
    const c = edges(cockpit, { absent: new Set(), panelsHidden: true })
    expect(c.get('tabbar')).toEqual({ top: true, left: true })
  })

  it('puts a titled group’s children below its title row', () => {
    const tree = placeWidgets(builtInLayout('classic') ?? readFrame(null), ['a'])
    const moved: FrameNode = {
      type: 'split',
      id: 'top',
      direction: 'column',
      children: [findNode(tree, 'widgets') ?? tree, panel('tabbar'), panel('workspace')]
    }
    const e = edges(moved, NONE)
    expect(e.get('widgets')).toEqual({ top: true, left: true })
    expect(e.get('widget:a')).toEqual({ top: false, left: true })
  })
})

describe('dragDivider', () => {
  const split = (children: FrameNode[]): FrameNode => ({
    type: 'split',
    id: 's',
    direction: 'row',
    children
  })

  it('resizes a fixed panel against a flexible one', () => {
    const tree = split([panel('workspace'), panel('clock', { size: 300 })])
    const next = dragDivider(
      tree,
      's',
      ['workspace', 'clock'],
      { px: [700, 300], min: [320, 48] },
      100
    )
    expect(findNode(next, 'clock')?.size).toBe(200)
    expect(findNode(next, 'workspace')?.size).toBeUndefined()
  })

  it('keeps each side at its minimum', () => {
    const tree = split([panel('workspace'), panel('clock', { size: 300 })])
    const next = dragDivider(
      tree,
      's',
      ['workspace', 'clock'],
      { px: [700, 300], min: [320, 48] },
      -900
    )
    expect(findNode(next, 'clock')?.size).toBe(680)
  })

  it('moves the shares of two flexible panels', () => {
    const tree = split([panel('image', { flex: 3 }), panel('clock', { flex: 1 })])
    const next = dragDivider(tree, 's', ['image', 'clock'], { px: [600, 200], min: [48, 48] }, -200)
    expect(findNode(next, 'image')?.flex).toBeCloseTo(2)
    expect(findNode(next, 'clock')?.flex).toBeCloseTo(2)
  })

  it('moves only the fixed side next to a panel that fits its content', () => {
    const tree: FrameNode = {
      type: 'split',
      id: 's',
      direction: 'column',
      children: [panel('image', { size: 180 }), panel('tabbar'), panel('workspace')]
    }
    const start = { px: [180, 34] as [number, number], min: [48, 48] as [number, number] }
    const grown = dragDivider(
      tree,
      's',
      ['image', 'tabbar'],
      { ...start, auto: { side: 1, room: 400 } },
      500
    )
    expect(findNode(grown, 'image')?.size).toBe(400)
    expect(findNode(grown, 'tabbar')?.size).toBeUndefined()
    const shrunk = dragDivider(
      tree,
      's',
      ['image', 'tabbar'],
      { ...start, auto: { side: 1, room: 400 } },
      -500
    )
    expect(findNode(shrunk, 'image')?.size).toBe(48)
  })
})

describe('folding', () => {
  it('only keeps a fold inside a column split', () => {
    const tree = readFrame({
      type: 'split',
      direction: 'row',
      collapsed: true,
      children: [
        { type: 'panel', panel: 'clock', collapsed: true },
        {
          type: 'split',
          direction: 'column',
          children: [
            { type: 'panel', panel: 'tabbar' },
            { type: 'panel', panel: 'workspace' },
            { type: 'panel', panel: 'monitor', collapsed: true }
          ]
        },
        { type: 'tabs', children: [{ type: 'panel', panel: 'image', collapsed: true }] }
      ]
    })
    expect(tree.collapsed).toBeUndefined()
    const byKind = Object.fromEntries(panels(tree).map((p) => [p.panel, p.collapsed]))
    expect(byKind).toMatchObject({ clock: undefined, monitor: true, image: undefined })
  })

  it('unfolds widgets when their group becomes tabs, so none is stuck blank', () => {
    const tree = toggleCollapsed(
      placeWidgets(builtInLayout('classic') ?? readFrame(null), ['a', 'b']),
      'widget:a'
    )
    const tabs = toggleMode(tree, 'widgets')
    expect(findNode(tabs, 'widget:a')?.collapsed).toBeUndefined()
    expect(visiblePanels(tabs, NONE).has('widget:a')).toBe(true)
  })

  it('ignores a fold the panel can not show, when counting what is visible', () => {
    const tree: FrameNode = {
      type: 'split',
      id: 's',
      direction: 'row',
      children: [panel('workspace'), panel('clock', { collapsed: true })]
    }
    expect(visiblePanels(tree, NONE).has('clock')).toBe(true)
  })
})

describe('toggleMode', () => {
  it('switches a group between a column and tabs, and back', () => {
    const tree = placeWidgets(builtInLayout('classic') ?? readFrame(null), ['a', 'b'])
    const tabs = toggleMode(tree, 'widgets')
    expect(findNode(tabs, 'widgets')).toMatchObject({
      type: 'tabs',
      title: 'Widgets',
      widgets: 'rest',
      active: 'widget:a'
    })
    const back = toggleMode(tabs, 'widgets')
    expect(findNode(back, 'widgets')).toMatchObject({ type: 'split', direction: 'column' })
    expect(
      findNode(back, 'widgets')?.type !== 'panel' && kinds(findNode(back, 'widgets') ?? tree)
    ).toEqual(['a', 'b'])
  })
})

describe('layouts without terminals', () => {
  it('drops the terminals and the tab bar, and adds neither back', () => {
    const tree = readFrame({
      type: 'split',
      direction: 'row',
      terminals: false,
      children: [panel('workspace'), panel('tabbar'), panel('sessions'), panel('clock')]
    })
    expect(hasTerminals(tree)).toBe(false)
    expect(kinds(tree)).toEqual(['sessions', 'clock'])
    expect(tree.type !== 'panel' && tree.terminals).toBe(false)
    expect(readFrame(tree)).toEqual(tree)
  })

  it('keeps a root of one panel a container, and always has a group for widgets', () => {
    const tree = readFrame({ type: 'panel', panel: 'clock', terminals: false })
    expect(hasTerminals(tree)).toBe(false)
    expect(readFrame(tree)).toEqual(tree)
    const empty = readFrame({ type: 'split', terminals: false, children: [] })
    expect(empty).toMatchObject({ type: 'split', widgets: 'rest', terminals: false })
  })

  it('stays without terminals when switched to tabs', () => {
    const tree = readFrame({
      type: 'split',
      terminals: false,
      title: 'All',
      children: [panel('clock')]
    })
    expect(hasTerminals(toggleMode(tree, tree.id))).toBe(false)
  })
})

describe('widgetHomes', () => {
  const classic = builtInLayout('classic') ?? readFrame(null)
  const panelsOnly = builtInLayout('panels') ?? readFrame(null)
  const placing = (w: string): FrameNode =>
    readFrame({
      type: 'split',
      direction: 'row',
      children: [panel('workspace'), panel('widget', { widget: w })]
    })

  it('puts a widget in the first window whose layout places it', () => {
    expect(widgetHomes([classic, placing('b'), placing('b')], ['a', 'b'])).toEqual([
      ['a'],
      ['b'],
      []
    ])
  })

  it('sends widgets nobody places to a window without terminals, if there is one', () => {
    expect(widgetHomes([classic, panelsOnly], ['a', 'b'])).toEqual([[], ['a', 'b']])
    expect(widgetHomes([classic, classic], ['a'])).toEqual([['a'], []])
  })
})

describe('findPanelSlot', () => {
  const classic = builtInLayout('classic') ?? readFrame(null)

  it('finds nested panels with their immediate parent and sibling index', () => {
    const slot = findPanelSlot(classic, 'tasks')
    expect(slot?.panel.panel).toBe('tasks')
    expect(slot?.parent?.id).toBe('repo')
    expect(slot?.index).toBe(1)

    const ws = findPanelSlot(classic, 'workspace')
    expect(ws?.parent?.id).toBe('main')
    expect(ws?.index).toBe(0)
  })

  it('returns null for container ids and missing ids', () => {
    expect(findPanelSlot(classic, 'sidebar')).toBeNull()
    expect(findPanelSlot(classic, 'repo')).toBeNull()
    expect(findPanelSlot(classic, 'missing')).toBeNull()
  })

  it('handles a panel as root', () => {
    const root = panel('workspace')
    expect(findPanelSlot(root, 'workspace')).toEqual({ panel: root, parent: null, index: -1 })
  })
})

describe('normalizeFrame', () => {
  it('is idempotent on every built-in layout', () => {
    for (const l of BUILT_IN_LAYOUTS) {
      const once = normalizeFrame(l.tree)
      expect(once).toEqual(l.tree)
      expect(normalizeFrame(once)).toEqual(once)
    }
  })

  it('prunes empty non-rest containers and keeps empty widgets:rest containers', () => {
    const raw: FrameNode = {
      type: 'split',
      id: 'root',
      direction: 'row',
      children: [
        panel('tabbar'),
        panel('workspace'),
        { type: 'split', id: 'empty-split', direction: 'column', children: [] },
        { type: 'tabs', id: 'empty-tabs', active: null, children: [] },
        {
          type: 'split',
          id: 'widgets',
          direction: 'column',
          title: 'Widgets',
          widgets: 'rest',
          children: []
        }
      ]
    }
    const norm = normalizeFrame(raw)
    expect(findNode(norm, 'empty-split')).toBeNull()
    expect(findNode(norm, 'empty-tabs')).toBeNull()
    expect(findNode(norm, 'widgets')).toMatchObject({ widgets: 'rest', children: [] })
    expect(normalizeFrame(norm)).toEqual(norm)
  })

  it('unwraps single-child untitled non-rest splits and tabs while transferring sizing', () => {
    const raw: FrameNode = {
      type: 'split',
      id: 'root',
      direction: 'row',
      children: [
        panel('workspace'),
        {
          type: 'tabs',
          id: 'single-tab',
          size: 280,
          active: 'clock',
          children: [panel('clock', { size: 99 })]
        },
        {
          type: 'split',
          id: 'single-split',
          direction: 'column',
          flex: 2,
          children: [panel('monitor', { flex: 5 })]
        },
        {
          type: 'tabs',
          id: 'titled-tab',
          title: 'Pinned',
          active: 'missing',
          children: [panel('prs')]
        }
      ]
    }
    const norm = normalizeFrame(raw)
    expect(findNode(norm, 'single-tab')).toBeNull()
    expect(findNode(norm, 'single-split')).toBeNull()
    expect(findNode(norm, 'clock')).toMatchObject({ size: 280 })
    expect(findNode(norm, 'monitor')).toMatchObject({ flex: 2 })
    expect(findNode(norm, 'titled-tab')).toMatchObject({ type: 'tabs', active: 'prs' })
    expect(normalizeFrame(norm)).toEqual(norm)
  })

  it('flattens plain same-direction nested splits without disturbing sized or titled splits', () => {
    const raw: FrameNode = {
      type: 'split',
      id: 'root',
      direction: 'row',
      children: [
        panel('workspace'),
        {
          type: 'split',
          id: 'inner-plain',
          direction: 'row',
          children: [panel('clock'), panel('monitor')]
        },
        {
          type: 'split',
          id: 'inner-sized',
          direction: 'row',
          size: 300,
          children: [panel('prs'), panel('tasks')]
        }
      ]
    }
    const norm = normalizeFrame(raw)
    expect(findNode(norm, 'inner-plain')).toBeNull()
    expect(findNode(norm, 'inner-sized')).not.toBeNull()
    expect(norm.type === 'split' && norm.children.map((c) => c.id)).toEqual([
      'workspace',
      'clock',
      'monitor',
      'inner-sized'
    ])
  })

  it('strips collapsed outside column splits and repairs dangling active tabs', () => {
    const raw: FrameNode = {
      type: 'split',
      id: 'root',
      direction: 'row',
      children: [
        panel('workspace', { collapsed: true }),
        {
          type: 'tabs',
          id: 't',
          active: 'gone',
          children: [panel('clock', { collapsed: true }), panel('monitor', { collapsed: true })]
        }
      ]
    }
    const norm = normalizeFrame(raw)
    expect(findNode(norm, 'workspace')?.collapsed).toBeUndefined()
    expect(findNode(norm, 'clock')?.collapsed).toBeUndefined()
    expect(findNode(norm, 't')).toMatchObject({ active: 'clock' })
  })

  it('keeps panels-only root a container with terminals: false', () => {
    const raw: FrameNode = {
      type: 'split',
      id: 'root',
      direction: 'row',
      terminals: false,
      children: [panel('clock')]
    }
    const norm = normalizeFrame(raw)
    expect(hasTerminals(norm)).toBe(false)
    expect(norm.type).toBe('split')
  })
})

describe('movePanel and canMovePanel', () => {
  const classicWithWidgets = (): FrameNode =>
    placeWidgets(builtInLayout('classic') ?? readFrame(null), ['hello', 'stories'])
  const cockpit = (): FrameNode => builtInLayout('cockpit') ?? readFrame(null)
  const panelsOnly = (): FrameNode => builtInLayout('panels') ?? readFrame(null)

  const panelIds = (n: FrameNode): string[] =>
    panels(n)
      .map((p) => p.id)
      .sort()

  it('rejects self-drops, missing ids, and workspace/tabbar tabification as no-ops', () => {
    const tree = classicWithWidgets()
    const zones: DropZone[] = ['left', 'right', 'top', 'bottom', 'tab']
    for (const z of zones) {
      expect(canMovePanel(tree, 'activity', 'activity', z)).toBe(false)
      expect(movePanel(tree, 'activity', 'activity', z)).toBe(tree)
      expect(canMovePanel(tree, 'nope', 'activity', z)).toBe(false)
      expect(canMovePanel(tree, 'activity', 'nope', z)).toBe(false)
    }
    expect(canMovePanel(tree, 'activity', 'workspace', 'tab')).toBe(false)
    expect(movePanel(tree, 'activity', 'workspace', 'tab')).toBe(tree)
    expect(canMovePanel(tree, 'workspace', 'activity', 'tab')).toBe(false)
    expect(canMovePanel(tree, 'activity', 'tabbar', 'tab')).toBe(false)
    expect(canMovePanel(tree, 'tabbar', 'activity', 'tab')).toBe(false)
  })

  it('treats dropping back onto the exact adjacent side as a no-op without losing sizing', () => {
    const tree = cockpit()
    // image (flex: 3) is already immediately left of clock (flex: 1) inside banner(row).
    expect(canMovePanel(tree, 'image', 'clock', 'left')).toBe(false)
    expect(movePanel(tree, 'image', 'clock', 'left')).toBe(tree)
    expect(canMovePanel(tree, 'clock', 'image', 'right')).toBe(false)
    expect(movePanel(tree, 'clock', 'image', 'right')).toBe(tree)
    // Swapping to the opposite side is valid.
    expect(canMovePanel(tree, 'clock', 'image', 'left')).toBe(true)
    const swapped = movePanel(tree, 'clock', 'image', 'left')
    const banner = findNode(swapped, 'banner')
    expect(banner?.type === 'split' && banner.children.map((c) => c.id)).toEqual(['clock', 'image'])
    expect(readFrame(swapped)).toEqual(swapped)
  })

  it('moves a split panel into another standalone panel as tabs, inheriting sizing', () => {
    const tree = classicWithWidgets()
    const before = panelIds(tree)
    const next = movePanel(tree, 'sessions', 'activity', 'tab')
    expect(panelIds(next)).toEqual(before)
    expect(readFrame(next)).toEqual(next)

    const activitySlot = findPanelSlot(next, 'activity')
    const sessionsSlot = findPanelSlot(next, 'sessions')
    expect(activitySlot?.parent?.type).toBe('tabs')
    expect(activitySlot?.parent?.id).toBe(sessionsSlot?.parent?.id)
    expect(activitySlot?.parent).toMatchObject({
      type: 'tabs',
      size: 320,
      active: 'sessions'
    })
  })

  it('moves a panel into an existing tabs group instead of nesting tabs', () => {
    const tree = classicWithWidgets()
    const next = movePanel(tree, 'activity', 'prs', 'tab')
    expect(panelIds(next)).toEqual(panelIds(tree))
    expect(readFrame(next)).toEqual(next)

    const repo = findNode(next, 'repo')
    expect(repo?.type).toBe('tabs')
    if (repo?.type === 'tabs') {
      expect(repo.active).toBe('activity')
      expect(repo.children.map((c) => c.id)).toEqual([
        'prs',
        'activity',
        'tasks',
        'runs',
        'teams',
        'commands'
      ])
    }
  })

  it('moves a tab out to split beside another panel, updating active tab and collapsing 1-tab groups', () => {
    const tree = classicWithWidgets()
    // Pull active 'prs' tab out of 4-tab 'repo' to the left of workspace.
    const step1 = movePanel(tree, 'prs', 'workspace', 'left')
    expect(panelIds(step1)).toEqual(panelIds(tree))
    expect(readFrame(step1)).toEqual(step1)
    expect(findNode(step1, 'repo')).toMatchObject({ type: 'tabs', active: 'tasks' })
    const main = findNode(step1, 'main')
    expect(main?.type === 'split' && main.children.map((c) => c.id)).toEqual([
      'prs',
      'workspace',
      'sidebar'
    ])

    // Now test collapsing a 2-tab untitled group when one tab is dragged out to split right of the other.
    const twoTab: FrameNode = readFrame({
      type: 'split',
      id: 'root',
      direction: 'row',
      children: [
        panel('tabbar'),
        panel('workspace'),
        {
          type: 'tabs',
          id: 'pair',
          size: 300,
          active: 'prs',
          children: [panel('prs'), panel('tasks')]
        },
        {
          type: 'split',
          id: 'widgets',
          direction: 'column',
          title: 'Widgets',
          widgets: 'rest',
          children: []
        }
      ]
    })
    const unTabbed = movePanel(twoTab, 'tasks', 'prs', 'right')
    expect(findNode(unTabbed, 'pair')).toBeNull()
    expect(panelIds(unTabbed)).toEqual(panelIds(twoTab))
    expect(readFrame(unTabbed)).toEqual(unTabbed)
    const rootChildren = unTabbed.type === 'split' ? unTabbed.children.map((c) => c.id) : []
    expect(rootChildren).toEqual(['tabbar', 'workspace', 'prs', 'tasks', 'widgets'])
  })

  it('splits above/below/left/right around workspace safely without losing or duplicating it', () => {
    const tree = classicWithWidgets()
    const origIds = panelIds(tree)
    for (const zone of ['left', 'right', 'top', 'bottom'] as const) {
      const next = movePanel(tree, 'widget:hello', 'workspace', zone)
      expect(panelIds(next)).toEqual(origIds)
      expect(panels(next).filter((p) => p.panel === 'workspace')).toHaveLength(1)
      expect(readFrame(next)).toEqual(next)
      expect(normalizeFrame(next)).toEqual(next)
    }
  })

  it('moves widgets out of widgets:rest across branches while keeping the widgets:rest anchor', () => {
    let tree = classicWithWidgets()
    const origIds = panelIds(tree)
    tree = movePanel(tree, 'widget:hello', 'workspace', 'left')
    tree = movePanel(tree, 'widget:stories', 'widget:hello', 'tab')
    expect(panelIds(tree)).toEqual(origIds)
    expect(findNode(tree, 'widgets')).toMatchObject({ widgets: 'rest', children: [] })
    expect(findPanelSlot(tree, 'widget:hello')?.parent?.type).toBe('tabs')
    expect(findPanelSlot(tree, 'widget:stories')?.parent?.id).toBe(
      findPanelSlot(tree, 'widget:hello')?.parent?.id
    )
    expect(readFrame(tree)).toEqual(tree)
  })

  it('collapses emptied intermediate splits and unfolds collapsed panels on move', () => {
    let tree = toggleCollapsed(cockpit(), 'monitor')
    expect(findNode(tree, 'monitor')?.collapsed).toBe(true)
    tree = movePanel(tree, 'monitor', 'workspace', 'left')
    expect(findNode(tree, 'monitor')?.collapsed).toBeUndefined()
    // Move clock out of banner(row) -> banner collapses down to image alone.
    const next = movePanel(tree, 'clock', 'sessions', 'bottom')
    expect(findNode(next, 'banner')).toBeNull()
    expect(findNode(next, 'image')?.size).toBe(180)
    expect(panelIds(next)).toEqual(panelIds(tree))
    expect(readFrame(next)).toEqual(next)
  })

  it('preserves terminals:false on panels-only layouts across moves', () => {
    let tree = panelsOnly()
    const origIds = panelIds(tree)
    tree = movePanel(tree, 'clock', 'activity', 'top')
    tree = movePanel(tree, 'monitor', 'activity', 'tab')
    expect(hasTerminals(tree)).toBe(false)
    expect(panelIds(tree)).toEqual(origIds)
    expect(readFrame(tree)).toEqual(tree)
  })

  it('does not mutate the input tree and stays within MAX_DEPTH', () => {
    const tree = classicWithWidgets()
    const snapshot = JSON.stringify(tree)
    const next = movePanel(tree, 'activity', 'workspace', 'bottom')
    expect(JSON.stringify(tree)).toBe(snapshot)
    expect(next).not.toBe(tree)

    // Construct a tree at depth 8 and confirm a move that would push depth to 9 is rejected.
    let deep: FrameNode = {
      type: 'split',
      id: 'leaf-split',
      direction: 'row',
      title: 'L8',
      children: [panel('clock'), panel('monitor')]
    }
    for (let i = 7; i >= 2; i--) {
      deep = {
        type: 'split',
        id: `lvl-${String(i)}`,
        direction: i % 2 === 0 ? 'column' : 'row',
        title: `L${String(i)}`,
        children: [deep]
      }
    }
    const maxTree: FrameNode = {
      type: 'split',
      id: 'root',
      direction: 'row',
      children: [panel('tabbar'), panel('workspace'), panel('prs'), deep]
    }
    // Depth of clock is 8 (root=0, lvl-2=1 .. lvl-7=6, leaf-split=7, clock=8).
    // Wrapping clock in a new column split would push clock to depth 9 -> rejected.
    expect(canMovePanel(maxTree, 'prs', 'clock', 'top')).toBe(false)
    expect(movePanel(maxTree, 'prs', 'clock', 'top')).toBe(maxTree)
  })
})

describe('reorderTabInFrame', () => {
  const classic = builtInLayout('classic') ?? readFrame(null)

  it('reorders tabs forward and backward without mutating input', () => {
    const snapshot = JSON.stringify(classic)
    const forward = reorderTabInFrame(classic, 'repo', 'prs', 'runs')
    expect(JSON.stringify(classic)).toBe(snapshot)
    const r1 = findNode(forward, 'repo')
    expect(r1?.type === 'tabs' && r1.children.map((c) => c.id)).toEqual([
      'tasks',
      'runs',
      'prs',
      'teams',
      'commands'
    ])

    const backward = reorderTabInFrame(forward, 'repo', 'commands', 'tasks')
    const r2 = findNode(backward, 'repo')
    expect(r2?.type === 'tabs' && r2.children.map((c) => c.id)).toEqual([
      'commands',
      'tasks',
      'runs',
      'prs',
      'teams'
    ])
  })

  it('returns the same tree for no-ops or non-tabs targets', () => {
    expect(reorderTabInFrame(classic, 'repo', 'prs', 'prs')).toBe(classic)
    expect(reorderTabInFrame(classic, 'repo', 'prs', 'missing')).toBe(classic)
    expect(reorderTabInFrame(classic, 'sidebar', 'sessions', 'activity')).toBe(classic)
  })
})

describe('equalizeSplit', () => {
  const split = (children: FrameNode[], direction: 'row' | 'column' = 'row'): FrameNode => ({
    type: 'split',
    id: 's',
    direction,
    children
  })

  it('equalizes two flexible neighbours to the average of their shares', () => {
    const tree = split([panel('image', { flex: 3 }), panel('clock', { flex: 1 })])
    const next = equalizeSplit(tree, 's', ['image', 'clock'])
    expect(findNode(next, 'image')?.flex).toBe(2)
    expect(findNode(next, 'clock')?.flex).toBe(2)
  })

  it('equalizes two fixed-size neighbours to the average pixel size', () => {
    const tree = split([panel('activity', { size: 320 }), panel('clock', { size: 180 })], 'column')
    const next = equalizeSplit(tree, 's', ['activity', 'clock'])
    expect(findNode(next, 'activity')?.size).toBe(250)
    expect(findNode(next, 'clock')?.size).toBe(250)
  })

  it('equalizes a fixed and a flexible neighbour into equal flex shares', () => {
    const tree = split([panel('workspace'), panel('clock', { size: 500 })])
    const next = equalizeSplit(tree, 's', ['workspace', 'clock'])
    expect(findNode(next, 'workspace')?.flex).toBe(1)
    expect(findNode(next, 'clock')?.flex).toBe(1)
    expect(findNode(next, 'clock')?.size).toBeUndefined()
  })

  it('leaves auto-sized or collapsed neighbours unchanged', () => {
    const autoTree = split([panel('image', { size: 180 }), panel('tabbar')], 'column')
    expect(equalizeSplit(autoTree, 's', ['image', 'tabbar'])).toBe(autoTree)

    const foldedTree = split(
      [panel('activity', { size: 200, collapsed: true }), panel('clock', { size: 100 })],
      'column'
    )
    expect(equalizeSplit(foldedTree, 's', ['activity', 'clock'])).toBe(foldedTree)
  })

  it('equalizes all resizable children when ids are omitted', () => {
    const fixedOnly = split([
      panel('clock', { size: 100 }),
      panel('image', { size: 300 }),
      panel('sessions')
    ])
    const eqFixed = equalizeSplit(fixedOnly, 's')
    expect(findNode(eqFixed, 'clock')?.size).toBe(200)
    expect(findNode(eqFixed, 'image')?.size).toBe(200)
    expect(findNode(eqFixed, 'sessions')?.size).toBeUndefined()

    const mixed = split([
      panel('clock', { size: 100 }),
      panel('workspace', { flex: 3 }),
      panel('sessions')
    ])
    const eqMixed = equalizeSplit(mixed, 's')
    expect(findNode(eqMixed, 'clock')?.size).toBeUndefined()
    expect(findNode(eqMixed, 'clock')?.flex).toBe(1)
    expect(findNode(eqMixed, 'workspace')?.flex).toBe(1)
    expect(findNode(eqMixed, 'sessions')?.size).toBeUndefined()
  })
})
