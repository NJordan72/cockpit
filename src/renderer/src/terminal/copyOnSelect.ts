// Resilient copy-on-select listener for xterm panes.
// Copies once when a left-button drag finishes, and cleans up even when the
// drag ends over an embedded <webview>, widget <iframe>, or outside the window.

export interface EventTargetLike {
  addEventListener(type: string, listener: (e: unknown) => void): void
  removeEventListener(type: string, listener: (e: unknown) => void): void
}

export interface DocumentLike extends EventTargetLike {
  readonly hidden: boolean
}

export interface CopyOnSelectOptions {
  host: EventTargetLike
  win: EventTargetLike
  doc: DocumentLike
  isEnabled: () => boolean
  hasSelection: () => boolean
  getSelection: () => string
  writeClipboard: (text: string) => void
  schedule?: (fn: () => void) => ReturnType<typeof setTimeout>
  cancelSchedule?: (id: ReturnType<typeof setTimeout>) => void
}

export interface CopyOnSelectController {
  dispose(): void
}

export function createCopyOnSelect({
  host,
  win,
  doc,
  isEnabled,
  hasSelection,
  getSelection,
  writeClipboard,
  schedule = (fn) => setTimeout(fn, 0),
  cancelSchedule = (id) => clearTimeout(id)
}: CopyOnSelectOptions): CopyOnSelectController {
  let disposed = false
  let selecting = false
  let copyTimer: ReturnType<typeof setTimeout> | null = null

  const clearTimer = (): void => {
    if (copyTimer !== null) {
      cancelSchedule(copyTimer)
      copyTimer = null
    }
  }

  const detachEndListeners = (): void => {
    win.removeEventListener('pointerup', onRelease)
    win.removeEventListener('mouseup', onRelease)
    win.removeEventListener('pointercancel', onRelease)
    win.removeEventListener('blur', onRelease)
    win.removeEventListener('pointermove', onPointerMove)
    doc.removeEventListener('visibilitychange', onVisibility)
  }

  const finish = (shouldCopy: boolean): void => {
    if (!selecting) return
    selecting = false
    detachEndListeners()
    clearTimer()
    if (!shouldCopy || disposed) return
    // xterm updates its selection in its own mouseup handler; read it right after.
    copyTimer = schedule(() => {
      copyTimer = null
      if (!disposed && isEnabled() && hasSelection()) {
        writeClipboard(getSelection())
      }
    })
  }

  const onRelease = (): void => {
    finish(true)
  }

  // If a drag ended over a <webview> or sandboxed <iframe> that swallowed
  // pointerup/mouseup without blurring the window, the next pointermove back
  // over the window observes primary button released (buttons & 1 === 0).
  const onPointerMove = (ev: unknown): void => {
    const buttons =
      typeof ev === 'object' && ev !== null && 'buttons' in ev ? ev.buttons : undefined
    if (typeof buttons === 'number' && (buttons & 1) === 0) {
      finish(true)
    }
  }

  const onVisibility = (): void => {
    if (doc.hidden) finish(false)
  }

  const onSelectStart = (ev: unknown): void => {
    const button = typeof ev === 'object' && ev !== null && 'button' in ev ? ev.button : undefined
    if (button !== 0 || disposed) return
    clearTimer()
    if (!selecting) {
      selecting = true
      win.addEventListener('pointerup', onRelease)
      win.addEventListener('mouseup', onRelease)
      win.addEventListener('pointercancel', onRelease)
      win.addEventListener('blur', onRelease)
      win.addEventListener('pointermove', onPointerMove)
      doc.addEventListener('visibilitychange', onVisibility)
    }
  }

  host.addEventListener('mousedown', onSelectStart)

  return {
    dispose(): void {
      disposed = true
      selecting = false
      clearTimer()
      host.removeEventListener('mousedown', onSelectStart)
      detachEndListeners()
    }
  }
}
