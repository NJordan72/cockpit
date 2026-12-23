// A team's rounds: who takes part in each, whether their answers stay hidden
// until everyone's is in, and whether it ends with the user. Pure, so it can
// be unit tested.
import type { TeamChecked, TeamMember, TeamMemberSpec } from './teams'

export const MAX_TEAM_ROUNDS = 12
export const MAX_ROUND_NAME = 60
export const MAX_ROUND_BRIEF = 4_000
/** What the leader or the user adds to a round's instructions as it starts. */
export const MAX_ROUND_NOTE = 8_000

/**
 * - open: messages go on the board as they're sent.
 * - sealed: each agent's report is held back until everyone's is in.
 */
export const ROUND_MODES = ['open', 'sealed'] as const
export type RoundMode = (typeof ROUND_MODES)[number]

export interface TeamRound {
  name: string
  mode: RoundMode
  /** Handles of the agents taking part. Empty for everyone who isn't sitting out. */
  who: string[]
  /** What those agents are told when it starts. */
  brief: string
  /** What only the leader is told about it. */
  notes?: string
  /** It ends when the user has answered `cockpit-team ask`, not when the leader says so. */
  stop?: boolean
}

/** One agent's answer in a sealed round, before they're all shown. */
export interface RoundAnswer {
  id: string
  at: number
  body: string
}

/** Where a team is in its rounds. */
export interface RoundState {
  /** Index into the team's rounds, or their count once the last one is over. */
  index: number
  /** 1 the first time through a round, and one more each time it's run again. */
  pass: number
  answers: RoundAnswer[]
  /** The answers are on the board, so reports aren't held back any more. */
  shown: boolean
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const list = (ids: readonly string[]): string => ids.map((id) => `@${id}`).join(', ')

type Seat = Pick<TeamMember, 'id' | 'role' | 'joins' | 'standby'>
interface Rounds {
  members: readonly Seat[]
  rounds?: readonly TeamRound[]
  round?: RoundState
}

/** True when only being addressed by handle reaches this agent: it hasn't been called in, or is a stranger. */
export const sitsOut = (m: Pick<TeamMember, 'joins' | 'standby'>): boolean =>
  m.joins === 'stranger' || m.standby === true

/** The agents taking part in `round`, in roster order. The leader runs it, and strangers only answer the leader. */
export function roundWho(round: TeamRound, members: readonly Seat[]): string[] {
  return members
    .filter((m) => {
      if (m.role === 'leader' || m.joins === 'stranger') return false
      if (round.who.length > 0) return round.who.includes(m.id)
      return !(m.joins === 'called' && m.standby)
    })
    .map((m) => m.id)
}

/** The round under way, or null without rounds and after the last one. */
export function currentRound(team: Rounds): { round: TeamRound; state: RoundState } | null {
  const round = team.round && team.rounds?.[team.round.index]
  return round && team.round ? { round, state: team.round } : null
}

/** Who still owes an answer in the sealed round under way. Empty when nothing is being held back. */
export function awaitedAnswers(team: Rounds): string[] {
  const now = currentRound(team)
  if (now?.round.mode !== 'sealed' || now.state.shown) return []
  const answered = new Set(now.state.answers.map((a) => a.id))
  return roundWho(now.round, team.members).filter((id) => !answered.has(id))
}

/** Whether `id`'s report belongs with the answers being held back. */
export function answersSealed(team: Rounds, id: string): boolean {
  const now = currentRound(team)
  return (
    now?.round.mode === 'sealed' &&
    !now.state.shown &&
    roundWho(now.round, team.members).includes(id)
  )
}

/** "Round 2 of 5: The room (pass 3)". */
export function roundTitle(team: Rounds): string | null {
  if (!team.rounds?.length || !team.round) return null
  const round = team.rounds[team.round.index]
  if (!round) return 'All rounds done'
  const pass = team.round.pass > 1 ? ` (pass ${String(team.round.pass)})` : ''
  return `Round ${String(team.round.index + 1)} of ${String(team.rounds.length)}: ${round.name}${pass}`
}

/** One line on what the round under way is waiting for, or null. */
export function roundProgress(team: Rounds): string | null {
  const now = currentRound(team)
  if (!now) return null
  if (now.round.mode === 'open') return 'open'
  if (now.state.shown) return 'sealed, answers shown'
  const of = roundWho(now.round, team.members).length
  const waiting = awaitedAnswers(team)
  const still = waiting.length > 0 ? `; waiting for ${list(waiting)}` : ''
  return `sealed, ${String(now.state.answers.length)} of ${String(of)} in${still}`
}

/** What goes on the board, and to the agents in it, as a round starts. */
export function roundMessage(
  team: Rounds,
  note?: { from: 'user' | 'leader'; body: string }
): string {
  const now = currentRound(team)
  const said = note?.body.trim().slice(0, MAX_ROUND_NOTE)
  return [
    `**${roundTitle(team) ?? 'All rounds done'}**`,
    ...(now ? [now.round.brief] : []),
    ...(said ? [`${note?.from === 'user' ? 'From the user' : 'From the leader'}:\n\n${said}`] : [])
  ].join('\n\n')
}

/** How an agent in the round under way should answer. */
export function roundFooter(team: Rounds): string {
  return currentRound(team)?.round.mode === 'sealed'
    ? 'This round is sealed. Work alone: don’t look at anyone else’s answer or ask them about theirs. Send yours with `cockpit-team report "..."`, or pipe a long one into `cockpit-team report -`. Nobody sees it until everyone’s is in, and sending another replaces it. Then end your turn.'
    : 'When you’re done, tell the leader with `cockpit-team report "..."`. To say something to others in the round, use `cockpit-team post --to <handles> "..."`. End your turn when you have nothing to add.'
}

/** Every round with the leader's notes, for the leader's instructions. */
export function roundPlan(team: Rounds): string {
  return (team.rounds ?? [])
    .map((r, i) =>
      [
        `### ${String(i + 1)}. ${r.name}`,
        `${r.mode === 'sealed' ? 'Sealed' : 'Open'}, with ${r.who.length > 0 ? list(r.who) : 'everyone who isn’t sitting out'}.${r.stop ? ' Ends with the user.' : ''}`,
        `What they’re told:\n\n${r.brief}`,
        ...(r.notes ? [`Only for you:\n\n${r.notes}`] : [])
      ].join('\n\n')
    )
    .join('\n\n')
}

/** The leader's cue as a round starts: their notes for it, and how it ends. */
export function leaderRoundCue(team: Rounds): string {
  const now = currentRound(team)
  if (!now) return leaderRoundEnd(team)
  const who = roundWho(now.round, team.members)
  return [
    `${roundTitle(team) ?? ''} is under way${who.length > 0 ? ` with ${list(who)}` : ''}. They have its instructions.`,
    now.round.mode === 'sealed'
      ? 'You get everyone’s answers together, once they’re all in.'
      : 'Reports reach you as they come.',
    ...(now.round.notes ? [`Your notes for it:\n\n${now.round.notes}\n`] : []),
    leaderRoundEnd(team)
  ].join('\n')
}

/** How the leader ends the round under way. */
export function leaderRoundEnd(team: Rounds): string {
  const now = currentRound(team)
  if (!now) return 'All the rounds are done. Finish with `cockpit-team complete "<summary>"`.'
  return now.round.stop
    ? 'This round ends with the user: show them the result with `cockpit-team ask "..."` and end your turn. Their answer starts what comes next. For another pass first, run `cockpit-team round again "<what to do this time>"`.'
    : 'When this round has done its job, run `cockpit-team round next`, or `cockpit-team round again "<what to do this time>"` for another pass.'
}

/** `cockpit-team round`, for anyone on the team; only the leader sees what's ahead. */
export function roundReport(team: Rounds, forLeader: boolean): string {
  const title = roundTitle(team)
  if (!title) return 'This team has no rounds.\n'
  const lines = [title]
  const now = currentRound(team)
  if (now) {
    lines.push(`With: ${list(roundWho(now.round, team.members)) || 'nobody yet'}`)
    lines.push(`State: ${roundProgress(team) ?? ''}`)
    if (now.round.stop) lines.push('Ends with the user (cockpit-team ask).')
    lines.push('', now.round.brief)
    if (forLeader && now.round.notes) lines.push('', 'Only for you:', now.round.notes)
  }
  if (forLeader) {
    const at = team.round?.index ?? 0
    lines.push('', 'Rounds:')
    team.rounds?.forEach((r, i) => {
      lines.push(`  ${i < at ? 'done' : i === at ? 'now ' : '    '}  ${String(i + 1)}. ${r.name}`)
    })
  }
  return lines.join('\n') + '\n'
}

/** Rounds as a new team asks for them, or what's wrong with them. */
export function checkRounds(
  raw: unknown,
  members: readonly Pick<TeamMemberSpec, 'id' | 'role' | 'joins'>[]
): TeamChecked<TeamRound[]> {
  const fail = (error: string): TeamChecked<TeamRound[]> => ({ ok: false, error })
  if (raw === undefined) return { ok: true, value: [] }
  if (!Array.isArray(raw)) return fail('Rounds must be a list')
  if (raw.length > MAX_TEAM_ROUNDS) {
    return fail(`A team can have at most ${String(MAX_TEAM_ROUNDS)} rounds`)
  }
  const rounds: TeamRound[] = []
  for (const [i, r] of raw.entries()) {
    const label = `Round ${String(i + 1)}`
    if (!isObj(r)) return fail(`${label} is invalid`)
    if (!text(r.brief)) return fail(`${label} needs instructions for its agents`)
    for (const key of ['brief', 'notes'] as const) {
      if (text(r[key]).length > MAX_ROUND_BRIEF) {
        return fail(
          `${label}’s ${key === 'brief' ? 'instructions' : 'notes'} must be at most ${String(MAX_ROUND_BRIEF)} characters`
        )
      }
    }
    const who: unknown[] = Array.isArray(r.who) ? r.who : []
    const unknown = who.find((id) => !members.some((m) => m.id === id))
    if (unknown !== undefined)
      return fail(
        `${label} names “@${typeof unknown === 'string' ? unknown : '?'}”, who isn’t on the team`
      )
    const [round] = readRounds([r], members)
    if (!round) return fail(`${label} is invalid`)
    if (!round.name) round.name = label
    if (who.length > 0 && round.who.length === 0) {
      return fail(`${label} needs an agent besides the leader and strangers`)
    }
    rounds.push(round)
  }
  return { ok: true, value: rounds }
}

/** Saved rounds, without bad ones or handles that aren't on the roster. */
export function readRounds(
  raw: unknown,
  members: readonly Pick<TeamMemberSpec, 'id' | 'role' | 'joins'>[]
): TeamRound[] {
  if (!Array.isArray(raw)) return []
  const able = members.filter((m) => m.role !== 'leader' && m.joins !== 'stranger').map((m) => m.id)
  return raw.slice(0, MAX_TEAM_ROUNDS).flatMap((r: unknown): TeamRound[] => {
    if (!isObj(r)) return []
    const who: unknown[] = Array.isArray(r.who) ? r.who : []
    const notes = text(r.notes).slice(0, MAX_ROUND_BRIEF)
    return [
      {
        name: text(r.name).replace(/\s+/g, ' ').slice(0, MAX_ROUND_NAME),
        mode: r.mode === 'sealed' ? 'sealed' : 'open',
        who: able.filter((id) => who.includes(id)),
        brief: text(r.brief).slice(0, MAX_ROUND_BRIEF),
        ...(notes ? { notes } : {}),
        ...(r.stop === true ? { stop: true } : {})
      }
    ]
  })
}

/** Where a saved team was in its rounds, or its start when that's unreadable. */
export function readRoundState(raw: unknown, rounds: readonly TeamRound[]): RoundState {
  const start: RoundState = { index: 0, pass: 1, answers: [], shown: false }
  if (!isObj(raw)) return start
  const whole = (v: unknown, min: number, max: number): number | null =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null
  const index = whole(raw.index, 0, rounds.length)
  if (index === null) return start
  const answers: unknown[] = Array.isArray(raw.answers) ? raw.answers : []
  return {
    index,
    pass: whole(raw.pass, 1, Number.MAX_SAFE_INTEGER) ?? 1,
    answers: answers.flatMap((a): RoundAnswer[] =>
      isObj(a) && typeof a.id === 'string' && typeof a.body === 'string'
        ? [{ id: a.id, body: a.body, at: typeof a.at === 'number' ? a.at : 0 }]
        : []
    ),
    shown: raw.shown === true
  }
}
