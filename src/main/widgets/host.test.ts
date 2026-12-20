import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import { IPC } from '@shared/ipc'
import type { WidgetRun } from '@shared/runs'
import { DEFAULT_THEME } from '@shared/theme'
import type { SecretPrompt, WidgetCallResult, WidgetInfo } from '@shared/widgets'

type InvokeHandler = (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown
type OnHandler = (e: IpcMainEvent, ...args: unknown[]) => void

const invokeHandlers = new Map<string, InvokeHandler>()
const onHandlers = new Map<string, OnHandler[]>()

const fakeIpcMain = {
  handle: (channel: string, handler: InvokeHandler) => {
    invokeHandlers.set(channel, handler)
  },
  on: (channel: string, handler: OnHandler) => {
    const list = onHandlers.get(channel) ?? []
    list.push(handler)
    onHandlers.set(channel, list)
  }
}

const fakeProtocol = {
  handle: vi.fn()
}

const fakeSafeStorage = {
  isAsyncEncryptionAvailable: () => Promise.resolve(true),
  encryptStringAsync: (plain: string) => Promise.resolve(Buffer.from(`enc:${plain}`, 'utf8')),
  decryptStringAsync: (blob: Buffer) =>
    Promise.resolve({ result: blob.toString('utf8').replace(/^enc:/, ''), shouldReEncrypt: false })
}

const fakeShell = {
  openExternal: vi.fn(() => Promise.resolve()),
  openPath: vi.fn((_dir: string) => Promise.resolve(''))
}

void mock.module('virtual:cockpit-widget-sdk', () => ({ default: '/* sdk */' }))
void mock.module('electron', () => ({
  app: {},
  contextBridge: {},
  ipcRenderer: {},
  Menu: {},
  Notification: { isSupported: () => false },
  ipcMain: fakeIpcMain,
  protocol: fakeProtocol,
  safeStorage: fakeSafeStorage,
  shell: fakeShell
}))

const { WidgetHost } = await import('./host')

interface FakeWindow {
  wc: WebContents
  sent: [string, ...unknown[]][]
  destroy(): void
  prompts(): SecretPrompt[]
  doneIds(): string[]
}

function makeWindow(): FakeWindow {
  let destroyed = false
  const sent: [string, ...unknown[]][] = []
  const wc = {
    isDestroyed: () => destroyed,
    send: (channel: string, ...args: unknown[]) => {
      sent.push([channel, ...args])
    },
    on: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    session: {
      webRequest: {
        onBeforeRequest: vi.fn()
      }
    }
  } as unknown as WebContents
  return {
    wc,
    sent,
    destroy: () => {
      destroyed = true
    },
    prompts: () => sent.filter(([ch]) => ch === IPC.secretPrompt).map(([, p]) => p as SecretPrompt),
    doneIds: () => sent.filter(([ch]) => ch === IPC.secretDone).map(([, id]) => id as string)
  }
}

function makeWidget(
  home: string,
  id: string,
  secrets: string[] = ['token'],
  sessions?: 'read' | 'label' | 'prompt'
): void {
  const dir = path.join(home, 'widgets', id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'widget.json'),
    JSON.stringify({
      id,
      name: id,
      permissions: { secrets, ...(sessions ? { sessions } : {}) }
    })
  )
  fs.writeFileSync(path.join(dir, 'index.html'), '<p>widget</p>')
}

function emitWidgetStarted(sender: WebContents, widgetId: string): void {
  const handlers = onHandlers.get(IPC.widgetStarted) ?? []
  const event = { sender } as unknown as IpcMainEvent
  for (const h of handlers) h(event, widgetId)
}

async function invokeChannel<T>(
  channel: string,
  sender: WebContents,
  ...args: unknown[]
): Promise<T> {
  const handler = invokeHandlers.get(channel)
  if (!handler) throw new Error(`${channel} handler not registered`)
  const event = { sender } as unknown as IpcMainInvokeEvent
  return await (handler(event, ...args) as Promise<T>)
}

async function invokeWidgetCall(
  sender: WebContents,
  widgetId: string,
  method: string,
  params: unknown
): Promise<WidgetCallResult> {
  const handler = invokeHandlers.get(IPC.widgetCall)
  if (!handler) throw new Error('widgetCall handler not registered')
  const event = { sender } as unknown as IpcMainInvokeEvent
  return await (handler(event, widgetId, method, params) as Promise<WidgetCallResult>)
}

function emitSecretAnswer(sender: WebContents, promptId: string, value: string | null): void {
  const handlers = onHandlers.get(IPC.secretAnswer) ?? []
  const event = { sender } as unknown as IpcMainEvent
  for (const h of handlers) h(event, promptId, value)
}

let home: string
let host: InstanceType<typeof WidgetHost>
let trustedSender: (e: IpcMainEvent | IpcMainInvokeEvent) => boolean
let runsByWidget: Map<string, WidgetRun[]>

beforeEach(() => {
  invokeHandlers.clear()
  onHandlers.clear()
  fakeShell.openPath.mockReset()
  fakeShell.openPath.mockResolvedValue('')
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-host-')))
  makeWidget(home, 'alpha', ['token'], 'prompt')
  makeWidget(home, 'beta', ['token'], 'read')
  trustedSender = () => true
  runsByWidget = new Map()
  host = new WidgetHost({
    home,
    theme: () => DEFAULT_THEME,
    sessions: () => [],
    startSession: () => true,
    startTask: () => true,
    sendPrompt: () => true,
    runs: {
      submit: () => ({ ok: true, id: 'r1' }),
      markDone: () => Promise.resolve({ ok: true }),
      list: (widgetId) => runsByWidget.get(widgetId) ?? []
    },
    labelsChanged: () => undefined,
    trusted: (e) => trustedSender(e)
  })
  host.start()
})

afterEach(() => {
  host.close()
  fs.rmSync(home, { recursive: true, force: true })
})

const waitFor = async (cond: () => boolean, timeoutMs = 1000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!cond() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('WidgetHost.detach secret prompt ownership', () => {
  it('cancels and cleans up a prompt when its owning window detaches while another window stays open', async () => {
    const win1 = makeWindow()
    const win2 = makeWindow()
    host.attach(win1.wc)
    host.attach(win2.wc)

    const call1 = invokeWidgetCall(win1.wc, 'alpha', 'secrets.get', { name: 'token' })
    await waitFor(() => win1.prompts().length === 1 && win2.prompts().length === 1)

    expect(win1.prompts()).toHaveLength(1)
    const prompt1 = win1.prompts()[0]
    if (!prompt1) throw new Error('expected prompt1')
    expect(win2.prompts()).toHaveLength(1)

    // Closing win1 must resolve its pending prompt even though win2 is still open.
    host.detach(win1.wc)
    expect(await call1).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(win2.doneIds()).toEqual([prompt1.promptId])

    // openPrompts was cleaned up and no dismiss cooldown was set, so win2 can immediately prompt fresh.
    const call2 = invokeWidgetCall(win2.wc, 'alpha', 'secrets.get', { name: 'token' })
    await waitFor(() => win2.prompts().length === 2)
    expect(win2.prompts()).toHaveLength(2)
    const prompt2 = win2.prompts()[1]
    if (!prompt2) throw new Error('expected prompt2')
    expect(prompt2.promptId).not.toBe(prompt1.promptId)

    emitSecretAnswer(win2.wc, prompt2.promptId, 'fresh-secret')
    expect(await call2).toEqual({ ok: true, value: 'fresh-secret' })
  })

  it('cleans up prompts when a second window opened after the prompt was sent', async () => {
    const win1 = makeWindow()
    const win2 = makeWindow()
    host.attach(win1.wc)

    const call1 = invokeWidgetCall(win1.wc, 'alpha', 'secrets.get', { name: 'token' })
    await waitFor(() => win1.prompts().length === 1)
    expect(win1.prompts()).toHaveLength(1)

    // win2 opens after secretPrompt was already sent, so it never saw prompt1.
    host.attach(win2.wc)
    expect(win2.prompts()).toHaveLength(0)

    host.detach(win1.wc)
    expect(await call1).toMatchObject({ ok: false, error: { code: 'cancelled' } })

    // win2 can now request the same secret without hitting a leaked hung openPrompts promise.
    const call2 = invokeWidgetCall(win2.wc, 'alpha', 'secrets.get', { name: 'token' })
    await waitFor(() => win2.prompts().length === 1)
    expect(win2.prompts()).toHaveLength(1)
    const prompt2 = win2.prompts()[0]
    emitSecretAnswer(win2.wc, prompt2?.promptId ?? '', 'from-win2')
    expect(await call2).toEqual({ ok: true, value: 'from-win2' })
  })

  it('does not deadlock openPrompts when the owning window reloads while another window is open', async () => {
    const win1 = makeWindow()
    const win2 = makeWindow()
    host.attach(win1.wc)
    host.attach(win2.wc)

    const beforeReload = invokeWidgetCall(win1.wc, 'alpha', 'secrets.get', { name: 'token' })
    await waitFor(() => win1.prompts().length === 1)
    const firstId = win1.prompts()[0]?.promptId

    // Main's did-start-navigation reloads by detaching then re-attaching the same WebContents.
    host.detach(win1.wc)
    host.attach(win1.wc)
    expect(await beforeReload).toMatchObject({ ok: false, error: { code: 'cancelled' } })

    const afterReload = invokeWidgetCall(win1.wc, 'alpha', 'secrets.get', { name: 'token' })
    await waitFor(() => win1.prompts().length === 2)
    expect(win1.prompts()).toHaveLength(2)
    const secondId = win1.prompts()[1]?.promptId
    expect(secondId).not.toBe(firstId)

    emitSecretAnswer(win1.wc, secondId ?? '', 'reloaded-secret')
    expect(await afterReload).toEqual({ ok: true, value: 'reloaded-secret' })
  })

  it('keeps a shared deduped prompt alive until all owning windows detach', async () => {
    const win1 = makeWindow()
    const win2 = makeWindow()
    host.attach(win1.wc)

    const call1 = invokeWidgetCall(win1.wc, 'alpha', 'secrets.get', { name: 'token' })
    await waitFor(() => win1.prompts().length === 1)
    const promptId = win1.prompts()[0]?.promptId ?? ''

    // win2 opens later and joins the same secret request; it must also receive the prompt.
    host.attach(win2.wc)
    const call2 = invokeWidgetCall(win2.wc, 'alpha', 'secrets.get', { name: 'token' })
    await waitFor(() => win2.prompts().length === 1)
    expect(win2.prompts().map((p) => p.promptId)).toEqual([promptId])

    // Detaching win1 leaves win2 as an owner, so the prompt stays open.
    host.detach(win1.wc)
    expect(win2.doneIds()).toEqual([])

    emitSecretAnswer(win2.wc, promptId, 'shared-secret')
    expect(await call1).toEqual({ ok: true, value: 'shared-secret' })
    expect(await call2).toEqual({ ok: true, value: 'shared-secret' })
    expect(win2.doneIds()).toEqual([promptId])
  })

  it('cancels only prompts owned by the detached window, leaving other windows prompts intact', async () => {
    const win1 = makeWindow()
    const win2 = makeWindow()
    host.attach(win1.wc)
    host.attach(win2.wc)

    const alphaCall = invokeWidgetCall(win1.wc, 'alpha', 'secrets.get', { name: 'token' })
    const betaCall = invokeWidgetCall(win2.wc, 'beta', 'secrets.get', { name: 'token' })
    await waitFor(() => win1.prompts().length === 2 && win2.prompts().length === 2)

    const alphaPrompt = win1.prompts().find((p) => p.widgetId === 'alpha')
    const betaPrompt = win2.prompts().find((p) => p.widgetId === 'beta')
    if (!alphaPrompt || !betaPrompt) throw new Error('expected both prompts')

    host.detach(win1.wc)
    expect(await alphaCall).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(win2.doneIds()).toEqual([alphaPrompt.promptId])

    // Beta's prompt owned by win2 is still active and answerable.
    emitSecretAnswer(win2.wc, betaPrompt.promptId, 'beta-secret')
    expect(await betaCall).toEqual({ ok: true, value: 'beta-secret' })
  })

  it('enforces cooldown after user dismissal, notifies other windows on answer, and rejects untrusted senders', async () => {
    const win1 = makeWindow()
    const win2 = makeWindow()
    host.attach(win1.wc)
    host.attach(win2.wc)

    // Dismissing triggers cooldown.
    const dismissed = invokeWidgetCall(win1.wc, 'alpha', 'secrets.get', { name: 'token' })
    await waitFor(() => win1.prompts().length === 1)
    const p1 = win1.prompts()[0]?.promptId ?? ''
    emitSecretAnswer(win1.wc, p1, null)
    expect(await dismissed).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(win2.doneIds()).toEqual([p1])

    // Immediate retry within cooldown is refused without sending another prompt.
    const duringCooldown = await invokeWidgetCall(win1.wc, 'alpha', 'secrets.get', {
      name: 'token'
    })
    expect(duringCooldown).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(win1.prompts()).toHaveLength(1)

    // Untrusted sender is rejected.
    trustedSender = () => false
    await expect(
      invokeWidgetCall(win1.wc, 'beta', 'secrets.get', { name: 'token' })
    ).rejects.toThrow('untrusted sender')
  })

  it('cancels pending prompts cleanly on close()', async () => {
    const win1 = makeWindow()
    host.attach(win1.wc)
    const pending = invokeWidgetCall(win1.wc, 'alpha', 'secrets.get', { name: 'token' })
    await waitFor(() => win1.prompts().length === 1)
    expect(win1.prompts()).toHaveLength(1)

    host.close()
    expect(await pending).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })
})

describe('WidgetHost runs.subscribe notifications and cache reset', () => {
  const sampleRun = (id: string, phase: 'ready' | 'done' = 'ready'): WidgetRun => ({
    id,
    title: `Run ${id}`,
    pending: false,
    mode: 'merge',
    paused: false,
    cancelled: false,
    finished: phase === 'done',
    items: [{ id: 'a', title: 'A', external: false, phase, pr: null }]
  })

  const runEvents = (win: FakeWindow): [string, WidgetRun[]][] =>
    win.sent
      .filter(([ch, , topic]) => ch === IPC.widgetEvent && topic === 'runs')
      .map(([, widgetId, , data]) => [widgetId as string, data as WidgetRun[]])

  it('pushes isolated runs snapshots only to prompt-permitted widgets and deduplicates', () => {
    makeWidget(home, 'gamma', [], 'prompt')
    host.registry.rescan()
    const win = makeWindow()
    host.attach(win.wc)

    runsByWidget.set('alpha', [sampleRun('r-alpha')])
    runsByWidget.set('beta', [sampleRun('r-beta')])
    runsByWidget.set('gamma', [sampleRun('r-gamma')])

    host.notifyRuns()
    expect(runEvents(win)).toEqual([
      ['alpha', [sampleRun('r-alpha')]],
      ['gamma', [sampleRun('r-gamma')]]
    ])

    // Identical snapshots are deduplicated.
    host.notifyRuns()
    expect(runEvents(win)).toHaveLength(2)

    // Updating alpha pushes only alpha.
    runsByWidget.set('alpha', [sampleRun('r-alpha', 'done')])
    host.notifyRuns()
    expect(runEvents(win)).toEqual([
      ['alpha', [sampleRun('r-alpha')]],
      ['gamma', [sampleRun('r-gamma')]],
      ['alpha', [sampleRun('r-alpha', 'done')]]
    ])
  })

  it('resets runs cache on widgetStarted, full detach, and close so reloaded widgets get fresh snapshots', () => {
    makeWidget(home, 'gamma', [], 'prompt')
    host.registry.rescan()
    const win = makeWindow()
    host.attach(win.wc)

    runsByWidget.set('alpha', [sampleRun('r1')])
    runsByWidget.set('gamma', [sampleRun('r2')])
    host.notifyRuns()
    expect(runEvents(win)).toHaveLength(2)

    // Reloading alpha resets only alpha's cache.
    emitWidgetStarted(win.wc, 'alpha')
    host.notifyRuns()
    expect(runEvents(win).slice(2)).toEqual([['alpha', [sampleRun('r1')]]])

    // Detaching the last window clears all cached runs snapshots.
    host.detach(win.wc)
    host.attach(win.wc)
    host.notifyRuns()
    expect(runEvents(win).slice(3)).toEqual([
      ['alpha', [sampleRun('r1')]],
      ['gamma', [sampleRun('r2')]]
    ])

    // close() also resets the cache.
    host.close()
    host.attach(win.wc)
    host.notifyRuns()
    expect(runEvents(win).slice(5)).toEqual([
      ['alpha', [sampleRun('r1')]],
      ['gamma', [sampleRun('r2')]]
    ])
  })
})

describe('WidgetHost reload and openDir IPCs', () => {
  it('rescans widgets on widgets:reload, notifies windows, and rejects untrusted senders', async () => {
    const win = makeWindow()
    host.attach(win.wc)

    makeWidget(home, 'fresh', [])
    const refreshed = await invokeChannel<WidgetInfo[]>(IPC.widgetsReload, win.wc)
    expect(refreshed.map((w) => w.id)).toEqual(['alpha', 'beta', 'fresh'])
    expect(win.sent.some(([ch]) => ch === IPC.widgetsChanged)).toBe(true)

    trustedSender = () => false
    await expect(invokeChannel<WidgetInfo[]>(IPC.widgetsReload, win.wc)).rejects.toThrow(
      'untrusted sender'
    )
  })

  it('creates missing widgets folder and opens home/widgets via shell.openPath on widgets:open-dir', async () => {
    const win = makeWindow()
    const widgetsDir = path.join(home, 'widgets')
    fs.rmSync(widgetsDir, { recursive: true, force: true })
    expect(fs.existsSync(widgetsDir)).toBe(false)

    await invokeChannel<undefined>(IPC.widgetsOpenDir, win.wc)
    expect(fs.existsSync(widgetsDir)).toBe(true)
    expect(fakeShell.openPath).toHaveBeenCalledWith(widgetsDir)

    fakeShell.openPath.mockResolvedValueOnce('No such file or directory')
    await expect(invokeChannel<undefined>(IPC.widgetsOpenDir, win.wc)).rejects.toThrow(
      'No such file or directory'
    )

    trustedSender = () => false
    await expect(invokeChannel<undefined>(IPC.widgetsOpenDir, win.wc)).rejects.toThrow(
      'untrusted sender'
    )
  })
})
