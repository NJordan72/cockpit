import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Preset } from '@shared/config'
import {
  queryTerms,
  splitMatches,
  type ConversationHit,
  type ConversationPart
} from '@shared/conversations'
import type { AgentKind } from '@shared/widgets'
import { formatAgo } from '../sessions'
import { turnTime } from '../turns/model'
import {
  AGENT_FILTERS,
  agentLabel,
  mergeFound,
  nextFilter,
  NOTHING_FOUND,
  openBlocker,
  progressLabel,
  type Found
} from './model'

/** Wait for a pause in typing before searching, and before reading a preview. */
const TYPING_MS = 120
const PREVIEW_MS = 60

/** The project the focused pane is in: its folder's name, and it and its tasks' worktrees. */
export interface ConversationScope {
  label: string
  dirs: string[]
}

interface Props {
  here: ConversationScope | null
  presets: readonly Preset[]
  /** There's a pane to open one beside. */
  canSplit: boolean
  onOpen: (hit: ConversationHit, where: 'tab' | 'row') => void
  onCancel: () => void
}

function Marked({ text, terms }: { text: string; terms: readonly string[] }): React.ReactNode {
  return splitMatches(text, terms).map((s, i) => (i % 2 === 1 ? <mark key={i}>{s}</mark> : s))
}

const folder = (cwd: string): string => cwd.split('/').filter(Boolean).pop() ?? cwd

/**
 * Finds a past conversation with any agent by what was said in it, shows it,
 * and picks it up again where it ran.
 */
export function ConversationDialog({
  here,
  presets,
  canSplit,
  onOpen,
  onCancel
}: Props): React.JSX.Element {
  const api = window.cockpit
  const [text, setText] = useState('')
  const [agent, setAgent] = useState<AgentKind | null>(null)
  const [hereOnly, setHereOnly] = useState(false)
  const [found, setFound] = useState<Found>(NOTHING_FOUND)
  const [selected, setSelected] = useState(0)
  const [part, setPart] = useState<ConversationPart | null>(null)
  const [now] = useState(() => Date.now())
  const searchId = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const matchRef = useRef<HTMLDivElement>(null)

  const terms = useMemo(() => queryTerms(text), [text])
  const index = Math.min(selected, Math.max(0, found.hits.length - 1))
  const hit = found.hits[index] ?? null
  const hitKey = hit?.key ?? null
  const hitIndex = hit?.index ?? 0
  const shown = part?.key === hitKey ? part : null
  const blocker = hit ? openBlocker(hit, presets) : null
  const dirs = hereOnly ? (here?.dirs ?? null) : null

  useEffect(() => {
    inputRef.current?.focus()
    const off = api.conversations.onFound((u) => {
      if (u.searchId === searchId.current) setFound((prev) => mergeFound(prev, u))
    })
    return () => {
      off()
      api.conversations.release()
    }
  }, [api])

  useEffect(() => {
    const t = setTimeout(
      () => {
        searchId.current++
        api.conversations.search(searchId.current, { text, agent, dirs })
      },
      text ? TYPING_MS : 0
    )
    return () => {
      clearTimeout(t)
    }
  }, [api, text, agent, dirs])

  useEffect(() => {
    if (!hitKey) return
    let cancelled = false
    const t = setTimeout(() => {
      void api.conversations.part(hitKey, hitIndex).then((p) => {
        if (!cancelled) setPart(p)
      })
    }, PREVIEW_MS)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [api, hitKey, hitIndex])

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [index])

  useLayoutEffect(() => {
    if (shown) matchRef.current?.scrollIntoView({ block: 'center' })
  }, [shown])

  const refine = (change: () => void): void => {
    change()
    setSelected(0)
  }

  const open = (target: ConversationHit | null, where: 'tab' | 'row'): void => {
    if (target && !openBlocker(target, presets)) onOpen(target, canSplit ? where : 'tab')
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault()
      onCancel()
    } else if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey)) {
      e.preventDefault()
      setSelected(Math.min(index + 1, Math.max(0, found.hits.length - 1)))
    } else if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey)) {
      e.preventDefault()
      setSelected(Math.max(index - 1, 0))
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault()
      const el = previewRef.current
      el?.scrollBy({ top: (e.key === 'PageDown' ? 0.8 : -0.8) * el.clientHeight })
    } else if (e.key === 'Tab') {
      e.preventDefault()
      refine(() => setAgent(nextFilter(agent, e.shiftKey ? -1 : 1)))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      open(hit, e.shiftKey ? 'row' : 'tab')
    }
  }

  return (
    <div className="picker-backdrop conv-backdrop" onMouseDown={onCancel}>
      <div
        className="picker conv-dialog"
        role="dialog"
        aria-label="Search conversations"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="picker-head">
          <span className="picker-title">Conversations</span>
          <div className="picker-presets" role="radiogroup" aria-label="Agent">
            {AGENT_FILTERS.map((f) => (
              <button
                key={f.label}
                type="button"
                tabIndex={-1}
                role="radio"
                aria-checked={f.agent === agent}
                className={f.agent === agent ? 'on' : ''}
                onClick={() => {
                  refine(() => setAgent(f.agent))
                  inputRef.current?.focus()
                }}
              >
                {f.label}
              </button>
            ))}
            {here && (
              <button
                type="button"
                tabIndex={-1}
                aria-pressed={hereOnly}
                className={hereOnly ? 'on' : ''}
                title={`Only conversations in ${here.dirs[0] ?? here.label} and its tasks`}
                onClick={() => {
                  refine(() => setHereOnly(!hereOnly))
                  inputRef.current?.focus()
                }}
              >
                Only {here.label}
              </button>
            )}
          </div>
          <span className="picker-hint">
            ⏎ resume{canSplit ? ' · ⇧⏎ in a split' : ''} · ⇥ agent · esc close
          </span>
        </div>
        <input
          ref={inputRef}
          className="picker-input"
          placeholder="Search everything you and your agents have said"
          aria-label="Search conversations"
          spellCheck={false}
          autoComplete="off"
          value={text}
          onChange={(e) => refine(() => setText(e.target.value))}
        />
        <div className="conv-body">
          <div className="conv-side">
            <ul className="picker-list conv-list" ref={listRef} role="listbox">
              {found.hits.map((h, i) => (
                <li
                  key={h.key}
                  role="option"
                  aria-selected={i === index}
                  className={i === index ? 'selected' : ''}
                  title={`${h.title}\n${h.cwd}`}
                  onClick={() => setSelected(i)}
                  onDoubleClick={() => open(h, 'tab')}
                >
                  <span className="conv-line">
                    <span className={`conv-agent ${h.agent}`}>{agentLabel(h.agent)}</span>
                    <span className="conv-title">
                      <Marked text={h.title} terms={terms} />
                    </span>
                    <span className="conv-ago">{formatAgo(h.at, now)}</span>
                  </span>
                  {h.snippet && h.snippet !== h.title && (
                    <span className="conv-snippet">
                      <Marked text={h.snippet} terms={terms} />
                    </span>
                  )}
                  <span className="conv-line conv-where">
                    <span className="conv-dir">
                      <Marked text={folder(h.cwd)} terms={terms} />
                    </span>
                    {h.matches > 1 && <span>{h.matches} matches</span>}
                    {h.paneId && <span className="dir-tag">open</span>}
                    {h.gone && <span className="conv-gone">folder gone</span>}
                  </span>
                </li>
              ))}
            </ul>
            <div className="conv-progress" role="status">
              {progressLabel(found, terms.length > 0)}
            </div>
          </div>
          <div className="conv-preview" ref={previewRef}>
            {hit && (
              <div className="conv-preview-head">
                <span className="conv-dir" title={hit.cwd}>
                  {hit.cwd}
                </span>
                <button
                  type="button"
                  tabIndex={-1}
                  className="primary"
                  disabled={blocker !== null}
                  title={blocker ?? undefined}
                  onClick={() => open(hit, 'tab')}
                >
                  {hit.paneId ? 'Go to its pane' : 'Resume'}
                </button>
              </div>
            )}
            {hit && blocker && <p className="conv-note">{blocker}.</p>}
            {hit?.agent === 'agy' && (
              <p className="conv-note">
                Antigravity CLI logs only what you typed, so its replies aren&apos;t here.
              </p>
            )}
            {shown && shown.offset > 0 && (
              <p className="conv-note">{shown.offset} earlier messages not shown.</p>
            )}
            {shown?.messages.map((m, i) => {
              const at = shown.offset + i
              const match = terms.length > 0 && at === hitIndex
              return (
                <div
                  key={at}
                  ref={at === hitIndex ? matchRef : undefined}
                  className={`conv-message ${m.role}${match ? ' match' : ''}`}
                >
                  <div className="conv-who">
                    {m.role === 'user' ? 'You' : hit ? agentLabel(hit.agent) : ''}
                    {m.at !== null && <span>{turnTime(m.at, now)}</span>}
                  </div>
                  <div className="conv-text">
                    <Marked text={m.text} terms={terms} />
                  </div>
                </div>
              )
            })}
            {shown && shown.offset + shown.messages.length < shown.total && (
              <p className="conv-note">
                {shown.total - shown.offset - shown.messages.length} later messages not shown.
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
