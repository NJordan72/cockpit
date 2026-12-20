import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { PrDetail } from '@shared/prs'
import type { RunDraft, RunView } from '@shared/runs'
import type { NewTask, NewTaskResult, TaskInfo, TaskPr } from '@shared/tasks'
import type { SessionStatus } from '@shared/widgets'
import { gitIsClean, gitRebaseInProgress } from './git'
import { formatRuns, runRequests, RunStore, type RunStoreOptions } from './runs'
import { defaultBranch, mainCheckout, TaskStore } from './tasks'

let tmp: string
let tasks: TaskInfo[]
let created: NewTask[]
let opened: { path: string; presetId: string; prompt: string }[]
let drafts: RunDraft[]
let notes: string[]
let agents: Record<string, SessionStatus>
let createDelay: Promise<void> | null

const task = (req: NewTask): TaskInfo => ({
  path: `~/w/${req.branch}`,
  repo: req.repo,
  branch: req.branch,
  head: 'h',
  changed: 0,
  unpushed: 0,
  pr: null,
  prError: null,
  inPr: false,
  createdAt: 0
})

const pr = (state: TaskPr['state'], extra: Partial<TaskPr> = {}): TaskPr => ({
  number: 1,
  title: 't',
  url: 'https://github.com/o/r/pull/1',
  state,
  draft: false,
  checks: null,
  review: null,
  head: 'h',
  base: 'main',
  ...extra
})

/** Gives the branch's task a pull request, as TaskStore would after asking gh. */
const setPr = (branch: string, p: TaskPr | null): void => {
  tasks = tasks.map((t) => (t.branch === branch ? { ...t, pr: p } : t))
}

const store = (extra: Partial<RunStoreOptions> = {}): RunStore =>
  new RunStore({
    dir: path.join(tmp, 'runs'),
    tasks: () => tasks,
    scanned: () => true,
    create: async (req): Promise<NewTaskResult> => {
      created.push(req)
      if (createDelay) await createDelay
      const have = tasks.find((t) => t.branch === req.branch)
      if (have) return { ok: true, path: have.path, existing: true }
      const t = task(req)
      tasks.push(t)
      return { ok: true, path: t.path, existing: false }
    },
    mainCheckout: (dir) => Promise.resolve({ ok: true, path: dir }),
    defaultBranch: () => Promise.resolve('main'),
    agentIn: (p) => agents[p] ?? null,
    open: (r) => {
      opened.push(r)
      return true
    },
    canStart: () => true,
    confirm: (d) => {
      drafts.push(d)
      return true
    },
    readPr: () => Promise.resolve(null),
    notify: (title, body) => notes.push(`${title}: ${body}`),
    onChange: () => undefined,
    now: () => 1000,
    ...extra
  })

const item = (id: string, after: string[] = []) => ({
  id,
  title: `Story ${id}`,
  branch: `me/${id}`,
  prompt: `Start story ${id}`,
  after
})

const graph = (items: unknown[], extra: Record<string, unknown> = {}) => ({
  title: 'Epic',
  items,
  ...extra
})

/** Submits and confirms a run, then waits for the first check. */
async function started(
  s: RunStore,
  g: unknown,
  choices: { mode?: 'merge' | 'stack'; maxParallel?: number; autoFixCi?: boolean } = {}
): Promise<string> {
  const sub = s.submit(g, { kind: 'script' }, 'cockpit-run')
  if (!sub.ok) throw new Error(sub.error)
  const ok = await s.confirm({
    id: sub.id,
    mode: choices.mode ?? 'merge',
    maxParallel: choices.maxParallel ?? 3,
    autoFixCi: choices.autoFixCi ?? false,
    presetId: 'claude',
    repo: '~/dev/app'
  })
  if (!ok.ok) throw new Error(ok.error)
  await s.idle()
  return sub.id
}

const phases = (v: RunView | undefined): Record<string, string> =>
  Object.fromEntries((v?.items ?? []).map((i) => [i.id, i.state.phase]))

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-runs-'))
  tasks = []
  created = []
  opened = []
  drafts = []
  notes = []
  agents = {}
  createDelay = null
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('RunStore', () => {
  it('asks first, then starts what waits on nothing, with the pull request line', async () => {
    const s = store()
    const sub = s.submit(graph([item('b', ['a']), item('a')]), { kind: 'script' }, 'cockpit-run')
    if (!sub.ok) throw new Error(sub.error)
    await s.idle()
    expect(created).toEqual([])
    expect(drafts[0]?.items.map((i) => i.id)).toEqual(['a', 'b'])
    expect(s.list()).toEqual([])

    await s.confirm({
      id: sub.id,
      mode: 'merge',
      maxParallel: 3,
      presetId: 'claude',
      repo: '~/dev/app'
    })
    await s.idle()
    expect(created).toEqual([{ repo: '~/dev/app', branch: 'me/a' }])
    expect(opened).toEqual([
      {
        path: '~/w/me/a',
        presetId: 'claude',
        prompt:
          'Start story a\n\nWhen the work is ready, push this branch and open a pull request against main.'
      }
    ])
    expect(notes).toEqual(['Started Story a: Epic'])
    expect(phases(s.list()[0])).toEqual({ a: 'working', b: 'waiting' })
    expect(fs.existsSync(path.join(tmp, 'runs', `${sub.id}.json`))).toBe(true)
  })

  it("refuses a graph it can't read, and a run with no repository to work in", async () => {
    const s = store()
    expect(s.submit(graph([item('a', ['a'])]), { kind: 'script' }, 'x')).toEqual({
      ok: false,
      error: 'Item "a" waits on itself'
    })
    const sub = s.submit(graph([item('a')]), { kind: 'script' }, 'x')
    if (!sub.ok) throw new Error(sub.error)
    expect(
      await s.confirm({ id: sub.id, mode: 'merge', maxParallel: 3, presetId: 'claude' })
    ).toEqual({ ok: false, error: 'Pick a repository for Story a' })
    expect(
      store({ confirm: () => false }).submit(graph([item('a')]), { kind: 'script' }, 'x')
    ).toEqual({ ok: false, error: 'Open a Cockpit window to confirm the run' })
  })

  it('starts each item once, however many checks arrive while its task is being made', async () => {
    let release = (): void => undefined
    createDelay = new Promise((r) => (release = r))
    const s = store()
    const sub = s.submit(graph([item('a'), item('b')]), { kind: 'script' }, 'x')
    if (!sub.ok) throw new Error(sub.error)
    const confirmed = s.confirm({
      id: sub.id,
      mode: 'merge',
      maxParallel: 3,
      presetId: 'claude',
      repo: '~/dev/app'
    })
    s.poke()
    s.poke()
    await new Promise((r) => setTimeout(r, 10))
    s.poke()
    release()
    await confirmed
    await s.idle()
    s.poke()
    await s.idle()
    expect(created.map((c) => c.branch)).toEqual(['me/a', 'me/b'])
    expect(opened).toHaveLength(2)
  })

  it('keeps maxParallel items working, and starts the next when one opens its pull request', async () => {
    const s = store()
    await started(s, graph(['a', 'b', 'c'].map((id) => item(id))), { maxParallel: 2 })
    expect(created.map((c) => c.branch)).toEqual(['me/a', 'me/b'])
    setPr('me/a', pr('open'))
    s.poke()
    await s.idle()
    expect(created.map((c) => c.branch)).toEqual(['me/a', 'me/b', 'me/c'])
  })

  it('starts what a merge unblocked, and keeps a merged item done after its worktree is removed', async () => {
    const s = store()
    const id = await started(s, graph([item('a'), item('b', ['a'])]))
    setPr('me/a', pr('merged'))
    s.poke()
    await s.idle()
    expect(created.map((c) => c.branch)).toEqual(['me/a', 'me/b'])
    expect(notes).toContain('Started Story b: It was waiting on Story a.')

    // Clean up merged removes the worktree.
    tasks = tasks.filter((t) => t.branch !== 'me/a')
    s.poke()
    await s.idle()
    expect(phases(s.list().find((v) => v.id === id))).toEqual({ a: 'done', b: 'working' })
  })

  it('counts a branch that already has a task as started, and opens no second agent', async () => {
    // Cockpit quit after making the worktree and before saving the run, or
    // the user had started the story by hand.
    tasks.push(task({ repo: '~/dev/app', branch: 'me/a' }))
    agents['~/w/me/a'] = 'working'
    const s = store()
    const id = await started(s, graph([item('a'), item('b')]), { maxParallel: 1 })
    expect(created).toEqual([])
    expect(opened).toEqual([])
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'runs', `${id}.json`), 'utf8')) as {
      records: Record<string, { startedAt?: number }>
    }
    expect(saved.records.a?.startedAt).toBe(1000)
  })

  it('reads its runs back after a restart, without starting anything twice', async () => {
    const first = store()
    const id = await started(first, graph([item('a'), item('b', ['a'])]))
    expect(created).toHaveLength(1)
    const again = store()
    again.poke()
    await again.idle()
    expect(created).toHaveLength(1)
    expect(phases(again.list().find((v) => v.id === id))).toEqual({ a: 'working', b: 'waiting' })
  })

  it('stacks an item on a blocker in review, branching from that blocker', async () => {
    const s = store()
    await started(s, graph([item('a'), item('b', ['a'])]), { mode: 'stack' })
    setPr('me/a', pr('open'))
    s.poke()
    await s.idle()
    expect(created[1]).toEqual({ repo: '~/dev/app', branch: 'me/b', base: 'me/a' })
    expect(opened[1]?.prompt.endsWith('open a pull request against me/a.')).toBe(true)
  })

  it('retries a stuck item, ignoring the pull request that closed', async () => {
    const s = store()
    const id = await started(s, graph([item('a')]))
    setPr('me/a', pr('closed', { number: 7 }))
    s.poke()
    await s.idle()
    expect(phases(s.list()[0])).toEqual({ a: 'stuck' })
    expect(await s.act(id, 'retry', 'a')).toEqual({ ok: true })
    await s.idle()
    expect(opened).toHaveLength(2)
    expect(phases(s.list()[0])).toEqual({ a: 'working' })
    expect(await s.act(id, 'retry', 'a')).toEqual({ ok: false, error: "Story a isn't stuck" })
  })

  it('starts nothing while paused or cancelled, and starts a waiting item on Start now', async () => {
    const s = store()
    const id = await started(s, graph([item('a'), item('b', ['a']), item('c')]), { maxParallel: 1 })
    expect(created.map((c) => c.branch)).toEqual(['me/a'])
    await s.act(id, 'pause')
    setPr('me/a', pr('open'))
    s.poke()
    await s.idle()
    expect(created).toHaveLength(1)
    await s.act(id, 'resume')
    await s.idle()
    expect(created.map((c) => c.branch)).toEqual(['me/a', 'me/c'])
    expect(await s.act(id, 'startNow', 'b')).toEqual({ ok: true })
    expect(created.map((c) => c.branch)).toEqual(['me/a', 'me/c', 'me/b'])
    await s.act(id, 'cancel')
    expect(await s.act(id, 'remove')).toEqual({ ok: true })
    expect(s.list()).toEqual([])
  })

  it('shows a widget only its own runs, and lets it mark only those done', async () => {
    const s = store()
    const mine = s.submit(graph([item('a')]), { kind: 'widget', widgetId: 'shortcut' }, 'Shortcut')
    const theirs = s.submit(graph([item('b')]), { kind: 'widget', widgetId: 'other' }, 'Other')
    if (!mine.ok || !theirs.ok) throw new Error('not submitted')
    expect(s.listFor('shortcut').map((v) => [v.id, v.pending])).toEqual([[mine.id, true]])
    await s.confirm({
      id: theirs.id,
      mode: 'merge',
      maxParallel: 1,
      presetId: 'claude',
      repo: '~/a'
    })
    expect(await s.markDoneFor('shortcut', theirs.id, 'b')).toEqual({
      ok: false,
      error: 'No such run'
    })
    expect(await s.markDoneFor('other', theirs.id, 'b')).toEqual({ ok: true })
  })

  it('marks an external item done when its pull request merges', async () => {
    const s = store({ readPr: () => Promise.resolve('merged') })
    const url = 'https://github.com/o/r/pull/3'
    await started(s, graph([item('a', ['x']), { id: 'x', title: 'X', external: true, pr: url }]))
    expect(created).toEqual([])
    await s.tick()
    await s.idle()
    expect(created.map((c) => c.branch)).toEqual(['me/a'])
  })

  it('auto-fixes failing CI by sending log tail to the worktree agent and capping attempts per SHA', async () => {
    let clock = 1000
    const sent: { path: string; prompt: string }[] = []
    let hasRunningAgent = true
    const detail: PrDetail = {
      repo: 'o/r',
      number: 1,
      title: 'Fix auth',
      url: 'https://github.com/o/r/pull/1',
      state: 'open',
      draft: false,
      author: 'me',
      body: '',
      branch: 'me/a',
      base: 'main',
      fork: false,
      review: null,
      checks: [
        {
          name: 'test',
          workflow: 'CI',
          state: 'failing',
          url: 'https://github.com/o/r/actions/runs/1/job/42',
          jobId: 42
        }
      ],
      mergeable: 'yes',
      mergeMethods: ['squash'],
      mine: true,
      canUpdate: true,
      comments: [],
      reviews: [],
      threads: [],
      partial: false,
      updatedAt: 0
    }
    const s = store({
      now: () => clock,
      ciFixCooldownMs: 1000,
      sendToWorktree: (p, prompt) => {
        if (!hasRunningAgent) return false
        sent.push({ path: p, prompt })
        return true
      },
      readPrDetail: () => Promise.resolve(detail),
      readCheckLog: (_url, jobId) => Promise.resolve(`== test ==\nfailed in job ${String(jobId)}`)
    })
    const id = await started(s, graph([item('a')]), { autoFixCi: true })
    setPr('me/a', pr('open', { checks: 'failing', head: 'sha-1' }))
    agents['~/w/me/a'] = 'idle'
    s.poke()
    await s.idle()

    // Attempt 1 sent to existing agent pane.
    expect(sent).toHaveLength(1)
    expect(sent[0]?.path).toBe('~/w/me/a')
    expect(sent[0]?.prompt).toContain('The check "CI / test" failed on pull request #1')
    expect(sent[0]?.prompt).toContain('failed in job 42')
    expect(s.list()[0]?.items[0]?.state.ciFix).toEqual({
      sha: 'sha-1',
      attempts: 1,
      lastAt: 1000
    })

    // Inside cooldown: no second send.
    clock = 1500
    s.poke()
    await s.idle()
    expect(sent).toHaveLength(1)

    // Past cooldown with no running agent: opens a new tab for attempt 2.
    clock = 2500
    hasRunningAgent = false
    delete agents['~/w/me/a']
    s.poke()
    await s.idle()
    expect(opened).toHaveLength(2)
    expect(opened[1]?.prompt).toContain('failed in job 42')

    // At cap (2 attempts) on sha-1: never triggers again even after cooldown.
    clock = 10_000
    s.poke()
    await s.idle()
    expect(opened).toHaveLength(2)

    // New commit sha-2 resets the cap.
    setPr('me/a', pr('open', { checks: 'failing', head: 'sha-2' }))
    hasRunningAgent = true
    agents['~/w/me/a'] = 'done'
    s.poke()
    await s.idle()
    expect(sent).toHaveLength(2)
    expect(s.list()[0]?.items[0]?.state.ciFix).toEqual({
      sha: 'sha-2',
      attempts: 1,
      lastAt: 10_000
    })

    // toggleAutoFixCi flips the persisted flag.
    expect(await s.act(id, 'toggleAutoFixCi')).toEqual({ ok: true })
    expect(s.list()[0]?.autoFixCi).toBe(false)
  })

  it('keeps pause, cancel, remove, and confirm responsive during slow create I/O and re-checks state before committing', async () => {
    let releaseCreate = (): void => undefined
    let createStarted = (): void => undefined
    const createInFlight = new Promise<void>((r) => (createStarted = r))
    createDelay = new Promise<void>((r) => (releaseCreate = r))

    const s = store({
      create: async (req): Promise<NewTaskResult> => {
        created.push(req)
        createStarted()
        if (createDelay) await createDelay
        const have = tasks.find((t) => t.branch === req.branch)
        if (have) return { ok: true, path: have.path, existing: true }
        const t = task(req)
        tasks.push(t)
        return { ok: true, path: t.path, existing: false }
      }
    })

    const sub1 = s.submit(graph([item('a')]), { kind: 'script' }, 'x')
    const sub2 = s.submit(graph([item('b')]), { kind: 'script' }, 'x')
    if (!sub1.ok || !sub2.ok) throw new Error('not submitted')
    expect(
      await s.confirm({
        id: sub1.id,
        mode: 'merge',
        maxParallel: 1,
        presetId: 'claude',
        repo: '~/dev/app'
      })
    ).toEqual({ ok: true })

    await createInFlight
    // Pause and confirming a second run complete immediately while create() is still blocked.
    expect(await s.act(sub1.id, 'pause')).toEqual({ ok: true })
    expect(s.list().find((v) => v.id === sub1.id)?.paused).toBe(true)
    expect(
      await s.confirm({
        id: sub2.id,
        mode: 'merge',
        maxParallel: 1,
        presetId: 'claude',
        repo: '~/dev/app'
      })
    ).toEqual({ ok: true })
    // Cancel & remove run 2 while its create is also blocked.
    expect(await s.act(sub2.id, 'cancel')).toEqual({ ok: true })
    expect(await s.act(sub2.id, 'remove')).toEqual({ ok: true })
    expect(s.list().some((v) => v.id === sub2.id)).toBe(false)

    // Unblock create(): paused run 1 must not open/notify/mark started; removed run 2 stays gone.
    createDelay = null
    releaseCreate()
    await s.idle()
    expect(opened).toEqual([])
    expect(notes).toEqual([])
    expect(fs.existsSync(path.join(tmp, 'runs', `${sub2.id}.json`))).toBe(false)
    expect(phases(s.list().find((v) => v.id === sub1.id))).toEqual({ a: 'ready' })

    // Resuming run 1 starts item a cleanly, reusing the existing worktree and opening the tab.
    expect(await s.act(sub1.id, 'resume')).toEqual({ ok: true })
    await s.idle()
    expect(opened).toHaveLength(1)
    expect(opened[0]?.path).toBe('~/w/me/a')
    expect(notes).toEqual(['Started Story a: Epic'])
    expect(phases(s.list().find((v) => v.id === sub1.id))).toEqual({ a: 'working' })
  })

  it('defers opening when canStart() flips false during slow create I/O, then starts once allowed', async () => {
    let allowed = true
    let releaseCreate = (): void => undefined
    let createStarted = (): void => undefined
    const createInFlight = new Promise<void>((r) => (createStarted = r))
    createDelay = new Promise<void>((r) => (releaseCreate = r))

    const s = store({
      canStart: () => allowed,
      create: async (req): Promise<NewTaskResult> => {
        created.push(req)
        createStarted()
        if (createDelay) await createDelay
        const have = tasks.find((t) => t.branch === req.branch)
        if (have) return { ok: true, path: have.path, existing: true }
        const t = task(req)
        tasks.push(t)
        return { ok: true, path: t.path, existing: false }
      }
    })

    const sub = s.submit(graph([item('a')]), { kind: 'script' }, 'x')
    if (!sub.ok) throw new Error('not submitted')
    expect(
      await s.confirm({
        id: sub.id,
        mode: 'merge',
        maxParallel: 1,
        presetId: 'claude',
        repo: '~/dev/app'
      })
    ).toEqual({ ok: true })

    await createInFlight
    // Kids Mode starts while git worktree add is still running.
    allowed = false
    createDelay = null
    releaseCreate()
    await s.idle()

    expect(opened).toEqual([])
    expect(notes).toEqual([])
    expect(phases(s.list()[0])).toEqual({ a: 'ready' })

    // Exiting Kids Mode pokes RunStore and starts the item cleanly.
    allowed = true
    s.poke()
    await s.idle()
    expect(opened).toHaveLength(1)
    expect(notes).toEqual(['Started Story a: Epic'])
    expect(phases(s.list()[0])).toEqual({ a: 'working' })
  })

  it('clears deferred state when a deferred item is started manually and its agent later exits', async () => {
    let releaseCreate = (): void => undefined
    let createStarted = (): void => undefined
    const createInFlight = new Promise<void>((r) => (createStarted = r))
    createDelay = new Promise<void>((r) => (releaseCreate = r))

    const s = store({
      create: async (req): Promise<NewTaskResult> => {
        created.push(req)
        createStarted()
        if (createDelay) await createDelay
        const t = task(req)
        tasks.push(t)
        return { ok: true, path: t.path, existing: false }
      }
    })

    const sub = s.submit(graph([item('a')]), { kind: 'script' }, 'x')
    if (!sub.ok) throw new Error('not submitted')
    await s.confirm({
      id: sub.id,
      mode: 'merge',
      maxParallel: 1,
      presetId: 'claude',
      repo: '~/dev/app'
    })
    await createInFlight
    await s.act(sub.id, 'pause')
    createDelay = null
    releaseCreate()
    await s.idle()
    expect(phases(s.list()[0])).toEqual({ a: 'ready' })

    // User manually launches an agent in the deferred worktree.
    agents['~/w/me/a'] = 'working'
    s.poke()
    await s.idle()
    expect(phases(s.list()[0])).toEqual({ a: 'working' })

    // Agent later closes before opening a PR: worktree still exists, so it must stay working, not stuck.
    delete agents['~/w/me/a']
    s.poke()
    await s.idle()
    expect(phases(s.list()[0])).toEqual({ a: 'working' })
  })

  it('respects canStart() flipping false mid-flight during manual startNow', async () => {
    let allowed = true
    let releaseCreate = (): void => undefined
    let createStarted = (): void => undefined
    const createInFlight = new Promise<void>((r) => (createStarted = r))

    const s = store({
      canStart: () => allowed,
      create: async (req): Promise<NewTaskResult> => {
        created.push(req)
        if (req.branch === 'me/b') {
          createStarted()
          await new Promise<void>((r) => (releaseCreate = r))
        }
        const have = tasks.find((t) => t.branch === req.branch)
        if (have) return { ok: true, path: have.path, existing: true }
        const t = task(req)
        tasks.push(t)
        return { ok: true, path: t.path, existing: false }
      }
    })

    const id = await started(s, graph([item('a'), item('b', ['a'])]))
    expect(opened).toHaveLength(1)

    expect(await s.act(id, 'startNow', 'b')).toEqual({ ok: true })
    await createInFlight
    // Kids Mode starts while manual startNow's worktree add is in flight.
    allowed = false
    releaseCreate()
    await s.idle()
    expect(opened).toHaveLength(1)
    expect(phases(s.list()[0])).toEqual({ a: 'working', b: 'waiting' })
  })

  it('clears stale open() error once a user manually starts an agent in that worktree', async () => {
    const s = store({ open: () => false })
    await started(s, graph([item('a')]))
    expect(phases(s.list()[0])).toEqual({ a: 'stuck' })

    // User manually opens an agent in the worktree, then closes it before opening a PR.
    agents['~/w/me/a'] = 'working'
    s.poke()
    await s.idle()
    expect(phases(s.list()[0])).toEqual({ a: 'working' })

    delete agents['~/w/me/a']
    s.poke()
    await s.idle()
    expect(phases(s.list()[0])).toEqual({ a: 'working' })
  })

  it('keeps an item stuck when retry hits open() === false on a branch with an ignored closed PR', async () => {
    let allowOpen = true
    const s = store({
      open: (r) => {
        if (!allowOpen) return false
        opened.push(r)
        return true
      }
    })
    const id = await started(s, graph([item('a')]))
    setPr('me/a', pr('closed', { number: 7 }))
    s.poke()
    await s.idle()
    expect(phases(s.list()[0])).toEqual({ a: 'stuck' })

    // Retry while open() fails: ignored closed PR #7 must not clear the open() error.
    allowOpen = false
    expect(await s.act(id, 'retry', 'a')).toEqual({ ok: true })
    await s.idle()
    s.poke()
    await s.idle()
    expect(phases(s.list()[0])).toEqual({ a: 'stuck' })
    expect(s.list()[0]?.items[0]?.state.reason).toBe("Couldn't open a tab for this item")
  })

  it('ready() resolves once initial load finishes without waiting on slow create I/O', async () => {
    const first = store()
    const id = await started(first, graph([item('a')]))

    let releaseCreate = (): void => undefined
    let createStarted = (): void => undefined
    const createInFlight = new Promise<void>((r) => (createStarted = r))
    createDelay = new Promise<void>((r) => (releaseCreate = r))
    const restored = store({
      create: async (req): Promise<NewTaskResult> => {
        created.push(req)
        createStarted()
        if (createDelay) await createDelay
        const t = task(req)
        tasks.push(t)
        return { ok: true, path: t.path, existing: false }
      }
    })
    await restored.ready()
    expect(restored.list().map((r) => r.id)).toEqual([id])

    // Start a second run whose create() is blocked; ready() still resolves immediately.
    const sub2 = restored.submit(graph([item('b')]), { kind: 'script' }, 'x')
    if (!sub2.ok) throw new Error('not submitted')
    await restored.confirm({
      id: sub2.id,
      mode: 'merge',
      maxParallel: 1,
      presetId: 'claude',
      repo: '~/dev/app'
    })
    await createInFlight
    await restored.ready()
    expect(restored.list().map((r) => r.id)).toContain(sub2.id)

    createDelay = null
    releaseCreate()
    await restored.idle()
  })

  it('aborts fixCi delivery if PR checks recover while readPrDetail is in flight', async () => {
    let releaseDetail = (): void => undefined
    let detailStarted = (): void => undefined
    const detailInFlight = new Promise<void>((r) => (detailStarted = r))
    const detailGate = new Promise<void>((r) => (releaseDetail = r))
    const sent: string[] = []
    const detail: PrDetail = {
      repo: 'o/r',
      number: 1,
      title: 'Fix',
      url: 'https://github.com/o/r/pull/1',
      state: 'open',
      draft: false,
      author: 'me',
      body: '',
      branch: 'me/a',
      base: 'main',
      fork: false,
      review: null,
      checks: [
        {
          name: 'test',
          workflow: 'CI',
          state: 'failing',
          url: 'https://github.com/o/r/actions/runs/1/job/9',
          jobId: 9
        }
      ],
      mergeable: 'yes',
      mergeMethods: ['squash'],
      mine: true,
      canUpdate: true,
      comments: [],
      reviews: [],
      threads: [],
      partial: false,
      updatedAt: 0
    }
    const s = store({
      sendToWorktree: (_p, prompt) => {
        sent.push(prompt)
        return true
      },
      readPrDetail: async () => {
        detailStarted()
        await detailGate
        return detail
      },
      readCheckLog: () => Promise.resolve('log')
    })

    await started(s, graph([item('a')]), { autoFixCi: true })
    setPr('me/a', pr('open', { checks: 'failing', head: 'sha-recover' }))
    agents['~/w/me/a'] = 'idle'
    s.poke()
    await detailInFlight

    // Checks pass while gh was fetching the old failure detail.
    setPr('me/a', pr('open', { checks: 'passing', head: 'sha-recover' }))
    releaseDetail()
    await s.idle()

    expect(sent).toEqual([])
    expect(s.list()[0]?.items[0]?.state.ciFix).toBeNull()
  })

  it('keeps pause responsive during slow fixCi I/O and aborts delivery if paused mid-flight', async () => {
    let releaseDetail = (): void => undefined
    let detailStarted = (): void => undefined
    const detailInFlight = new Promise<void>((r) => (detailStarted = r))
    const detailGate = new Promise<void>((r) => (releaseDetail = r))
    const sent: string[] = []
    const detail: PrDetail = {
      repo: 'o/r',
      number: 1,
      title: 'Fix',
      url: 'https://github.com/o/r/pull/1',
      state: 'open',
      draft: false,
      author: 'me',
      body: '',
      branch: 'me/a',
      base: 'main',
      fork: false,
      review: null,
      checks: [
        {
          name: 'test',
          workflow: 'CI',
          state: 'failing',
          url: 'https://github.com/o/r/actions/runs/1/job/9',
          jobId: 9
        }
      ],
      mergeable: 'yes',
      mergeMethods: ['squash'],
      mine: true,
      canUpdate: true,
      comments: [],
      reviews: [],
      threads: [],
      partial: false,
      updatedAt: 0
    }
    const s = store({
      sendToWorktree: (_p, prompt) => {
        sent.push(prompt)
        return true
      },
      readPrDetail: async () => {
        detailStarted()
        await detailGate
        return detail
      },
      readCheckLog: () => Promise.resolve('log')
    })

    const id = await started(s, graph([item('a')]), { autoFixCi: true })
    setPr('me/a', pr('open', { checks: 'failing', head: 'sha-slow' }))
    agents['~/w/me/a'] = 'idle'
    s.poke()
    await detailInFlight

    // Pausing completes immediately while readPrDetail is blocked.
    expect(await s.act(id, 'pause')).toEqual({ ok: true })
    releaseDetail()
    await s.idle()

    expect(sent).toEqual([])
    expect(s.list()[0]?.items[0]?.state.ciFix).toBeNull()
  })

  it('does not mark an item started or emit a started notification when open() returns false', async () => {
    let allowOpen = false
    const s = store({
      open: (r) => {
        if (!allowOpen) return false
        opened.push(r)
        return true
      }
    })

    const id = await started(s, graph([item('a')]))
    expect(opened).toEqual([])
    expect(notes.some((n) => n.startsWith('Started '))).toBe(false)
    expect(notes).toEqual(["Couldn't start Story a: Couldn't open a tab for this item"])
    expect(phases(s.list()[0])).toEqual({ a: 'stuck' })

    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'runs', `${id}.json`), 'utf8')) as {
      records: Record<string, { startedAt?: number; error?: string }>
    }
    expect(saved.records.a?.startedAt).toBeUndefined()
    expect(saved.records.a?.error).toBe("Couldn't open a tab for this item")

    // Subsequent pokes do not falsely stamp startedAt.
    s.poke()
    await s.idle()
    expect(phases(s.list()[0])).toEqual({ a: 'stuck' })

    // Retrying once a window is available opens the tab and marks it started.
    allowOpen = true
    expect(await s.act(id, 'retry', 'a')).toEqual({ ok: true })
    await s.idle()
    expect(opened).toHaveLength(1)
    expect(phases(s.list()[0])).toEqual({ a: 'working' })
    const afterRetry = JSON.parse(
      fs.readFileSync(path.join(tmp, 'runs', `${id}.json`), 'utf8')
    ) as {
      records: Record<string, { startedAt?: number; error?: string }>
    }
    expect(afterRetry.records.a?.startedAt).toBe(1000)
    expect(afterRetry.records.a?.error).toBeUndefined()
  })

  it('emits loaded persisted runs on startup even before scanned() is true', async () => {
    const first = store()
    const id = await started(first, graph([item('a')]))

    const emitted: RunView[][] = []
    const restored = store({
      scanned: () => false,
      onChange: (runs) => emitted.push(runs)
    })
    await restored.idle()
    expect(emitted).toHaveLength(1)
    expect(emitted[0]?.map((r) => r.id)).toEqual([id])
  })

  it('saves run state files with 0o600 permissions and leaves no temp files behind', async () => {
    const s = store()
    const id = await started(s, graph([item('a')]))
    const dir = path.join(tmp, 'runs')
    const file = path.join(dir, `${id}.json`)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(dir)).toEqual([`${id}.json`])
  })
})

describe('formatRuns', () => {
  it('lists each run with its items and what they wait on', async () => {
    const s = store()
    const id = await started(s, graph([item('a'), item('bb', ['a'])]))
    expect(formatRuns(s.list())).toBe(
      `${id}  Epic (merge, 0/2 done)\n  a   working  Story a\n  bb  waiting  Story bb (waits on a)\n`
    )
    expect(formatRuns([])).toBe('No runs.\n')
  })
})

describe('runRequests', () => {
  it('submits, lists, and marks done for cockpit-run, saying why a request fails', async () => {
    const s = store()
    const answer = runRequests(s)
    const body = JSON.stringify(graph([item('a')]))
    expect(await answer({ method: 'POST', path: '/v1/runs', body: '{' })).toEqual({
      status: 400,
      text: "cockpit-run: the run isn't JSON\n"
    })
    const sub = await answer({ method: 'POST', path: '/v1/runs', body })
    expect(sub.status).toBe(200)
    const id = drafts[0]?.id ?? ''
    expect(sub.text).toBe(`Submitted run ${id}. Confirm it in Cockpit to start it.\n`)
    expect((await answer({ method: 'GET', path: '/v1/runs', body: '' })).text).toContain(
      'waiting for you to confirm it'
    )
    expect(await answer({ method: 'POST', path: `/v1/runs/${id}/items/a/done`, body: '' })).toEqual(
      { status: 404, text: 'cockpit-run: No such run\n' }
    )
    await s.confirm({ id, mode: 'merge', maxParallel: 1, presetId: 'claude', repo: '~/dev/app' })
    expect(await answer({ method: 'POST', path: `/v1/runs/${id}/items/a/done`, body: '' })).toEqual(
      { status: 200, text: 'Marked a done.\n' }
    )
    expect((await answer({ method: 'GET', path: '/v1/runs/x', body: '' })).status).toBe(404)
  })
})

describe('RunStore stacked branch rebasing', () => {
  it('records baseSha, defers while dirty or busy, then rebases and retargets PR once clean and idle', async () => {
    const rebaseCalls: { branch: string; oldBaseSha: string; defaultBranch: string }[] = []
    const retargetCalls: { number: number; base: string }[] = []
    let releaseRebase = (): void => undefined
    let rebaseStarted = (): void => undefined
    const rebaseRunning = new Promise<void>((r) => (rebaseStarted = r))
    const rebaseGate = new Promise<void>((r) => (releaseRebase = r))

    const seenRebasing: string[] = []
    const s = store({
      resolveBaseSha: () => Promise.resolve('1111111111111111'),
      rebaseWorktree: async (req) => {
        rebaseCalls.push({
          branch: req.branch,
          oldBaseSha: req.oldBaseSha,
          defaultBranch: req.defaultBranch
        })
        rebaseStarted()
        await rebaseGate
        return { ok: true, newBaseSha: '2222222222222222', headSha: '3333333333333333' }
      },
      retargetPr: (req) => {
        retargetCalls.push({ number: req.pr.number, base: req.base })
        return Promise.resolve(true)
      },
      onChange: (views) => {
        const b = views[0]?.items.find((i) => i.id === 'b')
        if (b?.state.rebase?.status) seenRebasing.push(b.state.rebase.status)
      }
    })

    const id = await started(s, graph([item('a'), item('b', ['a'])]), { mode: 'stack' })
    setPr('me/a', pr('open', { number: 10 }))
    s.poke()
    await s.idle()

    // b started stacked on a with baseSha persisted.
    const savedBefore = JSON.parse(
      fs.readFileSync(path.join(tmp, 'runs', `${id}.json`), 'utf8')
    ) as { records: Record<string, { baseSha?: string; stackedOn?: string }> }
    expect(savedBefore.records.b).toMatchObject({
      stackedOn: 'a',
      baseSha: '1111111111111111'
    })

    // b opens a PR targeting me/a, while dirty and agent working.
    tasks = tasks.map((t) =>
      t.branch === 'me/b'
        ? { ...t, changed: 2, head: 'bbbbbbb', pr: pr('open', { number: 11, base: 'me/a' }) }
        : t
    )
    agents['~/w/me/b'] = 'working'

    // Lower PR merges -> rebase is deferred while dirty & agent working.
    setPr('me/a', pr('merged', { number: 10 }))
    s.poke()
    await s.idle()
    expect(rebaseCalls).toEqual([])
    expect(s.list()[0]?.items.find((i) => i.id === 'b')?.state.baseMerged).toBe(true)

    // Still deferred while clean if agent is still working.
    tasks = tasks.map((t) => (t.branch === 'me/b' ? { ...t, changed: 0 } : t))
    s.poke()
    await s.idle()
    expect(rebaseCalls).toEqual([])

    // Agent goes idle -> rebase kicks off immediately!
    agents['~/w/me/b'] = 'idle'
    s.poke()
    await rebaseRunning
    expect(s.list()[0]?.items.find((i) => i.id === 'b')?.state.rebase?.status).toBe('rebasing')

    releaseRebase()
    await s.idle()

    expect(rebaseCalls).toEqual([
      { branch: 'me/b', oldBaseSha: '1111111111111111', defaultBranch: 'main' }
    ])
    expect(retargetCalls).toEqual([{ number: 11, base: 'main' }])
    expect(seenRebasing).toContain('rebasing')
    expect(seenRebasing).toContain('rebased')

    const viewB = s.list()[0]?.items.find((i) => i.id === 'b')
    expect(viewB?.state.baseMerged).toBe(false)
    expect(viewB?.state.rebase).toEqual({
      status: 'rebased',
      onto: 'main',
      error: null,
      at: 1000
    })

    // Persisted baseSha updated to the new default branch SHA.
    const savedAfter = JSON.parse(
      fs.readFileSync(path.join(tmp, 'runs', `${id}.json`), 'utf8')
    ) as { records: Record<string, { baseSha?: string; rebase?: { status: string } }> }
    expect(savedAfter.records.b?.baseSha).toBe('2222222222222222')
    expect(savedAfter.records.b?.rebase?.status).toBe('rebased')
    expect(notes).toContain('Rebased Story b: Updated me/b onto main.')

    // Subsequent pokes do not rebase again.
    s.poke()
    await s.idle()
    expect(rebaseCalls).toHaveLength(1)
  })

  it('defers silently on TOCTOU dirty error and records conflict without retrying the same HEAD', async () => {
    let mode: 'dirty' | 'conflict' = 'dirty'
    let attempts = 0
    const s = store({
      resolveBaseSha: () => Promise.resolve('aaaaaaa'),
      rebaseWorktree: () => {
        attempts++
        if (mode === 'dirty') {
          return Promise.resolve({
            ok: false,
            reason: 'dirty',
            error: 'Worktree has uncommitted changes'
          })
        }
        return Promise.resolve({
          ok: false,
          reason: 'conflict',
          error: 'CONFLICT (content): Merge conflict in app.ts',
          aborted: true
        })
      },
      retargetPr: () => Promise.resolve(true)
    })

    await started(s, graph([item('a'), item('b', ['a'])]), { mode: 'stack' })
    setPr('me/a', pr('open', { number: 1 }))
    s.poke()
    await s.idle()
    tasks = tasks.map((t) =>
      t.branch === 'me/b'
        ? { ...t, changed: 0, head: 'ccccccc', pr: pr('open', { number: 2, base: 'me/a' }) }
        : t
    )
    setPr('me/a', pr('merged', { number: 1 }))
    s.poke()
    await s.idle()
    // TOCTOU dirty defers without setting conflict.
    expect(attempts).toBe(1)
    expect(s.list()[0]?.items.find((i) => i.id === 'b')?.state.rebase).toBeNull()

    // Next attempt hits conflict -> recorded and notified, not retried on same HEAD.
    mode = 'conflict'
    s.poke()
    await s.idle()
    expect(attempts).toBe(2)
    expect(s.list()[0]?.items.find((i) => i.id === 'b')?.state.rebase).toEqual({
      status: 'conflict',
      onto: 'main',
      error: 'CONFLICT (content): Merge conflict in app.ts',
      at: 1000
    })
    expect(notes).toContain(
      'Rebase conflict on Story b: Aborted rebase onto main: CONFLICT (content): Merge conflict in app.ts'
    )

    s.poke()
    await s.idle()
    expect(attempts).toBe(2)
  })

  it('performs real git rebase --onto after a squash merge and aborts cleanly on conflict', async () => {
    const gitSync = (cwd: string, ...args: string[]): string =>
      execFileSync(
        'git',
        [
          '-c',
          'user.email=t@t',
          '-c',
          'user.name=t',
          '-c',
          'commit.gpgsign=false',
          '-C',
          cwd,
          ...args
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      ).trim()
    const commitFile = (cwd: string, file: string, content: string, msg: string): string => {
      fs.writeFileSync(path.join(cwd, file), content)
      gitSync(cwd, 'add', file)
      gitSync(cwd, 'commit', '-qm', msg)
      return gitSync(cwd, 'rev-parse', 'HEAD')
    }

    const realTmp = fs.realpathSync(tmp)
    const origin = path.join(realTmp, 'origin.git')
    const seed = path.join(realTmp, 'seed')
    const repo = path.join(realTmp, 'repo')
    fs.mkdirSync(seed)
    gitSync(seed, 'init', '-q', '-b', 'main')
    commitFile(seed, 'shared.txt', 'base\n', 'init')
    gitSync(realTmp, 'init', '-q', '--bare', '-b', 'main', origin)
    gitSync(seed, 'push', '-q', origin, 'main')
    gitSync(realTmp, 'clone', '-q', origin, repo)
    gitSync(repo, 'config', 'user.email', 't@t')
    gitSync(repo, 'config', 'user.name', 't')
    gitSync(repo, 'config', 'commit.gpgsign', 'false')

    const prByBranch = new Map<string, TaskPr>()
    const retargeted: { number: number; base: string }[] = []
    const taskStore = new TaskStore({
      dir: path.join(realTmp, 'worktrees'),
      settings: () => undefined,
      onChange: () => undefined,
      gh: (_cwd, args) => {
        const idx = args.indexOf('--head')
        const branch = idx >= 0 ? args[idx + 1] : ''
        const found = branch ? prByBranch.get(branch) : undefined
        if (!found) return Promise.resolve({ out: '[]' })
        return Promise.resolve({
          out: JSON.stringify([
            {
              number: found.number,
              title: found.title,
              url: found.url,
              state: found.state.toUpperCase(),
              isDraft: false,
              headRefOid: found.head,
              baseRefName: found.base
            }
          ])
        })
      }
    })
    await taskStore.refresh()

    const realRunStore = new RunStore({
      dir: path.join(realTmp, 'real-runs'),
      tasks: () => taskStore.list(),
      scanned: () => taskStore.lastScan > 0,
      create: (req) => taskStore.create(req),
      mainCheckout,
      defaultBranch,
      agentIn: () => null,
      open: () => true,
      canStart: () => true,
      confirm: () => true,
      readPr: () => Promise.resolve(null),
      retargetPr: (req) => {
        retargeted.push({ number: req.pr.number, base: req.base })
        return Promise.resolve(true)
      },
      notify: (title, body) => notes.push(`${title}: ${body}`),
      onChange: () => undefined,
      now: () => 2000
    })

    // Run 1: squash merge -> clean --onto rebase + PR retarget.
    const sub1 = realRunStore.submit(
      graph([item('a'), item('b', ['a'])], { repo }),
      { kind: 'script' },
      'test'
    )
    if (!sub1.ok) throw new Error(sub1.error)
    await realRunStore.confirm({
      id: sub1.id,
      mode: 'stack',
      maxParallel: 2,
      presetId: 'claude',
      repo
    })
    await realRunStore.idle()

    const wtA = taskStore.list().find((t) => t.branch === 'me/a')?.path ?? ''
    expect(wtA).not.toBe('')
    commitFile(wtA, 'a.txt', 'a1\n', 'a part 1')
    const aHead = commitFile(wtA, 'a.txt', 'a1\na2\n', 'a part 2')
    gitSync(wtA, 'push', '-q', 'origin', 'me/a')
    prByBranch.set('me/a', pr('open', { number: 21, head: aHead, base: 'main' }))
    await taskStore.refresh(true)
    realRunStore.poke()
    await realRunStore.idle()

    // b started stacked on me/a; add commits to b and open PR targeting me/a.
    const wtB = taskStore.list().find((t) => t.branch === 'me/b')?.path ?? ''
    expect(wtB).not.toBe('')
    const bHead = commitFile(wtB, 'b.txt', 'b1\n', 'b part 1')
    prByBranch.set('me/b', pr('open', { number: 22, head: bHead, base: 'me/a' }))
    await taskStore.refresh(true)

    // Squash-merge me/a into origin/main.
    const merger = path.join(realTmp, 'merger')
    gitSync(realTmp, 'clone', '-q', origin, merger)
    gitSync(merger, 'merge', '--squash', 'origin/me/a')
    gitSync(merger, 'commit', '-qm', 'Story a (#21)')
    const squashedMain = gitSync(merger, 'rev-parse', 'HEAD')
    gitSync(merger, 'push', '-q', 'origin', 'main')

    prByBranch.set('me/a', pr('merged', { number: 21, head: aHead, base: 'main' }))
    await taskStore.refresh(true)
    realRunStore.poke()
    await realRunStore.idle()

    expect(retargeted).toEqual([{ number: 22, base: 'main' }])
    expect(await gitIsClean(wtB)).toBe(true)
    expect(gitSync(wtB, 'log', '--format=%s', `${squashedMain}..HEAD`)).toBe('b part 1')
    expect(fs.readFileSync(path.join(wtB, 'a.txt'), 'utf8')).toBe('a1\na2\n')
    expect(fs.readFileSync(path.join(wtB, 'b.txt'), 'utf8')).toBe('b1\n')
    const view1 = realRunStore.list().find((v) => v.id === sub1.id)
    expect(view1?.items.find((i) => i.id === 'b')?.state.rebase).toEqual({
      status: 'rebased',
      onto: 'main',
      error: null,
      at: 2000
    })

    // Run 2: conflicting change on main -> git rebase --abort leaves worktree spotless.
    const sub2 = realRunStore.submit(
      graph([item('c'), item('d', ['c'])], { repo }),
      { kind: 'script' },
      'test'
    )
    if (!sub2.ok) throw new Error(sub2.error)
    await realRunStore.confirm({
      id: sub2.id,
      mode: 'stack',
      maxParallel: 2,
      presetId: 'claude',
      repo
    })
    await realRunStore.idle()

    const wtC = taskStore.list().find((t) => t.branch === 'me/c')?.path ?? ''
    const cHead = commitFile(wtC, 'c.txt', 'c1\n', 'c work')
    gitSync(wtC, 'push', '-q', 'origin', 'me/c')
    prByBranch.set('me/c', pr('open', { number: 31, head: cHead, base: 'main' }))
    await taskStore.refresh(true)
    realRunStore.poke()
    await realRunStore.idle()

    const wtD = taskStore.list().find((t) => t.branch === 'me/d')?.path ?? ''
    const dHeadBefore = commitFile(wtD, 'shared.txt', 'd-edit\n', 'd edits shared')
    prByBranch.set('me/d', pr('open', { number: 32, head: dHeadBefore, base: 'me/c' }))
    await taskStore.refresh(true)

    // Squash-merge me/c into main AND add conflicting edit to shared.txt on main.
    gitSync(merger, 'fetch', '-q', 'origin')
    gitSync(merger, 'merge', '--squash', 'origin/me/c')
    gitSync(merger, 'commit', '-qm', 'Story c (#31)')
    commitFile(merger, 'shared.txt', 'main-conflict-edit\n', 'main edits shared')
    gitSync(merger, 'push', '-q', 'origin', 'main')

    prByBranch.set('me/c', pr('merged', { number: 31, head: cHead, base: 'main' }))
    await taskStore.refresh(true)
    realRunStore.poke()
    await realRunStore.idle()

    // Rebase aborted cleanly: no rebase in progress, worktree clean, HEAD untouched, conflict recorded.
    expect(await gitRebaseInProgress(wtD)).toBe(false)
    expect(await gitIsClean(wtD)).toBe(true)
    expect(gitSync(wtD, 'rev-parse', 'HEAD')).toBe(dHeadBefore)
    expect(fs.readFileSync(path.join(wtD, 'shared.txt'), 'utf8')).toBe('d-edit\n')
    const view2 = realRunStore.list().find((v) => v.id === sub2.id)
    expect(view2?.items.find((i) => i.id === 'd')?.state.rebase).toMatchObject({
      status: 'conflict',
      onto: 'main'
    })
  }, 30_000)
})
