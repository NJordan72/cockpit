import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'bun:test'
import type { WidgetRun } from '@shared/runs'

interface FakeCockpit {
  runs: {
    subscribe: (cb: (runs: WidgetRun[]) => void) => () => void
  }
  sessions: {
    subscribe: (cb: (sessions: unknown[]) => void) => () => void
  }
}

function loadSdk(): {
  cockpit: FakeCockpit
  host: { postMessage: (msg: unknown, target: string) => void }
  posted: unknown[]
  dispatchMessage: (data: unknown, fromHost?: boolean) => void
} {
  const srcPath = path.resolve(import.meta.dir, 'cockpit-widget.ts')
  const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'browser' })
  const code = transpiler
    .transformSync(fs.readFileSync(srcPath, 'utf8'))
    .replace(/^export \{\};?\s*$/m, '')

  const posted: unknown[] = []
  const listeners: ((e: { source: unknown; data: unknown }) => void)[] = []
  const host = {
    postMessage: (msg: unknown) => {
      posted.push(msg)
    }
  }
  const win: Record<string, unknown> = {
    parent: host,
    addEventListener: (type: string, fn: (e: { source: unknown; data: unknown }) => void) => {
      if (type === 'message') listeners.push(fn)
    },
    setTimeout,
    clearTimeout
  }
  const doc = {
    documentElement: {
      style: { setProperty: () => undefined },
      getBoundingClientRect: () => ({ height: 100 })
    }
  }
  const context = vm.createContext({
    window: win,
    document: doc,
    console,
    Headers,
    URLSearchParams,
    ResizeObserver: class {
      observe(): void {
        // noop
      }
    }
  })
  vm.runInContext(code, context)

  return {
    cockpit: win.cockpit as FakeCockpit,
    host,
    posted,
    dispatchMessage: (data: unknown, fromHost = true) => {
      const source = fromHost ? host : {}
      for (const fn of listeners) fn({ source, data })
    }
  }
}

describe('cockpit-widget SDK runs.subscribe', () => {
  it('delivers host-pushed runs events, unsubscribes cleanly, and ignores non-host messages', () => {
    const sdk = loadSdk()
    expect(sdk.posted).toEqual([{ cockpit: 1, type: 'hello' }])

    const seen: WidgetRun[][] = []
    const unsub = sdk.cockpit.runs.subscribe((runs) => seen.push(runs))

    const run: WidgetRun = {
      id: 'r1',
      title: 'Epic 1',
      pending: false,
      mode: 'merge',
      paused: false,
      cancelled: false,
      finished: false,
      items: [{ id: 'a', title: 'A', external: false, phase: 'working', pr: null }]
    }

    // Message from another frame (not host) is ignored.
    sdk.dispatchMessage({ cockpit: 1, type: 'event', topic: 'runs', data: [run] }, false)
    expect(seen).toEqual([])

    // Message from host reaches subscriber.
    sdk.dispatchMessage({ cockpit: 1, type: 'event', topic: 'runs', data: [run] }, true)
    expect(seen).toEqual([[run]])

    // Unsubscribing stops further deliveries.
    unsub()
    sdk.dispatchMessage({ cockpit: 1, type: 'event', topic: 'runs', data: [] }, true)
    expect(seen).toEqual([[run]])
  })

  it('throws TypeError when subscribe is called without a function', () => {
    const sdk = loadSdk()
    let caught: unknown
    try {
      sdk.cockpit.runs.subscribe('not-a-fn' as unknown as (runs: WidgetRun[]) => void)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeDefined()
    expect((caught as { name?: string }).name).toBe('TypeError')
    expect((caught as { message?: string }).message).toBe('subscribe needs a callback')
  })
})
