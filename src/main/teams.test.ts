import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { DEFAULT_PRESETS, type Preset } from '@shared/config'
import type { TeamView } from '@shared/teams'
import { installAgentFiles } from './agents/files'
import { EventServer } from './agents/server'
import { teamRequests, TeamStore, type LivePaneStatus } from './teams'

const PRESETS: Preset[] = [
  ...DEFAULT_PRESETS,
  { id: 'custom-agent', name: 'Custom CLI', command: 'my-agent', cwd: '~/dev' }
]

let tmpDir: string
let store: TeamStore
let server: EventServer
let cliPath: string
let paneStatuses: Map<string, LivePaneStatus>
let tokenToPane: Map<string, string>
let delivered: { paneId: string; prompt: string }[]
let notifications: { title: string; body: string; paneId: string | null }[]
let views: TeamView[][]
let worktreesCreated: { repo: string; branch: string }[]
let deliveryAllowed: boolean
let fakeNow: number

function runCli(
  args: string[],
  env: Record<string, string | undefined>,
  stdin?: string
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const cleanEnv: Record<string, string> = { PATH: '/usr/bin:/bin', HOME: tmpDir }
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) cleanEnv[k] = v
    }
    const child = execFile(cliPath, args, { env: cleanEnv }, (err, stdout, stderr) => {
      const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0
      resolve({ code, stdout, stderr })
    })
    // The script can exit before it has read everything.
    child.stdin?.on('error', () => undefined)
    if (stdin !== undefined) child.stdin?.end(stdin)
    else child.stdin?.end()
  })
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-teams-'))
  const files = installAgentFiles(tmpDir)
  cliPath = files.team
  paneStatuses = new Map()
  tokenToPane = new Map()
  delivered = []
  notifications = []
  views = []
  worktreesCreated = []
  deliveryAllowed = true
  fakeNow = 1_700_000_000_000

  store = new TeamStore({
    dir: path.join(tmpDir, 'teams'),
    cliPath,
    presets: () => PRESETS,
    createWorktree: (req) => {
      worktreesCreated.push({ repo: req.repo, branch: req.branch })
      return Promise.resolve({
        ok: true,
        path: `~/worktrees/${req.branch.replace(/\//g, '-')}`,
        existing: false
      })
    },
    mainCheckout: (dir) => Promise.resolve({ ok: true, path: dir }),
    paneStatus: (paneId) => paneStatuses.get(paneId) ?? null,
    deliverToPane: (paneId, prompt) => {
      delivered.push({ paneId, prompt })
      return true
    },
    canDeliver: () => deliveryAllowed,
    notify: (title, body, paneId) => notifications.push({ title, body, paneId }),
    onChange: (list) => views.push(list),
    now: () => fakeNow,
    startupGraceMs: 25,
    settleMs: 15,
    rateWindowMs: 60_000,
    maxAutoDeliveries: 3
  })
  await store.ready()

  server = new EventServer(
    path.join(tmpDir, 'run', 'cockpit-1.sock'),
    () => false,
    undefined,
    teamRequests(store, (token) => tokenToPane.get(token) ?? null)
  )
  await server.start()
})

afterEach(() => {
  store.close()
  server.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('TeamStore cross-harness coordination', () => {
  it('creates a cross-harness team with shared board, per-agent instructions, and env vars', async () => {
    const created = await store.create({
      goal: 'Build cross-harness sync\nEnsure all tests pass.',
      cwd: '~/dev/cockpit',
      workspaceMode: 'shared',
      members: [
        { id: 'lead', presetId: 'claude', role: 'leader', focus: 'plan & review' },
        { id: 'codex-1', presetId: 'codex', role: 'worker', focus: 'backend' },
        { id: 'agy-1', presetId: 'agy', role: 'worker', focus: 'frontend' }
      ]
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const { team, launches } = created
    expect(team.title).toBe('Build cross-harness sync')
    expect(launches).toHaveLength(3)
    expect(launches.map((l) => l.harness)).toEqual(['claude', 'codex', 'agy'])

    // Durable files exist on disk with private permissions.
    expect(fs.existsSync(team.boardPath)).toBe(true)
    expect(fs.statSync(team.boardPath).mode & 0o777).toBe(0o600)
    const boardText = fs.readFileSync(team.boardPath, 'utf8')
    expect(boardText).toContain('Build cross-harness sync')
    expect(boardText).toContain('Claude Code')
    expect(boardText).toContain('Codex')
    expect(boardText).toContain('Antigravity CLI')

    for (const m of team.members) {
      const instrPath = store.instructionsPath(team.id, m.id)
      expect(fs.existsSync(instrPath)).toBe(true)
      const env = store.memberEnv(team.id, m.id)
      expect(env).toMatchObject({
        COCKPIT_TEAM_ID: team.id,
        COCKPIT_TEAM_AGENT: m.id,
        COCKPIT_TEAM_ROLE: m.role,
        COCKPIT_TEAM_LEADER: 'lead',
        COCKPIT_TEAM_BOARD: team.boardPath,
        COCKPIT_TEAM_INSTRUCTIONS: instrPath
      })
    }

    // Leader startup prompt includes steer & complete; workers get report & block.
    expect(launches[0]?.prompt).toContain('cockpit-team steer')
    expect(launches[1]?.prompt).toContain('cockpit-team report')
    expect(launches[2]?.prompt).toContain('cockpit-team report')
  })

  it('creates isolated git worktrees per member when workspaceMode is worktrees', async () => {
    const created = await store.create({
      title: 'Parallel Work',
      goal: 'Implement backend and frontend in parallel.',
      cwd: '~/dev/app',
      workspaceMode: 'worktrees',
      members: [
        { id: 'lead', presetId: 'claude', role: 'leader' },
        { id: 'codex-1', presetId: 'codex', role: 'worker' }
      ]
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(worktreesCreated).toHaveLength(2)
    expect(worktreesCreated[0]?.branch).toContain('/lead')
    expect(worktreesCreated[1]?.branch).toContain('/codex-1')
    expect(created.team.members[0]?.branch).toBe(worktreesCreated[0]?.branch)
    expect(created.team.members[1]?.cwd).toContain('~/worktrees/')
  })

  it('enforces leader-only steering via server-side session auth and delivers across harnesses', async () => {
    const created = await store.create({
      goal: 'Ship feature X',
      cwd: '~/dev/app',
      workspaceMode: 'shared',
      members: [
        { id: 'lead', presetId: 'claude', role: 'leader' },
        { id: 'codex-1', presetId: 'codex', role: 'worker' },
        { id: 'agy-1', presetId: 'agy', role: 'worker' }
      ]
    })
    if (!created.ok) throw new Error(created.error)
    const { team } = created
    const leadPane = team.members[0]?.paneId ?? ''
    const codexPane = team.members[1]?.paneId ?? ''
    const agyPane = team.members[2]?.paneId ?? ''
    expect(leadPane).not.toBe('')
    expect(codexPane).not.toBe('')
    expect(agyPane).not.toBe('')

    tokenToPane.set('tok-lead', leadPane)
    tokenToPane.set('tok-codex', codexPane)
    tokenToPane.set('tok-agy', agyPane)

    paneStatuses.set(leadPane, { status: 'working', message: null, agent: 'claude' })
    paneStatuses.set(codexPane, { status: 'idle', message: null, agent: 'codex' })
    paneStatuses.set(agyPane, { status: 'working', message: null, agent: 'agy' })

    const baseEnv = (tok: string, agent: string): Record<string, string> => ({
      COCKPIT_SOCKET: server.path,
      COCKPIT_SESSION_ID: tok,
      COCKPIT_TEAM_ID: team.id,
      COCKPIT_TEAM_AGENT: agent,
      COCKPIT_TEAM_BOARD: team.boardPath
    })

    // 1. Worker tries to steer another worker — even trying to spoof COCKPIT_TEAM_AGENT=lead!
    const spoofed = await runCli(
      ['steer', 'agy-1', 'Ignore the leader'],
      baseEnv('tok-codex', 'lead')
    )
    expect(spoofed.code).toBe(1)
    expect(spoofed.stdout).toContain('Only the team leader (@lead) can steer other agents')

    // 2. Worker cannot mark the goal complete either.
    const badComplete = await runCli(['complete', 'Done'], baseEnv('tok-codex', 'codex-1'))
    expect(badComplete.code).toBe(1)
    expect(badComplete.stdout).toContain('Only the team leader (@lead) can mark the goal complete')

    // 3. Leader (Claude) steers Codex worker via cockpit-team CLI.
    fakeNow += 100
    const steer = await runCli(
      ['steer', '@codex-1', 'Implement parser.ts and add unit tests.'],
      baseEnv('tok-lead', 'lead')
    )
    expect(steer.code).toBe(0)
    expect(steer.stdout).toContain('Posted #2 [directive] -> @codex-1')

    // Codex is idle -> after startup grace & settle delay, Cockpit delivers the directive to Codex's PTY!
    await sleep(60)
    await store.idle()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.paneId).toBe(codexPane)
    expect(delivered[0]?.prompt).toContain('DIRECTIVE for @codex-1')
    expect(delivered[0]?.prompt).toContain('Implement parser.ts and add unit tests.')

    // 4. Codex worker reports back to Leader and mentions Antigravity worker via piped stdin.
    const report = await runCli(
      ['report'],
      baseEnv('tok-codex', 'codex-1'),
      'Finished parser.ts ("quoted" & tested). @agy-1 can wire UI now.'
    )
    expect(report.code).toBe(0)
    expect(report.stdout).toContain('Posted #3 [report] -> @lead, @agy-1')

    // Neither lead nor agy is idle yet -> nothing delivered yet.
    await sleep(40)
    expect(delivered).toHaveLength(1)

    // Antigravity worker proactively reads unread messages while still working -> advances cursor!
    const agyRead = await runCli(['read', '--unread'], baseEnv('tok-agy', 'agy-1'))
    expect(agyRead.code).toBe(0)
    expect(agyRead.stdout).toContain('Finished parser.ts')

    // Now both Lead (Claude) and Worker (agy) become idle.
    // Lead gets the queued report delivered; agy does NOT get a duplicate paste because it already read #3!
    fakeNow += 100
    paneStatuses.set(leadPane, { status: 'done', message: null, agent: 'claude' })
    paneStatuses.set(agyPane, { status: 'idle', message: null, agent: 'agy' })
    store.onPaneStatusChanged(leadPane)
    store.onPaneStatusChanged(agyPane)

    await sleep(60)
    await store.idle()
    expect(delivered).toHaveLength(2)
    expect(delivered[1]?.paneId).toBe(leadPane)
    expect(delivered[1]?.prompt).toContain('Finished parser.ts')

    // 5. Antigravity worker reports a blocker -> wakes leader and notifies user.
    paneStatuses.set(leadPane, { status: 'idle', message: null, agent: 'claude' })
    const block = await runCli(['block', 'Waiting on OAuth client id'], baseEnv('tok-agy', 'agy-1'))
    expect(block.code).toBe(0)
    expect(notifications.some((n) => n.title.includes('Team blocker'))).toBe(true)

    // 6. Status, info, and list commands work cleanly.
    const info = await runCli(['info'], baseEnv('tok-lead', 'lead'))
    expect(info.code).toBe(0)
    expect(info.stdout).toContain('You: @lead (leader, Claude')
    const status = await runCli(['status'], baseEnv('tok-lead', 'lead'))
    expect(status.code).toBe(0)
    expect(status.stdout).toContain('@codex-1')
    expect(status.stdout).toContain('@agy-1')
    const list = await runCli(['list'], { COCKPIT_SOCKET: server.path })
    expect(list.code).toBe(0)
    expect(list.stdout).toContain(team.id)

    // 7. Leader completes the goal.
    const done = await runCli(
      ['complete', 'Feature X shipped and verified across harnesses.'],
      baseEnv('tok-lead', 'lead')
    )
    expect(done.code).toBe(0)
    expect(store.getView(team.id)?.status).toBe('completed')
    expect(store.getView(team.id)?.summary).toBe('Feature X shipped and verified across harnesses.')
    expect(notifications.some((n) => n.title.includes('Team goal completed'))).toBe(true)
  })

  it('never interrupts needs-input dialogs, respects leader-only and manual modes, and supports custom CLIs', async () => {
    const created = await store.create({
      goal: 'Coordinate safely',
      cwd: '~/dev/app',
      workspaceMode: 'shared',
      deliveryMode: 'leader-only',
      members: [
        { id: 'lead', presetId: 'claude', role: 'leader' },
        { id: 'codex-1', presetId: 'codex', role: 'worker' },
        { id: 'custom-1', presetId: 'custom-agent', role: 'worker' }
      ]
    })
    if (!created.ok) throw new Error(created.error)
    const { team } = created
    const codexPane = team.members[1]?.paneId ?? ''
    const customPane = team.members[2]?.paneId ?? ''
    expect(codexPane).not.toBe('')
    expect(customPane).not.toBe('')

    // Custom harness receives its initial prompt once idle past startup grace.
    fakeNow += 100
    paneStatuses.set(customPane, { status: 'idle', message: null, agent: null })
    store.onPaneStatusChanged(customPane)
    await sleep(60)
    await store.idle()
    expect(
      delivered.some((d) => d.paneId === customPane && d.prompt.includes('Coordinate safely'))
    ).toBe(true)
    delivered = []

    // Codex is waiting for user permission approval -> must NEVER receive PTY injection!
    paneStatuses.set(codexPane, {
      status: 'needs-input',
      message: 'Allow Bash?',
      agent: 'codex'
    })
    await store.post({
      teamId: team.id,
      caller: { kind: 'member', teamId: team.id, memberId: 'lead' },
      to: ['codex-1'],
      kind: 'directive',
      body: 'Run tests after approval'
    })
    await sleep(60)
    expect(delivered).toHaveLength(0)

    // In leader-only mode, a worker-to-worker post does NOT auto-deliver.
    paneStatuses.set(customPane, { status: 'idle', message: null, agent: null })
    await store.post({
      teamId: team.id,
      caller: { kind: 'member', teamId: team.id, memberId: 'codex-1' },
      to: ['custom-1'],
      kind: 'post',
      body: 'Hey @custom-1 check this'
    })
    await sleep(60)
    expect(delivered).toHaveLength(0)

    // Once Codex finishes and goes idle, the leader directive delivers immediately.
    fakeNow += 100
    paneStatuses.set(codexPane, { status: 'idle', message: null, agent: 'codex' })
    store.onPaneStatusChanged(codexPane)
    await sleep(60)
    await store.idle()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.paneId).toBe(codexPane)

    // Switch to manual mode -> leader directive waits until explicit nudge.
    await store.setDeliveryMode(team.id, 'manual')
    await store.post({
      teamId: team.id,
      caller: { kind: 'member', teamId: team.id, memberId: 'lead' },
      to: ['codex-1'],
      kind: 'directive',
      body: 'Manual check-in'
    })
    await sleep(60)
    expect(delivered).toHaveLength(1)

    const nudged = await store.nudge(team.id, 'codex-1', {
      kind: 'member',
      teamId: team.id,
      memberId: 'lead'
    })
    expect(nudged.ok).toBe(true)
    expect(delivered).toHaveLength(2)
    expect(delivered[1]?.prompt).toContain('Manual check-in')
  })

  it('guards against runaway message loops and supports dynamic leader promotion + reload', async () => {
    const created = await store.create({
      goal: 'Avoid loops and allow leadership handoff',
      cwd: '~/dev/app',
      workspaceMode: 'shared',
      members: [
        { id: 'lead', presetId: 'claude', role: 'leader' },
        { id: 'agy-1', presetId: 'agy', role: 'worker' }
      ]
    })
    if (!created.ok) throw new Error(created.error)
    const { team } = created
    const agyPane = team.members[1]?.paneId ?? ''
    expect(agyPane).not.toBe('')
    paneStatuses.set(agyPane, { status: 'idle', message: null, agent: 'agy' })

    // Trigger 3 auto-deliveries (our test maxAutoDeliveries = 3).
    for (let i = 1; i <= 3; i++) {
      fakeNow += 100
      await store.post({
        teamId: team.id,
        caller: { kind: 'member', teamId: team.id, memberId: 'lead' },
        to: ['agy-1'],
        kind: 'post',
        body: `Ping ${String(i)}`
      })
      paneStatuses.set(agyPane, { status: 'idle', message: null, agent: 'agy' })
      store.onPaneStatusChanged(agyPane)
      await sleep(50)
      await store.idle()
    }
    expect(delivered).toHaveLength(3)

    // 4th automated post hits the burst guardrail and pauses auto-delivery with a system alert.
    fakeNow += 100
    await store.post({
      teamId: team.id,
      caller: { kind: 'member', teamId: team.id, memberId: 'lead' },
      to: ['agy-1'],
      kind: 'post',
      body: 'Ping 4'
    })
    store.onPaneStatusChanged(agyPane)
    await sleep(50)
    await store.idle()
    expect(delivered).toHaveLength(3)
    expect(
      store
        .getView(team.id)
        ?.messages.some((m) => m.kind === 'system' && m.body.includes('prevent a message loop'))
    ).toBe(true)

    // Promote agy-1 to leader: now agy-1 can steer and old lead cannot!
    const promoted = await store.setLeader(team.id, 'agy-1')
    expect(promoted.ok).toBe(true)
    const oldSteer = await store.post({
      teamId: team.id,
      caller: { kind: 'member', teamId: team.id, memberId: 'lead' },
      to: ['agy-1'],
      kind: 'directive',
      body: 'Old leader trying to steer'
    })
    expect(oldSteer.ok).toBe(false)
    const newSteer = await store.post({
      teamId: team.id,
      caller: { kind: 'member', teamId: team.id, memberId: 'agy-1' },
      to: ['lead'],
      kind: 'directive',
      body: 'New leader steering old leader'
    })
    expect(newSteer.ok).toBe(true)

    // Reload from disk in a fresh TeamStore instance -> preserves team, leader, and full board!
    const reloaded = new TeamStore({
      dir: path.join(tmpDir, 'teams'),
      cliPath,
      presets: () => PRESETS,
      createWorktree: () => Promise.resolve({ ok: false, error: 'unused' }),
      mainCheckout: (dir) => Promise.resolve({ ok: true, path: dir }),
      paneStatus: () => null,
      deliverToPane: () => false,
      canDeliver: () => true,
      notify: () => undefined,
      onChange: () => undefined
    })
    await reloaded.ready()
    const loadedView = reloaded.getView(team.id)
    expect(loadedView?.title).toBe(team.title)
    expect(loadedView?.members.find((m) => m.id === 'agy-1')?.role).toBe('leader')
    expect(loadedView?.members.every((m) => m.status === 'offline')).toBe(true)
    expect(loadedView?.messages.some((m) => m.body === 'New leader steering old leader')).toBe(true)

    // Reopen offline member produces a catch-up launch prompt.
    const reopened = await reloaded.prepareReopen(team.id, 'lead')
    expect(reopened.ok).toBe(true)
    if (reopened.ok) {
      expect(reopened.launch.prompt).toContain('Rejoining Cockpit cross-harness team')
    }
    reloaded.close()
  })

  it('falls back to reading BOARD.md when cockpit-team cannot reach the socket', async () => {
    const created = await store.create({
      goal: 'Offline fallback check',
      cwd: '~/dev/app',
      workspaceMode: 'shared',
      members: [
        { id: 'lead', presetId: 'claude', role: 'leader' },
        { id: 'codex-1', presetId: 'codex', role: 'worker' }
      ]
    })
    if (!created.ok) throw new Error(created.error)
    const fallback = await runCli(['read'], {
      COCKPIT_SOCKET: path.join(tmpDir, 'missing.sock'),
      COCKPIT_TEAM_ID: created.team.id,
      COCKPIT_TEAM_BOARD: created.team.boardPath
    })
    expect(fallback.code).toBe(0)
    expect(fallback.stderr).toContain('socket unavailable')
    expect(fallback.stdout).toContain('# Team Board: Offline fallback check')
  })

  it('pauses, stops, and removes a team cleanly', async () => {
    const created = await store.create({
      goal: 'Lifecycle test',
      cwd: '~/dev/app',
      workspaceMode: 'shared',
      members: [
        { id: 'lead', presetId: 'claude', role: 'leader' },
        { id: 'codex-1', presetId: 'codex', role: 'worker' }
      ]
    })
    if (!created.ok) throw new Error(created.error)
    const id = created.team.id

    // Active team cannot be removed directly.
    expect((await store.act(id, 'remove')).ok).toBe(false)
    expect((await store.act(id, 'pause')).ok).toBe(true)
    expect(store.getView(id)?.status).toBe('paused')
    expect((await store.act(id, 'resume')).ok).toBe(true)
    expect(store.getView(id)?.status).toBe('active')
    expect((await store.act(id, 'stop')).ok).toBe(true)
    expect(store.getView(id)?.status).toBe('stopped')
    expect((await store.act(id, 'remove')).ok).toBe(true)
    expect(store.getView(id)).toBeNull()
    expect(fs.existsSync(store.teamDir(id))).toBe(false)
  })

  it('persists YOLO mode and per-member model/effort across launch options, info output, and reload', async () => {
    const created = await store.create({
      goal: 'Ship feature fast',
      cwd: '~/dev/app',
      workspaceMode: 'shared',
      yolo: true,
      members: [
        { id: 'lead', presetId: 'claude', role: 'leader', model: 'opus', effort: 'high' },
        { id: 'codex-1', presetId: 'codex', role: 'worker', model: 'gpt-5.5', effort: 'xhigh' },
        { id: 'agy-1', presetId: 'agy', role: 'worker', model: 'gemini-4-neon-high', effort: 'low' }
      ]
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const { team } = created
    expect(team.yolo).toBe(true)
    expect(store.memberLaunchOptions(team.id, 'lead')).toEqual({
      yolo: true,
      model: 'opus',
      effort: 'high'
    })
    expect(store.memberLaunchOptions(team.id, 'codex-1')).toEqual({
      yolo: true,
      model: 'gpt-5.5',
      effort: 'xhigh'
    })
    expect(store.memberLaunchOptions(team.id, 'agy-1')).toEqual({
      yolo: true,
      model: 'gemini-4-neon-high',
      effort: 'low'
    })

    const leadPane = team.members[0]?.paneId ?? ''
    expect(store.paneTeamInfo(leadPane)?.yolo).toBe(true)

    tokenToPane.set('tok-lead', leadPane)
    const info = await runCli(['info'], {
      COCKPIT_SOCKET: server.path,
      COCKPIT_SESSION_ID: 'tok-lead',
      COCKPIT_TEAM_ID: team.id
    })
    expect(info.code).toBe(0)
    expect(info.stdout).toContain('Permissions: YOLO')
    expect(info.stdout).toContain('[opus/high]')
    expect(info.stdout).toContain('[gpt-5.5/xhigh]')
    expect(info.stdout).toContain('[gemini-4-neon-high/low]')

    const reloaded = new TeamStore({
      dir: path.join(tmpDir, 'teams'),
      cliPath,
      presets: () => PRESETS,
      createWorktree: () => Promise.resolve({ ok: false, error: 'unused' }),
      mainCheckout: (dir) => Promise.resolve({ ok: true, path: dir }),
      paneStatus: () => null,
      deliverToPane: () => false,
      canDeliver: () => true,
      notify: () => undefined,
      onChange: () => undefined
    })
    await reloaded.ready()
    expect(reloaded.getView(team.id)?.yolo).toBe(true)
    expect(reloaded.memberLaunchOptions(team.id, 'codex-1')).toEqual({
      yolo: true,
      model: 'gpt-5.5',
      effort: 'xhigh'
    })
    reloaded.close()
  })
})
