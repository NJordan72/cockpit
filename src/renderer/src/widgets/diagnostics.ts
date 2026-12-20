import type { WidgetInfo, WidgetManifest } from '@shared/widgets'

/** Default grace period after iframe load before flagging a missing `hello` handshake. */
export const WIDGET_HELLO_TIMEOUT_MS = 5_000

export type WidgetHealth = 'loading' | 'ready' | 'timeout' | 'error'

export interface WidgetDiagnostic {
  title: string
  detail: string
  hint: string
}

/**
 * Diagnostic copy shown when a widget iframe fails to load or never sends its
 * `hello` handshake. Returns null while loading normally or once ready.
 */
export function widgetDiagnostic(
  health: WidgetHealth,
  manifest: Pick<WidgetManifest, 'id' | 'name' | 'entry'>,
  timeoutMs = WIDGET_HELLO_TIMEOUT_MS
): WidgetDiagnostic | null {
  if (health === 'loading' || health === 'ready') return null
  if (health === 'timeout') {
    const seconds = Math.max(1, Math.round(timeoutMs / 1000))
    return {
      title: 'Widget did not respond',
      detail: `${manifest.name} (${manifest.entry}) did not send a hello handshake within ${String(seconds)}s.`,
      hint: 'Check that the widget loads /cockpit-widget.js and inspect DevTools console for startup errors.'
    }
  }
  return {
    title: 'Widget failed to load',
    detail: `Could not load ${manifest.entry} for ${manifest.name}.`,
    hint: 'Check that the entry file exists in the widget folder and has no loading errors.'
  }
}

export interface WidgetReloadApi {
  /** Present once main exposes an explicit rescan IPC. */
  reload?: () => unknown
  list: () => Promise<WidgetInfo[]>
}

function isWidgetInfoArray(v: unknown): v is WidgetInfo[] {
  return (
    Array.isArray(v) &&
    v.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).id === 'string' &&
        typeof (item as Record<string, unknown>).dir === 'string'
    )
  )
}

/**
 * Trigger a widget registry reload for widgets with manifest errors (which have
 * no mounted iframe to remount). Uses `onReloadWidgets` when wired by the host,
 * otherwise calls `api.reload()` if available and falls back to `api.list()`.
 */
export async function reloadBrokenWidgets(
  api: WidgetReloadApi,
  onReloadWidgets?: () => void
): Promise<WidgetInfo[] | null> {
  if (onReloadWidgets) {
    onReloadWidgets()
    return null
  }
  try {
    if (typeof api.reload === 'function') {
      const reloaded: unknown = await api.reload()
      if (isWidgetInfoArray(reloaded)) return reloaded
    }
    return await api.list()
  } catch {
    return null
  }
}
