import { describe, expect, it } from 'bun:test'
import type { Layout, LayoutNode, PaneNode, Tab } from '@shared/config'
import {
  activeTerminalTitle,
  dropIndex,
  folderHidden,
  MAX_TERMINAL_TITLE,
  normalizePath,
  normalizeTerminalTitle,
  projectDir,
  shownTabs,
  tabAutoTitle,
  tabDirs,
  tabDisplayTitle,
  tabFolders
} from './tabs'

const pane = (id: string, cwd: string): PaneNode => ({ type: 'pane', id, presetId: 'shell', cwd })
const tab = (id: string, root: LayoutNode, extra: Partial<Tab> = {}): Tab => ({
  id,
  root,
  activePaneId: root.type === 'pane' ? root.id : '',
  ...extra
})
const split = (...children: PaneNode[]): LayoutNode => ({
  type: 'split',
  id: 'split',
  direction: 'row',
  children,
  sizes: children.map(() => 1 / children.length)
})

describe('normalizePath', () => {
  it('trims trailing slashes and collapses homeDir prefix to ~', () => {
    expect(normalizePath('/Users/alice/dev/', '/Users/alice')).toBe('~/dev')
    expect(normalizePath('/Users/alice/dev', '/Users/alice/')).toBe('~/dev')
    expect(normalizePath('/Users/alice', '/Users/alice')).toBe('~')
    expect(normalizePath('/Users/alice/', '/Users/alice')).toBe('~')
    expect(normalizePath('~/dev/', '/Users/alice')).toBe('~/dev')
    expect(normalizePath('/', '/Users/alice')).toBe('/')
  })

  it('does not collapse sibling directories sharing a string prefix with homeDir', () => {
    expect(normalizePath('/Users/alice2/dev/app', '/Users/alice')).toBe('/Users/alice2/dev/app')
    expect(normalizePath('/tmp/work/', '/Users/alice')).toBe('/tmp/work')
  })
})

describe('projectDir', () => {
  it('is the folder right under the projects directory', () => {
    expect(projectDir('~/dev/cockpit', '~/dev')).toBe('~/dev/cockpit')
    expect(projectDir('~/dev/cockpit/src/main', '~/dev')).toBe('~/dev/cockpit')
    expect(projectDir('~/dev/cockpit/', '~/dev/')).toBe('~/dev/cockpit')
  })

  it('is the directory itself outside the projects directory', () => {
    expect(projectDir('~', '~/dev')).toBe('~')
    expect(projectDir('~/dev', '~/dev')).toBe('~/dev')
    expect(projectDir('~/devtools/x', '~/dev')).toBe('~/devtools/x')
    expect(projectDir('/tmp/', '~/dev')).toBe('/tmp')
  })

  it('matches when projectsDir or cwd uses absolute homeDir instead of ~', () => {
    const home = '/Users/alice'
    expect(projectDir('~/dev/cockpit', '/Users/alice/dev', undefined, home)).toBe('~/dev/cockpit')
    expect(projectDir('~/dev/cockpit/src/main', '/Users/alice/dev/', undefined, home)).toBe(
      '~/dev/cockpit'
    )
    expect(projectDir('/Users/alice/dev/cockpit/src', '~/dev', undefined, home)).toBe(
      '~/dev/cockpit'
    )
    expect(projectDir('/Users/alice/dev/cockpit/', '/Users/alice/dev/', undefined, home)).toBe(
      '~/dev/cockpit'
    )
    expect(projectDir('/Users/alice/cockpit/src', '/Users/alice', undefined, home)).toBe(
      '~/cockpit'
    )
    expect(projectDir('/Users/alice', '/Users/alice/dev', undefined, home)).toBe('~')
    expect(projectDir('/Users/alice2/dev/cockpit', '/Users/alice/dev', undefined, home)).toBe(
      '/Users/alice2/dev/cockpit'
    )
  })

  it('handles root / as projectsDir without double slashes', () => {
    expect(projectDir('/tmp/app/sub', '/')).toBe('/tmp')
  })

  it('groups and filters tabs consistently when projectsDir and hiddenDirs mix ~ and absolute paths', () => {
    const home = '/Users/alice'
    const repoOf = (cwd: string): string | null =>
      cwd.startsWith('~/.cockpit/worktrees/app/') ? '/Users/alice/dev/app' : null
    const layout: Layout = {
      tabs: [
        tab('a1', pane('a1', '~/dev/app')),
        tab('a2', pane('a2', '/Users/alice/dev/app/src/')),
        tab('a3', pane('a3', '/Users/alice/.cockpit/worktrees/app/feat-1')),
        tab('b', pane('b', '~/dev/other'))
      ],
      activeTabId: 'b'
    }
    expect(tabFolders(layout, '/Users/alice/dev', repoOf, home)).toEqual([
      { dir: '~/dev/app', tabs: 3 },
      { dir: '~/dev/other', tabs: 1 }
    ])
    expect(
      shownTabs(layout, ['/Users/alice/dev/app/'], '/Users/alice/dev', repoOf, home).map(
        (t) => t.id
      )
    ).toEqual(['b'])
  })
})

describe('task worktrees', () => {
  it("are in their repository's folder", () => {
    const repoOf = (cwd: string): string | null =>
      cwd.startsWith('~/.cockpit/worktrees/app/') ? '~/dev/app' : null
    expect(projectDir('~/.cockpit/worktrees/app/feat-x/src', '~/dev', repoOf)).toBe('~/dev/app')
    const layout: Layout = {
      tabs: [
        tab('main', pane('m', '~/dev/app')),
        tab('task', pane('t', '~/.cockpit/worktrees/app/feat-x')),
        tab('other', pane('o', '~/dev/other'))
      ],
      activeTabId: 'other'
    }
    expect(tabFolders(layout, '~/dev', repoOf)).toEqual([
      { dir: '~/dev/app', tabs: 2 },
      { dir: '~/dev/other', tabs: 1 }
    ])
    expect(shownTabs(layout, ['~/dev/app'], '~/dev', repoOf).map((t) => t.id)).toEqual(['other'])
  })
})

describe('tabDirs', () => {
  it('lists each pane folder once', () => {
    const t = tab('t', split(pane('a', '~/dev/a'), pane('b', '~/dev/a/src'), pane('c', '~')))
    expect(tabDirs(t, '~/dev')).toEqual(['~/dev/a', '~'])
  })
})

describe('shownTabs', () => {
  const first = tab('a', pane('a', '~/dev/a'))
  const pinned = tab('pinned', pane('p', '~/dev/b'), { pinned: true })
  const layout: Layout = {
    tabs: [
      first,
      tab('b', pane('b', '~/dev/b')),
      tab('mixed', split(pane('m1', '~/dev/b'), pane('m2', '~/dev/a'))),
      tab('b2', pane('b2', '~/dev/b/web')),
      pinned
    ],
    activeTabId: 'a'
  }

  it('shows every tab with nothing hidden', () => {
    expect(shownTabs(layout, [], '~/dev')).toBe(layout.tabs)
  })

  it('leaves out tabs whose panes are all in hidden folders, but not pinned ones', () => {
    expect(shownTabs(layout, ['~/dev/b'], '~/dev').map((t) => t.id)).toEqual([
      'a',
      'mixed',
      'pinned'
    ])
    expect(folderHidden(pinned, ['~/dev/b'], '~/dev')).toBe(false)
  })

  it('keeps the active tab even when its folder is hidden', () => {
    expect(shownTabs(layout, ['~/dev/a', '~/dev/b'], '~/dev').map((t) => t.id)).toEqual([
      'a',
      'pinned'
    ])
    expect(folderHidden(first, ['~/dev/a'], '~/dev')).toBe(true)
  })
})

describe('background runs', () => {
  const runTab = tab('run', pane('r', '~/dev/a'), { background: { label: 'Approve ship' } })
  const layout: Layout = { tabs: [tab('a', pane('a', '~/dev/a')), runTab], activeTabId: 'a' }

  it('leaves them out of the tab bar and the folder filter', () => {
    expect(shownTabs(layout, [], '~/dev').map((t) => t.id)).toEqual(['a'])
    expect(shownTabs(layout, ['~/dev/b'], '~/dev').map((t) => t.id)).toEqual(['a'])
    expect(tabFolders(layout, '~/dev')).toEqual([{ dir: '~/dev/a', tabs: 1 }])
  })
})

describe('tabFolders', () => {
  it('counts the tabs in each folder, sorted, leaving out pinned tabs', () => {
    const layout: Layout = {
      tabs: [
        tab('b', pane('b', '~/dev/b')),
        tab('mixed', split(pane('m1', '~/dev/b/x'), pane('m2', '~/dev/a'))),
        tab('only-pinned', pane('p', '~/dev/c'), { pinned: true })
      ],
      activeTabId: 'b'
    }
    expect(tabFolders(layout, '~/dev')).toEqual([
      { dir: '~/dev/a', tabs: 1 },
      { dir: '~/dev/b', tabs: 2 }
    ])
  })
})

describe('dropIndex', () => {
  const ids = (...xs: string[]): Tab[] => xs.map((x) => tab(x, pane(x, '~')))

  it('is the plain position when every tab shows', () => {
    const tabs = ids('a', 'b', 'c')
    expect(dropIndex(tabs, ['a', 'b', 'c'], 'a', 2)).toBe(2)
    expect(dropIndex(tabs, ['a', 'b', 'c'], 'c', 0)).toBe(0)
  })

  it('lands next to the shown tab it was dropped by, past hidden ones', () => {
    // h is hidden between b and c; a dropped between b and c goes before c.
    const tabs = ids('a', 'b', 'h', 'c')
    expect(dropIndex(tabs, ['a', 'b', 'c'], 'a', 1)).toBe(2)
    // Dropped at the end, it goes right after c.
    expect(dropIndex(tabs, ['a', 'b', 'c'], 'a', 2)).toBe(3)
  })

  it('works within the pinned group', () => {
    const tabs = ids('a', 'b', 'p1', 'p2')
    expect(dropIndex(tabs, ['p1', 'p2'], 'p2', 0)).toBe(2)
    expect(dropIndex(tabs, ['p1', 'p2'], 'p1', 1)).toBe(3)
  })
})

describe('normalizeTerminalTitle', () => {
  it('trims and collapses whitespace', () => {
    expect(normalizeTerminalTitle('  vim   README.md\t\n ')).toBe('vim README.md')
  })

  it('strips control characters and stray ANSI escapes', () => {
    expect(normalizeTerminalTitle('\x1b[32mbuild\x1b[0m\x07\x00 ok')).toBe('build ok')
    expect(normalizeTerminalTitle('\x1b]0;nested\x07actual title')).toBe('actual title')
  })

  it('strips leading animated braille spinner glyphs while keeping static symbols', () => {
    expect(normalizeTerminalTitle('⠋ Fix login bug')).toBe('Fix login bug')
    expect(normalizeTerminalTitle('⠐⠂  Running tests')).toBe('Running tests')
    expect(normalizeTerminalTitle('✳ Claude Code')).toBe('✳ Claude Code')
  })

  it('returns null for blank, control-only, or spinner-only titles', () => {
    expect(normalizeTerminalTitle('')).toBeNull()
    expect(normalizeTerminalTitle('   \t\n ')).toBeNull()
    expect(normalizeTerminalTitle('\x07\x1b[0m')).toBeNull()
    expect(normalizeTerminalTitle('⠋⠙  ')).toBeNull()
  })

  it('caps overly long titles at MAX_TERMINAL_TITLE', () => {
    const long = 'a'.repeat(MAX_TERMINAL_TITLE + 40)
    expect(normalizeTerminalTitle(long)).toHaveLength(MAX_TERMINAL_TITLE)
  })
})

describe('tabAutoTitle and tabDisplayTitle', () => {
  const presets = [
    { id: 'shell', name: 'Shell' },
    { id: 'claude', name: 'Claude Code' }
  ]

  it('shows the active terminal pane OSC title when tab has no explicit name', () => {
    const t = tab('t1', { type: 'pane', id: 'p1', presetId: 'claude', cwd: '~/dev/cockpit' })
    const titles = new Map([['p1', '⠋ Fix OSC titles']])
    expect(activeTerminalTitle(t, titles)).toBe('Fix OSC titles')
    expect(tabAutoTitle(t, { presets, terminalTitles: titles })).toBe('Fix OSC titles')
    expect(tabDisplayTitle(t, { presets, terminalTitles: titles })).toBe('Fix OSC titles')
  })

  it('always prefers an explicit user tab.name over OSC terminal titles', () => {
    const t = tab(
      't1',
      { type: 'pane', id: 'p1', presetId: 'claude', cwd: '~/dev/cockpit' },
      { name: 'Auth refactor' }
    )
    const titles = new Map([['p1', 'Claude Code']])
    expect(tabAutoTitle(t, { presets, terminalTitles: titles })).toBe('Claude Code')
    expect(tabDisplayTitle(t, { presets, terminalTitles: titles })).toBe('Auth refactor')
  })

  it('falls back to preset and folder when OSC title is missing or blank', () => {
    const t = tab('t1', { type: 'pane', id: 'p1', presetId: 'claude', cwd: '~/dev/cockpit' })
    expect(tabDisplayTitle(t, { presets })).toBe('Claude Code · cockpit')
    expect(tabDisplayTitle(t, { presets, terminalTitles: new Map([['p1', '   ']]) })).toBe(
      'Claude Code · cockpit'
    )
    expect(tabDisplayTitle(t, { presets, terminalTitles: new Map([['p1', '⠋ ']]) })).toBe(
      'Claude Code · cockpit'
    )
  })

  it('follows the active pane in a split tab', () => {
    const root = split(
      { type: 'pane', id: 'p1', presetId: 'claude', cwd: '~/dev/a' },
      { type: 'pane', id: 'p2', presetId: 'shell', cwd: '~/dev/b' }
    )
    const titles = new Map([
      ['p1', 'Plan review'],
      ['p2', 'npm run dev']
    ])
    const t1 = tab('t', root, { activePaneId: 'p1' })
    const t2 = tab('t', root, { activePaneId: 'p2' })
    expect(tabDisplayTitle(t1, { presets, terminalTitles: titles })).toBe('Plan review')
    expect(tabDisplayTitle(t2, { presets, terminalTitles: titles })).toBe('npm run dev')
  })

  it('keeps existing title logic for web, PR, and review panes', () => {
    const titles = new Map([
      ['w', 'ignored'],
      ['pr', 'ignored'],
      ['rev', 'ignored']
    ])
    const webTab = tab('tw', {
      type: 'pane',
      id: 'w',
      presetId: 'shell',
      cwd: '~',
      url: 'https://example.com/docs',
      title: 'Docs'
    })
    const prTab = tab('tp', {
      type: 'pane',
      id: 'pr',
      presetId: 'shell',
      cwd: '~',
      pr: { repo: 'o/r', number: 36 },
      title: 'OSC titles'
    })
    const reviewTab = tab('tr', {
      type: 'pane',
      id: 'rev',
      presetId: 'shell',
      cwd: '~/dev/cockpit',
      review: { dir: '~/dev/cockpit', branch: 'feat/osc' }
    })
    expect(activeTerminalTitle(webTab, titles)).toBeNull()
    expect(tabDisplayTitle(webTab, { presets, terminalTitles: titles })).toBe('Docs')
    expect(tabDisplayTitle(prTab, { presets, terminalTitles: titles })).toBe('#36 OSC titles')
    expect(tabDisplayTitle(reviewTab, { presets, terminalTitles: titles })).toBe('Diff · feat/osc')
  })
})
