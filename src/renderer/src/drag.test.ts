import { describe, expect, it } from 'bun:test'
import { edgeScrollVelocity } from './drag'

describe('edgeScrollVelocity', () => {
  it('returns 0 inside the middle safe zone', () => {
    expect(edgeScrollVelocity(250, 0, 500, 48, 520)).toBe(0)
    expect(edgeScrollVelocity(48, 0, 500, 48, 520)).toBe(0)
    expect(edgeScrollVelocity(452, 0, 500, 48, 520)).toBe(0)
  })

  it('scrolls left (negative) near or past the left edge with smooth quadratic ramp', () => {
    const gentle = edgeScrollVelocity(36, 0, 500, 48, 400)
    const halfway = edgeScrollVelocity(24, 0, 500, 48, 400)
    const edge = edgeScrollVelocity(0, 0, 500, 48, 400)
    const past = edgeScrollVelocity(-30, 0, 500, 48, 400)
    expect(gentle).toBeLessThan(0)
    expect(halfway).toBeLessThan(gentle)
    expect(edge).toBe(-400)
    expect(past).toBe(-400)
  })

  it('scrolls right (positive) near or past the right edge with smooth quadratic ramp', () => {
    const gentle = edgeScrollVelocity(464, 0, 500, 48, 400)
    const halfway = edgeScrollVelocity(476, 0, 500, 48, 400)
    const edge = edgeScrollVelocity(500, 0, 500, 48, 400)
    const past = edgeScrollVelocity(550, 0, 500, 48, 400)
    expect(gentle).toBeGreaterThan(0)
    expect(halfway).toBeGreaterThan(gentle)
    expect(edge).toBe(400)
    expect(past).toBe(400)
  })

  it('clamps the edge zone on narrow containers so left and right never overlap', () => {
    expect(edgeScrollVelocity(45, 0, 90, 48, 400)).toBe(0)
    expect(edgeScrollVelocity(15, 0, 90, 48, 400)).toBeLessThan(0)
    expect(edgeScrollVelocity(75, 0, 90, 48, 400)).toBeGreaterThan(0)
  })

  it('returns 0 for empty or invalid bounds', () => {
    expect(edgeScrollVelocity(10, 100, 100)).toBe(0)
    expect(edgeScrollVelocity(10, 200, 100)).toBe(0)
    expect(edgeScrollVelocity(10, 0, 500, 0)).toBe(0)
  })
})
