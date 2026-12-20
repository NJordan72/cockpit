import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { AgentMonitor } from './monitor'

let home: string
let monitor: AgentMonitor
let changed: string[]
let replies: [string, string][]

function hook(env: Record<string, string>, event: string, payload: object): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: env.COCKPIT_SOCKET,
        path: `/v1/events/claude/${event}`,
        method: 'POST',
        headers: { 'x-cockpit-session': env.COCKPIT_SESSION_ID }
      },
      (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      }
    )
    req.on('error', reject)
    req.end(JSON.stringify({ hook_event_name: event, ...payload }))
  })
}

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-mon-'))
  changed = []
  replies = []
  monitor = new AgentMonitor({
    reply: (id, data) => replies.push([id, data]),
    home,
    onChange: (id) => changed.push(id),
    onActivity: () => undefined,
    inView: () => true,
    describe: () => ({ name: 'Claude Code', place: 'x' }),
    onClick: () => undefined,
    onFailed: () => undefined
  })
  await monitor.start()
})

afterEach(() => {
  monitor.close()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('AgentMonitor', () => {
  it('follows a remote Claude from its terminal until its hooks get through', async () => {
    const osc = (state: string): string => `\x1b]7501;state=${state}:app=claude-code\x1b\\`
    const launch = monitor.launch('claude', {}, true)
    expect(launch.command).toStartWith(`claude --settings '{"hooks":`)
    const env = monitor.spawn('p1', 'claude', true)
    monitor.output('p1', '\x1b]7501;?\x1b\\\x1b[c')
    expect(replies).toEqual([['p1', '\x1b]7501;?\x1b\\']])
    monitor.output('p1', osc('working'))
    expect(monitor.status('p1')?.status).toBe('working')

    const cmd = monitor.remoteCommand('box', '~', launch, env)
    expect(cmd).toContain(`-R /tmp/cockpit-${env.COCKPIT_SESSION_ID ?? ''}.sock:`)

    // Once a hook arrives, the terminal's reports no longer drive the status.
    expect(await hook(env, 'Stop', { transcript_path: '/nowhere.jsonl' })).toBe(204)
    expect(monitor.status('p1')?.status).toBe('done')
    monitor.output('p1', osc('working'))
    expect(monitor.status('p1')?.status).toBe('done')
  })

  it('ends a Codex turn the user sent when Codex goes back to its prompt', () => {
    const osc = (state: string): string => `\x1b]7501;state=${state}:app=codex\x1b\\`
    const launch = monitor.launch('codex', { prompt: 'fix it' })
    expect(launch).toEqual({ command: `codex -- 'fix it'`, agent: 'codex', prompted: true })
    monitor.spawn('cx', 'codex', false, launch.prompted)
    monitor.output('cx', osc('idle') + osc('working'))
    expect(monitor.status('cx')?.status).toBe('working')
    monitor.output('cx', osc('idle'))
    expect(monitor.status('cx')?.status).toBe('done')

    monitor.input('cx', 'and the tests\r')
    monitor.output('cx', osc('working'))
    expect(monitor.status('cx')?.status).toBe('working')
    monitor.output('cx', osc('idle'))
    expect(monitor.status('cx')?.status).toBe('done')
  })

  it('forwards nothing for a remote agent that reports through its terminal', () => {
    const launch = monitor.launch('codex', {}, true)
    const env = monitor.spawn('p2', 'codex', true)
    const cmd = monitor.remoteCommand('box', '~', launch, env)
    expect(cmd).not.toContain('-R')
    expect(cmd).not.toContain('COCKPIT_SESSION_ID')
  })

  it('passes synchronized output to every remote pane, since ssh leaves the local env behind', () => {
    const shell = monitor.launch(undefined, {}, true)
    const env = monitor.spawn('p3', null, true)
    expect(monitor.remoteCommand('box', '~', shell, env)).toContain(
      'CLAUDE_CODE_FORCE_SYNC_OUTPUT=1'
    )
  })

  it('writes the hook script and settings, and launches Claude with them', () => {
    expect(fs.statSync(monitor.files.hook).mode & 0o777).toBe(0o755)
    expect(fs.statSync(monitor.files.run).mode & 0o777).toBe(0o755)
    expect(monitor.launch('claude').command).toBe(
      `claude --settings ${monitor.files.claudeSettings}`
    )
  })

  it("puts cockpit-run's folder first on a pane's PATH", () => {
    const env = monitor.spawn('pane-p', null)
    expect(env.PATH?.split(':')[0]).toBe(monitor.files.dir)
    expect(path.dirname(monitor.files.run)).toBe(monitor.files.dir)
  })

  it("leaves a finished turn done until it's seen, and idles one the user is watching without flashing done", async () => {
    const a = monitor.spawn('pane-a', 'claude')
    const b = monitor.spawn('pane-b', 'claude')
    monitor.setFocused('pane-b')
    await hook(b, 'UserPromptSubmit', { prompt: 'work' })
    const observedB: string[] = []
    changed = []
    const origCheck = monitor.status('pane-b')?.status
    expect(origCheck).toBe('working')
    expect(await hook(a, 'Stop', { last_assistant_message: 'ok' })).toBe(204)
    expect(await hook(b, 'Stop', { last_assistant_message: 'ok' })).toBe(204)
    observedB.push(...changed.filter((id) => id === 'pane-b'))
    expect(monitor.status('pane-a')?.status).toBe('done')
    expect(monitor.status('pane-b')?.status).toBe('idle')
    // Focused pane transitioned working -> idle in one change, never flashing done.
    expect(observedB).toEqual(['pane-b'])
    monitor.setFocused('pane-a')
    expect(monitor.status('pane-a')?.status).toBe('idle')
  })

  it('clears stuck Claude state and settles pending permissions/plans on OSC 7501 idle', async () => {
    const osc = (state: string): string => `\x1b]7501;state=${state}:app=claude-code\x1b\\`
    const env = monitor.spawn('pane-c', 'claude')
    monitor.output('pane-c', '\x1b]7501;?\x1b\\')
    expect(replies).toEqual([['pane-c', '\x1b]7501;?\x1b\\']])

    await hook(env, 'UserPromptSubmit', { prompt: 'plan it' })
    monitor.output('pane-c', osc('working'))
    await hook(env, 'PreToolUse', {
      tool_name: 'ExitPlanMode',
      tool_use_id: 't1',
      tool_input: { plan: '# Plan A\n- step', planFilePath: '/tmp/plan-a.md' }
    })
    await hook(env, 'PermissionRequest', {
      tool_name: 'ExitPlanMode',
      tool_input: { plan: '# Plan A\n- step', planFilePath: '/tmp/plan-a.md' }
    })
    expect(monitor.status('pane-c')?.status).toBe('needs-input')

    // User cancels with Esc; Claude emits OSC 7501 idle with no hook.
    monitor.output('pane-c', osc('idle'))
    expect(monitor.status('pane-c')?.status).toBe('idle')
    const snap = monitor.activity.snapshot('pane-c')
    expect(snap.plans[0]?.status).toBe('rejected')
    expect(snap.entries.at(-1)).toMatchObject({ kind: 'fail', label: 'ExitPlanMode denied' })

    // Normal OSC done -> idle sequence must not race a newly submitted prompt.
    await hook(env, 'UserPromptSubmit', { prompt: 'turn 2' })
    monitor.output('pane-c', osc('done'))
    monitor.output('pane-c', osc('idle'))
    expect(monitor.status('pane-c')?.status).toBe('working')
  })

  it('refuses events from a token it no longer knows', async () => {
    const old = monitor.spawn('pane-a', 'claude')
    monitor.spawn('pane-a', 'claude')
    expect(await hook(old, 'Stop', {})).toBe(403)
  })

  it("logs a pane's hooks as activity, and forgets it with the pane", async () => {
    const env = monitor.spawn('pane-a', 'claude')
    monitor.setFocused('pane-a')
    await hook(env, 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } })
    await hook(env, 'SubagentStart', { agent_id: 'x', agent_type: 'Explore' })
    // Subagent hooks only feed the log; the turn is still running.
    expect(monitor.status('pane-a')?.status).toBe('working')
    const { entries, agents } = monitor.activity.snapshot('pane-a')
    expect(entries.map((e) => [e.kind, e.label, e.text])).toEqual([
      ['tool', 'Bash', 'ls'],
      ['agent', '▸ Explore', 'started']
    ])
    expect(agents.map((a) => a.status)).toEqual(['running'])
    monitor.killed('pane-a')
    expect(monitor.activity.snapshot('pane-a').entries).toEqual([])
  })

  it('reports a killed pane so counts can drop it', () => {
    monitor.spawn('pane-a', 'claude')
    changed = []
    monitor.killed('pane-a')
    expect(changed).toEqual(['pane-a'])
    expect(monitor.status('pane-a')).toBeNull()
  })
})
