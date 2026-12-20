import type { Terminal } from '@xterm/xterm'
import type { CellMetrics } from '../layout/model'
import { terminals } from './registry'

/** Shared terminal line-height passed to xterm and cell-metric estimation. */
export const TERMINAL_LINE_HEIGHT = 1.1

const SAMPLE_CHARS = 32
const SAMPLE_TEXT = 'W'.repeat(SAMPLE_CHARS)
const fontMetricCache = new Map<string, CellMetrics>()
const MAX_METRIC_CACHE = 32

interface RenderCell {
  width?: unknown
  height?: unknown
}

interface TerminalWithInternals {
  _core?: {
    _renderService?: {
      dimensions?: {
        css?: {
          cell?: RenderCell
        }
      }
    }
  }
}

/**
 * Read live CSS cell metrics from a mounted xterm Terminal when available
 * (the same `_renderService.dimensions.css.cell` read by `@xterm/addon-fit`).
 */
export function readTerminalCellMetrics(term: unknown): CellMetrics | null {
  if (typeof term !== 'object' || term === null) return null
  const cell = (term as TerminalWithInternals)._core?._renderService?.dimensions?.css?.cell
  const width = cell?.width
  const height = cell?.height
  if (
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return { width, height }
  }
  return null
}

/** Pure fallback cell size for monospace fonts when neither a live terminal nor DOM is measurable. */
export function fallbackCellMetrics(
  fontSize: number,
  lineHeight = TERMINAL_LINE_HEIGHT
): CellMetrics {
  const size = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 13
  const lh = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : TERMINAL_LINE_HEIGHT
  return {
    width: size * 0.6,
    height: Math.ceil(size * 1.2 * lh)
  }
}

/**
 * Measure cell metrics for a font stack via a hidden offscreen DOM span,
 * matching xterm's device-pixel line-height rounding, with a pure fallback.
 */
export function measureFontCellMetrics(
  fontFamily: string,
  fontSize: number,
  lineHeight = TERMINAL_LINE_HEIGHT
): CellMetrics {
  const size = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 13
  const lh = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : TERMINAL_LINE_HEIGHT
  const dpr =
    typeof window !== 'undefined' &&
    Number.isFinite(window.devicePixelRatio) &&
    window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1
  const key = `${fontFamily}|${String(size)}|${String(lh)}|${String(dpr)}`
  const cached = fontMetricCache.get(key)
  if (cached) return cached

  if (typeof document !== 'undefined') {
    const span = document.createElement('span')
    span.textContent = SAMPLE_TEXT
    span.style.position = 'fixed'
    span.style.top = '-9999px'
    span.style.left = '-9999px'
    span.style.visibility = 'hidden'
    span.style.pointerEvents = 'none'
    span.style.whiteSpace = 'pre'
    span.style.fontFamily = fontFamily
    span.style.fontSize = `${String(size)}px`
    span.style.lineHeight = 'normal'
    span.style.fontKerning = 'none'
    document.body.appendChild(span)
    const rect = span.getBoundingClientRect()
    span.remove()
    if (rect.width > 0 && rect.height > 0) {
      const width = rect.width / SAMPLE_CHARS
      const deviceCharH = Math.ceil(rect.height * dpr)
      const height = Math.max(1, Math.floor(deviceCharH * lh) / dpr)
      const measured: CellMetrics = { width, height }
      if (fontMetricCache.size >= MAX_METRIC_CACHE) {
        const oldest = fontMetricCache.keys().next().value
        if (oldest !== undefined) fontMetricCache.delete(oldest)
      }
      fontMetricCache.set(key, measured)
      return measured
    }
  }

  return fallbackCellMetrics(size, lh)
}

/**
 * Best available cell metrics for a terminal font: prefer an already-mounted
 * visible xterm instance with matching font settings, else measure via DOM/fallback.
 */
export function measureCellMetrics(
  fontFamily: string,
  fontSize: number,
  lineHeight = TERMINAL_LINE_HEIGHT,
  mounted: Iterable<Pick<Terminal, 'options'>> = terminals.values()
): CellMetrics {
  for (const term of mounted) {
    if (term.options.fontFamily !== fontFamily || term.options.fontSize !== fontSize) continue
    const live = readTerminalCellMetrics(term)
    if (live) return live
  }
  return measureFontCellMetrics(fontFamily, fontSize, lineHeight)
}
