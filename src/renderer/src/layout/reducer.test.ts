import { describe, expect, it } from 'bun:test'
import type { Layout, PaneNode } from '@shared/config'
import { allPanes, findPane } from './model'
import { layoutReducer, type LayoutAction } from './reducer'

const pane = (id: string): PaneNode => ({ type: 'pane', id, presetId: 'shell', cwd: '~' })
const run = (actions: LayoutAction[], start: Layout = { tabs: [], activeTabId: null }): Layout =>
  actions.reduce(layoutReducer, start)

describe('layoutReducer', () => {
  it('opens tabs after the active one and selects them', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'newTab', pane: pane('b') }
    ])
    expect(l.tabs).toHaveLength(2)
    expect(l.activeTabId).toBe(l.tabs[1]?.id ?? null)
  })

  it('opens a background tab after the active one and leaves the active tab selected', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'newTab', pane: pane('b') },
      { type: 'newTab', pane: pane('c'), background: true }
    ])
    expect(l.tabs.map((t) => t.activePaneId)).toEqual(['a', 'b', 'c'])
    expect(l.activeTabId).toBe(l.tabs[1]?.id ?? null)
    const first = run([{ type: 'newTab', pane: pane('a'), background: true }])
    expect(first.activeTabId).toBe(first.tabs[0]?.id ?? null)
  })

  it('splits and focuses the new pane', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'split', paneId: 'a', direction: 'row', pane: pane('b') }
    ])
    expect(l.tabs[0]?.activePaneId).toBe('b')
    expect(allPanes(l.tabs[0]?.root ?? pane('x')).map((p) => p.id)).toEqual(['a', 'b'])
  })

  it('opens a split tab with two panes side by side and selects the left pane', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'newSplitTab', left: pane('left'), right: pane('right') }
    ])
    expect(l.tabs).toHaveLength(2)
    const tab = l.tabs[1]
    expect(l.activeTabId).toBe(tab?.id ?? null)
    expect(tab?.activePaneId).toBe('left')
    expect(tab?.root.type).toBe('split')
    expect(allPanes(tab?.root ?? pane('x')).map((p) => p.id)).toEqual(['left', 'right'])
  })

  it('splits without moving the focus when asked', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'split', paneId: 'a', direction: 'row', pane: pane('b'), keepFocus: true }
    ])
    expect(l.tabs[0]?.activePaneId).toBe('a')
    expect(allPanes(l.tabs[0]?.root ?? pane('x')).map((p) => p.id)).toEqual(['a', 'b'])
  })

  it('closing the focused pane focuses its neighbour', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'split', paneId: 'a', direction: 'row', pane: pane('b') },
      { type: 'split', paneId: 'b', direction: 'row', pane: pane('c') },
      { type: 'focusPane', paneId: 'c' },
      { type: 'closePane', paneId: 'c' }
    ])
    expect(l.tabs[0]?.activePaneId).toBe('b')
  })

  it('closing the last pane closes the tab and selects the next one', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'newTab', pane: pane('b') },
      { type: 'newTab', pane: pane('c') },
      { type: 'selectTabIndex', index: 1 },
      { type: 'closePane', paneId: 'b' }
    ])
    expect(l.tabs).toHaveLength(2)
    expect(l.tabs.find((t) => t.id === l.activeTabId)?.activePaneId).toBe('c')
  })

  it('clearing a pane gives it a new id in the same place, still focused', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'split', paneId: 'a', direction: 'row', pane: pane('b') },
      { type: 'clearPane', paneId: 'b' }
    ])
    const ids = allPanes(l.tabs[0]?.root ?? pane('x')).map((p) => p.id)
    expect(ids).toHaveLength(2)
    expect(ids[0]).toBe('a')
    expect(ids[1]).not.toBe('b')
    expect(l.tabs[0]?.activePaneId).toBe(ids[1])
  })

  it('clearing to resume marks the new pane until it has started', () => {
    let l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'clearPane', paneId: 'a', resume: true }
    ])
    const id = l.tabs[0]?.activePaneId ?? ''
    expect(findPane(l.tabs[0]?.root ?? pane('x'), id)?.resume).toBe(true)
    l = layoutReducer(l, { type: 'setCwd', paneId: id, cwd: pane('x').cwd })
    expect(findPane(l.tabs[0]?.root ?? pane('x'), id)?.resume).toBeUndefined()
  })

  it('closing everything leaves no active tab', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'closePane', paneId: 'a' }
    ])
    expect(l).toEqual({ tabs: [], activeTabId: null })
  })

  it('cycles tabs with wraparound', () => {
    const base = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'newTab', pane: pane('b') }
    ])
    const next = layoutReducer(base, { type: 'cycleTab', delta: 1 })
    expect(next.activeTabId).toBe(base.tabs[0]?.id ?? null)
    expect(layoutReducer(next, { type: 'cycleTab', delta: -1 }).activeTabId).toBe(
      base.tabs[1]?.id ?? null
    )
  })

  it('moves focus by direction', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'split', paneId: 'a', direction: 'row', pane: pane('b') },
      { type: 'focusDirection', direction: 'left' }
    ])
    expect(l.tabs[0]?.activePaneId).toBe('a')
  })

  it('records a pane cwd without touching other state', () => {
    const before = run([{ type: 'newTab', pane: pane('a') }])
    const after = layoutReducer(before, { type: 'setCwd', paneId: 'a', cwd: '~/dev/x' })
    expect(after.tabs[0]?.root).toEqual({ ...pane('a'), cwd: '~/dev/x' })
    expect(layoutReducer(after, { type: 'setCwd', paneId: 'a', cwd: '~/dev/x' })).toBe(after)
  })

  it('records where a web pane went, and leaves terminals alone', () => {
    const web: PaneNode = { ...pane('w'), url: 'https://a.dev/' }
    const before = run([{ type: 'newTab', pane: web }])
    const after = layoutReducer(before, {
      type: 'setPage',
      paneId: 'w',
      url: 'https://a.dev/b',
      title: 'B'
    })
    expect(after.tabs[0]?.root).toEqual({ ...web, url: 'https://a.dev/b', title: 'B' })
    expect(
      layoutReducer(after, { type: 'setPage', paneId: 'w', url: 'https://a.dev/b', title: 'B' })
    ).toBe(after)
    const term = run([{ type: 'newTab', pane: pane('t') }])
    expect(layoutReducer(term, { type: 'setPage', paneId: 't', url: 'https://x.dev/' })).toBe(term)
  })

  it("keeps a pull request pane's title, and ignores other panes", () => {
    const prPane: PaneNode = { ...pane('p'), pr: { repo: 'o/r', number: 7 } }
    const l = run([
      { type: 'newTab', pane: prPane },
      { type: 'newTab', pane: pane('t') }
    ])
    const after = layoutReducer(l, { type: 'setPrTitle', paneId: 'p', title: 'Fix login' })
    expect(after.tabs[0]?.root).toEqual({ ...prPane, title: 'Fix login' })
    expect(layoutReducer(after, { type: 'setPrTitle', paneId: 'p', title: 'Fix login' })).toBe(
      after
    )
    expect(layoutReducer(l, { type: 'setPrTitle', paneId: 't', title: 'x' })).toBe(l)
  })

  it('moves a tab to a new position and keeps the selection', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'newTab', pane: pane('b') },
      { type: 'newTab', pane: pane('c') }
    ])
    const order = (x: Layout): string[] => x.tabs.map((t) => t.activePaneId)
    const [a, , c] = l.tabs
    if (!a || !c) throw new Error('expected three tabs')
    expect(order(layoutReducer(l, { type: 'moveTab', tabId: a.id, index: 2 }))).toEqual([
      'b',
      'c',
      'a'
    ])
    const moved = layoutReducer(l, { type: 'moveTab', tabId: c.id, index: 0 })
    expect(order(moved)).toEqual(['c', 'a', 'b'])
    expect(moved.activeTabId).toBe(l.activeTabId)
    expect(order(layoutReducer(l, { type: 'moveTab', tabId: a.id, index: 99 }))).toEqual([
      'b',
      'c',
      'a'
    ])
    expect(layoutReducer(l, { type: 'moveTab', tabId: a.id, index: 0 })).toBe(l)
    expect(layoutReducer(l, { type: 'moveTab', tabId: 'nope', index: 0 })).toBe(l)
  })

  describe('tab names, colors, and pins', () => {
    const three = (): Layout =>
      run([
        { type: 'newTab', pane: pane('a') },
        { type: 'newTab', pane: pane('b') },
        { type: 'newTab', pane: pane('c') }
      ])
    const order = (x: Layout): string[] => x.tabs.map((t) => t.activePaneId)
    const idOf = (x: Layout, paneId: string): string => {
      const t = x.tabs.find((t) => t.activePaneId === paneId)
      if (!t) throw new Error(`no tab for ${paneId}`)
      return t.id
    }

    it('names a tab, trimmed, and an empty name goes back to the automatic one', () => {
      const l = three()
      const id = idOf(l, 'a')
      const named = layoutReducer(l, { type: 'renameTab', tabId: id, name: '  PR babysitter ' })
      expect(named.tabs[0]?.name).toBe('PR babysitter')
      const cleared = layoutReducer(named, { type: 'renameTab', tabId: id, name: '   ' })
      expect(cleared.tabs[0]).not.toHaveProperty('name')
      const long = layoutReducer(l, { type: 'renameTab', tabId: id, name: 'x'.repeat(500) })
      expect(long.tabs[0]?.name).toHaveLength(80)
    })

    it('sets and clears a color', () => {
      const l = three()
      const id = idOf(l, 'b')
      const red = layoutReducer(l, { type: 'colorTab', tabId: id, color: 'red' })
      expect(red.tabs[1]?.color).toBe('red')
      expect(
        layoutReducer(red, { type: 'colorTab', tabId: id, color: null }).tabs[1]
      ).not.toHaveProperty('color')
    })

    it('pins a tab to the right end and unpins it next to the pinned ones', () => {
      let l = three()
      l = layoutReducer(l, { type: 'pinTab', tabId: idOf(l, 'a'), pinned: true })
      expect(order(l)).toEqual(['b', 'c', 'a'])
      l = layoutReducer(l, { type: 'pinTab', tabId: idOf(l, 'b'), pinned: true })
      expect(order(l)).toEqual(['c', 'a', 'b'])
      expect(layoutReducer(l, { type: 'pinTab', tabId: idOf(l, 'b'), pinned: true })).toBe(l)
      l = layoutReducer(l, { type: 'pinTab', tabId: idOf(l, 'b'), pinned: false })
      expect(order(l)).toEqual(['c', 'b', 'a'])
      expect(l.tabs[1]).not.toHaveProperty('pinned')
    })

    it('opens a new tab before the pinned ones when a pinned tab is active', () => {
      let l = three()
      l = layoutReducer(l, { type: 'pinTab', tabId: idOf(l, 'a'), pinned: true })
      l = layoutReducer(l, { type: 'selectTab', tabId: idOf(l, 'a') })
      l = layoutReducer(l, { type: 'newTab', pane: pane('d') })
      expect(order(l)).toEqual(['b', 'c', 'd', 'a'])
      expect(l.activeTabId).toBe(idOf(l, 'd'))
    })

    it('keeps a moved tab in its own group', () => {
      let l = three()
      l = layoutReducer(l, { type: 'pinTab', tabId: idOf(l, 'c'), pinned: true })
      expect(order(layoutReducer(l, { type: 'moveTab', tabId: idOf(l, 'a'), index: 2 }))).toEqual([
        'b',
        'a',
        'c'
      ])
      expect(layoutReducer(l, { type: 'moveTab', tabId: idOf(l, 'c'), index: 0 })).toBe(l)
    })
  })

  describe('with tabs the bar leaves out', () => {
    // b is hidden; the bar shows a, c, d.
    const four = (): Layout =>
      run([
        { type: 'newTab', pane: pane('a') },
        { type: 'newTab', pane: pane('b') },
        { type: 'newTab', pane: pane('c') },
        { type: 'newTab', pane: pane('d') }
      ])
    const ids = (l: Layout, ...panes: string[]): string[] =>
      panes.map((p) => l.tabs.find((t) => t.activePaneId === p)?.id ?? '')
    const activePane = (l: Layout): string | undefined =>
      l.tabs.find((t) => t.id === l.activeTabId)?.activePaneId

    it('cycles and numbers through the shown tabs only', () => {
      let l = four()
      const shown = ids(l, 'a', 'c', 'd')
      l = layoutReducer(l, { type: 'selectTab', tabId: shown[0] ?? '' })
      l = layoutReducer(l, { type: 'cycleTab', delta: 1, shown })
      expect(activePane(l)).toBe('c')
      l = layoutReducer(l, { type: 'cycleTab', delta: -1, shown })
      l = layoutReducer(l, { type: 'cycleTab', delta: -1, shown })
      expect(activePane(l)).toBe('d')
      l = layoutReducer(l, { type: 'selectTabIndex', index: 1, shown })
      expect(activePane(l)).toBe('c')
      expect(layoutReducer(l, { type: 'selectTabIndex', index: 3, shown })).toBe(l)
    })

    it('closing the active tab selects the next shown one', () => {
      let l = four()
      const shown = ids(l, 'a', 'c', 'd')
      l = layoutReducer(l, { type: 'selectTab', tabId: shown[0] ?? '' })
      const closed = layoutReducer(l, { type: 'closeTab', tabId: shown[0] ?? '', shown })
      expect(activePane(closed)).toBe('c')
      // Without the list, the tab that took its place is chosen, hidden or not.
      expect(activePane(layoutReducer(l, { type: 'closeTab', tabId: shown[0] ?? '' }))).toBe('b')
      // At the end, the shown tab before it.
      l = layoutReducer(l, { type: 'selectTab', tabId: shown[2] ?? '' })
      const last = layoutReducer(l, { type: 'closePane', paneId: 'd', shown: ids(l, 'a', 'd') })
      expect(activePane(last)).toBe('a')
    })
  })
})

describe('background runs', () => {
  const runTab = { label: 'Approve ship', input: 'https://x.slack.com/archives/C1/p2' }

  it('opens one without selecting it, before the pinned tabs', () => {
    let l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'newTab', pane: pane('p') }
    ])
    l = layoutReducer(l, { type: 'pinTab', tabId: l.tabs[1]?.id ?? '', pinned: true })
    const active = l.activeTabId
    l = layoutReducer(l, { type: 'newRun', pane: pane('r'), run: runTab })
    expect(l.tabs.map((t) => t.activePaneId)).toEqual(['a', 'r', 'p'])
    expect(l.activeTabId).toBe(active)
    expect(l.tabs[1]).toMatchObject({ name: 'Approve ship', background: runTab })
    // From the start screen too.
    expect(run([{ type: 'newRun', pane: pane('r'), run: runTab }]).activeTabId).toBeNull()
  })

  it('opens it in the tab bar when its pane is shown or its tab selected', () => {
    const l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'newRun', pane: pane('r'), run: runTab }
    ])
    const focused = layoutReducer(l, { type: 'focusPane', paneId: 'r' })
    expect(focused.activeTabId).toBe(l.tabs[1]?.id ?? null)
    expect(focused.tabs[1]?.background).toBeUndefined()
    expect(focused.tabs[1]?.name).toBe('Approve ship')
    const selected = layoutReducer(l, { type: 'selectTab', tabId: l.tabs[1]?.id ?? '' })
    expect(selected.tabs[1]?.background).toBeUndefined()
  })

  it('never makes one the active tab when the active tab closes', () => {
    let l = run([
      { type: 'newTab', pane: pane('a') },
      { type: 'newRun', pane: pane('r'), run: runTab }
    ])
    l = layoutReducer(l, { type: 'closePane', paneId: 'a' })
    expect(l.tabs.map((t) => t.activePaneId)).toEqual(['r'])
    expect(l.activeTabId).toBeNull()
  })

  it('keeps the runs going when a saved layout is restored, and drops saved runs', () => {
    const now = run([{ type: 'newRun', pane: pane('r'), run: runTab }])
    const saved: Layout = {
      tabs: [
        { id: 't1', root: pane('a'), activePaneId: 'a' },
        { id: 't2', root: pane('old'), activePaneId: 'old', background: runTab },
        { id: 't3', root: pane('p'), activePaneId: 'p', pinned: true }
      ],
      activeTabId: 't1'
    }
    const l = layoutReducer(now, { type: 'restore', layout: saved })
    expect(l.tabs.map((t) => t.activePaneId)).toEqual(['a', 'r', 'p'])
    expect(l.activeTabId).toBe('t1')
  })

  it('marks terminal panes for auto-resume on restore with resume enabled, leaving web panes alone', () => {
    const saved: Layout = {
      tabs: [
        {
          id: 't1',
          root: {
            type: 'split',
            id: 's1',
            direction: 'row',
            sizes: [0.5, 0.5],
            children: [
              { type: 'pane', id: 'a', presetId: 'claude', cwd: '~/dev/x', sessionId: 'sess-1' },
              { type: 'pane', id: 'w', presetId: 'shell', cwd: '~', url: 'https://example.com/' }
            ]
          },
          activePaneId: 'a'
        }
      ],
      activeTabId: 't1'
    }
    let l = layoutReducer(
      { tabs: [], activeTabId: null },
      { type: 'restore', layout: saved, resume: true }
    )
    const a = findPane(l.tabs[0]?.root ?? pane('x'), 'a')
    const w = findPane(l.tabs[0]?.root ?? pane('x'), 'w')
    expect(a?.resume).toBe('last')
    expect(a?.sessionId).toBe('sess-1')
    expect(w?.resume).toBeUndefined()
    // Once started, transient resume and sessionId are cleared on the renderer node.
    l = layoutReducer(l, { type: 'setCwd', paneId: 'a', cwd: '~/dev/x' })
    expect(findPane(l.tabs[0]?.root ?? pane('x'), 'a')?.resume).toBeUndefined()
    expect(findPane(l.tabs[0]?.root ?? pane('x'), 'a')?.sessionId).toBeUndefined()
  })

  it('opens named colored team tabs and updates team board titles', () => {
    const board: PaneNode = {
      type: 'pane',
      id: 'b1',
      presetId: 'shell',
      cwd: '~/dev/app',
      teamBoard: 't1',
      title: 'Old'
    }
    let l = layoutReducer(
      { tabs: [], activeTabId: null },
      {
        type: 'newTeamTab',
        root: board,
        activePaneId: 'b1',
        name: 'Team · OAuth',
        color: 'cyan'
      }
    )
    expect(l.tabs[0]?.name).toBe('Team · OAuth')
    expect(l.tabs[0]?.color).toBe('cyan')
    l = layoutReducer(l, { type: 'setTeamBoardTitle', paneId: 'b1', title: 'Updated OAuth' })
    expect(findPane(l.tabs[0]?.root ?? board, 'b1')?.title).toBe('Updated OAuth')
  })
})

describe('review panes', () => {
  const review = { ...pane('r'), review: { dir: '~/dev/app', branch: 'main' } }
  const shown = (l: Layout): unknown => findPane(l.tabs[0]?.root ?? pane('x'), 'r')?.review

  it('switches between the whole branch and one turn, and keeps the turn when the branch is read', () => {
    const one = run([
      { type: 'newTab', pane: review },
      { type: 'setReviewTurn', paneId: 'r', turn: 't1' }
    ])
    expect(shown(one)).toEqual({ dir: '~/dev/app', branch: 'main', turn: 't1' })
    const read = layoutReducer(one, {
      type: 'setReviewTitle',
      paneId: 'r',
      title: 'fix',
      branch: 'fix'
    })
    expect(shown(read)).toEqual({ dir: '~/dev/app', branch: 'fix', turn: 't1' })
    const back = layoutReducer(read, { type: 'setReviewTurn', paneId: 'r', turn: null })
    expect(shown(back)).toEqual({ dir: '~/dev/app', branch: 'fix' })
    // Nothing to change keeps the same layout, so nothing is saved or drawn again.
    expect(layoutReducer(back, { type: 'setReviewTurn', paneId: 'r', turn: null })).toBe(back)
  })
})
