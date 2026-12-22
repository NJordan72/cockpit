import { describe, expect, it } from 'bun:test'
import {
  formatNotification,
  Notifier,
  type NotificationHandle,
  type NotificationSpec
} from './notifier'
import type { PaneStatus } from './tracker'

function makeStatus(overrides: Partial<PaneStatus> = {}): PaneStatus {
  return {
    status: 'needs-input',
    since: 1000,
    agent: 'claude',
    message: 'Allow Bash?',
    title: 'Fix login',
    tokens: null,
    model: null,
    doneMessage: null,
    activeMs: 0,
    toolCalls: 0,
    sessionId: null,
    turns: 0,
    lastTurn: null,
    reported: true,
    ...overrides
  }
}

interface FakeNotice extends NotificationHandle {
  spec: NotificationSpec
  shown: boolean
  closed: boolean
  emitClick: () => void
  emitClose: () => void
  emitFailed: (err: string) => void
}

function makeFakeNotice(spec: NotificationSpec): FakeNotice {
  const listeners: {
    click: (() => void)[]
    close: (() => void)[]
    failed: ((_e: unknown, err: string) => void)[]
  } = { click: [], close: [], failed: [] }
  const notice: FakeNotice = {
    spec,
    shown: false,
    closed: false,
    show() {
      notice.shown = true
    },
    close() {
      notice.closed = true
    },
    on(event: 'click' | 'close' | 'failed', listener: (...args: never[]) => void) {
      if (event === 'click') listeners.click.push(listener)
      else if (event === 'close') listeners.close.push(listener)
      else listeners.failed.push(listener as (_e: unknown, err: string) => void)
    },
    emitClick() {
      for (const fn of listeners.click) fn()
    },
    emitClose() {
      for (const fn of listeners.close) fn()
    },
    emitFailed(err: string) {
      for (const fn of listeners.failed) fn(null, err)
    }
  }
  return notice
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('formatNotification', () => {
  it('uses the renamed tab name in the title when present', () => {
    const spec = formatNotification(
      { name: 'Claude Code', place: 'cockpit', tabName: 'Auth refactor' },
      makeStatus({ status: 'needs-input', message: 'Run tests?', title: 'Refactor auth' })
    )
    expect(spec).toEqual({
      title: 'Auth refactor needs input',
      subtitle: 'cockpit · Refactor auth',
      body: 'Run tests?'
    })
  })

  it('falls back to the preset name when tabName is null, omitted, or whitespace', () => {
    const done = makeStatus({
      status: 'done',
      message: null,
      title: null,
      doneMessage: 'Updated all handlers.'
    })
    expect(formatNotification({ name: 'Claude Code', place: 'cockpit' }, done)).toEqual({
      title: 'Claude Code is done',
      subtitle: 'cockpit',
      body: 'Updated all handlers.'
    })
    expect(
      formatNotification({ name: 'Claude Code', place: 'cockpit', tabName: '   ' }, done).title
    ).toBe('Claude Code is done')
    expect(
      formatNotification({ name: 'Claude Code', place: 'cockpit', tabName: null }, done).title
    ).toBe('Claude Code is done')
  })

  it('clips long done messages and provides defaults when body text is missing', () => {
    const long = 'a '.repeat(150)
    const spec = formatNotification(
      { name: 'Codex', place: 'app', tabName: 'Ship' },
      makeStatus({ status: 'done', doneMessage: long, title: null })
    )
    expect(spec.title).toBe('Ship is done')
    expect(spec.body.length).toBe(200)
    expect(spec.body.endsWith('…')).toBe(true)

    expect(
      formatNotification(
        { name: 'Codex', place: 'app' },
        makeStatus({ status: 'needs-input', message: null })
      ).body
    ).toBe('Waiting for you')
    expect(
      formatNotification(
        { name: 'Codex', place: 'app' },
        makeStatus({ status: 'done', doneMessage: null })
      ).body
    ).toBe('Finished its turn')
  })
})

describe('Notifier', () => {
  it('shows a notification after settleMs using the tab name, and wires click and dismiss', async () => {
    const created: FakeNotice[] = []
    const clicked: string[] = []
    let current = makeStatus({ status: 'needs-input' })
    const notifier = new Notifier({
      inView: () => false,
      status: () => current,
      describe: () => ({ name: 'Claude Code', place: 'cockpit', tabName: 'PR #37' }),
      onClick: (id) => clicked.push(id),
      onFailed: () => undefined,
      settleMs: 10,
      createNotification: (spec) => {
        const n = makeFakeNotice(spec)
        created.push(n)
        return n
      }
    })

    notifier.changed('p1', makeStatus({ status: 'working' }), current)
    expect(created).toHaveLength(0)
    await wait(25)
    expect(created).toHaveLength(1)
    expect(created[0]?.shown).toBe(true)
    expect(created[0]?.spec.title).toBe('PR #37 needs input')

    created[0]?.emitClick()
    expect(clicked).toEqual(['p1'])

    current = makeStatus({ status: 'done', doneMessage: 'All green' })
    notifier.changed('p1', makeStatus({ status: 'needs-input' }), current)
    await wait(25)
    expect(created).toHaveLength(2)
    expect(created[1]?.spec.title).toBe('PR #37 is done')

    notifier.dismiss('p1')
    expect(created[1]?.closed).toBe(true)
    notifier.close()
  })

  it('cancels notification when status flips back or pane is already in view', async () => {
    const created: FakeNotice[] = []
    let current = makeStatus({ status: 'needs-input' })
    let visible = false
    const notifier = new Notifier({
      inView: () => visible,
      status: () => current,
      describe: () => ({ name: 'Claude Code', place: 'cockpit' }),
      onClick: () => undefined,
      onFailed: () => undefined,
      settleMs: 15,
      createNotification: (spec) => {
        const n = makeFakeNotice(spec)
        created.push(n)
        return n
      }
    })

    // Flips back to working before settle completes
    notifier.changed('p1', makeStatus({ status: 'working' }), current)
    current = makeStatus({ status: 'working' })
    notifier.changed('p1', makeStatus({ status: 'needs-input' }), current)
    await wait(30)
    expect(created).toHaveLength(0)

    // Pane is in view when settle completes
    visible = true
    current = makeStatus({ status: 'done' })
    notifier.changed('p1', makeStatus({ status: 'working' }), current)
    await wait(30)
    expect(created).toHaveLength(0)
    notifier.close()
  })

  it('reports failures via onFailed and closes active notices on close()', async () => {
    const created: FakeNotice[] = []
    const failures: string[] = []
    const current = makeStatus({ status: 'done' })
    const notifier = new Notifier({
      inView: () => false,
      status: () => current,
      describe: () => ({ name: 'Claude Code', place: 'cockpit' }),
      onClick: () => undefined,
      onFailed: (err) => failures.push(err),
      settleMs: 5,
      createNotification: (spec) => {
        const n = makeFakeNotice(spec)
        created.push(n)
        return n
      }
    })

    notifier.changed('p1', makeStatus({ status: 'working' }), current)
    await wait(20)
    expect(created).toHaveLength(1)
    created[0]?.emitFailed('denied')
    expect(failures).toEqual(['denied'])

    notifier.changed('p2', makeStatus({ status: 'working' }), current)
    await wait(20)
    expect(created).toHaveLength(2)
    notifier.close()
    expect(created[1]?.closed).toBe(true)
  })
})
