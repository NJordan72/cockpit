import { useCallback, useEffect, useState } from 'react'
import type { WidgetInfo } from '@shared/widgets'
import { summarizeWidgetPermissions, type PermissionTone } from './settingsModel'

export interface WidgetsTabProps {
  onReloadWidgets?: () => void
  onReloadWidget?: (widgetId: string) => void
}

const WIDGETS_DIR_HINT = '~/.cockpit/widgets'

const EXAMPLE_MANIFEST = `{
  "id": "my-widget",
  "name": "My Widget",
  "version": "1.0.0",
  "description": "Custom sidebar widget",
  "entry": "index.html",
  "sizing": "fill",
  "permissions": {
    "network": ["api.example.com"],
    "storage": true,
    "sessions": "read"
  }
}`

function badgeStyle(tone: PermissionTone): React.CSSProperties {
  if (tone === 'warn') {
    return {
      border: '1px solid color-mix(in srgb, var(--yellow) 55%, var(--border))',
      background: 'color-mix(in srgb, var(--yellow) 12%, var(--bg-raised))',
      color: 'var(--fg)'
    }
  }
  if (tone === 'accent') {
    return {
      border: '1px solid color-mix(in srgb, var(--accent) 55%, var(--border))',
      background: 'color-mix(in srgb, var(--accent) 12%, var(--bg-raised))',
      color: 'var(--fg)'
    }
  }
  return {
    border: '1px solid var(--border)',
    background: 'var(--bg-raised)',
    color: 'var(--muted)'
  }
}

/**
 * Widgets manager tab: lists all discovered widgets from ~/.cockpit/widgets/,
 * surfaces manifest validation errors in full, summarizes declared permissions,
 * and provides Reload and Open Widgets Folder actions.
 */
export function WidgetsTab({
  onReloadWidgets,
  onReloadWidget
}: WidgetsTabProps): React.JSX.Element {
  const [widgets, setWidgets] = useState<WidgetInfo[]>([])
  const [windowWidgets, setWindowWidgets] = useState<Set<string> | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    let pushed = false

    const offWidgets = window.cockpit.widgets.onChange((list) => {
      pushed = true
      setWidgets(list)
      setLoading(false)
      setLoadError(null)
    })

    void window.cockpit.widgets
      .list()
      .then((list) => {
        if (!cancelled && !pushed) {
          setWidgets(list)
          setLoading(false)
          setLoadError(null)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoading(false)
          setLoadError(`Could not list widgets: ${String(err)}`)
        }
      })

    const offWindow = window.cockpit.window.onChange((info) => {
      setWindowWidgets(new Set(info.widgets))
    })
    void window.cockpit.window
      .info()
      .then((info) => {
        if (!cancelled) setWindowWidgets(new Set(info.widgets))
      })
      .catch(() => {
        // Window widget assignment badge is optional
      })

    return () => {
      cancelled = true
      offWidgets()
      offWindow()
    }
  }, [])

  const reloadWidgets = useCallback(async (): Promise<void> => {
    if (refreshing) return
    setRefreshing(true)
    setLoadError(null)
    try {
      const list = await window.cockpit.widgets.reload()
      setWidgets(list)
      onReloadWidgets?.()
      setNotice(
        `Refreshed — ${String(list.length)} ${list.length === 1 ? 'widget' : 'widgets'} found.`
      )
    } catch (err: unknown) {
      setLoadError(`Could not refresh widgets: ${String(err)}`)
    } finally {
      setRefreshing(false)
    }
  }, [refreshing, onReloadWidgets])

  const openWidgetsFolder = (): void => {
    setLoadError(null)
    void window.cockpit.widgets.openDir().catch((err: unknown) => {
      setLoadError(`Could not open widgets folder: ${String(err)}`)
    })
  }

  const readyCount = widgets.filter((w) => w.manifest !== null && w.error === null).length
  const errorCount = widgets.filter((w) => w.error !== null || w.manifest === null).length

  return (
    <div className="settings-section">
      <div className="settings-toolbar">
        <span className="settings-help">
          {loading
            ? 'Scanning ~/.cockpit/widgets/…'
            : widgets.length === 0
              ? 'Cockpit watches ~/.cockpit/widgets/ automatically for new or edited widgets.'
              : `${String(widgets.length)} discovered · ${String(readyCount)} ready${
                  errorCount > 0 ? ` · ${String(errorCount)} with errors` : ''
                }. Live file watching is active.`}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="settings-add"
            disabled={refreshing}
            onClick={() => void reloadWidgets()}
          >
            {refreshing ? 'Reloading…' : 'Reload Widgets'}
          </button>
          <button
            type="button"
            className="settings-add"
            onClick={openWidgetsFolder}
            title={`Open ${WIDGETS_DIR_HINT}`}
          >
            Open Widgets Folder
          </button>
        </div>
      </div>

      {notice && !loadError && (
        <span className="settings-help" style={{ color: 'var(--accent)' }}>
          {notice}
        </span>
      )}

      {loadError && (
        <div
          role="alert"
          style={{
            padding: '8px 10px',
            border: '1px solid var(--danger)',
            borderRadius: 'var(--radius)',
            background: 'color-mix(in srgb, var(--danger) 12%, var(--bg))',
            color: 'var(--danger)',
            fontSize: 12
          }}
        >
          {loadError}
        </div>
      )}

      {!loading && widgets.length === 0 ? (
        <div className="settings-card" style={{ gap: 10, padding: 14 }}>
          <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--fg)' }}>
            No widgets installed yet
          </div>
          <p className="settings-help" style={{ fontSize: 12, lineHeight: 1.5 }}>
            Widgets are sandboxed HTML/JS panels placed in <code>~/.cockpit/widgets/</code> (or
            symlinked from a repository). Every folder needs a <code>widget.json</code> manifest
            whose <code>id</code> matches the folder name.
          </p>
          <pre
            className="settings-mono"
            style={{
              margin: 0,
              padding: 10,
              borderRadius: 'var(--radius)',
              border: '1px solid var(--border)',
              background: 'var(--bg-raised)',
              color: 'var(--fg)',
              fontSize: 11,
              overflowX: 'auto',
              lineHeight: 1.45
            }}
          >
            {EXAMPLE_MANIFEST}
          </pre>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" onClick={openWidgetsFolder}>
              Open ~/.cockpit/widgets/
            </button>
            <button
              type="button"
              onClick={() => {
                window.cockpit.clipboard.writeText(WIDGETS_DIR_HINT)
                setNotice('Copied ~/.cockpit/widgets to clipboard.')
              }}
            >
              Copy folder path
            </button>
          </div>
        </div>
      ) : (
        widgets.map((w) => {
          const isReady = w.manifest !== null && w.error === null
          const permissions = w.manifest ? summarizeWidgetPermissions(w.manifest.permissions) : []
          const inThisWindow = windowWidgets?.has(w.id) ?? false
          return (
            <div
              className="settings-card"
              key={w.id}
              style={{
                gap: 8,
                borderColor: isReady
                  ? 'var(--border)'
                  : 'color-mix(in srgb, var(--danger) 55%, var(--border))'
              }}
            >
              {/* Header row: name, id, version, status pill */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
                  <span style={{ fontWeight: 600, fontSize: 13, color: 'var(--fg)' }}>
                    {w.manifest?.name ?? w.id}
                  </span>
                  <code className="settings-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                    {w.id}
                  </code>
                  {w.manifest && (
                    <span className="settings-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                      v{w.manifest.version} · {w.manifest.sizing}
                    </span>
                  )}
                  {isReady && inThisWindow && (
                    <span style={{ fontSize: 10, color: 'var(--muted)' }}>· in this window</span>
                  )}
                </div>

                <span
                  style={{
                    flex: 'none',
                    fontSize: 11,
                    fontWeight: 600,
                    padding: '2px 8px',
                    borderRadius: 'var(--radius)',
                    border: `1px solid ${
                      isReady
                        ? 'color-mix(in srgb, var(--green) 60%, var(--border))'
                        : 'color-mix(in srgb, var(--danger) 70%, var(--border))'
                    }`,
                    background: isReady
                      ? 'color-mix(in srgb, var(--green) 14%, var(--bg-raised))'
                      : 'color-mix(in srgb, var(--danger) 14%, var(--bg-raised))',
                    color: isReady ? 'var(--green)' : 'var(--danger)'
                  }}
                >
                  {isReady ? 'Ready' : 'Manifest error'}
                </span>
              </div>

              {/* Description */}
              {w.manifest?.description && (
                <p
                  style={{
                    margin: 0,
                    fontSize: 12,
                    color: 'var(--fg)',
                    opacity: 0.88,
                    lineHeight: 1.4
                  }}
                >
                  {w.manifest.description}
                </p>
              )}

              {/* Full manifest validation error string */}
              {w.error && (
                <div
                  role="alert"
                  className="settings-mono"
                  style={{
                    padding: '7px 10px',
                    borderRadius: 'var(--radius)',
                    border: '1px solid color-mix(in srgb, var(--danger) 45%, var(--border))',
                    borderLeft: '3px solid var(--danger)',
                    background: 'color-mix(in srgb, var(--danger) 10%, var(--bg-raised))',
                    color: 'var(--danger)',
                    fontSize: 11,
                    lineHeight: 1.45,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word'
                  }}
                >
                  {w.error}
                </div>
              )}

              {/* Permissions summary badges */}
              {isReady && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
                  {permissions.map((badge) => (
                    <span
                      key={badge.key}
                      title={badge.detail}
                      style={{
                        ...badgeStyle(badge.tone),
                        fontSize: 11,
                        padding: '2px 7px',
                        borderRadius: 'var(--radius)',
                        lineHeight: 1.35
                      }}
                    >
                      {badge.label}
                    </span>
                  ))}
                </div>
              )}

              {/* Footer metadata & per-widget actions */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  paddingTop: 4,
                  borderTop: '1px solid var(--border)',
                  flexWrap: 'wrap'
                }}
              >
                <span
                  className="settings-mono"
                  title={w.dir}
                  style={{
                    fontSize: 11,
                    color: 'var(--muted)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    minWidth: 0,
                    flex: 1
                  }}
                >
                  {w.dir} · rev #{String(w.revision)}
                </span>
                <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                  {isReady && onReloadWidget && (
                    <button type="button" onClick={() => onReloadWidget(w.id)}>
                      Reload
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => window.cockpit.editor.openFile(w.dir)}
                    title={`Open ${w.dir}`}
                  >
                    Open Folder
                  </button>
                </div>
              </div>
            </div>
          )
        })
      )}
    </div>
  )
}
