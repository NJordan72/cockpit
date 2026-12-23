// Cross-harness agent teams: a shared goal, a roster of agents spanning
// different CLI harnesses (Claude Code, Codex, Antigravity CLI, or custom
// commands), one delegated leader who steers the rest, and a shared message
// board. Pure, so validation, mention routing, Markdown rendering, and prompt
// generation can be unit tested.
import { validHost, type Preset } from './config'
import { EFFORTS, isEffort, validModel, type Effort } from './quickCommands'
import {
  checkRounds,
  leaderRoundCue,
  leaderRoundEnd,
  readRounds,
  readRoundState,
  roundFooter,
  roundPlan,
  roundProgress,
  roundTitle,
  sitsOut,
  type RoundState,
  type TeamRound
} from './teamRounds'
import type { AgentKind, SessionStatus } from './widgets'

export const TEAM_VERSION = 1

export const MIN_TEAM_MEMBERS = 2
export const MAX_TEAM_MEMBERS = 12
export const MAX_TEAM_TITLE = 120
export const MAX_TEAM_GOAL = 20_000
export const MAX_MEMBER_NAME = 40
export const MAX_MEMBER_FOCUS = 200
export const MAX_BOARD_MESSAGE = 16_000
export const MAX_BOARD_SUMMARY = 4_000
export const MAX_BOARD_VIEW_MESSAGES = 500
/** Maximum size of a single HTTP request body to /v1/teams. */
export const MAX_TEAM_BODY_BYTES = 256 * 1024

export const TEAM_WORKSPACE_MODES = ['shared', 'worktrees'] as const
export type TeamWorkspaceMode = (typeof TEAM_WORKSPACE_MODES)[number]

export const TEAM_DELIVERY_MODES = ['auto', 'leader-only', 'manual'] as const
export type TeamDeliveryMode = (typeof TEAM_DELIVERY_MODES)[number]

export const TEAM_STATUSES = ['active', 'paused', 'completed', 'stopped'] as const
export type TeamStatus = (typeof TEAM_STATUSES)[number]

export const TEAM_LAYOUT_MODES = ['split', 'tabs'] as const
export type TeamLayoutMode = (typeof TEAM_LAYOUT_MODES)[number]

export const BOARD_MESSAGE_KINDS = [
  'post',
  'directive',
  'report',
  'blocker',
  'status',
  'complete',
  /** The leader asking the user, which holds the team until they answer. */
  'question',
  /** Cockpit starting a round, with its instructions. */
  'round',
  'system'
] as const
export type BoardMessageKind = (typeof BOARD_MESSAGE_KINDS)[number]

export type TeamHarness = AgentKind | 'custom'
export type TeamRole = 'leader' | 'worker'

/**
 * How an agent that isn't there from the start comes in:
 * - called: its terminal opens with the team's, but it's told nothing until
 *   it's addressed or a round names it. Then it gets the goal and joins in.
 * - stranger: it never sees the goal, the roster, or the board, only what the
 *   leader or the user sends it, in a new conversation each time.
 */
export type TeamJoins = 'called' | 'stranger'
export const isTeamJoins = (v: unknown): v is TeamJoins => v === 'called' || v === 'stranger'

export type TeamChecked<T> = { ok: true; value: T } | { ok: false; error: string }

/** Persisted binding on a terminal PaneNode tying that pane to a team member. */
export interface TeamRef {
  teamId: string
  memberId: string
}

/** Compact team membership info attached to PaneSession for Sessions and Toolbar. */
export interface PaneTeamInfo {
  teamId: string
  teamTitle: string
  memberId: string
  role: TeamRole
  harness: TeamHarness
  yolo?: boolean
}

/** One agent requested when creating a team. */
export interface TeamMemberSpec {
  id: string
  name?: string
  presetId: string
  role: TeamRole
  focus?: string
  /** Optional `--model` override for Claude Code, Codex, or Antigravity CLI. */
  model?: string
  /** Optional reasoning effort override for Claude Code, Codex, or Antigravity CLI. */
  effort?: Effort
  /** Left out for an agent that's there from the start. */
  joins?: TeamJoins
}

/** Input accepted when creating a new cross-harness team. */
export interface TeamCreateRequest {
  title?: string
  goal: string
  cwd: string
  workspaceMode: TeamWorkspaceMode
  deliveryMode?: TeamDeliveryMode
  layoutMode?: TeamLayoutMode
  /** Run built-in team harnesses without interactive approval prompts. */
  yolo?: boolean
  members: TeamMemberSpec[]
  rounds?: TeamRound[]
}

/** Persisted member state stored inside ~/.cockpit/teams/<id>/team.json. */
export interface TeamMember {
  id: string
  name: string
  presetId: string
  presetName: string
  harness: TeamHarness
  remote: boolean
  role: TeamRole
  focus?: string
  /** Optional `--model` override for Claude Code, Codex, or Antigravity CLI. */
  model?: string
  /** Optional reasoning effort override for Claude Code, Codex, or Antigravity CLI. */
  effort?: Effort
  joins?: TeamJoins
  /** It has been told nothing yet, and won't be until it's addressed or a round names it. */
  standby?: true
  /** Resolved working directory (with ~ for home), or host:dir for remote presets. */
  cwd: string
  /** Branch name when the team uses isolated git worktrees. */
  branch?: string
  /** Current Cockpit terminal pane bound to this member, or null when offline. */
  paneId: string | null
  /** Highest board sequence number already delivered to or read by this member. */
  lastDeliveredSeq: number
}

/** Persisted team metadata stored in ~/.cockpit/teams/<id>/team.json. */
export interface Team {
  id: string
  title: string
  goal: string
  cwd: string
  workspaceMode: TeamWorkspaceMode
  deliveryMode: TeamDeliveryMode
  /** True when built-in harness panes skip interactive tool approvals (YOLO mode). */
  yolo: boolean
  status: TeamStatus
  summary?: string
  nextSeq: number
  members: TeamMember[]
  rounds?: TeamRound[]
  /** Set whenever `rounds` is. */
  round?: RoundState
  /** The board message the user hasn't answered yet. Only what they send is delivered until they do. */
  asking?: number
  createdAt: number
  updatedAt: number
  completedAt?: number
}

/** One message on a team's shared message board. */
export interface BoardMessage {
  seq: number
  id: string
  at: number
  /** Member handle, "user", or "system". */
  from: string
  fromHarness?: TeamHarness | 'user' | 'system'
  fromRole?: TeamRole | 'user' | 'system'
  kind: BoardMessageKind
  /** Resolved member handles that should receive this message. Empty for board-only notes. */
  to: string[]
  body: string
  replyTo?: number
}

/** Member enriched with live pane status and unread count for the renderer. */
export interface TeamMemberView extends TeamMember {
  status: SessionStatus | 'offline'
  statusMessage: string | null
  pendingCount: number
}

/** Live snapshot of a team sent over IPC to the renderer. */
export interface TeamView extends Omit<Team, 'members'> {
  dir: string
  boardPath: string
  members: TeamMemberView[]
  messages: BoardMessage[]
  messageCount: number
}

/** Launch instruction returned for each pane when a team is created. */
export interface TeamLaunchPane {
  memberId: string
  name: string
  presetId: string
  role: TeamRole
  harness: TeamHarness
  cwd: string
  paneId: string
  prompt: string
}

export type TeamCreateResult =
  | { ok: true; team: TeamView; launches: TeamLaunchPane[]; layoutMode: TeamLayoutMode }
  | { ok: false; error: string }

export type TeamAction = 'pause' | 'resume' | 'complete' | 'stop' | 'remove'

export interface TeamPostRequest {
  teamId: string
  body: string
  to?: string[]
  kind?: 'post' | 'directive' | 'status'
  replyTo?: number
}

export type TeamPostResult =
  | { ok: true; message: BoardMessage }
  /** The report was kept with a sealed round's answers, and isn't on the board. */
  | { ok: true; sealed: string }
  | { ok: false; error: string }

/** Where to go next: a round's index, or null to stay put. */
export type RoundMove = 'next' | 'again' | 'show' | number

export interface TeamAnswerRequest {
  teamId: string
  body: string
  /** The round to start with the answer, or null to carry on as before. */
  to: 'next' | 'again' | number | null
}
export type TeamResult = { ok: true } | { ok: false; error: string }

export interface TeamBoardPaneRequest {
  teamId: string
  title?: string
  where: 'tab' | 'row'
}

export interface TeamReopenMemberResult {
  ok: true
  launch: TeamLaunchPane
}

export type TeamReopenResult = TeamReopenMemberResult | { ok: false; error: string }

const TEAM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const MEMBER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const RESERVED_HANDLES = new Set(['all', 'everyone', 'team', 'user', 'system'])
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=\S*$/
const BUILTIN_HARNESSES = new Set<string>(['claude', 'codex', 'agy'] satisfies AgentKind[])

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

export const isTeamId = (id: unknown): id is string => typeof id === 'string' && TEAM_ID_RE.test(id)

export const isMemberId = (id: unknown): id is string =>
  typeof id === 'string' && MEMBER_ID_RE.test(id) && !RESERVED_HANDLES.has(id)

export function isTeamRef(v: unknown): v is TeamRef {
  return isObj(v) && isTeamId(v.teamId) && isMemberId(v.memberId)
}

/** Detects which built-in harness a preset command runs, or "custom" for other commands. */
export function detectHarness(command: string | undefined): TeamHarness {
  if (!command) return 'custom'
  const word = /\S+/g
  let m: RegExpExecArray | null
  while ((m = word.exec(command))) {
    if (ENV_ASSIGNMENT.test(m[0])) continue
    const name = m[0].slice(m[0].lastIndexOf('/') + 1)
    return BUILTIN_HARNESSES.has(name) ? (name as AgentKind) : 'custom'
  }
  return 'custom'
}

export function harnessLabel(harness: TeamHarness | 'user' | 'system'): string {
  switch (harness) {
    case 'claude':
      return 'Claude Code'
    case 'codex':
      return 'Codex'
    case 'agy':
      return 'Antigravity CLI'
    case 'custom':
      return 'Custom CLI'
    case 'user':
      return 'User'
    case 'system':
      return 'System'
  }
}

export function harnessShortLabel(harness: TeamHarness | 'user' | 'system'): string {
  switch (harness) {
    case 'claude':
      return 'Claude'
    case 'codex':
      return 'Codex'
    case 'agy':
      return 'agy'
    case 'custom':
      return 'Custom'
    case 'user':
      return 'User'
    case 'system':
      return 'System'
  }
}

/** Converts arbitrary text into a valid lowercase @mention handle. */
export function normalizeHandle(raw: string, fallback = 'agent'): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/g, '')
    .slice(0, 32)
  if (!cleaned || RESERVED_HANDLES.has(cleaned)) return fallback
  return cleaned
}

/** Returns a short title from `explicit` or the first non-empty line of `goal`. */
export function deriveTeamTitle(goal: string, explicit?: string): string {
  const trimmedExplicit = explicit?.trim()
  const firstGoalLine = goal
    .split(/\r?\n/)
    .find((line) => line.trim())
    ?.trim()
  const raw =
    trimmedExplicit && trimmedExplicit.length > 0
      ? trimmedExplicit
      : firstGoalLine && firstGoalLine.length > 0
        ? firstGoalLine
        : 'Team'
  const singleLine = raw.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= MAX_TEAM_TITLE) return singleLine
  return `${singleLine.slice(0, MAX_TEAM_TITLE - 1).trimEnd()}…`
}

/** Safe git branch name for a member worktree, e.g. `team/auth-refactor-t1a2b/codex-1`. */
export function memberBranchName(teamTitle: string, teamId: string, memberId: string): string {
  const slug = teamTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
  const suffix =
    teamId
      .slice(-6)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '') || 'team'
  const prefix = slug ? `${slug}-${suffix}` : suffix
  return `team/${prefix}/${memberId}`
}

/** Returns the delegated leader of `members`, or null if none is marked. */
export function teamLeader<T extends Pick<TeamMember, 'role'>>(members: readonly T[]): T | null {
  return members.find((m) => m.role === 'leader') ?? null
}

/** Counts distinct harness types represented in a roster. */
export function distinctHarnesses(
  members: readonly Pick<TeamMember, 'harness' | 'presetId'>[]
): number {
  const kinds = new Set<string>()
  for (const m of members) {
    kinds.add(m.harness === 'custom' ? `custom:${m.presetId}` : m.harness)
  }
  return kinds.size
}

/** Formats a member's optional model and effort overrides, e.g. `opus · high`. */
export function formatMemberConfig(
  member: Pick<TeamMember, 'model' | 'effort'>,
  separator = ' · '
): string {
  return [member.model, member.effort].filter(Boolean).join(separator)
}

export interface NormalizedMemberSpec {
  id: string
  name: string
  preset: Preset
  harness: TeamHarness
  remote: boolean
  role: TeamRole
  focus?: string
  model?: string
  effort?: Effort
  joins?: TeamJoins
}

export interface NormalizedTeamCreate {
  title: string
  goal: string
  cwd: string
  workspaceMode: TeamWorkspaceMode
  deliveryMode: TeamDeliveryMode
  layoutMode: TeamLayoutMode
  yolo: boolean
  members: NormalizedMemberSpec[]
  rounds: TeamRound[]
}

/** Validates a team creation request against the user's configured presets. */
export function validateTeamCreate(
  raw: unknown,
  presets: readonly Preset[]
): TeamChecked<NormalizedTeamCreate> {
  const fail = (error: string): TeamChecked<NormalizedTeamCreate> => ({ ok: false, error })
  if (!isObj(raw)) return fail('Team request must be an object')

  const goal = typeof raw.goal === 'string' ? raw.goal.trim() : ''
  if (!goal) return fail('Enter a goal for the team')
  if (goal.length > MAX_TEAM_GOAL) {
    return fail(`Goal must be at most ${String(MAX_TEAM_GOAL)} characters`)
  }

  const explicitTitle = typeof raw.title === 'string' ? raw.title.trim() : undefined
  if (explicitTitle && explicitTitle.length > MAX_TEAM_TITLE) {
    return fail(`Title must be at most ${String(MAX_TEAM_TITLE)} characters`)
  }
  const title = deriveTeamTitle(goal, explicitTitle)

  const cwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : ''
  if (!cwd || cwd.length > 1024) return fail('Choose a working directory for the team')

  const workspaceMode = raw.workspaceMode
  if (workspaceMode !== 'shared' && workspaceMode !== 'worktrees') {
    return fail('Workspace mode must be "shared" or "worktrees"')
  }

  const deliveryMode: TeamDeliveryMode =
    raw.deliveryMode === undefined
      ? 'auto'
      : TEAM_DELIVERY_MODES.includes(raw.deliveryMode as TeamDeliveryMode)
        ? (raw.deliveryMode as TeamDeliveryMode)
        : 'auto'
  if (
    raw.deliveryMode !== undefined &&
    !TEAM_DELIVERY_MODES.includes(raw.deliveryMode as TeamDeliveryMode)
  ) {
    return fail('Delivery mode must be "auto", "leader-only", or "manual"')
  }

  if (raw.yolo !== undefined && typeof raw.yolo !== 'boolean') {
    return fail('YOLO mode must be true or false')
  }
  const yolo = raw.yolo === true

  if (!Array.isArray(raw.members)) return fail('Add at least two agents to the team')
  if (raw.members.length < MIN_TEAM_MEMBERS) {
    return fail(`A team needs at least ${String(MIN_TEAM_MEMBERS)} agents`)
  }
  if (raw.members.length > MAX_TEAM_MEMBERS) {
    return fail(`A team can have at most ${String(MAX_TEAM_MEMBERS)} agents`)
  }

  const defaultLayout: TeamLayoutMode = raw.members.length <= 4 ? 'split' : 'tabs'
  if (
    raw.layoutMode !== undefined &&
    !TEAM_LAYOUT_MODES.includes(raw.layoutMode as TeamLayoutMode)
  ) {
    return fail('Layout mode must be "split" or "tabs"')
  }
  const layoutMode: TeamLayoutMode =
    raw.layoutMode === 'split' || raw.layoutMode === 'tabs' ? raw.layoutMode : defaultLayout

  const presetById = new Map(presets.map((p) => [p.id, p]))
  const seenIds = new Set<string>()
  const members: NormalizedMemberSpec[] = []
  let leaderCount = 0

  for (let i = 0; i < raw.members.length; i++) {
    const entry: unknown = raw.members[i]
    if (!isObj(entry)) return fail(`Agent ${String(i + 1)} is invalid`)
    const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : ''
    if (!isMemberId(id)) {
      return fail(
        `Agent ${String(i + 1)} needs a handle of lowercase letters, digits, "_" or "-" (not reserved like "all" or "user")`
      )
    }
    if (seenIds.has(id)) return fail(`Duplicate agent handle "@${id}"`)
    seenIds.add(id)

    const presetId = typeof entry.presetId === 'string' ? entry.presetId.trim() : ''
    const preset = presetById.get(presetId)
    if (!preset) return fail(`Agent "@${id}" names an unknown preset "${presetId}"`)

    const role = entry.role
    if (role !== 'leader' && role !== 'worker') {
      return fail(`Agent "@${id}" role must be "leader" or "worker"`)
    }
    if (role === 'leader') leaderCount++

    const nameRaw = typeof entry.name === 'string' ? entry.name.trim() : ''
    const name = (nameRaw || id).slice(0, MAX_MEMBER_NAME)
    const focusRaw = typeof entry.focus === 'string' ? entry.focus.trim() : ''
    const focus = focusRaw ? focusRaw.slice(0, MAX_MEMBER_FOCUS) : undefined
    const harness = detectHarness(preset.command)
    const remote = Boolean(preset.host && validHost(preset.host))

    const modelRaw = typeof entry.model === 'string' ? entry.model.trim() : ''
    if (modelRaw && !validModel(modelRaw)) {
      return fail(`Agent "@${id}" has an invalid model name "${modelRaw}"`)
    }
    const effortRaw = typeof entry.effort === 'string' ? entry.effort.trim() : ''
    if (effortRaw && !isEffort(effortRaw)) {
      return fail(`Agent "@${id}" effort must be one of ${EFFORTS.join(', ')}`)
    }
    if (entry.joins !== undefined && !isTeamJoins(entry.joins)) {
      return fail(`Agent "@${id}" must join from the start, when called, or as a stranger`)
    }
    if (role === 'leader' && entry.joins) {
      return fail('The team leader has to be there from the start')
    }
    const model = harness !== 'custom' && modelRaw ? modelRaw : undefined
    const effort = harness !== 'custom' && isEffort(effortRaw) ? effortRaw : undefined

    members.push({
      id,
      name,
      preset,
      harness,
      remote,
      role,
      ...(focus ? { focus } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(entry.joins ? { joins: entry.joins } : {})
    })
  }

  if (leaderCount === 0) return fail('Delegate one agent as the team leader')
  if (leaderCount > 1) return fail('Only one agent can be the team leader')

  const rounds = checkRounds(raw.rounds, members)
  if (!rounds.ok) return rounds

  return {
    ok: true,
    value: {
      title,
      goal,
      cwd,
      workspaceMode,
      deliveryMode,
      layoutMode,
      yolo,
      members,
      rounds: rounds.value
    }
  }
}

/**
 * Extracts `@handle` tokens from message text, ignoring email addresses such
 * as `alice@example.com` by requiring whitespace or punctuation before `@`.
 */
export function parseMentions(body: string): string[] {
  const found: string[] = []
  const re = /(?:^|[\s([{"'`,;:])@([a-z0-9][a-z0-9_-]{0,31})(?![a-z0-9_.-])/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(body))) {
    const handle = (match[1] ?? '').toLowerCase()
    if (handle && !found.includes(handle)) found.push(handle)
  }
  return found
}

/**
 * Resolves explicit recipients and `@mentions` in a board message to concrete
 * member handles. Expands `all`/`everyone`/`team` to every member except the
 * sender, maps `lead`/`leader` to the current leader's handle, and routes
 * `report` and `blocker` messages to the leader automatically. An agent that's
 * sitting out is only reached by name in `explicitTo`, and only from the
 * leader or the user: talk about it, or to everyone, mustn't call it in.
 */
export function resolveRecipients(opts: {
  members: readonly Pick<TeamMember, 'id' | 'role' | 'joins' | 'standby'>[]
  from: string
  explicitTo?: readonly string[]
  body: string
  kind: BoardMessageKind
}): string[] {
  const leaderId = teamLeader(opts.members)?.id ?? null
  const validIds = new Set(opts.members.map((m) => m.id))
  const out = new Set(opts.members.filter(sitsOut).map((m) => m.id))
  const mayCall = opts.from === 'user' || opts.from === leaderId
  const resolved = new Set<string>()

  const addToken = (raw: string, byName: boolean): void => {
    const token = raw.trim().toLowerCase().replace(/^@+/, '')
    if (!token) return
    if (token === 'all' || token === 'everyone' || token === 'team') {
      for (const m of opts.members) {
        if (m.id !== opts.from && !out.has(m.id)) resolved.add(m.id)
      }
      return
    }
    if (validIds.has(token)) {
      if (out.has(token) && !(byName && mayCall)) return
      if (token !== opts.from) resolved.add(token)
      return
    }
    if ((token === 'lead' || token === 'leader') && leaderId && leaderId !== opts.from) {
      resolved.add(leaderId)
    }
  }

  for (const t of opts.explicitTo ?? []) {
    for (const part of t.split(',')) addToken(part, true)
  }
  for (const m of parseMentions(opts.body)) addToken(m, false)

  if ((opts.kind === 'report' || opts.kind === 'blocker') && leaderId && leaderId !== opts.from) {
    resolved.add(leaderId)
  }

  // Return in roster order so display and formatting are deterministic.
  return opts.members.map((m) => m.id).filter((id) => resolved.has(id))
}

/** True when `msg` should be auto-delivered to `member` under `mode`. */
export function isDeliverableMessage(
  msg: BoardMessage,
  member: Pick<TeamMember, 'id' | 'lastDeliveredSeq'>,
  mode: TeamDeliveryMode
): boolean {
  if (mode === 'manual') return false
  if (msg.seq <= member.lastDeliveredSeq) return false
  if (msg.from === member.id) return false
  if (msg.kind === 'complete') return false
  if (!msg.to.includes(member.id)) return false
  if (mode === 'leader-only') {
    return (
      msg.kind === 'directive' ||
      msg.kind === 'round' ||
      msg.from === 'user' ||
      msg.fromRole === 'leader'
    )
  }
  return true
}

/** Builds a default cross-harness roster from the user's configured presets. */
export function defaultTeamMembers(presets: readonly Preset[]): TeamMemberSpec[] {
  const agents = presets.filter((p) => Boolean(p.command))
  const pool = agents.length > 0 ? agents : presets
  if (pool.length === 0) return []

  // Prefer one preset per distinct built-in harness (Claude, Codex, agy), then others.
  const picked: Preset[] = []
  const seenHarness = new Set<string>()
  for (const p of pool) {
    const h = detectHarness(p.command)
    const key = h === 'custom' ? `custom:${p.id}` : h
    if (seenHarness.has(key)) continue
    seenHarness.add(key)
    picked.push(p)
    if (picked.length === 3) break
  }
  while (picked.length < MIN_TEAM_MEMBERS) {
    const fallback = pool[picked.length % pool.length]
    if (!fallback) break
    picked.push(fallback)
  }

  const usedHandles = new Set<string>()
  return picked.map((preset, index) => {
    const harness = detectHarness(preset.command)
    const base =
      index === 0 ? 'lead' : harness === 'custom' ? normalizeHandle(preset.id, 'agent') : harness
    let handle = index === 0 ? 'lead' : `${base}-1`
    if (usedHandles.has(handle)) {
      for (let n = 2; ; n++) {
        const candidate = `${base}-${String(n)}`
        if (!usedHandles.has(candidate)) {
          handle = candidate
          break
        }
      }
    }
    usedHandles.add(handle)
    return {
      id: handle,
      name: index === 0 ? 'Lead' : preset.name,
      presetId: preset.id,
      role: index === 0 ? 'leader' : 'worker'
    }
  })
}

/** Picks the next suggested agent row when the user clicks "Add agent" in the dialog. */
export function nextTeamMemberSpec(
  existing: readonly TeamMemberSpec[],
  presets: readonly Preset[]
): TeamMemberSpec | null {
  const agents = presets.filter((p) => Boolean(p.command))
  const pool = agents.length > 0 ? agents : presets
  if (pool.length === 0) return null

  const usage = new Map<string, number>()
  for (const m of existing) usage.set(m.presetId, (usage.get(m.presetId) ?? 0) + 1)
  // Pick the least-used preset so adding agents naturally spans harnesses.
  const preset = [...pool].sort((a, b) => (usage.get(a.id) ?? 0) - (usage.get(b.id) ?? 0))[0]
  if (!preset) return null

  const harness = detectHarness(preset.command)
  const base = harness === 'custom' ? normalizeHandle(preset.id, 'agent') : harness
  const taken = new Set(existing.map((m) => m.id.toLowerCase()))
  for (let n = 1; ; n++) {
    const candidate = `${base}-${String(n)}`
    if (!taken.has(candidate)) {
      return {
        id: candidate,
        name: preset.name,
        presetId: preset.id,
        role: 'worker'
      }
    }
  }
}

function formatClock(at: number): string {
  return new Date(at).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
}

function kindTag(kind: BoardMessageKind): string {
  switch (kind) {
    case 'directive':
      return 'DIRECTIVE'
    case 'report':
      return 'REPORT'
    case 'blocker':
      return 'BLOCKER'
    case 'status':
      return 'STATUS'
    case 'complete':
      return 'COMPLETE'
    case 'question':
      return 'QUESTION FOR THE USER'
    case 'round':
      return 'ROUND'
    case 'system':
      return 'SYSTEM'
    case 'post':
      return 'POST'
  }
}

function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/**
 * Renders the canonical Markdown mirror of a team's shared message board
 * (`~/.cockpit/teams/<id>/BOARD.md`), readable by every harness and by humans.
 */
export function renderBoardMarkdown(team: Team, messages: readonly BoardMessage[]): string {
  const leader = teamLeader(team.members)
  const lines: string[] = [
    `# Team Board: ${team.title}`,
    '',
    `- **Team ID**: \`${team.id}\``,
    `- **Status**: ${team.status}`,
    `- **Leader**: ${leader ? `@${leader.id} (${harnessLabel(leader.harness)})` : 'none'}`,
    `- **Workspaces**: ${team.workspaceMode === 'worktrees' ? 'Isolated git worktrees (one branch per agent)' : `Shared directory (${team.cwd})`}`,
    `- **Delivery**: ${team.deliveryMode}`,
    `- **Permissions**: ${team.yolo ? 'YOLO (skip approvals)' : 'Standard (ask for approvals)'}`,
    ...(team.rounds?.length
      ? [`- **Round**: ${[roundTitle(team), roundProgress(team)].filter(Boolean).join(' — ')}`]
      : []),
    ...(team.asking ? [`- **Waiting for the user**: #${String(team.asking)}`] : []),
    `- **Updated**: ${formatClock(team.updatedAt)}`,
    '',
    '## Goal',
    '',
    team.goal,
    ''
  ]

  if (team.summary) {
    lines.push('## Completion Summary', '', team.summary, '')
  }

  lines.push(
    '## Roster',
    '',
    '| Handle | Role | Harness | Workspace | Focus |',
    '| --- | --- | --- | --- | --- |'
  )
  for (const m of team.members) {
    const role = m.role === 'leader' ? 'Leader' : sitsOut(m) ? 'Sitting out' : 'Worker'
    const harnessMeta = [
      ...(m.remote ? ['SSH'] : []),
      ...(m.model ? [m.model] : []),
      ...(m.effort ? [m.effort] : [])
    ]
    const harness = escapeMarkdownTableCell(
      harnessMeta.length > 0
        ? `${harnessLabel(m.harness)} (${harnessMeta.join(', ')})`
        : harnessLabel(m.harness)
    )
    const ws = escapeMarkdownTableCell(m.branch ? `${m.cwd} (\`${m.branch}\`)` : m.cwd)
    const focus = escapeMarkdownTableCell(m.focus ?? '—')
    lines.push(`| \`@${m.id}\` | ${role} | ${harness} | ${ws} | ${focus} |`)
  }

  lines.push('', '## Messages', '')
  if (messages.length === 0) {
    lines.push('_No messages yet._', '')
  } else {
    for (const msg of messages) {
      const sender = msg.from === 'user' || msg.from === 'system' ? msg.from : `@${msg.from}`
      const metaParts: string[] = []
      if (msg.fromHarness && msg.fromHarness !== 'system') {
        metaParts.push(harnessShortLabel(msg.fromHarness))
      }
      if (msg.fromRole === 'leader') metaParts.push('leader')
      const meta = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : ''
      const recipients = msg.to.length > 0 ? ` -> ${msg.to.map((r) => `@${r}`).join(', ')}` : ''
      const reply = msg.replyTo ? ` [reply to #${String(msg.replyTo)}]` : ''
      lines.push(
        `### #${String(msg.seq)} · ${formatClock(msg.at)} · ${sender}${meta} [${kindTag(msg.kind)}]${recipients}${reply}`,
        '',
        msg.body,
        ''
      )
    }
  }

  return lines.join('\n')
}

function harnessGuidance(member: TeamMember, yolo: boolean): string[] {
  const lines: string[] = [
    'Your teammates run across separate terminal harnesses (such as Claude Code, Codex, and Antigravity CLI). Do not use single-harness subagent or swarm messaging tools to contact teammates; they can only hear you through this shared Cockpit board.'
  ]
  if (member.remote) {
    lines.push(
      'This session runs over SSH with Cockpit forwarding `$COCKPIT_SOCKET`. Use the `curl --unix-socket "$COCKPIT_SOCKET"` commands below instead of the local `cockpit-team` wrapper.'
    )
    return lines
  }
  switch (member.harness) {
    case 'claude':
      lines.push(
        'Cockpit tracks your Claude Code turns through hooks and delivers new `@mentions` and leader directives to your terminal automatically once your turn ends.'
      )
      break
    case 'codex':
      lines.push(
        yolo
          ? 'Cockpit tracks your Codex turns via OSC 7501 and delivers new `@mentions` and leader directives to your terminal once your turn ends. Run `cockpit-team` directly from your shell tool, or inspect `$COCKPIT_TEAM_BOARD`.'
          : 'Cockpit tracks your Codex turns via OSC 7501 and delivers new `@mentions` and leader directives to your terminal once your turn ends. Run `cockpit-team` from your shell tool; if your sandbox blocks `$COCKPIT_SOCKET`, you can still inspect `$COCKPIT_TEAM_BOARD` directly.'
      )
      break
    case 'agy':
      lines.push(
        'Cockpit tracks your Antigravity CLI turns via OSC 7501 and delivers new `@mentions` and leader directives once your turn ends. Run `cockpit-team` through your shell command tool rather than internal `/swarm` commands.'
      )
      break
    case 'custom':
      lines.push(
        'Run `cockpit-team` in your shell to read and post to the board, or inspect `$COCKPIT_TEAM_BOARD` directly.'
      )
      break
  }
  return lines
}

function commandGuide(
  member: TeamMember,
  cliPath: string,
  teamId: string,
  rounds: boolean
): string[] {
  if (member.remote) {
    const base = `curl -q -s --unix-socket "$COCKPIT_SOCKET" -H "X-Cockpit-Session: $COCKPIT_SESSION_ID"`
    const lines = [
      '```sh',
      '# Read board info and roster',
      `${base} http://cockpit/v1/teams/${teamId}/info`,
      '# Read unread board messages',
      `${base} "http://cockpit/v1/teams/${teamId}/messages?unread=1"`,
      '# Post a message (mention @handle, @lead, or @all)',
      `printf '%s' 'Your message here' | ${base} -X POST -H "X-Cockpit-To: lead" --data-binary @- http://cockpit/v1/teams/${teamId}/messages`,
      '# Report progress or a blocker to the leader',
      `printf '%s' 'Summary here' | ${base} -X POST -H "X-Cockpit-Kind: report" --data-binary @- http://cockpit/v1/teams/${teamId}/messages`
    ]
    if (member.role === 'leader') {
      lines.push(
        '# Leader only: steer a worker (or "all")',
        `printf '%s' 'Directive here' | ${base} -X POST -H "X-Cockpit-Kind: directive" -H "X-Cockpit-To: <handle>" --data-binary @- http://cockpit/v1/teams/${teamId}/messages`,
        '# Leader only: stop and wait for the user to answer',
        `printf '%s' 'What to decide' | ${base} -X POST --data-binary @- http://cockpit/v1/teams/${teamId}/ask`,
        ...(rounds
          ? [
              '# Leader only: next round (or round/again, round/show); GET .../round says where it stands',
              `printf '%s' 'Note for them' | ${base} -X POST --data-binary @- http://cockpit/v1/teams/${teamId}/round/next`
            ]
          : []),
        '# Leader only: mark the goal complete',
        `printf '%s' 'Final summary' | ${base} -X POST --data-binary @- http://cockpit/v1/teams/${teamId}/complete`
      )
    }
    lines.push('```')
    return lines
  }

  const lines = [
    `Use \`cockpit-team\` (full path: \`${cliPath}\`). Your identity is set automatically via \`COCKPIT_TEAM_ID\` and \`COCKPIT_TEAM_AGENT\`.`,
    '',
    '```sh',
    'cockpit-team info                               # Goal, roster, live agent status, board path',
    'cockpit-team read                               # Read recent board messages',
    'cockpit-team read --unread                      # Read only messages you have not seen yet',
    'cockpit-team post "Message with @handle"        # Post to board and wake @mentioned agents',
    'cockpit-team post --to <handle> "Message"       # Address one or more handles (comma-separated)',
    'cockpit-team status                             # Live status and unread count for every teammate'
  ]
  if (member.role === 'leader') {
    lines.push(
      'cockpit-team steer <handle|all> "Directive"     # Leader: send a high-priority steering directive',
      'cockpit-team nudge <handle>                     # Leader: wake an idle teammate to check the board',
      'cockpit-team ask "What to decide"               # Leader: stop and wait for the user to answer',
      ...(rounds
        ? [
            'cockpit-team round                              # Where the rounds stand, with your notes',
            'cockpit-team round next ["Note for them"]       # Leader: end this round and start the next',
            'cockpit-team round again ["What to do now"]     # Leader: run this round once more',
            'cockpit-team round show                         # Leader: stop waiting, and show the sealed answers so far'
          ]
        : []),
      'cockpit-team complete "Final summary"           # Leader: close the goal when work is verified'
    )
  } else {
    lines.push(
      'cockpit-team report "What finished + checks"    # Report progress or completion to the leader',
      'cockpit-team block "What is blocking you"       # Alert the leader to a blocker'
    )
  }
  lines.push('```')
  return lines
}

/**
 * Generates the per-agent Markdown instructions file written to
 * `~/.cockpit/teams/<id>/instructions/<memberId>.md`.
 */
export function buildAgentInstructions(
  team: Team,
  member: TeamMember,
  paths: { boardPath: string; instructionsPath: string; cliPath: string }
): string {
  if (member.joins === 'stranger') {
    return [
      `# Instructions for @${member.id}`,
      '',
      'You answer one question at a time, from the message it comes in and nothing else. You aren’t told what it’s for, so don’t go looking.',
      ''
    ].join('\n')
  }
  const leader = teamLeader(team.members)
  const teammates = team.members.filter((m) => m.id !== member.id)
  const isLeader = member.role === 'leader'

  const myCfg = formatMemberConfig(member, ', ')
  const lines: string[] = [
    `# Team Instructions for @${member.id} (${isLeader ? 'Leader' : 'Worker'})`,
    '',
    `- **Team**: ${team.title} (\`${team.id}\`)`,
    `- **Your handle**: \`@${member.id}\` (${member.name})`,
    `- **Your role**: ${isLeader ? 'Delegated Leader' : `Worker (reporting to @${leader?.id ?? 'lead'})`}`,
    `- **Your harness**: ${harnessLabel(member.harness)}${myCfg ? ` (${myCfg})` : ''}${member.remote ? ' over SSH' : ''}`,
    ...(team.yolo ? ['- **Permissions**: YOLO (tool approvals skipped)'] : []),
    `- **Your workspace**: \`${member.cwd}\`${member.branch ? ` (branch \`${member.branch}\`)` : ''}`,
    ...(member.focus ? [`- **Your focus**: ${member.focus}`] : []),
    `- **Shared board file**: \`${paths.boardPath}\``,
    `- **This instructions file**: \`${paths.instructionsPath}\``,
    '',
    '## Goal',
    '',
    team.goal,
    '',
    '## Teammates',
    ''
  ]

  for (const t of teammates) {
    const role = seatLabel(t)
    const cfg = formatMemberConfig(t, ', ')
    const ws = t.branch ? `${t.cwd} on branch \`${t.branch}\`` : t.cwd
    const focus = t.focus ? ` — focus: ${t.focus}` : ''
    lines.push(
      `- \`@${t.id}\` (${role}, ${harnessLabel(t.harness)}${cfg ? `, ${cfg}` : ''}): ${ws}${focus}`
    )
  }

  lines.push('', '## Cross-Harness Notes', '', ...harnessGuidance(member, team.yolo), '')
  lines.push(
    '## Shared Message Board Commands',
    '',
    ...commandGuide(member, paths.cliPath, team.id, Boolean(team.rounds?.length))
  )

  lines.push('', isLeader ? '## Leader Responsibilities' : '## Worker Responsibilities', '')
  const rounds = Boolean(team.rounds?.length)
  if (isLeader && rounds) {
    lines.push(
      '1. Cockpit runs this team in rounds. It gives each round’s instructions, below, to the agents in it as it starts, so don’t assign that work again or post a plan. They don’t see the rounds ahead or your notes: don’t tell them.',
      '2. End your turn while a round is under way. Cockpit wakes you when there’s something to read.',
      '3. When a round has done its job, start the next with `cockpit-team round next`, or run it once more with `cockpit-team round again "<what to do this time>"`.',
      '4. A round that ends with the user ends only when they’ve answered `cockpit-team ask "<what you’re showing them, and what to decide>"`. The whole team waits for that. If they answer in your terminal instead, ask them to answer on the team’s board, which is what lets it go on.',
      '5. Use `cockpit-team steer` for anything one agent needs besides the round’s instructions.',
      '6. After the last round, run `cockpit-team complete "<summary>"`.'
    )
  } else if (isLeader) {
    lines.push(
      '1. Inspect the codebase or problem enough to split the goal into clear, concrete assignments.',
      '2. Post the overall plan to the board and assign each worker with `cockpit-team steer <handle> "<assignment>"`. Name exact files, outputs, and verification checks.',
      team.workspaceMode === 'shared'
        ? '3. All agents share one directory. Keep file ownership disjoint so two agents never edit the same file at once.'
        : '3. Each agent has its own git worktree and branch. Coordinate interface contracts early and decide how branches will be integrated or reviewed.',
      '4. Monitor incoming worker reports and blockers. Steer workers whenever priorities change, assumptions clash, or verification fails.',
      '5. Keep board chatter concise. When you are waiting for workers to finish, end your turn; Cockpit wakes you automatically when workers report or `@mention` you.',
      '6. Once every part of the goal is implemented and verified, summarize what changed and run `cockpit-team complete "<summary>"`.'
    )
  } else if (rounds) {
    lines.push(
      '1. This team works in rounds. Cockpit sends you a round’s instructions when one you’re in starts. Do that round’s work and nothing ahead of it.',
      '2. Between rounds, end your turn and wait. You may sit some of them out.',
      '3. Answer with `cockpit-team report "..."`. In a sealed round nobody sees it until everyone’s is in.',
      `4. If you’re stuck, tell the leader with \`cockpit-team block "<reason>"\`.`,
      `5. All agents ${team.workspaceMode === 'shared' ? 'share one directory: don’t change a file someone else is working on' : 'have their own git worktree: stay in yours'}.`
    )
  } else {
    lines.push(
      `1. You work under leader \`@${leader?.id ?? 'lead'}\`. Follow their directives and keep them updated as your work progresses.`,
      member.focus
        ? `2. You were given an initial focus (${member.focus}). Check the board, inspect your area, and post a short readiness note to \`@${leader?.id ?? 'lead'}\` before making edits that overlap other teammates.`
        : `2. Post a brief check-in to the board and wait for \`@${leader?.id ?? 'lead'}\` to assign your task.`,
      team.workspaceMode === 'shared'
        ? '3. All agents share one directory. Only edit files assigned to you, and coordinate on the board before touching shared files.'
        : `3. Work inside your dedicated git worktree (\`${member.cwd}\`, branch \`${member.branch ?? ''}\`).`,
      '4. Use `cockpit-team report "<summary>"` when you finish a task, naming files changed and checks run. Use `cockpit-team block "<reason>"` immediately if stuck.',
      '5. Avoid ping-pong thank-you replies. Only `@mention` someone when you need them to act. When finished or waiting, end your turn quietly; Cockpit delivers new directives and `@mentions` to your terminal automatically.'
    )
  }

  if (isLeader) {
    const out = sittingOutNotes(team.members)
    if (out.length > 0) lines.push('', '## Agents Sitting Out', '', ...out)
    if (rounds) lines.push('', '## Rounds', '', roundPlan(team))
  }

  lines.push('')
  return lines.join('\n')
}

const seatLabel = (m: TeamMember): string =>
  m.role === 'leader'
    ? 'LEADER'
    : m.joins === 'stranger'
      ? 'stranger'
      : m.standby
        ? 'sitting out'
        : 'worker'

/** How the leader reaches the agents that sit out. */
function sittingOutNotes(members: readonly TeamMember[]): string[] {
  const names = (ms: readonly TeamMember[]): string => ms.map((m) => `@${m.id}`).join(', ')
  const strangers = members.filter((m) => m.joins === 'stranger')
  const later = members.filter((m) => m.joins !== 'stranger' && m.standby)
  return [
    ...(later.length > 0
      ? [
          `- ${names(later)}: told nothing yet. A round that names one brings it in, and so does \`cockpit-team steer <handle> "..."\`; it gets the goal along with your message. Messages to "all" don’t reach it before then.`
        ]
      : []),
    ...(strangers.length > 0
      ? [
          `- ${names(strangers)}: ${strangers.length === 1 ? 'a stranger who has' : 'strangers who have'} never seen the goal, the team, or the board. \`cockpit-team steer <handle> "..."\` sends exactly the text you write and nothing else, in a new conversation every time, so nothing carries over from one question to the next. Ask one thing per message, include everything needed to answer it, and don’t give away what you hope to hear. Several messages queue up, and each answer comes back to you as a report on the question it replies to.`
        ]
      : [])
  ]
}

/** Longer than this and Cockpit won't type a prompt into a pane, so the goal is left for the agent to read. */
const MAX_FIRST_PROMPT = 18_000

/**
 * Compact first prompt sent when a team member's harness starts. Keeps CLI
 * arguments short while giving the agent everything it needs to start right away.
 * `waiting` is what it's being brought in to act on: the round it starts in, or
 * the message that called it. Without any, it checks in and waits for the leader.
 */
export function buildStartupPrompt(
  team: Team,
  member: TeamMember,
  paths: { boardPath: string; instructionsPath: string },
  waiting: readonly BoardMessage[] = []
): string {
  const whole = startupPrompt(team, member, paths, waiting, team.goal)
  if (waiting.length === 0 || whole.length <= MAX_FIRST_PROMPT) return whole
  return startupPrompt(
    team,
    member,
    paths,
    waiting,
    `It’s long, so read it first, in ${paths.instructionsPath}.`
  )
}

function startupPrompt(
  team: Team,
  member: TeamMember,
  paths: { boardPath: string; instructionsPath: string },
  waiting: readonly BoardMessage[],
  goal: string
): string {
  const rounds = Boolean(team.rounds?.length)
  const leader = teamLeader(team.members)
  const roster = team.members
    .map((m) => {
      const tag = seatLabel(m)
      const focus = m.focus ? ` [${m.focus}]` : ''
      const branch = m.branch ? ` branch:${m.branch}` : ''
      return `- @${m.id} (${tag}, ${harnessShortLabel(m.harness)}${branch})${focus}`
    })
    .join('\n')

  const toolNote = member.remote
    ? `Use curl with --unix-socket "$COCKPIT_SOCKET" (see ${paths.instructionsPath}) to communicate.`
    : `Use the \`cockpit-team\` CLI on your PATH (or read ${paths.boardPath}). Full guide: ${paths.instructionsPath}`

  const header = [
    `You are @${member.id} (${member.role === 'leader' ? 'LEADER' : 'worker'}, running in ${harnessLabel(member.harness)}) on Cockpit cross-harness team "${team.title}" (${team.id}).`,
    `Teammates run on different CLI harnesses — communicate with them ONLY through the shared Cockpit message board, not harness-specific swarm/subagent tools.`,
    '',
    'GOAL:',
    goal,
    '',
    'ROSTER:',
    roster,
    '',
    `SHARED BOARD: ${paths.boardPath}`,
    toolNote
  ]

  if (member.role === 'leader') {
    const workers = team.members
      .filter((m) => m.id !== member.id && !sitsOut(m))
      .map((m) => `@${m.id}`)
      .join(', ')
    const out = sittingOutNotes(team.members)
    return [
      ...header,
      '',
      'LEADER COMMANDS:',
      '- `cockpit-team steer <handle|all> "<directive>"` — assign or redirect a worker (wakes them when idle)',
      '- `cockpit-team post "<message>"` — post to the shared board',
      '- `cockpit-team read --unread` / `cockpit-team status` — check board updates and live agent states',
      '- `cockpit-team ask "<what to decide>"` — stop the whole team until the user answers',
      '- `cockpit-team complete "<summary>"` — mark the goal complete once verified',
      '',
      ...(out.length > 0 ? ['SITTING OUT:', ...out, ''] : []),
      ...(rounds
        ? [
            `ROUNDS: Cockpit runs this team in ${String(team.rounds?.length ?? 0)} rounds and gives each one’s instructions to the agents in it, so don’t post a plan or assign that work again. Every round, with your notes, is in ${paths.instructionsPath}. The others see only the round they’re in: don’t tell them what’s ahead.`,
            '',
            leaderRoundCue(team),
            '',
            `FIRST STEP: Read ${paths.instructionsPath}. Then end your turn; Cockpit wakes you when there’s something to read.`
          ]
        : [
            `FIRST STEP: Review the goal and workspace${team.workspaceMode === 'shared' ? ' (keep file ownership disjoint across agents)' : ' (each agent has its own worktree)'}, post your plan to the board, and steer ${workers} with clear first assignments. When waiting for reports, end your turn; Cockpit will wake you automatically when teammates report or mention you.`
          ]),
      ...(waiting.length > 0 ? ['', 'WAITING FOR YOU:', '', messageBlocks(waiting)] : [])
    ].join('\n')
  }

  return [
    ...header,
    '',
    'WORKER COMMANDS:',
    '- `cockpit-team report "<summary>"` — report completed work or milestones to the leader',
    '- `cockpit-team block "<reason>"` — alert the leader immediately if blocked',
    '- `cockpit-team post --to <handle> "<message>"` — coordinate with a teammate',
    '- `cockpit-team read --unread` — read new messages on the shared board',
    '',
    waiting.length > 0
      ? `FIRST STEP: ${member.focus ? `Your focus on this team is “${member.focus}”. ` : ''}Start on this now, without checking in first.\n\n${messageBlocks(waiting)}\n\n${
          waiting.some((m) => m.kind === 'round')
            ? roundFooter(team)
            : 'Report back with `cockpit-team report "..."`, then end your turn. Cockpit wakes you when there’s more.'
        }`
      : member.focus
        ? `FIRST STEP: Your assigned focus is "${member.focus}". Check \`cockpit-team read\`, briefly inspect your area, post a short readiness note with \`cockpit-team post "Ready for ${member.focus}."\`, and follow directives from leader @${leader?.id ?? 'lead'}. End your turn whenever waiting; Cockpit wakes you automatically on new directives or @mentions.`
        : `FIRST STEP: Check \`cockpit-team read\`, post a one-line readiness check-in with \`cockpit-team post "Ready."\`, and wait for your assignment from leader @${leader?.id ?? 'lead'}. End your turn quietly; Cockpit delivers directives and @mentions automatically when they arrive.`
  ].join('\n')
}

/** How much of the messages in one prompt is quoted; Cockpit doesn't type more than 20,000 characters into a pane. */
const MAX_QUOTED = 14_000

/** The messages as an agent reads them, with long ones cut so they all fit. */
function messageBlocks(messages: readonly BoardMessage[]): string {
  const total = messages.reduce((n, m) => n + m.body.length, 0)
  const each = Math.max(200, Math.floor(MAX_QUOTED / Math.max(1, messages.length)))
  return messages
    .map((msg) => {
      const sender = msg.from === 'user' || msg.from === 'system' ? msg.from : `@${msg.from}`
      const harness =
        msg.fromHarness && msg.fromHarness !== 'system'
          ? `, ${harnessShortLabel(msg.fromHarness)}`
          : ''
      const role = msg.fromRole === 'leader' ? ', LEADER' : ''
      const reply = msg.replyTo ? ` (reply to #${String(msg.replyTo)})` : ''
      const body =
        total <= MAX_QUOTED || msg.body.length <= each
          ? msg.body
          : `${msg.body.slice(0, each).trimEnd()}…\n[Cut short. Read all of it with \`cockpit-team read --since ${String(msg.seq - 1)}\`.]`
      return `#${String(msg.seq)} ${sender}${role}${harness} [${kindTag(msg.kind)}]${reply}:\n${body}`
    })
    .join('\n\n')
}

/**
 * What a stranger gets: the text it was sent and how to answer, with nothing
 * about the team, since the point is that it doesn't know.
 */
export function formatStrangerPrompt(
  team: Pick<Team, 'id'>,
  member: Pick<TeamMember, 'remote'>,
  message: Pick<BoardMessage, 'body'>
): string {
  const send = member.remote
    ? `printf '%s' 'Your answer' | curl -q -s --unix-socket "$COCKPIT_SOCKET" -H "X-Cockpit-Session: $COCKPIT_SESSION_ID" -X POST -H "X-Cockpit-Kind: report" --data-binary @- http://cockpit/v1/teams/${team.id}/messages`
    : 'cockpit-team report "Your answer"'
  return `${message.body}\n\n---\nAnswer from this message alone. Don’t look anything up, open any files, or save anything. Send your answer by running this, and then stop:\n\n${send}`
}

/** Formats one or more unread board messages delivered reactively to an agent's PTY. */
export function formatDeliveryPrompt(
  team: Team,
  member: TeamMember,
  messages: readonly BoardMessage[],
  boardPath: string
): string {
  const hasDirective = messages.some((m) => m.kind === 'directive')
  const title = hasDirective
    ? `[Cockpit Team "${team.title}" — DIRECTIVE for @${member.id}]`
    : `[Cockpit Team "${team.title}" — new board update for @${member.id}]`

  const footer = member.remote
    ? `Reply via curl to $COCKPIT_SOCKET (/v1/teams/${team.id}/messages). Do not @mention just to say thanks; end your turn when done or waiting.`
    : member.role === 'leader'
      ? messages.some((m) => m.kind === 'round')
        ? leaderRoundCue(team)
        : team.rounds?.length
          ? `Act on this update, then end your turn unless it’s time to move on. ${leaderRoundEnd(team)} Board: ${boardPath}`
          : `Act on this update, steer teammates with \`cockpit-team steer <handle> "..."\`, or finish with \`cockpit-team complete "..."\`. Board: ${boardPath}`
      : messages.some((m) => m.kind === 'round')
        ? `${roundFooter(team)} Board: ${boardPath}`
        : `Act on this update, report back with \`cockpit-team report "..."\` or \`cockpit-team block "..."\`. Avoid unnecessary @mention chatter; end your turn when waiting. Board: ${boardPath}`

  return `${title}\n\n${messageBlocks(messages)}\n\n${footer}`
}

/** Catch-up prompt when reopening a fresh pane for an existing team member. */
export function buildReopenPrompt(
  team: Team,
  member: TeamMember,
  recentMessages: readonly BoardMessage[],
  paths: { boardPath: string; instructionsPath: string }
): string {
  const recent = recentMessages.slice(-8)
  const digest =
    recent.length > 0
      ? recent
          .map(
            (m) =>
              `- #${String(m.seq)} ${m.from === 'user' || m.from === 'system' ? m.from : `@${m.from}`} [${kindTag(m.kind)}]: ${m.body.replace(/\s+/g, ' ').slice(0, 240)}`
          )
          .join('\n')
      : '(no messages yet)'

  return [
    `Rejoining Cockpit cross-harness team "${team.title}" (${team.id}) as @${member.id} (${member.role === 'leader' ? 'LEADER' : 'worker'}, ${harnessLabel(member.harness)}).`,
    `Goal: ${team.goal}`,
    `Full instructions: ${paths.instructionsPath}`,
    `Shared board: ${paths.boardPath}`,
    '',
    'Recent board messages:',
    digest,
    '',
    'Run `cockpit-team read` and `cockpit-team status` to catch up, then continue coordinating on the shared board.'
  ].join('\n')
}

function readMember(raw: unknown): TeamMember | null {
  if (!isObj(raw)) return null
  if (!isMemberId(raw.id)) return null
  if (typeof raw.presetId !== 'string' || !raw.presetId) return null
  const role = raw.role === 'leader' || raw.role === 'worker' ? raw.role : null
  if (!role) return null
  const harness: TeamHarness =
    raw.harness === 'claude' ||
    raw.harness === 'codex' ||
    raw.harness === 'agy' ||
    raw.harness === 'custom'
      ? raw.harness
      : 'custom'
  const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : '~'
  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim().slice(0, MAX_MEMBER_NAME)
      : raw.id
  const presetName =
    typeof raw.presetName === 'string' && raw.presetName.trim()
      ? raw.presetName.trim()
      : raw.presetId
  const lastDeliveredSeq =
    typeof raw.lastDeliveredSeq === 'number' &&
    Number.isInteger(raw.lastDeliveredSeq) &&
    raw.lastDeliveredSeq >= 0
      ? raw.lastDeliveredSeq
      : 0
  const member: TeamMember = {
    id: raw.id,
    name,
    presetId: raw.presetId,
    presetName,
    harness,
    remote: raw.remote === true,
    role,
    cwd,
    paneId: typeof raw.paneId === 'string' && raw.paneId ? raw.paneId : null,
    lastDeliveredSeq
  }
  if (typeof raw.focus === 'string' && raw.focus.trim()) {
    member.focus = raw.focus.trim().slice(0, MAX_MEMBER_FOCUS)
  }
  if (harness !== 'custom' && typeof raw.model === 'string' && validModel(raw.model.trim())) {
    member.model = raw.model.trim()
  }
  if (harness !== 'custom' && isEffort(raw.effort)) {
    member.effort = raw.effort
  }
  if (typeof raw.branch === 'string' && raw.branch.trim()) {
    member.branch = raw.branch.trim()
  }
  if (isTeamJoins(raw.joins)) member.joins = raw.joins
  if (raw.standby === true) member.standby = true
  return member
}

/** Reads a persisted team.json file back, returning null on invalid or future-version data. */
export function readTeam(raw: unknown): Team | null {
  if (!isObj(raw)) return null
  const version = raw.version ?? 1
  if (typeof version !== 'number' || version > TEAM_VERSION) return null
  if (!isTeamId(raw.id)) return null
  const title =
    typeof raw.title === 'string' && raw.title.trim()
      ? raw.title.trim().slice(0, MAX_TEAM_TITLE)
      : null
  const goal =
    typeof raw.goal === 'string' && raw.goal.trim() ? raw.goal.trim().slice(0, MAX_TEAM_GOAL) : null
  const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : null
  if (!title || !goal || !cwd) return null
  if (!Array.isArray(raw.members)) return null

  const members: TeamMember[] = []
  const seen = new Set<string>()
  for (const m of raw.members) {
    const parsed = readMember(m)
    if (!parsed || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    members.push(parsed)
  }
  if (members.length < MIN_TEAM_MEMBERS) return null
  // Repair missing or duplicate leader deterministically so saved teams remain usable.
  let hasLeader = false
  for (const m of members) {
    if (m.role === 'leader') {
      if (hasLeader) m.role = 'worker'
      else hasLeader = true
    }
  }
  if (!hasLeader && members[0]) members[0].role = 'leader'
  const rounds = readRounds(raw.rounds, members)

  const workspaceMode: TeamWorkspaceMode =
    raw.workspaceMode === 'worktrees' ? 'worktrees' : 'shared'
  const deliveryMode: TeamDeliveryMode = TEAM_DELIVERY_MODES.includes(
    raw.deliveryMode as TeamDeliveryMode
  )
    ? (raw.deliveryMode as TeamDeliveryMode)
    : 'auto'
  const status: TeamStatus = TEAM_STATUSES.includes(raw.status as TeamStatus)
    ? (raw.status as TeamStatus)
    : 'active'
  const nextSeq =
    typeof raw.nextSeq === 'number' && Number.isInteger(raw.nextSeq) && raw.nextSeq >= 1
      ? raw.nextSeq
      : 1
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt

  const team: Team = {
    id: raw.id,
    title,
    goal,
    cwd,
    workspaceMode,
    deliveryMode,
    yolo: raw.yolo === true,
    status,
    nextSeq,
    members,
    createdAt,
    updatedAt
  }
  if (typeof raw.summary === 'string' && raw.summary.trim()) {
    team.summary = raw.summary.trim().slice(0, MAX_BOARD_SUMMARY)
  }
  if (rounds.length > 0) {
    team.rounds = rounds
    team.round = readRoundState(raw.round, rounds)
  }
  if (typeof raw.asking === 'number' && Number.isInteger(raw.asking) && raw.asking >= 1) {
    team.asking = raw.asking
  }
  if (typeof raw.completedAt === 'number' && Number.isFinite(raw.completedAt)) {
    team.completedAt = raw.completedAt
  }
  return team
}

/** Reads one line from board.jsonl, returning null if malformed. */
export function readBoardMessage(raw: unknown): BoardMessage | null {
  if (!isObj(raw)) return null
  if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 1) return null
  if (typeof raw.id !== 'string' || !raw.id) return null
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null
  if (typeof raw.from !== 'string' || !raw.from) return null
  if (!BOARD_MESSAGE_KINDS.includes(raw.kind as BoardMessageKind)) return null
  if (typeof raw.body !== 'string') return null
  const to = Array.isArray(raw.to)
    ? raw.to.filter((t): t is string => typeof t === 'string' && isMemberId(t))
    : []

  const msg: BoardMessage = {
    seq: raw.seq,
    id: raw.id,
    at: raw.at,
    from: raw.from,
    kind: raw.kind as BoardMessageKind,
    to,
    body: raw.body.slice(0, MAX_BOARD_MESSAGE)
  }
  if (
    raw.fromHarness === 'claude' ||
    raw.fromHarness === 'codex' ||
    raw.fromHarness === 'agy' ||
    raw.fromHarness === 'custom' ||
    raw.fromHarness === 'user' ||
    raw.fromHarness === 'system'
  ) {
    msg.fromHarness = raw.fromHarness
  }
  if (
    raw.fromRole === 'leader' ||
    raw.fromRole === 'worker' ||
    raw.fromRole === 'user' ||
    raw.fromRole === 'system'
  ) {
    msg.fromRole = raw.fromRole
  }
  if (typeof raw.replyTo === 'number' && Number.isInteger(raw.replyTo) && raw.replyTo >= 1) {
    msg.replyTo = raw.replyTo
  }
  return msg
}
