// Runs: Cockpit works through a confirmed run by starting each item as a
// task once the items it waits on are far enough along. RunStore saves only
// what Cockpit can't read back, one JSON file per run under
// ~/.cockpit/runs/. Each item's review, merged, and stuck states come from
// the tasks' pull requests, and its working state from the agent status
// tracker.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { checkPrompt, type PrDetail } from '@shared/prs'
import {
  checkGraph,
  CI_FIX_COOLDOWN_MS,
  DEFAULT_PARALLEL,
  isFinished,
  isRunId,
  itemStates,
  MAX_CI_FIX_ATTEMPTS,
  MAX_PARALLEL,
  nextToFixCi,
  nextToRebase,
  nextToStart,
  progress,
  promptFor,
  readRun,
  RUN_MODES,
  RUN_VERSION,
  startOrder,
  type ItemFacts,
  type ItemRecord,
  type ItemState,
  type RebaseCandidate,
  type Run,
  type RunAction,
  type RunDraft,
  type RunGraph,
  type RunItem,
  type RunSource,
  type RunStartRequest,
  type RunView,
  type Start,
  type TaskItem
} from '@shared/runs'
import type { NewTask, NewTaskResult, TaskInfo, TaskPr } from '@shared/tasks'
import type { SessionStatus } from '@shared/widgets'
import type { RunRequestHandler } from './agents/server'
import { gitMergeBase, gitRebaseOnto, gitRevParse, runGit, type RebaseOntoResult } from './git'
import { expandHome } from './paths'
import { gh as runGh } from './prs'

export type Result = { ok: true } | { ok: false; error: string }

export interface RunStoreOptions {
  /** ~/.cockpit/runs */
  dir: string
  tasks: () => readonly TaskInfo[]
  /** Whether the task list has been read once since launch. */
  scanned: () => boolean
  create: (req: NewTask) => Promise<NewTaskResult>
  /** A repository's main checkout with ~ for home, or why there's none. */
  mainCheckout: (dir: string) => Promise<{ ok: true; path: string } | { ok: false; error: string }>
  defaultBranch: (repo: string) => Promise<string | null>
  /** The status of the agent running in a worktree, or null with none. */
  agentIn: (worktree: string) => SessionStatus | null
  /** Types a prompt into an agent already running in the worktree. False when none is running. */
  sendToWorktree?: (worktree: string, prompt: string) => boolean
  /** Opens a tab in the worktree that runs the preset with the prompt. False when it can't. */
  open: (req: { path: string; presetId: string; prompt: string }) => boolean
  /** False while nothing should start, such as in kids mode or with no terminal window. */
  canStart: () => boolean
  /** Asks the user to confirm a submitted run. False when no window can show the dialog. */
  confirm: (draft: RunDraft) => boolean
  readPr: (url: string) => Promise<TaskPr['state'] | null>
  readPrDetail?: (url: string) => Promise<PrDetail | null>
  readCheckLog?: (url: string, jobId: number) => Promise<string | null>
  /**
   * Resolves the starting base commit SHA for a stacked item's branch.
   * Defaults to reading HEAD (for new branches) or merge-base from git.
   */
  resolveBaseSha?: (req: {
    path: string
    repo: string
    branch: string
    base: string
    existing: boolean
  }) => Promise<string | null>
  /**
   * Rebases a stacked item's worktree onto the default branch after the item below merges.
   * Defaults to fetching the remote and running `gitRebaseOnto`.
   */
  rebaseWorktree?: (req: {
    path: string
    repo: string
    branch: string
    oldBaseSha: string
    defaultBranch: string
  }) => Promise<RebaseOntoResult>
  /**
   * Retargets an open PR's base branch after a successful stacked rebase.
   * Defaults to `gh pr edit <number> --base <base>` when the worktree exists on disk.
   */
  retargetPr?: (req: { path: string; pr: TaskPr; base: string }) => Promise<boolean>
  notify: (title: string, body: string, worktree: string | null) => void
  onChange: (runs: RunView[]) => void
  now?: () => number
  ciFixCooldownMs?: number
  rebaseRetryCooldownMs?: number
}

const dirExists = (p: string): Promise<boolean> =>
  fs.access(p).then(
    () => true,
    () => false
  )

async function pickRemote(cwd: string): Promise<string | null> {
  const r = await runGit(cwd, ['remote'], { timeoutMs: 15_000 })
  const remotes = r.code === 0 ? r.stdout.split('\n').filter(Boolean) : []
  return remotes.includes('origin') ? 'origin' : (remotes[0] ?? null)
}

async function defaultResolveBaseSha(req: {
  path: string
  base: string
  existing: boolean
}): Promise<string | null> {
  const abs = expandHome(req.path)
  if (!(await dirExists(abs))) return null
  if (!req.existing) return gitRevParse(abs, 'HEAD')
  const remote = await pickRemote(abs)
  if (remote) {
    const remoteRef = `${remote}/${req.base}`
    const mb = await gitMergeBase(abs, 'HEAD', remoteRef)
    if (mb) return mb
  }
  const localMb = await gitMergeBase(abs, 'HEAD', req.base)
  if (localMb) return localMb
  if (remote) {
    const remoteSha = await gitRevParse(abs, `${remote}/${req.base}`)
    if (remoteSha) return remoteSha
  }
  return gitRevParse(abs, req.base)
}

async function defaultRebaseWorktree(req: {
  path: string
  branch: string
  oldBaseSha: string
  defaultBranch: string
}): Promise<RebaseOntoResult> {
  const abs = expandHome(req.path)
  if (!(await dirExists(abs))) {
    return { ok: false, reason: 'error', error: 'Worktree directory does not exist' }
  }
  const remote = await pickRemote(abs)
  const onto = remote ? `${remote}/${req.defaultBranch}` : req.defaultBranch
  return gitRebaseOnto(abs, {
    onto,
    oldBase: req.oldBaseSha,
    branch: req.branch,
    ...(remote ? { fetchRemote: remote } : {})
  })
}

async function defaultRetargetPr(req: {
  path: string
  pr: TaskPr
  base: string
}): Promise<boolean> {
  const abs = expandHome(req.path)
  if (!(await dirExists(abs))) return false
  const r = await runGh(abs, ['pr', 'edit', String(req.pr.number), '--base', req.base])
  return 'out' in r
}

/** Backoff after a transient fetch/rebase error before retrying automatically. */
const REBASE_RETRY_COOLDOWN_MS = 60_000

interface Pending {
  id: string
  graph: RunGraph
  source: RunSource
  from: string
  createdAt: number
}

/** External pull requests are read again after this long. */
const PR_MAX_AGE_MS = 60_000

const ownedBy = (run: { source: RunSource }, widgetId: string): boolean =>
  run.source.kind === 'widget' && run.source.widgetId === widgetId

export class RunStore {
  private readonly runs = new Map<string, Run>()
  private readonly pending = new Map<string, Pending>()
  /** `<run>/<item>` for each item whose task is being made. */
  private readonly starting = new Set<string>()
  /** `<run>/<item>` for each item whose failing CI log is being fetched and sent. */
  private readonly fixing = new Set<string>()
  /** `<run>/<item>` for each stacked item currently running `git rebase --onto`. */
  private readonly rebasing = new Set<string>()
  /** Earliest timestamp (ms) to retry a transient rebase/fetch failure for `<run>/<item>`. */
  private readonly rebaseRetryAfter = new Map<string, number>()
  /**
   * `<run>/<item>` whose worktree was made just before the run paused, cancelled,
   * or lost `canStart()`, so its tab was never opened and it should stay ready
   * until started again.
   */
  private readonly deferred = new Set<string>()
  /** Long-running git/gh I/O detached from `this.serial`. */
  private readonly inflight = new Set<Promise<void>>()
  private readonly prs = new Map<string, { state: TaskPr['state'] | null; at: number }>()
  private readonly loaded: Promise<void>
  private chain: Promise<unknown>
  private queued = false
  private sent = ''

  constructor(private readonly opts: RunStoreOptions) {
    this.loaded = this.load()
    this.chain = this.loaded
  }

  private now(): number {
    return (this.opts.now ?? Date.now)()
  }

  /** Runs `fn` after everything already queued, so two changes never interleave. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch((err: unknown) => {
      console.warn('runs:', err)
    })
    return run
  }

  /** Checks every run again, once for any number of calls made before the check starts. */
  poke(): void {
    if (this.queued) return
    this.queued = true
    void this.serial(async () => {
      this.queued = false
      await this.evaluate()
    })
  }

  /** Waits only for the initial persisted runs load (never blocks on in-flight git/gh I/O). */
  ready(): Promise<void> {
    return this.loaded
  }

  /** Waits for every queued change, check, and in-flight I/O task. */
  async idle(): Promise<void> {
    for (;;) {
      const chain = this.chain
      const inflight = [...this.inflight]
      await chain
      if (inflight.length > 0) await Promise.all(inflight)
      if (this.chain === chain && this.inflight.size === 0) return
    }
  }

  list(): RunView[] {
    return [...this.runs.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((run) => this.view(run))
  }

  /** Every run, the ones still waiting for the user first. */
  listAll(): RunView[] {
    return [...[...this.pending.values()].map((p) => this.pendingView(p)), ...this.list()]
  }

  /** The runs a widget submitted, the ones still waiting for the user included. */
  listFor(widgetId: string): RunView[] {
    const drafts = [...this.pending.values()]
      .filter((p) => ownedBy(p, widgetId))
      .map((p) => this.pendingView(p))
    const mine = [...this.runs.values()].filter((r) => ownedBy(r, widgetId)).map((r) => r.id)
    return [...drafts, ...this.list().filter((v) => mine.includes(v.id))]
  }

  /** Whether a run has items whose pull requests Cockpit should keep reading with no window on screen. */
  needsPolling(): boolean {
    return this.list().some(
      (v) =>
        !v.cancelled &&
        v.items.some((i) => i.state.phase === 'working' || i.state.phase === 'review')
    )
  }

  /**
   * Holds a submitted run until the user confirms it in the dialog. Returns
   * the run's id, or why the graph was refused.
   */
  submit(
    raw: unknown,
    source: RunSource,
    from: string
  ): { ok: true; id: string } | { ok: false; error: string } {
    const checked = checkGraph(raw)
    if (!checked.ok) return checked
    const graph = checked.value
    const id = `r${this.now().toString(36)}${randomUUID().slice(0, 4)}`
    const p: Pending = { id, graph, source, from, createdAt: this.now() }
    this.pending.set(id, p)
    if (!this.opts.confirm(this.draft(p))) {
      this.pending.delete(id)
      return { ok: false, error: 'Open a Cockpit window to confirm the run' }
    }
    this.emit()
    return { ok: true, id }
  }

  private draft(p: Pending): RunDraft {
    return {
      id: p.id,
      title: p.graph.title,
      from: p.from,
      mode: p.graph.mode ?? 'merge',
      maxParallel: p.graph.maxParallel ?? DEFAULT_PARALLEL,
      autoFixCi: p.graph.autoFixCi ?? false,
      ...(p.graph.presetId ? { presetId: p.graph.presetId } : {}),
      ...(p.graph.repo ? { repo: p.graph.repo } : {}),
      items: startOrder(p.graph.items)
    }
  }

  discard(id: string): void {
    if (this.pending.delete(id)) this.emit()
  }

  /** Starts a submitted run with what the user chose in the dialog. */
  async confirm(req: RunStartRequest): Promise<Result> {
    const p = this.pending.get(req.id)
    if (!p) return { ok: false, error: 'That run is gone' }
    if (!RUN_MODES.includes(req.mode)) return { ok: false, error: 'Pick a mode' }
    if (
      !Number.isInteger(req.maxParallel) ||
      req.maxParallel < 1 ||
      req.maxParallel > MAX_PARALLEL
    ) {
      return { ok: false, error: `Pick from 1 to ${String(MAX_PARALLEL)} at a time` }
    }
    if (!req.presetId) return { ok: false, error: 'Pick an agent' }
    const picked = req.repo?.trim()
    const fallback = picked !== undefined && picked !== '' ? picked : p.graph.repo
    const checkouts = new Map<string, string>()
    const items: RunItem[] = []
    for (const item of p.graph.items) {
      if (item.external) {
        items.push(item)
        continue
      }
      const repo = item.repo ?? fallback
      if (!repo) return { ok: false, error: `Pick a repository for ${item.title}` }
      let main = checkouts.get(repo)
      if (!main) {
        const found = await this.opts.mainCheckout(repo)
        if (!found.ok) return { ok: false, error: found.error }
        main = found.path
        checkouts.set(repo, main)
      }
      items.push({ ...item, repo: main })
    }
    return this.serial(async (): Promise<Result> => {
      if (this.pending.get(req.id) !== p) return { ok: false, error: 'That run is gone' }
      const run: Run = {
        id: p.id,
        title: p.graph.title,
        mode: req.mode,
        maxParallel: req.maxParallel,
        autoFixCi: req.autoFixCi === true,
        presetId: req.presetId,
        items,
        records: {},
        paused: false,
        cancelled: false,
        source: p.source,
        createdAt: p.createdAt
      }
      await this.save(run)
      this.pending.delete(p.id)
      this.runs.set(run.id, run)
      this.poke()
      return { ok: true }
    })
  }

  /** Marks an item done from a widget, which may only touch the runs it submitted. */
  markDoneFor(widgetId: string, runId: string, itemId: string): Promise<Result> {
    const run = this.runs.get(runId)
    if (!run || !ownedBy(run, widgetId)) return Promise.resolve({ ok: false, error: 'No such run' })
    return this.act(runId, 'markDone', itemId)
  }

  /** An action from the Runs panel or cockpit-run. */
  act(runId: string, action: RunAction, itemId?: string): Promise<Result> {
    return this.serial(async (): Promise<Result> => {
      const run = this.runs.get(runId)
      if (!run) return { ok: false, error: 'No such run' }
      const item = itemId === undefined ? undefined : run.items.find((i) => i.id === itemId)
      if (itemId !== undefined && !item)
        return { ok: false, error: `No item ${itemId} in that run` }
      switch (action) {
        case 'pause':
          run.paused = true
          break
        case 'resume':
          run.paused = false
          break
        case 'cancel':
          run.cancelled = true
          break
        case 'toggleAutoFixCi':
          run.autoFixCi = !run.autoFixCi
          break
        case 'remove': {
          const states = itemStates(run, this.facts(run))
          if (!isFinished(run, states)) return { ok: false, error: 'Cancel the run first' }
          this.runs.delete(run.id)
          for (const key of this.deferred) {
            if (key.startsWith(`${run.id}/`)) this.deferred.delete(key)
          }
          for (const key of this.rebaseRetryAfter.keys()) {
            if (key.startsWith(`${run.id}/`)) this.rebaseRetryAfter.delete(key)
          }
          await fs.rm(this.file(run.id), { force: true })
          this.emit()
          return { ok: true }
        }
        case 'markDone': {
          if (!item) return { ok: false, error: 'Mark which item?' }
          this.deferred.delete(`${run.id}/${item.id}`)
          run.records[item.id] = { ...run.records[item.id], doneAt: this.now() }
          break
        }
        case 'startNow':
        case 'retry': {
          if (!item || item.external) return { ok: false, error: "Cockpit doesn't start that item" }
          if (run.cancelled) return { ok: false, error: 'That run was cancelled' }
          const state = itemStates(run, this.facts(run))[item.id]
          if (action === 'startNow' && state?.phase !== 'waiting' && state?.phase !== 'ready') {
            return { ok: false, error: `${item.title} has started already` }
          }
          if (action === 'retry' && state?.phase !== 'stuck') {
            return { ok: false, error: `${item.title} isn't stuck` }
          }
          const rec = { ...run.records[item.id] }
          if (state?.pr?.state === 'closed') rec.ignoredPr = state.pr.number
          delete rec.error
          run.records[item.id] = rec
          await this.save(run)
          this.launchStart(
            run,
            item,
            {
              id: item.id,
              stackedOn: rec.stackedOn ?? state?.startsOn ?? null
            },
            true
          )
          this.emit()
          return { ok: true }
        }
      }
      await this.save(run)
      this.poke()
      return { ok: true }
    })
  }

  /**
   * Reads external items' pull requests that are due, then checks the runs
   * again. Called about once a minute.
   */
  async tick(): Promise<void> {
    const now = this.now()
    const due = new Set<string>()
    for (const run of this.runs.values()) {
      if (run.cancelled) continue
      for (const item of run.items) {
        if (!item.external || !item.pr || run.records[item.id]?.doneAt !== undefined) continue
        const known = this.prs.get(item.pr)
        if (!known || now - known.at >= PR_MAX_AGE_MS) due.add(item.pr)
      }
    }
    await Promise.all(
      [...due].map(async (url) => {
        const state = await this.opts.readPr(url).catch(() => null)
        const before = this.prs.get(url)?.state ?? null
        this.prs.set(url, { state: state ?? before, at: this.now() })
      })
    )
    this.poke()
  }

  private facts(run: Run): Record<string, ItemFacts> {
    const tasks = this.opts.tasks()
    const out: Record<string, ItemFacts> = {}
    for (const item of run.items) {
      if (item.external) {
        out[item.id] = {
          task: null,
          agent: null,
          starting: false,
          prState: item.pr ? (this.prs.get(item.pr)?.state ?? null) : null
        }
        continue
      }
      const key = `${run.id}/${item.id}`
      const rec = run.records[item.id]
      const task = tasks.find((t) => t.repo === item.repo && t.branch === item.branch) ?? null
      const agent = task ? this.opts.agentIn(task.path) : null
      const hideDeferred =
        this.deferred.has(key) &&
        rec?.startedAt === undefined &&
        rec?.doneAt === undefined &&
        agent === null &&
        task?.pr === null
      out[item.id] = {
        task:
          task && !hideDeferred
            ? { path: task.path, pr: task.pr, changed: task.changed, head: task.head }
            : null,
        agent: hideDeferred ? null : agent,
        starting: this.starting.has(key),
        rebasing: this.rebasing.has(key),
        prState: null
      }
    }
    return out
  }

  private async evaluate(): Promise<void> {
    if (!this.opts.scanned()) return
    for (const run of this.runs.values()) {
      if (run.cancelled) continue
      let changed = false
      let facts = this.facts(run)
      let states = itemStates(run, facts)
      for (const item of run.items) {
        const key = `${run.id}/${item.id}`
        const rec = run.records[item.id] ?? {}
        const s = states[item.id]
        // An item stays done after its worktree is removed.
        if (s?.phase === 'done' && rec.doneAt === undefined) {
          this.deferred.delete(key)
          run.records[item.id] = { ...rec, doneAt: this.now() }
          changed = true
        } else if (!item.external && rec.doneAt === undefined && facts[item.id]?.task) {
          if (rec.startedAt === undefined && rec.error === undefined) {
            // Started by hand, or before Cockpit quit without saving.
            this.deferred.delete(key)
            run.records[item.id] = { ...rec, startedAt: this.now() }
            changed = true
          } else if (
            rec.error !== undefined &&
            (facts[item.id]?.agent !== null || s?.phase === 'review')
          ) {
            // Started manually or opened a new PR after an earlier open() failure.
            this.deferred.delete(key)
            const next = { ...rec, startedAt: rec.startedAt ?? this.now() }
            delete next.error
            run.records[item.id] = next
            changed = true
          }
        }
      }
      if (changed) {
        await this.save(run)
        facts = this.facts(run)
        states = itemStates(run, facts)
      }
      if (!run.paused) {
        const now = this.now()
        for (const candidate of nextToRebase(run, states, facts)) {
          const key = `${run.id}/${candidate.item.id}`
          if ((this.rebaseRetryAfter.get(key) ?? 0) > now) continue
          this.launchRebase(run, candidate)
        }
      }
      if (run.paused || !this.opts.canStart()) continue
      for (const pick of nextToStart(run, states)) {
        const item = run.items.find((i) => i.id === pick.id)
        if (item && !item.external) this.launchStart(run, item, pick, false)
      }
      if (run.autoFixCi && this.opts.readPrDetail) {
        const cooldown = this.opts.ciFixCooldownMs ?? CI_FIX_COOLDOWN_MS
        for (const item of nextToFixCi(run, states, this.now(), cooldown)) {
          const s = states[item.id]
          if (s) this.launchFixCi(run, item, s)
        }
      }
    }
    this.emit()
  }

  /** Launches a detached `git rebase --onto` for a stacked item whose lower PR merged. */
  private launchRebase(run: Run, candidate: RebaseCandidate): void {
    const key = `${run.id}/${candidate.item.id}`
    if (this.rebasing.has(key)) return
    this.rebasing.add(key)
    this.emit()
    this.track(this.runRebase(run, candidate, key))
  }

  /**
   * Runs `git rebase --onto` outside `this.serial` so slow git fetches never
   * block the run store, retargets any open PR base, and commits the updated
   * `baseSha` or aborted conflict notice under lock.
   */
  private async runRebase(run: Run, candidate: RebaseCandidate, key: string): Promise<void> {
    let targetBranch = 'main'
    let res: RebaseOntoResult
    try {
      const liveAgent = this.opts.agentIn(candidate.path)
      if (liveAgent === 'working' || liveAgent === 'needs-input') {
        res = { ok: false, reason: 'dirty', error: 'Agent is actively working' }
      } else {
        targetBranch =
          (await this.opts.defaultBranch(candidate.item.repo ?? '').catch(() => null)) ?? 'main'
        const rebase = this.opts.rebaseWorktree ?? defaultRebaseWorktree
        res = await rebase({
          path: candidate.path,
          repo: candidate.item.repo ?? '',
          branch: candidate.item.branch,
          oldBaseSha: candidate.oldBaseSha,
          defaultBranch: targetBranch
        })
      }
    } catch (err) {
      res = {
        ok: false,
        reason: 'error',
        error: err instanceof Error ? err.message : String(err)
      }
    }

    if (res.ok && candidate.pr && candidate.pr.base !== targetBranch) {
      const retarget = this.opts.retargetPr ?? defaultRetargetPr
      await retarget({
        path: candidate.path,
        pr: candidate.pr,
        base: targetBranch
      }).catch(() => false)
    }

    await this.serial(async () => {
      try {
        if (this.runs.get(run.id) !== run || run.cancelled) return
        const cur = run.records[candidate.item.id]
        if (cur?.doneAt !== undefined) return
        if (res.ok) {
          this.rebaseRetryAfter.delete(key)
          run.records[candidate.item.id] = {
            ...cur,
            baseSha: res.newBaseSha,
            rebase: {
              status: 'rebased',
              onto: targetBranch,
              ontoSha: res.newBaseSha,
              fromItem: candidate.fromItem,
              at: this.now()
            }
          }
          await this.save(run)
          this.opts.notify(
            `Rebased ${candidate.item.title}`,
            `Updated ${candidate.item.branch} onto ${targetBranch}.`,
            candidate.path
          )
        } else if (res.reason === 'dirty' || res.reason === 'in-progress') {
          // Worktree became dirty or busy right before rebase: defer silently until clean/idle.
          return
        } else if (res.reason === 'conflict') {
          const headSha =
            this.opts
              .tasks()
              .find((t) => t.repo === candidate.item.repo && t.branch === candidate.item.branch)
              ?.head ?? undefined
          run.records[candidate.item.id] = {
            ...cur,
            rebase: {
              status: 'conflict',
              onto: targetBranch,
              ...(headSha ? { headSha } : {}),
              fromItem: candidate.fromItem,
              error: res.error,
              at: this.now()
            }
          }
          await this.save(run)
          this.opts.notify(
            `Rebase conflict on ${candidate.item.title}`,
            `Aborted rebase onto ${targetBranch}: ${res.error}`,
            candidate.path
          )
        } else {
          const cooldown = this.opts.rebaseRetryCooldownMs ?? REBASE_RETRY_COOLDOWN_MS
          this.rebaseRetryAfter.set(key, this.now() + cooldown)
          console.warn(`runs: rebase ${candidate.item.branch} deferred: ${res.error}`)
        }
      } finally {
        this.rebasing.delete(key)
        this.emit()
      }
    })
  }

  private track(p: Promise<void>): void {
    const tracked = p
      .catch((err: unknown) => {
        console.warn('runs:', err)
      })
      .finally(() => {
        this.inflight.delete(tracked)
      })
    this.inflight.add(tracked)
  }

  /** Starts a detached CI auto-fix fetch so slow `gh` I/O never blocks `this.serial`. */
  private launchFixCi(run: Run, item: TaskItem, s: ItemState): void {
    if (!s.path || !s.pr || !this.opts.readPrDetail) return
    const key = `${run.id}/${item.id}`
    if (this.fixing.has(key)) return
    this.fixing.add(key)
    const worktree = s.path
    const prUrl = s.pr.url
    const prNumber = s.pr.number
    const prHead = s.pr.head
    const readPrDetail = this.opts.readPrDetail
    this.track(this.runFixCi(run, item, { key, worktree, prUrl, prNumber, prHead, readPrDetail }))
  }

  /** Fetches a failing check's log tail outside `this.serial`, then re-checks state before sending. */
  private async runFixCi(
    run: Run,
    item: TaskItem,
    ctx: {
      key: string
      worktree: string
      prUrl: string
      prNumber: number
      prHead: string
      readPrDetail: NonNullable<RunStoreOptions['readPrDetail']>
    }
  ): Promise<void> {
    let detail: PrDetail | null = null
    let failed: PrDetail['checks'][number] | undefined
    let log: string | null = null
    try {
      detail = await ctx.readPrDetail(ctx.prUrl).catch(() => null)
      if (detail?.state === 'open') {
        failed = detail.checks.find((c) => c.state === 'failing')
        const jobId = failed?.jobId ?? null
        if (jobId !== null && this.opts.readCheckLog) {
          log = (await this.opts.readCheckLog(ctx.prUrl, jobId).catch(() => null)) ?? null
        }
      }
    } catch {
      detail = null
      failed = undefined
    }

    await this.serial(async () => {
      try {
        if (this.runs.get(run.id) !== run) return
        if (!detail || !failed) return
        if (run.cancelled || run.paused || !run.autoFixCi || !this.opts.canStart()) return
        const live = itemStates(run, this.facts(run))[item.id]
        if (
          live?.phase !== 'review' ||
          live.path !== ctx.worktree ||
          live.pr?.state !== 'open' ||
          live.pr.checks !== 'failing' ||
          live.pr.head !== ctx.prHead ||
          live.agent === 'working' ||
          live.agent === 'needs-input'
        ) {
          return
        }
        const cooldown = this.opts.ciFixCooldownMs ?? CI_FIX_COOLDOWN_MS
        const prev = run.records[item.id]?.ciFix
        if (prev?.sha === ctx.prHead) {
          if (prev.attempts >= MAX_CI_FIX_ATTEMPTS) return
          if (prev.lastAt !== undefined && this.now() - prev.lastAt < cooldown) return
        }
        const prompt = checkPrompt(detail, failed, log)
        const delivered =
          (this.opts.sendToWorktree?.(ctx.worktree, prompt) ?? false) ||
          this.opts.open({
            path: ctx.worktree,
            presetId: item.presetId ?? run.presetId,
            prompt
          })
        if (!delivered) return
        const attempts = prev?.sha === ctx.prHead ? prev.attempts + 1 : 1
        run.records[item.id] = {
          ...run.records[item.id],
          ciFix: { sha: ctx.prHead, attempts, lastAt: this.now() }
        }
        await this.save(run)
        this.opts.notify(
          `Auto-fixing CI for ${item.title}`,
          `${failed.name} failed on #${String(ctx.prNumber)} (attempt ${String(attempts)}/${String(MAX_CI_FIX_ATTEMPTS)}).`,
          ctx.worktree
        )
        this.emit()
      } finally {
        this.fixing.delete(ctx.key)
      }
    })
  }

  /** Launches worktree creation outside `this.serial` so controls stay responsive. */
  private launchStart(run: Run, item: TaskItem, pick: Start, manual: boolean): void {
    const key = `${run.id}/${item.id}`
    if (this.starting.has(key)) return
    this.deferred.delete(key)
    this.starting.add(key)
    const below = pick.stackedOn ? run.items.find((i) => i.id === pick.stackedOn) : undefined
    const base = below && !below.external ? below.branch : undefined
    this.track(this.runStart(run, item, pick, base, manual))
  }

  /** Makes the item's task outside `this.serial`, then commits state and opens its agent under lock. */
  private async runStart(
    run: Run,
    item: TaskItem,
    pick: Start,
    base: string | undefined,
    manual: boolean
  ): Promise<void> {
    const key = `${run.id}/${item.id}`
    let made: NewTaskResult
    try {
      made = await this.opts.create({
        repo: item.repo ?? '',
        branch: item.branch,
        ...(base ? { base } : {})
      })
    } catch (err) {
      made = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    let targetBranch: string | undefined
    if (made.ok && !base && (!made.existing || this.opts.agentIn(made.path) === null)) {
      try {
        targetBranch = (await this.opts.defaultBranch(item.repo ?? '')) ?? 'the default branch'
      } catch {
        targetBranch = 'the default branch'
      }
    }

    let baseSha: string | null = null
    if (made.ok && pick.stackedOn && base) {
      const resolveBase = this.opts.resolveBaseSha ?? defaultResolveBaseSha
      baseSha = await resolveBase({
        path: made.path,
        repo: item.repo ?? '',
        branch: item.branch,
        base,
        existing: made.existing
      }).catch(() => null)
    }

    const stillPresent = await this.serial(async (): Promise<boolean> => {
      try {
        if (this.runs.get(run.id) !== run) return false
        if (!made.ok) {
          if (run.cancelled) return true
          const rec: ItemRecord = { ...run.records[item.id], error: made.error }
          if (pick.stackedOn) rec.stackedOn = pick.stackedOn
          run.records[item.id] = rec
          await this.save(run)
          this.opts.notify(`Couldn't start ${item.title}`, made.error, null)
          return true
        }

        if (
          run.cancelled ||
          run.records[item.id]?.doneAt !== undefined ||
          !this.opts.canStart() ||
          (!manual && run.paused)
        ) {
          if (
            run.records[item.id]?.doneAt === undefined &&
            run.records[item.id]?.startedAt === undefined &&
            this.opts.agentIn(made.path) === null
          ) {
            this.deferred.add(key)
          }
          return true
        }

        if (!made.existing || this.opts.agentIn(made.path) === null) {
          const to = base ?? targetBranch ?? 'the default branch'
          const opened = this.opts.open({
            path: made.path,
            presetId: item.presetId ?? run.presetId,
            prompt: promptFor(item, to)
          })
          if (!opened) {
            const err = "Couldn't open a tab for this item"
            const rec: ItemRecord = { ...run.records[item.id], error: err }
            if (pick.stackedOn) rec.stackedOn = pick.stackedOn
            if (baseSha && !rec.baseSha) rec.baseSha = baseSha
            run.records[item.id] = rec
            await this.save(run)
            this.opts.notify(`Couldn't start ${item.title}`, err, made.path)
            return true
          }
        }

        const rec: ItemRecord = { ...run.records[item.id], startedAt: this.now() }
        if (pick.stackedOn) rec.stackedOn = pick.stackedOn
        if (baseSha && (!rec.baseSha || !made.existing)) rec.baseSha = baseSha
        delete rec.error
        run.records[item.id] = rec
        await this.save(run)
        const titles = item.after.map((a) => run.items.find((i) => i.id === a)?.title ?? a)
        this.opts.notify(
          `Started ${item.title}`,
          titles.length > 0 ? `It was waiting on ${titles.join(', ')}.` : run.title,
          made.path
        )
        return true
      } finally {
        this.starting.delete(key)
        this.emit()
      }
    })
    if (stillPresent) this.poke()
  }

  private view(run: Run): RunView {
    const states = itemStates(run, this.facts(run))
    return this.viewOf(run, states, false)
  }

  private pendingView(p: Pending): RunView {
    const states: Record<string, ItemState> = {}
    for (const item of p.graph.items) {
      states[item.id] = {
        phase: 'waiting',
        waitingOn: item.external ? [] : item.after,
        startsOn: null,
        agent: null,
        path: null,
        pr: null,
        mergedInto: null,
        baseMerged: false,
        rebase: null,
        reason: null,
        ciFix: null
      }
    }
    const d = this.draft(p)
    return this.viewOf(
      {
        id: p.id,
        title: d.title,
        mode: d.mode,
        maxParallel: d.maxParallel,
        autoFixCi: d.autoFixCi,
        presetId: d.presetId ?? '',
        items: p.graph.items,
        records: {},
        paused: false,
        cancelled: false,
        source: p.source,
        createdAt: p.createdAt
      },
      states,
      true
    )
  }

  private viewOf(run: Run, states: Record<string, ItemState>, pending: boolean): RunView {
    const { done, total } = progress(states)
    return {
      id: run.id,
      title: run.title,
      pending,
      mode: run.mode,
      maxParallel: run.maxParallel,
      autoFixCi: run.autoFixCi,
      presetId: run.presetId,
      paused: run.paused,
      cancelled: run.cancelled,
      finished: !pending && isFinished(run, states),
      done,
      total,
      createdAt: run.createdAt,
      items: startOrder(run.items).flatMap((item) => {
        const state = states[item.id]
        return state ? [{ ...item, state }] : []
      })
    }
  }

  private emit(): void {
    const views = this.list()
    const json = JSON.stringify([views, this.pending.size])
    if (json === this.sent) return
    this.sent = json
    this.opts.onChange(views)
  }

  private file(id: string): string {
    return path.join(this.opts.dir, `${id}.json`)
  }

  private async save(run: Run): Promise<void> {
    await fs.mkdir(this.opts.dir, { recursive: true, mode: 0o700 })
    const file = this.file(run.id)
    const tmp = `${file}.${process.pid.toString()}.${randomUUID()}.tmp`
    try {
      await fs.writeFile(tmp, JSON.stringify({ version: RUN_VERSION, ...run }, null, 2) + '\n', {
        mode: 0o600
      })
      await fs.rename(tmp, file)
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined)
      throw err
    }
  }

  private async load(): Promise<void> {
    let names: string[]
    try {
      names = await fs.readdir(this.opts.dir)
    } catch {
      return
    }
    for (const name of names) {
      const id = name.endsWith('.json') ? name.slice(0, -'.json'.length) : ''
      if (!isRunId(id)) continue
      try {
        const run = readRun(JSON.parse(await fs.readFile(this.file(id), 'utf8')))
        if (run?.id === id) this.runs.set(id, run)
        else console.warn(`runs: skipped ${name}, which this version of Cockpit can't read`)
      } catch (err) {
        console.warn(`runs: could not read ${name}:`, err)
      }
    }
    if (this.runs.size > 0) this.emit()
  }
}

const RUN_DONE_PATH = /^\/v1\/runs\/([^/]+)\/items\/([^/]+)\/done$/

/** Answers cockpit-run's requests on the event socket. */
export function runRequests(store: RunStore): RunRequestHandler {
  return async ({ method, path: url, body }) => {
    if (url === '/v1/runs' && method === 'GET') {
      return { status: 200, text: formatRuns(store.listAll()) }
    }
    if (url === '/v1/runs' && method === 'POST') {
      let graph: unknown
      try {
        graph = JSON.parse(body)
      } catch {
        return { status: 400, text: "cockpit-run: the run isn't JSON\n" }
      }
      const sub = store.submit(graph, { kind: 'script' }, 'cockpit-run')
      return sub.ok
        ? { status: 200, text: `Submitted run ${sub.id}. Confirm it in Cockpit to start it.\n` }
        : { status: 400, text: `cockpit-run: ${sub.error}\n` }
    }
    const done = RUN_DONE_PATH.exec(url)
    if (done && method === 'POST') {
      const runId = done[1] ?? ''
      const itemId = done[2] ?? ''
      const r = await store.act(runId, 'markDone', itemId)
      return r.ok
        ? { status: 200, text: `Marked ${itemId} done.\n` }
        : { status: 404, text: `cockpit-run: ${r.error}\n` }
    }
    return { status: 404, text: 'cockpit-run: Cockpit has no such request\n' }
  }
}

/** `cockpit-run list` output: each run, then each of its items with its state. */
export function formatRuns(views: readonly RunView[]): string {
  if (views.length === 0) return 'No runs.\n'
  const lines: string[] = []
  for (const v of views) {
    const status = v.pending
      ? 'waiting for you to confirm it'
      : v.cancelled
        ? 'cancelled'
        : v.paused
          ? 'paused'
          : `${String(v.done)}/${String(v.total)} done`
    lines.push(`${v.id}  ${v.title} (${v.mode}, ${status})`)
    const width = Math.max(...v.items.map((i) => i.id.length))
    for (const i of v.items) {
      const pr = i.state.pr ? ` #${String(i.state.pr.number)}` : ''
      const waits = i.state.phase === 'waiting' && i.state.waitingOn.length > 0
      const note = waits ? ` (waits on ${i.state.waitingOn.join(', ')})` : ''
      lines.push(`  ${i.id.padEnd(width)}  ${i.state.phase.padEnd(7)}  ${i.title}${pr}${note}`)
    }
  }
  return lines.join('\n') + '\n'
}
