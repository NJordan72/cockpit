import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import type { WidgetRun } from '@shared/runs'
import type { PaneLabel, SessionInfo, WidgetCallResult, WidgetEventTopic } from '@shared/widgets'
import { openableUrl, WidgetBroker, type BrokerDeps } from './broker'
import { WidgetCallError } from './errors'
import { parseManifest, type ParsedManifest } from './manifest'
import type { LoadedWidget } from './registry'
import type { SecretStore } from './secrets'
import { WidgetStorage } from './storage'

function widget(id: string, permissions: Record<string, unknown>): LoadedWidget {
  const parsed = parseManifest({ id, name: id, permissions }, id)
  return {
    info: { id, dir: `~/w/${id}`, revision: 1, manifest: parsed.manifest, error: null },
    root: `/w/${id}`,
    parsed
  }
}

class MemorySecrets {
  values = new Map<string, string>()
  get(id: string, name: string): Promise<string | null> {
    return Promise.resolve(this.values.get(`${id}/${name}`) ?? null)
  }
  set(id: string, name: string, value: string): Promise<void> {
    this.values.set(`${id}/${name}`, value)
    return Promise.resolve()
  }
  delete(id: string, name: string): Promise<void> {
    this.values.delete(`${id}/${name}`)
    return Promise.resolve()
  }
}

let dir: string
let secrets: MemorySecrets
let prompt: BrokerDeps['promptSecret']
let opened: string[]
let broker: WidgetBroker

const widgets = {
  full: widget('full', {
    network: ['api.example.com'],
    openExternal: ['https://app.example.com/*'],
    secrets: ['token'],
    storage: true,
    sessions: 'read'
  }),
  bare: widget('bare', {}),
  prompter: widget('prompter', { sessions: 'prompt' }),
  prompter2: widget('prompter2', { sessions: 'prompt' }),
  labeler: widget('labeler', { sessions: 'label', openExternal: ['https://app.example.com/*'] })
}
let started: string[]
let drafts: { branch: string; prompt: string }[]
let sent: [string, string][]
let sessions: SessionInfo[]
let labels: [string, string, PaneLabel | null][]
let submitted: [string, string, unknown][]
let runsByWidget: Record<string, WidgetRun[]>
let emitted: [string, WidgetEventTopic, unknown][]

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-broker-'))
  secrets = new MemorySecrets()
  prompt = vi.fn(() => Promise.resolve<string | null>('typed-in'))
  opened = []
  started = []
  drafts = []
  sent = []
  sessions = []
  labels = []
  submitted = []
  runsByWidget = {}
  emitted = []
  broker = new WidgetBroker({
    widget: (id) => widgets[id as keyof typeof widgets],
    widgets: () => Object.values(widgets),
    emitEvent: (widgetId, topic, data) => emitted.push([widgetId, topic, data]),
    storage: new WidgetStorage(dir, () => undefined),
    secrets: secrets as unknown as SecretStore,
    promptSecret: (w, name) => prompt(w, name),
    sessions: () => sessions,
    startSession: (p) => (started.push(p), true),
    startTask: (d) => (drafts.push(d), true),
    sendPrompt: (id, p) => (sent.push([id, p]), id === 'agent'),
    setLabel: (widgetId, paneId, label) => labels.push([widgetId, paneId, label]),
    openExternal: (url) => {
      opened.push(url)
      return Promise.resolve()
    },
    runs: {
      submit: (widgetId, widgetName, graph) => {
        submitted.push([widgetId, widgetName, graph])
        return { ok: true, id: 'r1' }
      },
      markDone: (widgetId, runId) =>
        Promise.resolve(
          widgetId === 'prompter' && runId === 'r1'
            ? { ok: true }
            : { ok: false, error: 'No such run' }
        ),
      list: (widgetId) => runsByWidget[widgetId] ?? []
    }
  })
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const errorCode = (r: WidgetCallResult): string | null => (r.ok ? null : r.error.code)

describe('WidgetBroker', () => {
  it('refuses unknown widgets and methods', async () => {
    expect(errorCode(await broker.call('nope', 'storage.get', { key: 'a' }))).toBe('not_found')
    expect(errorCode(await broker.call('full', 'eval', {}))).toBe('invalid_argument')
    expect(errorCode(await broker.call('full', 42, {}))).toBe('invalid_argument')
  })

  it('grants nothing a manifest does not declare', async () => {
    const calls: [string, unknown][] = [
      ['fetch', { url: 'https://api.example.com/' }],
      ['storage.get', { key: 'a' }],
      ['storage.set', { key: 'a', value: 1 }],
      ['storage.keys', {}],
      ['secrets.get', { name: 'token' }],
      ['secrets.set', { name: 'token', value: 'x' }],
      ['secrets.delete', { name: 'token' }],
      ['openExternal', { url: 'https://app.example.com/' }],
      ['sessions.list', {}],
      ['sessions.start', { prompt: 'hi' }],
      ['sessions.startTask', { branch: 'b', prompt: 'hi' }],
      ['sessions.send', { id: 'agent', prompt: 'hi' }],
      ['sessions.label', { id: 'agent', label: null }]
    ]
    for (const [method, params] of calls) {
      expect(errorCode(await broker.call('bare', method, params)), method).toBe('permission_denied')
    }
    expect(opened).toEqual([])
    expect(prompt).not.toHaveBeenCalled()
  })

  it('prompts sessions only with "prompt", which also reads them', async () => {
    expect(errorCode(await broker.call('full', 'sessions.start', { prompt: 'hi' }))).toBe(
      'permission_denied'
    )
    expect(await broker.call('prompter', 'sessions.list', {})).toEqual({ ok: true, value: [] })
    expect(await broker.call('prompter', 'sessions.start', { prompt: '/start-story 1' })).toEqual({
      ok: true,
      value: null
    })
    expect(await broker.call('prompter', 'sessions.send', { id: 'agent', prompt: 'go' })).toEqual({
      ok: true,
      value: null
    })
    expect(
      errorCode(await broker.call('prompter', 'sessions.send', { id: 'shell', prompt: 'go' }))
    ).toBe('invalid_argument')
    expect(errorCode(await broker.call('prompter', 'sessions.start', {}))).toBe('invalid_argument')
    expect(started).toEqual(['/start-story 1'])
    expect(sent).toEqual([
      ['agent', 'go'],
      ['shell', 'go']
    ])
  })

  it('fills in the New task dialog only with "prompt"', async () => {
    expect(
      errorCode(await broker.call('full', 'sessions.startTask', { branch: 'b', prompt: 'p' }))
    ).toBe('permission_denied')
    expect(
      await broker.call('prompter', 'sessions.startTask', { branch: ' nick/sc-1/x ', prompt: 'go' })
    ).toEqual({ ok: true, value: null })
    expect(errorCode(await broker.call('prompter', 'sessions.startTask', { branch: 'b' }))).toBe(
      'invalid_argument'
    )
    expect(
      errorCode(
        await broker.call('prompter', 'sessions.startTask', { branch: 'x'.repeat(201), prompt: '' })
      )
    ).toBe('invalid_argument')
    expect(drafts).toEqual([{ branch: 'nick/sc-1/x', prompt: 'go' }])
  })

  it('submits runs with "prompt", checks the graph first, and marks only its own runs done', async () => {
    const graph = {
      title: 'Epic',
      items: [{ id: 'a', title: 'A', branch: 'me/a', prompt: 'Start a' }]
    }
    expect(errorCode(await broker.call('full', 'runs.submit', { graph }))).toBe('permission_denied')
    expect(errorCode(await broker.call('labeler', 'runs.list', {}))).toBe('permission_denied')
    expect(await broker.call('prompter', 'runs.submit', { graph })).toEqual({
      ok: true,
      value: 'r1'
    })
    expect(submitted).toEqual([['prompter', 'prompter', graph]])

    const loop = await broker.call('prompter', 'runs.submit', {
      graph: { ...graph, items: [{ ...graph.items[0], after: ['a'] }] }
    })
    expect(loop).toEqual({
      ok: false,
      error: { code: 'invalid_argument', message: 'Item "a" waits on itself' }
    })
    const huge = { ...graph, title: 'x', note: 'y'.repeat(1024 * 1024) }
    expect(errorCode(await broker.call('prompter', 'runs.submit', { graph: huge }))).toBe(
      'too_large'
    )
    expect(submitted).toHaveLength(1)

    expect(await broker.call('prompter', 'runs.markDone', { runId: 'r1', itemId: 'a' })).toEqual({
      ok: true,
      value: null
    })
    expect(
      errorCode(await broker.call('prompter', 'runs.markDone', { runId: 'r2', itemId: 'a' }))
    ).toBe('not_found')
    expect(errorCode(await broker.call('prompter', 'runs.markDone', { runId: 'r1' }))).toBe(
      'invalid_argument'
    )
  })

  it('labels sessions with "label" or "prompt", but not "read"', async () => {
    sessions = [{ id: 'agent' } as SessionInfo]
    const label = { key: 'SC-1', title: 'Fix it' }
    expect(errorCode(await broker.call('full', 'sessions.label', { id: 'agent', label }))).toBe(
      'permission_denied'
    )
    expect(await broker.call('labeler', 'sessions.label', { id: 'agent', label })).toEqual({
      ok: true,
      value: null
    })
    expect((await broker.call('prompter', 'sessions.label', { id: 'agent', label })).ok).toBe(true)
    expect(await broker.call('labeler', 'sessions.label', { id: 'agent', label: null })).toEqual({
      ok: true,
      value: null
    })
    const plain = { key: 'SC-1', title: 'Fix it', facts: [], detail: null, url: null }
    expect(labels).toEqual([
      ['labeler', 'agent', { widgetId: 'labeler', widgetName: 'labeler', ...plain }],
      ['prompter', 'agent', { widgetId: 'prompter', widgetName: 'prompter', ...plain }],
      ['labeler', 'agent', null]
    ])
  })

  it('only links a label to URLs the widget may open, and only labels sessions that exist', async () => {
    sessions = [{ id: 'agent' } as SessionInfo]
    const call = (id: string, label: unknown, widgetId = 'labeler'): Promise<WidgetCallResult> =>
      broker.call(widgetId, 'sessions.label', { id, label })
    const linked = (url: string): unknown => ({ key: 'SC-1', title: 'x', url })
    expect(errorCode(await call('agent', linked('https://evil.example.net/s/1')))).toBe(
      'permission_denied'
    )
    expect(errorCode(await call('agent', linked('https://app.example.com/s/1'), 'prompter'))).toBe(
      'permission_denied'
    )
    expect(errorCode(await call('agent', linked('javascript:alert(1)')))).toBe('permission_denied')
    expect(errorCode(await call('agent', linked('/story/1')))).toBe('invalid_argument')
    expect(errorCode(await call('gone', { key: 'SC-1', title: 'x' }))).toBe('not_found')
    expect(errorCode(await call('agent', 'SC-1'))).toBe('invalid_argument')
    expect(errorCode(await call('agent', undefined))).toBe('invalid_argument')
    // A session that just closed can still have its label removed.
    expect((await call('gone', null)).ok).toBe(true)
    expect((await call('agent', linked('https://APP.example.com/s/1#top'))).ok).toBe(true)
    expect(labels.map(([, , l]) => l?.url ?? null)).toEqual([
      null,
      'https://app.example.com/s/1#top'
    ])
  })

  it('checks a URL against the manifest the widget has now', () => {
    const manifest = (w: LoadedWidget): ParsedManifest => {
      if (!w.parsed) throw new Error('not loaded')
      return w.parsed
    }
    const url = 'https://app.example.com/s/1'
    expect(openableUrl(url, manifest(widgets.labeler))).toBe(url)
    expect(() => openableUrl(url, manifest(widgets.prompter))).toThrow(WidgetCallError)
  })

  it('keeps storage separate per widget', async () => {
    await broker.call('full', 'storage.set', { key: 'a', value: { n: 1 } })
    expect(await broker.call('full', 'storage.get', { key: 'a' })).toEqual({
      ok: true,
      value: { n: 1 }
    })
    expect(await broker.call('full', 'storage.keys', {})).toEqual({ ok: true, value: ['a'] })
  })

  it('only hands out declared secrets, prompting once when missing', async () => {
    expect(errorCode(await broker.call('full', 'secrets.get', { name: 'other' }))).toBe(
      'permission_denied'
    )
    expect(await broker.call('full', 'secrets.get', { name: 'token', prompt: false })).toEqual({
      ok: true,
      value: null
    })
    expect(prompt).not.toHaveBeenCalled()
    expect(await broker.call('full', 'secrets.get', { name: 'token' })).toEqual({
      ok: true,
      value: 'typed-in'
    })
    expect(secrets.values.get('full/token')).toBe('typed-in')
    await broker.call('full', 'secrets.get', { name: 'token' })
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('reports a dismissed prompt as cancelled and stores nothing', async () => {
    prompt = vi.fn(() => Promise.resolve(null))
    expect(errorCode(await broker.call('full', 'secrets.get', { name: 'token' }))).toBe('cancelled')
    expect(secrets.values.size).toBe(0)
  })

  it('validates secret values', async () => {
    expect(errorCode(await broker.call('full', 'secrets.set', { name: 'token', value: '' }))).toBe(
      'invalid_argument'
    )
    expect(errorCode(await broker.call('full', 'secrets.set', { name: 'token', value: 7 }))).toBe(
      'invalid_argument'
    )
  })

  it('opens only matching URLs, passing on the normalized form', async () => {
    expect(
      (await broker.call('full', 'openExternal', { url: 'https://APP.example.com/s/1' })).ok
    ).toBe(true)
    expect(
      errorCode(await broker.call('full', 'openExternal', { url: 'https://example.com/' }))
    ).toBe('permission_denied')
    expect(errorCode(await broker.call('full', 'openExternal', { url: 'not a url' }))).toBe(
      'invalid_argument'
    )
    expect(opened).toEqual(['https://app.example.com/s/1'])
  })

  it('refuses fetches to unlisted hosts before any request', async () => {
    const r = await broker.call('full', 'fetch', { url: 'https://evil.example.net/' })
    expect(r).toMatchObject({ ok: false, error: { code: 'permission_denied' } })
  })

  it('pushes runs updates only to permitted widgets, isolated per widget and deduplicated', () => {
    const runA: WidgetRun = {
      id: 'run-a',
      title: 'Epic A',
      pending: false,
      mode: 'merge',
      paused: false,
      cancelled: false,
      finished: false,
      items: [{ id: 'i1', title: 'Item 1', external: false, phase: 'working', pr: null }]
    }
    const runB: WidgetRun = {
      id: 'run-b',
      title: 'Epic B',
      pending: true,
      mode: 'stack',
      paused: false,
      cancelled: false,
      finished: false,
      items: []
    }

    runsByWidget = { prompter: [runA], prompter2: [runB], full: [runA], labeler: [runA] }
    broker.notifyRuns()
    // Only widgets with sessions: "prompt" receive runs events, and each sees only its own.
    expect(emitted).toEqual([
      ['prompter', 'runs', [runA]],
      ['prompter2', 'runs', [runB]]
    ])

    // Unchanged state does not re-emit.
    emitted = []
    broker.notifyRuns()
    expect(emitted).toEqual([])

    // Changing only prompter's run pushes only to prompter.
    const runADone: WidgetRun = { ...runA, finished: true }
    runsByWidget.prompter = [runADone]
    broker.notifyRuns()
    expect(emitted).toEqual([['prompter', 'runs', [runADone]]])

    // Explicit map push and resetRunsCache work cleanly too.
    emitted = []
    broker.resetRunsCache('prompter2')
    broker.notifyRuns(
      new Map([
        ['prompter', [runADone]],
        ['prompter2', [runB]]
      ])
    )
    expect(emitted).toEqual([['prompter2', 'runs', [runB]]])
  })
})
