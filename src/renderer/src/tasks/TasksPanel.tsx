import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Preset } from '@shared/config'
import type { MenuItem, PaneSession } from '@shared/ipc'
import { taskFields, type ItemAction } from '@shared/itemActions'
import {
  mergedAndClean,
  type CleanupApplyResult,
  type CleanupCandidate,
  type CleanupSelection,
  type TaskInfo
} from '@shared/tasks'
import { PortPills } from '../components/PortPills'
import { actionMenu, type PromptRequest } from '../itemActions'
import {
  cleanupSubtitle,
  cleanupTitle,
  fallbackCleanupCandidates,
  groupCleanupByRepo,
  prChip,
  prTone,
  sessionsByTask,
  sessionToShow,
  taskMeta,
  toCleanupSelections
} from './model'

type TasksCleanupApi = typeof window.cockpit.tasks & {
  listCleanup?: () => Promise<CleanupCandidate[]>
  applyCleanup?: (selected: CleanupSelection[]) => Promise<CleanupApplyResult>
}

interface Props {
  tasks: readonly TaskInfo[]
  sessions: readonly PaneSession[]
  presets: readonly Preset[]
  /** config.json's itemActions.task: what the right-click menu can send about a task. */
  actions: readonly ItemAction[]
  visible: boolean
  onNew: () => void
  /** Open a tab in the task's worktree running the preset (the start screen's agent if none). */
  onOpen: (task: TaskInfo, presetId?: string) => void
  /** Show a pane that's open in a task. */
  onReveal: (paneId: string) => void
  /** Open the diff review pane for a task's worktree. */
  onReview: (task: TaskInfo, where: 'tab' | 'row') => void
  /** Open (or focus) a split web pane beside a task's pane at a detected local server URL. */
  onOpenPort: (paneId: string, url: string) => void
  onPrompt: (req: PromptRequest) => void
  /** Optional scanner for guided worktree & merged-branch cleanup (#50). */
  onListCleanup?: () => Promise<CleanupCandidate[]>
  /** Optional applier for guided worktree & merged-branch cleanup (#50). */
  onApplyCleanup?: (selected: CleanupSelection[]) => Promise<CleanupApplyResult>
}

function badgeColor(badge: string): string {
  if (badge === 'clean') return 'var(--green)'
  if (badge.includes('merged')) return 'var(--magenta)'
  if (badge.startsWith('in ')) return 'var(--accent)'
  if (badge === 'missing folder' || badge === 'prune metadata') return 'var(--yellow)'
  return 'var(--muted)'
}

/** Every task's worktree, newest first, with its pull request and what's open in it. */
export function TasksPanel({
  tasks,
  sessions,
  presets,
  actions,
  visible,
  onNew,
  onOpen,
  onReveal,
  onReview,
  onOpenPort,
  onPrompt,
  onListCleanup,
  onApplyCleanup
}: Props): React.JSX.Element {
  const api = window.cockpit
  const tasksApi = api.tasks as TasksCleanupApi
  const open = sessionsByTask(tasks, sessions)
  const merged = tasks.filter(mergedAndClean).length
  // gh's complaint, when it has the same one about every task (not installed, logged out).
  const errors = new Set(tasks.map((t) => t.prError))
  const ghError = tasks.length > 0 && errors.size === 1 ? [...errors][0] : null

  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [cleanupLoading, setCleanupLoading] = useState(false)
  const [cleanupApplying, setCleanupApplying] = useState(false)
  const [candidates, setCandidates] = useState<CleanupCandidate[]>([])
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null)
  const [cleanupError, setCleanupError] = useState<string | null>(null)

  const groups = useMemo(() => groupCleanupByRepo(candidates), [candidates])

  // Fresh pull request states when the panel comes into view.
  useEffect(() => {
    if (visible) api.tasks.refresh()
  }, [api, visible])

  const scanCleanup = useCallback(async (): Promise<void> => {
    setCleanupLoading(true)
    setCleanupError(null)
    try {
      const listFn = onListCleanup ?? tasksApi.listCleanup
      const found = listFn ? await listFn() : fallbackCleanupCandidates(tasks, sessions)
      setCandidates(found)
      setSelectedIds(new Set(found.filter((c) => c.recommended).map((c) => c.id)))
    } catch (err) {
      setCleanupError(err instanceof Error ? err.message : 'Could not scan repositories')
    } finally {
      setCleanupLoading(false)
    }
  }, [onListCleanup, tasksApi, tasks, sessions])

  const openCleanup = (): void => {
    if (cleanupOpen) {
      setCleanupOpen(false)
      return
    }
    setCleanupNotice(null)
    setCleanupOpen(true)
    void scanCleanup()
  }

  const toggleCandidate = (id: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const applyCleanup = async (): Promise<void> => {
    const picks = toCleanupSelections(candidates, selectedIds)
    if (picks.length === 0 || cleanupApplying) return
    setCleanupApplying(true)
    setCleanupError(null)
    setCleanupNotice(null)
    try {
      const applyFn = onApplyCleanup ?? tasksApi.applyCleanup
      let result: CleanupApplyResult
      if (applyFn) {
        result = await applyFn(picks)
      } else {
        const results = []
        for (const p of picks) {
          if (p.path) {
            const ok = await api.tasks.remove(p.path)
            results.push({ id: p.id, ok, ...(ok ? {} : { error: 'Cancelled or failed' }) })
          }
        }
        const removed = results.filter((r) => r.ok).length
        result = { removed, failed: results.length - removed, results }
      }
      const failedReasons = result.results
        .filter((r) => !r.ok && r.error)
        .map((r) => r.error)
        .slice(0, 2)
      if (result.removed > 0 && result.failed === 0) {
        setCleanupNotice(
          `Cleaned ${String(result.removed)} ${result.removed === 1 ? 'item' : 'items'}.`
        )
      } else if (result.failed > 0) {
        setCleanupError(
          `Cleaned ${String(result.removed)}, ${String(result.failed)} skipped${failedReasons.length > 0 ? `: ${failedReasons.join('; ')}` : ''}.`
        )
      }
      api.tasks.refresh(true)
      await scanCleanup()
    } catch (err) {
      setCleanupError(err instanceof Error ? err.message : 'Cleanup failed')
    } finally {
      setCleanupApplying(false)
    }
  }

  const show = (task: TaskInfo): void => {
    const s = sessionToShow(open.get(task.path) ?? [])
    if (s) onReveal(s.id)
    else onOpen(task)
  }

  const menu = async (task: TaskInfo): Promise<void> => {
    const prompts = actionMenu('task', actions, taskFields(task), {
      here: sessions.find((s) => s.focused) ?? null,
      worktree: task.path
    })
    const items: MenuItem[] = [
      {
        label: 'Open in a new tab',
        submenu: presets.map((p) => ({ id: `open:${p.id}`, label: p.name }))
      },
      { id: 'review', label: 'Review diff' },
      { id: 'review-split', label: 'Review diff in split' },
      ...(task.pr ? [{ id: 'pr', label: `Open pull request #${String(task.pr.number)}` }] : []),
      { id: 'editor', label: 'Open in editor' },
      ...prompts.items,
      { type: 'separator' },
      { id: 'copy-path', label: 'Copy path' },
      ...(task.branch ? [{ id: 'copy-branch', label: 'Copy branch name' }] : []),
      { type: 'separator' },
      { id: 'remove', label: 'Remove…' }
    ]
    const chosen = await api.menu(items)
    const req = prompts.pick(chosen)
    if (req) onPrompt(req)
    else if (chosen?.startsWith('open:')) onOpen(task, chosen.slice('open:'.length))
    else if (chosen === 'review') onReview(task, 'tab')
    else if (chosen === 'review-split') onReview(task, 'row')
    else if (chosen === 'pr' && task.pr) api.prs.open(task.pr.url)
    else if (chosen === 'editor') api.editor.openFile(task.path)
    else if (chosen === 'copy-path') api.clipboard.writeText(task.path)
    else if (chosen === 'copy-branch' && task.branch) api.clipboard.writeText(task.branch)
    else if (chosen === 'remove') void api.tasks.remove(task.path)
  }

  const selectedCount = candidates.filter((c) => selectedIds.has(c.id)).length

  return (
    <div className="tasks">
      <div className="activity-toolbar">
        <button type="button" tabIndex={-1} className="activity-chip" onClick={onNew}>
          + New task
        </button>
        <button
          type="button"
          tabIndex={-1}
          className={`activity-chip${cleanupOpen ? ' active' : ''}`}
          title="Review finished worktrees (including non-Cockpit ones) and merged local branches"
          onClick={openCleanup}
        >
          Clean up…{merged > 0 ? ` (${String(merged)})` : ''}
        </button>
        <button
          type="button"
          tabIndex={-1}
          className="prs-refresh"
          title="Refresh"
          onClick={() => {
            api.tasks.refresh(true)
            if (cleanupOpen) void scanCleanup()
          }}
        >
          ⟳
        </button>
      </div>
      {cleanupOpen && (
        <section
          aria-label="Clean up worktrees and branches"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            margin: '4px 8px 8px',
            padding: 8,
            border: '1px solid var(--border)',
            borderRadius: 'var(--radius)',
            background: 'var(--bg-raised)',
            maxHeight: '55%',
            minHeight: 0
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 12, flex: 1 }}>Clean up worktrees &amp; branches</strong>
            {candidates.length > 0 && (
              <>
                <button
                  type="button"
                  tabIndex={-1}
                  className="activity-chip"
                  disabled={cleanupApplying}
                  onClick={() => setSelectedIds(new Set(candidates.map((c) => c.id)))}
                >
                  All
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  className="activity-chip"
                  disabled={cleanupApplying}
                  onClick={() => setSelectedIds(new Set())}
                >
                  None
                </button>
              </>
            )}
            <button
              type="button"
              tabIndex={-1}
              className="activity-chip"
              disabled={cleanupLoading || cleanupApplying}
              onClick={() => setCleanupOpen(false)}
            >
              Close
            </button>
          </div>
          {cleanupLoading ? (
            <p className="activity-empty" style={{ margin: '4px 0' }}>
              Scanning repositories for clean, merged worktrees and local branches…
            </p>
          ) : groups.length === 0 ? (
            <p className="activity-empty" style={{ margin: '4px 0' }}>
              Nothing safe to clean up. Dirty worktrees, unpushed commits, active panes, and default
              branches are always kept.
            </p>
          ) : (
            <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
              {groups.map((group) => (
                <div key={group.repo}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'baseline',
                      gap: 6,
                      fontSize: 11,
                      marginBottom: 4
                    }}
                  >
                    <span style={{ fontWeight: 600, color: 'var(--fg)' }}>{group.label}</span>
                    <span
                      style={{
                        color: 'var(--muted)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis'
                      }}
                    >
                      {group.repo}
                    </span>
                  </div>
                  <ul
                    style={{
                      listStyle: 'none',
                      margin: 0,
                      padding: 0,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4
                    }}
                  >
                    {group.items.map((c) => {
                      const checked = selectedIds.has(c.id)
                      const subtitle = cleanupSubtitle(c)
                      return (
                        <li key={c.id}>
                          <label
                            style={{
                              display: 'grid',
                              gridTemplateColumns: 'auto 1fr',
                              columnGap: 8,
                              rowGap: 2,
                              alignItems: 'start',
                              padding: '4px 6px',
                              borderRadius: 'var(--radius)',
                              background: checked ? 'var(--bg)' : 'transparent',
                              cursor: 'pointer',
                              fontSize: 12
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={cleanupApplying}
                              style={{ margin: '2px 0 0', accentColor: 'var(--accent)' }}
                              onChange={() => toggleCandidate(c.id)}
                            />
                            <span style={{ minWidth: 0 }}>
                              <span
                                style={{
                                  display: 'block',
                                  fontWeight: 500,
                                  color: 'var(--fg)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap'
                                }}
                              >
                                {cleanupTitle(c)}
                              </span>
                              {subtitle && (
                                <span
                                  style={{
                                    display: 'block',
                                    fontSize: 11,
                                    color: 'var(--muted)',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap'
                                  }}
                                  title={subtitle}
                                >
                                  {subtitle}
                                </span>
                              )}
                              <span
                                style={{
                                  display: 'flex',
                                  flexWrap: 'wrap',
                                  gap: 4,
                                  marginTop: 2
                                }}
                              >
                                {c.badges.map((b) => (
                                  <span
                                    key={b}
                                    style={{
                                      fontSize: 10,
                                      padding: '1px 5px',
                                      borderRadius: 'var(--radius)',
                                      border: '1px solid var(--border)',
                                      color: badgeColor(b)
                                    }}
                                  >
                                    {b}
                                  </span>
                                ))}
                              </span>
                            </span>
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
          {cleanupNotice && (
            <p style={{ margin: 0, fontSize: 11, color: 'var(--green)' }}>{cleanupNotice}</p>
          )}
          {cleanupError && (
            <p style={{ margin: 0, fontSize: 11, color: 'var(--danger)' }}>{cleanupError}</p>
          )}
          {candidates.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 11, color: 'var(--muted)', flex: 1 }}>
                Local only; remote branches are never deleted.
              </span>
              <button
                type="button"
                tabIndex={-1}
                className="activity-chip"
                disabled={selectedCount === 0 || cleanupApplying}
                onClick={() => void applyCleanup()}
              >
                {cleanupApplying
                  ? 'Cleaning…'
                  : `Clean selected${selectedCount > 0 ? ` (${String(selectedCount)})` : ''}`}
              </button>
            </div>
          )}
        </section>
      )}
      {tasks.length === 0 ? (
        <p className="activity-empty">
          No tasks. A task is a branch in a worktree of its own, so agents don&apos;t share files.
        </p>
      ) : (
        <ol className="prs-list">
          {tasks.map((t) => {
            const here = open.get(t.path) ?? []
            const status = sessionToShow(here)?.status
            return (
              <li key={t.path}>
                <button
                  type="button"
                  tabIndex={-1}
                  className={`prs-row task-row${here.some((s) => s.focused) ? ' focused' : ''}`}
                  title={`${t.path}\n${here.length > 0 ? 'Click to show it' : 'Click to open it'}; right-click for more`}
                  onClick={() => show(t)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    void menu(t)
                  }}
                >
                  <span className={`status-dot ${status ?? 'exited'}`} />
                  <span className="prs-title">{t.branch ?? `(detached) ${t.path}`}</span>
                  {t.pr ? (
                    <span className={`task-pr ${prTone(t.pr)}`} title={t.pr.title}>
                      {prChip(t.pr)}
                    </span>
                  ) : (
                    <span className="task-pr muted">no PR</span>
                  )}
                  <span className="prs-meta">{taskMeta(t, here.length, here)}</span>
                </button>
                <PortPills
                  items={here.flatMap((s) => s.ports.map((server) => ({ paneId: s.id, server })))}
                  sessions={sessions}
                  className="task-ports"
                  onOpenPort={onOpenPort}
                />
              </li>
            )
          })}
        </ol>
      )}
      {ghError && <p className="activity-empty task-gh">gh: {ghError}</p>}
    </div>
  )
}
