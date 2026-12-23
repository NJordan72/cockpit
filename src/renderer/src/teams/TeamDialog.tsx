import { useEffect, useMemo, useRef, useState } from 'react'
import type { Preset } from '@shared/config'
import { EFFORTS, validModel, type Effort } from '@shared/quickCommands'
import {
  MAX_ROUND_BRIEF,
  MAX_ROUND_NAME,
  MAX_TEAM_ROUNDS,
  type TeamRound
} from '@shared/teamRounds'
import {
  deriveTeamTitle,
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
  type TeamJoins,
  type TeamMemberSpec,
  type TeamView
} from '@shared/teams'
import {
  blankTeamForm,
  MAX_TEMPLATE_NAME,
  putTeamTemplate,
  sameTeamForm,
  sameTemplateName,
  teamFormFrom,
  withKnownPresets,
  type TeamForm,
  type TeamTemplate
} from '@shared/teamTemplates'
import { RepoField } from '../tasks/RepoField'

interface Props {
  presets: Preset[]
  initialDir: string
  /** An earlier team to fill the dialog in from. */
  source: TeamView | null
  /** What was typed when the dialog last closed without launching. */
  draft: TeamForm | null
  templates: readonly TeamTemplate[]
  /** Called as the dialog closes with what to bring back next time, if anything. */
  onDraft: (draft: TeamForm | null) => void
  onCreated: (res: Extract<TeamCreateResult, { ok: true }>) => void
  onCancel: () => void
}

interface MemberDraft extends TeamMemberSpec {
  uid: string
}

/** A round whose agents are kept by row, so renaming one doesn't drop it. */
interface RoundDraft extends TeamRound {
  uid: string
}

interface FormDraft extends TeamForm {
  members: MemberDraft[]
  rounds: RoundDraft[]
}

/** The form, and what it was filled in from. */
interface Shown {
  form: FormDraft
  /** The form before any typing, to tell whether there is typing to keep. */
  start: TeamForm
  /** The draft to keep if this one is closed unchanged. */
  kept: TeamForm | null
  /** The template it came from, or '' for none. */
  template: string
}

/** One line on what just filled the form in, with a way back. */
interface Notice {
  text: string
  action?:
    | { kind: 'undo'; to: Shown }
    | { kind: 'startOver' }
    | { kind: 'restore'; template: TeamTemplate; at: number }
}

/** The Codex rule that lets it run `cockpit-team` outside its sandbox without asking. */
const CODEX_BOARD_RULE = 'prefix_rule(pattern=["cockpit-team"], decision="allow")'

let rowUid = 0
const nextUid = (): string => `tm-${String(++rowUid)}`

const toDraft = (form: TeamForm): FormDraft => {
  const members = form.members.map((m) => ({ ...m, uid: nextUid() }))
  return {
    ...form,
    members,
    rounds: form.rounds.map((r) => ({
      ...r,
      uid: nextUid(),
      who: members.filter((m) => r.who.includes(m.id)).map((m) => m.uid)
    }))
  }
}

/** The form with each round's agents named by handle again. */
const toForm = (draft: FormDraft): TeamForm => ({
  ...draft,
  members: draft.members.map(({ uid: _uid, ...m }) => m),
  rounds: draft.rounds.map(({ uid: _uid, ...r }) => ({
    ...r,
    who: draft.members.filter((m) => r.who.includes(m.uid)).map((m) => m.id)
  }))
})

const show = (form: TeamForm, over?: Partial<Omit<Shown, 'form'>>): Shown => ({
  form: toDraft(form),
  start: form,
  kept: null,
  template: '',
  ...over
})

const movedText = (moved: readonly string[]): string => {
  if (moved.length === 0) return ''
  const who = moved.map((id) => `@${id}`).join(', ')
  return ` ${who} had a preset you no longer have, and now ${moved.length === 1 ? 'uses' : 'use'} another.`
}

function firstShown({
  presets,
  initialDir,
  source,
  draft
}: Pick<Props, 'presets' | 'initialDir' | 'source' | 'draft'>): {
  shown: Shown
  notice: Notice | null
} {
  const blank = blankTeamForm(presets, initialDir)
  const before = draft ? show(withKnownPresets(draft, presets).form, { start: blank }) : show(blank)
  if (source) {
    const { form, moved } = withKnownPresets(
      teamFormFrom(source),
      presets,
      (id) => source.members.find((m) => m.id === id)?.harness
    )
    return {
      shown: show(form, { kept: draft }),
      notice: {
        text: `Filled in from “${source.title}”.${movedText(moved)}`,
        action: { kind: 'undo', to: before }
      }
    }
  }
  return {
    shown: before,
    notice: draft ? { text: 'Picked up where you left off.', action: { kind: 'startOver' } } : null
  }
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
export function TeamDialog({
  presets,
  initialDir,
  source,
  draft,
  templates,
  onDraft,
  onCreated,
  onCancel
}: Props): React.JSX.Element {
  const api = window.cockpit
  const agentPool = useMemo(() => {
    const withCmd = presets.filter((p) => Boolean(p.command))
    return withCmd.length > 0 ? withCmd : presets
  }, [presets])

  const [first] = useState(() => firstShown({ presets, initialDir, source, draft }))
  const [shown, setShown] = useState<Shown>(first.shown)
  const [notice, setNotice] = useState<Notice | null>(first.notice)
  // The name being typed for a new template, or null when not saving one.
  const [templateName, setTemplateName] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const goalRef = useRef<HTMLTextAreaElement>(null)

  const { goal, title, cwd, workspaceMode, deliveryMode, layoutMode, yolo, members, rounds } =
    shown.form
  const setForm = (patch: Partial<FormDraft>): void => {
    setShown((s) => ({ ...s, form: { ...s.form, ...patch } }))
  }
  const setMembers = (fn: (prev: MemberDraft[]) => MemberDraft[]): void => {
    setShown((s) => ({ ...s, form: { ...s.form, members: fn(s.form.members) } }))
  }

  // Whatever closes the dialog, typing in it is kept for next time. A launch
  // uses up the draft, unless it was of a team filled in over that draft.
  const closing = useRef({ shown, opened: draft, launched: false, onDraft })
  useEffect(() => {
    closing.current.shown = shown
    closing.current.onDraft = onDraft
  }, [shown, onDraft])
  useEffect(() => {
    const last = closing.current
    return () => {
      const { start, kept } = last.shown
      const form = toForm(last.shown.form)
      if (last.launched) last.onDraft(kept === last.opened ? kept : null)
      else last.onDraft(sameTeamForm(form, start) ? kept : form)
    }
  }, [])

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
        role: m.uid === uid ? 'leader' : 'worker',
        // The leader is there from the start.
        ...(m.uid === uid ? { joins: undefined } : {})
      }))
    )
  }

  const updateMember = (uid: string, patch: Partial<MemberDraft>): void => {
    setMembers((prev) => prev.map((m) => (m.uid === uid ? { ...m, ...patch } : m)))
  }

  const updateRound = (uid: string, patch: Partial<TeamRound>): void => {
    setForm({ rounds: rounds.map((r) => (r.uid === uid ? { ...r, ...patch } : r)) })
  }

  const addRound = (): void => {
    if (rounds.length >= MAX_TEAM_ROUNDS) return
    setForm({
      rounds: [...rounds, { uid: nextUid(), name: '', mode: 'open', who: [], brief: '' }]
    })
  }

  const moveRound = (at: number, by: -1 | 1): void => {
    const next = [...rounds]
    const [round] = next.splice(at, 1)
    if (round) next.splice(at + by, 0, round)
    setForm({ rounds: next })
  }

  /** The agents a round can name: the leader runs it, and strangers only answer the leader. */
  const roundable = members.filter((m) => m.role !== 'leader' && m.joins !== 'stranger')

  const addMember = (): void => {
    if (members.length >= MAX_TEAM_MEMBERS) return
    const next = nextTeamMemberSpec(members, agentPool)
    if (!next) return
    const updated = [...members, { ...next, uid: nextUid() }]
    setForm({
      members: updated,
      ...(updated.length > 4 && layoutMode === 'split' ? { layoutMode: 'tabs' } : {})
    })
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

  const fill = (next: Shown, text: string): void => {
    setShown(next)
    setNotice({ text, action: { kind: 'undo', to: shown } })
    setTemplateName(null)
    setError(null)
  }

  const startOver = (): void => {
    fill(show(blankTeamForm(presets, initialDir)), 'Started over.')
  }

  const loadTemplate = (name: string): void => {
    const template = templates.find((t) => t.name === name)
    if (!template) {
      startOver()
      return
    }
    const { form, moved } = withKnownPresets(template, presets)
    const typed = !sameTeamForm(toForm(shown.form), shown.start)
    fill(
      show(
        // What the template leaves out stays as the dialog has it, so one
        // saved without a goal changes the roster under the goal typed here.
        { ...form, ...(form.goal ? {} : { goal, title }), cwd: form.cwd || cwd },
        { template: template.name, kept: typed ? toForm(shown.form) : shown.kept }
      ),
      `Filled in from the “${template.name}” template.${movedText(moved)}`
    )
  }

  const closeTemplateName = (): void => {
    setTemplateName(null)
    // The focus was in the row that goes away, and Escape needs it in the dialog.
    goalRef.current?.focus()
  }

  const saveTemplates = async (next: readonly TeamTemplate[]): Promise<boolean> => {
    setError(null)
    try {
      await api.config.save({ teamTemplates: [...next] })
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return false
    }
  }

  const saveTemplate = async (): Promise<void> => {
    if (templateName === null) return
    const res = putTeamTemplate(templates, templateName, toForm(shown.form))
    if (!res.ok) {
      setError(res.error)
      return
    }
    if (!(await saveTemplates(res.value))) return
    const saved = res.value.find((t) => sameTemplateName(t.name, templateName))
    setShown((s) => ({ ...s, template: saved?.name ?? '' }))
    closeTemplateName()
    setNotice({ text: `Saved the “${saved?.name ?? templateName}” template.` })
  }

  const deleteTemplate = async (name: string): Promise<void> => {
    const at = templates.findIndex((t) => t.name === name)
    const template = templates[at]
    if (!template || !(await saveTemplates(templates.filter((t) => t !== template)))) return
    setShown((s) => ({ ...s, template: '' }))
    setNotice({
      text: `Deleted the “${name}” template.`,
      action: { kind: 'restore', template, at }
    })
  }

  const act = (action: NonNullable<Notice['action']>): void => {
    if (action.kind === 'undo') fill(action.to, 'Put back what was here before.')
    else if (action.kind === 'startOver') startOver()
    else {
      const { template, at } = action
      void saveTemplates([...templates.slice(0, at), template, ...templates.slice(at)]).then(
        (ok) => {
          if (!ok) return
          setShown((s) => ({ ...s, template: template.name }))
          setNotice(null)
        }
      )
    }
  }

  const loaded = templates.some((t) => t.name === shown.template) ? shown.template : ''
  const replaces =
    templateName !== null && templates.some((t) => sameTemplateName(t.name, templateName))

  const canSubmit =
    !busy &&
    goal.trim().length > 0 &&
    cwd.trim().length > 0 &&
    members.length >= MIN_TEAM_MEMBERS &&
    members.some((m) => m.role === 'leader') &&
    rounds.every((r) => r.brief.trim().length > 0)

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
          ...(harness !== 'custom' && m.effort ? { effort: m.effort } : {}),
          ...(m.joins ? { joins: m.joins } : {})
        }
      }),
      rounds: toForm(shown.form).rounds.map((r) => ({
        ...r,
        who: r.who.map((id) => normalizeHandle(id, 'agent'))
      }))
    }
    try {
      const res = await api.teams.create(req)
      if (!res.ok) {
        setError(res.error)
        setBusy(false)
        return
      }
      closing.current.launched = true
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

        {templates.length > 0 && (
          <div className="team-template-row">
            <label className="secret-label" htmlFor="team-template">
              Start from
            </label>
            <select
              id="team-template"
              className="picker-input"
              disabled={busy}
              value={loaded}
              onChange={(e) => loadTemplate(e.target.value)}
            >
              <option value="">No template</option>
              {templates.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.name}
                </option>
              ))}
            </select>
            {loaded && (
              <button
                type="button"
                className="activity-chip"
                disabled={busy}
                onClick={() => void deleteTemplate(loaded)}
              >
                Delete template
              </button>
            )}
          </div>
        )}

        {notice && (
          <p className="team-notice" role="status">
            <span>{notice.text}</span>
            {notice.action && (
              <button
                type="button"
                className="activity-chip"
                disabled={busy}
                onClick={() => {
                  if (notice.action) act(notice.action)
                }}
              >
                {notice.action.kind === 'startOver' ? 'Start over' : 'Undo'}
              </button>
            )}
          </p>
        )}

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
          onChange={(e) => setForm({ goal: e.target.value })}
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
              onChange={(e) => setForm({ title: e.target.value })}
            />
          </div>
          <div className="team-dialog-field">
            <label className="secret-label" htmlFor="team-cwd">
              Directory
            </label>
            <RepoField
              id="team-cwd"
              value={cwd}
              disabled={busy}
              onChange={(dir) => setForm({ cwd: dir })}
            />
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
                  <select
                    className="picker-input team-joins-select"
                    aria-label={`Agent ${String(idx + 1)} joins`}
                    disabled={busy || isLeader}
                    value={m.joins ?? ''}
                    title={
                      isLeader
                        ? 'The leader is there from the start'
                        : 'When called: its terminal opens, but it’s told nothing until the leader steers it or a round names it. Stranger: it never sees the goal or the board, only what the leader sends it, in a new conversation each time.'
                    }
                    onChange={(e) =>
                      updateMember(m.uid, {
                        joins: (e.target.value || undefined) as TeamJoins | undefined
                      })
                    }
                  >
                    <option value="">From the start</option>
                    <option value="called">When called</option>
                    <option value="stranger">Stranger</option>
                  </select>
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

        <div className="team-roster-head">
          <span className="secret-label">Rounds (optional)</span>
          <button
            type="button"
            className="activity-chip"
            disabled={busy || rounds.length >= MAX_TEAM_ROUNDS}
            onClick={addRound}
          >
            + Add round
          </button>
        </div>

        {rounds.length > 0 && (
          <div className="team-roster-list" role="list" aria-label="Rounds">
            {rounds.map((r, idx) => {
              const n = String(idx + 1)
              return (
                <div key={r.uid} className="team-roster-row" role="listitem">
                  <div className="team-round-row-top">
                    <span className="team-round-number">{n}</span>
                    <input
                      type="text"
                      className="picker-input"
                      aria-label={`Round ${n} name`}
                      disabled={busy}
                      maxLength={MAX_ROUND_NAME}
                      value={r.name}
                      placeholder={`Round ${n}`}
                      onChange={(e) => updateRound(r.uid, { name: e.target.value })}
                    />
                    <select
                      className="picker-input"
                      aria-label={`Round ${n} answers`}
                      disabled={busy}
                      value={r.mode}
                      title="Sealed: each agent’s answer is held back until everyone’s is in, then they’re all shown together."
                      onChange={(e) =>
                        updateRound(r.uid, { mode: e.target.value as TeamRound['mode'] })
                      }
                    >
                      <option value="open">Open: seen as sent</option>
                      <option value="sealed">Sealed until all are in</option>
                    </select>
                    <label
                      className="team-round-stop"
                      title="The leader shows you the result, and the team waits for your answer before the next round."
                    >
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={r.stop === true}
                        onChange={(e) =>
                          updateRound(r.uid, { stop: e.target.checked ? true : undefined })
                        }
                      />
                      Stop for me
                    </label>
                    <button
                      type="button"
                      className="icon team-remove-btn"
                      aria-label={`Move round ${n} up`}
                      title="Move up"
                      disabled={busy || idx === 0}
                      onClick={() => moveRound(idx, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="icon team-remove-btn"
                      aria-label={`Move round ${n} down`}
                      title="Move down"
                      disabled={busy || idx === rounds.length - 1}
                      onClick={() => moveRound(idx, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="icon team-remove-btn"
                      aria-label={`Remove round ${n}`}
                      title="Remove round"
                      disabled={busy}
                      onClick={() => setForm({ rounds: rounds.filter((x) => x.uid !== r.uid) })}
                    >
                      ×
                    </button>
                  </div>
                  <div className="team-round-who" role="group" aria-label={`Round ${n} agents`}>
                    <button
                      type="button"
                      className={r.who.length === 0 ? 'on' : ''}
                      aria-pressed={r.who.length === 0}
                      disabled={busy}
                      title="Every agent that’s there from the start or has been called in"
                      onClick={() => updateRound(r.uid, { who: [] })}
                    >
                      Everyone
                    </button>
                    {roundable.map((m) => {
                      const on = r.who.includes(m.uid)
                      return (
                        <button
                          key={m.uid}
                          type="button"
                          className={on ? 'on' : ''}
                          aria-pressed={on}
                          disabled={busy}
                          onClick={() =>
                            updateRound(r.uid, {
                              who: on ? r.who.filter((u) => u !== m.uid) : [...r.who, m.uid]
                            })
                          }
                        >
                          @{m.id}
                        </button>
                      )
                    })}
                  </div>
                  <textarea
                    className="picker-input team-round-text"
                    aria-label={`Round ${n} instructions`}
                    rows={2}
                    spellCheck={false}
                    disabled={busy}
                    maxLength={MAX_ROUND_BRIEF}
                    value={r.brief}
                    placeholder="What these agents should do. They see it when the round starts."
                    onChange={(e) => updateRound(r.uid, { brief: e.target.value })}
                  />
                  <textarea
                    className="picker-input team-round-text"
                    aria-label={`Round ${n} notes for the leader`}
                    rows={1}
                    spellCheck={false}
                    disabled={busy}
                    maxLength={MAX_ROUND_BRIEF}
                    value={r.notes ?? ''}
                    placeholder="Notes for the leader only (optional)"
                    onChange={(e) => updateRound(r.uid, { notes: e.target.value || undefined })}
                  />
                </div>
              )
            })}
          </div>
        )}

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
                onClick={() => setForm({ workspaceMode: 'shared' })}
              >
                Shared directory
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={workspaceMode === 'worktrees'}
                className={workspaceMode === 'worktrees' ? 'on' : ''}
                disabled={busy}
                onClick={() => setForm({ workspaceMode: 'worktrees' })}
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
                onClick={() => setForm({ yolo: false })}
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
                onClick={() => setForm({ yolo: true })}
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
              onChange={(e) => setForm({ deliveryMode: e.target.value as TeamDeliveryMode })}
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
                onClick={() => setForm({ layoutMode: 'split' })}
              >
                Split tab
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={layoutMode === 'tabs'}
                className={layoutMode === 'tabs' ? 'on' : ''}
                disabled={busy}
                onClick={() => setForm({ layoutMode: 'tabs' })}
              >
                Separate tabs
              </button>
            </div>
          </div>
        </div>

        {!yolo && harnessSummary.names.includes(harnessLabel('codex')) && (
          <p className="team-permissions-hint">
            With <strong>Ask</strong>, Codex stops for your approval before it posts to the board,
            because its sandbox blocks Cockpit&apos;s socket. To let it post, add{' '}
            <code>{CODEX_BOARD_RULE}</code> to <code>~/.codex/rules/default.rules</code>.
          </p>
        )}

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

        {templateName !== null && (
          <div className="team-template-row">
            <label className="secret-label" htmlFor="team-template-name">
              Template name
            </label>
            <input
              id="team-template-name"
              className="picker-input"
              type="text"
              autoFocus
              spellCheck={false}
              maxLength={MAX_TEMPLATE_NAME}
              value={templateName}
              onFocus={(e) => e.target.select()}
              onChange={(e) => setTemplateName(e.target.value)}
              onKeyDown={(e) => {
                // Enter would launch the team and Escape close the dialog.
                if (e.key !== 'Enter' && e.key !== 'Escape') return
                e.preventDefault()
                e.stopPropagation()
                if (e.key === 'Enter') void saveTemplate()
                else closeTemplateName()
              }}
            />
            <button
              type="button"
              className="activity-chip"
              disabled={!templateName.trim()}
              onClick={() => void saveTemplate()}
            >
              {replaces ? 'Replace' : 'Save'}
            </button>
            <button type="button" className="activity-chip" onClick={closeTemplateName}>
              Cancel
            </button>
          </div>
        )}

        {error && <p className="team-error">{error}</p>}

        <div className="secret-actions">
          <button
            type="button"
            className="team-save-template"
            disabled={busy || templateName !== null}
            onClick={() =>
              setTemplateName(
                loaded ||
                  (title.trim() || goal.trim()
                    ? deriveTeamTitle(goal, title).slice(0, MAX_TEMPLATE_NAME)
                    : '')
              )
            }
          >
            Save as template…
          </button>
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
