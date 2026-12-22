// Keeps every agent turn's snapshots: the checkout's files when the turn
// started and when it ended. A turn is a stretch of work between two times
// the agent is at its prompt, as the status tracker sees it, so this works
// the same for Claude Code, Codex, and Antigravity CLI. Two agents in one
// checkout share its files, so each one's turn shows what both did meanwhile.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  MAX_TURNS,
  turnLabel,
  type RestorePlan,
  type RestoreResult,
  type TurnInfo
} from '@shared/turns'
import { agentName, onTurn, type PaneStatus } from './agents/tracker'
import { processAlive } from './agents/server'
import { abbreviateHome } from './paths'
import {
  applyRestore,
  currentBranch,
  midMerge,
  openRepo,
  planRestore,
  pruneStore,
  snapshotStat,
  storeSize,
  takeSnapshot,
  type Exact,
  type Repo,
  type Snapshot,
  type Taken,
  type TakeOptions
} from './snapshots'

/** Longest prompt text kept to name a turn with. */
const MAX_LABEL = 200
/** A checkout that git takes too long to read this often in a row is left alone for a while. */
const MAX_SLOW = 2
const SLOW_PAUSE_MS = 10 * 60_000
/** Room one checkout's copies may take before the oldest turns' go. */
const MAX_STORE = 500 * 1024 * 1024
/** How often the question is asked again because files changed while it was up. */
const MAX_ASKS = 3

export interface TurnsOptions {
  /** Where snapshots are kept: ~/.cockpit/turns. */
  dir: string
  /** config.json's `turns`. */
  enabled: () => boolean
  /** The directory a pane's agent works in; null for a remote pane. */
  cwd: (paneId: string) => Promise<string | null>
  /** The pane's name for the list, or null while it isn't known. */
  name: (paneId: string) => string | null
  /** A turn was added or changed. */
  onChange: (turn: TurnInfo) => void
  pid?: number
  maxStore?: number
  maxFiles?: number
}

interface Turn {
  info: TurnInfo
  repo: Repo | null
  before: Snapshot | null
  after: Snapshot | null
  /** The snapshot from before is in, or there won't be one. */
  started: Promise<void>
  /** The files as they were when the agent looked done, until it's clear whether it was. */
  mark: Promise<Taken | null> | null
  /** The turn that ended as this one began, whose files after it are this one's from before. */
  follows: Turn | null
}

/** What a turn's diff is between, with the git environment that can read it. */
export interface TurnRange {
  repo: Repo
  from: string
  to: string
  label: string
}

/** What the user is asked before files are put back. */
export interface RestoreQuestion {
  turn: TurnInfo
  plan: RestorePlan
  /** Turns in the checkout that started later, whose changes go too. */
  later: number
  /** The branch checked out now, when it isn't the one the turn started on. */
  movedTo: string | null
}

const oneLine = (s: string): string => {
  const line = s.replace(/\s+/g, ' ').trim()
  return line.length > MAX_LABEL ? `${line.slice(0, MAX_LABEL - 1)}…` : line
}

/** Whether everything in `plan` was in `shown`, which the user agreed to. */
const covers = (shown: RestorePlan, plan: RestorePlan): boolean =>
  plan.write.every((p) => shown.write.includes(p)) &&
  plan.remove.every((p) => shown.remove.includes(p))

export class Turns {
  private readonly turns: Turn[] = []
  /** The turn each pane is on. */
  private readonly open = new Map<string, Turn>()
  /** The turn that ended just now, for one that begins at the same moment. */
  private ending: Turn | null = null
  /** Every checkout a turn ran in, by its root. */
  private readonly repos = new Map<string, Repo>()
  /** What reads or writes a checkout goes one at a time, by its root. */
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly last = new Map<string, Snapshot>()
  /** How often in a row reading a checkout took too long, and when it last did. */
  private readonly slow = new Map<string, { times: number; at: number }>()
  /** Turns being read right now. */
  private readonly pending = new Set<Promise<void>>()
  /** One folder per process, so a second Cockpit doesn't delete this one's. */
  private readonly store: string

  constructor(private readonly opts: TurnsOptions) {
    this.store = path.join(opts.dir, String(opts.pid ?? process.pid))
  }

  /** Deletes what earlier runs left: their turns went when they quit. */
  async cleanUp(): Promise<void> {
    const names = await fs.readdir(this.opts.dir).catch(() => [])
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue
      const dir = path.join(this.opts.dir, name)
      // A folder with this process's id is from a process that had it before.
      if ((dir === this.store && this.turns.length === 0) || !processAlive(Number(name))) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }

  list(): TurnInfo[] {
    return this.turns.map((t) => ({ ...t.info }))
  }

  statusChanged(paneId: string, prev: PaneStatus | null, next: PaneStatus): void {
    const was = prev !== null && onTurn(prev)
    const is = onTurn(next)
    if (is && !was && next.agent !== null) this.begin(paneId, next)
    else if (was && !is) this.finish(paneId, next.lastTurn)
  }

  /**
   * The agent looks done, but that takes a moment to be sure of (see
   * stopGate.ts), and by then it may be changing files for the next prompt.
   * So they're read now, in case.
   */
  maybeDone(paneId: string): void {
    const turn = this.open.get(paneId)
    if (!turn) return
    turn.mark = turn.started.then(() =>
      turn.repo && turn.before ? this.take(turn.repo, { since: turn.before }) : null
    )
    this.waitFor(turn.mark)
  }

  /** It wasn't done after all, and goes on with the same turn. */
  wentOn(paneId: string): void {
    const turn = this.open.get(paneId)
    if (turn) turn.mark = null
  }

  /** The agent was sent a prompt, which names the turn it started. */
  prompted(paneId: string, text: string): void {
    const turn = this.open.get(paneId)
    if (turn?.info.prompt !== null) return
    turn.info.prompt = oneLine(text) || null
    if (turn.repo) this.changed(turn)
  }

  /** The pane is gone. What its last turn did can still be looked at and undone. */
  removed(paneId: string): void {
    if (this.open.has(paneId)) this.finish(paneId, 'stopped')
  }

  get(id: string): TurnInfo | null {
    const turn = this.turns.find((t) => t.info.id === id)
    return turn ? { ...turn.info } : null
  }

  /** What a turn's diff is between. A running one goes up to the files as they are now. */
  async range(id: string): Promise<TurnRange | { error: string }> {
    const turn = this.turns.find((t) => t.info.id === id)
    if (!turn) return { error: 'That turn is from before Cockpit was restarted' }
    await turn.started
    if (!turn.repo || !turn.before) return { error: turn.info.error ?? 'Its files were not kept' }
    let { after } = turn
    if (!after) {
      const now = await this.take(turn.repo, { since: turn.before })
      if (!now.ok) return { error: now.error }
      after = now.snapshot
    }
    return {
      repo: turn.repo,
      from: turn.before.tree,
      to: after.tree,
      label: turn.info.kind === 'restore' ? 'before the restore' : 'before the turn'
    }
  }

  /**
   * Puts a checkout's files back to how they were before a turn. Only files
   * change: HEAD, the branch, and what's staged stay. The files as they are
   * now are kept first, as an entry of their own that can be put back too.
   */
  async restore(
    id: string,
    ask: (question: RestoreQuestion) => Promise<boolean>
  ): Promise<RestoreResult> {
    const fail = (error: string): RestoreResult => ({ ok: false, error })
    const turn = this.turns.find((t) => t.info.id === id)
    if (!turn) return fail('That turn is from before Cockpit was restarted')
    await turn.started
    const { repo, before } = turn
    if (!repo || !before) return fail(turn.info.error ?? 'Its files were not kept')

    // The question may be up for a while, so the plan is made again after it.
    // The user is asked again if that found more to overwrite or delete.
    let agreed: RestorePlan | null = null
    for (let asks = 0; ; asks++) {
      const found = await this.serial(repo.root, async () => {
        const now = await this.lookAt(turn, repo, before)
        if (typeof now === 'string') return fail(now)
        const { plan } = now
        if (agreed && covers(agreed, plan)) return this.putBack(turn, repo, before, now)
        return plan
      })
      if ('ok' in found) return found
      if (asks === MAX_ASKS) return fail('Files there keep changing, so nothing was put back')
      const branch = await currentBranch(repo)
      const yes = await ask({
        turn: { ...turn.info },
        plan: found,
        later: this.turns.filter((t) => t.repo === repo && t.info.startedAt > turn.info.startedAt)
          .length,
        movedTo: branch !== turn.info.branch ? (branch ?? 'a detached HEAD') : null
      })
      if (!yes) return { ok: false, cancelled: true, error: 'Cancelled' }
      agreed = found
    }
  }

  /** What putting the files back would do now, or why it can't be done. */
  private async lookAt(
    turn: Turn,
    repo: Repo,
    before: Snapshot
  ): Promise<{ now: Snapshot; plan: RestorePlan } | string> {
    const busy = [...this.open.values()].find((t) => t.repo === repo)
    if (busy) {
      return `${busy.info.name} is working in this checkout. Let it finish or stop it first.`
    }
    if (await midMerge(repo)) {
      return 'A merge, rebase, or cherry-pick is in progress there. Finish it first.'
    }
    const now = await this.read(repo, { since: before, always: true })
    if (!now.ok) {
      if (now.lost) this.lost(turn)
      return now.error
    }
    const plan = await planRestore(repo, now.snapshot, before)
    if (!plan) {
      this.lost(turn)
      return "Git couldn't read the files from before the turn"
    }
    if (plan.write.length + plan.remove.length > 0) return { now: now.snapshot, plan }
    return plan.blocked.length > 0
      ? "There's no exact copy of what differs from before the turn, so it's left alone"
      : 'The files are already as they were before that turn'
  }

  /** There's nothing left to put the turn's files back from. */
  private lost(turn: Turn): void {
    turn.info.restorable = false
    this.changed(turn)
  }

  private async putBack(
    turn: Turn,
    repo: Repo,
    before: Snapshot,
    { now, plan }: { now: Snapshot; plan: RestorePlan }
  ): Promise<RestoreResult> {
    const entry = this.add({
      kind: 'restore',
      paneId: turn.info.paneId,
      agent: null,
      name: turn.info.name,
      prompt: (turn.info.kind === 'restore'
        ? `Undid: ${turnLabel(turn.info)}`
        : `Put back the files from before "${turnLabel(turn.info)}"`
      ).slice(0, MAX_LABEL),
      root: turn.info.root,
      branch: await currentBranch(repo),
      restorable: true
    })
    entry.repo = repo
    entry.before = now
    try {
      const { had, failed } = await applyRestore(repo, before, plan)
      // With an exact copy of every file it touched, so it can be undone.
      const saved = [...had].filter((e): e is [string, Exact] => e[1] !== null)
      entry.before = { ...now, exact: new Map([...now.exact, ...saved]) }
      entry.info.end = failed.length > 0 ? 'failed' : 'done'
      await this.settle(entry, repo, await this.read(repo, { since: entry.before, always: true }))
      const files = plan.write.length + plan.remove.length - failed.length
      return { ok: true, files, blocked: plan.blocked.length, failed }
    } finally {
      entry.info.endedAt ??= Date.now()
      entry.info.end ??= 'failed'
      this.changed(entry)
    }
  }

  /** Resolves once every turn so far has been read (tests). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all(this.pending)
  }

  private begin(paneId: string, status: PaneStatus): void {
    if (!this.opts.enabled()) return
    const turn: Turn = {
      info: {
        id: randomUUID(),
        kind: 'turn',
        paneId,
        agent: status.agent,
        name: this.opts.name(paneId) ?? agentName(status.agent),
        prompt: null,
        root: '',
        branch: null,
        startedAt: Date.now(),
        endedAt: null,
        end: null,
        stat: null,
        skipped: 0,
        error: null,
        restorable: false
      },
      repo: null,
      before: null,
      after: null,
      started: Promise.resolve(),
      mark: null,
      follows: this.ending?.info.paneId === paneId ? this.ending : null
    }
    this.open.set(paneId, turn)
    this.track(turn, () => this.start(turn))
  }

  /** Runs the next step of reading a turn, after the one before it. */
  private track(turn: Turn, step: () => Promise<void>): void {
    const run = turn.started.then(step).catch((err: unknown) => {
      turn.info.error = err instanceof Error ? err.message : String(err)
      this.changed(turn)
    })
    turn.started = run
    this.waitFor(run)
  }

  /** Has `idle` wait for it. */
  private waitFor(step: Promise<unknown>): void {
    const run = step.then(
      () => undefined,
      () => undefined
    )
    this.pending.add(run)
    void run.then(() => this.pending.delete(run))
  }

  private async start(turn: Turn): Promise<void> {
    const cwd = await this.opts.cwd(turn.info.paneId)
    const opened = cwd ? await openRepo(cwd, this.store) : null
    // Outside a repository there's nothing to compare, so the turn isn't listed.
    if (!opened) return
    const repo = this.repos.get(opened.root) ?? opened
    this.repos.set(repo.root, repo)
    turn.repo = repo
    turn.info.root = abbreviateHome(repo.root)
    this.keep(turn)
    const { follows } = turn
    turn.follows = null
    const files = async (): Promise<Taken> => {
      const mark = follows?.repo === repo ? await follows.mark : null
      return mark?.ok ? mark : this.take(repo)
    }
    const [t, branch] = await Promise.all([files(), currentBranch(repo)])
    turn.info.branch = branch
    if (t.ok) {
      turn.before = t.snapshot
      turn.info.skipped = t.snapshot.skipped.size
      turn.info.restorable = true
    } else turn.info.error = t.error
    this.changed(turn)
  }

  private finish(paneId: string, end: PaneStatus['lastTurn']): void {
    const turn = this.open.get(paneId)
    if (!turn) return
    this.open.delete(paneId)
    // The next one can begin at this very moment, and only then goes on from its files.
    this.ending = turn
    queueMicrotask(() => {
      this.ending = null
    })
    turn.info.name = this.opts.name(paneId) ?? turn.info.name
    turn.info.endedAt = Date.now()
    turn.info.end = end ?? 'stopped'
    this.track(turn, async () => {
      const { repo, before } = turn
      if (!repo) return
      this.changed(turn)
      if (before) {
        const mark = await turn.mark
        await this.settle(turn, repo, mark?.ok ? mark : await this.take(repo, { since: before }))
      }
      this.changed(turn)
      await this.trim(repo)
    })
  }

  /** Takes in the snapshot from after, and counts what changed. */
  private async settle(turn: Turn, repo: Repo, taken: Taken): Promise<void> {
    if (!taken.ok) {
      turn.info.error = taken.error
      if (taken.lost) turn.info.restorable = false
      return
    }
    turn.after = taken.snapshot
    turn.info.skipped = taken.snapshot.skipped.size
    if (!turn.before) return
    turn.info.stat = await snapshotStat(repo, turn.before.tree, taken.snapshot.tree)
    if (!turn.info.stat) turn.info.error = "Git couldn't compare the files"
  }

  /** Runs `step` after whatever else reads or writes the checkout. */
  private serial<T>(root: string, step: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(root) ?? Promise.resolve()).then(step, step)
    this.chains.set(root, next)
    return next
  }

  private take(repo: Repo, opts: TakeOptions = {}): Promise<Taken> {
    return this.serial(repo.root, () => this.read(repo, opts))
  }

  /** `always`: even when reading this checkout has been too slow lately, since the user asked. */
  private async read(
    repo: Repo,
    { since, always = false }: TakeOptions & { always?: boolean }
  ): Promise<Taken> {
    const { root } = repo
    const slow = this.slow.get(root)
    if (!always && slow && slow.times >= MAX_SLOW && Date.now() - slow.at < SLOW_PAUSE_MS) {
      return { ok: false, slow: true, error: 'Git takes too long to read this checkout' }
    }
    const opts: TakeOptions = {
      ...(since ? { since } : {}),
      ...(this.opts.maxFiles === undefined ? {} : { maxFiles: this.opts.maxFiles }),
      ...(this.last.has(root) ? { last: this.last.get(root) } : {})
    }
    let taken = await takeSnapshot(repo, opts)
    // Files that come and go while git reads can trip it up once.
    if (!taken.ok && !taken.slow) taken = await takeSnapshot(repo, opts)
    if (taken.ok) {
      this.slow.delete(root)
      this.last.set(root, taken.snapshot)
    } else if (taken.slow) this.slow.set(root, { times: (slow?.times ?? 0) + 1, at: Date.now() })
    return taken
  }

  /** Lets go of the oldest turns' files once a checkout's copies take too much room. */
  private trim(repo: Repo): Promise<void> {
    const max = this.opts.maxStore ?? MAX_STORE
    // Git's compressed copy of a file and the exact one take at most twice its size.
    if (repo.copied * 2 <= max) return Promise.resolve()
    return this.serial(repo.root, async () => {
      for (;;) {
        const held = this.turns.filter((t) => t.repo === repo && t.before)
        const last = this.last.get(repo.root)
        await pruneStore(repo, [
          ...held.flatMap((t) => [t.before, t.after]).filter((s) => s !== null),
          ...(last ? [last] : [])
        ])
        const size = await storeSize(repo)
        repo.copied = size / 2
        const old = held.filter((t) => t.info.endedAt !== null).slice(0, held.length >> 1)
        if (size <= max || old.length === 0) return
        for (const turn of old) {
          turn.before = null
          turn.after = null
          turn.info.restorable = false
          turn.info.error = 'Its files are gone, to make room for newer turns'
          this.changed(turn)
        }
      }
    })
  }

  private add(
    info: Pick<
      TurnInfo,
      'kind' | 'paneId' | 'agent' | 'name' | 'prompt' | 'root' | 'branch' | 'restorable'
    >
  ): Turn {
    const turn: Turn = {
      info: {
        ...info,
        id: randomUUID(),
        startedAt: Date.now(),
        endedAt: null,
        end: null,
        stat: null,
        skipped: 0,
        error: null
      },
      repo: null,
      before: null,
      after: null,
      started: Promise.resolve(),
      mark: null,
      follows: null
    }
    this.keep(turn)
    return turn
  }

  private keep(turn: Turn): void {
    this.turns.push(turn)
    if (this.turns.length > MAX_TURNS) this.turns.splice(0, this.turns.length - MAX_TURNS)
    this.changed(turn)
  }

  private changed(turn: Turn): void {
    if (this.turns.includes(turn)) this.opts.onChange({ ...turn.info })
  }
}
