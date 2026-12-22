import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  buildSshArgs,
  computeBackoffMs,
  formatControlPathOption,
  MAX_SSH_CONTROL_PATH_BYTES,
  parseRemoteTranscriptTail,
  prepareControlPath,
  REMOTE_TRANSCRIPT_MAX_BACKOFF_MS,
  REMOTE_TRANSCRIPT_TAIL_BYTES,
  remoteTailCommand,
  RemoteTranscriptReader,
  runSshCommand,
  sshControlPathCandidates,
  validRemoteTranscriptPath,
  type RemoteTranscriptInfo,
  type SshRunOptions,
  type SshRunner,
  type SshRunResult
} from './remoteTranscript'

const line = (v: unknown): string => JSON.stringify(v)
const assistant = (usage: object, extra: object = {}, model?: string): string =>
  line({
    type: 'assistant',
    isSidechain: false,
    message: { role: 'assistant', ...(model ? { model } : {}), usage },
    ...extra
  })

function okResult(stdout: string, stdoutBytes = Buffer.byteLength(stdout, 'utf8')): SshRunResult {
  return { ok: true, code: 0, stdout, stdoutBytes, stderr: '' }
}

function failResult(code = 255, stderr = 'Connection refused'): SshRunResult {
  return { ok: false, code, stdout: '', stdoutBytes: 0, stderr }
}

describe('validRemoteTranscriptPath', () => {
  it('accepts absolute .jsonl paths including spaces and special characters', () => {
    expect(validRemoteTranscriptPath('/home/nick/.claude/projects/-home-nick-app/abc.jsonl')).toBe(
      true
    )
    expect(validRemoteTranscriptPath("/Users/o'brien/my dir/$claude/s-1.jsonl")).toBe(true)
  })

  it('rejects empty, relative, non-jsonl, traversal, and control-char paths', () => {
    for (const bad of [
      '',
      'relative/s.jsonl',
      '~/.claude/s.jsonl',
      '/etc/passwd',
      '/home/nick/.claude/s.jsonl\nrm -rf /',
      '/home/nick/.claude/s.jsonl\r',
      '/home/nick/.claude/s.jsonl\0',
      '/home/nick/.claude/\x1bs.jsonl',
      '/home/nick/.claude/../etc/s.jsonl',
      '/../s.jsonl',
      `/${'a'.repeat(4096)}.jsonl`
    ]) {
      expect(validRemoteTranscriptPath(bad)).toBe(false)
    }
  })
})

describe('remoteTailCommand & buildSshArgs', () => {
  it('shell-quotes special paths safely and reads the exact file via sh + tail', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-rt-quote-'))
    try {
      const tricky = path.join(dir, "it's a $file; `id` | test.jsonl")
      fs.writeFileSync(tricky, 'hello-transcript\n')
      const cmd = remoteTailCommand(tricky, 1024)
      expect(cmd).toStartWith('tail -c 1024 -- ')
      const out = spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf8' })
      expect(out.status).toBe(0)
      expect(out.stderr).toBe('')
      expect(out.stdout).toBe('hello-transcript\n')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('builds non-interactive SSH args with BatchMode, timeouts, ControlMaster, and -- host', () => {
    const controlPath = '/tmp/ck-ssh-501/cm-0123456789abcdef'
    const args = buildSshArgs('nick@devbox', "/home/nick/my dir/it's.jsonl", {
      tailBytes: 262_144,
      controlPath
    })
    expect(args).toEqual([
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=3',
      '-o',
      'ServerAliveInterval=5',
      '-o',
      'ServerAliveCountMax=1',
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'ExitOnForwardFailure=no',
      '-o',
      'LogLevel=ERROR',
      '-o',
      'ControlMaster=auto',
      '-o',
      'ControlPersist=60',
      '-o',
      `ControlPath=${controlPath}`,
      '--',
      'nick@devbox',
      `tail -c 262144 -- '/home/nick/my dir/it'\\''s.jsonl'`
    ])
  })

  it('escapes % and quotes whitespace in ControlPath, and omits multiplexing if over limit', () => {
    expect(formatControlPathOption('/tmp/a%b/cm-1')).toBe('ControlPath=/tmp/a%%b/cm-1')
    expect(formatControlPathOption('/tmp/a b/cm-1')).toBe('ControlPath="/tmp/a b/cm-1"')
    expect(formatControlPathOption('/tmp/a % b/cm-1')).toBe('ControlPath="/tmp/a %% b/cm-1"')

    const tooLong = `/tmp/${'x'.repeat(MAX_SSH_CONTROL_PATH_BYTES)}`
    const args = buildSshArgs('devbox', '/home/u/s.jsonl', { controlPath: tooLong })
    expect(args).not.toBeNull()
    expect(args?.join(' ')).not.toContain('ControlMaster')
    expect(args?.join(' ')).not.toContain('ControlPath')
  })

  it('returns null for invalid hosts or invalid transcript paths', () => {
    expect(buildSshArgs('-oProxyCommand=evil', '/home/u/s.jsonl')).toBeNull()
    expect(buildSshArgs('bad host', '/home/u/s.jsonl')).toBeNull()
    expect(buildSshArgs('', '/home/u/s.jsonl')).toBeNull()
    expect(buildSshArgs('devbox', '/home/u/s.jsonl\nid')).toBeNull()
    expect(buildSshArgs('devbox', 'relative.jsonl')).toBeNull()
  })
})

describe('sshControlPathCandidates & prepareControlPath', () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-ctl-')))
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('keeps every candidate within macOS sun_path minus OpenSSH 17-byte suffix', () => {
    const longHome = path.join(tmp, 'a'.repeat(80))
    const candidates = sshControlPathCandidates(longHome, 'user@very-long-hostname.example.com')
    expect(candidates.length).toBeGreaterThan(0)
    for (const c of candidates) {
      expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(MAX_SSH_CONTROL_PATH_BYTES)
    }
    expect(candidates[0]).not.toStartWith(longHome)
  })

  it('creates a private 0o700 directory and skips symlinked directories', () => {
    const shortHome = fs.mkdtempSync('/tmp/ckh-')
    try {
      const prepared = prepareControlPath(shortHome, 'devbox')
      expect(prepared).not.toBeNull()
      expect(prepared).toStartWith(path.join(shortHome, 'run'))
      expect(Buffer.byteLength(prepared ?? '', 'utf8')).toBeLessThanOrEqual(
        MAX_SSH_CONTROL_PATH_BYTES
      )
      expect(fs.statSync(path.join(shortHome, 'run')).mode & 0o777).toBe(0o700)

      // Replace <home>/run with a symlink: prepareControlPath must refuse it and fall back.
      fs.rmSync(path.join(shortHome, 'run'), { recursive: true, force: true })
      const target = path.join(tmp, 'target')
      fs.mkdirSync(target, { mode: 0o700 })
      fs.symlinkSync(target, path.join(shortHome, 'run'))
      const fallback = prepareControlPath(shortHome, 'devbox', { tmpdir: '/tmp' })
      expect(fallback).not.toBeNull()
      expect(fallback).not.toStartWith(path.join(shortHome, 'run'))
    } finally {
      fs.rmSync(shortHome, { recursive: true, force: true })
    }
  })

  it('tightens an overly permissive control directory to 0o700', () => {
    const shortHome = fs.mkdtempSync('/tmp/ckp-')
    try {
      const runDir = path.join(shortHome, 'run')
      fs.mkdirSync(runDir, { mode: 0o755 })
      fs.chmodSync(runDir, 0o755)
      const prepared = prepareControlPath(shortHome, 'devbox')
      expect(prepared).toStartWith(runDir)
      expect(fs.statSync(runDir).mode & 0o777).toBe(0o700)
    } finally {
      fs.rmSync(shortHome, { recursive: true, force: true })
    }
  })
})

describe('parseRemoteTranscriptTail', () => {
  it('extracts newest ai-title/custom-title, main-thread tokens, and model while skipping sidechains and <synthetic>', () => {
    const text = [
      line({ type: 'ai-title', aiTitle: 'Generated title' }),
      assistant({ input_tokens: 100, output_tokens: 50 }, {}, 'claude-sonnet-4-5-20250929'),
      line({ type: 'custom-title', customTitle: '  Renamed session  ' }),
      assistant(
        {
          input_tokens: 10,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 3000,
          output_tokens: 40
        },
        {},
        'claude-opus-4-6'
      ),
      // Sidechain subagent usage must be ignored.
      assistant({ input_tokens: 999_999 }, { isSidechain: true }, 'claude-haiku-4-5-20251001'),
      // Synthetic error/interrupt entry with zero usage must not overwrite real tokens or model.
      assistant({ input_tokens: 0, output_tokens: 0 }, {}, '<synthetic>'),
      // Empty custom title must not wipe out earlier title.
      line({ type: 'custom-title', customTitle: '   ' })
    ].join('\n')

    expect(parseRemoteTranscriptTail(text)).toEqual({
      title: 'Renamed session',
      tokens: 3250,
      model: 'claude-opus-4-6'
    })
  })

  it('prefers newer ai-title over older custom-title and skips cut-off lines when truncated', () => {
    const full = [
      line({ type: 'custom-title', customTitle: 'Cut off first line' }),
      line({ type: 'ai-title', aiTitle: 'Surviving title' }),
      assistant({ input_tokens: 7, output_tokens: 3 })
    ].join('\n')
    expect(parseRemoteTranscriptTail(full, true)).toEqual({
      title: 'Surviving title',
      tokens: 10,
      model: null
    })
    expect(parseRemoteTranscriptTail('single-truncated-line-no-newline', true)).toEqual({
      title: null,
      tokens: null,
      model: null
    })
  })

  it('preserves a 1M model across trailing <synthetic> errors and normalizes empty model strings to null', () => {
    const withSynthetic = [
      assistant({ input_tokens: 400_000, output_tokens: 1_000 }, {}, 'claude-fable-5-2'),
      assistant({ input_tokens: 0, output_tokens: 0 }, {}, '<synthetic>')
    ].join('\n')
    expect(parseRemoteTranscriptTail(withSynthetic)).toEqual({
      title: null,
      tokens: 401_000,
      model: 'claude-fable-5-2'
    })

    const emptyModel = line({
      type: 'assistant',
      isSidechain: false,
      message: { role: 'assistant', model: '', usage: { input_tokens: 12, output_tokens: 8 } }
    })
    expect(parseRemoteTranscriptTail(emptyModel)).toEqual({
      title: null,
      tokens: 20,
      model: null
    })
  })
})

describe('computeBackoffMs', () => {
  it('doubles on consecutive failures and caps at maxBackoffMs', () => {
    expect(computeBackoffMs(0, 2000, 60_000)).toBe(0)
    expect(computeBackoffMs(1, 2000, 60_000)).toBe(2000)
    expect(computeBackoffMs(2, 2000, 60_000)).toBe(4000)
    expect(computeBackoffMs(3, 2000, 60_000)).toBe(8000)
    expect(computeBackoffMs(4, 2000, 60_000)).toBe(16_000)
    expect(computeBackoffMs(5, 2000, 60_000)).toBe(32_000)
    expect(computeBackoffMs(6, 2000, 60_000)).toBe(REMOTE_TRANSCRIPT_MAX_BACKOFF_MS)
    expect(computeBackoffMs(25, 2000, 60_000)).toBe(REMOTE_TRANSCRIPT_MAX_BACKOFF_MS)
  })
})

describe('runSshCommand', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync('/tmp/ckr-ssh-')
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /**
   * Writes an executable that stands in for `ssh`. Passing `/bin/sh -c` to
   * runSshCommand instead makes CodeQL report its real ssh arguments as
   * shell-interpreted.
   */
  function stubSsh(script: string): string {
    const file = path.join(dir, 'ssh')
    fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    return file
  }

  it('captures stdout with stdin closed immediately (never blocks on password prompts)', async () => {
    const res = await runSshCommand([], {
      command: stubSsh('cat; printf "done\\n"'),
      timeoutMs: 2000,
      maxStdoutBytes: 4096
    })
    expect(res).toMatchObject({ ok: true, code: 0, stdout: 'done\n', stdoutBytes: 5 })
  })

  it('enforces timeout with SIGTERM -> SIGKILL when the child ignores SIGTERM', async () => {
    const pidFile = path.join(dir, 'pid')
    const start = Date.now()
    const res = await runSshCommand([], {
      command: stubSsh(`trap '' TERM; printf '%s' "$$" > "${pidFile}"; exec sleep 30`),
      timeoutMs: 120,
      killGraceMs: 80,
      maxStdoutBytes: 4096
    })
    const elapsed = Date.now() - start
    expect(res.ok).toBe(false)
    expect(res.timedOut).toBe(true)
    expect(res.code).toBe(-1)
    expect(elapsed).toBeLessThan(1500)

    // Wait briefly past killGraceMs and confirm SIGKILL actually reaped the stubborn process.
    await new Promise((r) => setTimeout(r, 200))
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim())
      if (pid > 0) {
        let alive = true
        try {
          process.kill(pid, 0)
        } catch {
          alive = false
        }
        expect(alive).toBe(false)
      }
    }
  })

  it('aborts cleanly on AbortSignal and enforces maxStdoutBytes', async () => {
    const ac = new AbortController()
    const running = runSshCommand([], {
      command: stubSsh('exec sleep 10'),
      timeoutMs: 5000,
      killGraceMs: 50,
      maxStdoutBytes: 4096,
      signal: ac.signal
    })
    setTimeout(() => ac.abort(), 40)
    const aborted = await running
    expect(aborted).toMatchObject({ ok: false, aborted: true, code: -1 })

    const oversized = await runSshCommand([], {
      command: stubSsh('dd if=/dev/zero bs=1024 count=8 2>/dev/null'),
      timeoutMs: 2000,
      killGraceMs: 50,
      maxStdoutBytes: 2048
    })
    expect(oversized.ok).toBe(false)
    expect(oversized.code).toBe(-1)
  })

  it('settles cleanly after exit even if a background descendant holds stderr open', async () => {
    const start = Date.now()
    const res = await runSshCommand([], {
      command: stubSsh('printf "ok\\n"; (sleep 5 >&2) & exit 0'),
      timeoutMs: 3000,
      maxStdoutBytes: 4096
    })
    expect(res).toMatchObject({ ok: true, code: 0, stdout: 'ok\n' })
    expect(Date.now() - start).toBeLessThan(1500)
  })

  it('returns an error result without rejecting when the binary does not exist', async () => {
    const res = await runSshCommand([], {
      command: '/nonexistent-cockpit-ssh-binary',
      timeoutMs: 1000,
      maxStdoutBytes: 4096
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe(-1)
  })
})

describe('RemoteTranscriptReader', () => {
  let home: string
  let updates: [string, RemoteTranscriptInfo][]
  let calls: { args: string[]; opts: SshRunOptions }[]
  let now: number
  let reader: RemoteTranscriptReader | null

  beforeEach(() => {
    home = fs.mkdtempSync('/tmp/ckr-')
    updates = []
    calls = []
    now = 100_000
    reader = null
  })

  afterEach(() => {
    reader?.close()
    reader = null
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('fetches title, tokens, and model, passes BatchMode + ControlMaster, and handles tail truncation', async () => {
    const tailBytes = 128
    const payload = [
      line({ type: 'ai-title', aiTitle: 'Cut off title' }),
      line({ type: 'custom-title', customTitle: 'Remote refactor' }),
      assistant(
        { input_tokens: 120, cache_read_input_tokens: 800, output_tokens: 80 },
        {},
        'claude-opus-5-5'
      )
    ].join('\n')
    expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThanOrEqual(tailBytes)

    const runner: SshRunner = (args, opts) => {
      calls.push({ args, opts })
      return Promise.resolve(okResult(payload))
    }

    reader = new RemoteTranscriptReader({
      home,
      tailBytes,
      pollIntervalMs: 0,
      now: () => now,
      runner,
      onUpdate: (paneId, info) => updates.push([paneId, info])
    })

    reader.request('p1', 'devbox', '/home/nick/.claude/projects/app/s1.jsonl', true)
    await reader.whenIdle('p1')

    expect(calls).toHaveLength(1)
    expect(calls[0]?.args).toContain('BatchMode=yes')
    expect(calls[0]?.args).toContain('ControlMaster=auto')
    expect(calls[0]?.args).toContain('ControlPersist=60')
    expect(calls[0]?.args.at(-2)).toBe('devbox')
    expect(calls[0]?.args.at(-1)).toBe(
      `tail -c ${tailBytes} -- /home/nick/.claude/projects/app/s1.jsonl`
    )
    expect(updates).toEqual([
      ['p1', { title: 'Remote refactor', tokens: 1000, model: 'claude-opus-5-5' }]
    ])
  })

  it('deduplicates concurrent reads per pane and runs one follow-up when urgent arrives in-flight', async () => {
    const resolvers: ((res: SshRunResult) => void)[] = []
    const runner: SshRunner = (args, opts) => {
      calls.push({ args, opts })
      return new Promise<SshRunResult>((resolve) => {
        resolvers.push(resolve)
      })
    }

    reader = new RemoteTranscriptReader({
      home,
      pollIntervalMs: 10_000,
      now: () => now,
      runner,
      onUpdate: (paneId, info) => updates.push([paneId, info])
    })

    reader.request('p1', 'devbox', '/home/u/.claude/s.jsonl', false)
    // Non-urgent and urgent calls while in-flight must not start a second SSH process.
    reader.request('p1', 'devbox', '/home/u/.claude/s.jsonl', false)
    reader.request('p1', 'devbox', '/home/u/.claude/s.jsonl', true)
    reader.request('p1', 'devbox', '/home/u/.claude/s.jsonl', true)
    expect(calls).toHaveLength(1)
    expect(reader.isInFlight('p1')).toBe(true)

    resolvers[0]?.(
      okResult(
        [
          line({ type: 'ai-title', aiTitle: 'First' }),
          assistant({ input_tokens: 10, output_tokens: 5 })
        ].join('\n')
      )
    )
    await Promise.resolve()
    await Promise.resolve()

    // Exactly one queued urgent follow-up read starts after the first finishes.
    expect(calls).toHaveLength(2)
    resolvers[1]?.(
      okResult(
        [
          line({ type: 'ai-title', aiTitle: 'First' }),
          assistant({ input_tokens: 50, output_tokens: 25 })
        ].join('\n')
      )
    )
    await reader.whenIdle('p1')
    expect(calls).toHaveLength(2)
    expect(updates).toEqual([
      ['p1', { title: 'First', tokens: 15, model: null }],
      ['p1', { title: 'First', tokens: 75, model: null }]
    ])
  })

  it('backs off exponentially up to 60s on failures and resets after a successful read', async () => {
    let shouldFail = true
    const runner: SshRunner = (args, opts) => {
      calls.push({ args, opts })
      return Promise.resolve(
        shouldFail
          ? failResult(255, 'ssh: connect failed')
          : okResult(line({ type: 'ai-title', aiTitle: 'Recovered' }))
      )
    }

    reader = new RemoteTranscriptReader({
      home,
      pollIntervalMs: 10_000,
      initialBackoffMs: 2_000,
      maxBackoffMs: 60_000,
      now: () => now,
      runner,
      onUpdate: (paneId, info) => updates.push([paneId, info])
    })

    // Failure 1 -> backoff 2s (until 102_000).
    reader.request('p1', 'box', '/home/u/s.jsonl', true)
    await reader.whenIdle('p1')
    expect(calls).toHaveLength(1)

    // Urgent request during backoff is suppressed.
    now += 1_500
    reader.request('p1', 'box', '/home/u/s.jsonl', true)
    await reader.whenIdle('p1')
    expect(calls).toHaveLength(1)

    // Past 2s -> Failure 2 -> backoff 4s.
    now += 600
    reader.request('p1', 'box', '/home/u/s.jsonl', true)
    await reader.whenIdle('p1')
    expect(calls).toHaveLength(2)

    // Still within 4s -> suppressed.
    now += 3_999
    reader.request('p1', 'box', '/home/u/s.jsonl', true)
    expect(calls).toHaveLength(2)

    // Trigger failures 3 (8s), 4 (16s), 5 (32s), 6 (60s cap).
    for (const step of [1, 8_000, 16_000, 32_000]) {
      now += step
      reader.request('p1', 'box', '/home/u/s.jsonl', true)
      await reader.whenIdle('p1')
    }
    expect(calls).toHaveLength(6)

    // After 6th failure, backoff is capped at 60s.
    now += 59_999
    reader.request('p1', 'box', '/home/u/s.jsonl', true)
    expect(calls).toHaveLength(6)

    // Host recovers at 60s -> succeeds and clears backoff.
    shouldFail = false
    now += 1
    reader.request('p1', 'box', '/home/u/s.jsonl', true)
    await reader.whenIdle('p1')
    expect(calls).toHaveLength(7)
    expect(updates).toEqual([['p1', { title: 'Recovered', tokens: null, model: null }]])

    // Immediate subsequent urgent read runs right away (backoff was reset).
    now += 500
    reader.request('p1', 'box', '/home/u/s.jsonl', true)
    await reader.whenIdle('p1')
    expect(calls).toHaveLength(8)
  })

  it('aborts in-flight SSH and discards stale results on remove(), close(), or transcript switch', async () => {
    const signals: AbortSignal[] = []
    const resolvers: ((res: SshRunResult) => void)[] = []
    const runner: SshRunner = (args, opts) => {
      calls.push({ args, opts })
      if (opts.signal) signals.push(opts.signal)
      return new Promise<SshRunResult>((resolve) => {
        resolvers.push(resolve)
      })
    }

    reader = new RemoteTranscriptReader({
      home,
      pollIntervalMs: 0,
      now: () => now,
      runner,
      onUpdate: (paneId, info) => updates.push([paneId, info])
    })

    reader.request('p1', 'box', '/home/u/old.jsonl', true)
    expect(signals[0]?.aborted).toBe(false)

    // Switch to a fresh transcript (e.g. /clear): old read is aborted and its late result is ignored.
    reader.request('p1', 'box', '/home/u/new.jsonl', true)
    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)
    resolvers[0]?.(okResult(line({ type: 'ai-title', aiTitle: 'Stale old title' })))
    resolvers[1]?.(okResult(line({ type: 'ai-title', aiTitle: 'Fresh new title' })))
    await reader.whenIdle('p1')
    expect(updates).toEqual([['p1', { title: 'Fresh new title', tokens: null, model: null }]])

    // Remove while in-flight aborts and ignores late resolution.
    reader.request('p1', 'box', '/home/u/new.jsonl', true)
    expect(signals[2]?.aborted).toBe(false)
    reader.remove('p1')
    expect(signals[2]?.aborted).toBe(true)
    expect(reader.has('p1')).toBe(false)
    resolvers[2]?.(okResult(line({ type: 'ai-title', aiTitle: 'After remove' })))
    await Promise.resolve()
    expect(updates).toHaveLength(1)

    // Close aborts all panes and blocks subsequent requests.
    reader.request('p2', 'box', '/home/u/p2.jsonl', true)
    expect(signals[3]?.aborted).toBe(false)
    reader.close()
    expect(signals[3]?.aborted).toBe(true)
    reader.request('p3', 'box', '/home/u/p3.jsonl', true)
    expect(calls).toHaveLength(4)
  })

  it('polls periodically while active, pauses after one idle tick, and stops on remove()', async () => {
    let active = true
    const runner: SshRunner = (args, opts) => {
      calls.push({ args, opts })
      return Promise.resolve(
        okResult(
          [
            line({ type: 'ai-title', aiTitle: `Tick ${calls.length}` }),
            assistant({ input_tokens: calls.length * 10, output_tokens: 0 })
          ].join('\n')
        )
      )
    }

    reader = new RemoteTranscriptReader({
      home,
      pollIntervalMs: 30,
      tailBytes: REMOTE_TRANSCRIPT_TAIL_BYTES,
      runner,
      isActive: () => active,
      onUpdate: (paneId, info) => updates.push([paneId, info])
    })

    reader.request('p1', 'box', '/home/u/s.jsonl', true)
    await new Promise((r) => setTimeout(r, 95))
    await reader.whenIdle('p1')
    expect(calls.length).toBeGreaterThanOrEqual(2)

    // Transition to idle: allows at most one post-turn tick, then pauses.
    active = false
    await new Promise((r) => setTimeout(r, 90))
    await reader.whenIdle('p1')
    const countAfterPause = calls.length
    await new Promise((r) => setTimeout(r, 80))
    expect(calls.length).toBe(countAfterPause)

    // Remove cleans up cleanly.
    reader.remove('p1')
    expect(reader.has('p1')).toBe(false)
  })
})
