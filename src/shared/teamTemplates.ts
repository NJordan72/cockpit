// What the New agent team dialog holds, and where it can start from: a saved
// template (config.json's `teamTemplates`), an earlier team, or the draft left
// when the dialog was closed. Pure, so it can be unit tested.
import type { Preset } from './config'
import { isEffort, validModel } from './quickCommands'
import { readRounds, type TeamRound } from './teamRounds'
import {
  defaultTeamMembers,
  deriveTeamTitle,
  detectHarness,
  isMemberId,
  isTeamJoins,
  MAX_MEMBER_FOCUS,
  MAX_MEMBER_NAME,
  MAX_TEAM_GOAL,
  MAX_TEAM_MEMBERS,
  MAX_TEAM_TITLE,
  MIN_TEAM_MEMBERS,
  normalizeHandle,
  TEAM_DELIVERY_MODES,
  TEAM_LAYOUT_MODES,
  TEAM_WORKSPACE_MODES,
  type Team,
  type TeamChecked,
  type TeamDeliveryMode,
  type TeamHarness,
  type TeamLayoutMode,
  type TeamMemberSpec,
  type TeamWorkspaceMode
} from './teams'

export const MAX_TEAM_TEMPLATES = 20
export const MAX_TEMPLATE_NAME = 60

/** Everything the New agent team dialog asks for. */
export interface TeamForm {
  title: string
  goal: string
  cwd: string
  workspaceMode: TeamWorkspaceMode
  deliveryMode: TeamDeliveryMode
  layoutMode: TeamLayoutMode
  yolo: boolean
  members: TeamMemberSpec[]
  rounds: TeamRound[]
}

/** A team setup saved under a name, unique without regard to case. The goal may be empty. */
export interface TeamTemplate extends TeamForm {
  name: string
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const oneOf = <T extends string>(all: readonly T[], v: unknown, otherwise: T): T =>
  all.includes(v as T) ? (v as T) : otherwise

const layoutFor = (count: number): TeamLayoutMode => (count <= 4 ? 'split' : 'tabs')

const cleanName = (name: string): string =>
  name.replace(/\s+/g, ' ').trim().slice(0, MAX_TEMPLATE_NAME).trim()

export const sameTemplateName = (a: string, b: string): boolean =>
  cleanName(a).toLowerCase() === cleanName(b).toLowerCase()

/** The dialog with nothing filled in. */
export function blankTeamForm(presets: readonly Preset[], cwd: string): TeamForm {
  return {
    title: '',
    goal: '',
    cwd,
    workspaceMode: 'shared',
    deliveryMode: 'auto',
    layoutMode: 'split',
    yolo: false,
    members: defaultTeamMembers(presets),
    rounds: []
  }
}

/** True when `a` and `b` would launch the same team. */
export function sameTeamForm(a: TeamForm, b: TeamForm): boolean {
  const key = (f: TeamForm): string =>
    JSON.stringify([
      f.title,
      f.goal,
      f.cwd,
      f.workspaceMode,
      f.deliveryMode,
      f.layoutMode,
      f.yolo,
      f.members.map((m) => [
        m.id,
        m.presetId,
        m.role,
        m.focus ?? '',
        m.model ?? '',
        m.effort ?? '',
        m.joins ?? ''
      ]),
      f.rounds.map((r) => [r.name, r.mode, r.who, r.brief, r.notes ?? '', r.stop === true])
    ])
  return key(a) === key(b)
}

/** The setup of an existing team, to start another one from. */
export function teamFormFrom(team: Team): TeamForm {
  return {
    // A title the goal gave the team is left for the next goal to give.
    title: team.title === deriveTeamTitle(team.goal) ? '' : team.title,
    goal: team.goal,
    cwd: team.cwd,
    workspaceMode: team.workspaceMode,
    deliveryMode: team.deliveryMode,
    layoutMode: layoutFor(team.members.length),
    yolo: team.yolo,
    members: team.members.map((m) => ({
      id: m.id,
      name: m.name,
      presetId: m.presetId,
      role: m.role,
      ...(m.focus ? { focus: m.focus } : {}),
      ...(m.model ? { model: m.model } : {}),
      ...(m.effort ? { effort: m.effort } : {}),
      ...(m.joins ? { joins: m.joins } : {})
    })),
    rounds: team.rounds ?? []
  }
}

/**
 * `form` with agents whose preset is gone from config.json moved to one that
 * exists: the same harness when `harnessOf` knows it, else the first agent.
 * Returns the handles that moved. A model is dropped when the harness changes.
 */
export function withKnownPresets(
  form: TeamForm,
  presets: readonly Preset[],
  harnessOf: (handle: string) => TeamHarness | undefined = () => undefined
): { form: TeamForm; moved: string[] } {
  const agents = presets.filter((p) => Boolean(p.command))
  const pool = agents.length > 0 ? agents : presets
  const known = new Set(presets.map((p) => p.id))
  const moved: string[] = []
  const members = form.members.map((m) => {
    if (known.has(m.presetId)) return m
    const harness = harnessOf(m.id)
    const same =
      harness && harness !== 'custom'
        ? pool.find((p) => detectHarness(p.command) === harness)
        : undefined
    const preset = same ?? pool[0]
    if (!preset) return m
    moved.push(m.id)
    const next: TeamMemberSpec = { ...m, presetId: preset.id, name: preset.name }
    if (!same) delete next.model
    return next
  })
  return { form: moved.length > 0 ? { ...form, members } : form, moved }
}

function readMemberSpec(v: unknown): TeamMemberSpec | null {
  if (!isObj(v)) return null
  const id = text(v.id).toLowerCase()
  const presetId = text(v.presetId)
  if (!isMemberId(id) || !presetId) return null
  const spec: TeamMemberSpec = {
    id,
    name: text(v.name).slice(0, MAX_MEMBER_NAME) || id,
    presetId,
    role: v.role === 'leader' ? 'leader' : 'worker'
  }
  const focus = text(v.focus).slice(0, MAX_MEMBER_FOCUS)
  if (focus) spec.focus = focus
  const model = text(v.model)
  if (validModel(model)) spec.model = model
  if (isEffort(v.effort)) spec.effort = v.effort
  if (isTeamJoins(v.joins)) spec.joins = v.joins
  return spec
}

function readTeamTemplate(v: unknown): TeamTemplate | null {
  if (!isObj(v) || !Array.isArray(v.members)) return null
  const name = cleanName(text(v.name))
  const goal = text(v.goal)
  if (!name || goal.length > MAX_TEAM_GOAL) return null

  const members: TeamMemberSpec[] = []
  const seen = new Set<string>()
  for (const raw of v.members) {
    const spec = readMemberSpec(raw)
    if (!spec || seen.has(spec.id) || members.length === MAX_TEAM_MEMBERS) continue
    seen.add(spec.id)
    members.push(spec)
  }
  if (members.length < MIN_TEAM_MEMBERS) return null
  // Exactly one leader: the first one marked, or the first agent.
  const leader = Math.max(
    members.findIndex((m) => m.role === 'leader'),
    0
  )
  members.forEach((m, i) => (m.role = i === leader ? 'leader' : 'worker'))
  delete members[leader]?.joins

  return {
    name,
    title: text(v.title).slice(0, MAX_TEAM_TITLE),
    goal,
    cwd: text(v.cwd).slice(0, 1024),
    workspaceMode: oneOf(TEAM_WORKSPACE_MODES, v.workspaceMode, 'shared'),
    deliveryMode: oneOf(TEAM_DELIVERY_MODES, v.deliveryMode, 'auto'),
    layoutMode: oneOf(TEAM_LAYOUT_MODES, v.layoutMode, layoutFor(members.length)),
    yolo: v.yolo === true,
    members,
    rounds: readRounds(v.rounds, members)
  }
}

/** config.json's `teamTemplates`, without bad entries or a second use of a name. */
export function readTeamTemplates(v: unknown): TeamTemplate[] {
  if (!Array.isArray(v)) return []
  const out: TeamTemplate[] = []
  for (const raw of v) {
    const template = readTeamTemplate(raw)
    if (!template || out.some((t) => sameTemplateName(t.name, template.name))) continue
    out.push(template)
    if (out.length === MAX_TEAM_TEMPLATES) break
  }
  return out
}

/** `templates` with `form` saved as `name`, in place of a template already called that. */
export function putTeamTemplate(
  templates: readonly TeamTemplate[],
  name: string,
  form: TeamForm
): TeamChecked<TeamTemplate[]> {
  const fail = (error: string): TeamChecked<TeamTemplate[]> => ({ ok: false, error })
  if (!cleanName(name)) return fail('Name the template')
  if (form.goal.trim().length > MAX_TEAM_GOAL) {
    return fail(`Goal must be at most ${String(MAX_TEAM_GOAL)} characters`)
  }
  // The handles a launch would give them, so a template never drops an agent.
  const members = form.members.map((m) => ({ ...m, id: normalizeHandle(m.id, 'agent') }))
  const twice = members.find((m, i) => members.findIndex((o) => o.id === m.id) !== i)
  if (twice) return fail(`Duplicate agent handle "@${twice.id}"`)
  const rounds = form.rounds.map((r) => ({
    ...r,
    who: r.who.map((id) => normalizeHandle(id, 'agent'))
  }))
  const template = readTeamTemplate({ ...form, members, rounds, name })
  if (!template) return fail(`A team needs at least ${String(MIN_TEAM_MEMBERS)} agents`)

  const at = templates.findIndex((t) => sameTemplateName(t.name, template.name))
  if (at >= 0) return { ok: true, value: templates.map((t, i) => (i === at ? template : t)) }
  if (templates.length >= MAX_TEAM_TEMPLATES) {
    return fail(
      `You have ${String(MAX_TEAM_TEMPLATES)} templates, the most there can be. Delete one first.`
    )
  }
  return { ok: true, value: [...templates, template] }
}
