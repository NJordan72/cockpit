import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import type { RestorePlan, RestoreResult, TurnInfo } from '@shared/turns'
import type { PaneStatus } from './agents/tracker'
import {
  leftOut,
  openRepo,
  parseNumstat,
  parseRaw,
  pickUntracked,
  planRestore,
  takeSnapshot,
  type Snapshot
} from './snapshots'
import { Turns, type RestoreQuestion } from './turns'

// Each test runs git dozens of times, which takes a while on a busy machine.
setDefaultTimeout(30_000)

let base: string
let repo: string
let turns: Turns
let seen: Map<string, TurnInfo>
let where: string | null
let enabled: boolean
let maxStore: number | undefined
let maxFiles: number | undefined

const git = (...args: string[]): string =>
  execFileSync(
    'git',
    [
      '-C',
      repo,
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      '-c',
      'commit.gpgsign=false',
      ...args
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  )
const file = (p: string): string => path.join(repo, p)
const write = (p: string, text: string): void => {
  fs.mkdirSync(path.dirname(file(p)), { recursive: true })
  fs.writeFileSync(file(p), text)
}
const read = (p: string): string | null =>
  fs.existsSync(file(p)) ? fs.readFileSync(file(p), 'utf8') : null

const status = (s: PaneStatus['status'], lastTurn: PaneStatus['lastTurn'] = null): PaneStatus => ({
  status: s,
  since: 0,
  agent: 'claude',
  message: null,
  title: null,
  tokens: null,
  model: null,
  doneMessage: null,
  activeMs: 0,
  toolCalls: 0,
  sessionId: null,
  turns: 0,
  lastTurn,
  reported: true
})

async function begin(pane = 'p', prompt?: string): Promise<void> {
  turns.statusChanged(pane, status('idle'), status('working'))
  if (prompt) turns.prompted(pane, prompt)
  await turns.idle()
}
async function end(pane = 'p', how: PaneStatus['lastTurn'] = 'done'): Promise<TurnInfo> {
  turns.statusChanged(pane, status('working'), status('done', how))
  await turns.idle()
  const last = turns.list().at(-1)
  if (!last) throw new Error('no turn')
  return last
}
/** One whole turn that does `work`. */
async function turn(work: () => void, prompt = 'do it'): Promise<TurnInfo> {
  await begin('p', prompt)
  work()
  return end()
}
const yes = (): Promise<boolean> => Promise.resolve(true)
/** Puts the files back to before a turn, agreeing to whatever it asks. */
async function restore(t: TurnInfo): Promise<{ r: RestoreResult; plan: RestorePlan | null }> {
  let plan: RestorePlan | null = null
  const r = await turns.restore(t.id, (q) => {
    plan = q.plan
    return yes()
  })
  return { r, plan }
}
/** Undoes the last restore. */
const undo = (): Promise<RestoreResult> =>
  turns.restore(turns.list().findLast((t) => t.kind === 'restore')?.id ?? '', yes)

/** Everything in .git that a snapshot must not touch. */
function gitState(): string {
  const dir = file('.git')
  const list = (d: string): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(d, e.name)
      return e.isDirectory() ? list(p) : [`${path.relative(dir, p)}:${String(fs.statSync(p).size)}`]
    })
  return list(dir).sort().join('\n') + fs.readFileSync(path.join(dir, 'index')).toString('base64')
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-turns-')))
  repo = path.join(base, 'repo')
  fs.mkdirSync(repo)
  git('init', '-q', '-b', 'main')
  // A commit starts maintenance in the background, whose lock file would come
  // and go in .git while a test compares it.
  git('config', 'maintenance.auto', 'false')
  write('a.txt', 'one\ntwo\n')
  write('src/b.txt', 'b\n')
  write('.gitignore', 'ignored/\n*.log\n')
  git('add', '.')
  git('commit', '-qm', 'first')
  where = repo
  enabled = true
  maxStore = undefined
  maxFiles = undefined
  seen = new Map()
  makeTurns()
})

function makeTurns(): void {
  turns = new Turns({
    dir: path.join(base, 'turns'),
    ...(maxStore === undefined ? {} : { maxStore }),
    ...(maxFiles === undefined ? {} : { maxFiles }),
    enabled: () => enabled,
    cwd: () => Promise.resolve(where),
    name: (id) => `Pane ${id}`,
    onChange: (t) => seen.set(t.id, t)
  })
}

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true })
})

describe('Turns', () => {
  // bun test 1.4.5 sometimes never reports that a process exited, mostly the
  // first ones a test file starts, and runGit then times out (#124).
  it(
    'begins one only when the agent says so, not when it looks busy starting up',
    async () => {
      const guess = { ...status('working'), reported: false }
      turns.statusChanged('p', { ...status('idle'), reported: false }, guess)
      turns.statusChanged('p', guess, status('idle'))
      await turns.idle()
      expect(turns.list()).toEqual([])
      // Launched with a prompt, its first report can come while it looks busy already.
      turns.statusChanged('p', guess, status('working'))
      await turns.idle()
      expect(turns.list()).toHaveLength(1)
    },
    { timeout: 30_000, retry: 2 }
  )

  it("counts what a turn changed, whatever git thinks of it, and leaves the repository's .git alone", async () => {
    write('mine.txt', 'here before the turn\n')
    const before = gitState()
    const t = await turn(() => {
      write('a.txt', 'one\nTWO\nthree\n')
      write('new dir/ünï "q".txt', 'x\n')
      fs.rmSync(file('src/b.txt'))
      write('ignored/big.txt', 'no\n')
      write('build.log', 'no\n')
    }, 'Fix\n  the parser')
    expect(t).toMatchObject({
      kind: 'turn',
      name: 'Pane p',
      prompt: 'Fix the parser',
      branch: 'main',
      end: 'done',
      stat: { files: 3, added: 3, removed: 2 },
      skipped: 0,
      error: null,
      restorable: true
    })
    expect(seen.get(t.id)).toEqual(t)
    expect(gitState()).toBe(before)
  })

  it('sees commits and staged files as the changes they are', async () => {
    const t = await turn(() => {
      write('a.txt', 'changed\n')
      git('commit', '-qam', 'by the agent')
      write('staged.txt', 's\n')
      git('add', 'staged.txt')
    })
    expect(t.stat).toEqual({ files: 2, added: 2, removed: 2 })
    expect((await turn(() => undefined)).stat).toEqual({ files: 0, added: 0, removed: 0 })
  })

  it('puts the files back, keeps the commit and the index, and can undo that', async () => {
    write('mine.txt', 'untracked, from before\n')
    const t = await turn(() => {
      write('a.txt', 'changed\n')
      fs.rmSync(file('mine.txt'))
      fs.rmSync(file('src/b.txt'))
      write('made/by/agent.txt', 'x\n')
      git('commit', '-qam', 'by the agent')
      git('add', 'made')
    })
    const head = git('rev-parse', 'HEAD')
    const index = fs.readFileSync(file('.git/index'))
    let asked: RestoreQuestion | null = null
    const r = await turns.restore(t.id, (q) => {
      asked = q
      return yes()
    })
    expect(r).toEqual({ ok: true, files: 4, blocked: 0, failed: [] })
    expect(asked).toMatchObject({
      later: 0,
      movedTo: null,
      plan: {
        write: ['a.txt', 'mine.txt', 'src/b.txt'],
        remove: ['made/by/agent.txt'],
        blocked: []
      }
    })
    expect(read('a.txt')).toBe('one\ntwo\n')
    expect(read('mine.txt')).toBe('untracked, from before\n')
    expect(read('src/b.txt')).toBe('b\n')
    expect(fs.existsSync(file('made'))).toBe(false)
    expect(git('rev-parse', 'HEAD')).toBe(head)
    expect(fs.readFileSync(file('.git/index')).equals(index)).toBe(true)

    const undo = turns.list().at(-1)
    expect(undo).toMatchObject({ kind: 'restore', end: 'done', stat: { files: 4 } })
    expect(await turns.restore(undo?.id ?? '', yes)).toMatchObject({ ok: true, files: 4 })
    expect(read('a.txt')).toBe('changed\n')
    expect(read('mine.txt')).toBeNull()
    expect(read('made/by/agent.txt')).toBe('x\n')
  })

  it('splits two turns where the first looked done, not where that was sure', async () => {
    await begin('p', 'one')
    write('one.txt', '1\n')
    turns.maybeDone('p')
    await turns.idle()
    // The agent is at work on what the user typed ahead by the time it's clear.
    write('two.txt', '2\n')
    turns.statusChanged('p', status('working'), status('done', 'done'))
    turns.statusChanged('p', status('done', 'done'), status('working'))
    turns.prompted('p', 'two')
    const two = await end()
    const one = turns.list()[0]
    expect([one, two].map((t) => [t?.prompt, t?.stat])).toEqual([
      ['one', { files: 1, added: 1, removed: 0 }],
      ['two', { files: 1, added: 1, removed: 0 }]
    ])
    expect((await restore(two)).plan).toMatchObject({ write: [], remove: ['two.txt'] })
    expect(read('one.txt')).toBe('1\n')
  })

  it('goes on with a turn that only looked done, and starts the next from files read anew', async () => {
    await begin('p', 'one')
    turns.maybeDone('p')
    await turns.idle()
    turns.wentOn('p')
    write('one.txt', '1\n')
    expect(await end()).toMatchObject({ stat: { files: 1 } })
    // What the user changes between turns belongs to neither.
    write('mine.txt', 'mine\n')
    expect(await turn(() => write('two.txt', '2\n'))).toMatchObject({ stat: { files: 1 } })
  })

  it('changes nothing when the user says no', async () => {
    const t = await turn(() => write('a.txt', 'changed\n'))
    expect(await turns.restore(t.id, () => Promise.resolve(false))).toMatchObject({
      ok: false,
      cancelled: true
    })
    expect(read('a.txt')).toBe('changed\n')
    expect(turns.list()).toHaveLength(1)
  })

  it('looks again after the question, so an edit made while it was up is kept', async () => {
    const t = await turn(() => write('a.txt', 'changed\n'))
    await turns.restore(t.id, () => {
      write('a.txt', 'typed while the dialog was up\n')
      return yes()
    })
    expect(read('a.txt')).toBe('one\ntwo\n')
    await turns.restore(turns.list().at(-1)?.id ?? '', yes)
    expect(read('a.txt')).toBe('typed while the dialog was up\n')
  })

  it('follows a file that becomes ignored during the turn', async () => {
    write('notes.txt', 'before\n')
    write('dist/same.js', 'built\n')
    const t = await turn(() => {
      write('.gitignore', 'ignored/\n*.log\nnotes.txt\ndist/\n')
      write('notes.txt', 'precious\n')
    })
    // Not that dist/ was deleted, which it wasn't.
    expect(t.stat).toEqual({ files: 2, added: 3, removed: 1 })
    expect((await restore(t)).r).toMatchObject({ files: 2, blocked: 0 })
    expect(read('notes.txt')).toBe('before\n')
    expect(await undo()).toMatchObject({ files: 2 })
    expect(read('notes.txt')).toBe('precious\n')
    expect(read('dist/same.js')).toBe('built\n')
  })

  it('leaves a file alone that grew too large to keep, and says so', async () => {
    write('data.db', 'small\n')
    const t = await turn(() => {
      write('a.txt', 'changed\n')
      fs.truncateSync(file('data.db'), 6 * 1024 * 1024)
    })
    expect(t).toMatchObject({ stat: { files: 1 }, skipped: 1 })
    const { r, plan } = await restore(t)
    expect(r).toMatchObject({ ok: true, files: 1, blocked: 1 })
    expect(plan?.blocked).toEqual(['data.db'])
    expect(fs.statSync(file('data.db')).size).toBe(6 * 1024 * 1024)
  })

  it('never deletes ignored files, even in a folder it empties', async () => {
    const t = await turn(() => {
      write('gen/out.txt', 'x\n')
      write('gen/trace.log', 'keep\n')
    })
    expect(await turns.restore(t.id, yes)).toMatchObject({ ok: true, files: 1 })
    expect(read('gen/out.txt')).toBeNull()
    expect(read('gen/trace.log')).toBe('keep\n')
  })

  it('handles a file that became a folder, and one renamed only in case', async () => {
    const t = await turn(() => {
      fs.rmSync(file('a.txt'))
      write('a.txt/inner.txt', 'x\n')
      git('mv', 'src/b.txt', 'src/B.txt')
    })
    expect(await turns.restore(t.id, yes)).toMatchObject({ ok: true, blocked: 0 })
    expect(read('a.txt')).toBe('one\ntwo\n')
    expect(fs.readdirSync(file('src'))).toEqual(['b.txt'])
  })

  it('leaves a folder alone that took the place of a file and holds something unsaved', async () => {
    const t = await turn(() => {
      fs.rmSync(file('a.txt'))
      write('a.txt/inner.txt', 'x\n')
      write('a.txt/only-copy.log', 'keep\n')
    })
    expect((await restore(t)).r).toEqual({ ok: true, files: 1, blocked: 1, failed: [] })
    expect(read('a.txt/only-copy.log')).toBe('keep\n')
  })

  it('stays inside the checkout when a folder was swapped for a symlink', async () => {
    const outside = path.join(base, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'b.txt'), 'not yours\n')
    const t = await turn(() => {
      fs.rmSync(file('src'), { recursive: true })
      fs.symlinkSync(outside, file('src'))
    })
    expect(await turns.restore(t.id, yes)).toMatchObject({ ok: true })
    expect(fs.readFileSync(path.join(outside, 'b.txt'), 'utf8')).toBe('not yours\n')
    expect(fs.lstatSync(file('src')).isDirectory()).toBe(true)
    expect(read('src/b.txt')).toBe('b\n')
  })

  it("won't put files back under a working agent or during a merge", async () => {
    const t = await turn(() => write('a.txt', 'changed\n'))
    await begin('other')
    expect(await turns.restore(t.id, yes)).toMatchObject({
      ok: false,
      error: expect.stringContaining('Pane other is working') as string
    })
    await end('other')
    fs.writeFileSync(file('.git/MERGE_HEAD'), git('rev-parse', 'HEAD'))
    expect(await turns.restore(t.id, yes)).toMatchObject({ ok: false })
    expect(read('a.txt')).toBe('changed\n')
  })

  it('says how many later turns and which branch a restore reaches past', async () => {
    const first = await turn(() => write('a.txt', '1\n'))
    await new Promise((r) => setTimeout(r, 5))
    await turn(() => write('a.txt', '2\n'))
    git('stash', '-q')
    git('switch', '-qc', 'other')
    let asked: RestoreQuestion | null = null
    write('a.txt', '3\n')
    await turns.restore(first.id, (q) => {
      asked = q
      return Promise.resolve(false)
    })
    expect(asked).toMatchObject({ later: 1, movedTo: 'other' })
  })

  it('leaves out huge untracked files, and never touches them', async () => {
    const big = Buffer.alloc(6 * 1024 * 1024, 1)
    const t = await turn(() => {
      fs.writeFileSync(file('video.bin'), big)
      write('a.txt', 'changed\n')
    })
    expect(t).toMatchObject({ stat: { files: 1 }, skipped: 1 })
    expect(await turns.restore(t.id, yes)).toMatchObject({ ok: true, files: 1 })
    expect(fs.statSync(file('video.bin')).size).toBe(big.length)
  })

  it('stops at a total, keeping the files earlier snapshots have', async () => {
    const MB = 1024 * 1024
    const names = Array.from({ length: 60 }, (_, i) => `data-${String(i).padStart(2, '0')}.bin`)
    // Sparse, so they take no room.
    for (const n of names) {
      fs.writeFileSync(file(n), '')
      fs.truncateSync(file(n), 4 * MB)
    }
    fs.truncateSync(file('data-00.bin'), 6 * MB)
    const picked = await pickUntracked(
      { root: repo },
      names,
      new Set(['data-00.bin', 'data-59.bin'])
    )
    expect(picked[0]).toBe('data-59.bin')
    // 200 MB in all. The first is too large on its own, whether it's known or not.
    expect(picked).toHaveLength(50)
    expect(picked).not.toContain('data-00.bin')
  })

  it('never runs the hooks of the repository', async () => {
    const ran = path.join(base, 'ran')
    for (const hook of ['post-index-change', 'pre-commit', 'post-checkout']) {
      fs.writeFileSync(file(`.git/hooks/${hook}`), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 })
    }
    const t = await turn(() => write('a.txt', 'changed\n'))
    await turns.restore(t.id, yes)
    expect(read('a.txt')).toBe('one\ntwo\n')
    expect(fs.existsSync(ran)).toBe(false)
  })

  it('works in a linked worktree and in a repository with no commits', async () => {
    git('worktree', 'add', '-q', '-b', 'side', path.join(base, 'side'))
    const main = repo
    repo = path.join(base, 'side')
    where = path.join(repo, 'src')
    const t = await turn(() => write('a.txt', 'side\n'))
    expect(t).toMatchObject({ branch: 'side', stat: { files: 1 } })
    expect(fs.readFileSync(path.join(main, 'a.txt'), 'utf8')).toBe('one\ntwo\n')
    expect(await turns.restore(t.id, yes)).toMatchObject({ ok: true })
    expect(read('a.txt')).toBe('one\ntwo\n')

    repo = path.join(base, 'empty')
    fs.mkdirSync(repo)
    git('init', '-q')
    where = repo
    expect((await turn(() => write('x.txt', 'x\n'))).stat).toEqual({
      files: 1,
      added: 1,
      removed: 0
    })
  })

  it('gives a running turn a diff up to now', async () => {
    await begin('p', 'go')
    write('a.txt', 'so far\n')
    const id = turns.list()[0]?.id ?? ''
    expect(turns.list()[0]).toMatchObject({ endedAt: null, stat: null })
    const r = await turns.range(id)
    expect('error' in r ? r.error : r.from !== r.to).toBe(true)
  })

  it('names a turn by its first prompt, and records how it ended', async () => {
    await begin('p', 'first')
    turns.prompted('p', 'typed while it worked')
    expect(await end('p', 'failed')).toMatchObject({ prompt: 'first', end: 'failed' })
    await begin()
    expect(await end('p', 'stopped')).toMatchObject({ prompt: null, end: 'stopped' })
    await begin('q')
    turns.removed('q')
    await turns.idle()
    expect(turns.list().at(-1)).toMatchObject({ paneId: 'q', end: 'stopped' })
  })

  it('lists nothing outside a repository, for a shell, or when turned off', async () => {
    where = base
    await begin()
    turns.statusChanged('p', status('working'), status('done', 'done'))
    where = null
    await begin('remote')
    where = repo
    turns.statusChanged(
      'sh',
      { ...status('idle'), agent: null },
      { ...status('working'), agent: null }
    )
    enabled = false
    await begin('off')
    await turns.idle()
    expect(turns.list()).toEqual([])
  })

  it("deletes snapshots of runs that are gone, and not a running Cockpit's", async () => {
    const dir = path.join(base, 'turns')
    // A process that has exited, one that's running (this test's parent), and something else.
    const gone = Number(execFileSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' }))
    for (const name of [String(gone), String(process.ppid), 'keep']) {
      fs.mkdirSync(path.join(dir, name, 'objects'), { recursive: true })
    }
    await turns.cleanUp()
    expect(fs.readdirSync(dir).sort()).toEqual([String(process.ppid), 'keep'].sort())
  })
})

describe('restoring what git does not see as it is', () => {
  const MB = 1024 * 1024

  it('never deletes a file that was there and only stopped being ignored', async () => {
    write('.gitignore', '.env\n')
    git('commit', '-qam', 'ignore')
    write('.env', 'SECRET=1\n')
    const t = await turn(() => {
      write('.gitignore', 'dist/\n')
      write('new.txt', 'x\n')
    })
    // The agent didn't add it either.
    expect(t.stat).toEqual({ files: 2, added: 2, removed: 1 })
    const { plan } = await restore(t)
    expect(plan).toEqual({ write: ['.gitignore'], remove: ['new.txt'], blocked: [] })
    expect(read('.env')).toBe('SECRET=1\n')
    await undo()
    expect(read('.env')).toBe('SECRET=1\n')
    expect(read('new.txt')).toBe('x\n')
  })

  it('never deletes one that was too large before, or in a repository of its own', async () => {
    write('data.db', '')
    fs.truncateSync(file('data.db'), 6 * MB)
    write('lib/inner.txt', 'inner\n')
    execFileSync('git', ['-C', file('lib'), 'init', '-q'])
    const t = await turn(() => {
      fs.truncateSync(file('data.db'), 4 * MB)
      fs.rmSync(file('lib/.git'), { recursive: true })
      write('a.txt', 'changed\n')
    })
    expect(t.stat).toMatchObject({ files: 1 })
    expect((await restore(t)).r).toMatchObject({ ok: true, files: 1 })
    expect(fs.statSync(file('data.db')).size).toBe(4 * MB)
    expect(read('lib/inner.txt')).toBe('inner\n')
  })

  it('never deletes files that were over the limit when others made room', async () => {
    maxFiles = 20
    makeTurns()
    // Git goes by name, so the last five are over the limit at first.
    const names = Array.from({ length: 25 }, (_, i) => `many/${String(i).padStart(2, '0')}`)
    for (const n of names) write(n, n)
    const t = await turn(() => {
      for (const n of names.slice(0, 10)) fs.rmSync(file(n))
    })
    expect((await restore(t)).r).toMatchObject({ ok: true, files: 10, blocked: 0 })
    expect(names.map(read)).toEqual(names)
  })

  it('deletes nothing when there was too much on disk to remember', async () => {
    const opened = await openRepo(repo, path.join(base, 'store'))
    if (!opened) throw new Error('no repository')
    const was = await takeSnapshot(opened)
    if (!was.ok) throw new Error(was.error)
    write('new.txt', 'x\n')
    const now = await takeSnapshot(opened, { since: was.snapshot })
    if (!now.ok) throw new Error(now.error)
    expect(await planRestore(opened, now.snapshot, was.snapshot)).toEqual({
      write: [],
      remove: ['new.txt'],
      blocked: []
    })
    expect(await planRestore(opened, now.snapshot, { ...was.snapshot, left: null })).toEqual({
      write: [],
      remove: [],
      blocked: ['new.txt']
    })
  })

  it('keeps changes hidden with skip-worktree or assume-unchanged', async () => {
    write('skip.yml', 'v1\n')
    write('assume.yml', 'v1\n')
    git('add', '.')
    git('commit', '-qm', 'v1')
    write('skip.yml', 'v2\n')
    write('assume.yml', 'v2\n')
    git('commit', '-qam', 'v2')
    git('update-index', '--skip-worktree', 'skip.yml')
    git('update-index', '--assume-unchanged', 'assume.yml')
    write('skip.yml', 'mine, never committed\n')
    write('assume.yml', 'mine too\n')
    const t = await turn(() => {
      git('reset', '-q', '--soft', 'HEAD~1')
      git('update-index', '--no-skip-worktree', 'skip.yml')
      git('reset', '-q')
      write('a.txt', 'changed\n')
    })
    expect(t.stat).toMatchObject({ files: 1 })
    await restore(t)
    expect([read('skip.yml'), read('assume.yml')]).toEqual([
      'mine, never committed\n',
      'mine too\n'
    ])
    await undo()
    expect([read('skip.yml'), read('assume.yml')]).toEqual([
      'mine, never committed\n',
      'mine too\n'
    ])
    expect(read('a.txt')).toBe('changed\n')
  })

  it('brings back an edit the agent made to a hidden file', async () => {
    git('update-index', '--skip-worktree', 'a.txt')
    write('a.txt', 'mine\n')
    const t = await turn(() => write('a.txt', 'the agent was here\n'))
    expect(t.stat).toMatchObject({ files: 1 })
    await restore(t)
    expect(read('a.txt')).toBe('mine\n')
    // The flag is the user's, so it stays.
    expect(git('ls-files', '-v', 'a.txt')).toStartWith('S ')
  })

  it('gives back the same bytes, whatever line endings git makes of them', async () => {
    write('.gitattributes', '* text=auto\n')
    git('add', '.')
    git('commit', '-qm', 'attributes')
    write('e.csv', 'a\r\nb\r\n')
    write('a.txt', 'one\r\ntwo\r\n')
    const t = await turn(() => {
      write('e.csv', 'a\r\nc\r\n')
      // Only the line endings, so git sees no change at all.
      write('a.txt', 'one\ntwo\n')
    })
    await restore(t)
    expect([read('e.csv'), read('a.txt')]).toEqual(['a\r\nb\r\n', 'one\r\ntwo\r\n'])
    await undo()
    expect([read('e.csv'), read('a.txt')]).toEqual(['a\r\nc\r\n', 'one\ntwo\n'])
  })

  it('keeps what a filter strips, and leaves a file alone when only git had it', async () => {
    git('config', 'filter.strip.clean', "sed '/OUTPUT/d'")
    write('.gitattributes', '*.ipynb filter=strip\n')
    write('open.ipynb', 'c1\n')
    write('saved.ipynb', 'c1\nOUTPUT of hours\n')
    git('add', '.')
    git('commit', '-qm', 'notebooks')
    write('open.ipynb', 'c1\nOUTPUT\n')
    write('open.ipynb', 'c1 edited\nOUTPUT\n')
    const t = await turn(() => {
      write('open.ipynb', 'c2\nOUTPUT 2\n')
      write('saved.ipynb', 'c2\nOUTPUT of hours\n')
    })
    const { plan } = await restore(t)
    expect(read('open.ipynb')).toBe('c1 edited\nOUTPUT\n')
    // Git's copy has no output, so putting that back would lose it.
    expect(plan?.blocked).toEqual(['saved.ipynb'])
    expect(read('saved.ipynb')).toBe('c2\nOUTPUT of hours\n')
    await undo()
    expect(read('open.ipynb')).toBe('c2\nOUTPUT 2\n')
  })

  it('writes nothing that a sparse checkout leaves out', async () => {
    write('docs/g.md', 'v1\n')
    git('add', '.')
    git('commit', '-qm', 'docs')
    write('docs/g.md', 'v2\n')
    git('commit', '-qam', 'upstream')
    git('branch', 'up')
    git('reset', '-q', '--hard', 'HEAD~1')
    git('sparse-checkout', 'set', '--cone', 'src')
    expect(fs.existsSync(file('docs'))).toBe(false)
    const t = await turn(() => {
      git('merge', '-q', '--ff-only', 'up')
      write('src/b.txt', 'changed\n')
      write('docs/extra.md', 'outside the cone\n')
    })
    expect(t.stat).toMatchObject({ files: 2 })
    const { plan } = await restore(t)
    expect(plan).toEqual({ write: ['src/b.txt'], remove: ['docs/extra.md'], blocked: [] })
    expect(git('status', '--porcelain')).toBe('')
    await undo()
    expect(git('status', '--porcelain').trim().split('\n').sort()).toEqual([
      '?? docs/extra.md',
      'M src/b.txt'
    ])
    expect(fs.existsSync(file('docs/g.md'))).toBe(false)
  })

  it('keeps permissions git does not record', async () => {
    write('key', '1\n')
    fs.chmodSync(file('key'), 0o600)
    fs.chmodSync(file('a.txt'), 0o600)
    const t = await turn(() => {
      write('key', '2\n')
      write('a.txt', 'changed\n')
    })
    await restore(t)
    const mode = (p: string): string => (fs.statSync(file(p)).mode & 0o777).toString(8)
    expect([read('key'), mode('key'), mode('a.txt')]).toEqual(['1\n', '600', '600'])
  })

  it('takes a name that only differs in case for the same file, where the disk does', async () => {
    if (!fs.existsSync(file('A.TXT'))) return
    const t = await turn(() => {
      const oid = git('rev-parse', 'HEAD:a.txt').trim()
      git('update-index', '--add', '--cacheinfo', `100644,${oid},A.txt`)
      write('new.txt', 'x\n')
    })
    await restore(t)
    expect(read('a.txt')).toBe('one\ntwo\n')
    expect(read('new.txt')).toBeNull()
  })
})

describe('when something goes wrong', () => {
  it('goes on around a file nobody can read', async () => {
    const t = await turn(() => write('a.txt', 'changed\n'))
    await restore(t)
    write('locked.sql', 'x')
    fs.chmodSync(file('locked.sql'), 0)
    write('src/b.txt', 'mine\n')
    fs.chmodSync(file('src/b.txt'), 0)
    try {
      expect(await turn(() => undefined)).toMatchObject({ error: null, skipped: 2 })
      expect(await turn(() => undefined)).toMatchObject({ error: null, stat: { files: 0 } })
      expect(await undo()).toMatchObject({ ok: true })
      expect(read('a.txt')).toBe('changed\n')
    } finally {
      fs.chmodSync(file('src/b.txt'), 0o644)
    }
    expect(read('src/b.txt')).toBe('mine\n')
    expect(fs.existsSync(file('locked.sql'))).toBe(true)
  })

  it('puts back what it can when the disk refuses a file, and can undo that', async () => {
    const t = await turn(() => {
      write('a.txt', 'changed\n')
      write('new.txt', 'x\n')
      write('m/x.go', 'x\n')
    })
    fs.chmodSync(file('m'), 0o555)
    try {
      expect((await restore(t)).r).toEqual({ ok: true, files: 2, blocked: 0, failed: ['m/x.go'] })
      expect([read('a.txt'), read('new.txt'), read('m/x.go')]).toEqual(['one\ntwo\n', null, 'x\n'])
      expect(turns.list().at(-1)).toMatchObject({ kind: 'restore', end: 'failed' })
      expect(turns.list().at(-1)?.endedAt).not.toBeNull()
      expect(await undo()).toMatchObject({ ok: true, files: 2, failed: [] })
      expect([read('a.txt'), read('new.txt')]).toEqual(['changed\n', 'x\n'])
    } finally {
      fs.chmodSync(file('m'), 0o755)
    }
  })

  for (const when of ['during', 'after'] as const) {
    it(`touches nothing once git has deleted the files from before, ${when} the turn`, async () => {
      write('secret.txt', 'T\n')
      git('add', '.')
      git('commit', '-qm', 'oops')
      const purge = (): void => {
        git('checkout', '-q', '--orphan', 'clean')
        git('rm', '-q', '-f', 'secret.txt')
        git('commit', '-qm', 'all')
        git('branch', '-D', 'main')
        git('reflog', 'expire', '--expire=now', '--all')
        git('gc', '-q', '--prune=now')
      }
      const t = await turn(() => {
        if (when === 'during') purge()
        write('a.txt', 'changed\n')
      })
      expect(t.restorable).toBe(when === 'after')
      if (when === 'after') {
        write('a.txt', 'one\ntwo\n')
        purge()
        write('a.txt', 'changed\n')
      }
      const { r } = await restore(t)
      expect(r.ok ? '' : r.error).toContain('Git has deleted')
      expect(turns.get(t.id)?.restorable).toBe(false)
      expect(read('a.txt')).toBe('changed\n')
    })
  }

  it('waits for a cherry-pick to be finished', async () => {
    git('switch', '-qc', 'other')
    write('a.txt', 'theirs\n')
    git('commit', '-qam', 'theirs')
    git('switch', '-q', 'main')
    const t = await turn(() => {
      write('a.txt', 'ours\n')
      git('commit', '-qam', 'ours')
      try {
        git('cherry-pick', 'other')
      } catch {
        // It conflicts, which is the point.
      }
    })
    expect((await restore(t)).r).toMatchObject({ ok: false })
    expect(read('a.txt')).toContain('<<<<<<<')
  })

  it('asks again when there is more to overwrite than it said', async () => {
    const t = await turn(() => write('a.txt', 'changed\n'))
    const plans: RestorePlan[] = []
    const r = await turns.restore(t.id, (q) => {
      plans.push(q.plan)
      if (plans.length === 1) write('src/b.txt', 'written while the dialog was up\n')
      return yes()
    })
    expect(plans.map((p) => p.write)).toEqual([['a.txt'], ['a.txt', 'src/b.txt']])
    expect(r).toMatchObject({ ok: true, files: 2 })
    let n = 0
    const again = await turn(() => write('a.txt', 'changed\n'))
    const never = await turns.restore(again.id, () => {
      write(`more-${String(n++)}.txt`, 'x\n')
      return yes()
    })
    expect(never).toMatchObject({ ok: false })
    expect(read('a.txt')).toBe('changed\n')
  })

  it('keeps up with files that come and go while it reads', async () => {
    // Stopped with a file, so nothing of it is still running when the folder
    // goes; and it doesn't outlive a test run that's killed.
    const go = '[ ! -e ../stop ] && kill -0 $PPID 2>/dev/null'
    const churn = 'for i in 1 2 3 4 5 6; do echo x > t$i; done; rm -f t?'
    const busy = Bun.spawn(['sh', '-c', `while ${go}; do ${churn}; done`], { cwd: repo })
    try {
      const opened = await openRepo(repo, path.join(base, 'store'))
      if (!opened) throw new Error('no repository')
      let failed = 0
      for (let i = 0; i < 15; i++) if (!(await takeSnapshot(opened)).ok) failed++
      expect(failed).toBe(0)
    } finally {
      fs.writeFileSync(path.join(base, 'stop'), '')
      await busy.exited
    }
  })

  it("makes room by letting go of the oldest turns' files", async () => {
    maxStore = 400_000
    makeTurns()
    const noise = (n: number): string =>
      Array.from({ length: 4000 }, (_, i) => Math.sin(i * n).toString(36)).join('')
    for (let n = 1; n <= 8; n++) await turn(() => write('data.txt', noise(n)), `turn ${String(n)}`)
    const all = turns.list()
    expect(all[0]).toMatchObject({ restorable: false, stat: { files: 1 } })
    expect(await turns.restore(all[0]?.id ?? '', yes)).toMatchObject({ ok: false })
    const size = (dir: string): number =>
      fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, e) => {
        const at = path.join(dir, e.name)
        return sum + (e.isDirectory() ? size(at) : fs.statSync(at).size)
      }, 0)
    expect(size(path.join(base, 'turns'))).toBeLessThan(maxStore * 1.5)
    // What's left of the store is enough for the turns that stay.
    const last = all.at(-1)
    if (!last) throw new Error('no turn')
    expect(last.restorable).toBe(true)
    expect(await turns.range(last.id)).toMatchObject({ label: 'before the turn' })
    expect((await restore(last)).r).toMatchObject({ ok: true, files: 1 })
    expect(read('data.txt')).toBe(noise(7))
    await undo()
    expect(read('data.txt')).toBe(noise(8))
  })
})

describe('leftOut', () => {
  const snapshot = (left: string[] | null, exact: string[] = []): Snapshot => ({
    tree: '',
    untracked: new Set(),
    exact: new Map(exact.map((p) => [p, { link: 'x' }])),
    left: left && new Set(left),
    skipped: new Set(),
    nested: []
  })
  it('covers whole folders and ignores case, unless there is an exact copy', () => {
    const s = snapshot(['dist/', '.env', 'a/b/'], ['dist/kept.js'])
    expect(leftOut(s, 'dist/x/y.js')).toBe(true)
    expect(leftOut(s, 'dist/kept.js')).toBe(false)
    expect(leftOut(s, '.ENV')).toBe(true)
    expect(leftOut(s, 'a/b/c')).toBe(true)
    expect(leftOut(s, 'a/bc')).toBe(false)
    expect(leftOut(s, 'distant')).toBe(false)
    // Too much to remember: it may have been there.
    expect(leftOut(snapshot(null), 'anything')).toBe(true)
  })
})

describe('parsing git diff-tree', () => {
  it('counts renames and binary files once', () => {
    expect(
      parseNumstat('3\t1\ta.ts\0-\t-\tlogo.png\0' + '2\t0\t\0old name.ts\0new name.ts\0')
    ).toEqual({ files: 3, added: 5, removed: 1 })
    expect(parseNumstat('')).toEqual({ files: 0, added: 0, removed: 0 })
  })

  it('reads changes and leaves submodules out', () => {
    const raw = (m: string, n: string, s: string, p: string): string =>
      `:${m} ${n} aaa bbb ${s}\0${p}\0`
    expect(
      parseRaw(
        raw('000000', '100644', 'A', 'new.ts') +
          raw('100644', '000000', 'D', 'gone.ts') +
          raw('100644', '120000', 'T', 'link') +
          raw('160000', '160000', 'M', 'vendor/lib')
      )
    ).toEqual([
      { path: 'new.ts', change: 'add', mode: '000000', oid: 'aaa' },
      { path: 'gone.ts', change: 'delete', mode: '100644', oid: 'aaa' },
      { path: 'link', change: 'edit', mode: '100644', oid: 'aaa' }
    ])
  })
})
