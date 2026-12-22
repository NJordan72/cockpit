import { describe, expect, it } from 'bun:test'
import type { Layout } from '@shared/config'
import { DEFAULT_PRESETS } from '@shared/config'
import type { PaneLabel } from '@shared/widgets'
import type { PaneStatus } from '../agents/tracker'
import { listSessions, widgetSession, type PaneLookup } from './sessions'

const layout: Layout = {
  tabs: [
    {
      id: 'tab-1',
      root: {
        type: 'split',
        id: 'split-1',
        direction: 'row',
        sizes: [0.5, 0.5],
        children: [
          { type: 'pane', id: 'pane-a', presetId: 'claude', cwd: '~/dev/x' },
          { type: 'pane', id: 'pane-b', presetId: 'shell', cwd: '~' }
        ]
      },
      activePaneId: 'pane-a'
    }
  ],
  activeTabId: 'tab-1'
}

const waiting: PaneStatus = {
  status: 'needs-input',
  since: 5,
  agent: 'claude',
  message: 'Claude needs permission to use Bash',
  title: 'Fix it',
  tokens: 100,
  model: 'claude-opus-5-5',
  doneMessage: null,
  activeMs: 12_000,
  toolCalls: 4,
  sessionId: null,
  turns: 0,
  lastTurn: null,
  reported: true
}

const story: PaneLabel = {
  widgetId: 'shortcut-stories',
  widgetName: 'Shortcut Stories',
  key: 'SC-1234',
  title: 'Fix the login',
  facts: ['3 pts'],
  detail: null,
  url: 'https://app.shortcut.com/x/story/1234'
}

const lookup: PaneLookup = {
  status: (id) => (id === 'pane-a' ? waiting : null),
  branch: (id) => (id === 'pane-a' ? 'nick/sc-1234/fix-login' : null),
  labels: (id) => (id === 'pane-a' ? [story] : []),
  ports: (id) => (id === 'pane-a' ? [{ url: 'http://localhost:5173', port: 5173 }] : [])
}

describe('listSessions', () => {
  it('fills in each pane from its status, and marks panes without a process exited', () => {
    const list = listSessions(layout, DEFAULT_PRESETS, lookup)
    expect(list).toEqual([
      {
        id: 'pane-a',
        tabId: 'tab-1',
        presetId: 'claude',
        name: 'Claude Code',
        tabName: null,
        cwd: '~/dev/x',
        branch: 'nick/sc-1234/fix-login',
        status: 'needs-input',
        since: 5,
        agent: 'claude',
        message: 'Claude needs permission to use Bash',
        title: 'Fix it',
        tokens: 100,
        focused: true,
        labels: [story],
        background: null,
        activeMs: 12_000,
        toolCalls: 4,
        model: 'claude-opus-5-5',
        ports: [{ url: 'http://localhost:5173', port: 5173 }],
        team: null,
        followUps: null
      },
      {
        id: 'pane-b',
        tabId: 'tab-1',
        presetId: 'shell',
        name: 'Shell',
        tabName: null,
        cwd: '~',
        branch: null,
        status: 'exited',
        since: 0,
        agent: null,
        message: null,
        title: null,
        tokens: null,
        focused: false,
        labels: [],
        background: null,
        activeMs: 0,
        toolCalls: 0,
        model: null,
        ports: [],
        team: null,
        followUps: null
      }
    ])
  })

  it("keeps what an agent is waiting for, tab names, and widgets' labels away from widgets", () => {
    const namedLayout: Layout = {
      ...layout,
      tabs: layout.tabs.map((t) => ({ ...t, name: '  Auth refactor  ' }))
    }
    const [first, second] = listSessions(namedLayout, DEFAULT_PRESETS, {
      ...lookup,
      followUps: () => ({ count: 1, next: 'then deploy it', paused: null, waiting: null })
    })
    if (!first || !second) throw new Error('missing sessions')
    expect(first.tabName).toBe('Auth refactor')
    expect(second.tabName).toBe('Auth refactor')
    // Preset name is preserved even when the tab is renamed.
    expect(first.name).toBe('Claude Code')
    expect(second.name).toBe('Shell')
    expect(first.followUps?.next).toBe('then deploy it')

    const shared = widgetSession(first)
    expect('tabName' in shared).toBe(false)
    expect('message' in shared).toBe(false)
    expect('labels' in shared).toBe(false)
    expect('background' in shared).toBe(false)
    expect('activeMs' in shared).toBe(false)
    expect('toolCalls' in shared).toBe(false)
    expect('model' in shared).toBe(false)
    expect('ports' in shared).toBe(false)
    expect('team' in shared).toBe(false)
    expect('followUps' in shared).toBe(false)
    expect(shared.name).toBe('Claude Code')
    expect(shared.status).toBe('needs-input')
    expect(shared.branch).toBe('nick/sc-1234/fix-login')
  })
})
