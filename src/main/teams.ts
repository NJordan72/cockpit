// Cross-harness agent teams: durable team state, shared message board
// (board.jsonl + live BOARD.md mirror), per-agent instructions files,
// reactive PTY message delivery across Claude Code, Codex, Antigravity CLI,
// and custom harnesses, and the /v1/teams Unix socket handler for cockpit-team.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Preset } from '@shared/config'
import type { Effort } from '@shared/quickCommands'
import {
  answersSealed,
  awaitedAnswers,
  currentRound,
  roundMessage,
  roundProgress,
  roundReport,
  roundTitle,
  roundWho,
  sitsOut
} from '@shared/teamRounds'
import {
  buildAgentInstructions,
  buildReopenPrompt,
  buildStartupPrompt,
  formatDeliveryPrompt,
  formatMemberConfig,
  formatStrangerPrompt,
  harnessShortLabel,
  isDeliverableMessage,
  isMemberId,
  isTeamId,
  MAX_BOARD_MESSAGE,
  MAX_BOARD_SUMMARY,
  MAX_BOARD_VIEW_MESSAGES,
  memberBranchName,
  readBoardMessage,
  readTeam,
  renderBoardMarkdown,
  resolveRecipients,
  TEAM_DELIVERY_MODES,
  TEAM_VERSION,
  teamLeader,
  validateTeamCreate,
  type BoardMessage,
  type BoardMessageKind,
  type PaneTeamInfo,
  type RoundMove,
  type Team,
  type TeamAction,
  type TeamCreateResult,
  type TeamDeliveryMode,
  type TeamLaunchPane,
  type TeamMember,
  type TeamMemberView,
  type TeamPostResult,
  type TeamReopenResult,
  type TeamResult,
  type TeamView
} from '@shared/teams'
import type { NewTask, NewTaskResult } from '@shared/tasks'
import type { AgentKind, SessionStatus } from '@shared/widgets'
import type { TeamRequestHandler } from './agents/server'

const DEFAULT_STARTUP_GRACE_MS = 4_000
const DEFAULT_SETTLE_MS = 1_200
const DEFAULT_RATE_WINDOW_MS = 5 * 60_000
const DEFAULT_MAX_AUTO_DELIVERIES = 12
/** How long a stranger's agent gets to start its new conversation before the question goes in. */
const DEFAULT_CLEAR_MS = 3_000
/** An agent that has been called but still hasn't started after this long needs looking at. */
const DEFAULT_START_NOTICE_MS = 20_000
/** Starts a new conversation in Claude Code, Codex, and Antigravity CLI alike. */
const NEW_CONVERSATION = '/clear'

export interface LivePaneStatus {
  status: SessionStatus
  message: string | null
  agent: AgentKind | null
  /** False until the agent is at its prompt, such as while it asks whether to trust the folder. */
  started?: boolean
}

export interface TeamStoreOptions {
  /** ~/.cockpit/teams */
  dir: string
  /** Full path to ~/.cockpit/agents/cockpit-team for generated instructions. */
  cliPath: string
  presets: () => readonly Preset[]
  createWorktree: (req: NewTask) => Promise<NewTaskResult>
  /** A repository's main checkout with ~ for home, or why there is none. */
  mainCheckout: (dir: string) => Promise<{ ok: true; path: string } | { ok: false; error: string }>
  paneStatus: (paneId: string) => LivePaneStatus | null
  /** Delivers a message prompt into a bound team pane's PTY. */
  deliverToPane: (paneId: string, prompt: string) => boolean
  /** False while automated deliveries should wait (such as in kids mode). */
  canDeliver: () => boolean
  /** Clicking it opens the team's board with `boardOf`, and the pane otherwise. */
  notify: (title: string, body: string, paneId: string | null, boardOf?: string) => void
  /** Whether a team's folder is there; without this, nothing is checked. */
  folderExists?: (dir: string) => Promise<boolean>
  onChange: (teams: TeamView[]) => void
  now?: () => number
  startupGraceMs?: number
  settleMs?: number
  rateWindowMs?: number
  maxAutoDeliveries?: number
  clearMs?: number
  startNoticeMs?: number
}

export interface TeamCaller {
  kind: 'member' | 'user'
  teamId?: string
  memberId?: string
}

interface TeamEntry {
  team: Team
  messages: BoardMessage[]
}

const TEAM_ACTIONS = new Set<string>(['pause', 'resume', 'complete', 'stop', 'remove'])

export const isTeamAction = (v: unknown): v is TeamAction =>
  typeof v === 'string' && TEAM_ACTIONS.has(v)

export const isRoundMove = (v: unknown): v is RoundMove =>
  v === 'next' ||
  v === 'again' ||
  v === 'show' ||
  (typeof v === 'number' && Number.isInteger(v) && v >= 0)

export class TeamStore {
  private readonly teams = new Map<string, TeamEntry>()
  /** Live paneId -> { teamId, memberId } binding for fast lookup and socket auth. */
  private readonly paneBindings = new Map<string, { teamId: string; memberId: string }>()
  /** When each pane was spawned/bound, for startup grace before auto-delivery. */
  private readonly paneSpawnedAt = new Map<string, number>()
  /** When each pane entered idle/done, for settle debounce before auto-delivery. */
  private readonly paneIdleSince = new Map<string, number>()
  /** One-shot initial startup prompt queued for custom (non-built-in) harness panes. */
  private readonly customInitialPrompts = new Map<string, string>()
  /** Active delivery debounce timers keyed by `<teamId>/<memberId>`. */
  private readonly deliveryTimers = new Map<string, NodeJS.Timeout>()
  /** Rolling timestamps of automated deliveries per `<teamId>/<memberId>` for loop protection. */
  private readonly deliveryHistory = new Map<string, number[]>()
  /** When members that hit the burst delivery guardrail get messages again. */
  private readonly rateLimited = new Map<string, number>()
  /** Panes of strangers that haven't been asked anything in their conversation. */
  private readonly blankPanes = new Set<string>()
  /** When a stranger's new conversation is ready for its question. */
  private readonly clearing = new Map<string, number>()
  /** Panes whose agent has something waiting but hasn't started, until the user is told. */
  private readonly startNotices = new Map<string, NodeJS.Timeout>()
  private readonly loaded: Promise<void>
  private chain: Promise<unknown>
  private sent = ''
  private closed = false

  constructor(private readonly opts: TeamStoreOptions) {
    this.loaded = this.load()
    this.chain = this.loaded
  }

  private now(): number {
    return (this.opts.now ?? Date.now)()
  }

  private startupGraceMs(): number {
    return this.opts.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS
  }

  private settleMs(): number {
    return this.opts.settleMs ?? DEFAULT_SETTLE_MS
  }

  private rateWindowMs(): number {
    return this.opts.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS
  }

  private maxAutoDeliveries(): number {
    return this.opts.maxAutoDeliveries ?? DEFAULT_MAX_AUTO_DELIVERIES
  }

  private clearMs(): number {
    return this.opts.clearMs ?? DEFAULT_CLEAR_MS
  }

  /** Where strangers work: an empty folder, away from the team's and its board. */
  strangersDir(): string {
    return path.join(path.dirname(this.opts.dir), 'strangers')
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch((err: unknown) => {
      console.warn('teams:', err)
    })
    return run
  }

  ready(): Promise<void> {
    return this.loaded
  }

  async idle(): Promise<void> {
    for (;;) {
      const cur = this.chain
      await cur
      if (this.chain === cur) return
    }
  }

  close(): void {
    this.closed = true
    for (const t of this.deliveryTimers.values()) clearTimeout(t)
    this.deliveryTimers.clear()
    for (const t of this.startNotices.values()) clearTimeout(t)
    this.startNotices.clear()
  }

  teamDir(teamId: string): string {
    return path.join(this.opts.dir, teamId)
  }

  boardPath(teamId: string): string {
    return path.join(this.teamDir(teamId), 'BOARD.md')
  }

  instructionsPath(teamId: string, memberId: string): string {
    return path.join(this.teamDir(teamId), 'instructions', `${memberId}.md`)
  }

  /** Returns live views of all teams, newest first. */
  list(): TeamView[] {
    return [...this.teams.values()]
      .sort((a, b) => b.team.createdAt - a.team.createdAt)
      .map((entry) => this.viewOf(entry))
  }

  getView(teamId: string): TeamView | null {
    const entry = this.teams.get(teamId)
    return entry ? this.viewOf(entry) : null
  }

  /** Looks up which team member owns `paneId`, for sessions UI and socket authentication. */
  memberForPane(paneId: string): { team: Team; member: TeamMember } | null {
    const binding = this.paneBindings.get(paneId)
    if (!binding) return null
    const entry = this.teams.get(binding.teamId)
    const member = entry?.team.members.find((m) => m.id === binding.memberId)
    if (!entry || !member) return null
    return { team: entry.team, member }
  }

  /** Compact team info for attaching to PaneSession. */
  paneTeamInfo(paneId: string): PaneTeamInfo | null {
    const hit = this.memberForPane(paneId)
    if (!hit) return null
    return {
      teamId: hit.team.id,
      teamTitle: hit.team.title,
      memberId: hit.member.id,
      role: hit.member.role,
      harness: hit.member.harness,
      ...(hit.team.yolo ? { yolo: true } : {})
    }
  }

  /** Launch flags (YOLO mode, model, effort) configured for a bound team member. */
  memberLaunchOptions(
    teamId: string,
    memberId: string
  ): { yolo: boolean; model?: string; effort?: Effort; stranger?: true } | null {
    const entry = this.teams.get(teamId)
    if (!entry) return null
    const member = entry.team.members.find((m) => m.id === memberId)
    if (!member) return null
    return {
      yolo: entry.team.yolo,
      ...(member.model ? { model: member.model } : {}),
      ...(member.effort ? { effort: member.effort } : {}),
      ...(member.joins === 'stranger' ? { stranger: true as const } : {})
    }
  }

  /** Extra environment variables injected into a bound team member's PTY. */
  memberEnv(teamId: string, memberId: string): Record<string, string> | null {
    const entry = this.teams.get(teamId)
    if (!entry) return null
    const member = entry.team.members.find((m) => m.id === memberId)
    if (!member) return null
    // A stranger only needs to be able to answer.
    if (member.joins === 'stranger') {
      return { COCKPIT_TEAM_ID: entry.team.id, COCKPIT_TEAM_AGENT: member.id }
    }
    const leader = teamLeader(entry.team.members)
    return {
      COCKPIT_TEAM_ID: entry.team.id,
      COCKPIT_TEAM_AGENT: member.id,
      COCKPIT_TEAM_ROLE: member.role,
      COCKPIT_TEAM_LEADER: leader?.id ?? member.id,
      COCKPIT_TEAM_DIR: this.teamDir(entry.team.id),
      COCKPIT_TEAM_BOARD: this.boardPath(entry.team.id),
      COCKPIT_TEAM_INSTRUCTIONS: this.instructionsPath(entry.team.id, member.id)
    }
  }

  /**
   * Creates a new cross-harness team: optionally makes one git worktree per
   * agent, writes team.json, board.jsonl, BOARD.md, and per-agent instructions,
   * and returns the pane launch specs.
   */
  async create(raw: unknown): Promise<TeamCreateResult> {
    const checked = validateTeamCreate(raw, this.opts.presets())
    if (!checked.ok) return checked
    const spec = checked.value

    const here = spec.members.some((m) => !m.remote && m.joins !== 'stranger')
    if (here && this.opts.folderExists && !(await this.opts.folderExists(spec.cwd))) {
      return { ok: false, error: `There’s no folder ${spec.cwd}. Create it or pick another.` }
    }

    const now = this.now()
    const teamId = `t${now.toString(36)}${randomUUID().slice(0, 4)}`

    let repoMain: string | null = null
    if (spec.workspaceMode === 'worktrees') {
      const found = await this.opts.mainCheckout(spec.cwd)
      if (!found.ok) {
        return {
          ok: false,
          error: `Worktrees require a git repository: ${found.error}`
        }
      }
      repoMain = found.path
    }

    const members: TeamMember[] = []
    for (const m of spec.members) {
      let memberCwd = m.remote ? `${m.preset.host ?? ''}:${m.preset.cwd}` : spec.cwd
      let branch: string | undefined
      if (m.joins === 'stranger' && !m.remote) {
        memberCwd = this.strangersDir()
        await fs.mkdir(memberCwd, { recursive: true, mode: 0o700 })
      } else if (spec.workspaceMode === 'worktrees' && repoMain && !m.remote) {
        const candidateBranch = memberBranchName(spec.title, teamId, m.id)
        const made = await this.opts.createWorktree({ repo: repoMain, branch: candidateBranch })
        if (!made.ok) {
          return {
            ok: false,
            error: `Could not create worktree for @${m.id}: ${made.error}`
          }
        }
        memberCwd = made.path
        branch = candidateBranch
      }
      const paneId = `pane-${randomUUID().slice(0, 8)}`
      members.push({
        id: m.id,
        name: m.name,
        presetId: m.preset.id,
        presetName: m.preset.name,
        harness: m.harness,
        remote: m.remote,
        role: m.role,
        ...(m.focus ? { focus: m.focus } : {}),
        ...(m.model ? { model: m.model } : {}),
        ...(m.effort ? { effort: m.effort } : {}),
        ...(m.joins ? { joins: m.joins } : {}),
        ...(m.joins === 'called' ? { standby: true as const } : {}),
        cwd: memberCwd,
        ...(branch ? { branch } : {}),
        paneId,
        lastDeliveredSeq: 0
      })
    }

    // An agent the first round leaves out isn't needed until one names it.
    const [firstRound] = spec.rounds
    if (firstRound) {
      const playing = new Set(roundWho(firstRound, members))
      if (firstRound.who.length > 0) {
        for (const m of members) {
          if (m.role === 'leader' || m.joins === 'stranger') continue
          if (playing.has(m.id)) delete m.standby
          else m.standby = true
        }
      }
    }

    const leader = teamLeader(members)
    const team: Team = {
      id: teamId,
      title: spec.title,
      goal: spec.goal,
      cwd: repoMain ?? spec.cwd,
      workspaceMode: spec.workspaceMode,
      deliveryMode: spec.deliveryMode,
      yolo: spec.yolo,
      status: 'active',
      nextSeq: 2,
      members,
      ...(spec.rounds.length > 0
        ? { rounds: spec.rounds, round: { index: 0, pass: 1, answers: [], shown: false } }
        : {}),
      createdAt: now,
      updatedAt: now
    }

    const rosterSummary = members
      .map((m) => {
        const cfg = formatMemberConfig(m, ', ')
        const seat =
          m.role === 'leader'
            ? 'leader'
            : m.joins === 'stranger'
              ? 'stranger'
              : m.standby
                ? 'sitting out'
                : 'worker'
        return `@${m.id} (${seat}, ${harnessShortLabel(m.harness)}${cfg ? `, ${cfg}` : ''}${m.branch ? `, ${m.branch}` : ''})`
      })
      .join(', ')

    const welcome: BoardMessage = {
      seq: 1,
      id: 'm1',
      at: now,
      from: 'system',
      fromHarness: 'system',
      fromRole: 'system',
      kind: 'system',
      to: [],
      body: `Team started${team.yolo ? ' [YOLO]' : ''}. Leader: @${leader?.id ?? members[0]?.id ?? 'lead'}. Roster: ${rosterSummary}.`
    }

    return this.serial(async (): Promise<TeamCreateResult> => {
      const entry: TeamEntry = { team, messages: [welcome] }
      const opening = this.openingRound(team)
      if (opening) {
        entry.messages.push(opening)
        team.nextSeq = opening.seq + 1
      }
      // The agents in the first round are launched with its instructions, and the leader with its notes.
      for (const m of team.members) {
        if (opening && (m.role === 'leader' || opening.to.includes(m.id))) {
          m.lastDeliveredSeq = opening.seq
        }
      }
      await this.writeAllFiles(entry)
      this.teams.set(team.id, entry)

      const launches: TeamLaunchPane[] = []
      const boardPath = this.boardPath(team.id)
      for (const m of team.members) {
        const paneId = m.paneId ?? `pane-${randomUUID().slice(0, 8)}`
        m.paneId = paneId
        this.bindPaneLocked(team.id, m.id, paneId)
        const instructionsPath = this.instructionsPath(team.id, m.id)
        // An agent sitting out opens at an empty prompt, and is told nothing.
        const prompt = sitsOut(m)
          ? ''
          : buildStartupPrompt(
              team,
              m,
              { boardPath, instructionsPath },
              opening?.to.includes(m.id) ? [opening] : []
            )
        if (m.joins === 'stranger') this.blankPanes.add(paneId)
        if (m.harness === 'custom' && prompt) {
          this.customInitialPrompts.set(paneId, prompt)
        }
        launches.push({
          memberId: m.id,
          name: m.name,
          presetId: m.presetId,
          role: m.role,
          harness: m.harness,
          cwd: m.cwd,
          paneId,
          prompt
        })
      }

      this.emit()
      return {
        ok: true,
        team: this.viewOf(entry),
        launches,
        layoutMode: spec.layoutMode
      }
    })
  }

  /** The message that starts a new team's first round, if it has rounds. */
  private openingRound(team: Team): BoardMessage | null {
    const now = currentRound(team)
    if (!now) return null
    return {
      seq: 2,
      id: 'm2',
      at: team.createdAt,
      from: 'system',
      fromHarness: 'system',
      fromRole: 'system',
      kind: 'round',
      to: roundWho(now.round, team.members),
      body: roundMessage(team)
    }
  }

  /** Binds a live terminal pane to a team member (on initial launch, restore, clear, or reopen). */
  bindPane(teamId: string, memberId: string, paneId: string): void {
    const entry = this.teams.get(teamId)
    const member = entry?.team.members.find((m) => m.id === memberId)
    if (entry && member) {
      const prevPane = member.paneId
      if (prevPane && prevPane !== paneId) {
        this.paneBindings.delete(prevPane)
        this.paneSpawnedAt.delete(prevPane)
        this.paneIdleSince.delete(prevPane)
        this.customInitialPrompts.delete(prevPane)
        this.blankPanes.delete(prevPane)
      }
      member.paneId = paneId
      this.bindPaneLocked(teamId, memberId, paneId)
    }
    void this.serial(async () => {
      const latest = this.teams.get(teamId)
      const latestMember = latest?.team.members.find((m) => m.id === memberId)
      if (!latest || !latestMember) return
      if (latestMember.paneId !== paneId) {
        if (latestMember.paneId) this.paneBindings.delete(latestMember.paneId)
        latestMember.paneId = paneId
        this.bindPaneLocked(teamId, memberId, paneId)
      }
      await this.saveTeamJson(latest.team)
      this.emit()
      this.scheduleDeliveries(teamId)
    })
  }

  private bindPaneLocked(teamId: string, memberId: string, paneId: string): void {
    this.paneBindings.set(paneId, { teamId, memberId })
    this.paneSpawnedAt.set(paneId, this.now())
    this.paneIdleSince.delete(paneId)
  }

  /** Called when a pane's process exits (pane still exists, can be restarted). */
  paneExited(paneId: string): void {
    const binding = this.paneBindings.get(paneId)
    if (!binding) return
    this.paneIdleSince.delete(paneId)
    this.customInitialPrompts.delete(paneId)
    this.clearTimer(binding.teamId, binding.memberId)
    this.emit()
  }

  /** Called when a pane is closed and removed. */
  paneClosed(paneId: string): void {
    const binding = this.paneBindings.get(paneId)
    if (!binding) return
    this.paneBindings.delete(paneId)
    this.paneSpawnedAt.delete(paneId)
    this.paneIdleSince.delete(paneId)
    this.customInitialPrompts.delete(paneId)
    this.blankPanes.delete(paneId)
    this.clearTimer(binding.teamId, binding.memberId)
    void this.serial(async () => {
      const entry = this.teams.get(binding.teamId)
      const member = entry?.team.members.find((m) => m.id === binding.memberId)
      if (entry && member?.paneId === paneId) {
        member.paneId = null
        await this.saveTeamJson(entry.team)
      }
      this.emit()
    })
  }

  /** Called whenever any pane's agent status changes (or kids mode ends). */
  onPaneStatusChanged(paneId?: string): void {
    if (paneId) {
      const binding = this.paneBindings.get(paneId)
      if (!binding) return
      const live = this.opts.paneStatus(paneId)
      if (live && (live.status === 'idle' || live.status === 'done')) {
        if (!this.paneIdleSince.has(paneId)) this.paneIdleSince.set(paneId, this.now())
      } else {
        this.paneIdleSince.delete(paneId)
        this.clearTimer(binding.teamId, binding.memberId)
      }
      this.emit()
      this.scheduleDeliveries(binding.teamId)
      return
    }
    for (const id of this.teams.keys()) this.scheduleDeliveries(id)
    this.emit()
  }

  /** Posts a message to a team's shared board and triggers reactive deliveries. */
  post(opts: {
    teamId: string
    caller: TeamCaller
    body: string
    to?: string[]
    kind?: BoardMessageKind
    replyTo?: number
  }): Promise<TeamPostResult> {
    return this.serial(async (): Promise<TeamPostResult> => {
      const entry = this.teams.get(opts.teamId)
      if (!entry) return { ok: false, error: `Unknown team "${opts.teamId}"` }
      const { team } = entry
      if (team.status === 'stopped') {
        return { ok: false, error: 'That team is stopped' }
      }

      const body = opts.body.trim()
      if (!body) return { ok: false, error: 'Message body cannot be empty' }
      if (body.length > MAX_BOARD_MESSAGE) {
        return {
          ok: false,
          error: `Message must be at most ${String(MAX_BOARD_MESSAGE)} characters`
        }
      }

      let from = 'user'
      let fromHarness: BoardMessage['fromHarness'] = 'user'
      let fromRole: BoardMessage['fromRole'] = 'user'
      let stranger: TeamMember | null = null

      if (opts.caller.kind === 'member') {
        if (opts.caller.teamId !== team.id || !opts.caller.memberId) {
          return { ok: false, error: 'This pane belongs to a different team' }
        }
        const sender = team.members.find((m) => m.id === opts.caller.memberId)
        if (!sender) return { ok: false, error: 'Unknown team member' }
        from = sender.id
        fromHarness = sender.harness
        fromRole = sender.role
        if (sender.joins === 'stranger') stranger = sender
      }

      // Whatever a stranger sends is its answer.
      const kind: BoardMessageKind = stranger ? 'report' : (opts.kind ?? 'post')
      if (kind === 'question') return this.askLocked(entry, opts.caller, body)
      if (kind === 'directive' && fromRole !== 'leader' && fromRole !== 'user') {
        const leader = teamLeader(team.members)
        return {
          ok: false,
          error: `Only the team leader (@${leader?.id ?? 'lead'}) can steer other agents`
        }
      }
      if (kind === 'complete' && fromRole !== 'leader' && fromRole !== 'user') {
        const leader = teamLeader(team.members)
        return {
          ok: false,
          error: `Only the team leader (@${leader?.id ?? 'lead'}) can mark the goal complete`
        }
      }

      if (opts.caller.kind === 'member' && answersSealed(team, from)) {
        if (kind === 'report') return this.keepAnswerLocked(entry, from, body)
        if (kind === 'post' || kind === 'status') {
          return {
            ok: false,
            error:
              'This round is sealed. Send your answer with `cockpit-team report`; nobody sees it until everyone’s is in.'
          }
        }
      }

      const to = stranger
        ? resolveRecipients({ members: team.members, from, body: '', kind })
        : resolveRecipients({ members: team.members, from, explicitTo: opts.to, body, kind })

      if (kind === 'directive' && to.length === 0) {
        return { ok: false, error: 'Specify which agent (or "all") to steer' }
      }

      const replyTo =
        opts.replyTo !== undefined &&
        Number.isInteger(opts.replyTo) &&
        opts.replyTo >= 1 &&
        opts.replyTo < team.nextSeq
          ? opts.replyTo
          : stranger && stranger.lastDeliveredSeq > 0
            ? stranger.lastDeliveredSeq
            : undefined

      const msg = await this.appendMessageLocked(entry, {
        from,
        fromHarness,
        fromRole,
        kind,
        to,
        body,
        ...(replyTo !== undefined ? { replyTo } : {})
      })

      // If a user or leader steers an agent that was paused by the rate guardrail, clear the hold.
      if (fromRole === 'user' || kind === 'directive') {
        this.liftHolds(team, to)
      }

      // If the sender is a member, they have obviously seen up through their own post.
      if (opts.caller.kind === 'member' && opts.caller.memberId) {
        const sender = team.members.find((m) => m.id === opts.caller.memberId)
        if (sender && sender.lastDeliveredSeq < msg.seq) {
          // Only advance past earlier unread messages if they have none unread before this post.
          const hasUnreadEarlier = entry.messages.some(
            (m) => m.seq < msg.seq && isDeliverableMessage(m, sender, team.deliveryMode)
          )
          if (!hasUnreadEarlier) sender.lastDeliveredSeq = msg.seq
        }
      }

      if (kind === 'blocker') {
        this.opts.notify(
          `Team blocker in ${team.title}`,
          `@${from}: ${body.slice(0, 140)}`,
          teamLeader(team.members)?.paneId ?? null
        )
      }

      await this.saveTeamJson(team)
      this.emit()
      this.scheduleDeliveries(team.id)
      return { ok: true, message: msg }
    })
  }

  /** Lets messages through again to members the burst guardrail is holding. */
  private liftHolds(team: Team, ids: readonly string[]): void {
    for (const id of ids) {
      const key = `${team.id}/${id}`
      if (!this.rateLimited.delete(key)) continue
      this.deliveryHistory.delete(key)
      this.clearTimer(team.id, id)
    }
  }

  /** Keeps one agent's answer to a sealed round, and shows them all if it was the last. */
  private async keepAnswerLocked(
    entry: TeamEntry,
    from: string,
    body: string
  ): Promise<TeamPostResult> {
    const { team } = entry
    const state = team.round
    if (!state) return { ok: false, error: 'This team has no rounds' }
    state.answers = [
      ...state.answers.filter((a) => a.id !== from),
      { id: from, at: this.now(), body }
    ]
    const waiting = awaitedAnswers(team)
    if (waiting.length === 0) await this.showAnswersLocked(entry)
    await this.settleLocked(entry)
    return {
      ok: true,
      sealed:
        waiting.length === 0
          ? 'Your answer is in, and it was the last one, so they’re all on the board now.'
          : `Your answer is in. Nobody sees it until ${waiting.map((id) => `@${id}`).join(', ')} ${waiting.length === 1 ? 'has' : 'have'} answered.`
    }
  }

  /** Puts a sealed round's answers on the board together, so they reach the leader as one update. */
  private async showAnswersLocked(entry: TeamEntry): Promise<void> {
    const { team } = entry
    const state = team.round
    if (!state || state.shown) return
    const answers = new Map(state.answers.map((a) => [a.id, a.body]))
    state.shown = true
    state.answers = []
    const leader = teamLeader(team.members)
    for (const m of team.members) {
      const body = answers.get(m.id)
      if (body === undefined) continue
      await this.appendMessageLocked(entry, {
        from: m.id,
        fromHarness: m.harness,
        fromRole: m.role,
        kind: 'report',
        to: leader ? [leader.id] : [],
        body
      })
    }
  }

  /** Saves a team after its rounds or question changed, and delivers what that let through. */
  private async settleLocked(entry: TeamEntry): Promise<void> {
    await this.saveTeamJson(entry.team)
    await this.writeBoardMarkdown(entry)
    this.emit()
    this.scheduleDeliveries(entry.team.id)
  }

  /** Puts the leader's question to the user, and holds the team until it's answered. */
  private async askLocked(
    entry: TeamEntry,
    caller: TeamCaller,
    body: string
  ): Promise<TeamPostResult> {
    const { team } = entry
    const leader = teamLeader(team.members)
    if (!leader || caller.kind !== 'member' || caller.memberId !== leader.id) {
      return {
        ok: false,
        error: `Only the team leader (@${leader?.id ?? 'lead'}) can ask the user and hold the team`
      }
    }
    const owed = awaitedAnswers(team)
    if (owed.length > 0) return { ok: false, error: this.owedError(owed) }
    const message = await this.appendMessageLocked(entry, {
      from: leader.id,
      fromHarness: leader.harness,
      fromRole: 'leader',
      kind: 'question',
      to: [],
      body
    })
    team.asking = message.seq
    this.opts.notify(
      `${team.title}: your call`,
      body.replace(/\s+/g, ' ').slice(0, 160),
      leader.paneId,
      team.id
    )
    await this.settleLocked(entry)
    return { ok: true, message }
  }

  private owedError(owed: readonly string[]): string {
    const who = owed.map((id) => `@${id}`).join(', ')
    return `Still waiting for ${who}. End your turn; you’ll get the answers together when they’re in. To go on without, run \`cockpit-team round show\` first.`
  }

  /** The user's answer to the leader's question, which lets the team go on. */
  answer(req: { teamId: string; body: string; to: RoundMove | null }): Promise<TeamResult> {
    return this.serial(async (): Promise<TeamResult> => {
      const entry = this.teams.get(req.teamId)
      if (!entry) return { ok: false, error: 'Unknown team' }
      const { team } = entry
      if (team.status === 'stopped') return { ok: false, error: 'That team is stopped' }
      const body = req.body.trim().slice(0, MAX_BOARD_MESSAGE)
      if (!body && req.to === null) return { ok: false, error: 'Write an answer first' }
      const target = req.to === null ? null : this.targetRound(team, req.to)
      if (target && !target.ok) return target

      const asked = team.asking
      const leader = teamLeader(team.members)
      delete team.asking
      if (body) {
        await this.appendMessageLocked(entry, {
          from: 'user',
          fromHarness: 'user',
          fromRole: 'user',
          kind: 'post',
          // A round started by the answer has it in its instructions, which the leader gets too.
          to: leader && !target ? [leader.id] : [],
          body,
          ...(asked !== undefined ? { replyTo: asked } : {})
        })
      }
      if (leader) this.liftHolds(team, [leader.id])
      if (target) await this.startRoundLocked(entry, target.index, 'user', body)
      await this.settleLocked(entry)
      return { ok: true }
    })
  }

  /** Goes to another round, or shows a sealed one's answers, for the leader or the user. */
  moveRound(
    teamId: string,
    move: RoundMove,
    note = '',
    caller: TeamCaller = { kind: 'user' }
  ): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    return this.serial(async () => {
      const entry = this.teams.get(teamId)
      if (!entry) return { ok: false, error: 'Unknown team' }
      const { team } = entry
      if (team.status === 'stopped') return { ok: false, error: 'That team is stopped' }
      const from = caller.kind === 'member' ? 'leader' : 'user'
      if (from === 'leader') {
        const refused = this.leaderMoveError(team, move, caller)
        if (refused) return { ok: false, error: refused }
      }

      if (move === 'show') {
        const state = team.round
        if (!state || state.shown || currentRound(team)?.round.mode !== 'sealed') {
          return { ok: false, error: 'No answers are being held back' }
        }
        const count = state.answers.length
        await this.showAnswersLocked(entry)
        await this.settleLocked(entry)
        return {
          ok: true,
          text: `${String(count)} ${count === 1 ? 'answer is' : 'answers are'} on the board now.`
        }
      }

      const target = this.targetRound(team, move)
      if (!target.ok) return target
      delete team.asking
      await this.startRoundLocked(entry, target.index, from, note)
      await this.settleLocked(entry)
      return { ok: true, text: roundReport(team, true) }
    })
  }

  /** Why the leader can't move the rounds right now, or null when they can. */
  private leaderMoveError(team: Team, move: RoundMove, caller: TeamCaller): string | null {
    const leader = teamLeader(team.members)
    if (caller.teamId !== team.id || caller.memberId !== leader?.id) {
      return `Only the team leader (@${leader?.id ?? 'lead'}) can run the rounds`
    }
    if (team.asking !== undefined) {
      return 'The user hasn’t answered yet, and the team waits until they do. If they answered in your terminal, ask them to answer on the team’s board: that’s what lets it go on.'
    }
    if (move === 'next' && currentRound(team)?.round.stop) {
      return 'This round ends with the user. Show them the result with `cockpit-team ask "..."`; their answer starts what comes next.'
    }
    const owed = move === 'show' ? [] : awaitedAnswers(team)
    return owed.length > 0 ? this.owedError(owed) : null
  }

  /** The index of the round `move` leads to; the rounds' count is the end of them. */
  private targetRound(
    team: Team,
    move: RoundMove
  ): { ok: true; index: number } | { ok: false; error: string } {
    const { rounds, round: state } = team
    if (!rounds?.length || !state) return { ok: false, error: 'This team has no rounds' }
    if (state.index === rounds.length) {
      if (move === 'again') return { ok: false, error: 'All the rounds are done' }
      if (move === 'next') {
        return { ok: false, error: 'That was the last round. Finish with `cockpit-team complete`.' }
      }
    }
    if (move === 'next') return { ok: true, index: state.index + 1 }
    if (move === 'again') return { ok: true, index: state.index }
    return typeof move === 'number' && rounds[move]
      ? { ok: true, index: move }
      : { ok: false, error: 'There’s no such round' }
  }

  private async startRoundLocked(
    entry: TeamEntry,
    index: number,
    from: 'user' | 'leader',
    note: string
  ): Promise<void> {
    const { team } = entry
    const state = team.round
    if (!state) return
    // Answers that are in are kept, even when the user moves on without the rest.
    await this.showAnswersLocked(entry)
    team.round = {
      index,
      pass: index === state.index ? state.pass + 1 : 1,
      answers: [],
      shown: false
    }
    const now = currentRound(team)
    const who = now ? roundWho(now.round, team.members) : []
    // The leader started it unless the user did, so only then is it news.
    const leader = teamLeader(team.members)
    const to = [...who, ...(from === 'user' && leader ? [leader.id] : [])]
    this.liftHolds(team, to)
    await this.appendMessageLocked(entry, {
      from: 'system',
      fromHarness: 'system',
      fromRole: 'system',
      kind: 'round',
      to: team.members.map((m) => m.id).filter((id) => to.includes(id)),
      body: roundMessage(team, { from, body: note })
    })
  }

  /**
   * Reads messages for a team (optionally filtered to unread or since a cursor).
   * When an authenticated member reads messages, advances their cursor so
   * already-read updates are not redundantly pasted into their PTY.
   */
  readMessages(opts: {
    teamId: string
    caller: TeamCaller
    unread?: boolean
    since?: number
    limit?: number
    all?: boolean
  }): Promise<{ ok: true; team: Team; messages: BoardMessage[] } | { ok: false; error: string }> {
    return this.serial(async () => {
      const entry = this.teams.get(opts.teamId)
      if (!entry) return { ok: false, error: `Unknown team "${opts.teamId}"` }
      const { team, messages } = entry
      const member =
        opts.caller.kind === 'member' && opts.caller.teamId === team.id
          ? team.members.find((m) => m.id === opts.caller.memberId)
          : undefined

      let filtered: BoardMessage[]
      if (opts.unread && member) {
        filtered = messages.filter((m) => m.seq > member.lastDeliveredSeq && m.from !== member.id)
      } else if (opts.since !== undefined && Number.isInteger(opts.since) && opts.since >= 0) {
        filtered = messages.filter((m) => m.seq > (opts.since ?? 0))
      } else {
        filtered = [...messages]
      }

      if (!opts.all) {
        const limit =
          opts.limit !== undefined && Number.isInteger(opts.limit) && opts.limit > 0
            ? Math.min(opts.limit, 200)
            : 30
        if (filtered.length > limit) filtered = filtered.slice(-limit)
      }

      const maxSeq = filtered[filtered.length - 1]?.seq ?? messages[messages.length - 1]?.seq ?? 0
      if (member && maxSeq > member.lastDeliveredSeq && (opts.unread || opts.since === undefined)) {
        member.lastDeliveredSeq = maxSeq
        await this.saveTeamJson(team)
        this.emit()
      }

      return { ok: true, team, messages: filtered }
    })
  }

  /** Delegates leadership to another member of the team and informs everyone on the board. */
  setLeader(teamId: string, newLeaderId: string): Promise<TeamResult> {
    return this.serial(async (): Promise<TeamResult> => {
      const entry = this.teams.get(teamId)
      if (!entry) return { ok: false, error: 'Unknown team' }
      const next = entry.team.members.find((m) => m.id === newLeaderId)
      if (!next) return { ok: false, error: `No member "@${newLeaderId}"` }
      const prev = teamLeader(entry.team.members)
      if (prev?.id === next.id) return { ok: true }
      if (next.joins === 'stranger') {
        return {
          ok: false,
          error: `@${next.id} is a stranger, so it can’t lead a team it knows nothing about`
        }
      }

      for (const m of entry.team.members) {
        m.role = m.id === next.id ? 'leader' : 'worker'
      }
      await this.writeInstructionsFiles(entry.team)
      await this.appendMessageLocked(entry, {
        from: 'system',
        fromHarness: 'system',
        fromRole: 'system',
        kind: 'system',
        to: entry.team.members.filter((m) => m.id === next.id || !sitsOut(m)).map((m) => m.id),
        body: `Leadership changed: @${next.id} (${harnessShortLabel(next.harness)}) is now the team leader${prev ? `; @${prev.id} is now a worker` : ''}.`
      })
      await this.saveTeamJson(entry.team)
      this.emit()
      this.scheduleDeliveries(teamId)
      return { ok: true }
    })
  }

  /** Changes how board messages are delivered to member PTYs. */
  setDeliveryMode(teamId: string, mode: TeamDeliveryMode): Promise<TeamResult> {
    return this.serial(async (): Promise<TeamResult> => {
      if (!TEAM_DELIVERY_MODES.includes(mode)) return { ok: false, error: 'Invalid delivery mode' }
      const entry = this.teams.get(teamId)
      if (!entry) return { ok: false, error: 'Unknown team' }
      if (entry.team.deliveryMode === mode) return { ok: true }
      entry.team.deliveryMode = mode
      entry.team.updatedAt = this.now()
      await this.saveTeamJson(entry.team)
      await this.writeBoardMarkdown(entry)
      this.emit()
      this.scheduleDeliveries(teamId)
      return { ok: true }
    })
  }

  /**
   * Immediately delivers pending messages (or a gentle board check-in nudge) to
   * one member, bypassing manual delivery mode and rate holds.
   */
  nudge(
    teamId: string,
    targetMemberId: string,
    caller: TeamCaller = { kind: 'user' }
  ): Promise<TeamResult> {
    return this.serial(async (): Promise<TeamResult> => {
      const entry = this.teams.get(teamId)
      if (!entry) return { ok: false, error: 'Unknown team' }
      const { team } = entry
      if (caller.kind === 'member') {
        const sender = team.members.find((m) => m.id === caller.memberId)
        if (sender?.role !== 'leader') {
          const leader = teamLeader(team.members)
          return {
            ok: false,
            error: `Only the team leader (@${leader?.id ?? 'lead'}) can nudge teammates`
          }
        }
        if (team.asking !== undefined) {
          return { ok: false, error: 'The team is waiting for the user’s answer' }
        }
      }
      const target = team.members.find((m) => m.id === targetMemberId)
      if (!target) return { ok: false, error: `Unknown member "@${targetMemberId}"` }
      if (!target.paneId) return { ok: false, error: `@${target.id} has no open terminal pane` }
      const live = this.opts.paneStatus(target.paneId)
      if (!live || live.status === 'exited') {
        return { ok: false, error: `@${target.id}'s terminal has exited` }
      }
      if (live.status === 'needs-input') {
        return { ok: false, error: `@${target.id} is waiting for user approval` }
      }
      if (live.status === 'working') {
        return { ok: false, error: `@${target.id} is currently working` }
      }
      if (!this.opts.canDeliver()) {
        return { ok: false, error: 'Delivery is currently paused' }
      }

      this.liftHolds(team, [target.id])
      const unread = entry.messages.filter(
        (m) => m.seq > target.lastDeliveredSeq && m.from !== target.id && m.to.includes(target.id)
      )
      if (sitsOut(target)) {
        if (unread.length === 0) {
          return {
            ok: false,
            error: `@${target.id} is sitting out. Steer it to give it something to do.`
          }
        }
        if (!(await this.deliverLocked(entry, target, target.paneId, unread))) {
          return { ok: false, error: `Could not deliver prompt to @${target.id}` }
        }
        return { ok: true }
      }
      const boardPath = this.boardPath(team.id)
      const prompt =
        unread.length > 0
          ? formatDeliveryPrompt(team, target, unread, boardPath)
          : `[Cockpit Team "${team.title}" — check-in nudge for @${target.id}]\n\nPlease run \`cockpit-team read\` and check the shared board (${boardPath}) for updates on the goal.`

      const ok = this.opts.deliverToPane(target.paneId, prompt)
      if (!ok) return { ok: false, error: `Could not deliver prompt to @${target.id}` }

      const maxSeq = unread[unread.length - 1]?.seq
      if (maxSeq !== undefined && maxSeq > target.lastDeliveredSeq) {
        target.lastDeliveredSeq = maxSeq
        await this.saveTeamJson(team)
      }
      this.emit()
      return { ok: true }
    })
  }

  /** Prepares a fresh pane launch for an offline or closed member so it rejoins the team. */
  prepareReopen(teamId: string, memberId: string): Promise<TeamReopenResult> {
    return this.serial(async (): Promise<TeamReopenResult> => {
      const entry = this.teams.get(teamId)
      if (!entry) return { ok: false, error: 'Unknown team' }
      const member = entry.team.members.find((m) => m.id === memberId)
      if (!member) return { ok: false, error: `Unknown member "@${memberId}"` }
      const paneId = `pane-${randomUUID().slice(0, 8)}`
      if (member.paneId) {
        this.paneBindings.delete(member.paneId)
        this.paneSpawnedAt.delete(member.paneId)
        this.paneIdleSince.delete(member.paneId)
        this.customInitialPrompts.delete(member.paneId)
        this.blankPanes.delete(member.paneId)
      }
      member.paneId = paneId
      if (member.joins === 'stranger') this.blankPanes.add(paneId)
      this.bindPaneLocked(teamId, member.id, paneId)
      await this.writeInstructionsFiles(entry.team)
      await this.saveTeamJson(entry.team)
      const prompt = sitsOut(member)
        ? ''
        : buildReopenPrompt(entry.team, member, entry.messages, {
            boardPath: this.boardPath(teamId),
            instructionsPath: this.instructionsPath(teamId, member.id)
          })
      if (member.harness === 'custom' && prompt) this.customInitialPrompts.set(paneId, prompt)
      this.emit()
      return {
        ok: true,
        launch: {
          memberId: member.id,
          name: member.name,
          presetId: member.presetId,
          role: member.role,
          harness: member.harness,
          cwd: member.cwd,
          paneId,
          prompt
        }
      }
    })
  }

  /** Lifecycle actions: pause, resume, complete, stop, or remove a team. */
  act(
    teamId: string,
    action: TeamAction,
    opts?: { summary?: string; caller?: TeamCaller }
  ): Promise<TeamResult> {
    return this.serial(async (): Promise<TeamResult> => {
      const entry = this.teams.get(teamId)
      if (!entry) return { ok: false, error: 'Unknown team' }
      const { team } = entry
      const caller = opts?.caller ?? { kind: 'user' }

      if (action === 'complete' && caller.kind === 'member') {
        const sender = team.members.find((m) => m.id === caller.memberId)
        if (sender?.role !== 'leader') {
          const leader = teamLeader(team.members)
          return {
            ok: false,
            error: `Only the team leader (@${leader?.id ?? 'lead'}) can mark the goal complete`
          }
        }
        if (team.asking !== undefined) {
          return { ok: false, error: 'The user hasn’t answered your question yet' }
        }
      }

      switch (action) {
        case 'pause':
          if (team.status !== 'active') return { ok: false, error: 'Team is not active' }
          team.status = 'paused'
          this.clearTeamTimers(team.id)
          await this.appendMessageLocked(entry, {
            from: 'system',
            fromHarness: 'system',
            fromRole: 'system',
            kind: 'system',
            to: [],
            body: 'Team paused. Automatic message delivery is suspended.'
          })
          break
        case 'resume':
          if (team.status !== 'paused' && team.status !== 'completed') {
            return { ok: false, error: 'Team cannot be resumed from its current state' }
          }
          team.status = 'active'
          delete team.completedAt
          this.liftHolds(
            team,
            team.members.map((m) => m.id)
          )
          await this.appendMessageLocked(entry, {
            from: 'system',
            fromHarness: 'system',
            fromRole: 'system',
            kind: 'system',
            to: [],
            body: 'Team resumed.'
          })
          break
        case 'complete': {
          const trimmedSummary = opts?.summary?.trim().slice(0, MAX_BOARD_SUMMARY)
          const summary =
            trimmedSummary && trimmedSummary.length > 0 ? trimmedSummary : 'Goal completed.'
          const from = caller.kind === 'member' && caller.memberId ? caller.memberId : 'user'
          const sender = team.members.find((m) => m.id === from)
          team.status = 'completed'
          delete team.asking
          team.summary = summary
          team.completedAt = this.now()
          this.clearTeamTimers(team.id)
          await this.appendMessageLocked(entry, {
            from,
            fromHarness: sender ? sender.harness : 'user',
            fromRole: sender ? sender.role : 'user',
            kind: 'complete',
            to: [],
            body: summary
          })
          this.opts.notify(
            `Team goal completed: ${team.title}`,
            summary.slice(0, 160),
            teamLeader(team.members)?.paneId ?? null
          )
          break
        }
        case 'stop':
          team.status = 'stopped'
          this.clearTeamTimers(team.id)
          await this.appendMessageLocked(entry, {
            from: 'system',
            fromHarness: 'system',
            fromRole: 'system',
            kind: 'system',
            to: [],
            body: 'Team stopped.'
          })
          break
        case 'remove': {
          if (team.status === 'active') {
            return { ok: false, error: 'Pause, complete, or stop the team before removing it' }
          }
          this.clearTeamTimers(team.id)
          for (const m of team.members) {
            if (m.paneId) {
              this.paneBindings.delete(m.paneId)
              this.paneSpawnedAt.delete(m.paneId)
              this.paneIdleSince.delete(m.paneId)
              this.customInitialPrompts.delete(m.paneId)
            }
            this.deliveryHistory.delete(`${team.id}/${m.id}`)
            this.rateLimited.delete(`${team.id}/${m.id}`)
          }
          this.teams.delete(team.id)
          await fs.rm(this.teamDir(team.id), { recursive: true, force: true })
          this.emit()
          return { ok: true }
        }
      }

      team.updatedAt = this.now()
      await this.saveTeamJson(team)
      await this.writeBoardMarkdown(entry)
      this.emit()
      if (team.status === 'active') this.scheduleDeliveries(team.id)
      return { ok: true }
    })
  }

  private scheduleDeliveries(teamId: string): void {
    if (this.closed) return
    const entry = this.teams.get(teamId)
    if (!entry) return
    const { team } = entry
    if (team.status !== 'active' || !this.opts.canDeliver()) {
      this.clearTeamTimers(teamId)
      return
    }
    const now = this.now()
    for (const member of team.members) {
      const key = `${teamId}/${member.id}`
      if (!member.paneId) {
        this.clearTimer(teamId, member.id)
        continue
      }
      const live = this.opts.paneStatus(member.paneId)
      if (!live || (live.status !== 'idle' && live.status !== 'done')) {
        this.clearTimer(teamId, member.id)
        continue
      }
      const hasCustomInit = this.customInitialPrompts.has(member.paneId)
      const hasPending = this.pendingFor(entry, member).length > 0
      if (!hasCustomInit && !hasPending) {
        this.clearTimer(teamId, member.id)
        continue
      }
      // An agent launched without a prompt may be asking something first, such
      // as whether to trust the folder. A message typed now would answer that.
      if (sitsOut(member) && live.started === false) {
        this.clearTimer(teamId, member.id)
        this.watchStart(member, member.paneId)
        continue
      }

      const spawnedAt = this.paneSpawnedAt.get(member.paneId) ?? 0
      const idleSince = this.paneIdleSince.get(member.paneId) ?? now
      if (!this.paneIdleSince.has(member.paneId)) this.paneIdleSince.set(member.paneId, now)

      const readyAt = Math.max(
        spawnedAt + this.startupGraceMs(),
        idleSince + this.settleMs(),
        hasCustomInit ? 0 : (this.rateLimited.get(key) ?? 0),
        this.clearing.get(key) ?? 0
      )
      const delay = Math.max(0, readyAt - now)
      if (this.deliveryTimers.has(key)) continue
      const timer = setTimeout(() => {
        this.deliveryTimers.delete(key)
        void this.flushMemberDelivery(teamId, member.id)
      }, delay)
      this.deliveryTimers.set(key, timer)
    }
  }

  /** What's waiting to go into `member`'s terminal. While the user is asked something, only what they send does. */
  private pendingFor(entry: TeamEntry, member: TeamMember): BoardMessage[] {
    const { team, messages } = entry
    return messages.filter(
      (m) =>
        isDeliverableMessage(m, member, team.deliveryMode) &&
        (team.asking === undefined || m.from === 'user')
    )
  }

  /** Tells the user, once, about an agent that's needed but still hasn't started. */
  private watchStart(member: TeamMember, paneId: string): void {
    if (this.startNotices.has(paneId)) return
    const timer = setTimeout(() => {
      if (this.closed || this.opts.paneStatus(paneId)?.started !== false) return
      this.opts.notify(
        `@${member.id} hasn’t started`,
        'It has a message waiting. Its terminal may be asking you something.',
        paneId
      )
    }, this.opts.startNoticeMs ?? DEFAULT_START_NOTICE_MS)
    this.startNotices.set(paneId, timer)
  }

  /** Types what's waiting into a member's terminal, in the form its seat on the team calls for. */
  private async deliverLocked(
    entry: TeamEntry,
    member: TeamMember,
    paneId: string,
    pending: readonly BoardMessage[]
  ): Promise<boolean> {
    const { team } = entry
    const [first] = pending
    if (!first) return false

    if (member.joins === 'stranger') {
      // One question at a time, each in a conversation that hasn't seen the last.
      if (member.harness !== 'custom' && !this.blankPanes.has(paneId)) {
        if (!this.opts.deliverToPane(paneId, NEW_CONVERSATION)) return false
        this.blankPanes.add(paneId)
        this.clearing.set(`${team.id}/${member.id}`, this.now() + this.clearMs())
        this.scheduleDeliveries(team.id)
        return true
      }
      if (!this.opts.deliverToPane(paneId, formatStrangerPrompt(team, member, first))) return false
      this.blankPanes.delete(paneId)
      this.clearing.delete(`${team.id}/${member.id}`)
      member.lastDeliveredSeq = first.seq
    } else {
      const paths = {
        boardPath: this.boardPath(team.id),
        instructionsPath: this.instructionsPath(team.id, member.id)
      }
      const wasOut = member.standby === true
      delete member.standby
      const prompt = wasOut
        ? buildStartupPrompt(team, member, paths, pending)
        : formatDeliveryPrompt(team, member, pending, paths.boardPath)
      if (!this.opts.deliverToPane(paneId, prompt)) {
        if (wasOut) member.standby = true
        return false
      }
      member.lastDeliveredSeq = pending[pending.length - 1]?.seq ?? member.lastDeliveredSeq
      if (wasOut) await this.writeInstructionsFiles(team)
    }
    this.paneIdleSince.delete(paneId)
    await this.saveTeamJson(team)
    this.emit()
    return true
  }

  private async flushMemberDelivery(teamId: string, memberId: string): Promise<void> {
    await this.serial(async () => {
      if (this.closed || !this.opts.canDeliver()) return
      const entry = this.teams.get(teamId)
      if (entry?.team.status !== 'active') return
      const member = entry.team.members.find((m) => m.id === memberId)
      if (!member?.paneId) return
      const live = this.opts.paneStatus(member.paneId)
      if (!live || (live.status !== 'idle' && live.status !== 'done')) return

      const customPrompt = this.customInitialPrompts.get(member.paneId)
      if (customPrompt) {
        if (this.opts.deliverToPane(member.paneId, customPrompt)) {
          this.customInitialPrompts.delete(member.paneId)
          this.paneIdleSince.delete(member.paneId)
        }
        return
      }

      const pending = this.pendingFor(entry, member)
      if (pending.length === 0) return
      if (sitsOut(member) && live.started === false) return

      const key = `${teamId}/${member.id}`
      const now = this.now()
      const held = this.rateLimited.get(key)
      if (now < Math.max(held ?? 0, this.clearing.get(key) ?? 0)) {
        this.scheduleDeliveries(teamId)
        return
      }
      if (held !== undefined) {
        this.rateLimited.delete(key)
        this.deliveryHistory.delete(key)
      }

      const windowMs = this.rateWindowMs()
      const history = (this.deliveryHistory.get(key) ?? []).filter((t) => now - t < windowMs)
      // A stranger only ever answers, so it can't be half of a loop.
      if (member.joins !== 'stranger' && history.length >= this.maxAutoDeliveries()) {
        const until = (history[0] ?? now) + windowMs
        this.rateLimited.set(key, until)
        const count = `${String(history.length)} deliveries in ${String(Math.round(windowMs / 60_000))}m`
        await this.appendMessageLocked(entry, {
          from: 'system',
          fromHarness: 'system',
          fromRole: 'system',
          kind: 'system',
          to: [],
          body: `Holding messages to @${member.id} until ${new Date(until).toISOString().slice(11, 16)} UTC, after ${count}, to prevent a message loop. They’ll be delivered then. Steer or nudge @${member.id} to send them now.`
        })
        this.opts.notify(
          `Messages to @${member.id} are on hold`,
          `${count} looked like a loop. They’ll go through in ${String(Math.max(1, Math.ceil((until - now) / 60_000)))}m, or when you nudge it.`,
          member.paneId,
          teamId
        )
        await this.saveTeamJson(entry.team)
        this.emit()
        this.scheduleDeliveries(teamId)
        return
      }

      if (!(await this.deliverLocked(entry, member, member.paneId, pending))) return
      history.push(now)
      this.deliveryHistory.set(key, history)
    })
  }

  private clearTimer(teamId: string, memberId: string): void {
    const key = `${teamId}/${memberId}`
    const timer = this.deliveryTimers.get(key)
    if (timer) {
      clearTimeout(timer)
      this.deliveryTimers.delete(key)
    }
  }

  private clearTeamTimers(teamId: string): void {
    const prefix = `${teamId}/`
    for (const [key, timer] of this.deliveryTimers) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer)
        this.deliveryTimers.delete(key)
      }
    }
  }

  private async appendMessageLocked(
    entry: TeamEntry,
    fields: Omit<BoardMessage, 'seq' | 'id' | 'at'>
  ): Promise<BoardMessage> {
    const now = this.now()
    const seq = entry.team.nextSeq
    entry.team.nextSeq = seq + 1
    entry.team.updatedAt = now
    const msg: BoardMessage = {
      seq,
      id: `m${String(seq)}`,
      at: now,
      ...fields
    }
    entry.messages.push(msg)
    await fs.mkdir(this.teamDir(entry.team.id), { recursive: true, mode: 0o700 })
    await fs.appendFile(this.boardLogPath(entry.team.id), JSON.stringify(msg) + '\n', {
      mode: 0o600
    })
    await this.writeBoardMarkdown(entry)
    return msg
  }

  private viewOf(entry: TeamEntry): TeamView {
    const { team, messages } = entry
    const members: TeamMemberView[] = team.members.map((m) => {
      const live = m.paneId ? this.opts.paneStatus(m.paneId) : null
      const pendingCount = messages.filter(
        (msg) => msg.seq > m.lastDeliveredSeq && msg.from !== m.id && msg.to.includes(m.id)
      ).length
      return {
        ...m,
        status: live ? live.status : 'offline',
        statusMessage: live?.message ?? null,
        pendingCount
      }
    })
    const recent =
      messages.length > MAX_BOARD_VIEW_MESSAGES
        ? messages.slice(-MAX_BOARD_VIEW_MESSAGES)
        : [...messages]
    return {
      ...team,
      dir: this.teamDir(team.id),
      boardPath: this.boardPath(team.id),
      members,
      messages: recent,
      messageCount: messages.length
    }
  }

  private emit(): void {
    const list = this.list()
    const json = JSON.stringify(list)
    if (json === this.sent) return
    this.sent = json
    this.opts.onChange(list)
  }

  private teamJsonPath(teamId: string): string {
    return path.join(this.teamDir(teamId), 'team.json')
  }

  private boardLogPath(teamId: string): string {
    return path.join(this.teamDir(teamId), 'board.jsonl')
  }

  private async atomicWrite(file: string, text: string): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid.toString()}.${randomUUID()}.tmp`
    try {
      await fs.writeFile(tmp, text, { mode: 0o600 })
      await fs.rename(tmp, file)
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined)
      throw err
    }
  }

  private saveTeamJson(team: Team): Promise<void> {
    return this.atomicWrite(
      this.teamJsonPath(team.id),
      JSON.stringify({ version: TEAM_VERSION, ...team }, null, 2) + '\n'
    )
  }

  private writeBoardMarkdown(entry: TeamEntry): Promise<void> {
    return this.atomicWrite(
      this.boardPath(entry.team.id),
      renderBoardMarkdown(entry.team, entry.messages)
    )
  }

  private async writeInstructionsFiles(team: Team): Promise<void> {
    const boardPath = this.boardPath(team.id)
    for (const m of team.members) {
      const instructionsPath = this.instructionsPath(team.id, m.id)
      const content = buildAgentInstructions(team, m, {
        boardPath,
        instructionsPath,
        cliPath: this.opts.cliPath
      })
      await this.atomicWrite(instructionsPath, content)
    }
  }

  private async writeAllFiles(entry: TeamEntry): Promise<void> {
    await fs.mkdir(this.teamDir(entry.team.id), { recursive: true, mode: 0o700 })
    await this.saveTeamJson(entry.team)
    const logLines = entry.messages.map((m) => JSON.stringify(m)).join('\n')
    await this.atomicWrite(this.boardLogPath(entry.team.id), logLines ? `${logLines}\n` : '')
    await this.writeBoardMarkdown(entry)
    await this.writeInstructionsFiles(entry.team)
  }

  private async load(): Promise<void> {
    let entries: string[]
    try {
      entries = await fs.readdir(this.opts.dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (!isTeamId(name)) continue
      try {
        const raw = JSON.parse(await fs.readFile(this.teamJsonPath(name), 'utf8')) as unknown
        const team = readTeam(raw)
        if (team?.id !== name) continue
        const messages = await this.readBoardLog(name)
        const highestSeq = messages[messages.length - 1]?.seq ?? 0
        if (team.nextSeq <= highestSeq) team.nextSeq = highestSeq + 1
        // Saved pane ids belong to a previous launch until panes reconnect via bindPane.
        for (const m of team.members) m.paneId = null
        this.teams.set(team.id, { team, messages })
      } catch (err) {
        console.warn(`teams: could not load ${name}:`, err)
      }
    }
    if (this.teams.size > 0) this.emit()
  }

  private async readBoardLog(teamId: string): Promise<BoardMessage[]> {
    let text: string
    try {
      text = await fs.readFile(this.boardLogPath(teamId), 'utf8')
    } catch {
      return []
    }
    const messages: BoardMessage[] = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = readBoardMessage(JSON.parse(trimmed))
        if (parsed) messages.push(parsed)
      } catch {
        // Ignore a corrupted trailing line.
      }
    }
    messages.sort((a, b) => a.seq - b.seq)
    return messages
  }
}

function headerValue(headers: Record<string, string | undefined>, name: string): string {
  const val = headers[name.toLowerCase()]
  return typeof val === 'string' ? val.trim() : ''
}

function parseQuery(rawUrl: string): { pathname: string; params: URLSearchParams } {
  const idx = rawUrl.indexOf('?')
  if (idx === -1) return { pathname: rawUrl, params: new URLSearchParams() }
  return {
    pathname: rawUrl.slice(0, idx),
    params: new URLSearchParams(rawUrl.slice(idx + 1))
  }
}

const seatOf = (m: TeamMember): string =>
  m.role === 'leader'
    ? 'LEADER'
    : m.joins === 'stranger'
      ? 'stranger'
      : m.standby
        ? 'out'
        : 'worker'

const roundLines = (view: TeamView): string[] => [
  ...(view.rounds?.length
    ? [[roundTitle(view), roundProgress(view)].filter(Boolean).join(' — ')]
    : []),
  ...(view.asking !== undefined ? [`Waiting for the user to answer #${String(view.asking)}`] : [])
]

function formatTeamList(views: readonly TeamView[]): string {
  if (views.length === 0) return 'No teams.\n'
  const lines: string[] = []
  for (const v of views) {
    const leader = teamLeader(v.members)
    const roster = v.members
      .map((m) => `@${m.id}(${harnessShortLabel(m.harness)}:${m.status})`)
      .join(' ')
    lines.push(
      `${v.id}  [${v.status}]  ${v.title}  (leader: @${leader?.id ?? '?'}, ${String(v.messageCount)} msgs)`
    )
    lines.push(`  ${roster}`)
  }
  return lines.join('\n') + '\n'
}

function formatTeamInfo(view: TeamView, caller: TeamCaller): string {
  const leader = teamLeader(view.members)
  const lines: string[] = [
    `Team: ${view.title} (${view.id})`,
    `Status: ${view.status} | Delivery: ${view.deliveryMode} | Workspaces: ${view.workspaceMode}${view.yolo ? ' | Permissions: YOLO' : ''}`,
    `Leader: @${leader?.id ?? 'none'}${leader ? ` (${harnessShortLabel(leader.harness)})` : ''}`,
    `Board: ${view.boardPath}`,
    ...roundLines(view)
  ]
  if (caller.kind === 'member' && caller.memberId) {
    const me = view.members.find((m) => m.id === caller.memberId)
    if (me) {
      const myCfg = formatMemberConfig(me, ', ')
      lines.push(
        `You: @${me.id} (${me.role}, ${harnessShortLabel(me.harness)}${myCfg ? `, ${myCfg}` : ''}, workspace: ${me.cwd})`
      )
    }
  }
  lines.push('', 'Goal:', view.goal, '', 'Roster:')
  const width = Math.max(...view.members.map((m) => m.id.length + 1), 6)
  for (const m of view.members) {
    const handle = `@${m.id}`.padEnd(width)
    const role = seatOf(m)
    const cfg = formatMemberConfig(m, '/')
    const cfgPart = cfg ? ` [${cfg}]` : ''
    const unread = m.pendingCount > 0 ? ` unread:${String(m.pendingCount)}` : ''
    const branch = m.branch ? ` branch:${m.branch}` : ''
    const focus = m.focus ? ` — ${m.focus}` : ''
    lines.push(
      `  ${handle}  ${role.padEnd(8)}  ${harnessShortLabel(m.harness).padEnd(6)}  ${m.status.padEnd(11)}${cfgPart}${unread}${branch}${focus}`
    )
  }
  if (view.summary) {
    lines.push('', 'Summary:', view.summary)
  }
  return lines.join('\n') + '\n'
}

function formatTeamStatus(view: TeamView): string {
  const lines: string[] = [
    `${view.title} (${view.id}) [${view.status}] — ${String(view.messageCount)} messages`,
    ...roundLines(view)
  ]
  const width = Math.max(...view.members.map((m) => m.id.length + 1), 6)
  for (const m of view.members) {
    const handle = `@${m.id}`.padEnd(width)
    const role = seatOf(m)
    const unread = m.pendingCount > 0 ? `  (${String(m.pendingCount)} unread)` : ''
    const wait =
      m.status === 'needs-input' && m.statusMessage ? `  waiting: ${m.statusMessage}` : ''
    lines.push(
      `  ${handle}  ${role.padEnd(8)}  ${harnessShortLabel(m.harness).padEnd(6)}  ${m.status}${unread}${wait}`
    )
  }
  return lines.join('\n') + '\n'
}

function formatMessagesText(team: Team, messages: readonly BoardMessage[]): string {
  if (messages.length === 0) return `No messages for ${team.title} (${team.id}).\n`
  const blocks = messages.map((m) => {
    const at = new Date(m.at).toISOString().slice(11, 19)
    const sender = m.from === 'user' || m.from === 'system' ? m.from : `@${m.from}`
    const harness =
      m.fromHarness && m.fromHarness !== 'system' ? `/${harnessShortLabel(m.fromHarness)}` : ''
    const role = m.fromRole === 'leader' ? ' [LEADER]' : ''
    const to = m.to.length > 0 ? ` -> ${m.to.map((r) => `@${r}`).join(', ')}` : ''
    const reply = m.replyTo ? ` (re #${String(m.replyTo)})` : ''
    return `#${String(m.seq)} ${at} ${sender}${harness}${role} [${m.kind.toUpperCase()}]${to}${reply}\n${m.body}`
  })
  return blocks.join('\n\n') + '\n'
}

const TEAM_INFO_PATH = /^\/v1\/teams\/([^/]+)\/info$/
const TEAM_STATUS_PATH = /^\/v1\/teams\/([^/]+)\/status$/
const TEAM_MESSAGES_PATH = /^\/v1\/teams\/([^/]+)\/messages$/
const TEAM_NUDGE_PATH = /^\/v1\/teams\/([^/]+)\/nudge\/([^/]+)$/
const TEAM_COMPLETE_PATH = /^\/v1\/teams\/([^/]+)\/complete$/
const TEAM_ASK_PATH = /^\/v1\/teams\/([^/]+)\/ask$/
const TEAM_ROUND_PATH = /^\/v1\/teams\/([^/]+)\/round(?:\/(next|again|show))?$/

/**
 * Resolves who is calling `/v1/teams`:
 * - A live Cockpit pane bound to a team member authenticates strictly as that
 *   member (ignoring any forged X-Cockpit-Agent header).
 * - A live Cockpit pane outside any team, or an external terminal with no
 *   session header, acts as the human user.
 * - An unknown/forged session token is rejected.
 */
function authenticateCaller(
  store: TeamStore,
  paneForToken: (token: string) => string | null,
  headers: Record<string, string | undefined>
): { ok: true; caller: TeamCaller } | { ok: false; status: number; text: string } {
  const token = headerValue(headers, 'x-cockpit-session')
  if (!token) return { ok: true, caller: { kind: 'user' } }
  const paneId = paneForToken(token)
  if (!paneId) {
    return { ok: false, status: 403, text: 'cockpit-team: unrecognized session token\n' }
  }
  const bound = store.memberForPane(paneId)
  if (!bound) return { ok: true, caller: { kind: 'user' } }
  return {
    ok: true,
    caller: { kind: 'member', teamId: bound.team.id, memberId: bound.member.id }
  }
}

function parseBodyPayload(
  body: string,
  headers: Record<string, string | undefined>
): { text: string; to?: string[]; kind?: BoardMessageKind; replyTo?: number } {
  const contentType = headerValue(headers, 'content-type').toLowerCase()
  const headerTo = headerValue(headers, 'x-cockpit-to')
  const headerKind = headerValue(headers, 'x-cockpit-kind').toLowerCase()
  const headerReply = headerValue(headers, 'x-cockpit-reply-to')

  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>
      const text =
        typeof parsed.body === 'string'
          ? parsed.body
          : typeof parsed.message === 'string'
            ? parsed.message
            : typeof parsed.summary === 'string'
              ? parsed.summary
              : ''
      const to = Array.isArray(parsed.to)
        ? parsed.to.filter((x): x is string => typeof x === 'string')
        : typeof parsed.to === 'string'
          ? [parsed.to]
          : headerTo
            ? [headerTo]
            : undefined
      const rawKind = typeof parsed.kind === 'string' ? parsed.kind.toLowerCase() : headerKind
      const kind = isValidPostKind(rawKind) ? rawKind : undefined
      const replyNum =
        typeof parsed.replyTo === 'number'
          ? parsed.replyTo
          : headerReply
            ? Number(headerReply)
            : undefined
      return {
        text,
        ...(to ? { to } : {}),
        ...(kind ? { kind } : {}),
        ...(replyNum !== undefined && Number.isInteger(replyNum) ? { replyTo: replyNum } : {})
      }
    } catch {
      return { text: '' }
    }
  }

  const kind = isValidPostKind(headerKind) ? headerKind : undefined
  const replyNum = headerReply ? Number(headerReply) : undefined
  return {
    text: body,
    ...(headerTo ? { to: [headerTo] } : {}),
    ...(kind ? { kind } : {}),
    ...(replyNum !== undefined && Number.isInteger(replyNum) ? { replyTo: replyNum } : {})
  }
}

function isValidPostKind(k: string): k is BoardMessageKind {
  return (
    k === 'post' ||
    k === 'directive' ||
    k === 'report' ||
    k === 'blocker' ||
    k === 'status' ||
    k === 'complete'
  )
}

/** Answers `cockpit-team` (and remote SSH curl) requests on Cockpit's event socket. */
export function teamRequests(
  store: TeamStore,
  paneForToken: (token: string) => string | null
): TeamRequestHandler {
  return async ({ method, path: rawUrl, headers, body }) => {
    const auth = authenticateCaller(store, paneForToken, headers)
    if (!auth.ok) return { status: auth.status, text: auth.text }
    const { caller } = auth
    const { pathname, params } = parseQuery(rawUrl)

    if (method === 'GET' && caller.kind === 'member') {
      const me = store.getView(caller.teamId ?? '')?.members.find((m) => m.id === caller.memberId)
      if (me?.joins === 'stranger') {
        return {
          status: 403,
          text: 'cockpit-team: answer from the message you were sent; there’s nothing else to read\n'
        }
      }
    }

    if (pathname === '/v1/teams' && method === 'GET') {
      await store.ready()
      return { status: 200, text: formatTeamList(store.list()) }
    }

    const infoMatch = TEAM_INFO_PATH.exec(pathname)
    if (infoMatch && method === 'GET') {
      await store.ready()
      const teamId = infoMatch[1] ?? ''
      if (!isTeamId(teamId)) return { status: 400, text: 'cockpit-team: invalid team id\n' }
      const view = store.getView(teamId)
      if (!view) return { status: 404, text: `cockpit-team: no team "${teamId}"\n` }
      return { status: 200, text: formatTeamInfo(view, caller) }
    }

    const statusMatch = TEAM_STATUS_PATH.exec(pathname)
    if (statusMatch && method === 'GET') {
      await store.ready()
      const teamId = statusMatch[1] ?? ''
      if (!isTeamId(teamId)) return { status: 400, text: 'cockpit-team: invalid team id\n' }
      const view = store.getView(teamId)
      if (!view) return { status: 404, text: `cockpit-team: no team "${teamId}"\n` }
      return { status: 200, text: formatTeamStatus(view) }
    }

    const msgMatch = TEAM_MESSAGES_PATH.exec(pathname)
    if (msgMatch) {
      await store.ready()
      const teamId = msgMatch[1] ?? ''
      if (!isTeamId(teamId)) return { status: 400, text: 'cockpit-team: invalid team id\n' }
      if (method === 'GET') {
        const unread = params.get('unread') === '1' || params.get('unread') === 'true'
        const all = params.get('all') === '1' || params.get('all') === 'true'
        const sinceRaw = params.get('since')
        const limitRaw = params.get('limit')
        const since = sinceRaw !== null ? Number(sinceRaw) : undefined
        const limit = limitRaw !== null ? Number(limitRaw) : undefined
        const res = await store.readMessages({
          teamId,
          caller,
          unread,
          all,
          ...(since !== undefined && Number.isInteger(since) ? { since } : {}),
          ...(limit !== undefined && Number.isInteger(limit) ? { limit } : {})
        })
        if (!res.ok) return { status: 404, text: `cockpit-team: ${res.error}\n` }
        return { status: 200, text: formatMessagesText(res.team, res.messages) }
      }
      if (method === 'POST') {
        const payload = parseBodyPayload(body, headers)
        const res = await store.post({
          teamId,
          caller,
          body: payload.text,
          to: payload.to,
          kind: payload.kind,
          replyTo: payload.replyTo
        })
        if (!res.ok) {
          const forbidden =
            res.error.startsWith('Only the team leader') || res.error.includes('different team')
          return { status: forbidden ? 403 : 400, text: `cockpit-team: ${res.error}\n` }
        }
        if ('sealed' in res) return { status: 200, text: `${res.sealed}\n` }
        const m = res.message
        const toNote = m.to.length > 0 ? ` -> ${m.to.map((r) => `@${r}`).join(', ')}` : ''
        const held =
          store.getView(teamId)?.asking !== undefined && m.to.length > 0 && m.from !== 'user'
            ? ' (held until the user answers)'
            : ''
        return { status: 200, text: `Posted #${String(m.seq)} [${m.kind}]${toNote}${held}\n` }
      }
    }

    const askMatch = TEAM_ASK_PATH.exec(pathname)
    if (askMatch && method === 'POST') {
      await store.ready()
      const teamId = askMatch[1] ?? ''
      if (!isTeamId(teamId)) return { status: 400, text: 'cockpit-team: invalid team id\n' }
      const res = await store.post({
        teamId,
        caller,
        body: parseBodyPayload(body, headers).text,
        kind: 'question'
      })
      if (!res.ok) {
        const forbidden = res.error.startsWith('Only the team leader')
        return { status: forbidden ? 403 : 400, text: `cockpit-team: ${res.error}\n` }
      }
      return {
        status: 200,
        text: 'Asked. The whole team is on hold until the user answers on its board. End your turn; Cockpit wakes you with their answer.\n'
      }
    }

    const roundMatch = TEAM_ROUND_PATH.exec(pathname)
    if (roundMatch) {
      await store.ready()
      const teamId = roundMatch[1] ?? ''
      const move = roundMatch[2] as 'next' | 'again' | 'show' | undefined
      const view = isTeamId(teamId) ? store.getView(teamId) : null
      if (!view) return { status: 404, text: `cockpit-team: no team "${teamId}"\n` }
      if (method === 'GET' && !move) {
        const forLeader = caller.kind === 'user' || teamLeader(view.members)?.id === caller.memberId
        return { status: 200, text: roundReport(view, forLeader) }
      }
      if (method === 'POST' && move) {
        const note = parseBodyPayload(body, headers).text
        const res = await store.moveRound(teamId, move, note, caller)
        if (!res.ok) {
          const forbidden = res.error.startsWith('Only the team leader')
          return { status: forbidden ? 403 : 400, text: `cockpit-team: ${res.error}\n` }
        }
        return { status: 200, text: res.text.endsWith('\n') ? res.text : `${res.text}\n` }
      }
    }

    const nudgeMatch = TEAM_NUDGE_PATH.exec(pathname)
    if (nudgeMatch && method === 'POST') {
      await store.ready()
      const teamId = nudgeMatch[1] ?? ''
      const target = (nudgeMatch[2] ?? '').replace(/^@+/, '').toLowerCase()
      if (!isTeamId(teamId) || !isMemberId(target)) {
        return { status: 400, text: 'cockpit-team: invalid team or agent handle\n' }
      }
      const res = await store.nudge(teamId, target, caller)
      if (!res.ok) {
        const forbidden = res.error.startsWith('Only the team leader')
        return { status: forbidden ? 403 : 400, text: `cockpit-team: ${res.error}\n` }
      }
      return { status: 200, text: `Nudged @${target}.\n` }
    }

    const completeMatch = TEAM_COMPLETE_PATH.exec(pathname)
    if (completeMatch && method === 'POST') {
      await store.ready()
      const teamId = completeMatch[1] ?? ''
      if (!isTeamId(teamId)) return { status: 400, text: 'cockpit-team: invalid team id\n' }
      const payload = parseBodyPayload(body, headers)
      const res = await store.act(teamId, 'complete', {
        summary: payload.text || undefined,
        caller
      })
      if (!res.ok) {
        const forbidden = res.error.startsWith('Only the team leader')
        return { status: forbidden ? 403 : 400, text: `cockpit-team: ${res.error}\n` }
      }
      return { status: 200, text: `Marked team ${teamId} complete.\n` }
    }

    return { status: 404, text: 'cockpit-team: Cockpit has no such team request\n' }
  }
}
