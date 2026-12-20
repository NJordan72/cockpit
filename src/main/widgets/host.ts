// Main-process side of widgets: serves widget files over
// cockpit-widget://, answers widget API calls from the chrome, asks the user
// for secrets, keeps the labels widgets put on sessions, and pushes storage
// and session changes to the chrome, which forwards them into the right
// iframe.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  ipcMain,
  protocol,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents
} from 'electron'
import sdkSource from 'virtual:cockpit-widget-sdk'
import { IPC } from '@shared/ipc'
import type { Theme } from '@shared/theme'
import { themeVars } from '@shared/theme'
import {
  SDK_PATH,
  WIDGET_SCHEME,
  type SecretPrompt,
  type SessionInfo,
  type WidgetEventTopic,
  type WidgetEvents
} from '@shared/widgets'
import { openableUrl, WidgetBroker, type WidgetRunDeps } from './broker'
import { SessionLabels } from './labels'
import { sessionsAllow } from './manifest'
import { WidgetRegistry, type LoadedWidget } from './registry'
import { SecretStore } from './secrets'
import { contentType, injectIntoHtml, injection, resolveWidgetFile, widgetHeaders } from './serve'
import { WidgetStorage } from './storage'

const PROMPT_COOLDOWN_MS = 10_000

export interface WidgetHostOptions {
  home: string
  theme: () => Theme
  sessions: () => SessionInfo[]
  startSession: (prompt: string) => boolean
  startTask: (draft: { branch: string; prompt: string }) => boolean
  sendPrompt: (paneId: string, prompt: string) => boolean
  runs: WidgetRunDeps
  /** A label on a session changed; the chrome's session list carries them. */
  labelsChanged: () => void
  /** Only accept IPC from the chrome's own top-level frame. */
  trusted: (e: IpcMainEvent | IpcMainInvokeEvent) => boolean
  /** Widgets were installed, removed, or edited. */
  changed?: () => void
}

interface PendingPrompt {
  prompt: SecretPrompt
  key: string
  /** Windows with a live call waiting on this prompt. */
  owners: Set<WebContents>
  /** Windows that received IPC.secretPrompt for this prompt. */
  sentTo: Set<WebContents>
  resolve: (v: string | null) => void
  promise: Promise<string | null>
}

export class WidgetHost {
  readonly registry: WidgetRegistry
  readonly labels = new SessionLabels()
  private readonly storage: WidgetStorage
  private readonly secrets: SecretStore
  private readonly broker: WidgetBroker<WebContents>
  /**
   * The windows' chromes. Each widget runs in one of them; events go to all,
   * and a chrome passes on only those for widgets it shows.
   */
  private targets = new Set<WebContents>()
  private guarded = new WeakSet<WebContents>()
  private prompts = new Map<string, PendingPrompt>()
  private openPrompts = new Map<string, PendingPrompt>()
  /** When the user last dismissed a prompt from each widget. */
  private dismissedAt = new Map<string, number>()
  private lastSessions = ''

  constructor(private readonly opts: WidgetHostOptions) {
    this.registry = new WidgetRegistry(path.join(opts.home, 'widgets'), (list) => {
      this.send(IPC.widgetsChanged, list)
      // A widget that's gone, broken, or no longer allowed to label takes its labels with it.
      const labelers = list.filter((w) =>
        sessionsAllow(w.manifest?.permissions.sessions ?? null, 'label')
      )
      if (this.labels.retainWidgets(new Set(labelers.map((w) => w.id)))) opts.labelsChanged()
      opts.changed?.()
    })
    this.storage = new WidgetStorage(path.join(opts.home, 'data'), (id, key, value) => {
      if (this.registry.get(id)?.parsed?.manifest.permissions.storage) {
        this.sendEvent(id, 'storage', { key, value })
      }
    })
    this.secrets = new SecretStore(path.join(opts.home, 'secrets'))
    this.broker = new WidgetBroker<WebContents>({
      widget: (id) => this.registry.get(id),
      widgets: () => this.registry.loaded(),
      emitEvent: (id, topic, data) => this.sendEvent(id, topic, data),
      storage: this.storage,
      secrets: this.secrets,
      promptSecret: (w, name, owner) => this.promptSecret(w, name, owner),
      sessions: opts.sessions,
      startSession: opts.startSession,
      startTask: opts.startTask,
      sendPrompt: opts.sendPrompt,
      setLabel: (widgetId, paneId, label) => {
        if (this.labels.set(paneId, widgetId, label)) opts.labelsChanged()
      },
      openExternal: (url) => shell.openExternal(url),
      runs: opts.runs
    })
  }

  /** Call once the app is ready. */
  start(): void {
    protocol.handle(WIDGET_SCHEME, (req) => this.serve(req))
    this.registry.start()
    this.storage.watch()
    this.registerIpc()
  }

  close(): void {
    for (const pending of [...this.prompts.values()]) {
      this.finishPrompt(pending, null)
    }
    this.targets.clear()
    this.lastSessions = ''
    this.broker.resetRunsCache()
    this.registry.close()
    this.storage.close()
  }

  /** Add a window's chrome to the ones that show widgets, and guard its widget frames. */
  attach(wc: WebContents): void {
    this.targets.add(wc)
    // A reload attaches again; the guards are already in place.
    if (this.guarded.has(wc)) return
    this.guarded.add(wc)
    // A widget can navigate its own frame, and a URL can carry data out. The
    // chrome only ever frames widgets, so cancel every other frame load.
    // (will-frame-navigate would be the natural hook, but Electron 44 doesn't
    // emit it for these out-of-process frames.) Non-network targets need no
    // rule: Chromium doesn't commit a widget's data: navigation, the sandbox
    // refuses external protocols like mailto:, and another widget's page would
    // still run with this frame's identity and permissions.
    wc.session.webRequest.onBeforeRequest(
      { urls: ['<all_urls>'], types: ['subFrame'] },
      (details, callback) => {
        callback({ cancel: !details.url.startsWith(`${WIDGET_SCHEME}://`) })
      }
    )
    // A widget with keyboard focus would swallow the app's shortcuts. Pass
    // Cmd chords on to the chrome, which runs them if they're bound.
    wc.on('before-input-event', (_e, input) => {
      if (input.type !== 'keyDown' || !input.meta) return
      if (!wc.focusedFrame?.parent) return
      wc.send(IPC.appKey, {
        code: input.code,
        metaKey: input.meta,
        ctrlKey: input.control,
        altKey: input.alt,
        shiftKey: input.shift
      })
    })
    // CSP doesn't cover WebRTC; keep it from talking to arbitrary hosts.
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  }

  /**
   * A window's chrome went away or reloaded. Prompts owned solely by this
   * window are cancelled and cleaned up even when other windows remain open.
   * A reload attaches again.
   */
  detach(wc: WebContents): void {
    if (!this.targets.delete(wc)) return
    for (const pending of [...this.prompts.values()]) {
      pending.owners.delete(wc)
      pending.sentTo.delete(wc)
      if (pending.owners.size === 0 || this.targets.size === 0) {
        this.finishPrompt(pending, null)
      }
    }
    if (this.targets.size === 0) {
      this.lastSessions = ''
      this.broker.resetRunsCache()
    }
  }

  /** Push updated runs snapshots to widgets permitted to observe their own runs. */
  notifyRuns(): void {
    this.broker.notifyRuns()
  }

  /** Recompute sessions and push them to widgets that may read them, if changed. */
  sessionsChanged(): void {
    const list = this.opts.sessions()
    // A pane that closed takes its labels with it.
    this.labels.retainPanes(new Set(list.map((s) => s.id)))
    const json = JSON.stringify(list)
    if (json === this.lastSessions) return
    this.lastSessions = json
    for (const info of this.registry.list()) {
      if (info.manifest?.permissions.sessions) this.sendEvent(info.id, 'sessions', list)
    }
  }

  private registerIpc(): void {
    const { trusted } = this.opts
    ipcMain.handle(IPC.widgetsList, (e) => {
      if (!trusted(e)) throw new Error('untrusted sender')
      return this.registry.list()
    })
    ipcMain.handle(IPC.widgetsReload, (e) => {
      if (!trusted(e)) throw new Error('untrusted sender')
      this.registry.rescan(true)
      return this.registry.list()
    })
    ipcMain.handle(IPC.widgetsOpenDir, async (e) => {
      if (!trusted(e)) throw new Error('untrusted sender')
      await fs.mkdir(this.registry.dir, { recursive: true })
      const err = await shell.openPath(this.registry.dir)
      if (err) {
        console.warn(`could not open ${this.registry.dir}: ${err}`)
        throw new Error(err)
      }
    })
    ipcMain.handle(IPC.widgetCall, (e, widgetId: unknown, method: unknown, params: unknown) => {
      if (!trusted(e)) throw new Error('untrusted sender')
      if (typeof widgetId !== 'string') throw new Error('widget id must be a string')
      return this.broker.call(widgetId, method, params, e.sender)
    })
    ipcMain.on(IPC.secretAnswer, (e, promptId: unknown, value: unknown) => {
      if (!trusted(e) || typeof promptId !== 'string') return
      const pending = this.prompts.get(promptId)
      if (!pending) return
      const answer = typeof value === 'string' && value !== '' ? value : null
      if (answer === null) this.dismissedAt.set(pending.prompt.widgetId, Date.now())
      // Every window was told about the prompt; the others drop it now.
      this.finishPrompt(pending, answer)
    })
    // A widget's page loaded: the first time, or after a reload, a change to
    // its files, or a move to another window. Hiding it doesn't unload it.
    ipcMain.on(IPC.widgetStarted, (e, widgetId: unknown) => {
      if (!trusted(e) || typeof widgetId !== 'string') return
      this.broker.resetRunsCache(widgetId)
      if (this.labels.dropWidget(widgetId)) this.opts.labelsChanged()
    })
    ipcMain.on(IPC.widgetLabelOpen, (e, paneId: unknown, widgetId: unknown) => {
      if (!trusted(e) || typeof paneId !== 'string' || typeof widgetId !== 'string') return
      const url = this.labels.get(paneId, widgetId)?.url
      const parsed = this.registry.get(widgetId)?.parsed
      if (!url || !parsed) return
      // Checked again: the widget's manifest may have changed since it set the label.
      let allowed: string
      try {
        allowed = openableUrl(url, parsed)
      } catch {
        return
      }
      shell.openExternal(allowed).catch((err: unknown) => {
        console.warn(`could not open ${allowed}:`, err)
      })
    })
  }

  private finishPrompt(pending: PendingPrompt, value: string | null): void {
    const { promptId } = pending.prompt
    this.prompts.delete(promptId)
    if (this.openPrompts.get(pending.key) === pending) {
      this.openPrompts.delete(pending.key)
    }
    pending.resolve(value)
    for (const wc of pending.sentTo) {
      if (this.targets.has(wc) && !wc.isDestroyed()) wc.send(IPC.secretDone, promptId)
    }
    pending.sentTo.clear()
    pending.owners.clear()
  }

  private promptSecret(
    widget: LoadedWidget,
    name: string,
    owner?: WebContents
  ): Promise<string | null> {
    const manifest = widget.parsed?.manifest
    if (!manifest) return Promise.resolve(null)
    if (owner ? !this.targets.has(owner) || owner.isDestroyed() : this.targets.size === 0) {
      return Promise.resolve(null)
    }
    // A widget that asks again right after the user said no is refused for a
    // while, so a widget asking in a loop can't keep the window covered.
    if (Date.now() - (this.dismissedAt.get(manifest.id) ?? 0) < PROMPT_COOLDOWN_MS) {
      return Promise.resolve(null)
    }
    // Several calls waiting for the same secret share one prompt.
    const key = `${manifest.id}/${name}`
    const open = this.openPrompts.get(key)
    if (open) {
      if (owner) {
        open.owners.add(owner)
        if (!open.sentTo.has(owner) && !owner.isDestroyed()) {
          open.sentTo.add(owner)
          owner.send(IPC.secretPrompt, open.prompt)
        }
      }
      return open.promise
    }
    const owners = new Set<WebContents>(
      owner ? [owner] : [...this.targets].filter((wc) => !wc.isDestroyed())
    )
    if (owners.size === 0) return Promise.resolve(null)
    const prompt: SecretPrompt = {
      promptId: randomUUID(),
      widgetId: manifest.id,
      widgetName: manifest.name,
      name
    }
    const sentTo = new Set<WebContents>()
    let resolvePrompt: (v: string | null) => void = () => undefined
    const promise = new Promise<string | null>((resolve) => {
      resolvePrompt = resolve
    }).finally(() => {
      if (this.openPrompts.get(key)?.prompt.promptId === prompt.promptId) {
        this.openPrompts.delete(key)
      }
    })
    const pending: PendingPrompt = {
      prompt,
      key,
      owners,
      sentTo,
      resolve: resolvePrompt,
      promise
    }
    this.prompts.set(prompt.promptId, pending)
    this.openPrompts.set(key, pending)
    // The window showing the widget asks; the others keep it in case the
    // widget moves to them.
    for (const wc of this.targets) {
      if (wc.isDestroyed()) continue
      sentTo.add(wc)
      wc.send(IPC.secretPrompt, prompt)
    }
    return promise
  }

  private async serve(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const id = url.hostname
    const headers = widgetHeaders(id)
    const text = (status: number, body: string): Response =>
      new Response(body, { status, headers: { ...headers, 'content-type': 'text/plain' } })

    if (req.method !== 'GET' && req.method !== 'HEAD') return text(405, 'method not allowed')
    const widget = this.registry.get(id)
    if (!widget?.parsed || !widget.root) return text(404, `no widget "${id}" is loaded`)
    if (url.pathname === SDK_PATH) {
      return new Response(sdkSource, {
        headers: { ...headers, 'content-type': 'text/javascript; charset=utf-8' }
      })
    }

    const pathname = url.pathname === '/' ? `/${widget.parsed.manifest.entry}` : url.pathname
    const file = resolveWidgetFile(widget.root, pathname)
    if (!file) return text(404, 'not found')
    let body: Buffer
    try {
      // A symlink inside the folder must not lead out of it.
      if (!(await fs.realpath(file)).startsWith(widget.root + path.sep)) throw new Error('outside')
      body = await fs.readFile(file)
    } catch {
      return text(404, `not found: ${pathname}`)
    }
    const type = contentType(file)
    if (type.startsWith('text/html')) {
      const snippet = injection(themeVars(this.opts.theme()))
      body = Buffer.from(injectIntoHtml(body.toString('utf8'), snippet))
    }
    return new Response(new Uint8Array(body), { headers: { ...headers, 'content-type': type } })
  }

  private send(channel: string, ...args: unknown[]): void {
    for (const wc of this.targets) if (!wc.isDestroyed()) wc.send(channel, ...args)
  }

  private sendEvent<T extends WidgetEventTopic>(id: string, topic: T, data: WidgetEvents[T]): void {
    this.send(IPC.widgetEvent, id, topic, data)
  }
}
