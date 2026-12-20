import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { CLAUDE_HOOK_EVENTS } from './events'
import {
  CLAUDE_SHIM_SCRIPT,
  claudeSettings,
  HOOK_SCRIPT,
  installAgentFiles,
  RUN_SCRIPT,
  TEAM_SCRIPT,
  type AgentFiles
} from './files'

let home: string
let files: AgentFiles
let fakeBin: string
let logFile: string

/** Runs the shim either directly (non-TTY) or inside a real PTY via /usr/bin/script. */
function runShim(
  args: string[],
  opts: { tty: boolean; env?: Record<string, string | undefined>; pathOverride?: string }
): { status: number | null; stderr: string; recorded: { path: string; args: string[] } | null } {
  if (fs.existsSync(logFile)) fs.rmSync(logFile)
  const env: Record<string, string> = {
    PATH: opts.pathOverride ?? `${files.binDir}:${fakeBin}:/usr/bin:/bin`,
    COCKPIT_CLAUDE_SETTINGS: files.claudeSettings,
    COCKPIT_SOCKET: '/tmp/cockpit-test.sock',
    COCKPIT_SESSION_ID: 'sess-1',
    FAKE_CLAUDE_LOG: logFile
  }
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === undefined) Reflect.deleteProperty(env, k)
    else env[k] = v
  }
  const res = opts.tty
    ? spawnSync('/usr/bin/script', ['-q', '/dev/null', files.claudeShim, ...args], {
        env,
        encoding: 'utf8'
      })
    : spawnSync(files.claudeShim, args, { env, encoding: 'utf8' })

  let recorded: { path: string; args: string[] } | null = null
  if (fs.existsSync(logFile)) {
    const lines = fs.readFileSync(logFile, 'utf8').split('\n')
    const recordedPath = lines[0] ?? ''
    const recordedArgs = lines.slice(1).filter((_, i, a) => i < a.length - 1)
    recorded = { path: recordedPath, args: recordedArgs }
  }
  return { status: res.status, stderr: res.stderr, recorded }
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-files-'))
  files = installAgentFiles(home)
  fakeBin = path.join(home, 'real-bin')
  fs.mkdirSync(fakeBin, { recursive: true })
  logFile = path.join(home, 'invoked.log')
  // Fake real `claude` that logs its inherited PATH on line 1, then each arg on its own line.
  const fakeClaude = path.join(fakeBin, 'claude')
  fs.writeFileSync(
    fakeClaude,
    [
      '#!/bin/sh',
      '{',
      '  printf "%s\\n" "$PATH"',
      '  for a in "$@"; do printf "%s\\n" "$a"; done',
      '} > "$FAKE_CLAUDE_LOG"',
      ''
    ].join('\n'),
    { mode: 0o755 }
  )
})

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
})

describe('installAgentFiles', () => {
  it('installs executable hook, run, team, and claude shim plus settings covering all hook events', () => {
    expect(fs.statSync(files.hook).mode & 0o777).toBe(0o755)
    expect(fs.statSync(files.run).mode & 0o777).toBe(0o755)
    expect(fs.statSync(files.team).mode & 0o777).toBe(0o755)
    expect(fs.statSync(files.claudeShim).mode & 0o777).toBe(0o755)
    expect(fs.statSync(files.claudeSettings).mode & 0o777).toBe(0o644)
    expect(path.dirname(files.claudeShim)).toBe(files.binDir)

    const parsed = JSON.parse(fs.readFileSync(files.claudeSettings, 'utf8')) as {
      hooks: Record<string, unknown>
    }
    expect(Object.keys(parsed.hooks)).toEqual([...CLAUDE_HOOK_EVENTS])
    expect(claudeSettings(files.hook)).toEqual(parsed)
  })

  it('is idempotent and keeps modes intact when files are unchanged', () => {
    const again = installAgentFiles(home)
    expect(again).toEqual(files)
    expect(fs.readFileSync(files.claudeShim, 'utf8')).toBe(CLAUDE_SHIM_SCRIPT)
    expect(fs.readFileSync(files.hook, 'utf8')).toBe(HOOK_SCRIPT)
    expect(fs.readFileSync(files.run, 'utf8')).toBe(RUN_SCRIPT)
    expect(fs.readFileSync(files.team, 'utf8')).toBe(TEAM_SCRIPT)
  })
})

describe('claude shim', () => {
  it('injects --settings for interactive TTY invocations and strips its own dir from PATH', () => {
    const res = runShim(['--model', 'opus'], { tty: true })
    expect(res.status).toBe(0)
    expect(res.recorded?.args).toEqual(['--settings', files.claudeSettings, '--model', 'opus'])
    const pathEntries = (res.recorded?.path ?? '').split(':')
    expect(pathEntries).not.toContain(files.binDir)
    expect(pathEntries).not.toContain(fs.realpathSync(files.binDir))
    expect(pathEntries).toContain(fakeBin)
  })

  it('handles paths containing spaces and avoids recursion even via symlinked binDir', () => {
    const spacedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ck files space '))
    try {
      const spaced = installAgentFiles(spacedHome)
      const linkBin = path.join(spacedHome, 'bin-link')
      fs.symlinkSync(spaced.binDir, linkBin)
      const outLog = path.join(spacedHome, 'out.log')
      const res = spawnSync('/usr/bin/script', ['-q', '/dev/null', path.join(linkBin, 'claude')], {
        env: {
          PATH: `${linkBin}:${spaced.binDir}:${fakeBin}:/usr/bin:/bin`,
          COCKPIT_CLAUDE_SETTINGS: spaced.claudeSettings,
          COCKPIT_SOCKET: '/tmp/cockpit-test.sock',
          COCKPIT_SESSION_ID: 'sess-space',
          FAKE_CLAUDE_LOG: outLog
        },
        encoding: 'utf8'
      })
      expect(res.status).toBe(0)
      const lines = fs.readFileSync(outLog, 'utf8').split('\n')
      expect(lines[0]?.split(':')).not.toContain(linkBin)
      expect(lines[0]?.split(':')).not.toContain(spaced.binDir)
      expect(lines.slice(1, -1)).toEqual(['--settings', spaced.claudeSettings])
    } finally {
      fs.rmSync(spacedHome, { recursive: true, force: true })
    }
  })

  it('exits 127 without infinite recursion when no real claude exists on PATH', () => {
    const res = runShim([], { tty: false, pathOverride: `${files.binDir}:/usr/bin:/bin` })
    expect(res.status).toBe(127)
    expect(res.stderr).toContain('claude: command not found')
    expect(res.recorded).toBeNull()
  })

  it('passes through untouched when stdin/stdout is not a TTY', () => {
    const res = runShim(['--model', 'opus'], { tty: false })
    expect(res.status).toBe(0)
    expect(res.recorded?.args).toEqual(['--model', 'opus'])
  })

  it('passes through untouched when Cockpit env vars or settings file are missing', () => {
    expect(
      runShim(['hi'], { tty: true, env: { COCKPIT_CLAUDE_SETTINGS: undefined } }).recorded?.args
    ).toEqual(['hi'])
    expect(
      runShim(['hi'], { tty: true, env: { COCKPIT_CLAUDE_SETTINGS: '/no/such/file.json' } })
        .recorded?.args
    ).toEqual(['hi'])
    expect(
      runShim(['hi'], { tty: true, env: { COCKPIT_SOCKET: undefined } }).recorded?.args
    ).toEqual(['hi'])
    expect(
      runShim(['hi'], { tty: true, env: { COCKPIT_SESSION_ID: undefined } }).recorded?.args
    ).toEqual(['hi'])
  })

  it('passes through untouched for non-interactive, meta, and explicit-settings flags', () => {
    const cases = [
      ['-p', 'hello'],
      ['--model', 'opus', '--print', 'hello'],
      ['-h'],
      ['--help'],
      ['-v'],
      ['--version'],
      ['--settings', '/tmp/custom.json'],
      ['--model', 'opus', '--settings=/tmp/custom.json']
    ]
    for (const args of cases) {
      const res = runShim(args, { tty: true })
      expect(res.status, args.join(' ')).toBe(0)
      expect(res.recorded?.args, args.join(' ')).toEqual(args)
    }
  })

  it('passes through untouched for Claude subcommands', () => {
    for (const sub of [
      'mcp',
      'doctor',
      'config',
      'update',
      'install',
      'setup-token',
      'auth',
      'plugin'
    ]) {
      const res = runShim([sub, 'list'], { tty: true })
      expect(res.status, sub).toBe(0)
      expect(res.recorded?.args, sub).toEqual([sub, 'list'])
    }
  })

  it('still injects --settings when a prompt after -- contains flag-like words', () => {
    const res = runShim(['--', '--help', 'update'], { tty: true })
    expect(res.status).toBe(0)
    expect(res.recorded?.args).toEqual([
      '--settings',
      files.claudeSettings,
      '--',
      '--help',
      'update'
    ])
  })

  it('passes shellcheck cleanly for all generated shell scripts', () => {
    const inPath = spawnSync('shellcheck', ['--version'], { encoding: 'utf8' }).status === 0
    const sc = inPath ? 'shellcheck' : '/opt/homebrew/bin/shellcheck'
    for (const script of [files.hook, files.run, files.team, files.claudeShim]) {
      expect(() => execFileSync(sc, [script], { encoding: 'utf8' }), script).not.toThrow()
    }
  })
})
