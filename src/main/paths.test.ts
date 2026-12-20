import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { abbreviateHome, agyHome, claudeHome, cockpitHome, codexHome, expandHome } from './paths'

describe('paths', () => {
  const home = os.homedir()

  it('expands and abbreviates home directory paths', () => {
    expect(expandHome('~')).toBe(home)
    expect(expandHome('~/dev/app')).toBe(path.join(home, 'dev/app'))
    expect(expandHome('/tmp/work')).toBe('/tmp/work')
    expect(expandHome('~other/dir')).toBe('~other/dir')

    expect(abbreviateHome(home)).toBe('~')
    expect(abbreviateHome(path.join(home, 'dev', 'app'))).toBe('~/dev/app')
    expect(abbreviateHome(`${home}-extra`)).toBe(`${home}-extra`)
    expect(abbreviateHome('/tmp/work')).toBe('/tmp/work')
  })

  it('resolves tool home directories with env overrides and ignores empty env values', () => {
    expect(cockpitHome({})).toBe(path.join(home, '.cockpit'))
    expect(cockpitHome({ COCKPIT_HOME: '' })).toBe(path.join(home, '.cockpit'))
    expect(cockpitHome({ COCKPIT_HOME: '/tmp/ck' })).toBe('/tmp/ck')
    expect(cockpitHome({ COCKPIT_HOME: '~/alt-cockpit' })).toBe(path.join(home, 'alt-cockpit'))

    expect(claudeHome({})).toBe(path.join(home, '.claude'))
    expect(claudeHome({ CLAUDE_CONFIG_DIR: '  ' })).toBe(path.join(home, '.claude'))
    expect(claudeHome({ CLAUDE_CONFIG_DIR: '/tmp/claude-cfg' })).toBe('/tmp/claude-cfg')
    expect(claudeHome({ CLAUDE_CONFIG_DIR: '~/.config/claude' })).toBe(
      path.join(home, '.config/claude')
    )

    expect(codexHome({})).toBe(path.join(home, '.codex'))
    expect(codexHome({ CODEX_HOME: '/tmp/codex' })).toBe('/tmp/codex')

    expect(agyHome()).toBe(path.join(home, '.gemini', 'antigravity-cli'))
  })
})
