import { afterEach, describe, expect, it } from 'bun:test'
import type { WebContents } from 'electron'
import type * as pty from 'node-pty'
import { IPC } from '@shared/ipc'
import { PtyManager, type PtyObserver } from './pty'
import { HIGH_WATER } from './ptyOutput'

interface FakeProc {
  proc: pty.IPty
  emitData: (data: string) => void
  emitExit: (exitCode: number, signal?: number) => void
  resizes: [number, number][]
  writes: string[]
  killed: number
  paused: number
  resumed: number
  throwOnPause: boolean
  throwOnResume: boolean
}

function fakeProc(pid: number, cols: number, rows: number): FakeProc {
  let dataCb: ((data: string) => void) | null = null
  let exitCb: ((e: { exitCode: number; signal?: number }) => void) | null = null
  const state: FakeProc = {
    proc: null as unknown as pty.IPty,
    emitData: (data) => dataCb?.(data),
    emitExit: (exitCode, signal) => exitCb?.({ exitCode, signal }),
    resizes: [],
    writes: [],
    killed: 0,
    paused: 0,
    resumed: 0,
    throwOnPause: false,
    throwOnResume: false
  }
  const proc = {
    pid,
    cols,
    rows,
    process: 'zsh',
    handleFlowControl: false,
    onData: (cb: (data: string) => void) => {
      dataCb = cb
      return { dispose: () => undefined }
    },
    onExit: (cb: (e: { exitCode: number; signal?: number }) => void) => {
      exitCb = cb
      return { dispose: () => undefined }
    },
    resize: (c: number, r: number) => {
      state.resizes.push([c, r])
      proc.cols = c
      proc.rows = r
    },
    clear: () => undefined,
    write: (data: string) => {
      state.writes.push(data)
    },
    kill: () => {
      state.killed++
    },
    pause: () => {
      state.paused++
      if (state.throwOnPause) throw new Error('already exited')
    },
    resume: () => {
      state.resumed++
      if (state.throwOnResume) throw new Error('already exited')
    },
    on: () => undefined
  }
  state.proc = proc
  return state
}

function fakeOwner(): { owner: WebContents; sent: [string, ...unknown[]][] } {
  const sent: [string, ...unknown[]][] = []
  const owner = {
    isDestroyed: () => false,
    send: (channel: string, ...args: unknown[]) => {
      sent.push([channel, ...args])
    }
  } as unknown as WebContents
  return { owner, sent }
}

interface Harness {
  manager: PtyManager
  events: string[]
  spawnCalls: { file: string; args: string | string[]; cols: number; rows: number }[]
  procs: FakeProc[]
}

function setup(): Harness {
  const events: string[] = []
  const spawnCalls: Harness['spawnCalls'] = []
  const procs: FakeProc[] = []
  let nextPid = 100
  const observer: PtyObserver = {
    output: (id, data) => events.push(`output:${id}:${String(data.length)}`),
    input: (id, data) => events.push(`input:${id}:${data}`),
    resized: (id) => events.push(`resized:${id}`),
    exited: (id) => events.push(`exited:${id}`),
    killed: (id) => events.push(`killed:${id}`)
  }
  const spawnPty = ((file: string, args: string | string[], opts: pty.IPtyForkOptions) => {
    const cols = opts.cols ?? 80
    const rows = opts.rows ?? 24
    spawnCalls.push({ file, args, cols, rows })
    const fp = fakeProc(nextPid++, cols, rows)
    procs.push(fp)
    return fp.proc
  }) as typeof pty.spawn
  return { manager: new PtyManager(observer, spawnPty), events, spawnCalls, procs }
}

describe('PtyManager', () => {
  const origShell = process.env.SHELL
  afterEach(() => {
    if (origShell === undefined) delete process.env.SHELL
    else process.env.SHELL = origShell
  })

  it('notifies observer.killed once when closing a previously exited pane', () => {
    const h = setup()
    const { owner, sent } = fakeOwner()
    h.manager.create(owner, { id: 'p1', cols: 80, rows: 24, cwd: '/tmp' })
    expect(h.manager.pid('p1')).toBe(100)

    // Process exits on its own; observer learns it exited, pane stays tracked for later close.
    h.procs[0]?.emitExit(0)
    expect(h.manager.pid('p1')).toBeNull()
    expect(h.events).toEqual(['exited:p1'])
    expect(sent).toEqual([[IPC.ptyExit, 'p1', { exitCode: 0, signal: undefined }]])

    // Closing the exited pane notifies observer.killed once, and repeating kill does not double-notify.
    h.manager.kill('p1')
    h.manager.kill('p1')
    expect(h.events).toEqual(['exited:p1', 'killed:p1'])
  })

  it('does not notify killed for an unknown pane or when replacing an exited pane', () => {
    const h = setup()
    const { owner } = fakeOwner()
    h.manager.kill('never-existed')
    expect(h.events).toEqual([])

    h.manager.create(owner, { id: 'p1', cols: 80, rows: 24, cwd: '/tmp' })
    h.procs[0]?.emitExit(1)
    // Restarting under the same id replaces the exited entry without firing killed.
    h.manager.create(owner, { id: 'p1', cols: 80, rows: 24, cwd: '/tmp' })
    expect(h.events).toEqual(['exited:p1'])
    expect(h.manager.pid('p1')).toBe(101)
    h.manager.kill('p1')
    expect(h.events).toEqual(['exited:p1', 'killed:p1'])
  })

  it('cleans up exited panes on killAllFor and killAll', () => {
    const h = setup()
    const w1 = fakeOwner()
    const w2 = fakeOwner()
    h.manager.create(w1.owner, { id: 'live-1', cols: 80, rows: 24, cwd: '/tmp' })
    h.manager.create(w1.owner, { id: 'exited-1', cols: 80, rows: 24, cwd: '/tmp' })
    h.manager.create(w2.owner, { id: 'exited-2', cols: 80, rows: 24, cwd: '/tmp' })
    h.procs[1]?.emitExit(0)
    h.procs[2]?.emitExit(0)

    h.manager.killAllFor(w1.owner)
    expect(h.events).toEqual([
      'exited:exited-1',
      'exited:exited-2',
      'killed:live-1',
      'killed:exited-1'
    ])

    h.manager.killAll()
    expect(h.events).toEqual([
      'exited:exited-1',
      'exited:exited-2',
      'killed:live-1',
      'killed:exited-1',
      'killed:exited-2'
    ])
  })

  it('falls back to /bin/zsh when SHELL is empty or unset', () => {
    const h = setup()
    const { owner } = fakeOwner()

    process.env.SHELL = ''
    h.manager.create(owner, { id: 'p1', cols: 80, rows: 24, cwd: '/tmp' })
    expect(h.spawnCalls[0]?.file).toBe('/bin/zsh')

    process.env.SHELL = '   '
    h.manager.create(owner, { id: 'p2', cols: 80, rows: 24, cwd: '/tmp' })
    expect(h.spawnCalls[1]?.file).toBe('/bin/zsh')

    delete process.env.SHELL
    h.manager.create(owner, { id: 'p3', cols: 80, rows: 24, cwd: '/tmp' })
    expect(h.spawnCalls[2]?.file).toBe('/bin/zsh')
  })

  it('sanitizes NaN, non-finite, and float cols/rows in create and resize', () => {
    const h = setup()
    const { owner } = fakeOwner()

    h.manager.create(owner, {
      id: 'p1',
      cols: Number.NaN,
      rows: Number.POSITIVE_INFINITY,
      cwd: '/tmp'
    })
    expect(h.spawnCalls[0]).toMatchObject({ cols: 80, rows: 24 })

    h.manager.create(owner, { id: 'p2', cols: 100.9, rows: 30.7, cwd: '/tmp' })
    expect(h.spawnCalls[1]).toMatchObject({ cols: 100, rows: 30 })

    // Invalid resizes are ignored.
    h.manager.resize('p2', Number.NaN, 24)
    h.manager.resize('p2', 80, Number.NaN)
    h.manager.resize('p2', Number.POSITIVE_INFINITY, 24)
    h.manager.resize('p2', 80, Number.NEGATIVE_INFINITY)
    h.manager.resize('p2', 1.9, 24)
    h.manager.resize('p2', 80, 0.5)
    expect(h.procs[1]?.resizes).toEqual([])
    expect(h.events).toEqual([])

    // Floats are floored to valid integer dimensions.
    h.manager.resize('p2', 120.8, 40.4)
    expect(h.procs[1]?.resizes).toEqual([[120, 40]])
    expect(h.events).toEqual(['resized:p2'])
  })

  it('catches errors from proc.pause and proc.resume under output backpressure', () => {
    const h = setup()
    const { owner } = fakeOwner()
    h.manager.create(owner, { id: 'p1', cols: 80, rows: 24, cwd: '/tmp' })
    const fp = h.procs[0]
    if (!fp) throw new Error('missing fake proc')
    fp.throwOnPause = true
    fp.throwOnResume = true

    // Flood past HIGH_WATER triggers pause(), then ack triggers resume(); neither throws.
    expect(() => fp.emitData('x'.repeat(HIGH_WATER + 10))).not.toThrow()
    expect(fp.paused).toBe(1)
    expect(() => h.manager.ack('p1', HIGH_WATER + 10)).not.toThrow()
    expect(fp.resumed).toBe(1)
  })
})
