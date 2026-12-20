import { describe, expect, it } from 'bun:test'
import {
  annunciatorRect,
  annunciators,
  annunciatorTooltip,
  attitudeAt,
  blipDisplayName,
  blipHitRect,
  blipLabel,
  blips,
  blipTooltip,
  formatTokens,
  headingLabel,
  headingTicks,
  hudMetrics,
  planTraffic,
  shortName,
  totalTokens,
  trafficSlots
} from './hudModel'

describe('headingLabel', () => {
  it('names the cardinal points and gives tens of degrees otherwise', () => {
    expect([0, 30, 90, 120, 180, 270, 330, 360].map(headingLabel)).toEqual([
      'N',
      '03',
      'E',
      '12',
      'S',
      'W',
      '33',
      'N'
    ])
  })
})

describe('headingTicks', () => {
  it('runs past both ends so the tape wraps through north', () => {
    const ticks = headingTicks(77)
    expect(ticks[0]?.deg).toBeLessThanOrEqual(-77)
    expect(ticks.at(-1)?.deg).toBeGreaterThanOrEqual(360 + 77)
    // -30 and 330 are the same point on the compass.
    expect(ticks.find((t) => t.deg === -30)?.label).toBe('33')
    expect(ticks.find((t) => t.deg === 330)?.label).toBe('33')
  })

  it('makes every tenth degree a long tick and labels every thirtieth', () => {
    const ticks = headingTicks(20)
    expect(ticks.find((t) => t.deg === 10)).toMatchObject({ major: true, label: null })
    expect(ticks.find((t) => t.deg === 15)).toMatchObject({ major: false, label: null })
    expect(ticks.find((t) => t.deg === 90)).toMatchObject({ major: true, label: 'E' })
  })
})

describe('attitudeAt', () => {
  it('stays calm and in range', () => {
    for (let ms = 0; ms < 600_000; ms += 7_919) {
      const a = attitudeAt(ms)
      expect(a.heading).toBeGreaterThanOrEqual(0)
      expect(a.heading).toBeLessThan(360)
      expect(Math.abs(a.bank)).toBeLessThanOrEqual(4.7)
      expect(Math.abs(a.pitch)).toBeLessThanOrEqual(2.1)
    }
  })

  it('starts level on 247', () => {
    expect(attitudeAt(0)).toEqual({ heading: 247, bank: 0, pitch: 0.5 })
  })
})

describe('traffic', () => {
  const session = (
    id: string,
    extra: Partial<Parameters<typeof blips>[0][number]> = {}
  ): Parameters<typeof blips>[0][number] => ({
    id,
    cwd: `~/dev/${id}`,
    status: 'idle',
    agent: 'claude',
    tokens: null,
    focused: false,
    ...extra
  })

  it('shows agent panes only, named for their folder, with their context size and tooltip', () => {
    expect(
      blips([
        session('api', { tokens: 42_300, status: 'working' }),
        session('shell', { agent: null }),
        session('a-very-long-project-name')
      ])
    ).toEqual([
      {
        id: 'api',
        paneId: 'api',
        status: 'working',
        label: 'api',
        displayName: 'api',
        tag: '42k',
        contextPercent: 21,
        tooltip: 'api — working · 42k (21%) · Click to focus',
        focused: false
      },
      {
        id: 'a-very-long-project-name',
        paneId: 'a-very-long-project-name',
        status: 'idle',
        label: 'a-very-long…',
        displayName: 'a-very-long-project-name',
        tag: null,
        contextPercent: null,
        tooltip: 'a-very-long-project-name — idle · Click to focus',
        focused: false
      }
    ])
  })

  it('prefers renamed tab or background run name and includes needs-input message in tooltips', () => {
    const [renamed, bg, preset] = blips([
      session('p1', {
        name: 'Claude Code',
        tabName: 'Fix auth bug',
        status: 'needs-input',
        tokens: 170_000,
        message: 'Approve bun test?'
      }),
      session('p2', {
        name: 'Claude Code',
        background: { label: 'Review PR' },
        status: 'working',
        focused: true
      }),
      session('p3', {
        name: 'Codex',
        cwd: '~/dev/cockpit',
        status: 'done',
        tokens: 500_000,
        contextLimit: 1_000_000
      })
    ])
    expect(renamed).toMatchObject({
      paneId: 'p1',
      label: 'Fix auth bug',
      displayName: 'Fix auth bug',
      contextPercent: 85,
      tooltip: 'Fix auth bug — needs input · 170k (85%) · Approve bun test? · Click to focus'
    })
    expect(bg).toMatchObject({
      paneId: 'p2',
      label: 'Review PR',
      displayName: 'Review PR',
      tooltip: 'Review PR — working · Focused'
    })
    expect(preset).toMatchObject({
      paneId: 'p3',
      label: 'cockpit',
      displayName: 'Codex · cockpit',
      contextPercent: 50,
      tooltip: 'Codex · cockpit — done · 500k (50%) · Click to focus'
    })
    expect(blipDisplayName(session('x', { name: 'Claude', cwd: '~/dev/app' }))).toBe('Claude · app')
    expect(blipLabel(session('x', { tabName: '   ' }))).toBe('x')
    expect(
      blipTooltip({
        displayName: 'app',
        status: 'idle',
        tag: '10k',
        contextPercent: null,
        focused: false
      })
    ).toBe('app — idle · 10k · Click to focus')
  })

  it('sizes blip context percentage to the session model (1M vs 200k)', () => {
    const [opus1m, sonnet200k, over200k] = blips([
      session('opus', { tokens: 545_000, model: 'claude-opus-5-5', status: 'working' }),
      session('old', { tokens: 100_000, model: 'claude-sonnet-4-5-20250929', status: 'idle' }),
      session('wide', { tokens: 350_000, model: null, status: 'working' })
    ])
    expect(opus1m).toMatchObject({
      tag: '545k',
      contextPercent: 55,
      tooltip: 'opus — working · 545k (55%) · Click to focus'
    })
    expect(sonnet200k).toMatchObject({
      tag: '100k',
      contextPercent: 50,
      tooltip: 'old — idle · 100k (50%) · Click to focus'
    })
    expect(over200k).toMatchObject({
      tag: '350k',
      contextPercent: 35,
      tooltip: 'wide — working · 350k (35%) · Click to focus'
    })
  })

  it('formats annunciator tooltips and computes non-overlapping interactive hit rects', () => {
    const [work, input, done] = annunciators([
      session('a', { status: 'working' }),
      session('b', { status: 'needs-input' })
    ])
    expect(work && annunciatorTooltip(work)).toBe('1 session working')
    expect(input && annunciatorTooltip(input)).toBe(
      '1 session waiting for input — click to jump to next'
    )
    expect(done && annunciatorTooltip(done)).toBe('No sessions done')
    expect(annunciatorTooltip({ id: 'needs-input', label: 'INPUT', count: 3 })).toBe(
      '3 sessions waiting for input — click to jump to next'
    )

    const m = hudMetrics(1000, 180)
    const slots = planTraffic(2, m, 1000).xs
    const leftHit = blipHitRect(slots[0] ?? 0, m)
    const rightHit = blipHitRect(slots[1] ?? 0, m)
    expect(leftHit.width).toBeGreaterThan(0)
    expect(leftHit.height).toBeGreaterThan(0)
    expect(leftHit.x + leftHit.width).toBeLessThan(rightHit.x)

    const a0 = annunciatorRect(0, m, 180)
    const a1 = annunciatorRect(1, m, 180)
    expect(a0.x + a0.width).toBeLessThan(a1.x)
    expect(a1.y + a1.height).toBeLessThanOrEqual(180)
  })

  it('alternates slots right and left of the center, as many as fit', () => {
    const m = hudMetrics(1000, 180)
    expect(trafficSlots(m, 1000)).toEqual([635, 365, 735, 265, 835, 165, 935, 65])
    expect(trafficSlots(hudMetrics(300, 180), 300)).toEqual([])
  })

  it('places blips nearest the center, left to right in session order', () => {
    const m = hudMetrics(1000, 180)
    expect(planTraffic(3, m, 1000)).toEqual({ xs: [365, 635, 735], hidden: 0, more: null })
    // Eight slots for ten sessions: seven blips and "+3" on the right.
    expect(planTraffic(10, m, 1000)).toEqual({
      xs: [65, 165, 265, 365, 635, 735, 835],
      hidden: 3,
      more: 935
    })
    expect(planTraffic(2, hudMetrics(300, 180), 300)).toEqual({ xs: [], hidden: 2, more: null })
  })

  it('counts panes for the lights and adds up context', () => {
    const sessions = [
      session('a', { status: 'working', tokens: 1000 }),
      session('b', { status: 'needs-input', tokens: 500 }),
      session('c', { status: 'working' })
    ]
    expect(annunciators(sessions).map((a) => a.count)).toEqual([2, 1, 0])
    expect(totalTokens(sessions)).toBe(1500)
    expect(totalTokens([session('d')])).toBeNull()
  })
})

describe('formatting', () => {
  it('shortens token counts and paths', () => {
    expect([999, 1000, 186_400, 1_250_000].map(formatTokens)).toEqual(['999', '1k', '186k', '1.3M'])
    expect(shortName('~/dev/cockpit')).toBe('cockpit')
    expect(shortName('~')).toBe('~')
    expect(shortName('/')).toBe('/')
  })
})
