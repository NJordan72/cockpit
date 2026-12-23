import { describe, expect, it } from 'bun:test'
import {
  ACTIVITY_MIN_HEIGHT,
  activeLayout,
  applySettingsPatch,
  DEFAULT_KEYBINDINGS,
  DEFAULT_KIDS,
  defaultAppearance,
  defaultConfig,
  defaultSidebar,
  defaultWindow,
  formatRemoteCwd,
  formatSshHostDetail,
  isTerminalPane,
  migrateConfig,
  moveSelection,
  normalizeSizes,
  parseRemoteCwd,
  pushRecentDir,
  pushRecentPage,
  rankSshHosts,
  readSidebar,
  resolveRemoteHost,
  SIDEBAR_MAX_WIDTH,
  terminalFontStack,
  validHost,
  validRemoteDir,
  validSessionId,
  type ActivitySettings,
  type CockpitConfig,
  type PaneNode,
  type RecentDir,
  type SshHostEntry,
  type WindowState
} from './config'
import { findNode } from './frame'

/** The main window, which a config always has. */
function win(c: CockpitConfig): WindowState {
  const w = c.windows[0]
  if (!w) throw new Error('no window')
  return w
}

describe('migrateConfig', () => {
  it('returns defaults for missing or garbage input', () => {
    expect(migrateConfig(undefined)).toEqual(defaultConfig())
    expect(migrateConfig('nope')).toEqual(defaultConfig())
    expect(migrateConfig([])).toEqual(defaultConfig())
  })

  it('round-trips a default config unchanged', () => {
    const c = defaultConfig()
    expect(migrateConfig(JSON.parse(JSON.stringify(c)))).toEqual(c)
  })

  it('keeps valid user presets and adds a shell preset if missing', () => {
    const c = migrateConfig({
      presets: [{ id: 'claude', name: 'Claude', command: 'claude --verbose', cwd: '~/dev/x' }]
    })
    expect(c.presets.map((p) => p.id)).toEqual(['shell', 'claude'])
    expect(c.presets[1]).toEqual({
      id: 'claude',
      name: 'Claude',
      command: 'claude --verbose',
      cwd: '~/dev/x'
    })
  })

  it('keeps a preset’s ssh host, and drops one that could pass for an option', () => {
    const c = migrateConfig({
      presets: [
        { id: 'box', name: 'Box', command: 'claude', cwd: '~/src', host: ' me@box.local ' },
        { id: 'v6', name: 'V6', host: '[fe80::1]' },
        { id: 'opt', name: 'Opt', host: '-oProxyCommand=evil' },
        { id: 'sp', name: 'Sp', host: 'a b' },
        { id: 'num', name: 'Num', host: 42 }
      ]
    })
    expect(c.presets.map((p) => p.host)).toEqual([
      undefined,
      'me@box.local',
      '[fe80::1]',
      undefined,
      undefined,
      undefined
    ])
  })

  it('drops malformed and duplicate presets', () => {
    const c = migrateConfig({
      presets: [{ id: 'shell', name: 'Sh' }, { id: 'shell', name: 'dup' }, { name: 'no id' }, 42]
    })
    expect(c.presets).toEqual([{ id: 'shell', name: 'Sh', cwd: '~' }])
  })

  it('overrides individual keybindings and ignores unknown actions', () => {
    const c = migrateConfig({
      keybindings: { newTab: 'Cmd+N', nextAttention: 'Cmd+Shift+A', bogus: 'Cmd+B', splitRight: 7 }
    })
    expect(c.keybindings.newTab).toBe('Cmd+N')
    expect(c.keybindings.nextAttention).toBe('Cmd+Shift+A')
    expect(c.keybindings.splitRight).toBe(DEFAULT_KEYBINDINGS.splitRight)
    expect(c.keybindings).not.toHaveProperty('bogus')
    expect(migrateConfig({}).keybindings.nextAttention).toBe('Cmd+Shift+U')
  })

  it('clamps terminal settings', () => {
    expect(migrateConfig({ terminal: { fontSize: 2 } }).terminal.fontSize).toBe(13)
    expect(migrateConfig({ terminal: { fontSize: 15 } }).terminal.fontSize).toBe(15)
    expect(migrateConfig({}).terminal.scrollback).toBe(5000)
    expect(migrateConfig({ terminal: { scrollback: 20_000 } }).terminal.scrollback).toBe(20_000)
    expect(migrateConfig({ terminal: { scrollback: -1 } }).terminal.scrollback).toBe(5000)
    expect(migrateConfig({ terminal: { scrollback: 1.5 } }).terminal.scrollback).toBe(5000)
    expect(migrateConfig({}).terminal.copyOnSelect).toBe(true)
    expect(migrateConfig({ terminal: { copyOnSelect: false } }).terminal.copyOnSelect).toBe(false)
    expect(migrateConfig({ terminal: { copyOnSelect: 'no' } }).terminal.copyOnSelect).toBe(true)
    expect(migrateConfig({}).terminal.macOptionIsMeta).toBe(true)
    expect(migrateConfig({ terminal: { macOptionIsMeta: false } }).terminal.macOptionIsMeta).toBe(
      false
    )
    expect(migrateConfig({ terminal: { macOptionIsMeta: 'no' } }).terminal.macOptionIsMeta).toBe(
      true
    )
  })

  it('repairs a layout: bad nodes dropped, single-child splits collapsed, missing presets become shell', () => {
    const c = migrateConfig({
      layout: {
        activeTabId: 'gone',
        tabs: [
          {
            id: 't1',
            activePaneId: 'nope',
            root: {
              type: 'split',
              id: 's1',
              direction: 'row',
              sizes: [3, 1, 1],
              children: [
                { type: 'pane', id: 'p1', presetId: 'claude', cwd: '~/dev/a' },
                { type: 'pane', id: 'p2' },
                { type: 'pane', id: 'p3', presetId: 'deleted-preset', cwd: '~/dev/b' }
              ]
            }
          },
          { id: 't2', root: { type: 'split', id: 's2', direction: 'row', children: [] } },
          {
            id: 't3',
            root: {
              type: 'split',
              id: 's3',
              direction: 'column',
              children: [{ type: 'pane', id: 'p4', presetId: 'shell' }]
            }
          }
        ]
      }
    })
    expect(win(c).activeTabId).toBe('t1')
    expect(win(c).tabs.map((t) => t.id)).toEqual(['t1', 't3'])
    const t1 = win(c).tabs[0]
    expect(t1?.activePaneId).toBe('p1')
    expect(t1?.root).toEqual({
      type: 'split',
      id: 's1',
      direction: 'row',
      sizes: [0.5, 0.5],
      children: [
        { type: 'pane', id: 'p1', presetId: 'claude', cwd: '~/dev/a' },
        { type: 'pane', id: 'p3', presetId: 'shell', cwd: '~/dev/b' }
      ]
    })
    expect(win(c).tabs[1]?.root).toEqual({ type: 'pane', id: 'p4', presetId: 'shell', cwd: '~' })
  })

  it('keeps background runs and the quick command a pane runs, but never makes a run active', () => {
    const p = (id: string, extra: Partial<PaneNode> = {}): PaneNode => ({
      type: 'pane',
      id,
      presetId: 'claude',
      cwd: '~',
      ...extra
    })
    const c = migrateConfig({
      windows: [
        {
          id: 'main',
          activeTabId: 't1',
          tabs: [
            {
              id: 't1',
              root: p('p1', { quick: 'approve-ship' }),
              background: { label: ' Approve ship ', input: 'https://x.slack.com/p1' }
            },
            { id: 't2', root: p('p2'), background: { label: '' } },
            { id: 't3', root: p('p3'), background: true }
          ]
        }
      ]
    })
    expect(win(c).tabs[0]?.background).toEqual({
      label: 'Approve ship',
      input: 'https://x.slack.com/p1'
    })
    expect(win(c).tabs[0]?.root).toEqual(p('p1', { quick: 'approve-ship' }))
    expect(win(c).tabs[1]?.background).toBeUndefined()
    expect(win(c).tabs[2]?.background).toBeUndefined()
    expect(win(c).activeTabId).toBe('t2')
  })

  it("keeps tabs' names, colors, and pins, with pinned tabs last", () => {
    const p = (id: string): PaneNode => ({ type: 'pane', id, presetId: 'shell', cwd: '~' })
    const c = migrateConfig({
      windows: [
        {
          id: 'main',
          hiddenDirs: ['~/dev/a', 7, '', '~/dev/a', '~/dev/b'],
          activeTabId: 't1',
          tabs: [
            { id: 't1', root: p('p1'), name: '  Deploys ', color: 'green', pinned: true },
            { id: 't2', root: p('p2'), name: 42, color: 'chartreuse', pinned: 'yes' },
            { id: 't3', root: p('p3'), name: '   ', color: 'magenta' }
          ]
        }
      ]
    })
    expect(win(c).tabs.map((t) => t.id)).toEqual(['t2', 't3', 't1'])
    expect(win(c).tabs[2]).toMatchObject({ name: 'Deploys', color: 'green', pinned: true })
    expect(win(c).tabs[0]).toEqual({ id: 't2', root: p('p2'), activePaneId: 'p2' })
    expect(win(c).tabs[1]).toEqual({
      id: 't3',
      root: p('p3'),
      activePaneId: 'p3',
      color: 'magenta'
    })
    expect(win(c).hiddenDirs).toEqual(['~/dev/a', '~/dev/b'])
    expect(defaultWindow().hiddenDirs).toEqual([])
  })

  it('rejects duplicate ids in a layout', () => {
    const c = migrateConfig({
      layout: {
        tabs: [
          {
            id: 't1',
            root: {
              type: 'split',
              id: 's1',
              direction: 'row',
              children: [
                { type: 'pane', id: 'p1', presetId: 'shell' },
                { type: 'pane', id: 'p1', presetId: 'shell' }
              ]
            }
          }
        ]
      }
    })
    expect(win(c).tabs[0]?.root).toEqual({ type: 'pane', id: 'p1', presetId: 'shell', cwd: '~' })
  })

  it('keeps web panes with a web URL and drops other URLs', () => {
    const tab = (id: string, url: unknown): unknown => ({
      id,
      root: { type: 'pane', id: `p-${id}`, presetId: 'shell', url, title: 'Deck' }
    })
    const c = migrateConfig({
      layout: { tabs: [tab('a', 'file:///tmp/deck/index.html'), tab('b', 'javascript:alert(1)')] }
    })
    expect(win(c).tabs.map((t) => t.root)).toEqual([
      {
        type: 'pane',
        id: 'p-a',
        presetId: 'shell',
        cwd: '~',
        url: 'file:///tmp/deck/index.html',
        title: 'Deck'
      },
      { type: 'pane', id: 'p-b', presetId: 'shell', cwd: '~' }
    ])
  })

  it('keeps pull request panes with a valid repository and number', () => {
    const tab = (id: string, pr: unknown): unknown => ({
      id,
      root: { type: 'pane', id: `p-${id}`, presetId: 'shell', cwd: '~/dev/r', pr, title: 'Fix' }
    })
    const c = migrateConfig({
      layout: {
        tabs: [
          tab('a', { repo: 'o/r', number: 7, extra: true }),
          tab('b', { repo: '--help', number: 7 }),
          tab('c', { repo: 'o/r', number: -1 })
        ]
      }
    })
    expect(win(c).tabs.map((t) => t.root)).toEqual([
      {
        type: 'pane',
        id: 'p-a',
        presetId: 'shell',
        cwd: '~/dev/r',
        pr: { repo: 'o/r', number: 7 },
        title: 'Fix'
      },
      { type: 'pane', id: 'p-b', presetId: 'shell', cwd: '~/dev/r' },
      { type: 'pane', id: 'p-c', presetId: 'shell', cwd: '~/dev/r' }
    ])
  })

  it('keeps valid sessionId on terminal panes and drops invalid or misplaced ones', () => {
    const c = migrateConfig({
      windows: [
        {
          id: 'main',
          tabs: [
            {
              id: 't1',
              root: {
                type: 'pane',
                id: 'p1',
                presetId: 'claude',
                cwd: '~/dev/a',
                sessionId: '550e8400-e29b-41d4-a716-446655440000'
              }
            },
            {
              id: 't2',
              root: {
                type: 'pane',
                id: 'p2',
                presetId: 'claude',
                cwd: '~/dev/a',
                sessionId: '--flag'
              }
            },
            {
              id: 't3',
              root: {
                type: 'pane',
                id: 'p3',
                presetId: 'claude',
                cwd: '~/dev/a',
                sessionId: 'a..b'
              }
            },
            {
              id: 't4',
              root: {
                type: 'pane',
                id: 'p4',
                presetId: 'deleted-preset',
                cwd: '~/dev/a',
                sessionId: 'sess-ok'
              }
            },
            {
              id: 't5',
              root: {
                type: 'pane',
                id: 'p5',
                presetId: 'shell',
                cwd: '~',
                url: 'https://example.com/',
                sessionId: 'sess-web'
              }
            }
          ]
        }
      ]
    })
    expect(win(c).tabs.map((t) => t.root)).toEqual([
      {
        type: 'pane',
        id: 'p1',
        presetId: 'claude',
        cwd: '~/dev/a',
        sessionId: '550e8400-e29b-41d4-a716-446655440000'
      },
      { type: 'pane', id: 'p2', presetId: 'claude', cwd: '~/dev/a' },
      { type: 'pane', id: 'p3', presetId: 'claude', cwd: '~/dev/a' },
      { type: 'pane', id: 'p4', presetId: 'shell', cwd: '~/dev/a' },
      { type: 'pane', id: 'p5', presetId: 'shell', cwd: '~', url: 'https://example.com/' }
    ])
    expect(validSessionId('abc_123.def')).toBe(true)
    expect(validSessionId('')).toBe(false)
    expect(validSessionId('-x')).toBe(false)
    expect(validSessionId('a/b')).toBe(false)
    expect(validSessionId('a..b')).toBe(false)
    expect(validSessionId('a'.repeat(129))).toBe(false)
  })
})

describe('normalizeSizes', () => {
  it('scales to sum to 1', () => {
    expect(normalizeSizes([1, 3], 2)).toEqual([0.25, 0.75])
  })
  it('falls back to equal sizes for bad input', () => {
    expect(normalizeSizes([1], 2)).toEqual([0.5, 0.5])
    expect(normalizeSizes([1, -1], 2)).toEqual([0.5, 0.5])
    expect(normalizeSizes('x', 3)).toEqual([1 / 3, 1 / 3, 1 / 3])
  })
})

describe('pushRecentDir', () => {
  const dir = (path: string, at = 1): RecentDir => ({ path, presetId: 'shell', at })
  it('moves an existing dir to the front and caps the list', () => {
    const pushed = pushRecentDir([dir('a'), dir('b'), dir('c')], dir('b', 9))
    expect(pushed).toEqual([dir('b', 9), dir('a'), dir('c')])
    const many = Array.from({ length: 30 }, (_, i) => dir(`d${i}`))
    expect(pushRecentDir(many, dir('new'))).toHaveLength(20)
  })
})

describe('pushRecentPage', () => {
  it('moves a page to the front, keeping its title when it comes back without one', () => {
    const pages = [
      { url: 'https://a.test/', title: 'A', at: 1 },
      { url: 'https://b.test/', at: 1 }
    ]
    expect(pushRecentPage(pages, { url: 'https://b.test/', at: 9 })[0]).toEqual({
      url: 'https://b.test/',
      at: 9
    })
    expect(pushRecentPage(pages, { url: 'https://a.test/', at: 9 })).toEqual([
      { url: 'https://a.test/', title: 'A', at: 9 },
      { url: 'https://b.test/', at: 1 }
    ])
  })
})

describe('migrateConfig: recent dirs and launcher', () => {
  it('upgrades version 1 paths to entries with no time', () => {
    const c = migrateConfig({ version: 1, recentDirs: ['~/dev/a', '~/dev/b', '~/dev/a', 3] })
    expect(c.recentDirs).toEqual([
      { path: '~/dev/a', at: 0 },
      { path: '~/dev/b', at: 0 }
    ])
  })

  it('keeps valid entries and repairs bad fields', () => {
    const c = migrateConfig({
      recentDirs: [
        { path: '~/dev/a', presetId: 'codex', at: 5 },
        { path: '~/dev/b', presetId: '', at: -1 },
        { presetId: 'claude', at: 2 }
      ]
    })
    expect(c.recentDirs).toEqual([
      { path: '~/dev/a', presetId: 'codex', at: 5 },
      { path: '~/dev/b', at: 0 }
    ])
  })

  it('keeps recent pages that are web URLs, once each', () => {
    const c = migrateConfig({
      recentPages: [
        { url: 'https://a.test/', title: 'A', at: 5 },
        { url: 'javascript:alert(1)', at: 4 },
        { url: 'https://a.test/', at: 3 },
        { url: 'file:///tmp/x.html', title: '', at: -1 }
      ]
    })
    expect(c.recentPages).toEqual([
      { url: 'https://a.test/', title: 'A', at: 5 },
      { url: 'file:///tmp/x.html', at: 0 }
    ])
    expect(migrateConfig({}).recentPages).toEqual([])
  })

  it('remembers the launcher agent, defaulting to Claude Code', () => {
    expect(migrateConfig({}).launcher).toEqual({ presetId: 'claude' })
    expect(migrateConfig({ launcher: { presetId: 'codex' } }).launcher).toEqual({
      presetId: 'codex'
    })
    expect(migrateConfig({ launcher: { presetId: 7 } }).launcher).toEqual({ presetId: 'claude' })
  })

  it('keeps an editor command, defaulting to none', () => {
    expect(migrateConfig({}).editor).toBeNull()
    expect(migrateConfig({ editor: ' code -g ' }).editor).toBe('code -g')
    expect(migrateConfig({ editor: '  ' }).editor).toBeNull()
    expect(migrateConfig({ editor: ['zed'] }).editor).toBeNull()
  })

  it('moves PR actions into itemActions', () => {
    const c = migrateConfig({ version: 6, prActions: [{ label: 'Ship', command: '/ship-pr' }] })
    expect(c.itemActions.pr).toEqual([{ label: 'Ship', command: '/ship-pr' }])
    expect(c.itemActions.task).toEqual([])
    expect(c).not.toHaveProperty('prActions')
    expect(migrateConfig({}).itemActions.pr).toEqual([{ label: 'Review', command: '/code-review' }])
  })

  it('reads quick commands, defaulting to none', () => {
    expect(migrateConfig({}).quickCommands).toEqual([])
    const c = migrateConfig({
      quickCommands: [{ id: 'standup', label: 'Standup', preset: 'claude', prompt: '/standup' }]
    })
    expect(c.quickCommands).toEqual([
      { id: 'standup', label: 'Standup', preset: 'claude', prompt: '/standup', background: true }
    ])
    expect(c.keybindings.quickCommand).toBe('Cmd+Shift+J')
    expect(c.keybindings.commandPalette).toBe('Cmd+P')
  })

  it('reads team templates, defaulting to none, and keeps them through other settings saves', () => {
    expect(migrateConfig({}).teamTemplates).toEqual([])
    const teamTemplates = [
      {
        name: 'Writers',
        members: [
          { id: 'lead', presetId: 'claude', role: 'leader' },
          { id: 'codex-1', presetId: 'codex', role: 'worker' }
        ]
      }
    ]
    const c = applySettingsPatch(migrateConfig({}), { teamTemplates })
    expect(c.teamTemplates.map((t) => t.name)).toEqual(['Writers'])
    expect(applySettingsPatch(c, { editor: 'zed' }).teamTemplates).toEqual(c.teamTemplates)
    expect(migrateConfig(JSON.parse(JSON.stringify(c))).teamTemplates).toEqual(c.teamTemplates)
  })
})

describe('migrateConfig: appearance', () => {
  it('adds it with defaults to a config from before widgets', () => {
    const c = migrateConfig({ version: 1, presets: [{ id: 'shell', name: 'Shell' }] })
    expect(c.appearance).toEqual(defaultAppearance())
    expect(c.keybindings.toggleSidebar).toBe('Cmd+B')
  })

  it("turns version 2's sidebar into the classic layout", () => {
    const c = migrateConfig({
      version: 2,
      sidebar: {
        visible: false,
        width: 400,
        mode: 'tabs',
        activeWidget: 'shortcut-stories',
        sessionsCollapsed: true,
        activity: { collapsed: true, height: 250, tab: 'git' },
        widgets: [
          { id: 'hello', collapsed: true, size: 2 },
          { id: 'shortcut-stories', collapsed: false, size: 1 }
        ]
      }
    })
    expect(c).not.toHaveProperty('sidebar')
    expect(win(c).layout).toBe('classic')
    expect(win(c).panelsHidden).toBe(true)
    const tree = activeLayout(c.appearance, win(c).layout)
    const sidebar = findNode(tree, 'sidebar')
    expect(sidebar?.size).toBe(400)
    expect(findNode(tree, 'sessions')?.collapsed).toBe(true)
    expect(findNode(tree, 'activity')).toMatchObject({ size: 250, tab: 'git', collapsed: true })
    expect(findNode(tree, 'widgets')).toMatchObject({
      type: 'tabs',
      widgets: 'rest',
      active: 'widget:shortcut-stories'
    })
    // A tab can't be folded, so the fold from stack mode is dropped.
    expect(findNode(tree, 'widget:hello')).toMatchObject({ flex: 2 })
    expect(findNode(tree, 'widget:hello')?.collapsed).toBeUndefined()
  })

  it('keeps a saved classic layout over a leftover sidebar', () => {
    const saved = { type: 'panel', panel: 'workspace' }
    const c = migrateConfig({
      sidebar: { width: 500 },
      appearance: { layouts: { classic: saved }, panelsHidden: false }
    })
    expect(findNode(activeLayout(c.appearance, win(c).layout), 'sidebar')).toBeNull()
    expect(win(c).panelsHidden).toBe(false)
  })

  it('falls back to the classic layout for one that does not exist', () => {
    expect(win(migrateConfig({ appearance: { layout: 'nope' } })).layout).toBe('classic')
    expect(win(migrateConfig({ appearance: { layout: 'cockpit' } })).layout).toBe('cockpit')
    const mine = migrateConfig({
      appearance: { layout: 'mine', layouts: { mine: { type: 'panel', panel: 'workspace' } } }
    })
    expect(win(mine).layout).toBe('mine')
  })

  it('drops layouts whose names could not be config keys', () => {
    const c = migrateConfig({
      appearance: { layouts: { Mine: {}, '../x': {}, ok: {} } }
    })
    expect(Object.keys(c.appearance.layouts)).toEqual(['ok'])
  })
})

describe('migrateConfig: tasks (version 5)', () => {
  const saved = {
    type: 'split',
    id: 'root',
    direction: 'row',
    children: [
      { type: 'panel', id: 'workspace', panel: 'workspace' },
      {
        type: 'tabs',
        id: 'repo',
        active: 'commands',
        children: [
          { type: 'panel', id: 'prs', panel: 'prs' },
          { type: 'panel', id: 'commands', panel: 'commands' }
        ]
      }
    ]
  }
  const repoTabs = (c: CockpitConfig, name: string): string[] => {
    const repo = findNode(activeLayout(c.appearance, name), 'repo')
    return repo && repo.type !== 'panel' ? repo.children.map((n) => n.id) : []
  }

  it('puts the Tasks, Runs, and Teams panels after the pull requests in a layout saved before them, once', () => {
    const c = migrateConfig({ version: 4, appearance: { layouts: { classic: saved } } })
    expect(repoTabs(c, 'classic')).toEqual(['prs', 'tasks', 'runs', 'teams', 'commands'])
    // The group still shows the tab it showed.
    expect(findNode(activeLayout(c.appearance, 'classic'), 'repo')).toMatchObject({
      active: 'commands'
    })
    // A layout the user took the Tasks panel out of gets Runs and Teams after the pull requests.
    const five = migrateConfig({ version: 5, appearance: { layouts: { classic: saved } } })
    expect(repoTabs(five, 'classic')).toEqual(['prs', 'runs', 'teams', 'commands'])
    // A layout saved at version 7 gets Teams added once.
    const seven = migrateConfig({ version: 7, appearance: { layouts: { classic: saved } } })
    expect(repoTabs(seven, 'classic')).toEqual(['prs', 'teams', 'commands'])
    // A layout the user took them out of afterwards stays without them.
    const later = migrateConfig({ version: 8, appearance: { layouts: { classic: saved } } })
    expect(repoTabs(later, 'classic')).toEqual(['prs', 'commands'])
    expect(c.version).toBe(8)
  })

  it('has them in the built-in layouts', () => {
    const c = defaultConfig()
    expect(repoTabs(c, 'classic')).toEqual(['prs', 'tasks', 'runs', 'teams', 'commands'])
    expect(repoTabs(c, 'cockpit')).toContain('tasks')
    expect(repoTabs(c, 'cockpit')).toContain('runs')
    expect(repoTabs(c, 'cockpit')).toContain('teams')
    expect(c.keybindings.newTask).toBe(DEFAULT_KEYBINDINGS.newTask)
    expect(c.keybindings.newTeam).toBe(DEFAULT_KEYBINDINGS.newTeam)
  })

  it("keeps each repository's setup", () => {
    const c = migrateConfig({
      tasks: { '~/dev/app': { setup: 'bun install', copy: ['.env'] }, bad: 'x' }
    })
    expect(c.tasks).toEqual({ '~/dev/app': { setup: 'bun install', copy: ['.env'] } })
    expect(migrateConfig({}).tasks).toEqual({})
  })

  it('keeps turns unless they were turned off', () => {
    expect(migrateConfig({ version: 5 }).turns).toBe(true)
    expect(migrateConfig({ version: 5, turns: false }).turns).toBe(false)
    expect(migrateConfig({ version: 5, turns: 'no' }).turns).toBe(true)
    expect(applySettingsPatch(defaultConfig(), { turns: false }).turns).toBe(false)
    expect(applySettingsPatch({ ...defaultConfig(), turns: false }, { editor: 'zed' }).turns).toBe(
      false
    )
  })
})

describe('readSidebar (version 2)', () => {
  it('keeps valid placement and repairs the rest', () => {
    const sb = readSidebar({
      visible: false,
      width: 99999,
      mode: 'carousel',
      activeWidget: 'hello',
      sessionsCollapsed: 'yes',
      activity: { collapsed: true, height: 5, tab: 'diary' },
      widgets: [
        { id: 'hello', collapsed: true, size: 2 },
        { id: 'hello', collapsed: false },
        { id: 'shortcut-stories', size: -1 },
        { size: 1 },
        'junk'
      ]
    })
    expect(sb).toEqual({
      visible: false,
      width: SIDEBAR_MAX_WIDTH,
      mode: 'stack',
      activeWidget: 'hello',
      sessionsCollapsed: false,
      activity: { collapsed: true, height: ACTIVITY_MIN_HEIGHT, tab: 'log' },
      widgets: [
        { id: 'hello', collapsed: true, size: 2 },
        { id: 'shortcut-stories', collapsed: false, size: 1 }
      ]
    })
  })

  it('keeps the Activity panel settings', () => {
    const activity: ActivitySettings = { collapsed: false, height: 410, tab: 'git' }
    expect(readSidebar({ activity }).activity).toEqual(activity)
    expect(readSidebar({ activity: 'big' }).activity).toEqual(defaultSidebar().activity)
  })
})

describe('migrateConfig: theme', () => {
  it('keeps known theme colors and drops values that could break out of CSS', () => {
    const c = migrateConfig({
      theme: {
        accent: '#ff00ff',
        bg: 'red; } body { display: none',
        fg: '</style><script>alert(1)</script>',
        border: 42,
        sparkle: '#fff'
      }
    })
    expect(c.appearance.overrides).toEqual({ accent: '#ff00ff' })
  })

  it("moves version 2's theme into appearance.overrides", () => {
    const c = migrateConfig({ version: 2, theme: { accent: '#ff00ff' } })
    expect(c.appearance.overrides).toEqual({ accent: '#ff00ff' })
    expect(c.appearance.theme).toBe('midnight')
    expect(c).not.toHaveProperty('theme')
  })

  it('prefers appearance over a leftover top-level theme', () => {
    const c = migrateConfig({
      theme: { accent: '#ff00ff' },
      appearance: { theme: 'amber', overrides: { fg: '#fff' } }
    })
    expect(c.appearance.theme).toBe('amber')
    expect(c.appearance.overrides).toEqual({ fg: '#fff' })
  })

  it('falls back to the default theme for a name that could not be a folder', () => {
    for (const theme of ['', 'Amber', '../x', 'a/b', 7]) {
      expect(migrateConfig({ appearance: { theme } }).appearance.theme).toBe('midnight')
    }
  })
})

describe('migrateConfig: kids mode', () => {
  it('adds it with defaults to an older config', () => {
    const c = migrateConfig({ version: 2 })
    expect(c.kids).toEqual(DEFAULT_KIDS)
    expect(c.keybindings.kidsMode).toBe('Cmd+Shift+K')
  })

  it('keeps valid settings and repairs the rest', () => {
    expect(
      migrateConfig({
        kids: { name: ' Ava ', exitWord: 'LetMeOut', volume: 3, sound: 'notes', speak: false }
      }).kids
    ).toEqual({ name: 'Ava', exitWord: 'letmeout', volume: 1, sound: 'notes', speak: false })
    expect(migrateConfig({ kids: { volume: -1, sound: 'kazoo', speak: 'yes' } }).kids).toEqual({
      ...DEFAULT_KIDS,
      volume: 0
    })
  })

  it('refuses an exit word a child could type by chance', () => {
    for (const exitWord of ['bye', 'by e', 'cmd+q', '', 7, 'a'.repeat(33)]) {
      expect(migrateConfig({ kids: { exitWord } }).kids.exitWord).toBe(DEFAULT_KIDS.exitWord)
    }
  })
})

describe('terminalFontStack', () => {
  it('falls back to the Nerd Font symbols', () => {
    expect(terminalFontStack('Menlo, monospace')).toBe('Menlo, monospace, "Symbols Nerd Font Mono"')
  })
  it('leaves a stack that already names them alone', () => {
    const stack = '"Symbols Nerd Font", Menlo'
    expect(terminalFontStack(stack)).toBe(stack)
  })
})

describe('migrateConfig: windows', () => {
  const pane = (id: string): PaneNode => ({ type: 'pane', id, presetId: 'shell', cwd: '~' })
  const tab = (id: string, paneId: string): unknown => ({
    id,
    root: pane(paneId),
    activePaneId: paneId
  })

  it("makes version 3's tabs, layout, and Cmd+B state the main window", () => {
    const c = migrateConfig({
      version: 3,
      appearance: { layout: 'cockpit', panelsHidden: true },
      layout: { tabs: [tab('t1', 'p1')], activeTabId: 't1' }
    })
    expect(c.windows).toEqual([
      {
        id: 'main',
        layout: 'cockpit',
        panelsHidden: true,
        hiddenDirs: [],
        tabs: [{ id: 't1', root: pane('p1'), activePaneId: 'p1' }],
        activeTabId: 't1'
      }
    ])
    expect(c).not.toHaveProperty('layout')
    expect(c.appearance).not.toHaveProperty('layout')
  })

  it('keeps up to three windows with their place, and repairs the rest', () => {
    const c = migrateConfig({
      windows: [
        {
          id: 'main',
          layout: 'panels',
          bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
          display: { id: 7, label: 'DELL' }
        },
        { id: 'main', layout: 'classic' },
        { id: 'Bad Id' },
        { id: 'w2', layout: 'gone', bounds: { x: 0, y: 0, width: 50, height: 50 } },
        { id: 'w3', display: { id: 1.5 } },
        { id: 'w4' }
      ]
    })
    expect(c.windows.map((w) => [w.id, w.layout])).toEqual([
      ['main', 'panels'],
      ['w2', 'classic'],
      ['w3', 'classic']
    ])
    expect(win(c)).toMatchObject({
      bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      display: { id: 7, label: 'DELL' }
    })
    expect(c.windows[1]).not.toHaveProperty('bounds')
    expect(c.windows[2]).not.toHaveProperty('display')
  })

  it('gives no two windows the same pane', () => {
    const c = migrateConfig({
      windows: [
        { id: 'main', tabs: [tab('t1', 'p1')] },
        { id: 'w2', tabs: [tab('t2', 'p1'), tab('t3', 'p3')] }
      ]
    })
    expect(c.windows[1]?.tabs.map((t) => t.id)).toEqual(['t3'])
  })

  it('always has a main window', () => {
    expect(migrateConfig({ windows: [] }).windows).toEqual([defaultWindow()])
  })

  it('keeps valid review panes, drops malformed review refs, and marks them non-terminal', () => {
    const c = migrateConfig({
      windows: [
        {
          id: 'main',
          tabs: [
            {
              id: 't1',
              root: {
                type: 'pane',
                id: 'p1',
                presetId: 'shell',
                cwd: '~/dev/cockpit',
                review: { dir: '~/dev/cockpit', branch: 'feat/diff' },
                title: 'feat/diff'
              },
              activePaneId: 'p1'
            },
            {
              id: 't2',
              root: {
                type: 'pane',
                id: 'p2',
                presetId: 'shell',
                cwd: '~/dev/cockpit',
                review: { dir: '' }
              },
              activePaneId: 'p2'
            }
          ],
          activeTabId: 't1'
        }
      ]
    })
    const p1 = win(c).tabs[0]?.root as PaneNode
    const p2 = win(c).tabs[1]?.root as PaneNode
    expect(p1.review).toEqual({ dir: '~/dev/cockpit', branch: 'feat/diff' })
    expect(p1.title).toBe('feat/diff')
    expect(isTerminalPane(p1)).toBe(false)
    expect(p2.review).toBeUndefined()
    expect(isTerminalPane(p2)).toBe(true)
  })

  it('includes openSettings defaulting to Cmd+,', () => {
    expect(DEFAULT_KEYBINDINGS.openSettings).toBe('Cmd+,')
    expect(defaultConfig().keybindings.openSettings).toBe('Cmd+,')
  })
})

describe('applySettingsPatch', () => {
  it('applies valid edits across editable sections and preserves untouched ones', () => {
    const base = defaultConfig()
    base.recentDirs = [{ path: '~/dev/a', at: 10 }]
    base.appearance.theme = 'amber'
    const next = applySettingsPatch(base, {
      editor: '  zed  ',
      projectsDir: '~/code',
      terminal: { fontSize: 15, copyOnSelect: false, macOptionIsMeta: false },
      keybindings: { openSettings: 'Cmd+.' },
      tasks: { '~/code/app': { setup: 'bun install', copy: ['.env', '.env.local'] } },
      quickCommands: [
        { id: 'standup', label: 'Standup', preset: 'claude', prompt: '/standup', background: true }
      ]
    })
    expect(next.editor).toBe('zed')
    expect(next.projectsDir).toBe('~/code')
    expect(next.terminal.fontSize).toBe(15)
    expect(next.terminal.copyOnSelect).toBe(false)
    expect(next.terminal.macOptionIsMeta).toBe(false)
    expect(next.terminal.scrollback).toBe(base.terminal.scrollback)
    // Subsequent partial terminal patches preserve macOptionIsMeta.
    const kept = applySettingsPatch(next, { terminal: { fontSize: 16 } })
    expect(kept.terminal.fontSize).toBe(16)
    expect(kept.terminal.macOptionIsMeta).toBe(false)
    expect(kept.terminal.copyOnSelect).toBe(false)
    expect(next.keybindings.openSettings).toBe('Cmd+.')
    expect(next.keybindings.newTab).toBe(DEFAULT_KEYBINDINGS.newTab)
    expect(next.tasks).toEqual({
      '~/code/app': { setup: 'bun install', copy: ['.env', '.env.local'] }
    })
    expect(next.quickCommands).toHaveLength(1)
    expect(next.recentDirs).toEqual(base.recentDirs)
    expect(next.appearance.theme).toBe('amber')
  })

  it('ignores non-object patches and non-editable sections, and sanitizes invalid values', () => {
    const base = defaultConfig()
    expect(applySettingsPatch(base, null)).toEqual(base)
    expect(applySettingsPatch(base, 'nope')).toEqual(base)
    const next = applySettingsPatch(base, {
      editor: '   ',
      terminal: { fontSize: 999, scrollback: -5, macOptionIsMeta: 'nope' },
      presets: [{ id: 'custom', name: 'Custom', command: 'claude', cwd: '~/dev', host: '-bad' }],
      tasks: { '~/dev/app': { copy: ['.env', '../secret', '/abs'] } },
      windows: [],
      appearance: { theme: 'hacked' }
    })
    expect(next.editor).toBeNull()
    expect(next.terminal.fontSize).toBe(base.terminal.fontSize)
    expect(next.terminal.scrollback).toBe(base.terminal.scrollback)
    expect(next.terminal.macOptionIsMeta).toBe(true)
    expect(next.presets.map((p) => p.id)).toEqual(['shell', 'custom'])
    expect(next.presets[1]?.host).toBeUndefined()
    expect(next.tasks).toEqual({ '~/dev/app': { copy: ['.env'] } })
    expect(next.windows).toEqual(base.windows)
    expect(next.appearance).toEqual(base.appearance)
  })
})

describe('SSH host and remote target helpers (#64)', () => {
  it('validates, formats, and parses remote host:dir targets without confusing URLs or local paths', () => {
    expect(validHost('devbox')).toBe(true)
    expect(validHost('user@10.0.0.5')).toBe(true)
    expect(validHost('-bad')).toBe(false)
    expect(validRemoteDir('~/dev/repo')).toBe(true)
    expect(validRemoteDir('/srv/app')).toBe(true)
    expect(validRemoteDir('   ')).toBe(false)
    expect(validRemoteDir('~/bad\npath')).toBe(false)

    expect(formatRemoteCwd('devbox', '~/dev/repo')).toBe('devbox:~/dev/repo')
    expect(formatRemoteCwd(' user@box ', ' /srv/app ')).toBe('user@box:/srv/app')
    expect(formatRemoteCwd('-bad', '~/dev')).toBeNull()
    expect(formatRemoteCwd('devbox', '')).toBeNull()

    expect(parseRemoteCwd('devbox:~/dev/repo')).toEqual({ host: 'devbox', dir: '~/dev/repo' })
    expect(parseRemoteCwd('devbox:~')).toEqual({ host: 'devbox', dir: '~' })
    expect(parseRemoteCwd('ubuntu@10.0.0.5:/srv/app')).toEqual({
      host: 'ubuntu@10.0.0.5',
      dir: '/srv/app'
    })
    expect(parseRemoteCwd('[::1]:/srv/app')).toEqual({ host: '[::1]', dir: '/srv/app' })
    for (const nonRemote of [
      '',
      '~/dev/app',
      '/Users/me/dev/app',
      'https://example.com',
      'http://localhost:3000',
      'file:///tmp/a.html',
      '-bad:~/dev',
      'devbox:',
      'devbox:relative/path'
    ]) {
      expect(parseRemoteCwd(nonRemote), nonRemote).toBeNull()
    }
  })

  it('ranks discovered SSH hosts, includes preset and freeform custom hosts, and clamps empty list navigation to 0', () => {
    const devbox: SshHostEntry = { alias: 'devbox', hostName: '10.0.1.5', user: 'nick', port: 2222 }
    const gpu: SshHostEntry = { alias: 'gpu', hostName: 'gpu.internal', user: 'ml', port: 22 }
    const hosts: SshHostEntry[] = [devbox, gpu]
    expect(formatSshHostDetail(devbox)).toBe('nick@10.0.1.5:2222')
    expect(formatSshHostDetail(gpu)).toBe('ml@gpu.internal')

    expect(rankSshHosts('', hosts, 'devbox')).toEqual([
      { host: 'devbox', label: 'devbox', detail: 'nick@10.0.1.5:2222', tag: 'preset' },
      { host: 'gpu', label: 'gpu', detail: 'ml@gpu.internal', tag: 'ssh' }
    ])
    // Prefix filter highlights matching discovered hosts BEFORE the custom fallback.
    const devMatches = rankSshHosts('dev', hosts)
    expect(devMatches).toEqual([
      { host: 'devbox', label: 'devbox', detail: 'nick@10.0.1.5:2222', tag: 'ssh' },
      { host: 'dev', label: 'dev', detail: 'Custom SSH host', tag: 'custom' }
    ])
    expect(resolveRemoteHost('dev', devMatches, 0)).toBe('devbox')
    expect(resolveRemoteHost('dev', devMatches, 1)).toBe('dev')

    const mlMatches = rankSshHosts('ml@', hosts)
    expect(mlMatches).toEqual([
      { host: 'gpu', label: 'gpu', detail: 'ml@gpu.internal', tag: 'ssh' },
      { host: 'ml@', label: 'ml@', detail: 'Custom SSH host', tag: 'custom' }
    ])
    expect(resolveRemoteHost('ml@', mlMatches, 0)).toBe('gpu')

    const customOnly = rankSshHosts('ubuntu@10.1.2.3', hosts)
    expect(customOnly).toEqual([
      {
        host: 'ubuntu@10.1.2.3',
        label: 'ubuntu@10.1.2.3',
        detail: 'Custom SSH host',
        tag: 'custom'
      }
    ])
    expect(resolveRemoteHost('ubuntu@10.1.2.3', customOnly, 0)).toBe('ubuntu@10.1.2.3')
    // Invalid host strings are not offered as custom hosts.
    expect(rankSshHosts('bad host name', hosts)).toEqual([])
    expect(resolveRemoteHost('bad host name', [], 0)).toBe('')

    // Keyboard navigation never clamps to -1 on an empty list.
    expect(moveSelection(0, 1, 0)).toBe(0)
    expect(moveSelection(0, -1, 0)).toBe(0)
    expect(moveSelection(0, 1, 1)).toBe(0)
    expect(moveSelection(0, 1, 3)).toBe(1)
    expect(moveSelection(2, 1, 3)).toBe(2)
    expect(moveSelection(0, -1, 3)).toBe(0)
    expect(moveSelection(2, -1, 3)).toBe(1)
  })
})
