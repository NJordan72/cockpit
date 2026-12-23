import { useEffect, useMemo, useRef, useState } from 'react'
import type { PaneNode } from '@shared/config'
import type { MenuItem } from '@shared/ipc'
import { currentRound, roundProgress, roundTitle, sitsOut } from '@shared/teamRounds'
import {
  distinctHarnesses,
  formatMemberConfig,
  harnessLabel,
  harnessShortLabel,
  renderBoardMarkdown,
  teamLeader,
  type BoardMessage,
  type TeamDeliveryMode,
  type TeamMemberView,
  type TeamView
} from '@shared/teams'
import { Markdown } from '../activity/Markdown'
import { ago } from '../prs/model'
import { STATUS_LABEL } from '../sessions'

interface Props {
  pane: PaneNode & { teamBoard: string }
  team: TeamView | null
  focused: boolean
  visible: boolean
  onFocus: () => void
  onTitle: (title: string) => void
  onRevealPane: (paneId: string) => void
  onReopenMember: (team: TeamView, member: TeamMemberView) => void
}

type FeedFilter = 'all' | 'directives' | 'reports' | `member:${string}`

const openLink = (href: string): void => window.cockpit.web.openExternal(href)

function kindBadge(kind: BoardMessage['kind']): { label: string; cls: string } | null {
  switch (kind) {
    case 'directive':
      return { label: 'Directive', cls: 'directive' }
    case 'report':
      return { label: 'Report', cls: 'report' }
    case 'blocker':
      return { label: 'Blocker', cls: 'blocker' }
    case 'status':
      return { label: 'Status', cls: 'status' }
    case 'complete':
      return { label: 'Completed', cls: 'complete' }
    case 'question':
      return { label: 'For you', cls: 'question' }
    case 'round':
      return { label: 'Round', cls: 'round' }
    case 'system':
      return { label: 'System', cls: 'system' }
    case 'post':
      return null
  }
}

/**
 * Full interactive shared message board pane for a cross-harness agent team.
 * Shows the goal, every agent's harness and live status, a filterable Markdown
 * message timeline, and a composer for posting or steering any agent.
 */
export function TeamBoardPane({
  pane,
  team,
  focused,
  visible,
  onFocus,
  onTitle,
  onRevealPane,
  onReopenMember
}: Props): React.JSX.Element {
  const api = window.cockpit
  const [filter, setFilter] = useState<FeedFilter>('all')
  const [goalExpanded, setGoalExpanded] = useState(true)
  const [kind, setKind] = useState<'post' | 'directive'>('post')
  const [target, setTarget] = useState<string>('all')
  const [replyTo, setReplyTo] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [completing, setCompleting] = useState(false)
  const [summaryDraft, setSummaryDraft] = useState('')
  const [answerDraft, setAnswerDraft] = useState('')
  // Where the answer to the leader's question leads, once picked: a round, or 'stay'.
  const [answerTo, setAnswerTo] = useState<string | null>(null)
  const feedRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const titleRef = useRef(onTitle)
  useEffect(() => {
    titleRef.current = onTitle
  })

  const teamTitle = team?.title
  useEffect(() => {
    if (teamTitle) titleRef.current(teamTitle)
  }, [teamTitle])

  // Auto-scroll message feed to bottom when new messages arrive and user is near the bottom.
  const msgCount = team?.messages.length ?? 0
  useEffect(() => {
    const el = feedRef.current
    if (!el || !visible) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120
    if (nearBottom || msgCount <= 2) {
      el.scrollTop = el.scrollHeight
    }
  }, [msgCount, visible, filter])

  const filteredMessages = useMemo(() => {
    if (!team) return []
    return team.messages.filter((m) => {
      if (filter === 'all') return true
      if (filter === 'directives') return m.kind === 'directive'
      if (filter === 'reports')
        return m.kind === 'report' || m.kind === 'blocker' || m.kind === 'complete'
      if (filter.startsWith('member:')) {
        const handle = filter.slice('member:'.length)
        return m.from === handle || m.to.includes(handle)
      }
      return true
    })
  }, [team, filter])

  if (!team) {
    return (
      <div className={`pr-pane team-board-pane${focused ? ' focused' : ''}`} onMouseDown={onFocus}>
        <div className="team-board-empty">
          <p>
            Team <code>{pane.teamBoard}</code> was not found or has been removed.
          </p>
        </div>
      </div>
    )
  }

  const leader = teamLeader(team.members)
  const harnessCount = distinctHarnesses(team.members)

  const send = async (): Promise<void> => {
    const body = draft.trim()
    if (!body || sending) return
    setSending(true)
    setError(null)
    const to = target === 'none' ? [] : [target]
    const res = await api.teams.post({
      teamId: team.id,
      body,
      to,
      kind,
      ...(replyTo !== null ? { replyTo } : {})
    })
    setSending(false)
    if (!res.ok) {
      setError(res.error)
      return
    }
    setDraft('')
    setReplyTo(null)
  }

  const rounds = team.rounds ?? []
  const at = team.round?.index ?? 0
  const now = currentRound(team)
  const question =
    team.asking === undefined ? null : team.messages.find((m) => m.seq === team.asking)
  const upNext = !now ? 'stay' : 'next'
  const goingTo = answerTo ?? upNext

  const answer = async (): Promise<void> => {
    if (sending) return
    setSending(true)
    setError(null)
    const res = await api.teams.answer({
      teamId: team.id,
      body: answerDraft.trim(),
      to:
        goingTo === 'stay'
          ? null
          : goingTo === 'next' || goingTo === 'again'
            ? goingTo
            : Number(goingTo)
    })
    setSending(false)
    if (!res.ok) {
      setError(res.error)
      return
    }
    setAnswerDraft('')
    setAnswerTo(null)
  }

  const goToRound = async (move: 'next' | 'again' | 'show'): Promise<void> => {
    setError(null)
    const res = await api.teams.round(team.id, move)
    if (!res.ok) setError(res.error)
  }

  const steerMember = (memberId: string): void => {
    setKind('directive')
    setTarget(memberId)
    setError(null)
    requestAnimationFrame(() => composerRef.current?.focus())
  }

  const memberMenu = async (member: TeamMemberView): Promise<void> => {
    const items: MenuItem[] = [
      ...(member.paneId && member.status !== 'offline'
        ? [{ id: 'focus', label: `Focus @${member.id}` }]
        : [{ id: 'reopen', label: `Reopen @${member.id}` }]),
      { id: 'steer', label: `Steer @${member.id}`, enabled: team.status !== 'stopped' },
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
        label: 'Promote to team leader',
        enabled:
          member.role !== 'leader' && member.joins !== 'stranger' && team.status !== 'stopped'
      },
      { id: 'instructions', label: 'Open instructions file' },
      { id: 'copy-cwd', label: 'Copy workspace path' }
    ]
    const chosen = await api.menu(items)
    if (!chosen) return
    if (chosen === 'focus' && member.paneId) onRevealPane(member.paneId)
    else if (chosen === 'reopen') onReopenMember(team, member)
    else if (chosen === 'steer') steerMember(member.id)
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

  const copyBoard = (): void => {
    const md = renderBoardMarkdown(
      {
        id: team.id,
        title: team.title,
        goal: team.goal,
        cwd: team.cwd,
        workspaceMode: team.workspaceMode,
        deliveryMode: team.deliveryMode,
        yolo: team.yolo,
        status: team.status,
        summary: team.summary,
        nextSeq: team.nextSeq,
        members: team.members,
        rounds: team.rounds,
        round: team.round,
        asking: team.asking,
        createdAt: team.createdAt,
        updatedAt: team.updatedAt,
        completedAt: team.completedAt
      },
      team.messages
    )
    api.clipboard.writeText(md)
  }

  const completeGoal = async (): Promise<void> => {
    const res = await api.teams.act(team.id, 'complete', summaryDraft.trim() || undefined)
    if (!res.ok) {
      setError(res.error)
      return
    }
    setCompleting(false)
    setSummaryDraft('')
  }

  return (
    <div className={`pr-pane team-board-pane${focused ? ' focused' : ''}`} onMouseDown={onFocus}>
      <header className="team-board-head">
        <div className="team-board-head-main">
          <span className="team-board-title">{team.title}</span>
          <span className={`task-pr team-status-chip status-${team.status}`}>{team.status}</span>
          {team.yolo && (
            <span
              className="task-pr team-yolo-chip"
              title="YOLO mode: tool approval prompts are skipped for built-in harnesses"
            >
              YOLO
            </span>
          )}
          <span className="team-board-meta">
            {team.members.length} agents · {harnessCount}{' '}
            {harnessCount === 1 ? 'harness' : 'harnesses'} ·{' '}
            {team.workspaceMode === 'worktrees' ? 'worktrees' : 'shared dir'}
          </span>
        </div>
        <div className="team-board-actions">
          <select
            className="picker-input team-delivery-select"
            aria-label="Message delivery mode"
            value={team.deliveryMode}
            disabled={team.status === 'stopped'}
            onChange={(e) => {
              void api.teams.setDelivery(team.id, e.target.value as TeamDeliveryMode)
            }}
          >
            <option value="auto">Auto-deliver</option>
            <option value="leader-only">Leader only</option>
            <option value="manual">Manual</option>
          </select>
          {team.status === 'active' ? (
            <button
              type="button"
              className="activity-chip"
              onClick={() => void api.teams.act(team.id, 'pause')}
            >
              Pause
            </button>
          ) : team.status === 'paused' || team.status === 'completed' ? (
            <button
              type="button"
              className="activity-chip"
              onClick={() => void api.teams.act(team.id, 'resume')}
            >
              Resume
            </button>
          ) : null}
          {team.status !== 'completed' && team.status !== 'stopped' && (
            <button
              type="button"
              className="activity-chip"
              onClick={() => setCompleting((v) => !v)}
            >
              Complete
            </button>
          )}
          <button
            type="button"
            className="activity-chip"
            title={team.boardPath}
            onClick={() => api.editor.openFile(team.boardPath)}
          >
            Open BOARD.md
          </button>
          <button type="button" className="activity-chip" onClick={copyBoard}>
            Copy
          </button>
        </div>
      </header>

      {completing && (
        <form
          className="team-complete-bar"
          onSubmit={(e) => {
            e.preventDefault()
            void completeGoal()
          }}
        >
          <input
            type="text"
            className="picker-input"
            autoFocus
            placeholder="Completion summary (optional)"
            value={summaryDraft}
            onChange={(e) => setSummaryDraft(e.target.value)}
          />
          <button type="submit" className="primary">
            Mark complete
          </button>
          <button type="button" onClick={() => setCompleting(false)}>
            Cancel
          </button>
        </form>
      )}

      <section className="team-board-goal">
        <button
          type="button"
          className="team-goal-toggle"
          onClick={() => setGoalExpanded((v) => !v)}
        >
          {goalExpanded ? '▾' : '▸'} Goal
          {leader && (
            <span className="team-goal-leader">
              · Leader: ★ @{leader.id} ({harnessLabel(leader.harness)})
            </span>
          )}
        </button>
        {goalExpanded && <p className="team-goal-text">{team.goal}</p>}
        {team.summary && (
          <div className="team-summary-banner">
            <strong>Completed:</strong> {team.summary}
          </div>
        )}
      </section>

      {rounds.length > 0 && (
        <section className="team-board-round" aria-label="Rounds">
          <div className="team-round-steps">
            {rounds.map((r, i) => (
              <span
                key={i}
                className={`team-round-step${i < at ? ' done' : i === at ? ' now' : ''}`}
                title={`${r.stop ? 'Ends with your answer.\n' : ''}${r.brief}`}
              >
                {i < at ? '✓ ' : ''}
                {r.name}
                {r.stop ? ' ◆' : ''}
              </span>
            ))}
          </div>
          <div className="team-round-now">
            <span>{[roundTitle(team), roundProgress(team)].filter(Boolean).join(' · ')}</span>
            {now && !question && team.status === 'active' && (
              <span className="team-round-actions">
                {now.round.mode === 'sealed' && !now.state.shown && (
                  <button
                    type="button"
                    className="activity-chip"
                    title="Put the answers that are in on the board, without waiting for the rest"
                    onClick={() => void goToRound('show')}
                  >
                    Show answers now
                  </button>
                )}
                <button
                  type="button"
                  className="activity-chip"
                  title="Run this round once more"
                  onClick={() => void goToRound('again')}
                >
                  Again
                </button>
                <button
                  type="button"
                  className="activity-chip"
                  title="End this round without waiting for the leader"
                  onClick={() => void goToRound('next')}
                >
                  {rounds[at + 1] ? 'Next round' : 'Finish rounds'}
                </button>
              </span>
            )}
          </div>
        </section>
      )}

      {question && team.status !== 'stopped' && (
        <form
          className="team-question"
          aria-label="Your answer"
          onSubmit={(e) => {
            e.preventDefault()
            void answer()
          }}
        >
          <div className="team-question-head">
            <strong>@{question.from} needs your answer.</strong> The team is waiting.
          </div>
          <div className="team-question-body">
            <Markdown text={question.body} onLink={openLink} />
          </div>
          <textarea
            className="picker-input team-composer-textarea"
            aria-label="Answer"
            rows={3}
            disabled={sending}
            placeholder="Your answer…"
            value={answerDraft}
            onChange={(e) => setAnswerDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                void answer()
              }
            }}
          />
          <div className="team-question-actions">
            {rounds.length > 0 && (
              <select
                className="picker-input"
                aria-label="Then"
                value={goingTo}
                disabled={sending}
                onChange={(e) => setAnswerTo(e.target.value)}
              >
                {now && (
                  <option value="next">
                    {rounds[at + 1]
                      ? `Go on to ${rounds[at + 1]?.name ?? ''}`
                      : 'Finish the rounds'}
                  </option>
                )}
                {now && <option value="again">Do {now.round.name} again</option>}
                {rounds.map((r, i) =>
                  i < at ? (
                    <option key={i} value={i}>
                      Go back to {r.name}
                    </option>
                  ) : null
                )}
                <option value="stay">Just answer</option>
              </select>
            )}
            <button
              type="submit"
              className="primary"
              disabled={sending || (goingTo === 'stay' && !answerDraft.trim())}
            >
              Answer <kbd>⌘⏎</kbd>
            </button>
          </div>
          {error && <p className="team-inline-error">{error}</p>}
        </form>
      )}

      <section className="team-board-roster" aria-label="Team agents">
        {team.members.map((m) => {
          const isLeader = m.role === 'leader'
          const live = Boolean(m.paneId) && m.status !== 'offline'
          const cfg = formatMemberConfig(m)
          return (
            <div
              key={m.id}
              className={`team-agent-card${isLeader ? ' leader' : ''}${!live ? ' offline' : ''}${sitsOut(m) ? ' out' : ''}`}
              onContextMenu={(e) => {
                e.preventDefault()
                void memberMenu(m)
              }}
            >
              <button
                type="button"
                className="team-agent-main"
                title={`${m.name} (${harnessLabel(m.harness)})\nWorkspace: ${m.cwd}${cfg ? `\nConfig: ${cfg}` : ''}${m.branch ? `\nBranch: ${m.branch}` : ''}${m.focus ? `\nFocus: ${m.focus}` : ''}\nClick to ${live ? 'focus pane' : 'reopen pane'}; right-click for actions`}
                onClick={() => {
                  if (live && m.paneId) onRevealPane(m.paneId)
                  else onReopenMember(team, m)
                }}
              >
                <span className="team-agent-top">
                  <span className={`status-dot ${m.status === 'offline' ? 'exited' : m.status}`} />
                  {isLeader && <span className="team-leader-star">★</span>}
                  <span className="team-agent-handle">@{m.id}</span>
                  <span className={`team-harness-pill harness-${m.harness}`}>
                    {harnessShortLabel(m.harness)}
                  </span>
                  {m.pendingCount > 0 && (
                    <span className="team-unread-badge" title="Unread messages queued">
                      {m.pendingCount}
                    </span>
                  )}
                </span>
                <span className="team-agent-sub">
                  {m.status === 'offline'
                    ? 'offline · click to reopen'
                    : m.standby
                      ? 'sitting out'
                      : m.joins === 'stranger'
                        ? `stranger · ${STATUS_LABEL[m.status]}`
                        : STATUS_LABEL[m.status]}
                  {cfg ? ` · ${cfg}` : ''}
                  {m.branch ? ` · ⎇ ${m.branch}` : ''}
                  {m.focus ? ` · ${m.focus}` : ''}
                </span>
              </button>
              {team.status !== 'stopped' && (
                <button
                  type="button"
                  className="team-steer-mini"
                  title={`Steer @${m.id}`}
                  onClick={() => steerMember(m.id)}
                >
                  Steer
                </button>
              )}
            </div>
          )
        })}
      </section>

      <div className="team-board-filters" role="tablist" aria-label="Filter messages">
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'all'}
          className={filter === 'all' ? 'on' : ''}
          onClick={() => setFilter('all')}
        >
          All ({team.messages.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'directives'}
          className={filter === 'directives' ? 'on' : ''}
          onClick={() => setFilter('directives')}
        >
          Directives
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'reports'}
          className={filter === 'reports' ? 'on' : ''}
          onClick={() => setFilter('reports')}
        >
          Reports &amp; blockers
        </button>
        {team.members.map((m) => {
          const key: FeedFilter = `member:${m.id}`
          return (
            <button
              key={m.id}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className={filter === key ? 'on' : ''}
              onClick={() => setFilter(key)}
            >
              @{m.id}
            </button>
          )
        })}
      </div>

      <div className="team-board-feed" ref={feedRef}>
        {filteredMessages.length === 0 ? (
          <p className="activity-empty">No matching messages on the board yet.</p>
        ) : (
          filteredMessages.map((msg) => {
            const badge = kindBadge(msg.kind)
            const sender = msg.from === 'user' || msg.from === 'system' ? msg.from : `@${msg.from}`
            return (
              <article key={msg.id} className={`team-msg kind-${msg.kind}`}>
                <div className="team-msg-head">
                  <span className="team-msg-seq">#{msg.seq}</span>
                  <span className="team-msg-author">{sender}</span>
                  {msg.fromRole === 'leader' && (
                    <span className="team-role-pill leader">★ Leader</span>
                  )}
                  {msg.fromHarness && msg.fromHarness !== 'system' && (
                    <span className={`team-harness-pill harness-${msg.fromHarness}`}>
                      {harnessShortLabel(msg.fromHarness)}
                    </span>
                  )}
                  {badge && (
                    <span className={`team-kind-pill kind-${badge.cls}`}>{badge.label}</span>
                  )}
                  {msg.to.length > 0 && (
                    <span className="team-msg-to">→ {msg.to.map((r) => `@${r}`).join(', ')}</span>
                  )}
                  {msg.replyTo !== undefined && (
                    <span className="team-msg-reply-ref">re #{msg.replyTo}</span>
                  )}
                  <span className="team-msg-when">{ago(msg.at)}</span>
                  {team.status !== 'stopped' && msg.from !== 'system' && (
                    <button
                      type="button"
                      className="team-msg-reply-btn"
                      onClick={() => {
                        setReplyTo(msg.seq)
                        if (msg.from !== 'user') setTarget(msg.from)
                        requestAnimationFrame(() => composerRef.current?.focus())
                      }}
                    >
                      Reply
                    </button>
                  )}
                </div>
                <div className="team-msg-body">
                  <Markdown text={msg.body} onLink={openLink} />
                </div>
              </article>
            )
          })
        )}
      </div>

      {team.status !== 'stopped' && (
        <form
          className="team-board-composer"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <div className="team-composer-controls">
            <div className="picker-presets" role="radiogroup" aria-label="Message kind">
              <button
                type="button"
                role="radio"
                aria-checked={kind === 'post'}
                className={kind === 'post' ? 'on' : ''}
                onClick={() => setKind('post')}
              >
                Message
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={kind === 'directive'}
                className={kind === 'directive' ? 'on' : ''}
                onClick={() => setKind('directive')}
              >
                Steer (Directive)
              </button>
            </div>
            <select
              className="picker-input team-target-select"
              aria-label="Recipient"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
            >
              <option value="all">@all (everyone)</option>
              {leader && (
                <option value={leader.id}>
                  ★ @{leader.id} (Leader · {harnessShortLabel(leader.harness)})
                </option>
              )}
              {team.members
                .filter((m) => m.id !== leader?.id)
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    @{m.id} ({harnessShortLabel(m.harness)})
                  </option>
                ))}
              {kind !== 'directive' && <option value="none">Board note (no wakeup)</option>}
            </select>
            {replyTo !== null && (
              <span className="team-reply-chip">
                Replying to #{replyTo}
                <button type="button" onClick={() => setReplyTo(null)}>
                  ×
                </button>
              </span>
            )}
          </div>

          {error && !question && <p className="team-inline-error">{error}</p>}

          <div className="team-composer-input-row">
            <textarea
              ref={composerRef}
              className="picker-input team-composer-textarea"
              rows={2}
              disabled={sending}
              placeholder={
                kind === 'directive'
                  ? `Steer ${target === 'all' ? '@all' : `@${target}`}… (Enter to send, Shift+Enter for newline)`
                  : `Post to shared message board… (mention @handle or @all; Enter to send)`
              }
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void send()
                }
              }}
            />
            <button type="submit" className="primary" disabled={sending || !draft.trim()}>
              {kind === 'directive' ? 'Steer' : 'Post'}
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
