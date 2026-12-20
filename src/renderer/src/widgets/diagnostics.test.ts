import { describe, expect, it } from 'bun:test'
import type { WidgetInfo } from '@shared/widgets'
import { reloadBrokenWidgets, WIDGET_HELLO_TIMEOUT_MS, widgetDiagnostic } from './diagnostics'

const manifest = { id: 'demo', name: 'Demo Widget', entry: 'index.html' }

const sampleInfo: WidgetInfo = {
  id: 'demo',
  dir: '~/.cockpit/widgets/demo',
  revision: 2,
  manifest: null,
  error: 'manifest.json: invalid JSON'
}

describe('widgetDiagnostic', () => {
  it('returns null while loading or once ready', () => {
    expect(widgetDiagnostic('loading', manifest)).toBeNull()
    expect(widgetDiagnostic('ready', manifest)).toBeNull()
  })

  it('describes silent startup timeouts with entry file and timeout duration', () => {
    const diag = widgetDiagnostic('timeout', manifest, WIDGET_HELLO_TIMEOUT_MS)
    expect(diag).not.toBeNull()
    expect(diag?.title).toBe('Widget did not respond')
    expect(diag?.detail).toContain('Demo Widget')
    expect(diag?.detail).toContain('index.html')
    expect(diag?.detail).toContain('5s')
    expect(diag?.hint).toContain('/cockpit-widget.js')
  })

  it('describes iframe load errors clearly', () => {
    const diag = widgetDiagnostic('error', manifest)
    expect(diag).not.toBeNull()
    expect(diag?.title).toBe('Widget failed to load')
    expect(diag?.detail).toContain('index.html')
  })
})

describe('reloadBrokenWidgets', () => {
  it('delegates to onReloadWidgets when provided', async () => {
    let called = 0
    let listCalled = 0
    const res = await reloadBrokenWidgets(
      {
        list: () => {
          listCalled++
          return Promise.resolve([sampleInfo])
        }
      },
      () => {
        called++
      }
    )
    expect(called).toBe(1)
    expect(listCalled).toBe(0)
    expect(res).toBeNull()
  })

  it('uses api.reload() directly when it returns the refreshed WidgetInfo list', async () => {
    let listCalled = 0
    const res = await reloadBrokenWidgets({
      reload: () => Promise.resolve([sampleInfo]),
      list: () => {
        listCalled++
        return Promise.resolve([])
      }
    })
    expect(res).toEqual([sampleInfo])
    expect(listCalled).toBe(0)
  })

  it('falls back to api.list() when api.reload() returns void or is unavailable', async () => {
    let reloadCalled = 0
    const res1 = await reloadBrokenWidgets({
      reload: () => {
        reloadCalled++
      },
      list: () => Promise.resolve([sampleInfo])
    })
    expect(reloadCalled).toBe(1)
    expect(res1).toEqual([sampleInfo])

    const res2 = await reloadBrokenWidgets({
      list: () => Promise.resolve([sampleInfo])
    })
    expect(res2).toEqual([sampleInfo])
  })

  it('returns null instead of rejecting when reload or list throws', async () => {
    const res = await reloadBrokenWidgets({
      reload: () => Promise.reject(new Error('ipc down')),
      list: () => Promise.resolve([])
    })
    expect(res).toBeNull()
  })
})
