import { describe, expect, it } from 'bun:test'
import { createCopyOnSelect, type DocumentLike, type EventTargetLike } from './copyOnSelect'

class FakeTarget implements EventTargetLike {
  readonly listeners = new Map<string, Set<(e: unknown) => void>>()

  addEventListener(type: string, listener: (e: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (e: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: string, event: unknown = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }

  totalListeners(): number {
    let n = 0
    for (const set of this.listeners.values()) n += set.size
    return n
  }
}

class FakeDoc extends FakeTarget implements DocumentLike {
  hidden = false
}

function setup(opts?: { enabled?: boolean; selection?: string }) {
  const host = new FakeTarget()
  const win = new FakeTarget()
  const doc = new FakeDoc()
  let enabled = opts?.enabled ?? true
  let selection = opts?.selection ?? 'hello world'
  const copied: string[] = []
  const queue = new Map<number, () => void>()
  let nextId = 1

  const ctrl = createCopyOnSelect({
    host,
    win,
    doc,
    isEnabled: () => enabled,
    hasSelection: () => selection.length > 0,
    getSelection: () => selection,
    writeClipboard: (text) => copied.push(text),
    schedule: (fn) => {
      const id = nextId++
      queue.set(id, fn)
      return id as unknown as ReturnType<typeof setTimeout>
    },
    cancelSchedule: (id) => {
      queue.delete(id as unknown as number)
    }
  })

  const flush = (): void => {
    for (const [id, fn] of [...queue]) {
      queue.delete(id)
      fn()
    }
  }

  return {
    host,
    win,
    doc,
    copied,
    ctrl,
    flush,
    setEnabled: (v: boolean) => {
      enabled = v
    },
    setSelection: (s: string) => {
      selection = s
    }
  }
}

describe('createCopyOnSelect', () => {
  it('copies once when pointerup and mouseup both fire for a drag', () => {
    const s = setup()
    s.host.emit('mousedown', { button: 0 })
    expect(s.win.totalListeners()).toBeGreaterThan(0)
    s.win.emit('pointerup')
    s.win.emit('mouseup')
    expect(s.win.totalListeners()).toBe(0)
    s.flush()
    expect(s.copied).toEqual(['hello world'])
  })

  it('recovers and copies when a drag ends over a webview or iframe that blurs the window', () => {
    const s = setup({ selection: 'dragged text' })
    s.host.emit('mousedown', { button: 0 })
    s.win.emit('blur')
    expect(s.win.totalListeners()).toBe(0)
    s.flush()
    expect(s.copied).toEqual(['dragged text'])
  })

  it('recovers when a drag ends over a webview/iframe without blur and pointer returns released', () => {
    const s = setup({ selection: 'across iframe' })
    s.host.emit('mousedown', { button: 0 })
    // Still dragging while primary button is held.
    s.win.emit('pointermove', { buttons: 1 })
    expect(s.win.totalListeners()).toBeGreaterThan(0)
    // Primary button no longer held: drag already ended over iframe/webview.
    s.win.emit('pointermove', { buttons: 0 })
    expect(s.win.totalListeners()).toBe(0)
    s.flush()
    expect(s.copied).toEqual(['across iframe'])
  })

  it('handles pointercancel cleanly without leaving listeners stuck', () => {
    const s = setup({ selection: 'cancelled drag' })
    s.host.emit('mousedown', { button: 0 })
    s.win.emit('pointercancel')
    expect(s.win.totalListeners()).toBe(0)
    s.flush()
    expect(s.copied).toEqual(['cancelled drag'])
  })

  it('ignores non-primary mouse buttons and empty selections or disabled setting', () => {
    const s = setup()
    s.host.emit('mousedown', { button: 2 })
    expect(s.win.totalListeners()).toBe(0)

    s.setSelection('')
    s.host.emit('mousedown', { button: 0 })
    s.win.emit('mouseup')
    s.flush()
    expect(s.copied).toEqual([])

    s.setSelection('present')
    s.setEnabled(false)
    s.host.emit('mousedown', { button: 0 })
    s.win.emit('mouseup')
    s.flush()
    expect(s.copied).toEqual([])
  })

  it('aborts pending drag without copying when document hides, and cleans up on dispose', () => {
    const s = setup({ selection: 'text' })
    s.host.emit('mousedown', { button: 0 })
    s.doc.hidden = true
    s.doc.emit('visibilitychange')
    expect(s.win.totalListeners()).toBe(0)
    s.flush()
    expect(s.copied).toEqual([])

    s.doc.hidden = false
    s.host.emit('mousedown', { button: 0 })
    s.win.emit('pointerup')
    s.ctrl.dispose()
    expect(s.host.totalListeners()).toBe(0)
    expect(s.win.totalListeners()).toBe(0)
    s.flush()
    expect(s.copied).toEqual([])
  })
})
