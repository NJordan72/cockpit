import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CLAUDE_HOOK_EVENTS } from './events'
import { agentLaunch, shQuote } from './launch'
import {
  copyCommand,
  inlineHookCommand,
  listSshHosts,
  machineName,
  parseSshConfig,
  remoteClaudeSettings,
  remoteCommand,
  remoteDir,
  remoteSocketPath,
  remoteTarget
} from './remote'

/**
 * Runs a remote command the way it would run for real, with ssh swapped for
 * a function that hands its last argument to the "remote" user's shell,
 * as sshd does. Returns what the command printed.
 */
function runLocally(command: string): string {
  const fakeSsh = 'ssh() { for a; do last=$a; done; "$SHELL" -c "$last"; }'
  const out = spawnSync('/bin/sh', ['-c', `${fakeSsh}\n${command}`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: os.homedir(), SHELL: '/bin/sh' }
  })
  expect(out.stderr).toBe('')
  return out.stdout
}

describe('remoteCommand', () => {
  it('forwards the event socket for Claude and passes the session through', () => {
    const cmd = remoteCommand({
      host: 'me@box',
      dir: '~/dev',
      command: 'claude --settings x',
      env: { COCKPIT_SESSION_ID: 't1', COCKPIT_SOCKET: '/tmp/cockpit-t1.sock' },
      forward: { local: '/Users/me/.cockpit/run/cockpit-9.sock', remote: '/tmp/cockpit-t1.sock' }
    })
    expect(cmd).toStartWith(
      'ssh -t -o ExitOnForwardFailure=no -R /tmp/cockpit-t1.sock:/Users/me/.cockpit/run/cockpit-9.sock -- me@box '
    )
  })

  it('needs no forward for an agent that reports through the terminal', () => {
    const cmd = remoteCommand({
      host: 'box',
      dir: '~',
      command: 'agy',
      env: { AGY_CLI_OSC7501: 'on' },
      forward: null
    })
    expect(cmd).toStartWith('ssh -t -- box ')
    expect(cmd).not.toContain('-R')
  })

  it('survives every shell on the way, with the directory, env, and settings intact', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit remote '))
    const sock = path.join(dir, "it's.sock")
    fs.writeFileSync(sock, '')
    const settings = remoteClaudeSettings()
    const cmd = remoteCommand({
      host: 'box',
      dir,
      command: `pwd; printf '%s\\n' "$COCKPIT_SESSION_ID" ${shQuote(settings)}`,
      env: { COCKPIT_SESSION_ID: "tok 'quoted'" },
      forward: { local: '/x.sock', remote: sock }
    })
    const lines = runLocally(cmd).split('\n')
    expect(fs.realpathSync(lines[0] ?? '')).toBe(fs.realpathSync(dir))
    expect(lines[1]).toBe("tok 'quoted'")
    expect(lines[2]).toBe(settings)
    // The forwarded socket is cleaned up once the agent exits.
    expect(fs.existsSync(sock)).toBe(false)
    fs.rmSync(dir, { recursive: true })
  })

  it('starts a login shell when the preset has no command', () => {
    const cmd = remoteCommand({ host: 'box', dir: '~', command: undefined, env: {}, forward: null })
    expect(runLocally(cmd.replace('exec "$SHELL" -l', 'echo login'))).toBe('login\n')
  })

  it('falls back to /bin/sh when SHELL is unset or empty on the remote host', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-remote-shell-'))
    const cmd = remoteCommand({
      host: 'box',
      dir: home,
      command: 'printf "%s\\n" "$SHELL"',
      env: {},
      forward: null
    })
    expect(cmd).toContain('"${SHELL:-/bin/sh}"')
    const fakeSsh = 'ssh() { for a; do last=$a; done; SHELL="" /bin/sh -c "$last"; }'
    const out = spawnSync('/bin/sh', ['-c', `${fakeSsh}\n${cmd}`], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, SHELL: '' }
    })
    expect(out.status).toBe(0)
    expect(out.stderr).toBe('')
    expect(out.stdout).toBe('/bin/sh\n')
    fs.rmSync(home, { recursive: true })
  })

  it('carries the flags agentLaunch adds for a remote Claude', () => {
    const launch = agentLaunch('claude', { claudeSettings: remoteClaudeSettings() })
    const printed = runLocally(
      remoteCommand({
        host: 'box',
        dir: '~',
        command: launch.command?.replace(/^claude/, `printf '%s\\n'`),
        env: {},
        forward: null
      })
    )
    expect(printed.split('\n').slice(0, 2)).toEqual(['--settings', remoteClaudeSettings()])
  })
})

describe('remoteDir', () => {
  it('leaves a leading ~ for the remote shell and quotes the rest', () => {
    expect(remoteDir('~')).toBe('~')
    expect(remoteDir('~/')).toBe('~')
    expect(remoteDir('~/my dir')).toBe(`~/'my dir'`)
    expect(remoteDir('/srv/app')).toBe('/srv/app')
    // Another user's home isn't expanded.
    expect(remoteDir('~bob')).toBe(`'~bob'`)
  })
})

describe('remoteTarget', () => {
  const here = { home: '/Users/me', machine: 'Mac.local' }
  const at = (cwd: string | undefined) => remoteTarget('me@box', cwd, '~/src', here)

  it("copies a local directory into this machine's folder in ~/.cockpit/remote on the host", () => {
    const copy = { dir: '~/.cockpit/remote/Mac/dev/app', copyFrom: '/Users/me/dev/app' }
    expect(at('~/dev/app')).toEqual(copy)
    expect(at('/Users/me/dev/app/')).toEqual(copy)
    // Outside home, apart from a home directory with the same path.
    expect(at('/srv/app')).toEqual({
      dir: '~/.cockpit/remote/Mac/root/srv/app',
      copyFrom: '/srv/app'
    })
  })

  it('names this machine with one safe path segment', () => {
    expect(machineName('Nicks-MacBook-Pro.local')).toBe('Nicks-MacBook-Pro')
    expect(machineName("it's mine")).toBe('it-s-mine')
    expect(machineName('../up')).toBe('local')
    expect(machineName('')).toBe('local')
  })

  it('reopens the directory a remote pane reported without copying', () => {
    expect(at('me@box:~/.cockpit/remote/Mac/dev/app')).toEqual({
      dir: '~/.cockpit/remote/Mac/dev/app',
      copyFrom: null
    })
    expect(at('me@box:~')).toEqual({ dir: '~', copyFrom: null })
  })

  it("opens the preset's directory for home, /, and anything else", () => {
    for (const cwd of [undefined, '', '~', '/Users/me', '/Users/me/', '/', 'dev/app', 'me@box:']) {
      expect(at(cwd)).toEqual({ dir: '~/src', copyFrom: null })
    }
    // Another host's directory is not this one's.
    expect(remoteTarget('box', 'other:~/x', '~', here)).toEqual({ dir: '~', copyFrom: null })
  })
})

describe('copyCommand', () => {
  it('hands rsync quoted remote paths and legacy-arg env vars for openrsync and rsync 3', () => {
    // A stand-in rsync that prints its env flags and arguments.
    const fake = `rsync() { printf 'OLD=%s PROTECT=%s\\n' "$RSYNC_OLD_ARGS" "$RSYNC_PROTECT_ARGS"; printf '%s\\n' "$@"; }\n`
    const out = spawnSync(
      '/bin/sh',
      ['-c', fake + copyCommand('me@box', "/Users/me/it's here", "~/it's here")],
      {
        encoding: 'utf8'
      }
    )
    const lines = out.stdout.split('\n')
    expect(lines.slice(0, 5)).toEqual([
      "Copying /Users/me/it's here to me@box:~/it's here",
      'OLD=1 PROTECT=0',
      '-a',
      '-u',
      '--filter=:- .gitignore'
    ])
    // --rsync-path holds no single or double quotes so openrsync won't strip them.
    const rsyncPath = lines[5] ?? ''
    expect(rsyncPath).toStartWith('--rsync-path=')
    expect(rsyncPath).not.toContain("'")
    expect(rsyncPath).not.toContain('"')
    expect(lines.slice(6)).toEqual(["/Users/me/it's here/", `me@box:'it'\\''s here/'`, ''])
  })

  it('keeps plain remote paths unquoted and readable', () => {
    const fake = `rsync() { printf '%s\\n' "$@"; }\n`
    const out = spawnSync(
      '/bin/sh',
      ['-c', fake + copyCommand('me@box', '/Users/me/dev/app', '~/.cockpit/remote/Mac/dev/app')],
      { encoding: 'utf8' }
    )
    expect(out.stdout.split('\n')).toEqual([
      'Copying /Users/me/dev/app to me@box:~/.cockpit/remote/Mac/dev/app',
      '-a',
      '-u',
      '--filter=:- .gitignore',
      '--rsync-path=mkdir -p .cockpit/remote/Mac/dev/app && rsync',
      '/Users/me/dev/app/',
      'me@box:.cockpit/remote/Mac/dev/app/',
      ''
    ])
  })

  it('makes the remote directory and its parents before rsync runs there', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-copy-'))
    const fake = `rsync() { printf '%s\\n' "$@"; }\n`
    const args = spawnSync('/bin/sh', ['-c', fake + copyCommand('box', '/x', "~/a b/it's")], {
      encoding: 'utf8'
    }).stdout.split('\n')
    const rsyncPath = args.find((a) => a.startsWith('--rsync-path='))?.slice('--rsync-path='.length)
    expect(rsyncPath).toEndWith(' && rsync')
    // The remote shell runs it from the home folder, with rsync after it.
    const remote = spawnSync('/bin/sh', ['-c', `${rsyncPath ?? 'false'} --version`], {
      cwd: home,
      env: { PATH: `${home}:/usr/bin:/bin` }
    })
    expect(remote.status).toBe(0)
    expect(fs.statSync(path.join(home, 'a b', "it's")).isDirectory()).toBe(true)
    fs.rmSync(home, { recursive: true })
  })

  it('copies paths with spaces, quotes, and metacharacters using real rsync', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-rsync-e2e-'))
    const src = path.join(tmp, 'src dir')
    const remoteHome = path.join(tmp, 'remote-home')
    const fakeSsh = path.join(tmp, 'fake-ssh')
    fs.mkdirSync(path.join(src, 'sub dir'), { recursive: true })
    fs.mkdirSync(remoteHome, { recursive: true })
    fs.writeFileSync(path.join(src, 'hello.txt'), 'world')
    fs.writeFileSync(path.join(src, 'sub dir', 'nested.txt'), 'ok')
    fs.writeFileSync(path.join(src, 'ignored.log'), 'skip')
    fs.writeFileSync(path.join(src, '.gitignore'), '*.log\n')
    fs.writeFileSync(
      fakeSsh,
      `#!/bin/sh\nshift\ncd ${shQuote(remoteHome)}\nexec /bin/sh -c "$*"\n`,
      { mode: 0o755 }
    )
    const dir = "~/My Projects/it's 100% $here [a]"
    const cmd = copyCommand('box', src, dir)
    const out = spawnSync('/bin/sh', ['-c', cmd], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: tmp, RSYNC_RSH: fakeSsh }
    })
    expect(out.status).toBe(0)
    expect(out.stderr).toBe('')
    const dest = path.join(remoteHome, "My Projects/it's 100% $here [a]")
    expect(fs.readFileSync(path.join(dest, 'hello.txt'), 'utf8')).toBe('world')
    expect(fs.readFileSync(path.join(dest, 'sub dir', 'nested.txt'), 'utf8')).toBe('ok')
    expect(fs.existsSync(path.join(dest, 'ignored.log'))).toBe(false)
    fs.rmSync(tmp, { recursive: true })
  })
})

describe('remote Claude settings', () => {
  it('registers an inline hook for every event', () => {
    const parsed = JSON.parse(remoteClaudeSettings()) as {
      hooks: Record<string, [{ hooks: [{ command: string }] }]>
    }
    expect(Object.keys(parsed.hooks)).toEqual([...CLAUDE_HOOK_EVENTS])
    expect(parsed.hooks.Stop?.[0].hooks[0].command).toBe(inlineHookCommand('Stop'))
  })

  it('posts the payload to the socket, prints nothing, and exits 0', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-hook-'))
    // A stand-in curl that records how it was called.
    fs.writeFileSync(
      path.join(dir, 'curl'),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\nexit 7\n`,
      {
        mode: 0o755
      }
    )
    const run = (env: Record<string, string>) =>
      spawnSync('/bin/sh', ['-c', inlineHookCommand('Stop')], {
        input: '{}',
        encoding: 'utf8',
        env: { PATH: `${dir}:/usr/bin:/bin`, ...env }
      })
    const quiet = run({})
    expect([quiet.status, quiet.stdout, fs.existsSync(path.join(dir, 'args'))]).toEqual([
      0,
      '',
      false
    ])
    const sent = run({ COCKPIT_SOCKET: '/tmp/s.sock', COCKPIT_SESSION_ID: 'tok' })
    expect([sent.status, sent.stdout]).toEqual([0, ''])
    const args = fs.readFileSync(path.join(dir, 'args'), 'utf8').split('\n')
    expect(args).toContain('/tmp/s.sock')
    expect(args).toContain('X-Cockpit-Session: tok')
    expect(args).toContain('http://cockpit/v1/events/claude/Stop')
    fs.rmSync(dir, { recursive: true })
  })

  it('gives each pane its own short socket path', () => {
    const p = remoteSocketPath('0b6f2a54-5d0e-4a8c-9d3e-2f1a7c6b5e4d')
    expect(p).toBe('/tmp/cockpit-0b6f2a54-5d0e-4a8c-9d3e-2f1a7c6b5e4d.sock')
    expect(Buffer.byteLength(p)).toBeLessThan(104)
  })
})

describe('parseSshConfig', () => {
  it('extracts concrete Host aliases, HostName, User, and Port while filtering wildcards and Match blocks', () => {
    const config = `
      # Leading comment
      Host devbox
        HostName 10.0.1.5
        User nick
        Port 2222

      HOST web-1 web-2 *.staging node-? !web-bad -flag
        hostname=192.168.1.20
        user = "deploy"
        port = 22

      Match host prod-*
        User match-user
        HostName should-not-leak.example.com

      Host *
        ServerAliveInterval 60
        User wildcard-user

      Host devbox
        HostName 10.9.9.9
        User overwritten-ignored

      Host bare-box
    `
    expect(parseSshConfig(config)).toEqual([
      { alias: 'devbox', hostName: '10.0.1.5', user: 'nick', port: 2222 },
      { alias: 'web-1', hostName: '192.168.1.20', user: 'deploy', port: 22 },
      { alias: 'web-2', hostName: '192.168.1.20', user: 'deploy', port: 22 },
      { alias: 'bare-box' }
    ])
  })

  it('deduplicates repeated Host blocks using first-value-wins and fills missing fields', () => {
    const config = `
      Host gpu
        HostName gpu.internal

      Host gpu
        HostName ignored.internal
        User ml
        Port 99999
    `
    expect(parseSshConfig(config)).toEqual([{ alias: 'gpu', hostName: 'gpu.internal', user: 'ml' }])
  })
})

describe('listSshHosts', () => {
  it('resolves Include globs in lexical order and protects against direct, mutual, and symlink cycles', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-ssh-'))
    try {
      const sshDir = path.join(tmp, '.ssh')
      const confD = path.join(sshDir, 'config.d')
      const nested = path.join(sshDir, 'nested')
      fs.mkdirSync(confD, { recursive: true })
      fs.mkdirSync(nested, { recursive: true })

      // Main config includes a glob, a missing path, a directory, and itself (self-cycle).
      fs.writeFileSync(
        path.join(sshDir, 'config'),
        [
          'Include config.d/*.conf missing.conf config.d',
          'Include config',
          'Host main-box',
          '  HostName 10.0.0.1',
          '  User alice',
          'Host box-a',
          '  User should-not-override'
        ].join('\n')
      )
      fs.writeFileSync(
        path.join(confD, '01-first.conf'),
        [
          'Host box-a',
          '  HostName a.example.com',
          '  User first',
          'Include nested/cycle-a.conf'
        ].join('\n')
      )
      fs.writeFileSync(
        path.join(confD, '02-second.conf'),
        ['Host box-b *.ignored', '  HostName b.example.com'].join('\n')
      )
      // Mutual include cycle: cycle-a -> cycle-b -> cycle-a + symlink back to config.
      fs.writeFileSync(
        path.join(nested, 'cycle-a.conf'),
        ['Host cycle-1', '  User c1', 'Include nested/cycle-b.conf'].join('\n')
      )
      fs.writeFileSync(
        path.join(nested, 'cycle-b.conf'),
        ['Host cycle-2', '  User c2', 'Include nested/cycle-a.conf nested/link-config'].join('\n')
      )
      fs.symlinkSync(path.join(sshDir, 'config'), path.join(nested, 'link-config'))

      expect(await listSshHosts(sshDir)).toEqual([
        { alias: 'box-a', hostName: 'a.example.com', user: 'first' },
        { alias: 'cycle-1', user: 'c1' },
        { alias: 'cycle-2', user: 'c2' },
        { alias: 'box-b', hostName: 'b.example.com' },
        { alias: 'main-box', hostName: '10.0.0.1', user: 'alice' }
      ])
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('returns an empty list when the ssh config directory or file does not exist', async () => {
    const missing = path.join(os.tmpdir(), `cockpit-no-ssh-${String(Date.now())}`)
    expect(await listSshHosts(missing)).toEqual([])
  })
})
