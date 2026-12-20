import { describe, expect, it } from 'bun:test'
import type { AgentPlan } from '@shared/activity'
import { pickPlan, planKey, planStatus } from './PlanDialog'

const makePlan = (over: Partial<AgentPlan> = {}): AgentPlan => ({
  file: '/Users/me/.claude/plans/plan.md',
  text: '# Plan',
  title: 'Plan',
  status: 'proposed',
  proposed: new Date(2026, 10, 6, 14, 0, 0).getTime(),
  at: new Date(2026, 10, 6, 14, 5, 9).getTime(),
  rounds: 1,
  ...over
})

describe('planStatus', () => {
  it('formats proposed, approved, and rejected plans distinctly', () => {
    const proposed = planStatus(makePlan({ status: 'proposed', rounds: 2 }))
    expect(proposed.label).toBe('Proposed')
    expect(proposed.when).toBe('14:05:09 · 2 rounds')
    expect(proposed.title).toContain('Not approved (yet)')

    const approved = planStatus(makePlan({ status: 'approved' }))
    expect(approved.label).toBe('Approved')
    expect(approved.when).toBe('14:05:09')
    expect(approved.title).toContain('Approved ')

    const rejected = planStatus(makePlan({ status: 'rejected', rounds: 2 }))
    expect(rejected.label).toBe('Rejected')
    expect(rejected.when).toBe('14:05:09 · 2 rounds')
    expect(rejected.title).toContain('Rejected ')
    expect(rejected.title).not.toContain('Not approved (yet)')
  })
})

describe('pickPlan and planKey', () => {
  it('selects matching plan by file key or falls back to newest', () => {
    const a = makePlan({ file: '/p/a.md', status: 'rejected' })
    const b = makePlan({ file: null, status: 'approved' })
    expect(planKey(a)).toBe('/p/a.md')
    expect(planKey(b)).toBe('')
    expect(pickPlan([a, b], '')).toBe(b)
    expect(pickPlan([a, b], '/p/missing.md')).toBe(a)
  })
})
