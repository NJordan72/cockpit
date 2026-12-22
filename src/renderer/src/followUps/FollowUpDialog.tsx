import { useEffect, useMemo, useRef, useState } from 'react'
import { firstLine, type FollowUpAction, type FollowUpQueue } from '@shared/followUps'
import type { PaneSession } from '@shared/ipc'
import { followUpHint, followUpTargets, submitLabel, targetName, type Queues } from './model'

interface Props {
  sessions: readonly PaneSession[]
  /** The pane it was opened for. */
  paneId: string | null
  onClose: () => void
}

/**
 * Queues a prompt for one or more agents, each sent when that agent's turn
 * finishes. With one agent picked, it also shows what's waiting for it.
 */
export function FollowUpDialog({ sessions, paneId, onClose }: Props): React.JSX.Element {
  const api = window.cockpit
  const targets = useMemo(() => followUpTargets(sessions, paneId), [sessions, paneId])
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => {
    const first = followUpTargets(sessions, paneId)[0]
    return new Set(first ? [first.id] : [])
  })
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [queues, setQueues] = useState<Queues>(new Map())
  const textRef = useRef<HTMLTextAreaElement>(null)
  /** Enter twice in a row mustn't queue it twice. */
  const adding = useRef(false)

  const picked = targets.filter((t) => chosen.has(t.id))
  const waiting = picked.length === 1 ? queues.get(picked[0]?.id ?? '') : undefined
  const canSubmit = picked.length > 0 && text.trim() !== ''
  /** What a queue waits for depends on what its agent is doing. */
  const states = targets.map((t) => `${t.id} ${t.status}`).join('\n')

  useEffect(() => {
    textRef.current?.focus()
  }, [])

  useEffect(() => {
    let cancelled = false
    const put = (q: FollowUpQueue): void => {
      if (!cancelled) setQueues((all) => new Map(all).set(q.paneId, q))
    }
    const off = api.followUps.onChange(put)
    for (const line of states.split('\n').filter(Boolean)) {
      void api.followUps.get(line.slice(0, line.indexOf(' '))).then(put)
    }
    return () => {
      cancelled = true
      off()
    }
  }, [api, states])

  const toggle = (id: string): void => {
    setError(null)
    setChosen((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })
    textRef.current?.focus()
  }

  /** The button can go with what it did, and Esc only works with the focus in here. */
  const act = (q: FollowUpQueue, action: FollowUpAction, id?: string): void => {
    api.followUps.act(q.paneId, action, id)
    textRef.current?.focus()
  }

  /** `more`: stay open for the next one. */
  const submit = async (more: boolean): Promise<void> => {
    if (!canSubmit || adding.current) return
    adding.current = true
    const results = await Promise.all(
      picked.map(async (target) => ({ target, r: await api.followUps.add(target.id, text) }))
    ).finally(() => {
      adding.current = false
    })
    const failed = results.flatMap(({ target, r }) => (r.ok ? [] : [{ target, error: r.error }]))
    if (failed.length > 0) {
      // The others have it, so another try is only for these.
      setChosen(new Set(failed.map((f) => f.target.id)))
      setError(failed.map((f) => `${targetName(f.target)}: ${f.error}`).join('. '))
      return
    }
    if (!more) {
      onClose()
      return
    }
    setText('')
    setError(null)
    textRef.current?.focus()
  }

  return (
    <div className="picker-backdrop" onMouseDown={onClose}>
      <form
        className="secret-prompt task-dialog follow-up-dialog"
        role="dialog"
        aria-label="Follow up"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          void submit(false)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onClose()
          }
        }}
      >
        <div className="task-dialog-head">
          <span className="secret-title">Follow up</span>
          <span className="picker-hint">⏎ queue · ⌘⏎ queue and add another</span>
        </div>

        {targets.length === 0 ? (
          <p className="secret-hint">No agent is running.</p>
        ) : (
          <div className="follow-up-targets" role="group" aria-label="Agents">
            {targets.map((t) => (
              <button
                key={t.id}
                type="button"
                aria-pressed={chosen.has(t.id)}
                className={chosen.has(t.id) ? 'on' : undefined}
                title={t.title ?? t.cwd}
                onClick={() => toggle(t.id)}
              >
                <span className={`status-dot ${t.status}`} />
                {targetName(t)}
              </button>
            ))}
          </div>
        )}

        {waiting && waiting.items.length > 0 && (
          <div className="follow-up-queue">
            {(waiting.paused ?? waiting.waiting) && (
              <div className={`follow-up-state${waiting.paused ? ' paused' : ''}`}>
                <span>
                  {waiting.paused ? `Held back: ${waiting.paused}.` : `${waiting.waiting ?? ''}.`}
                </span>
                {waiting.paused && (
                  <button type="button" onClick={() => act(waiting, 'resume')}>
                    Carry on
                  </button>
                )}
              </div>
            )}
            <ol>
              {waiting.items.map((item) => (
                <li key={item.id}>
                  <span className="follow-up-text" title={item.text}>
                    {firstLine(item.text)}
                  </span>
                  <button
                    type="button"
                    disabled={waiting.stuck !== null}
                    title={
                      waiting.stuck
                        ? `${waiting.stuck}.`
                        : 'Type it in now, without waiting for the turn to finish'
                    }
                    onClick={() => act(waiting, 'sendNow', item.id)}
                  >
                    Send now
                  </button>
                  <button
                    type="button"
                    aria-label="Remove"
                    title="Remove"
                    onClick={() => act(waiting, 'remove', item.id)}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ol>
          </div>
        )}

        <textarea
          ref={textRef}
          className="picker-input task-prompt"
          rows={4}
          spellCheck={false}
          aria-label="Prompt"
          placeholder="What to do next: a prompt, or a command such as /code-review"
          value={text}
          disabled={targets.length === 0}
          onChange={(e) => {
            setText(e.target.value)
            setError(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void submit(e.metaKey)
            }
          }}
        />
        <p className="secret-hint">
          {error ? <span className="task-error">{error}</span> : followUpHint(picked, queues)}
        </p>
        <div className="secret-actions">
          <button type="button" onClick={onClose}>
            Close
          </button>
          <button type="submit" className="primary" disabled={!canSubmit}>
            {submitLabel(picked, queues)} <kbd>⏎</kbd>
          </button>
        </div>
      </form>
    </div>
  )
}
