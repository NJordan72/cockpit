import type { GitStatus } from '@shared/activity'
import type { Preset } from '@shared/config'
import type { MenuItem, PaneSession } from '@shared/ipc'
import { turnChange, turnLabel, type TurnInfo } from '@shared/turns'
import { useNow } from '../activity/useActivity'
import { handoffChoices, handoffMenuItems, type AgentHandoffTarget } from '../handoff/model'
import { turnDot, turnMeta, turnTooltip } from './model'

export interface TurnActions {
  /** Open the diff review pane on one turn. */
  onReview: (turn: TurnInfo) => void
  /** Send a prompt about a turn to another agent. */
  onHandOff: (prompt: string, target: AgentHandoffTarget) => Promise<boolean>
}

interface Props extends TurnActions {
  session: PaneSession
  git: GitStatus | null | undefined
  /** The checkout's turns, newest first. */
  turns: readonly TurnInfo[]
  /** config.json's `turns`. */
  enabled: boolean
  /** The turn a review pane on screen shows. */
  shown: string | null
  presets: readonly Preset[]
  sessions: readonly PaneSession[]
  /** The pane is in this window, so a split can open beside it. */
  canSplit: boolean
}

/** What each turn in the focused pane's checkout changed, whichever pane it ran in. */
export function TurnsView({
  session,
  git,
  turns,
  enabled,
  shown,
  presets,
  sessions,
  canSplit,
  onReview,
  onHandOff
}: Props): React.JSX.Element {
  const now = useNow(turns.some((t) => t.endedAt === null) ? 1000 : 60_000)
  const api = window.cockpit

  const menu = async (turn: TurnInfo): Promise<void> => {
    const readable = !turn.error
    const changed = readable && turn.stat?.files !== 0
    const groups = changed
      ? handoffChoices({
          sourcePaneId: turn.paneId,
          sourceCwd: turn.root,
          sourcePresetId: sessions.find((s) => s.id === turn.paneId)?.presetId ?? null,
          sessions,
          // A new agent opens in this checkout, so one that runs elsewhere can't.
          presets: presets.filter((p) => !p.host),
          canSplit: canSplit && sessions.some((s) => s.id === turn.paneId)
        })
      : []
    const handoff = groups.length > 0 ? handoffMenuItems(groups, 'review') : null
    const items: MenuItem[] = [
      { id: 'show', label: 'Show changes', enabled: readable },
      ...(handoff ? [{ label: 'Ask another agent to review', submenu: handoff.items }] : []),
      ...(turn.prompt && turn.kind === 'turn' ? [{ id: 'copy', label: 'Copy prompt' }] : []),
      { type: 'separator' },
      {
        id: 'restore',
        label: `Put files back to before this ${turn.kind}…`,
        enabled: turn.restorable && turn.endedAt !== null
      }
    ]
    const chosen = await api.menu(items)
    const target = chosen === null ? undefined : handoff?.targets.get(chosen)
    if (target) {
      const prompt = await api.turns.reviewPrompt(turn.id)
      if (prompt) await onHandOff(prompt, target)
    } else if (chosen === 'show') onReview(turn)
    else if (chosen === 'copy' && turn.prompt) api.clipboard.writeText(turn.prompt)
    else if (chosen === 'restore') void api.turns.restore(turn.id)
  }

  if (turns.length === 0) {
    return (
      <div className="activity-scroll">
        <p className="activity-empty">
          {!enabled
            ? 'Turns are off. Turn them on in Settings > General.'
            : session.agent === null
              ? `Turns show what an agent changed, prompt by prompt. This pane runs ${session.name}.`
              : git === null
                ? 'Turns need a git repository to compare files in.'
                : 'No turns yet. Each prompt adds one, with what changed while the agent worked on it.'}
        </p>
      </div>
    )
  }
  return (
    <div className="activity-scroll">
      <ul className="activity-list">
        {turns.map((t) => (
          <li key={t.id}>
            <button
              type="button"
              tabIndex={-1}
              className={`turn-row${t.stat?.files === 0 ? ' unchanged' : ''}${t.id === shown ? ' shown' : ''}`}
              aria-current={t.id === shown}
              title={turnTooltip(t)}
              disabled={t.error !== null}
              // The terminal keeps the keyboard.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onReview(t)}
              onContextMenu={(e) => {
                e.preventDefault()
                void menu(t)
              }}
            >
              {t.kind === 'restore' ? (
                <span className="turn-mark" aria-hidden>
                  ↺
                </span>
              ) : (
                <span className={`status-dot ${turnDot(t)}`} />
              )}
              <span className="turn-main">
                <span className="turn-prompt">{turnLabel(t)}</span>
                <span className="turn-meta">{turnMeta(t, session.id, now)}</span>
              </span>
              <span className="file-lines">
                {t.stat && t.stat.files > 0 ? (
                  <>
                    <span className="turn-files">
                      {t.stat.files} {t.stat.files === 1 ? 'file' : 'files'}
                    </span>{' '}
                    <span className="added">+{t.stat.added}</span>{' '}
                    <span className="removed">−{t.stat.removed}</span>
                  </>
                ) : (
                  <span className="turn-files">{turnChange(t)}</span>
                )}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
