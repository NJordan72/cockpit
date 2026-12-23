import { describe, expect, it } from 'bun:test'
import {
  awaitedAnswers,
  readRounds,
  readRoundState,
  roundReport,
  roundTitle,
  roundWho,
  type TeamRound
} from './teamRounds'
import { buildStartupPrompt, formatDeliveryPrompt, type BoardMessage, type Team } from './teams'

const seat = (
  id: string,
  over: Partial<Team['members'][number]> = {}
): Team['members'][number] => ({
  id,
  name: id,
  presetId: 'claude',
  presetName: 'Claude Code',
  harness: 'claude',
  remote: false,
  role: 'worker',
  cwd: '~/dev/films',
  paneId: null,
  lastDeliveredSeq: 0,
  ...over
})
const MEMBERS = [
  seat('lead', { role: 'leader' }),
  seat('sam'),
  seat('film', { joins: 'called', standby: true }),
  seat('fresh', { joins: 'stranger' })
]
const ROUND: TeamRound = { name: 'Alone', mode: 'sealed', who: [], brief: 'Write.' }
const TEAM: Team = {
  id: 't1',
  title: 'Films',
  goal: 'Make films.',
  cwd: '~/dev/films',
  workspaceMode: 'shared',
  deliveryMode: 'auto',
  yolo: false,
  status: 'active',
  nextSeq: 1,
  createdAt: 0,
  updatedAt: 0,
  members: MEMBERS,
  rounds: [ROUND],
  round: { index: 0, pass: 1, answers: [], shown: false }
}
const PATHS = { boardPath: '/b/BOARD.md', instructionsPath: '/b/film.md' }
const message = (seq: number, body: string): BoardMessage => ({
  seq,
  id: `m${String(seq)}`,
  at: 0,
  from: 'sam',
  kind: 'report',
  to: ['lead'],
  body
})

describe('rounds', () => {
  it('takes in everyone who isn’t sitting out, and anyone it names but the leader and strangers', () => {
    expect(roundWho(ROUND, MEMBERS)).toEqual(['sam'])
    expect(roundWho({ ...ROUND, who: ['fresh', 'film', 'lead'] }, MEMBERS)).toEqual(['film'])
    const called = MEMBERS.map((m) => (m.id === 'film' ? { ...m, standby: undefined } : m))
    expect(roundWho(ROUND, called)).toEqual(['sam', 'film'])
  })

  it('waits for nobody once answers are shown, or after the last round', () => {
    expect(awaitedAnswers(TEAM)).toEqual(['sam'])
    const at = (round: Partial<NonNullable<Team['round']>>): Team => ({
      ...TEAM,
      round: { index: 0, pass: 1, answers: [], shown: false, ...round }
    })
    expect(awaitedAnswers(at({ shown: true }))).toEqual([])
    expect(awaitedAnswers(at({ index: 1 }))).toEqual([])
    expect(roundTitle(at({ index: 1 }))).toBe('All rounds done')
    expect(roundReport(at({ index: 1 }), true)).toContain('done  1. Alone')
  })

  it('reads back what a hand edit left usable', () => {
    expect(readRounds('nope', MEMBERS)).toEqual([])
    const rounds = readRounds([null, { name: ' A  b ', mode: 'odd', who: 'sam', stop: 1 }], MEMBERS)
    expect(rounds).toEqual([{ name: 'A b', mode: 'open', who: [], brief: '' }])
    const start = { index: 0, pass: 1, answers: [], shown: false }
    expect(readRoundState({ index: 7 }, rounds)).toEqual(start)
    expect(readRoundState({ index: 1, pass: 0, answers: [{ id: 'sam' }] }, rounds)).toEqual({
      ...start,
      index: 1
    })
  })
})

// Cockpit doesn't type more than 20,000 characters into a pane, so a longer
// prompt would never arrive.
describe('prompts stay short enough to be typed', () => {
  it('cuts long messages down and says where the rest is', () => {
    const many = Array.from({ length: 8 }, (_, i) => message(i + 1, 'x'.repeat(9_000)))
    const [lead] = MEMBERS
    if (!lead) throw new Error('no lead')
    const prompt = formatDeliveryPrompt(TEAM, lead, many, PATHS.boardPath)
    expect(prompt.length).toBeLessThan(20_000)
    expect(prompt).toContain('cockpit-team read --since 7')
    expect(formatDeliveryPrompt(TEAM, lead, [message(1, 'short')], '')).not.toContain('Cut short')
  })

  it('leaves a long goal for an agent called in later to read', () => {
    const film = MEMBERS[2]
    if (!film) throw new Error('no film')
    const long = { ...TEAM, goal: 'g'.repeat(19_000) }
    const prompt = buildStartupPrompt(long, film, PATHS, [message(1, 'y'.repeat(15_000))])
    expect(prompt.length).toBeLessThan(20_000)
    expect(prompt).toContain(PATHS.instructionsPath)
  })
})
