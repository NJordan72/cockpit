import { describe, expect, it } from 'bun:test'
import { DEFAULT_PRESETS } from './config'
import {
  blankTeamForm,
  MAX_TEAM_TEMPLATES,
  putTeamTemplate,
  readTeamTemplates,
  sameTeamForm,
  teamFormFrom,
  withKnownPresets,
  type TeamForm,
  type TeamTemplate
} from './teamTemplates'
import { MAX_TEAM_GOAL, validateTeamCreate, type Team } from './teams'

const FORM: TeamForm = {
  title: 'Big game',
  goal: 'Make three films.\n\nStart with a writers room.',
  cwd: '~/dev/films',
  workspaceMode: 'shared',
  deliveryMode: 'auto',
  layoutMode: 'tabs',
  yolo: true,
  members: [
    { id: 'lead', name: 'Lead', presetId: 'claude', role: 'leader', effort: 'xhigh' },
    { id: 'people', name: 'people', presetId: 'codex', role: 'worker', focus: 'Comedy' },
    { id: 'stunt', name: 'stunt', presetId: 'agy', role: 'worker', model: 'gemini-4-neon-high' }
  ],
  rounds: []
}

const TEAM: Team = {
  id: 't1',
  title: 'Big game',
  goal: FORM.goal,
  cwd: '~/dev/films',
  workspaceMode: 'worktrees',
  deliveryMode: 'leader-only',
  yolo: true,
  status: 'completed',
  nextSeq: 40,
  createdAt: 1,
  updatedAt: 2,
  members: FORM.members.map((m) => ({
    ...m,
    name: m.name ?? m.id,
    presetName: m.presetId,
    harness: m.presetId as 'claude' | 'codex' | 'agy',
    remote: false,
    cwd: `~/worktrees/${m.id}`,
    branch: `team/big-game/${m.id}`,
    paneId: 'pane-1',
    lastDeliveredSeq: 39
  }))
}

const put = (templates: readonly TeamTemplate[], name: string, form = FORM): TeamTemplate[] => {
  const res = putTeamTemplate(templates, name, form)
  if (!res.ok) throw new Error(res.error)
  return res.value
}

describe('teamFormFrom', () => {
  it('carries over the setup and leaves the run behind', () => {
    const form = teamFormFrom(TEAM)
    expect(form).toEqual({
      ...FORM,
      workspaceMode: 'worktrees',
      deliveryMode: 'leader-only',
      layoutMode: 'split'
    })
    const res = validateTeamCreate(form, DEFAULT_PRESETS)
    expect(res.ok).toBe(true)
  })

  it('leaves out a title the goal gave the team', () => {
    expect(teamFormFrom({ ...TEAM, title: 'Make three films.' }).title).toBe('')
  })
})

describe('withKnownPresets', () => {
  it('leaves a form alone when every preset exists', () => {
    const res = withKnownPresets(FORM, DEFAULT_PRESETS)
    expect(res.form).toBe(FORM)
    expect(res.moved).toEqual([])
  })

  it('moves an agent to its harness when known, else to the first agent without its model', () => {
    const gone = DEFAULT_PRESETS.filter((p) => p.id !== 'agy').concat({
      id: 'agy-2',
      name: 'agy, renamed',
      command: 'agy --verbose',
      cwd: '~'
    })
    const known = withKnownPresets(FORM, gone, () => 'agy')
    expect(known.moved).toEqual(['stunt'])
    expect(known.form.members[2]).toMatchObject({ presetId: 'agy-2', model: 'gemini-4-neon-high' })

    const unknown = withKnownPresets(FORM, gone)
    expect(unknown.form.members[2]?.presetId).toBe('claude')
    expect(unknown.form.members[2]?.model).toBeUndefined()
    expect(unknown.form.members[1]).toEqual(FORM.members[1])
  })
})

describe('sameTeamForm', () => {
  it('ignores what a launch would, and notices what it would not', () => {
    const blank = blankTeamForm(DEFAULT_PRESETS, '~/dev')
    expect(sameTeamForm(blank, blankTeamForm(DEFAULT_PRESETS, '~/dev'))).toBe(true)
    const [lead, ...rest] = blank.members
    if (!lead) throw new Error('no lead')
    expect(sameTeamForm(blank, { ...blank, members: [{ ...lead, focus: '' }, ...rest] })).toBe(true)
    expect(sameTeamForm(blank, { ...blank, goal: 'x' })).toBe(false)
    expect(sameTeamForm(blank, { ...blank, members: [{ ...lead, focus: 'x' }, ...rest] })).toBe(
      false
    )
  })
})

describe('templates', () => {
  it('saves a form and reads the same one back', () => {
    const saved = put([], '  Writers   room ')
    expect(saved).toEqual([{ ...FORM, name: 'Writers room' }])
    expect(readTeamTemplates(JSON.parse(JSON.stringify(saved)))).toEqual(saved)
  })

  it('replaces a template of the same name in place, whatever its case', () => {
    const two = put(put([], 'Writers'), 'Review')
    const next = put(two, 'WRITERS', { ...FORM, goal: '' })
    expect(next.map((t) => t.name)).toEqual(['WRITERS', 'Review'])
    expect(next[0]?.goal).toBe('')
  })

  it('says why one cannot be saved, rather than dropping part of it', () => {
    const error = (name: string, form: TeamForm, at: TeamTemplate[] = []): string => {
      const res = putTeamTemplate(at, name, form)
      return res.ok ? '' : res.error
    }
    expect(error(' ', FORM)).toBe('Name the template')
    expect(error('x', { ...FORM, goal: 'g'.repeat(MAX_TEAM_GOAL + 1) })).toContain('at most')
    const twins = FORM.members.map((m) => ({ ...m, id: 'Same One' }))
    expect(error('x', { ...FORM, members: twins })).toBe('Duplicate agent handle "@same-one"')

    const full = Array.from({ length: MAX_TEAM_TEMPLATES }, (_, i) => ({
      ...FORM,
      name: `t${String(i)}`
    }))
    expect(error('one more', FORM, full)).toContain('Delete one first')
    expect(putTeamTemplate(full, 'T3', FORM).ok).toBe(true)
  })

  it('drops what it cannot read and repairs the leader', () => {
    const agents = [
      { id: 'a', presetId: 'claude', role: 'leader', effort: 'huge', model: '--bad' },
      { id: 'b', presetId: 'codex', role: 'leader' },
      { id: 'all', presetId: 'codex' }
    ]
    expect(readTeamTemplates('nope')).toEqual([])
    const read = readTeamTemplates([
      { name: 'No agents', members: [] },
      { name: '', members: agents },
      { name: 'Hand-written', members: agents, yolo: 'yes', layoutMode: 'grid' },
      { name: 'hand-written', members: agents }
    ])
    expect(read).toHaveLength(1)
    expect(read[0]).toEqual({
      name: 'Hand-written',
      title: '',
      goal: '',
      cwd: '',
      workspaceMode: 'shared',
      deliveryMode: 'auto',
      layoutMode: 'split',
      yolo: false,
      members: [
        { id: 'a', name: 'a', presetId: 'claude', role: 'leader' },
        { id: 'b', name: 'b', presetId: 'codex', role: 'worker' }
      ],
      rounds: []
    })
  })

  it('keeps rounds and late joiners, through a renamed handle and a removed agent', () => {
    const form: TeamForm = {
      ...FORM,
      members: [
        ...FORM.members.map((m) => (m.id === 'people' ? { ...m, id: 'The People' } : m)),
        { id: 'fresh', name: 'fresh', presetId: 'claude', role: 'worker', joins: 'stranger' }
      ],
      rounds: [
        { name: 'Alone', mode: 'sealed', who: ['The People', 'stunt'], brief: 'Ten ideas.' },
        { name: 'Pick', mode: 'open', who: ['gone'], brief: 'Choose.', notes: 'Wait.', stop: true }
      ]
    }
    const [saved] = put([], 'Rounds', form)
    expect(saved?.members[3]?.joins).toBe('stranger')
    expect(saved?.rounds).toEqual([
      { name: 'Alone', mode: 'sealed', who: ['the-people', 'stunt'], brief: 'Ten ideas.' },
      { name: 'Pick', mode: 'open', who: [], brief: 'Choose.', notes: 'Wait.', stop: true }
    ])
    expect(readTeamTemplates(JSON.parse(JSON.stringify([saved])))).toEqual(saved ? [saved] : [])
    expect(sameTeamForm(form, { ...form, rounds: [] })).toBe(false)
  })
})
