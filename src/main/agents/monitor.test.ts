import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { AgentMonitor } from './monitor'
import type { SshRunOptions, SshRunner, SshRunResult } from './remoteTranscript'

let home: string
let codexDir: string
let monitor: AgentMonitor
let changed: string[]
let replies: [string, string][]
let inViewValue: boolean
let notifications: string[]
let statuses: string[]
let prompts: [string, string][]
let freed: string[]
let marks: string[]
let sshCalls: { args: string[]; opts: SshRunOptions }[]
let sshHandler: SshRunner

const DECIDE = 150
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const osc = (state: string, msg?: string): string =>
  `\x1b]7501;state=${state}:app=claude-code${msg ? `:msg=${btoa(msg)}` : ''}\x1b\\`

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
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-mon-')))
  codexDir = path.join(home, 'codex')
  changed = []
  replies = []
  inViewValue = true
  notifications = []
  statuses = []
  prompts = []
  freed = []
  marks = []
  sshCalls = []
  sshHandler = () =>
    Promise.resolve({ ok: false, code: 1, stdout: '', stdoutBytes: 0, stderr: 'stubbed' })
  monitor = new AgentMonitor({
    reply: (id, data) => replies.push([id, data]),
    home,
    codexHome: codexDir,
    codexPollMs: 0,
    remoteTranscriptPollMs: 0,
    remoteTranscriptRunner: (args, opts) => {
      sshCalls.push({ args, opts })
      return sshHandler(args, opts)
    },
    onChange: (id) => changed.push(id),
    onStatus: (id, prev, next) => {
      if (prev?.status !== next.status) statuses.push(`${id} ${prev?.status ?? '-'}>${next.status}`)
    },
    onPrompt: (id, text) => prompts.push([id, text]),
    onActivity: () => undefined,
    onFree: (id) => freed.push(id),
    onMaybeDone: () => marks.push('maybe done'),
    onWentOn: () => marks.push('went on'),
    decideMs: DECIDE,
    inView: () => inViewValue,
    describe: () => ({ name: 'Shell', place: 'x' }),
    onClick: () => undefined,
    onFailed: () => undefined,
    settleMs: 10,
    createNotification: (spec) => ({
      show: () => notifications.push(`${spec.title}: ${spec.body}`),
      close: () => undefined,
      on: () => undefined
    })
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
    monitor.output('p1', osc('done'))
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

  it('passes synchronized output and AGY OSC 7501 to every remote pane, since ssh leaves the local env behind', () => {
    const shell = monitor.launch(undefined, {}, true)
    const env = monitor.spawn('p3', null, true)
    const remote = monitor.remoteCommand('box', '~', shell, env)
    expect(remote).toContain('CLAUDE_CODE_FORCE_SYNC_OUTPUT=1')
    expect(remote).toContain('AGY_CLI_OSC7501=on')
    expect(env.PATH?.split(':')).not.toContain(monitor.files.binDir)
    expect(env.COCKPIT_CLAUDE_SETTINGS).toBeUndefined()
  })

  it('writes the hook script, shim, and settings, and launches Claude with them', () => {
    expect(fs.statSync(monitor.files.hook).mode & 0o777).toBe(0o755)
    expect(fs.statSync(monitor.files.run).mode & 0o777).toBe(0o755)
    expect(fs.statSync(monitor.files.claudeShim).mode & 0o777).toBe(0o755)
    expect(monitor.launch('claude').command).toBe(
      `claude --settings ${monitor.files.claudeSettings}`
    )
  })

  it('prepends the claude shim and agents folder on local Shell panes only, and sets AGY_CLI_OSC7501=on', () => {
    const shellEnv = monitor.spawn('pane-shell', null)
    const shellPath = shellEnv.PATH?.split(':') ?? []
    expect(shellPath.slice(0, 2)).toEqual([monitor.files.binDir, monitor.files.dir])
    expect(shellEnv.COCKPIT_CLAUDE_SETTINGS).toBe(monitor.files.claudeSettings)
    expect(shellEnv.AGY_CLI_OSC7501).toBe('on')
    expect(path.dirname(monitor.files.run)).toBe(monitor.files.dir)

    const claudeEnv = monitor.spawn('pane-claude', 'claude')
    expect(claudeEnv.PATH?.split(':')[0]).toBe(monitor.files.dir)
    expect(claudeEnv.PATH?.split(':')).not.toContain(monitor.files.binDir)
    expect(claudeEnv.COCKPIT_CLAUDE_SETTINGS).toBeUndefined()
    expect(claudeEnv.AGY_CLI_OSC7501).toBe('on')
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

  it('says what Claude was asked once its turn has begun, and which pane has a conversation', async () => {
    const env = monitor.spawn('pane-a', 'claude')
    await hook(env, 'SessionStart', { source: 'startup', session_id: 'sess-1' })
    statuses = []
    await hook(env, 'UserPromptSubmit', { prompt: 'fix the login page', session_id: 'sess-1' })
    // The turn is open by the time its prompt is reported, or the prompt would name nothing.
    expect(statuses).toEqual(['pane-a idle>working'])
    expect(prompts).toEqual([['pane-a', 'fix the login page']])
    await hook(env, 'Stop', { session_id: 'sess-1' })
    // A subagent reporting back starts a turn nobody typed.
    await hook(env, 'UserPromptSubmit', {
      prompt:
        '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent "Look" completed</summary>\n</task-notification>',
      session_id: 'sess-1'
    })
    expect(prompts[1]).toEqual(['pane-a', 'A background task finished'])

    expect(monitor.conversationPane('claude', 'sess-1')).toBe('pane-a')
    expect(monitor.conversationPane('claude', 'sess-2')).toBeNull()
    expect(monitor.conversationPane('codex', 'sess-1')).toBeNull()
    expect(monitor.conversationPane('agy', 'sess-1')).toBeNull()
    monitor.exited('pane-a')
    expect(monitor.conversationPane('claude', 'sess-1')).toBeNull()
  })

  // The orders of events below were recorded from Claude Code 2.1.355.
  describe("when Claude's Stop isn't the end", () => {
    /** The spinner, which draws for as long as Claude works. */
    const spin = async (pane: string, ms: number): Promise<void> => {
      for (let t = 0; t < ms; t += 10) {
        monitor.output(pane, '\x1b[1A*')
        await wait(10)
      }
    }
    const begin = async (): Promise<Record<string, string>> => {
      const env = monitor.spawn('p', 'claude')
      await hook(env, 'SessionStart', { source: 'startup', session_id: 's' })
      monitor.output('p', osc('idle'))
      monitor.output('p', osc('working'))
      await hook(env, 'UserPromptSubmit', { prompt: 'first' })
      statuses = []
      prompts = []
      return env
    }

    it('ends the turn at once when the terminal says so', async () => {
      const env = await begin()
      await hook(env, 'Stop', {})
      expect(statuses).toEqual([])
      monitor.output('p', osc('done'))
      expect(statuses).toEqual(['p working>done'])
      expect(monitor.holding('p')).toBeNull()
      await wait(DECIDE * 1.5)
      expect(statuses).toHaveLength(1)
    })

    it('starts the next turn when the user had typed ahead', async () => {
      const env = await begin()
      await hook(env, 'UserPromptSubmit', { prompt: 'second' })
      prompts = []
      await hook(env, 'Stop', {})
      await spin('p', DECIDE * 1.5)
      expect(statuses).toEqual(['p working>done', 'p done>working'])
      expect(prompts).toEqual([['p', 'second']])
      expect(marks).toEqual(['maybe done'])
      expect(monitor.status('p')).toMatchObject({ status: 'working', turns: 1, lastTurn: 'done' })
      // And nothing is left over to start a third.
      await hook(env, 'Stop', {})
      monitor.output('p', osc('done'))
      await spin('p', DECIDE * 1.5)
      expect(monitor.status('p')).toMatchObject({ status: 'done', turns: 2 })
      expect(prompts).toHaveLength(1)
    })

    it('goes on with the same turn when another Stop hook sent Claude back', async () => {
      const env = await begin()
      await hook(env, 'Stop', {})
      await spin('p', DECIDE * 1.5)
      expect(statuses).toEqual([])
      expect(marks).toEqual(['maybe done', 'went on'])
      await hook(env, 'Stop', { stop_hook_active: true })
      monitor.output('p', osc('done'))
      expect(statuses).toEqual(['p working>done'])
      expect(monitor.status('p')?.turns).toBe(1)
    })

    it('counts it as over when only something in the background still runs', async () => {
      const env = await begin()
      await hook(env, 'Stop', {})
      monitor.output('p', osc('working', '1 shell still running'))
      expect(statuses).toEqual(['p working>done'])
      expect(monitor.holding('p')).toBeNull()
    })

    it('counts it as over when the terminal falls silent, whatever its status', async () => {
      const env = await begin()
      await hook(env, 'Stop', {})
      monitor.output('p', 'the reply')
      await wait(DECIDE * 1.5)
      expect(statuses).toEqual(['p working>done'])
      // Its status still says otherwise, so nothing is typed into it yet.
      expect(monitor.holding('p')).toBe('Waiting for the agent to finish')
      freed = []
      marks = []
      monitor.output('p', osc('idle'))
      await wait(1)
      expect(freed).toEqual(['p'])
      expect(monitor.holding('p')).toBeNull()
    })

    it("does without a terminal status, and doesn't wait when nothing was typed ahead", async () => {
      const env = monitor.spawn('p', 'claude')
      await hook(env, 'UserPromptSubmit', { prompt: 'first' })
      await hook(env, 'Stop', {})
      expect(monitor.status('p')?.status).toBe('done')
      await hook(env, 'UserPromptSubmit', { prompt: 'second' })
      await hook(env, 'UserPromptSubmit', { prompt: 'third' })
      prompts = []
      await hook(env, 'Stop', {})
      await spin('p', DECIDE * 1.5)
      expect(monitor.status('p')?.status).toBe('working')
      expect(prompts).toEqual([['p', 'third']])
    })

    it('takes a tool call as going on, and any other event as the end', async () => {
      const env = await begin()
      await hook(env, 'Stop', {})
      await hook(env, 'PreToolUse', { tool_name: 'Read', tool_use_id: '1', tool_input: {} })
      expect(statuses).toEqual([])
      await hook(env, 'PostToolUse', { tool_name: 'Read', tool_use_id: '1', tool_input: {} })
      await hook(env, 'Stop', {})
      await hook(env, 'UserPromptSubmit', { prompt: 'right away' })
      expect(statuses).toEqual(['p working>done', 'p done>working'])
    })
  })

  it("goes by Claude's terminal for whether a dialog is still open", async () => {
    const env = monitor.spawn('p', 'claude')
    monitor.output('p', osc('working'))
    await hook(env, 'UserPromptSubmit', { prompt: 'x' })
    monitor.output('p', osc('blocked:kind=permission'))
    await hook(env, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } })
    expect(monitor.asking('p')).toBe(true)
    // With text in the prompt, Enter sends that, and the dialog stays.
    monitor.input('p', '\r')
    expect(monitor.status('p')?.status).toBe('working')
    expect(monitor.asking('p')).toBe(true)
    monitor.output('p', osc('working'))
    expect(monitor.asking('p')).toBe(false)
  })

  it('says when an agent has started, and taken up the prompt it was launched with', async () => {
    const env = monitor.spawn('p', 'claude', false, true)
    expect(monitor.holding('p')).toBe('Waiting for the agent to start')
    await hook(env, 'SessionStart', { source: 'startup' })
    monitor.output('p', osc('idle'))
    // It's at its prompt for a moment, with the first one on its way.
    expect(monitor.started('p')).toBe(false)
    await hook(env, 'UserPromptSubmit', { prompt: 'the launch prompt' })
    expect(monitor.started('p')).toBe(true)

    const cx = monitor.spawn('cx', 'codex')
    expect(cx.COCKPIT_SESSION_ID).toBeTruthy()
    expect(monitor.started('cx')).toBe(false)
    monitor.output('cx', '\x1b]7501;state=idle:app=codex\x1b\\')
    expect(monitor.started('cx')).toBe(true)
    await wait(1)
    expect(new Set(freed)).toEqual(new Set(['p', 'cx']))
  })

  it('clears stuck Claude state and settles pending permissions/plans on OSC 7501 idle', async () => {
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

  it('tracks hand-started Codex and agy via passive OSC 7501 on a Shell pane, and demotes on clear', async () => {
    const osc = (body: string): string => `\x1b]7501;${body}\x1b\\`
    const repo = path.join(home, 'proj')
    fs.mkdirSync(repo, { recursive: true })
    inViewValue = false

    monitor.spawn('sh1', null, false, false, home)
    expect(monitor.status('sh1')?.agent).toBeNull()

    // Shell cd reported via OSC 7 updates cwd before Codex starts.
    monitor.output('sh1', `\x1b]7;file://mac${repo}\x07`)

    // Write a Codex rollout file in that repo before Codex reports OSC 7501.
    const day = path.join(codexDir, 'sessions', '2026', '10', '17')
    fs.mkdirSync(day, { recursive: true })
    const rollout = path.join(day, 'rollout-2026-10-17T12-00-00-sh.jsonl')
    fs.writeFileSync(
      rollout,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'sh', cwd: repo } }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'exec_command',
            call_id: 'c1',
            arguments: JSON.stringify({ cmd: 'bun test' })
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            call_id: 'c2',
            name: 'apply_patch',
            input: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch'
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            call_id: 'c2',
            output: JSON.stringify({ output: 'Success.', metadata: { exit_code: 0 } })
          }
        })
      ].join('\n') + '\n'
    )

    // Hand-started `codex` emits OSC 7501 startup idle -> loading -> idle.
    monitor.output('sh1', osc('state=idle:app=codex'))
    expect(monitor.status('sh1')?.agent).toBe('codex')
    monitor.output('sh1', osc('state=working:app=codex') + osc('state=idle:app=codex'))
    expect(monitor.status('sh1')?.status).toBe('idle')

    // User submits prompt -> working -> blocked -> working -> done.
    monitor.input('sh1', 'fix tests\r')
    monitor.output('sh1', osc('state=working:app=codex'))
    expect(monitor.status('sh1')?.status).toBe('working')
    monitor.output('sh1', osc('state=blocked:app=codex'))
    expect(monitor.status('sh1')?.status).toBe('needs-input')
    await new Promise((r) => setTimeout(r, 25))
    expect(notifications.some((n) => n.includes('needs input'))).toBe(true)

    monitor.input('sh1', 'y')
    monitor.output('sh1', osc('state=working:app=codex'))
    monitor.output('sh1', osc('state=idle:app=codex'))
    expect(monitor.status('sh1')?.status).toBe('done')

    // Codex JSONL tailer picked up the command and edited file for the hand-started session!
    await monitor.pollCodex('sh1')
    const snap = monitor.activity.snapshot('sh1')
    expect(
      snap.entries.some(
        (e) => e.kind === 'tool' && e.text === 'bun test' && e.command?.cwd === repo
      )
    ).toBe(true)
    expect(snap.files).toMatchObject([
      { path: path.join(repo, 'src/app.ts'), change: 'edited', added: 1, removed: 1 }
    ])

    // Codex exits -> clear demotes Shell pane back to plain Shell.
    monitor.output('sh1', osc('state=clear'))
    expect(monitor.status('sh1')).toMatchObject({ agent: null, status: 'idle' })

    // Next, user starts `agy` in the same Shell pane.
    monitor.output(
      'sh1',
      '\x1b]7501;?\x1b\\' +
        osc('state=blocked:kind=auth:app=antigravity:msg=U2lnbiBpbg==') +
        osc('state=idle:app=antigravity')
    )
    expect(replies).toContainEqual(['sh1', '\x1b]7501;?\x1b\\'])
    expect(monitor.status('sh1')).toMatchObject({ agent: 'agy', status: 'idle' })
    monitor.output('sh1', osc('state=working:app=antigravity'))
    expect(monitor.status('sh1')?.status).toBe('working')
    monitor.output('sh1', osc('state=done:app=antigravity:msg=T0s='))
    expect(monitor.status('sh1')?.status).toBe('done')
    monitor.output('sh1', osc('state=clear'))
    expect(monitor.status('sh1')).toMatchObject({ agent: null, status: 'idle' })
  })

  it('promotes a Shell pane on Claude hooks, survives /clear, and demotes back to Shell on SessionEnd', async () => {
    const env = monitor.spawn('sh-claude', null)
    expect(monitor.status('sh-claude')?.agent).toBeNull()

    expect(
      await hook(env, 'SessionStart', { source: 'startup', model: 'claude-opus-4-6', cwd: home })
    ).toBe(204)
    expect(monitor.status('sh-claude')).toMatchObject({ agent: 'claude', status: 'idle' })

    await hook(env, 'UserPromptSubmit', { prompt: 'hello', cwd: home })
    expect(monitor.status('sh-claude')?.status).toBe('working')
    await hook(env, 'PreToolUse', {
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      tool_use_id: 't1',
      cwd: home
    })
    await hook(env, 'Stop', { last_assistant_message: 'done', cwd: home })
    expect(monitor.status('sh-claude')?.status).toBe('done')

    // /clear fires SessionEnd(reason=clear) then SessionStart(source=clear): stays claude!
    await hook(env, 'SessionEnd', { reason: 'clear', cwd: home })
    expect(monitor.status('sh-claude')?.agent).toBe('claude')
    await hook(env, 'SessionStart', { source: 'clear', model: 'claude-opus-4-6', cwd: home })
    expect(monitor.status('sh-claude')?.agent).toBe('claude')

    // Real exit: SessionEnd(reason=prompt_input_exit) demotes back to plain Shell without double Ended.
    await hook(env, 'SessionEnd', { reason: 'prompt_input_exit', cwd: home })
    expect(monitor.status('sh-claude')).toMatchObject({ agent: null, status: 'idle' })
    monitor.output('sh-claude', '\x1b]7501;state=clear\x1b\\')
    expect(monitor.status('sh-claude')).toMatchObject({ agent: null, status: 'idle' })
    const endedEntries = monitor.activity
      .snapshot('sh-claude')
      .entries.filter((e) => e.kind === 'session' && e.label === 'Ended')
    expect(endedEntries).toHaveLength(1)

    // Reverse exit order: OSC 7501 state=clear arrives before SessionEnd hook — still no double Ended or re-promotion.
    await hook(env, 'SessionStart', { source: 'startup', model: 'claude-opus-4-6', cwd: home })
    expect(monitor.status('sh-claude')?.agent).toBe('claude')
    monitor.output('sh-claude', '\x1b]7501;state=idle:app=claude-code\x1b\\')
    monitor.output('sh-claude', '\x1b]7501;state=clear\x1b\\')
    expect(monitor.status('sh-claude')).toMatchObject({ agent: null, status: 'idle' })
    await hook(env, 'SessionEnd', { reason: 'other', cwd: home })
    expect(monitor.status('sh-claude')).toMatchObject({ agent: null, status: 'idle' })
    const endedAfterSecond = monitor.activity
      .snapshot('sh-claude')
      .entries.filter((e) => e.kind === 'session' && e.label === 'Ended')
    expect(endedAfterSecond).toHaveLength(2)
  })

  it('tails preset Codex rollout JSONL into Activity log, files, and toolCalls', async () => {
    const repo = path.join(home, 'codex-repo')
    fs.mkdirSync(repo, { recursive: true })
    const day = path.join(codexDir, 'sessions', '2026', '10', '17')
    fs.mkdirSync(day, { recursive: true })
    const rollout = path.join(day, 'rollout-2026-10-17T13-00-00-cx.jsonl')
    fs.writeFileSync(
      rollout,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'cx1', cwd: repo } }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'what does the README say?' }]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'shell_command',
            call_id: 'r1',
            arguments: JSON.stringify({ command: "sed -n '1,40p' README.md" })
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'r1',
            output: JSON.stringify({ output: '# Cockpit', metadata: { exit_code: 0 } })
          }
        })
      ].join('\n') + '\n'
    )

    monitor.spawn('cx-preset', 'codex', false, false, repo)
    await monitor.pollCodex('cx-preset')
    expect(prompts).toEqual([['cx-preset', 'what does the README say?']])
    expect(monitor.conversationPane('codex', 'cx')).toBe('cx-preset')
    expect(monitor.status('cx-preset')?.toolCalls).toBe(1)
    const snap = monitor.activity.snapshot('cx-preset')
    expect(snap.entries.map((e) => [e.kind, e.label, e.text])).toEqual([
      ['session', 'Started', 'Codex'],
      ['tool', 'Shell', "sed -n '1,40p' README.md"]
    ])
    expect(snap.entries[1]?.command).toEqual({ text: "sed -n '1,40p' README.md", cwd: repo })
    expect(snap.files).toMatchObject([
      { path: path.join(repo, 'README.md'), display: 'README.md', change: 'read', reads: 1 }
    ])
  })

  it('discovers hand-started Codex rollout after cd without OSC 7 via paneCwd callback', async () => {
    const repo = path.join(home, 'cd-target')
    fs.mkdirSync(repo, { recursive: true })
    const day = path.join(codexDir, 'sessions', '2026', '10', '17')
    fs.mkdirSync(day, { recursive: true })
    fs.writeFileSync(
      path.join(day, 'rollout-2026-10-17T14-00-00-cd.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'cd1', cwd: repo } }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'exec_command',
            call_id: 'c_cd',
            arguments: JSON.stringify({ cmd: 'git diff --stat' })
          }
        })
      ].join('\n') + '\n'
    )

    const mon = new AgentMonitor({
      home,
      codexHome: codexDir,
      codexPollMs: 0,
      paneCwd: (id) => (id === 'sh-cd' ? repo : null),
      onChange: () => undefined,
      onActivity: () => undefined,
      inView: () => true,
      describe: () => ({ name: 'Shell', place: 'x' }),
      onClick: () => undefined,
      onFailed: () => undefined
    })
    try {
      // Spawned in home, user ran `cd cd-target && codex` without OSC 7.
      mon.spawn('sh-cd', null, false, false, home)
      mon.output('sh-cd', '\x1b]7501;state=idle:app=codex\x1b\\')
      await mon.pollCodex('sh-cd')
      expect(mon.activity.cwd('sh-cd')).toBe(repo)
      expect(
        mon.activity
          .snapshot('sh-cd')
          .entries.some((e) => e.kind === 'tool' && e.text === 'git diff --stat')
      ).toBe(true)
    } finally {
      mon.close()
    }
  })

  it('fetches remote Claude title and token counts over SSH using the host from remoteCommand', async () => {
    const jsonl = [
      JSON.stringify({ type: 'ai-title', aiTitle: 'Deploy pipeline fix' }),
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 150,
            cache_creation_input_tokens: 400,
            cache_read_input_tokens: 2000,
            output_tokens: 50
          }
        }
      })
    ].join('\n')
    sshHandler = () =>
      Promise.resolve({
        ok: true,
        code: 0,
        stdout: jsonl,
        stdoutBytes: Buffer.byteLength(jsonl, 'utf8'),
        stderr: ''
      })

    const launch = monitor.launch('claude', {}, true)
    const env = monitor.spawn('rem-1', 'claude', true)
    monitor.remoteCommand('nick@devbox', '~/app', launch, env)

    changed = []
    expect(
      await hook(env, 'Stop', {
        transcript_path: "/home/nick/.claude/projects/my app/it's.jsonl",
        last_assistant_message: 'Done'
      })
    ).toBe(204)
    await monitor.waitForRemoteTranscript('rem-1')

    expect(sshCalls).toHaveLength(1)
    expect(sshCalls[0]?.args).toContain('BatchMode=yes')
    expect(sshCalls[0]?.args.at(-2)).toBe('nick@devbox')
    expect(sshCalls[0]?.args.at(-1)).toBe(
      `tail -c 524288 -- '/home/nick/.claude/projects/my app/it'\\''s.jsonl'`
    )
    expect(monitor.status('rem-1')).toMatchObject({
      status: 'done',
      title: 'Deploy pipeline fix',
      tokens: 2600,
      model: 'claude-sonnet-4-6'
    })
    expect(changed).toContain('rem-1')
  })

  it('supports passing remote host directly to spawn() and handles /clear without stale repopulation', async () => {
    const resolvers: ((res: SshRunResult) => void)[] = []
    const signals: AbortSignal[] = []
    sshHandler = (_args, opts) => {
      if (opts.signal) signals.push(opts.signal)
      return new Promise<SshRunResult>((resolve) => {
        resolvers.push(resolve)
      })
    }

    const env = monitor.spawn('rem-2', 'claude', true, false, undefined, 'gpu-box')
    expect(await hook(env, 'Stop', { transcript_path: '/home/u/.claude/old.jsonl' })).toBe(204)
    expect(sshCalls).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(false)

    // /clear cancels the in-flight old transcript fetch and starts reading the new session.
    expect(
      await hook(env, 'SessionStart', {
        source: 'clear',
        transcript_path: '/home/u/.claude/fresh.jsonl'
      })
    ).toBe(204)
    expect(signals[0]?.aborted).toBe(true)
    expect(sshCalls).toHaveLength(2)

    // Even if the cancelled old read resolves first, it must not overwrite the cleared pane.
    const oldOut = [
      JSON.stringify({ type: 'custom-title', customTitle: 'Stale title' }),
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        message: { role: 'assistant', usage: { input_tokens: 9999, output_tokens: 1 } }
      })
    ].join('\n')
    resolvers[0]?.({
      ok: true,
      code: 0,
      stdout: oldOut,
      stdoutBytes: Buffer.byteLength(oldOut),
      stderr: ''
    })
    const freshOut = JSON.stringify({ type: 'custom-title', customTitle: 'Fresh session' })
    resolvers[1]?.({
      ok: true,
      code: 0,
      stdout: freshOut,
      stdoutBytes: Buffer.byteLength(freshOut),
      stderr: ''
    })
    await monitor.waitForRemoteTranscript('rem-2')

    expect(monitor.status('rem-2')).toMatchObject({
      title: 'Fresh session',
      tokens: null,
      model: null
    })
  })

  it('aborts in-flight remote transcript SSH work on exited(), killed(), and close()', async () => {
    const signals: AbortSignal[] = []
    const resolvers: ((res: SshRunResult) => void)[] = []
    sshHandler = (_args, opts) => {
      if (opts.signal) signals.push(opts.signal)
      return new Promise<SshRunResult>((resolve) => {
        resolvers.push(resolve)
      })
    }

    // 1. exited() aborts in-flight SSH and ignores late completion.
    const env1 = monitor.spawn('rem-exit', 'claude', true, false, undefined, 'box1')
    await hook(env1, 'Stop', { transcript_path: '/home/u/.claude/e1.jsonl' })
    expect(signals[0]?.aborted).toBe(false)
    monitor.exited('rem-exit')
    expect(signals[0]?.aborted).toBe(true)
    const late = JSON.stringify({ type: 'ai-title', aiTitle: 'Too late' })
    resolvers[0]?.({
      ok: true,
      code: 0,
      stdout: late,
      stdoutBytes: Buffer.byteLength(late),
      stderr: ''
    })
    await Promise.resolve()
    expect(monitor.status('rem-exit')?.title).toBeNull()

    // 2. killed() aborts in-flight SSH.
    const env2 = monitor.spawn('rem-kill', 'claude', true, false, undefined, 'box2')
    await hook(env2, 'Stop', { transcript_path: '/home/u/.claude/e2.jsonl' })
    expect(signals[1]?.aborted).toBe(false)
    monitor.killed('rem-kill')
    expect(signals[1]?.aborted).toBe(true)

    // 3. close() aborts remaining in-flight SSH.
    const env3 = monitor.spawn('rem-close', 'claude', true, false, undefined, 'box3')
    await hook(env3, 'Stop', { transcript_path: '/home/u/.claude/e3.jsonl' })
    expect(signals[2]?.aborted).toBe(false)
    monitor.close()
    expect(signals[2]?.aborted).toBe(true)
  })

  it('never invokes remote SSH transcript reads for local Claude panes', async () => {
    const env = monitor.spawn('local-c', 'claude', false)
    await hook(env, 'Stop', { transcript_path: '/tmp/nonexistent-local.jsonl' })
    await monitor.waitForRemoteTranscript('local-c')
    expect(sshCalls).toHaveLength(0)
  })

  it('forwards COCKPIT_SOCKET and team env vars over SSH for remote Codex/agy team panes', () => {
    const launch = monitor.launch('codex', {}, true)
    const spawned = monitor.spawn('rem-team', 'codex', true, false, undefined, 'me@box')
    const env: Record<string, string> = {
      ...spawned,
      COCKPIT_TEAM_ID: 't1',
      COCKPIT_TEAM_AGENT: 'codex-1',
      COCKPIT_TEAM_ROLE: 'worker',
      COCKPIT_TEAM_LEADER: 'lead'
    }
    const cmd = monitor.remoteCommand('me@box', '~/src', launch, env)
    expect(cmd).toContain('-R')
    expect(cmd).toContain('COCKPIT_TEAM_ID=t1')
    expect(cmd).toContain('COCKPIT_TEAM_AGENT=codex-1')
    expect(cmd).toContain('COCKPIT_SOCKET=/tmp/cockpit-')
    expect(monitor.paneForToken(spawned.COCKPIT_SESSION_ID ?? '')).toBe('rem-team')
  })
})
