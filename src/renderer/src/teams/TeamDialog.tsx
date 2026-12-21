import { useEffect, useMemo, useRef, useState } from 'react'
import type { Preset } from '@shared/config'
import { EFFORTS, validModel, type Effort } from '@shared/quickCommands'
import {
  defaultTeamMembers,
  detectHarness,
  distinctHarnesses,
  harnessLabel,
  MAX_TEAM_MEMBERS,
  MIN_TEAM_MEMBERS,
  nextTeamMemberSpec,
  normalizeHandle,
  type TeamCreateRequest,
  type TeamCreateResult,
  type TeamDeliveryMode,
  type TeamHarness,
  type TeamLayoutMode,
  type TeamMemberSpec,
  type TeamWorkspaceMode
} from '@shared/teams'
import { RepoField } from '../tasks/RepoField'

interface Props {
  presets: Preset[]
  initialDir: string
  onCreated: (res: Extract<TeamCreateResult, { ok: true }>) => void
  onCancel: () => void
}

interface MemberDraft extends TeamMemberSpec {
  uid: string
}

let rowUid = 0
const nextUid = (): string => `tm-${String(++rowUid)}`

function makeDrafts(specs: readonly TeamMemberSpec[]): MemberDraft[] {
  return specs.map((s) => ({ ...s, uid: nextUid() }))
}

function modelPlaceholder(harness: TeamHarness): string {
  switch (harness) {
    case 'claude':
      return 'Model (e.g. opus, sonnet)'
    case 'codex':
      return 'Model (e.g. gpt-5.5)'
    case 'agy':
      return 'Model (e.g. gemini-4-neon-high)'
    case 'custom':
      return 'Model (set in preset)'
  }
}

/**
 * Dialog for launching a cross-harness agent team: set a shared goal, pick
 * agents across Claude Code, Codex, Antigravity CLI, or custom presets,
 * delegate one agent as leader, and configure workspaces and message delivery.
 */
export function TeamDialog({ presets, initialDir, onCreated, onCancel }: Props): React.JSX.Element {
  const api = window.cockpit
  const agentPool = useMemo(() => {
    const withCmd = presets.filter((p) => Boolean(p.command))
    return withCmd.length > 0 ? withCmd : presets
  }, [presets])

  const [goal, setGoal] = useState('')
  const [title, setTitle] = useState('')
  const [cwd, setCwd] = useState(initialDir)
  const [workspaceMode, setWorkspaceMode] = useState<TeamWorkspaceMode>('shared')
  const [deliveryMode, setDeliveryMode] = useState<TeamDeliveryMode>('auto')
  const [layoutMode, setLayoutMode] = useState<TeamLayoutMode>('split')
  const [yolo, setYolo] = useState(false)
  const [members, setMembers] = useState<MemberDraft[]>(() =>
    makeDrafts(defaultTeamMembers(presets))
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const goalRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    goalRef.current?.focus()
  }, [])

  const presetMap = useMemo(() => new Map(presets.map((p) => [p.id, p])), [presets])

  const harnessSummary = useMemo(() => {
    const resolved = members.map((m) => ({
      presetId: m.presetId,
      harness: detectHarness(presetMap.get(m.presetId)?.command)
    }))
    const count = distinctHarnesses(resolved)
    const names = [...new Set(resolved.map((r) => harnessLabel(r.harness)))]
    return { count, names }
  }, [members, presetMap])

  const leader = members.find((m) => m.role === 'leader') ?? members[0] ?? null

  const setLeaderUid = (uid: string): void => {
    setMembers((prev) =>
      prev.map((m) => ({
        ...m,
        role: m.uid === uid ? 'leader' : 'worker'
      }))
    )
  }

  const updateMember = (uid: string, patch: Partial<MemberDraft>): void => {
    setMembers((prev) => prev.map((m) => (m.uid === uid ? { ...m, ...patch } : m)))
  }

  const addMember = (): void => {
    if (members.length >= MAX_TEAM_MEMBERS) return
    const next = nextTeamMemberSpec(members, agentPool)
    if (!next) return
    const updated = [...members, { ...next, uid: nextUid() }]
    setMembers(updated)
    if (updated.length > 4 && layoutMode === 'split') setLayoutMode('tabs')
  }

  const removeMember = (uid: string): void => {
    if (members.length <= MIN_TEAM_MEMBERS) return
    setMembers((prev) => {
      const rest = prev.filter((m) => m.uid !== uid)
      if (!rest.some((m) => m.role === 'leader') && rest[0]) {
        rest[0] = { ...rest[0], role: 'leader' }
      }
      return rest
    })
  }

  const canSubmit =
    !busy &&
    goal.trim().length > 0 &&
    cwd.trim().length > 0 &&
    members.length >= MIN_TEAM_MEMBERS &&
    members.some((m) => m.role === 'leader')

  const submit = async (): Promise<void> => {
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    const req: TeamCreateRequest = {
      ...(title.trim() ? { title: title.trim() } : {}),
      goal: goal.trim(),
      cwd: cwd.trim(),
      workspaceMode,
      deliveryMode,
      layoutMode,
      yolo,
      members: members.map((m) => {
        const trimmedName = m.name?.trim()
        const harness = detectHarness(presetMap.get(m.presetId)?.command)
        const trimmedModel = m.model?.trim()
        return {
          id: normalizeHandle(m.id, 'agent'),
          name: trimmedName && trimmedName.length > 0 ? trimmedName : m.id.trim(),
          presetId: m.presetId,
          role: m.role,
          ...(m.focus?.trim() ? { focus: m.focus.trim() } : {}),
          ...(harness !== 'custom' && trimmedModel ? { model: trimmedModel } : {}),
          ...(harness !== 'custom' && m.effort ? { effort: m.effort } : {})
        }
      })
    }
    try {
      const res = await api.teams.create(req)
      if (!res.ok) {
        setError(res.error)
        setBusy(false)
        return
      }
      onCreated(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <div className="picker-backdrop" onMouseDown={onCancel}>
      <form
        className="secret-prompt task-dialog team-dialog"
        role="dialog"
        aria-label="New agent team"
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
          <span className="secret-title">New agent team</span>
          <span className="team-dialog-sub">
            {members.length} agents across {harnessSummary.count}{' '}
            {harnessSummary.count === 1 ? 'harness' : 'harnesses'} (
            {harnessSummary.names.join(', ')})
          </span>
        </div>

        <label className="secret-label" htmlFor="team-goal">
          Goal
        </label>
        <textarea
          id="team-goal"
          ref={goalRef}
          className="picker-input task-prompt"
          rows={2}
          spellCheck={false}
          disabled={busy}
          placeholder="What should the team accomplish together?"
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void submit()
            }
          }}
        />

        <div className="team-dialog-grid">
          <div className="team-dialog-field">
            <label className="secret-label" htmlFor="team-title">
              Title (optional)
            </label>
            <input
              id="team-title"
              className="picker-input"
              type="text"
              disabled={busy}
              placeholder="Derived from first line of goal"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <div className="team-dialog-field">
            <label className="secret-label" htmlFor="team-cwd">
              Directory
            </label>
            <RepoField id="team-cwd" value={cwd} disabled={busy} onChange={setCwd} />
          </div>
        </div>

        <div className="team-roster-head">
          <span className="secret-label">
            Agents &amp; harnesses · Leader:{' '}
            <strong>@{leader && leader.id !== '' ? leader.id : 'lead'}</strong>
          </span>
          <button
            type="button"
            className="activity-chip"
            disabled={busy || members.length >= MAX_TEAM_MEMBERS}
            onClick={addMember}
          >
            + Add agent
          </button>
        </div>

        <div className="team-roster-list" role="list" aria-label="Team roster">
          {members.map((m, idx) => {
            const preset = presetMap.get(m.presetId)
            const harness = detectHarness(preset?.command)
            const isLeader = m.role === 'leader'
            const isCustom = harness === 'custom'
            const modelVal = m.model ?? ''
            const invalidModel =
              !isCustom && modelVal.trim().length > 0 && !validModel(modelVal.trim())
            return (
              <div
                key={m.uid}
                className={`team-roster-row${isLeader ? ' leader' : ''}`}
                role="listitem"
              >
                <div className="team-roster-row-top">
                  <button
                    type="button"
                    className={`team-leader-pick${isLeader ? ' on' : ''}`}
                    disabled={busy}
                    aria-pressed={isLeader}
                    title={isLeader ? 'Team leader (can steer other agents)' : 'Make team leader'}
                    onClick={() => setLeaderUid(m.uid)}
                  >
                    {isLeader ? '★ Lead' : '☆ Worker'}
                  </button>
                  <input
                    type="text"
                    className="picker-input team-handle-input"
                    aria-label={`Agent ${String(idx + 1)} handle`}
                    disabled={busy}
                    value={m.id}
                    spellCheck={false}
                    placeholder="handle"
                    onChange={(e) => updateMember(m.uid, { id: e.target.value })}
                  />
                  <select
                    className="picker-input team-preset-select"
                    aria-label={`Agent ${String(idx + 1)} harness`}
                    disabled={busy}
                    value={m.presetId}
                    onChange={(e) => {
                      const nextPresetId = e.target.value
                      const nextPreset = presetMap.get(nextPresetId)
                      const nextHarness = detectHarness(nextPreset?.command)
                      const patch: Partial<MemberDraft> = {
                        presetId: nextPresetId,
                        name: nextPreset?.name ?? nextPresetId
                      }
                      if (nextHarness === 'custom') {
                        patch.model = undefined
                        patch.effort = undefined
                      } else if (nextHarness !== harness) {
                        patch.model = undefined
                      }
                      updateMember(m.uid, patch)
                    }}
                  >
                    {agentPool.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.host ? ` (${p.host})` : ''}
                      </option>
                    ))}
                  </select>
                  <span className={`team-harness-pill harness-${harness}`}>
                    {harness === 'custom' ? 'CLI' : harness}
                  </span>
                  <button
                    type="button"
                    className="icon team-remove-btn"
                    aria-label={`Remove ${m.id}`}
                    title="Remove agent"
                    disabled={busy || members.length <= MIN_TEAM_MEMBERS}
                    onClick={() => removeMember(m.uid)}
                  >
                    ×
                  </button>
                </div>
                <div className="team-roster-row-bottom">
                  <input
                    type="text"
                    className={`picker-input team-model-input${invalidModel ? ' invalid' : ''}`}
                    aria-label={`Agent ${String(idx + 1)} model`}
                    disabled={busy || isCustom}
                    value={isCustom ? '' : modelVal}
                    spellCheck={false}
                    placeholder={modelPlaceholder(harness)}
                    title={
                      isCustom
                        ? 'Custom CLI presets configure model flags in their command'
                        : 'Optional --model override (leave blank for CLI default)'
                    }
                    onChange={(e) => updateMember(m.uid, { model: e.target.value || undefined })}
                  />
                  <select
                    className="picker-input team-effort-select"
                    aria-label={`Agent ${String(idx + 1)} effort`}
                    disabled={busy || isCustom}
                    value={isCustom ? '' : (m.effort ?? '')}
                    title={
                      isCustom
                        ? 'Custom CLI presets configure effort flags in their command'
                        : harness === 'codex'
                          ? 'Optional reasoning effort (-c model_reasoning_effort=...)'
                          : 'Optional reasoning effort (--effort)'
                    }
                    onChange={(e) =>
                      updateMember(m.uid, {
                        effort: (e.target.value || undefined) as Effort | undefined
                      })
                    }
                  >
                    <option value="">Effort: default</option>
                    {EFFORTS.map((ef) => (
                      <option key={ef} value={ef}>
                        Effort: {ef}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    className="picker-input team-focus-input"
                    aria-label={`Agent ${String(idx + 1)} focus`}
                    disabled={busy}
                    value={m.focus ?? ''}
                    placeholder="Optional focus (e.g. API, tests, UI)"
                    onChange={(e) => updateMember(m.uid, { focus: e.target.value })}
                  />
                </div>
              </div>
            )
          })}
        </div>

        <div className="team-options-row">
          <div className="team-option-group">
            <span className="secret-label">Workspaces</span>
            <div className="picker-presets" role="radiogroup" aria-label="Workspace mode">
              <button
                type="button"
                role="radio"
                aria-checked={workspaceMode === 'shared'}
                className={workspaceMode === 'shared' ? 'on' : ''}
                disabled={busy}
                onClick={() => setWorkspaceMode('shared')}
              >
                Shared directory
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={workspaceMode === 'worktrees'}
                className={workspaceMode === 'worktrees' ? 'on' : ''}
                disabled={busy}
                onClick={() => setWorkspaceMode('worktrees')}
              >
                Separate git worktrees
              </button>
            </div>
          </div>

          <div className="team-option-group">
            <span className="secret-label">Permissions</span>
            <div className="picker-presets" role="radiogroup" aria-label="Permissions mode">
              <button
                type="button"
                role="radio"
                aria-checked={!yolo}
                className={!yolo ? 'on' : ''}
                disabled={busy}
                onClick={() => setYolo(false)}
              >
                Ask
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={yolo}
                className={`team-yolo-btn${yolo ? ' on' : ''}`}
                disabled={busy}
                title="Skip approval prompts (--dangerously-skip-permissions for Claude Code and Antigravity CLI; --dangerously-bypass-approvals-and-sandbox for Codex)"
                onClick={() => setYolo(true)}
              >
                YOLO (skip approvals)
              </button>
            </div>
          </div>

          <div className="team-option-group">
            <label className="secret-label" htmlFor="team-delivery">
              Message delivery
            </label>
            <select
              id="team-delivery"
              className="picker-input"
              disabled={busy}
              value={deliveryMode}
              onChange={(e) => setDeliveryMode(e.target.value as TeamDeliveryMode)}
            >
              <option value="auto">Auto-deliver @mentions &amp; directives when idle</option>
              <option value="leader-only">Leader directives &amp; user messages only</option>
              <option value="manual">Manual (board only, no auto-wakeup)</option>
            </select>
          </div>

          <div className="team-option-group">
            <span className="secret-label">Tabs</span>
            <div className="picker-presets" role="radiogroup" aria-label="Layout mode">
              <button
                type="button"
                role="radio"
                aria-checked={layoutMode === 'split'}
                className={layoutMode === 'split' ? 'on' : ''}
                disabled={busy}
                onClick={() => setLayoutMode('split')}
              >
                Split tab
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={layoutMode === 'tabs'}
                className={layoutMode === 'tabs' ? 'on' : ''}
                disabled={busy}
                onClick={() => setLayoutMode('tabs')}
              >
                Separate tabs
              </button>
            </div>
          </div>
        </div>

        {yolo && (
          <p className="team-yolo-warning">
            YOLO mode runs Claude Code and Antigravity CLI with{' '}
            <code>--dangerously-skip-permissions</code> and Codex with{' '}
            <code>--dangerously-bypass-approvals-and-sandbox</code>. Custom CLI presets are
            unchanged.
          </p>
        )}

        <p className="secret-hint">
          Creates a shared message board (<code>BOARD.md</code> + <code>cockpit-team</code> CLI) and
          tailored instructions for each harness. The leader can steer workers with{' '}
          <code>cockpit-team steer</code>, and Cockpit delivers updates when agents finish a turn.
        </p>

        {error && <p className="team-error">{error}</p>}

        <div className="secret-actions">
          <button type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!canSubmit}>
            {busy ? 'Launching…' : 'Launch team'} <kbd>⌘⏎</kbd>
          </button>
        </div>
      </form>
    </div>
  )
}
