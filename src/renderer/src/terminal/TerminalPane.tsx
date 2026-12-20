import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import {
  parseRemoteCwd,
  terminalFontStack,
  type PaneNode,
  type TerminalSettings
} from '@shared/config'
import type { PtyExitInfo } from '@shared/ipc'
import type { PaneLabel } from '@shared/widgets'
import { AgentHandoffContext } from '../handoff/context'
import { handoffChoices, handoffMenuItems, selectionPrompt } from '../handoff/model'
import type { TerminalGridSize } from '../layout/model'
import { normalizeTerminalTitle } from '../layout/tabs'
import { OutputAcks } from './acks'
import { buildTerminalContextMenu } from './contextMenu'
import { createCopyOnSelect } from './copyOnSelect'
import { classifyKey } from './keys'
import { LabelStrip } from './LabelStrip'
import { TERMINAL_LINE_HEIGHT } from './metrics'
import {
  createLinkTooltip,
  openHyperlink,
  pathLinkProvider,
  type LinkTooltipController
} from './pathLinks'
import { terminalFinders, terminals } from './registry'
import { runWhenReady, takeRun } from './run'
import {
  classifyFindKey,
  formatMatchCount,
  initialSearchTerm,
  isValidRegex,
  searchDecorations,
  type SearchResults
} from './search'

/** How long a pane is hidden before it gives up its WebGL context. */
const WEBGL_HIDDEN_MS = 30_000

interface Props {
  pane: PaneNode
  presetName: string
  settings: TerminalSettings
  theme: ITheme
  focused: boolean
  visible: boolean
  /** What widgets say about the pane, in a strip above the terminal. */
  labels?: readonly PaneLabel[]
  /** Estimated grid dimensions for hidden background tabs before first paint. */
  initialCols?: number
  initialRows?: number
  /** On-demand estimator for initial mount before Workspace state settles. */
  estimateInitialSize?: () => TerminalGridSize | null
  /** True when the preset runs over SSH on a remote host (no local editor folder). */
  isRemote?: boolean
  /** Terminal OSC 0/2 title updates (normalized, or null when cleared). */
  onTitleChange?: (title: string | null) => void
  /** Split this pane horizontally ('row') or vertically ('column'). */
  onSplit?: (direction: 'row' | 'column') => void
  onFocus: () => void
  onStarted: (cwd: string) => void
}

export function TerminalPane({
  pane,
  presetName,
  settings,
  theme,
  focused,
  visible,
  labels,
  initialCols,
  initialRows,
  estimateInitialSize,
  isRemote = false,
  onTitleChange,
  onSplit,
  onFocus,
  onStarted
}: Props): React.JSX.Element {
  const { id } = pane
  const handoffEnv = useContext(AgentHandoffContext)
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const webglRef = useRef<WebglAddon | null>(null)
  const webglFailed = useRef(false)
  const [exit, setExit] = useState<PtyExitInfo | null>(null)
  const exitRef = useRef<PtyExitInfo | null>(null)
  const copyOnSelectRef = useRef(settings.copyOnSelect)

  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [regex, setRegex] = useState(false)
  const [searchResults, setSearchResults] = useState<SearchResults | null>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const findStateRef = useRef({
    open: findOpen,
    query: findQuery,
    caseSensitive,
    regex,
    theme
  })

  // Values the long-lived terminal effect reads later without re-running.
  const spawnArgs = useRef({
    presetId: pane.presetId,
    cwd: pane.cwd,
    resume: pane.resume,
    sessionId: pane.sessionId,
    prompt: pane.prompt,
    quick: pane.quick,
    team: pane.team,
    initialCols,
    initialRows,
    estimateInitialSize,
    onTitleChange,
    onFocus,
    onStarted
  })
  useLayoutEffect(() => {
    exitRef.current = exit
    copyOnSelectRef.current = settings.copyOnSelect
    findStateRef.current = {
      open: findOpen,
      query: findQuery,
      caseSensitive,
      regex,
      theme
    }
    spawnArgs.current = {
      presetId: pane.presetId,
      cwd: pane.cwd,
      resume: pane.resume,
      sessionId: pane.sessionId,
      prompt: pane.prompt,
      quick: pane.quick,
      team: pane.team,
      initialCols,
      initialRows,
      estimateInitialSize,
      onTitleChange,
      onFocus,
      onStarted
    }
  })

  const runSearch = useCallback(
    (
      direction: 'next' | 'prev',
      query: string,
      opts: { caseSensitive: boolean; regex: boolean; incremental?: boolean }
    ) => {
      const search = searchRef.current
      if (!search) return
      if (!query || (opts.regex && !isValidRegex(query))) {
        search.clearDecorations()
        setSearchResults(null)
        return
      }
      const searchOptions: ISearchOptions = {
        caseSensitive: opts.caseSensitive,
        regex: opts.regex,
        decorations: searchDecorations(findStateRef.current.theme)
      }
      if (opts.incremental) searchOptions.incremental = true
      if (direction === 'next') search.findNext(query, searchOptions)
      else search.findPrevious(query, searchOptions)
    },
    []
  )

  const openFind = useCallback(() => {
    const state = findStateRef.current
    const fromSelection = initialSearchTerm(termRef.current?.getSelection() ?? '')
    const nextQuery = fromSelection ?? state.query
    if (fromSelection !== null) setFindQuery(fromSelection)
    setFindOpen(true)
    if (nextQuery) {
      runSearch('next', nextQuery, {
        caseSensitive: state.caseSensitive,
        regex: state.regex,
        incremental: true
      })
    }
    requestAnimationFrame(() => {
      const input = findInputRef.current
      if (input) {
        input.focus()
        input.select()
      }
    })
  }, [runSearch])

  const closeFind = useCallback(() => {
    setFindOpen(false)
    searchRef.current?.clearDecorations()
    setSearchResults(null)
    termRef.current?.focus()
  }, [])

  const openFindRef = useRef(openFind)
  const runSearchRef = useRef(runSearch)
  useLayoutEffect(() => {
    openFindRef.current = openFind
    runSearchRef.current = runSearch
  })

  const startRef = useRef<() => void>(() => undefined)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const api = window.cockpit

    const resolveInitialGrid = (): TerminalGridSize | null => {
      const {
        initialCols: cols,
        initialRows: rows,
        estimateInitialSize: estimate
      } = spawnArgs.current
      if (cols !== undefined && rows !== undefined && cols > 0 && rows > 0) {
        return { cols, rows }
      }
      return estimate?.() ?? null
    }

    let linkTooltip: LinkTooltipController | null = null
    const initialGrid = resolveInitialGrid()
    const term = new Terminal({
      ...(initialGrid ? { cols: initialGrid.cols, rows: initialGrid.rows } : {}),
      fontFamily: terminalFontStack(settings.fontFamily),
      fontSize: settings.fontSize,
      lineHeight: TERMINAL_LINE_HEIGHT,
      cursorBlink: true,
      macOptionIsMeta: settings.macOptionIsMeta ?? true,
      macOptionClickForcesSelection: true,
      allowProposedApi: true,
      scrollback: settings.scrollback,
      theme,
      linkHandler: {
        activate: (_event, uri) => openHyperlink(id, uri),
        hover: (event, uri) => linkTooltip?.show(event, 'hyperlink', uri),
        leave: () => linkTooltip?.hide(),
        allowNonHttpProtocols: true
      }
    })
    termRef.current = term

    const fit = new FitAddon()
    term.loadAddon(fit)
    fitRef.current = fit
    term.loadAddon(new Unicode11Addon())
    term.unicode.activeVersion = '11'
    let disposed = false
    const search = new SearchAddon()
    term.loadAddon(search)
    searchRef.current = search
    const onSearchResults = search.onDidChangeResults((r) => {
      if (!disposed) setSearchResults({ resultIndex: r.resultIndex, resultCount: r.resultCount })
    })
    term.loadAddon(
      new WebLinksAddon(
        (_event, uri) => {
          // The main process routes http(s) window.open calls to the browser.
          window.open(uri, '_blank')
        },
        {
          hover: (event, uri) => linkTooltip?.show(event, 'url', uri),
          leave: () => linkTooltip?.hide()
        }
      )
    )
    const pathLinks = term.registerLinkProvider(
      pathLinkProvider(term, id, {
        hover: (event, path) => linkTooltip?.show(event, 'file', path),
        leave: () => linkTooltip?.hide()
      })
    )

    term.open(host)
    linkTooltip = createLinkTooltip(term)
    const onScroll = term.onScroll(() => linkTooltip.hide())
    const onHostLeave = (): void => linkTooltip.hide()
    host.addEventListener('mouseleave', onHostLeave)
    terminals.set(id, term)
    const openFinder = (): void => openFindRef.current()
    terminalFinders.set(id, openFinder)

    let lastTitle: string | null = null
    const reportTitle = (next: string | null): void => {
      if (next === lastTitle) return
      lastTitle = next
      spawnArgs.current.onTitleChange?.(next)
    }
    const onTitle = term.onTitleChange((raw) => {
      if (!disposed) reportTitle(normalizeTerminalTitle(raw))
    })

    // A command from the Activity log, for the first start only.
    let pending = takeRun(id)
    let typing: { dispose: () => void } | null = null
    const start = (): void => {
      setExit(null)
      if (host.clientWidth > 0 && host.clientHeight > 0) {
        fit.fit()
      } else {
        const estimated = resolveInitialGrid()
        if (estimated && (term.cols !== estimated.cols || term.rows !== estimated.rows)) {
          term.resize(estimated.cols, estimated.rows)
        }
      }
      const { presetId, cwd, resume, sessionId, prompt, quick, team } = spawnArgs.current
      const run = pending
      pending = undefined
      typing?.dispose()
      // Watching starts before the PTY does, so the shell's first output is seen.
      typing = run
        ? runWhenReady(term, run.text, () => {
            api.pty.write(id, '\r')
          })
        : null
      api.pty
        .create({
          id,
          cols: term.cols,
          rows: term.rows,
          presetId,
          cwd,
          resume,
          sessionId,
          prompt,
          quick,
          team,
          strictCwd: run?.strictCwd
        })
        .then((created) => {
          if (!disposed) spawnArgs.current.onStarted(created.cwd)
        })
        .catch((err: unknown) => {
          if (disposed) return
          typing?.dispose()
          term.write(`\r\n\x1b[31m[could not start: ${String(err)}]\x1b[0m\r\n`)
          setExit({ exitCode: -1 })
        })
    }
    startRef.current = () => {
      reportTitle(null)
      term.reset()
      start()
      term.focus()
    }

    term.attachCustomKeyEventHandler((e) => {
      if (exitRef.current) {
        // While exited, Enter restarts; everything else is ignored.
        if (e.type === 'keydown' && e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault()
          startRef.current()
        }
        return false
      }
      const action = classifyKey(e)
      switch (action.kind) {
        case 'pass':
          return true
        case 'ignore':
          return false
        case 'send':
          e.preventDefault()
          api.pty.write(id, action.data)
          return false
        case 'copy':
          e.preventDefault()
          if (term.hasSelection()) api.clipboard.writeText(term.getSelection())
          return false
        case 'paste':
          e.preventDefault()
          void api.clipboard.readText().then((text) => {
            if (text) term.paste(text)
          })
          return false
        case 'clear':
          e.preventDefault()
          term.clear()
          return false
        case 'findNext':
        case 'findPrev': {
          const s = findStateRef.current
          if (s.open && s.query) {
            e.preventDefault()
            runSearchRef.current(action.kind === 'findNext' ? 'next' : 'prev', s.query, {
              caseSensitive: s.caseSensitive,
              regex: s.regex
            })
          }
          return false
        }
      }
    })

    const acks = new OutputAcks((chars) => api.pty.ack(id, chars))
    const offData = api.pty.onData(id, (data) => {
      const parsed = acks.received(data.length, document.hidden)
      if (parsed) term.write(data, parsed)
      else term.write(data)
    })
    const onVisibility = (): void => {
      if (document.hidden) acks.releaseAll()
    }
    document.addEventListener('visibilitychange', onVisibility)
    const offExit = api.pty.onExit(id, (info) => {
      const how = info.signal ? `signal ${info.signal}` : `code ${info.exitCode}`
      term.write(`\r\n\x1b[2m[process exited with ${how}]\x1b[0m\r\n`)
      setExit(info)
    })
    const onInput = term.onData((data) => {
      if (!exitRef.current) api.pty.write(id, data)
    })
    const onBinary = term.onBinary((data) => {
      if (!exitRef.current) api.pty.write(id, data)
    })
    const onResize = term.onResize(({ cols, rows }) => {
      api.pty.resize(id, cols, rows)
    })
    const onFocusIn = (): void => {
      spawnArgs.current.onFocus()
    }
    term.textarea?.addEventListener('focus', onFocusIn)

    // Copy on release rather than on every selection change, recovering cleanly
    // when a drag ends over a <webview>, widget <iframe>, or outside the window.
    const copyOnSelect = createCopyOnSelect({
      host,
      win: window,
      doc: document,
      isEnabled: () => copyOnSelectRef.current,
      hasSelection: () => term.hasSelection(),
      getSelection: () => term.getSelection(),
      writeClipboard: (text) => api.clipboard.writeText(text)
    })

    start()

    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        // Hidden tabs have zero size; fitting then would shrink the PTY to 1x1.
        if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit()
      })
    })
    observer.observe(host)

    return () => {
      disposed = true
      typing?.dispose()
      observer.disconnect()
      cancelAnimationFrame(frame)
      term.textarea?.removeEventListener('focus', onFocusIn)
      host.removeEventListener('mouseleave', onHostLeave)
      copyOnSelect.dispose()
      linkTooltip.dispose()
      onScroll.dispose()
      onInput.dispose()
      onBinary.dispose()
      onResize.dispose()
      onTitle.dispose()
      onSearchResults.dispose()
      pathLinks.dispose()
      if (lastTitle !== null) spawnArgs.current.onTitleChange?.(null)
      offData()
      offExit()
      document.removeEventListener('visibilitychange', onVisibility)
      api.pty.kill(id)
      if (terminals.get(id) === term) terminals.delete(id)
      if (terminalFinders.get(id) === openFinder) terminalFinders.delete(id)
      termRef.current = null
      fitRef.current = null
      searchRef.current = null
      // Disposed along with the terminal.
      webglRef.current = null
      term.dispose()
    }
    // The terminal lives as long as the pane id; settings changes are applied below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  // WebGL while the pane is on screen. Chromium keeps only so many WebGL
  // contexts per page and drops the oldest past that, so a pane that has been
  // hidden a while gives its context back and draws with the DOM renderer
  // until it's shown again. If WebGL fails or the context is lost, xterm falls
  // back to the DOM renderer once the addon is disposed.
  useEffect(() => {
    const term = termRef.current
    if (!term) return undefined
    if (visible) {
      if (webglRef.current || webglFailed.current) return undefined
      try {
        const webgl = new WebglAddon()
        webgl.onContextLoss(() => {
          webgl.dispose()
          if (webglRef.current === webgl) webglRef.current = null
        })
        term.loadAddon(webgl)
        webglRef.current = webgl
      } catch (err) {
        webglFailed.current = true
        console.warn('WebGL renderer unavailable, using DOM renderer', err)
      }
      return undefined
    }
    const t = setTimeout(() => {
      webglRef.current?.dispose()
      webglRef.current = null
    }, WEBGL_HIDDEN_MS)
    return () => {
      clearTimeout(t)
    }
  }, [visible])

  useEffect(() => {
    const term = termRef.current
    if (!term) return
    const fontFamily = terminalFontStack(settings.fontFamily)
    if (term.options.fontFamily === fontFamily && term.options.fontSize === settings.fontSize)
      return
    term.options.fontFamily = fontFamily
    term.options.fontSize = settings.fontSize
    // New cell size means a new grid size; hidden panes refit when shown.
    if (visible) fitRef.current?.fit()
  }, [settings.fontFamily, settings.fontSize, visible])

  useEffect(() => {
    const term = termRef.current
    // Lowering it drops the oldest lines past the new limit.
    if (term && term.options.scrollback !== settings.scrollback) {
      term.options.scrollback = settings.scrollback
    }
  }, [settings.scrollback])

  useEffect(() => {
    const term = termRef.current
    const next = settings.macOptionIsMeta ?? true
    if (term && term.options.macOptionIsMeta !== next) {
      term.options.macOptionIsMeta = next
    }
  }, [settings.macOptionIsMeta])

  useEffect(() => {
    const term = termRef.current
    if (term && term.options.theme !== theme) term.options.theme = theme
  }, [theme])

  useEffect(() => {
    if (focused && visible && !findStateRef.current.open) termRef.current?.focus()
  }, [focused, visible])

  const restart = useCallback(() => {
    startRef.current()
  }, [])

  const onContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const term = termRef.current
      if (!term) return
      e.preventDefault()
      onFocus()
      const selection = term.hasSelection() ? term.getSelection() : ''
      const groups = selection.trim()
        ? handoffChoices({
            sourcePaneId: id,
            sourceCwd: pane.cwd,
            sourcePresetId: pane.presetId,
            sessions: handoffEnv.sessions,
            presets: handoffEnv.presets,
            canSplit: true
          })
        : []
      const handoff = groups.length > 0 ? handoffMenuItems(groups, 'send') : null
      const remotePane = isRemote || parseRemoteCwd(pane.cwd) !== null
      const items = buildTerminalContextMenu({
        selection,
        handoff,
        exited: exitRef.current !== null,
        canSplit: onSplit !== undefined,
        canOpenEditor: !remotePane
      })
      void window.cockpit.menu(items).then((chosen) => {
        if (chosen === null) {
          if (!findStateRef.current.open) term.focus()
          return
        }
        switch (chosen) {
          case 'copy':
            if (selection) window.cockpit.clipboard.writeText(selection)
            if (!findStateRef.current.open) term.focus()
            return
          case 'paste':
            void window.cockpit.clipboard.readText().then((text) => {
              if (text && !exitRef.current) term.paste(text)
              if (!findStateRef.current.open) term.focus()
            })
            return
          case 'find':
            openFindRef.current()
            return
          case 'clear':
            term.clear()
            if (!findStateRef.current.open) term.focus()
            return
          case 'splitRight':
            onSplit?.('row')
            return
          case 'splitDown':
            onSplit?.('column')
            return
          case 'openEditor':
            window.cockpit.editor.openProject(id)
            return
          default: {
            const target = handoff?.targets.get(chosen)
            if (target) {
              void handoffEnv.handOff(
                selectionPrompt(selection, { sourceName: presetName }),
                target
              )
            }
          }
        }
      })
    },
    [id, pane.cwd, pane.presetId, presetName, isRemote, handoffEnv, onFocus, onSplit]
  )

  const invalidRegex = regex && findQuery.length > 0 && !isValidRegex(findQuery)
  const countLabel = formatMatchCount(findQuery, searchResults, invalidRegex)
  const canStep = findQuery.length > 0 && !invalidRegex && (searchResults?.resultCount ?? 0) > 0

  return (
    <div className={`terminal-pane${focused ? ' focused' : ''}`} onMouseDown={onFocus}>
      {/* The host shrinks to make room, and its resize observer fits the rows again. */}
      {labels && labels.length > 0 && <LabelStrip paneId={id} labels={labels} />}
      <div className="terminal-stage">
        <div className="terminal-host" ref={hostRef} onContextMenu={onContextMenu} />
        {findOpen && (
          <div className="terminal-find" role="search" aria-label="Find in terminal">
            <input
              ref={findInputRef}
              type="text"
              className={`terminal-find-input${invalidRegex ? ' invalid' : ''}`}
              placeholder="Find…"
              aria-label="Find in terminal"
              value={findQuery}
              onChange={(e) => {
                const next = e.target.value
                setFindQuery(next)
                runSearch('next', next, { caseSensitive, regex, incremental: true })
              }}
              onKeyDown={(e) => {
                const action = classifyFindKey(e)
                if (!action) return
                e.preventDefault()
                e.stopPropagation()
                if (action === 'close') closeFind()
                else runSearch(action, findQuery, { caseSensitive, regex })
              }}
            />
            {countLabel && (
              <span
                className={`terminal-find-count${invalidRegex || searchResults?.resultCount === 0 ? ' empty' : ''}`}
                aria-live="polite"
              >
                {countLabel}
              </span>
            )}
            <button
              type="button"
              tabIndex={-1}
              className={`terminal-find-btn${caseSensitive ? ' on' : ''}`}
              aria-pressed={caseSensitive}
              title="Match case"
              onClick={() => {
                const next = !caseSensitive
                setCaseSensitive(next)
                if (findQuery) runSearch('next', findQuery, { caseSensitive: next, regex })
              }}
            >
              Aa
            </button>
            <button
              type="button"
              tabIndex={-1}
              className={`terminal-find-btn${regex ? ' on' : ''}`}
              aria-pressed={regex}
              title="Use regular expression"
              onClick={() => {
                const next = !regex
                setRegex(next)
                if (findQuery) runSearch('next', findQuery, { caseSensitive, regex: next })
              }}
            >
              .*
            </button>
            <button
              type="button"
              tabIndex={-1}
              className="terminal-find-btn"
              title="Previous match (Shift+Enter / ⇧⌘G)"
              disabled={!canStep}
              onClick={() => runSearch('prev', findQuery, { caseSensitive, regex })}
            >
              ↑
            </button>
            <button
              type="button"
              tabIndex={-1}
              className="terminal-find-btn"
              title="Next match (Enter / ⌘G)"
              disabled={!canStep}
              onClick={() => runSearch('next', findQuery, { caseSensitive, regex })}
            >
              ↓
            </button>
            <button
              type="button"
              tabIndex={-1}
              className="terminal-find-btn"
              title="Close (Esc)"
              aria-label="Close find bar"
              onClick={closeFind}
            >
              ×
            </button>
          </div>
        )}
      </div>
      {exit && (
        <div className="exit-bar">
          <span>
            {presetName} exited with{' '}
            {exit.signal ? `signal ${exit.signal}` : `code ${exit.exitCode}`}
          </span>
          <button type="button" tabIndex={-1} onClick={restart}>
            Restart <kbd>⏎</kbd>
          </button>
        </div>
      )}
    </div>
  )
}
