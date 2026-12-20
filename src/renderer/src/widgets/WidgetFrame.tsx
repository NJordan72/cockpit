import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { WIDGET_SCHEME, type WidgetManifest } from '@shared/widgets'
import { WIDGET_HELLO_TIMEOUT_MS, widgetDiagnostic, type WidgetHealth } from './diagnostics'
import { registerFrame, setFrameVisible, type FrameHandle } from './host'

export interface WidgetFrameProps {
  id: string
  manifest: WidgetManifest
  visible: boolean
  /** sizing "content": the widget's document height, clamped. */
  onSize: (height: number) => void
  /** Optional host reload callback, invoked alongside internal iframe remount. */
  onReload?: () => void
  /** Grace period after iframe load before flagging a missing `hello` handshake. */
  helloTimeoutMs?: number
}

const MIN_CONTENT_HEIGHT = 24
const MAX_CONTENT_HEIGHT = 2000

/**
 * One widget, sandboxed: scripts only, no allow-same-origin, so it gets an
 * opaque origin and can't reach the chrome's DOM or storage. Its parent
 * remounts it (by key) to reload it. It fills its parent, which the frame
 * places over the widget's panel.
 */
export function WidgetFrame({
  id,
  manifest,
  visible,
  onSize,
  onReload,
  helloTimeoutMs = WIDGET_HELLO_TIMEOUT_MS
}: WidgetFrameProps): React.JSX.Element {
  const ref = useRef<HTMLIFrameElement>(null)
  const handleRef = useRef<FrameHandle | null>(null)
  const initial = useRef({ manifest, visible, onSize })
  const healthRef = useRef<WidgetHealth>('loading')
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [health, setHealth] = useState<WidgetHealth>('loading')
  const [dismissed, setDismissed] = useState(false)

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const scheduleTimeout = useCallback(
    (ms: number) => {
      clearTimer()
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (healthRef.current !== 'ready') {
          healthRef.current = 'timeout'
          setHealth('timeout')
        }
      }, ms)
    },
    [clearTimer]
  )

  // Register before the widget's script can say hello.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    healthRef.current = 'loading'
    const handle: FrameHandle = {
      el,
      manifest: initial.current.manifest,
      visible: initial.current.visible,
      onSize: (h) => {
        initial.current.onSize(
          Math.min(MAX_CONTENT_HEIGHT, Math.max(MIN_CONTENT_HEIGHT, Math.ceil(h)))
        )
      },
      onHello: () => {
        clearTimer()
        healthRef.current = 'ready'
        setHealth('ready')
        setDismissed(false)
      }
    }
    handleRef.current = handle
    const unregister = registerFrame(id, handle)
    // Fallback in case the iframe never emits load or error.
    scheduleTimeout(helloTimeoutMs * 2)
    return () => {
      clearTimer()
      unregister()
      handleRef.current = null
    }
  }, [id, attempt, helloTimeoutMs, clearTimer, scheduleTimeout])

  useEffect(() => {
    initial.current.manifest = manifest
    initial.current.visible = visible
    initial.current.onSize = onSize
  }, [manifest, visible, onSize])

  useEffect(() => {
    const handle = handleRef.current
    if (!handle) return
    handle.manifest = manifest
    setFrameVisible(handle, visible)
  }, [manifest, visible])

  const handleLoad = (): void => {
    if (healthRef.current === 'ready') return
    scheduleTimeout(helloTimeoutMs)
  }

  const handleError = (): void => {
    if (healthRef.current === 'ready') return
    clearTimer()
    healthRef.current = 'error'
    setHealth('error')
  }

  const handleReload = (): void => {
    clearTimer()
    healthRef.current = 'loading'
    setHealth('loading')
    setDismissed(false)
    setAttempt((n) => n + 1)
    onReload?.()
  }

  const diagnostic = dismissed ? null : widgetDiagnostic(health, manifest, helloTimeoutMs)

  return (
    <div
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
        width: '100%'
      }}
    >
      <iframe
        key={attempt}
        ref={ref}
        className="widget-frame"
        title={manifest.name}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        src={`${WIDGET_SCHEME}://${id}/${manifest.entry}`}
        onLoad={handleLoad}
        onError={handleError}
      />
      {diagnostic && (
        <div
          role="alert"
          data-widget-diagnostic={health}
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 2,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            gap: 6,
            padding: '10px 12px',
            overflowY: 'auto',
            background: 'color-mix(in srgb, var(--bg) 94%, var(--bg-raised))',
            color: 'var(--fg)',
            fontSize: 12
          }}
        >
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              padding: '10px 12px',
              borderRadius: 'var(--radius)',
              background: 'var(--bg-raised)',
              border: '1px solid var(--border)'
            }}
          >
            <strong style={{ color: 'var(--danger)', fontWeight: 600 }}>{diagnostic.title}</strong>
            <p style={{ margin: 0, color: 'var(--fg)', lineHeight: 1.4 }}>{diagnostic.detail}</p>
            <p style={{ margin: 0, color: 'var(--muted)', fontSize: 11, lineHeight: 1.4 }}>
              {diagnostic.hint}
            </p>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 }}>
              <button
                type="button"
                onClick={handleReload}
                style={{
                  padding: '3px 8px',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius)',
                  background: 'var(--bg)',
                  color: 'var(--fg)',
                  fontSize: 11,
                  cursor: 'pointer'
                }}
              >
                ↻ Reload
              </button>
              <button
                type="button"
                onClick={() => setDismissed(true)}
                style={{
                  padding: '3px 8px',
                  border: '1px solid transparent',
                  borderRadius: 'var(--radius)',
                  background: 'transparent',
                  color: 'var(--muted)',
                  fontSize: 11,
                  cursor: 'pointer'
                }}
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
