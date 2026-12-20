import { describe, expect, it } from 'bun:test'
import {
  fallbackCellMetrics,
  measureCellMetrics,
  readTerminalCellMetrics,
  TERMINAL_LINE_HEIGHT
} from './metrics'

describe('readTerminalCellMetrics', () => {
  it('extracts positive css cell dimensions from xterm internals', () => {
    const fakeTerm = {
      _core: {
        _renderService: {
          dimensions: {
            css: { cell: { width: 7.8, height: 17.5 } }
          }
        }
      }
    }
    expect(readTerminalCellMetrics(fakeTerm)).toEqual({ width: 7.8, height: 17.5 })
  })

  it('returns null for hidden (0x0), missing, or non-finite metrics', () => {
    expect(readTerminalCellMetrics(null)).toBeNull()
    expect(readTerminalCellMetrics({})).toBeNull()
    expect(
      readTerminalCellMetrics({
        _core: { _renderService: { dimensions: { css: { cell: { width: 0, height: 17 } } } } }
      })
    ).toBeNull()
    expect(
      readTerminalCellMetrics({
        _core: {
          _renderService: { dimensions: { css: { cell: { width: Number.NaN, height: 17 } } } }
        }
      })
    ).toBeNull()
  })
})

describe('fallbackCellMetrics', () => {
  it('computes sensible monospace fallback dimensions and guards invalid inputs', () => {
    const m = fallbackCellMetrics(13, TERMINAL_LINE_HEIGHT)
    expect(m.width).toBeCloseTo(7.8)
    expect(m.height).toBe(Math.ceil(13 * 1.2 * TERMINAL_LINE_HEIGHT))

    const def = fallbackCellMetrics(0, -1)
    expect(def).toEqual(fallbackCellMetrics(13, TERMINAL_LINE_HEIGHT))
  })
})

describe('measureCellMetrics', () => {
  it('prefers live metrics from a mounted terminal with matching font settings', () => {
    const wrongFont = {
      options: { fontFamily: 'Other', fontSize: 13 },
      _core: { _renderService: { dimensions: { css: { cell: { width: 99, height: 99 } } } } }
    }
    const hiddenSameFont = {
      options: { fontFamily: 'Mono', fontSize: 13 },
      _core: { _renderService: { dimensions: { css: { cell: { width: 0, height: 0 } } } } }
    }
    const visibleSameFont = {
      options: { fontFamily: 'Mono', fontSize: 13 },
      _core: { _renderService: { dimensions: { css: { cell: { width: 8.2, height: 18 } } } } }
    }
    expect(
      measureCellMetrics('Mono', 13, 1.1, [wrongFont, hiddenSameFont, visibleSameFont])
    ).toEqual({ width: 8.2, height: 18 })
  })

  it('falls back to font metrics when no mounted terminal matches', () => {
    expect(measureCellMetrics('Mono', 14, 1.1, [])).toEqual(fallbackCellMetrics(14, 1.1))
  })
})
