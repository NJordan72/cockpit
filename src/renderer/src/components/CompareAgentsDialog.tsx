import { useEffect, useRef, useState } from 'react'
import { compareName, MAX_COMPARE, MIN_COMPARE } from '@shared/compare'
import type { Preset } from '@shared/config'
import { validBranch } from '@shared/tasks'
import { agentPresets } from '../agentSessions'
import { defaultComparePresets } from '../handoff/model'
import { RepoField } from '../tasks/RepoField'

export interface CompareChoice {
  /** One preset per agent, in the order they're laid out. */
  presetIds: string[]
  cwd: string
  prompt: string
  /** Names each agent's branch and worktree; null runs them all in `cwd` itself. */
  name: string | null
}

interface Props {
  presets: Preset[]
  /** Preset of the focused pane, used to pick the first agent. */
  focusedPresetId: string | null
  /** Directory suggested by default (usually the focused pane's cwd). */
  initialDir: string
  /** Starts them. What comes back is why it couldn't, which keeps the dialog up. */
  onCompare: (choice: CompareChoice) => Promise<string | null>
  onCancel: () => void
}

/**
 * Gives one prompt to two to four agents, side by side in a new tab. Each
 * works in a worktree of its own unless that's turned off, so they don't
 * edit the same files.
 */
export function CompareAgentsDialog({
  presets,
  focusedPresetId,
  initialDir,
  onCompare,
  onCancel
}: Props): React.JSX.Element {
  const [worktrees, setWorktrees] = useState(true)
  const agents = agentPresets(presets)
  const all = agents.length > 0 ? agents : presets
  // Worktrees are on this machine, so an agent on another can't have one.
  const pool = worktrees ? all.filter((p) => !p.host) : all
  const [chosen, setChosen] = useState<string[]>(
    () => defaultComparePresets(presets, focusedPresetId) ?? []
  )
  const presetIds = chosen.map((id) => (pool.some((p) => p.id === id) ? id : (pool[0]?.id ?? '')))
  const [cwd, setCwd] = useState(initialDir)
  const [prompt, setPrompt] = useState('')
  /** Null follows the prompt. */
  const [typedName, setTypedName] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const promptRef = useRef<HTMLTextAreaElement>(null)

  // Once it opens, and when starting them failed: a disabled field loses the focus.
  useEffect(() => {
    if (!busy) promptRef.current?.focus()
  }, [busy])

  const name = (typedName ?? compareName(prompt)).trim()
  const nameOk = !worktrees || (!name.includes('/') && validBranch(`compare/${name}/agent`))
  const canSubmit =
    !busy && presetIds.every(Boolean) && cwd.trim() !== '' && prompt.trim() !== '' && nameOk

  const submit = async (): Promise<void> => {
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    const failed = await onCompare({
      presetIds,
      cwd: cwd.trim(),
      prompt: prompt.trim(),
      name: worktrees ? name : null
    })
    // Started, so the dialog is gone.
    if (failed === null) return
    setBusy(false)
    setError(failed)
  }

  const change = (fn: () => void): void => {
    fn()
    setError(null)
  }

  /** For buttons that can go with what they did. Esc only works with the focus in here. */
  const changeAgents = (next: string[]): void => {
    change(() => setChosen(next))
    promptRef.current?.focus()
  }

  return (
    <div className="picker-backdrop" onMouseDown={busy ? undefined : onCancel}>
      <form
        className="secret-prompt task-dialog compare-dialog"
        role="dialog"
        aria-label="Compare agents"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !busy) {
            e.preventDefault()
            onCancel()
          }
        }}
      >
        <div className="task-dialog-head">
          <span className="secret-title">Compare agents</span>
          {chosen.length < MAX_COMPARE && (
            <button
              type="button"
              className="compare-add"
              disabled={busy}
              onClick={() => {
                const unused = pool.find((p) => !presetIds.includes(p.id)) ?? pool[0]
                if (unused) changeAgents([...chosen, unused.id])
              }}
            >
              + Add agent
            </button>
          )}
        </div>

        {presetIds.map((id, i) => (
          <div className="compare-row" key={i}>
            <span className="secret-label compare-side">{i + 1}</span>
            <div className="picker-presets" role="radiogroup" aria-label={`Agent ${String(i + 1)}`}>
              {pool.map((p) => (
                <button
                  type="button"
                  key={p.id}
                  role="radio"
                  aria-checked={p.id === id}
                  className={p.id === id ? 'on' : ''}
                  disabled={busy}
                  onClick={() =>
                    change(() => setChosen(chosen.map((c, j) => (j === i ? p.id : c))))
                  }
                >
                  {p.name}
                </button>
              ))}
            </div>
            {chosen.length > MIN_COMPARE && (
              <button
                type="button"
                className="compare-remove"
                aria-label={`Remove agent ${String(i + 1)}`}
                title="Remove"
                disabled={busy}
                onClick={() => changeAgents(chosen.filter((_, j) => j !== i))}
              >
                ×
              </button>
            )}
          </div>
        ))}

        <label className="secret-label" htmlFor="compare-cwd">
          {worktrees ? 'Repository' : 'Directory'}
        </label>
        <RepoField
          id="compare-cwd"
          value={cwd}
          disabled={busy}
          onChange={(dir) => change(() => setCwd(dir))}
        />

        <label className="secret-label" htmlFor="compare-prompt">
          Prompt
        </label>
        <textarea
          id="compare-prompt"
          ref={promptRef}
          className="picker-input task-prompt"
          rows={4}
          spellCheck={false}
          placeholder="Prompt sent to every agent"
          value={prompt}
          disabled={busy}
          onChange={(e) => change(() => setPrompt(e.target.value))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void submit()
            }
          }}
        />

        <label className="settings-check compare-worktrees">
          <input
            type="checkbox"
            checked={worktrees}
            disabled={busy}
            onChange={(e) => change(() => setWorktrees(e.target.checked))}
          />
          <span>Give each agent a worktree of its own</span>
        </label>
        {worktrees && (
          <>
            <label className="secret-label" htmlFor="compare-name">
              Name
            </label>
            <input
              id="compare-name"
              className={`picker-input${name && !nameOk ? ' invalid' : ''}`}
              spellCheck={false}
              autoComplete="off"
              placeholder="from the prompt"
              value={typedName ?? name}
              disabled={busy}
              onChange={(e) => change(() => setTypedName(e.target.value))}
            />
          </>
        )}

        <p className="secret-hint">
          {error ? (
            <span className="task-error">{error}</span>
          ) : busy ? (
            'Fetching and making the worktrees…'
          ) : worktrees ? (
            <>
              Each starts from the remote&apos;s default branch, on{' '}
              <code>compare/{name || '<name>'}/&lt;agent&gt;</code>. Right-click the one you like in
              the Tasks panel to keep it and discard the others.
            </>
          ) : (
            'They all work in this directory, so use it for questions rather than edits.'
          )}
        </p>

        <div className="secret-actions">
          <button type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!canSubmit}>
            Compare <kbd>⏎</kbd>
          </button>
        </div>
      </form>
    </div>
  )
}
