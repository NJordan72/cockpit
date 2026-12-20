import { describe, expect, it } from 'bun:test'
import { formatLinkTooltip } from './pathLinks'

describe('formatLinkTooltip', () => {
  it('formats web URLs with a browser hint', () => {
    expect(formatLinkTooltip('url', 'https://github.com/NJordan72/cockpit')).toEqual({
      target: 'https://github.com/NJordan72/cockpit',
      hint: 'Click to open in browser'
    })
  })

  it('formats file paths with an open hint', () => {
    expect(formatLinkTooltip('file', 'src/renderer/src/App.tsx')).toEqual({
      target: 'src/renderer/src/App.tsx',
      hint: 'Click to open'
    })
  })

  it('formats OSC 8 http(s) and file:// hyperlinks and rejects unsupported schemes', () => {
    expect(formatLinkTooltip('hyperlink', 'https://example.com/a')).toEqual({
      target: 'https://example.com/a',
      hint: 'Click to open in browser'
    })
    expect(formatLinkTooltip('hyperlink', 'file:///Users/me/my%20file.md')).toEqual({
      target: '/Users/me/my file.md',
      hint: 'Click to open'
    })
    expect(formatLinkTooltip('hyperlink', 'javascript:alert(1)')).toBeNull()
    expect(formatLinkTooltip('hyperlink', 'not-a-url')).toBeNull()
    expect(formatLinkTooltip('url', '   ')).toBeNull()
  })

  it('truncates long targets cleanly', () => {
    const long = `https://example.com/${'a'.repeat(120)}`
    const tip = formatLinkTooltip('url', long)
    expect(tip?.target.length).toBe(80)
    expect(tip?.target.endsWith('…')).toBe(true)
  })
})
