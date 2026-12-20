import { describe, expect, it } from 'bun:test'
import { paneEnv, prependPath, spawnEnv, stripPathDir } from './ptyEnv'

describe('paneEnv', () => {
  it('drops what describes where Cockpit was launched, NODE_ENV included, and keeps the rest', () => {
    const env = paneEnv({
      NODE_ENV: 'production',
      ELECTRON_RUN_AS_NODE: '1',
      TMUX: '/tmp/tmux',
      CLAUDECODE: '1',
      COCKPIT_SESSION_ID: 'old-session',
      COCKPIT_SOCKET: '/tmp/old.sock',
      COCKPIT_CLAUDE_SETTINGS: '/tmp/old-settings.json',
      COCKPIT_TEAM_ID: 't1',
      COCKPIT_TEAM_AGENT: 'lead',
      COCKPIT_TEAM_BOARD: '/tmp/teams/t1/BOARD.md',
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'key',
      HOME: '/Users/me'
    })

    expect(env).toEqual({ PATH: '/usr/bin', ANTHROPIC_API_KEY: 'key', HOME: '/Users/me' })
  })

  it('leaves out variables that are set but undefined', () => {
    expect(paneEnv({ PATH: '/usr/bin', EMPTY: undefined })).toEqual({ PATH: '/usr/bin' })
  })
})

describe('prependPath and stripPathDir', () => {
  it('prepends directories without duplicates or empty segments', () => {
    expect(prependPath('/usr/bin:/bin:/opt/bin', ['/shim', '/agents', '/usr/bin'])).toBe(
      '/shim:/agents:/usr/bin:/bin:/opt/bin'
    )
    expect(prependPath(undefined, ['/shim', '', '/agents'])).toBe('/shim:/agents')
    expect(prependPath('/a::/b:', ['/shim'])).toBe('/shim:/a:/b')
  })

  it('strips exact matching directories from PATH', () => {
    expect(stripPathDir('/shim:/agents:/usr/bin:/shim', '/shim')).toBe('/agents:/usr/bin')
    expect(stripPathDir(undefined, '/shim')).toBe('')
  })
})

describe('spawnEnv', () => {
  it('turns on synchronized output and AGY OSC 7501 over values Cockpit inherited', () => {
    const env = spawnEnv({
      PATH: '/usr/bin',
      CLAUDE_CODE_FORCE_SYNC_OUTPUT: '0',
      AGY_CLI_OSC7501: 'off'
    })
    expect(env).toMatchObject({
      TERM_PROGRAM: 'Cockpit',
      CLAUDE_CODE_FORCE_SYNC_OUTPUT: '1',
      AGY_CLI_OSC7501: 'on'
    })
  })

  it('injects sessionId, socket, and prependPath when provided', () => {
    const env = spawnEnv(
      { PATH: '/usr/bin:/bin' },
      {},
      {
        sessionId: 'sess-1',
        socket: '/tmp/cockpit.sock',
        prependPath: ['/home/.cockpit/agents/bin', '/home/.cockpit/agents']
      }
    )
    expect(env).toMatchObject({
      COCKPIT_SESSION_ID: 'sess-1',
      COCKPIT_SOCKET: '/tmp/cockpit.sock',
      AGY_CLI_OSC7501: 'on',
      PATH: '/home/.cockpit/agents/bin:/home/.cockpit/agents:/usr/bin:/bin'
    })
  })

  it('lets the agent monitor override any of it', () => {
    const env = spawnEnv(
      { PATH: '/usr/bin' },
      {
        CLAUDE_CODE_FORCE_SYNC_OUTPUT: '0',
        AGY_CLI_OSC7501: 'off',
        COCKPIT_SESSION_ID: 'override',
        PATH: '/x'
      },
      { sessionId: 'default' }
    )
    expect(env).toMatchObject({
      CLAUDE_CODE_FORCE_SYNC_OUTPUT: '0',
      AGY_CLI_OSC7501: 'off',
      COCKPIT_SESSION_ID: 'override',
      PATH: '/x'
    })
  })
})
