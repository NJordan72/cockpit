import { useState } from 'react'
import type { MenuItem } from '@shared/ipc'
import { roundTitle } from '@shared/teamRounds'
import {
  distinctHarnesses,
  formatMemberConfig,
  harnessShortLabel,
  teamLeader,
  type TeamMemberView,
  type TeamView
} from '@shared/teams'
import { STATUS_LABEL } from '../sessions'

interface Props {
  teams: readonly TeamView[]
  onNew: () => void
  /** Opens the New agent team dialog filled in from `team`. */
  onNewFrom: (team: TeamView) => void
  onReveal: (paneId: string) => void
  onOpenBoard: (team: TeamView, where: 'tab' | 'row') => void
  onReopenMember: (team: TeamView, member: TeamMemberView) => void
}

function memberStatusLabel(m: TeamMemberView): string {
  if (m.status === 'offline') return 'offline'
  if (m.standby) return 'sitting out'
  return m.joins === 'stranger' ? `stranger · ${STATUS_LABEL[m.status]}` : STATUS_LABEL[m.status]
}

function memberDot(m: TeamMemberView): string {
  return m.status === 'offline' ? 'exited' : m.status
}

/** Sidebar panel listing cross-harness teams, their live rosters, and quick board controls. */
export function TeamsPanel({
  teams,
  onNew,
  onNewFrom,
  onReveal,
  onOpenBoard,
  onReopenMember
}: Props): React.JSX.Element {
  const api = window.cockpit
  const [composeTeamId, setComposeTeamId] = useState<string | null>(null)
  const [composeTarget, setComposeTarget] = useState<string>('all')
  const [composeKind, setComposeKind] = useState<'post' | 'directive'>('directive')
  const [composeBody, setComposeBody] = useState('')
  const [error, setError] = useState<string | null>(null)

  const openQuickSteer = (team: TeamView, target: string, kind: 'post' | 'directive'): void => {
    setComposeTeamId(team.id)
    setComposeTarget(target)
    setComposeKind(kind)
    setError(null)
  }

  const sendQuick = async (team: TeamView): Promise<void> => {
    const text = composeBody.trim()
    if (!text) return
    setError(null)
    const to = composeTarget === 'none' ? [] : [composeTarget]
    const res = await api.teams.post({
      teamId: team.id,
      body: text,
      to,
      kind: composeKind
    })
    if (!res.ok) {
      setError(res.error)
      return
    }
    setComposeBody('')
    setComposeTeamId(null)
  }

  const memberMenu = async (team: TeamView, member: TeamMemberView): Promise<void> => {
    const items: MenuItem[] = [
      ...(member.paneId && member.status !== 'offline'
        ? [{ id: 'focus', label: `Focus @${member.id}` }]
        : [{ id: 'reopen', label: `Reopen @${member.id}` }]),
      { id: 'steer', label: `Steer @${member.id}…`, enabled: team.status !== 'stopped' },
      {
        id: 'nudge',
        label: `Nudge @${member.id}`,
        enabled:
          team.status === 'active' &&
          Boolean(member.paneId) &&
          (member.status === 'idle' || member.status === 'done')
      },
      { type: 'separator' },
      {
        id: 'leader',
        label: 'Make team leader',
        enabled:
          member.role !== 'leader' && member.joins !== 'stranger' && team.status !== 'stopped'
      },
      { id: 'instructions', label: 'Open instructions in editor' },
      { id: 'copy-cwd', label: 'Copy workspace path' }
    ]
    const chosen = await api.menu(items)
    if (!chosen) return
    if (chosen === 'focus' && member.paneId) onReveal(member.paneId)
    else if (chosen === 'reopen') onReopenMember(team, member)
    else if (chosen === 'steer') openQuickSteer(team, member.id, 'directive')
    else if (chosen === 'nudge') {
      const r = await api.teams.nudge(team.id, member.id)
      if (!r.ok) setError(r.error)
    } else if (chosen === 'leader') {
      const r = await api.teams.setLeader(team.id, member.id)
      if (!r.ok) setError(r.error)
    } else if (chosen === 'instructions') {
      api.editor.openFile(`${team.dir}/instructions/${member.id}.md`)
    } else if (chosen === 'copy-cwd') {
      api.clipboard.writeText(member.cwd)
    }
  }

  const teamMenu = async (team: TeamView): Promise<void> => {
    const items: MenuItem[] = [
      { id: 'board-tab', label: 'Open board in tab' },
      { id: 'board-split', label: 'Open board in split' },
      { id: 'broadcast', label: 'Message / steer team…', enabled: team.status !== 'stopped' },
      { type: 'separator' },
      team.status === 'active'
        ? { id: 'pause', label: 'Pause auto-delivery' }
        : {
            id: 'resume',
            label: 'Resume team',
            enabled: team.status === 'paused' || team.status === 'completed'
          },
      { id: 'complete', label: 'Mark goal complete', enabled: team.status !== 'completed' },
      { id: 'stop', label: 'Stop team', enabled: team.status !== 'stopped' },
      { type: 'separator' },
      { id: 'new-from', label: 'New team from this one…' },
      { type: 'separator' },
      { id: 'open-board-md', label: 'Open BOARD.md in editor' },
      { id: 'copy-board-path', label: 'Copy BOARD.md path' },
      { type: 'separator' },
      { id: 'remove', label: 'Remove team', enabled: team.status !== 'active' }
    ]
    const chosen = await api.menu(items)
    if (!chosen) return
    if (chosen === 'board-tab') onOpenBoard(team, 'tab')
    else if (chosen === 'board-split') onOpenBoard(team, 'row')
    else if (chosen === 'broadcast') openQuickSteer(team, 'all', 'post')
    else if (chosen === 'new-from') onNewFrom(team)
    else if (chosen === 'open-board-md') api.editor.openFile(team.boardPath)
    else if (chosen === 'copy-board-path') api.clipboard.writeText(team.boardPath)
    else if (
      chosen === 'pause' ||
      chosen === 'resume' ||
      chosen === 'complete' ||
      chosen === 'stop' ||
      chosen === 'remove'
    ) {
      const r = await api.teams.act(team.id, chosen)
      if (!r.ok) setError(r.error)
    }
  }

  return (
    <div className="tasks teams-panel">
      <div className="activity-toolbar">
        <button type="button" tabIndex={-1} className="activity-chip" onClick={onNew}>
          + New team
        </button>
      </div>
      {error && <p className="team-inline-error">{error}</p>}
      {teams.length === 0 ? (
        <p className="activity-empty">
          No teams yet. Launch agents across Claude Code, Codex, and Antigravity CLI with a shared
          goal, a delegated leader, and a live message board.
        </p>
      ) : (
        <ol className="prs-list">
          {teams.map((team) => {
            const leader = teamLeader(team.members)
            const harnesses = distinctHarnesses(team.members)
            const recent = team.messages.slice(-2)
            return (
              <li key={team.id} className="run team-card">
                <div
                  className="team-head"
                  onContextMenu={(e) => {
                    e.preventDefault()
                    void teamMenu(team)
                  }}
                >
                  <div className="team-head-row">
                    <button
                      type="button"
                      tabIndex={-1}
                      className="prs-title run-title team-title-btn"
                      title={`${team.title}\nClick to open shared board`}
                      onClick={() => onOpenBoard(team, 'tab')}
                    >
                      {team.title}
                    </button>
                    <span className={`task-pr team-status-chip status-${team.status}`}>
                      {team.status}
                    </span>
                    {team.yolo && (
                      <span
                        className="task-pr team-yolo-chip"
                        title="YOLO mode: tool approval prompts are skipped"
                      >
                        YOLO
                      </span>
                    )}
                    <button
                      type="button"
                      tabIndex={-1}
                      className="activity-chip"
                      title="Open shared message board in split"
                      onClick={() => onOpenBoard(team, 'row')}
                    >
                      Board
                    </button>
                    <button
                      type="button"
                      tabIndex={-1}
                      className="prs-refresh"
                      title="More"
                      onClick={() => void teamMenu(team)}
                    >
                      ⋯
                    </button>
                  </div>
                  <div className="team-meta">
                    {team.members.length} agents · {harnesses}{' '}
                    {harnesses === 1 ? 'harness' : 'harnesses'} · ★ @{leader?.id ?? '?'} ·{' '}
                    {team.messageCount} {team.messageCount === 1 ? 'msg' : 'msgs'}
                  </div>
                </div>

                {team.asking !== undefined && team.status !== 'stopped' ? (
                  <button
                    type="button"
                    tabIndex={-1}
                    className="team-panel-asking"
                    onClick={() => onOpenBoard(team, 'tab')}
                  >
                    Waiting for your answer
                  </button>
                ) : (
                  roundTitle(team) && <div className="team-meta">{roundTitle(team)}</div>
                )}

                <p className="team-goal-preview" title={team.goal}>
                  {team.goal}
                </p>

                <ol className="run-items">
                  {team.members.map((m) => {
                    const cfg = formatMemberConfig(m)
                    return (
                      <li key={m.id}>
                        <button
                          type="button"
                          tabIndex={-1}
                          className="prs-row task-row run-row team-member-row"
                          title={
                            m.paneId && m.status !== 'offline'
                              ? `@${m.id} (${m.role}, ${harnessShortLabel(m.harness)}${cfg ? `, ${cfg}` : ''}) — click to focus, right-click for actions`
                              : `@${m.id} is offline${cfg ? ` (${cfg})` : ''} — click to reopen pane`
                          }
                          onClick={() => {
                            if (m.paneId && m.status !== 'offline') onReveal(m.paneId)
                            else onReopenMember(team, m)
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault()
                            void memberMenu(team, m)
                          }}
                        >
                          <span className={`status-dot ${memberDot(m)}`} />
                          <span className="prs-title team-member-label">
                            {m.role === 'leader' && (
                              <span className="team-leader-star" title="Team leader">
                                ★
                              </span>
                            )}
                            @{m.id}
                            <span className={`team-harness-pill harness-${m.harness}`}>
                              {harnessShortLabel(m.harness)}
                            </span>
                          </span>
                          <span className="team-member-right">
                            {m.pendingCount > 0 && (
                              <span className="team-unread-badge" title="Unread board messages">
                                {m.pendingCount}
                              </span>
                            )}
                            <span className="prs-meta">{memberStatusLabel(m)}</span>
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ol>

                {recent.length > 0 && (
                  <div className="team-recent-feed">
                    {recent.map((msg) => (
                      <div key={msg.id} className={`team-recent-item kind-${msg.kind}`}>
                        <span className="team-recent-from">
                          {msg.from === 'user' || msg.from === 'system' ? msg.from : `@${msg.from}`}
                        </span>
                        <span className="team-recent-body">{msg.body}</span>
                      </div>
                    ))}
                  </div>
                )}

                {composeTeamId === team.id && (
                  <form
                    className="team-quick-compose"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void sendQuick(team)
                    }}
                  >
                    <div className="team-quick-row">
                      <select
                        className="picker-input"
                        value={composeKind}
                        onChange={(e) => setComposeKind(e.target.value as 'post' | 'directive')}
                      >
                        <option value="directive">Steer</option>
                        <option value="post">Message</option>
                      </select>
                      <select
                        className="picker-input"
                        value={composeTarget}
                        onChange={(e) => setComposeTarget(e.target.value)}
                      >
                        <option value="all">@all</option>
                        {team.members.map((m) => (
                          <option key={m.id} value={m.id}>
                            @{m.id}
                            {m.role === 'leader' ? ' ★' : ''}
                          </option>
                        ))}
                        <option value="none">Board note</option>
                      </select>
                      <button
                        type="button"
                        className="icon"
                        title="Close"
                        onClick={() => setComposeTeamId(null)}
                      >
                        ×
                      </button>
                    </div>
                    <div className="team-quick-row">
                      <input
                        className="picker-input"
                        type="text"
                        autoFocus
                        placeholder="Directive or message…"
                        value={composeBody}
                        onChange={(e) => setComposeBody(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="activity-chip"
                        disabled={!composeBody.trim()}
                      >
                        Send
                      </button>
                    </div>
                  </form>
                )}
              </li>
            )
          })}
        </ol>
      )}
    </div>
  )
}
