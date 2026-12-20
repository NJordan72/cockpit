import type { IBufferLine, ILink, ILinkProvider, Terminal } from '@xterm/xterm'
import { findPathCandidates } from './paths'

interface Cell {
  x: number
  y: number
}

/**
 * The logical line that buffer row `y` (1-based) is part of, with the cell
 * each character came from. Soft-wrapped rows join, so a path that wraps is
 * still one link.
 */
function logicalLine(term: Terminal, y: number): { text: string; cells: Cell[] } {
  const buf = term.buffer.active
  let first = y - 1
  while (first > 0 && buf.getLine(first)?.isWrapped) first--
  let last = y - 1
  while (buf.getLine(last + 1)?.isWrapped) last++

  let text = ''
  const cells: Cell[] = []
  for (let row = first; row <= last; row++) {
    const line: IBufferLine | undefined = buf.getLine(row)
    if (!line) break
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x)
      if (!cell || cell.getWidth() === 0) continue // right half of a wide character
      const chars = cell.getChars() || ' '
      text += chars
      // One entry per UTF-16 unit, so string offsets index straight into cells.
      cells.push(...Array<Cell>(chars.length).fill({ x: x + 1, y: row + 1 }))
    }
  }
  return { text, cells }
}

export interface LinkHoverHandlers {
  hover?: (event: MouseEvent, text: string) => void
  leave?: (event: MouseEvent, text: string) => void
}

/**
 * Underlines paths in the terminal that exist on disk, resolved against the
 * pane's directory, and opens them in their default app when clicked.
 */
export function pathLinkProvider(
  term: Terminal,
  paneId: string,
  handlers?: LinkHoverHandlers
): ILinkProvider {
  const api = window.cockpit
  return {
    provideLinks(y, callback) {
      const { text, cells } = logicalLine(term, y)
      // Only the candidates that cross row y; the other rows ask for their own.
      const candidates = findPathCandidates(text).flatMap((c) => {
        const start = cells[c.start]
        const end = cells[c.end - 1]
        return start && end && start.y <= y && end.y >= y ? [{ path: c.path, start, end }] : []
      })
      if (candidates.length === 0) {
        callback(undefined)
        return
      }
      api.files
        .existing(
          paneId,
          candidates.map((c) => c.path)
        )
        .then((found) => {
          const real = new Set(found)
          const links: ILink[] = candidates
            .filter((c) => real.has(c.path))
            .map((c) => ({
              text: c.path,
              range: { start: c.start, end: c.end },
              decorations: { pointerCursor: true, underline: true },
              activate: () => api.files.open(paneId, c.path),
              ...(handlers?.hover ? { hover: handlers.hover } : {}),
              ...(handlers?.leave ? { leave: handlers.leave } : {})
            }))
          callback(links.length ? links : undefined)
        })
        .catch(() => callback(undefined))
    }
  }
}

export type TerminalLinkKind = 'url' | 'file' | 'hyperlink'

export interface LinkTooltipContent {
  target: string
  hint: string
}

const MAX_TOOLTIP_TARGET = 80

function truncateTarget(text: string): string {
  return text.length <= MAX_TOOLTIP_TARGET ? text : `${text.slice(0, MAX_TOOLTIP_TARGET - 1)}…`
}

/** Format hover tooltip text for a terminal URL, file path, or OSC 8 hyperlink. */
export function formatLinkTooltip(kind: TerminalLinkKind, raw: string): LinkTooltipContent | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (kind === 'url') {
    return { target: truncateTarget(trimmed), hint: 'Click to open in browser' }
  }
  if (kind === 'file') {
    return { target: truncateTarget(trimmed), hint: 'Click to open' }
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    return { target: truncateTarget(url.href), hint: 'Click to open in browser' }
  }
  if (url.protocol === 'file:') {
    let decoded = url.pathname
    try {
      decoded = decodeURIComponent(url.pathname)
    } catch {
      // keep raw pathname if malformed percent-encoding
    }
    return { target: truncateTarget(decoded), hint: 'Click to open' }
  }
  return null
}

export interface LinkTooltipController {
  show(event: MouseEvent, kind: TerminalLinkKind, raw: string): void
  hide(): void
  dispose(): void
}

/**
 * Lightweight hover tooltip mounted inside `term.element` with xterm's
 * `xterm-hover` class so mouse events don't leak through to underlying links.
 */
export function createLinkTooltip(term: Terminal): LinkTooltipController {
  const container = term.element
  if (!container) {
    return {
      show: () => undefined,
      hide: () => undefined,
      dispose: () => undefined
    }
  }
  const el = document.createElement('div')
  el.className = 'xterm-hover terminal-link-tooltip'
  el.setAttribute('role', 'tooltip')
  el.hidden = true

  const targetEl = document.createElement('span')
  targetEl.className = 'terminal-link-target'
  const hintEl = document.createElement('span')
  hintEl.className = 'terminal-link-hint'
  el.append(targetEl, hintEl)
  container.appendChild(el)

  const hide = (): void => {
    el.hidden = true
  }

  const show = (event: MouseEvent, kind: TerminalLinkKind, raw: string): void => {
    const content = formatLinkTooltip(kind, raw)
    if (!content) {
      hide()
      return
    }
    targetEl.textContent = content.target
    hintEl.textContent = content.hint
    el.hidden = false

    const box = container.getBoundingClientRect()
    const tip = el.getBoundingClientRect()
    const margin = 6
    const offsetY = 14
    const relX = event.clientX - box.left
    const relY = event.clientY - box.top
    const maxLeft = Math.max(margin, box.width - tip.width - margin)
    const left = Math.min(Math.max(margin, relX), maxLeft)
    const above = relY - tip.height - offsetY
    const below = relY + offsetY
    const top =
      above >= margin
        ? above
        : Math.min(Math.max(margin, below), Math.max(margin, box.height - tip.height - margin))
    el.style.left = `${String(Math.round(left))}px`
    el.style.top = `${String(Math.round(top))}px`
  }

  return {
    show,
    hide,
    dispose: () => {
      el.remove()
    }
  }
}

/** Opens an OSC 8 hyperlink: file:// in its default app, http(s) in the browser. */
export function openHyperlink(paneId: string, uri: string): void {
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return
  }
  if (url.protocol === 'file:') {
    window.cockpit.files.open(paneId, decodeURIComponent(url.pathname))
  } else if (url.protocol === 'http:' || url.protocol === 'https:') {
    // The main process routes http(s) window.open calls to the browser.
    window.open(url.href, '_blank')
  }
}
