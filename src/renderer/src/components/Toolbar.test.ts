import { describe, expect, it } from 'bun:test'
import { toolbarTier } from './Toolbar'

describe('toolbarTier', () => {
  it('collapses controls progressively as toolbar width narrows', () => {
    expect(toolbarTier(1600)).toBe('full')
    expect(toolbarTier(1420)).toBe('full')
    expect(toolbarTier(1280)).toBe('medium')
    expect(toolbarTier(960)).toBe('medium')
    expect(toolbarTier(800)).toBe('compact')
    expect(toolbarTier(660)).toBe('compact')
    expect(toolbarTier(500)).toBe('narrow')
  })
})
