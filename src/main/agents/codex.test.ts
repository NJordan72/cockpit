import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  CodexSessionTailer,
  CodexWatcher,
  extractReadFilesFromShell,
  parseCodexLine,
  parseCodexOutputFailure,
  parseCodexPatch,
  sendsPrompt,
  type CodexFileOp,
  type CodexToolCall
} from './codex'

// Reports captured from Codex 0.163.0 in a PTY, in the order it sent them.
const osc = (body: string): string => `\x1b]7501;${body}\x1b\\`
const IDLE = osc('state=idle:app=codex')
const WORKING = osc('state=working:app=codex')
const BLOCKED = osc('state=blocked:app=codex')
const CLEAR = osc('state=clear')

const signals = (w: CodexWatcher, chunk: string): unknown[] => w.feed(chunk).map((r) => r.signal)

describe('sendsPrompt', () => {
  it('tells Enter from a new line or a pasted line break', () => {
    expect(sendsPrompt('\r')).toBe(true)
    expect(sendsPrompt('fix it\r')).toBe(true)
    expect(sendsPrompt('\x1b\r')).toBe(false)
    expect(sendsPrompt('\x1b[200~one\rtwo\x1b[201~')).toBe(false)
    expect(sendsPrompt('\x1b[200~one\rtwo\x1b[201~\r')).toBe(true)
    expect(sendsPrompt('y')).toBe(false)
    expect(sendsPrompt('\x1b[I')).toBe(false)
  })
})

describe('CodexWatcher', () => {
  it("doesn't count the work Codex does while it loads as a turn", () => {
    const w = new CodexWatcher()
    // Started with no prompt and left alone.
    expect(signals(w, IDLE)).toEqual([{ kind: 'idle', keepDone: true }])
    expect(signals(w, WORKING)).toEqual([])
    expect(signals(w, IDLE)).toEqual([])
  })

  it('follows a typed prompt through an approval to the end of its turn', () => {
    const w = new CodexWatcher()
    w.feed(IDLE + WORKING + IDLE)
    w.input('write b.txt\r')
    expect(signals(w, WORKING)).toEqual([{ kind: 'working', clears: true }])
    expect(signals(w, BLOCKED)).toEqual([
      { kind: 'waiting', key: null, message: 'Codex is waiting for you' }
    ])
    w.input('y')
    // Carrying on after the answer is the same turn.
    expect(signals(w, WORKING)).toEqual([{ kind: 'working', clears: false }])
    // Codex never says done; back at the prompt after a turn is its end.
    expect(signals(w, IDLE)).toEqual([{ kind: 'done', message: null }])
    expect(signals(w, CLEAR)).toEqual([{ kind: 'idle', keepDone: true }])
  })

  it('says when the user may have stopped the turn, since Codex reports that as finishing', () => {
    const w = new CodexWatcher()
    w.feed(IDLE)
    w.input('go\r')
    w.feed(WORKING)
    w.input('\x1b')
    expect(signals(w, IDLE)).toEqual([{ kind: 'done', message: null, stopped: true }])
    // Esc at the prompt, and the turn before, say nothing about the next one.
    w.input('\x1b')
    w.input('again\r')
    w.feed(WORKING)
    expect(signals(w, IDLE)).toEqual([{ kind: 'done', message: null }])
  })

  it('runs a prompt sent while Codex loads as a turn of its own', () => {
    const w = new CodexWatcher()
    w.feed(IDLE + WORKING)
    w.input('Reply with ok')
    w.input('\r')
    // Loading ends; then the queued prompt's turn.
    expect(signals(w, IDLE)).toEqual([])
    expect(signals(w, WORKING)).toEqual([{ kind: 'working', clears: true }])
    expect(signals(w, IDLE)).toEqual([{ kind: 'done', message: null }])
  })

  it('counts a first prompt from the command line', () => {
    const w = new CodexWatcher(true)
    // Loading and the turn run together, with no idle between.
    expect(signals(w, IDLE + WORKING)).toEqual([
      { kind: 'idle', keepDone: true },
      { kind: 'working', clears: true }
    ])
    expect(signals(w, IDLE)).toEqual([{ kind: 'done', message: null }])
    // Only the first turn came from the command line.
    expect(signals(w, WORKING + IDLE)).toEqual([])
  })

  it('follows a prompt sent with Tab, but not a Tab pressed while Codex loads', () => {
    const w = new CodexWatcher()
    w.feed(IDLE + WORKING)
    w.input('\t')
    expect(signals(w, IDLE)).toEqual([])
    expect(signals(w, WORKING + IDLE)).toEqual([])
    w.input('fix it')
    w.input('\t')
    expect(signals(w, WORKING)).toEqual([{ kind: 'working', clears: true }])
  })

  it('forgets an Enter from before Codex was at its prompt', () => {
    const w = new CodexWatcher()
    // Picking a session in `codex resume`.
    w.input('\r')
    w.feed(IDLE)
    expect(signals(w, WORKING + IDLE)).toEqual([])
  })

  it('reports a request even outside a turn', () => {
    const w = new CodexWatcher()
    w.feed(IDLE + WORKING)
    expect(signals(w, BLOCKED)).toEqual([
      { kind: 'waiting', key: null, message: 'Codex is waiting for you' }
    ])
    expect(signals(w, IDLE)).toEqual([{ kind: 'done', message: null }])
  })

  it('passes on done, error, and the kind of a request, if Codex sends them', () => {
    const w = new CodexWatcher(true)
    w.feed(IDLE + WORKING)
    expect(signals(w, osc('state=blocked:kind=question:msg=UmVkIG9yIGJsdWU/'))).toEqual([
      { kind: 'waiting', key: null, ask: 'question', message: 'Red or blue?' }
    ])
    expect(signals(w, osc('state=done:msg=Qmx1ZQ==') + IDLE)).toEqual([
      { kind: 'done', message: 'Blue' },
      { kind: 'idle', keepDone: true }
    ])
    w.input('\r')
    w.feed(WORKING)
    expect(signals(w, osc('state=error'))).toEqual([
      { kind: 'done', failed: true, message: 'The turn ended with an error' }
    ])
  })

  it('answers a probe and ignores other sequences', () => {
    const replies: string[] = []
    const w = new CodexWatcher(false, (d) => replies.push(d))
    const chunk = '\x1b]7501;?\x1b\\\x1b]0;cockpit\x07\x1b]9;Agent turn complete\x07'
    expect(signals(w, chunk)).toEqual([])
    expect(replies).toEqual(['\x1b]7501;?\x1b\\'])
  })
})

const HOME = '/Users/me'
const CWD = '/Users/me/dev/app'

describe('parseCodexPatch', () => {
  it('parses add, update, move, and delete operations with line counts', () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: src/new.ts',
      '+export const a = 1',
      '+export const b = 2',
      '*** Update File: src/old.ts',
      '*** Move to: src/renamed.ts',
      '@@ function run()',
      ' context',
      '-old line',
      '+new line 1',
      '+new line 2',
      '*** Delete File: src/dead.ts',
      '-bye',
      '*** End of File',
      '*** End Patch'
    ].join('\n')

    expect(parseCodexPatch(patch, CWD, HOME)).toEqual([
      { path: `${CWD}/src/new.ts`, change: 'created', added: 2, removed: 0 },
      { path: `${CWD}/src/renamed.ts`, change: 'edited', added: 2, removed: 1 },
      { path: `${CWD}/src/dead.ts`, change: 'edited', added: 0, removed: 1, deleted: true }
    ])
  })

  it('handles absolute and tilde paths, and drops relative paths without a cwd', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: ~/notes.md',
      '+hello',
      '*** Update File: relative.ts',
      '+ignored',
      '*** End Patch'
    ].join('\n')
    expect(parseCodexPatch(patch, null, HOME)).toEqual([
      { path: `${HOME}/notes.md`, change: 'edited', added: 1, removed: 0 }
    ])
  })
})

describe('extractReadFilesFromShell', () => {
  it('extracts file paths from simple read-only shell commands', () => {
    expect(extractReadFilesFromShell('cat src/a.ts src/b.ts', CWD, HOME)).toEqual([
      { path: `${CWD}/src/a.ts`, change: 'read', added: 0, removed: 0 },
      { path: `${CWD}/src/b.ts`, change: 'read', added: 0, removed: 0 }
    ])
    expect(extractReadFilesFromShell("sed -n '1,120p' src/main.ts", CWD, HOME)).toEqual([
      { path: `${CWD}/src/main.ts`, change: 'read', added: 0, removed: 0 }
    ])
    expect(extractReadFilesFromShell("nl -ba src/index.ts | sed -n '1,50p'", CWD, HOME)).toEqual([
      { path: `${CWD}/src/index.ts`, change: 'read', added: 0, removed: 0 }
    ])
    expect(extractReadFilesFromShell('head -n 40 README.md', CWD, HOME)).toEqual([
      { path: `${CWD}/README.md`, change: 'read', added: 0, removed: 0 }
    ])
    expect(extractReadFilesFromShell('tail -n 20 "docs/my file.md"', CWD, HOME)).toEqual([
      { path: `${CWD}/docs/my file.md`, change: 'read', added: 0, removed: 0 }
    ])
  })

  it('ignores non-read commands, in-place sed, globs, redirects, and variables', () => {
    for (const cmd of [
      "sed -i '' 's/a/b/g' src/a.ts",
      'cat src/*.ts',
      'cat $FILE',
      'cat a.ts > b.ts',
      'cat a.ts && echo done',
      'cat /dev/null',
      'bun test',
      'rg foo src/'
    ]) {
      expect(extractReadFilesFromShell(cmd, CWD, HOME), cmd).toEqual([])
    }
  })
})

describe('parseCodexOutputFailure', () => {
  it('recognizes JSON exit codes and text error signatures', () => {
    expect(
      parseCodexOutputFailure(JSON.stringify({ output: 'ok', metadata: { exit_code: 0 } }))
    ).toEqual({ failed: false, error: null })
    expect(
      parseCodexOutputFailure(
        JSON.stringify({ output: 'FAIL src/a.test.ts\n1 failed', metadata: { exit_code: 1 } })
      )
    ).toEqual({ failed: true, error: 'FAIL src/a.test.ts' })
    expect(
      parseCodexOutputFailure('Chunk ID: 1\nProcess exited with code 2\nOutput:\nbad')
    ).toEqual({ failed: true, error: 'Exited with code 2' })
    // Explicit exit code 0 must not falsely fail when stdout contains error-like text.
    expect(
      parseCodexOutputFailure(
        'Chunk ID: 2\nProcess exited with code 0\nOutput:\napply_patch verification failed: rejected by user'
      )
    ).toEqual({ failed: false, error: null })
    expect(parseCodexOutputFailure('Exit code: 0\nOutput:\nFailed to apply patch')).toEqual({
      failed: false,
      error: null
    })
    expect(parseCodexOutputFailure('apply_patch verification failed: no match')).toEqual({
      failed: true,
      error: 'apply_patch verification failed: no match'
    })
    expect(parseCodexOutputFailure('Success. Updated the following files:\nM a.ts')).toEqual({
      failed: false,
      error: null
    })
  })
})

describe('parseCodexLine', () => {
  const line = (type: string, payload: object): string =>
    JSON.stringify({ timestamp: '2026-10-17T12:00:00.000Z', type, payload })

  it('parses session_meta and turn_context cwds', () => {
    expect(parseCodexLine(line('session_meta', { id: 's1', cwd: CWD }), null, HOME)).toMatchObject({
      kind: 'cwd',
      cwd: CWD
    })
    expect(parseCodexLine(line('turn_context', { cwd: `${CWD}/sub` }), CWD, HOME)).toMatchObject({
      kind: 'cwd',
      cwd: `${CWD}/sub`
    })
  })

  it('parses exec_command, shell_command, shell argv, and local_shell_call', () => {
    const execRec = parseCodexLine(
      line('response_item', {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'c1',
        arguments: JSON.stringify({ cmd: 'bun test', workdir: 'packages/core' })
      }),
      CWD,
      HOME
    )
    expect(execRec).toMatchObject({
      kind: 'call',
      callId: 'c1',
      calls: [
        {
          label: 'Shell',
          text: 'bun test',
          command: { text: 'bun test', cwd: `${CWD}/packages/core` },
          file: null
        }
      ]
    })

    const shellArr = parseCodexLine(
      line('response_item', {
        type: 'function_call',
        name: 'shell',
        call_id: 'c2',
        arguments: JSON.stringify({ command: ['/bin/zsh', '-lc', 'cat src/app.ts'] })
      }),
      CWD,
      HOME
    )
    expect(shellArr).toMatchObject({
      kind: 'call',
      callId: 'c2',
      calls: [
        {
          label: 'Shell',
          text: 'cat src/app.ts',
          command: { text: 'cat src/app.ts', cwd: CWD },
          file: `${CWD}/src/app.ts`,
          files: [{ path: `${CWD}/src/app.ts`, change: 'read', added: 0, removed: 0 }]
        }
      ]
    })

    const localShell = parseCodexLine(
      line('response_item', {
        type: 'local_shell_call',
        call_id: 'c3',
        status: 'completed',
        action: { type: 'exec', command: ['git', 'status', '--short'], working_directory: CWD }
      }),
      CWD,
      HOME
    )
    expect(localShell).toMatchObject({
      kind: 'call',
      callId: 'c3',
      calls: [
        {
          label: 'Shell',
          text: 'git status --short',
          command: { text: 'git status --short', cwd: CWD },
          completed: true
        }
      ]
    })
  })

  it('parses apply_patch from custom_tool_call, function_call, and shell wrappers', () => {
    const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch'
    const custom = parseCodexLine(
      line('response_item', {
        type: 'custom_tool_call',
        call_id: 'p1',
        name: 'apply_patch',
        input: patch
      }),
      CWD,
      HOME
    )
    expect(custom).toMatchObject({
      kind: 'call',
      callId: 'p1',
      calls: [
        {
          label: 'Edit',
          text: 'src/a.ts',
          command: null,
          file: `${CWD}/src/a.ts`,
          files: [{ path: `${CWD}/src/a.ts`, change: 'edited', added: 1, removed: 1 }]
        }
      ]
    })

    const viaShell = parseCodexLine(
      line('response_item', {
        type: 'function_call',
        name: 'shell',
        call_id: 'p2',
        arguments: JSON.stringify({ command: ['apply_patch', patch] })
      }),
      CWD,
      HOME
    )
    expect(viaShell).toMatchObject({
      kind: 'call',
      callId: 'p2',
      calls: [{ label: 'Edit', file: `${CWD}/src/a.ts` }]
    })
  })

  it('parses explicit file tools, skips empty write_stdin polls, and ignores junk lines', () => {
    const readRec = parseCodexLine(
      line('response_item', {
        type: 'function_call',
        name: 'read_file',
        call_id: 'r1',
        arguments: JSON.stringify({ path: 'src/x.ts' })
      }),
      CWD,
      HOME
    )
    expect(readRec).toMatchObject({
      kind: 'call',
      calls: [{ label: 'Read', text: 'src/x.ts', file: `${CWD}/src/x.ts` }]
    })

    const writeRec = parseCodexLine(
      line('response_item', {
        type: 'function_call',
        name: 'write_file',
        call_id: 'w1',
        arguments: JSON.stringify({ file_path: 'src/y.ts', content: 'a\nb\nc\n' })
      }),
      CWD,
      HOME
    )
    expect(writeRec).toMatchObject({
      kind: 'call',
      calls: [
        {
          label: 'Write',
          text: 'src/y.ts',
          file: `${CWD}/src/y.ts`,
          files: [{ path: `${CWD}/src/y.ts`, change: 'created', added: 3, removed: 0 }]
        }
      ]
    })

    expect(
      parseCodexLine(
        line('response_item', {
          type: 'function_call',
          name: 'write_stdin',
          call_id: 'ws1',
          arguments: JSON.stringify({ session_id: 1, chars: '' })
        }),
        CWD,
        HOME
      )
    ).toBeNull()
    expect(parseCodexLine('not json', CWD, HOME)).toBeNull()
  })
})

describe('CodexSessionTailer', () => {
  let root: string
  let codexDir: string
  let repoDir: string

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-codex-tail-')))
    codexDir = path.join(root, 'codex')
    repoDir = path.join(root, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  function rolloutPath(name: string, day = '2026/10/17'): string {
    const dir = path.join(codexDir, 'sessions', day)
    fs.mkdirSync(dir, { recursive: true })
    return path.join(dir, name)
  }

  const jsonl = (...items: object[]): string =>
    items.map((item) => JSON.stringify(item)).join('\n') + '\n'

  it('discovers matching session files, tails incrementally without duplicates, and handles partial lines', async () => {
    const tools: [string, CodexToolCall][] = []
    const failures: [string, string, string][] = []
    const files: [string, CodexFileOp[]][] = []
    const tailer = new CodexSessionTailer({
      codexHome: () => codexDir,
      pollMs: 0,
      home: root,
      onCwd: () => undefined,
      onTool: (id, call) => tools.push([id, call]),
      onToolFailed: (id, label, err) => failures.push([id, label, err]),
      onFiles: (id, ops) => files.push([id, [...ops]])
    })

    try {
      const file = rolloutPath('rollout-2026-10-17T10-00-00-a.jsonl')
      fs.writeFileSync(
        file,
        jsonl(
          { type: 'session_meta', payload: { id: 'a', cwd: repoDir } },
          {
            type: 'response_item',
            payload: {
              type: 'function_call',
              name: 'exec_command',
              call_id: 'call_1',
              arguments: JSON.stringify({ cmd: 'bun test' })
            }
          }
        )
      )

      tailer.attach('p1', repoDir)
      await tailer.poll('p1')
      expect(tailer.claimedFile('p1')).toBe(file)
      expect(tools.map(([, c]) => [c.label, c.text, c.command?.cwd])).toEqual([
        ['Shell', 'bun test', repoDir]
      ])

      // Append a partial line without trailing newline: must not parse or lose it.
      const patchLine = JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'call_2',
          name: 'apply_patch',
          input: '*** Begin Patch\n*** Add File: src/hello.ts\n+export const x = 1\n*** End Patch'
        }
      })
      const outputLine = JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_2',
          output: JSON.stringify({ output: 'Success.', metadata: { exit_code: 0 } })
        }
      })
      const failOut = JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_1',
          output: JSON.stringify({ output: '1 test failed', metadata: { exit_code: 1 } })
        }
      })

      fs.appendFileSync(file, patchLine.slice(0, 40))
      await tailer.poll('p1')
      expect(tools).toHaveLength(1)

      // Complete the partial line plus outputs, plus a duplicate call_id that must be ignored.
      fs.appendFileSync(file, patchLine.slice(40) + '\n' + outputLine + '\n' + failOut + '\n')
      fs.appendFileSync(file, patchLine + '\n')
      await tailer.poll('p1')

      expect(tools).toHaveLength(2)
      expect(tools[1]?.[1]).toMatchObject({
        label: 'Write',
        text: 'src/hello.ts',
        file: path.join(repoDir, 'src/hello.ts')
      })
      expect(files).toEqual([
        [
          'p1',
          [{ path: path.join(repoDir, 'src/hello.ts'), change: 'created', added: 1, removed: 0 }]
        ]
      ])
      expect(failures).toEqual([['p1', 'Shell', '1 test failed']])
    } finally {
      tailer.close()
    }
  })

  it('does not record files for a rejected or failed apply_patch', async () => {
    const files: CodexFileOp[] = []
    const failures: string[] = []
    const tailer = new CodexSessionTailer({
      codexHome: () => codexDir,
      pollMs: 0,
      home: root,
      onCwd: () => undefined,
      onTool: () => undefined,
      onToolFailed: (_id, label, err) => failures.push(`${label}: ${err}`),
      onFiles: (_id, ops) => files.push(...ops)
    })

    try {
      const file = rolloutPath('rollout-2026-10-17T10-01-00-b.jsonl')
      fs.writeFileSync(
        file,
        jsonl(
          { type: 'session_meta', payload: { id: 'b', cwd: repoDir } },
          {
            type: 'response_item',
            payload: {
              type: 'custom_tool_call',
              call_id: 'p_fail',
              name: 'apply_patch',
              input: '*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** End Patch'
            }
          },
          {
            type: 'response_item',
            payload: {
              type: 'custom_tool_call_output',
              call_id: 'p_fail',
              output: 'apply_patch verification failed: context mismatch'
            }
          }
        )
      )
      tailer.attach('p1', repoDir)
      await tailer.poll('p1')
      expect(files).toEqual([])
      expect(failures).toEqual(['Edit: apply_patch verification failed: context mismatch'])
    } finally {
      tailer.close()
    }
  })

  it('claims session files exclusively across two Codex panes in the same cwd', async () => {
    const toolsByPane = new Map<string, string[]>()
    const tailer = new CodexSessionTailer({
      codexHome: () => codexDir,
      pollMs: 0,
      home: root,
      onCwd: () => undefined,
      onTool: (id, call) => {
        const list = toolsByPane.get(id) ?? []
        list.push(call.text)
        toolsByPane.set(id, list)
      },
      onToolFailed: () => undefined,
      onFiles: () => undefined
    })

    try {
      const fileA = rolloutPath('rollout-2026-10-17T10-00-01-a.jsonl')
      const fileB = rolloutPath('rollout-2026-10-17T10-00-02-b.jsonl')
      fs.writeFileSync(
        fileA,
        jsonl(
          { type: 'session_meta', payload: { id: 'a', cwd: repoDir } },
          {
            type: 'response_item',
            payload: {
              type: 'function_call',
              name: 'exec_command',
              call_id: 'ca',
              arguments: JSON.stringify({ cmd: 'echo from-a' })
            }
          }
        )
      )
      fs.writeFileSync(
        fileB,
        jsonl(
          { type: 'session_meta', payload: { id: 'b', cwd: repoDir } },
          {
            type: 'response_item',
            payload: {
              type: 'function_call',
              name: 'exec_command',
              call_id: 'cb',
              arguments: JSON.stringify({ cmd: 'echo from-b' })
            }
          }
        )
      )

      tailer.attach('pane-1', repoDir)
      tailer.attach('pane-2', repoDir)
      await tailer.poll()

      const c1 = tailer.claimedFile('pane-1')
      const c2 = tailer.claimedFile('pane-2')
      expect(c1).not.toBeNull()
      expect(c2).not.toBeNull()
      expect(c1).not.toBe(c2)
      expect(new Set([c1, c2])).toEqual(new Set([fileA, fileB]))
      expect(toolsByPane.get('pane-1')).toHaveLength(1)
      expect(toolsByPane.get('pane-2')).toHaveLength(1)
      expect(toolsByPane.get('pane-1')).not.toEqual(toolsByPane.get('pane-2'))

      // Detaching pane-1 releases its claim so a new pane can attach if needed.
      tailer.detach('pane-1')
      expect(tailer.claimedFile('pane-1')).toBeNull()
    } finally {
      tailer.close()
    }
  })

  it('skips oversized lines safely without losing subsequent tool calls', async () => {
    const tools: string[] = []
    const tailer = new CodexSessionTailer({
      codexHome: () => codexDir,
      pollMs: 0,
      home: root,
      onCwd: () => undefined,
      onTool: (_id, call) => tools.push(call.text),
      onToolFailed: () => undefined,
      onFiles: () => undefined
    })

    try {
      const file = rolloutPath('rollout-2026-10-17T10-05-00-huge.jsonl')
      const giantLine = JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', blob: 'x'.repeat(700 * 1024) }
      })
      fs.writeFileSync(
        file,
        jsonl({ type: 'session_meta', payload: { id: 'h', cwd: repoDir } }) +
          giantLine +
          '\n' +
          jsonl({
            type: 'response_item',
            payload: {
              type: 'function_call',
              name: 'exec_command',
              call_id: 'after-huge',
              arguments: JSON.stringify({ cmd: 'echo survived' })
            }
          })
      )
      tailer.attach('p1', repoDir)
      await tailer.poll('p1')
      await tailer.poll('p1')
      expect(tools).toEqual(['echo survived'])
    } finally {
      tailer.close()
    }
  })

  it('skips historical records when attaching to a resumed older rollout file and matches symlinked cwd', async () => {
    const tools: string[] = []
    const tailer = new CodexSessionTailer({
      codexHome: () => codexDir,
      pollMs: 0,
      home: root,
      onCwd: () => undefined,
      onTool: (_id, call) => tools.push(call.text),
      onToolFailed: () => undefined,
      onFiles: () => undefined
    })

    try {
      const linkRepo = path.join(root, 'repo-link')
      fs.symlinkSync(repoDir, linkRepo)
      const file = rolloutPath('rollout-2026-10-16T09-00-00-old.jsonl', '2026/10/16')
      const baseMs = Date.now()
      const futureStart = baseMs + 120_000
      fs.writeFileSync(
        file,
        jsonl(
          {
            timestamp: new Date(baseMs - 10_000).toISOString(),
            type: 'session_meta',
            payload: { id: 'old', cwd: repoDir }
          },
          {
            timestamp: new Date(baseMs - 5_000).toISOString(),
            type: 'response_item',
            payload: {
              type: 'function_call',
              name: 'exec_command',
              call_id: 'old_call',
              arguments: JSON.stringify({ cmd: 'echo old-turn' })
            }
          },
          {
            timestamp: new Date(futureStart + 1_000).toISOString(),
            type: 'response_item',
            payload: {
              type: 'function_call',
              name: 'exec_command',
              call_id: 'new_call',
              arguments: JSON.stringify({ cmd: 'echo resumed-turn' })
            }
          }
        )
      )
      // Bump mtime to after futureStart as Codex does when appending to a resumed rollout.
      const mtimeSec = (futureStart + 1_000) / 1000
      fs.utimesSync(file, mtimeSec, mtimeSec)

      tailer.attach('p-resume', linkRepo, { startedAt: futureStart, paneSpawnedAt: futureStart })
      await tailer.poll('p-resume')
      expect(tailer.claimedFile('p-resume')).toBe(file)
      expect(tools).toEqual(['echo resumed-turn'])
    } finally {
      tailer.close()
    }
  })

  it('refreshes stale spawn cwd via resolveCwd without clobbering newer OSC 7 setCwd updates', async () => {
    const repo2 = path.join(root, 'repo-2')
    fs.mkdirSync(repo2, { recursive: true })
    const file1 = rolloutPath('rollout-2026-10-17T11-00-00-r1.jsonl')
    const file2 = rolloutPath('rollout-2026-10-17T11-00-01-r2.jsonl')
    fs.writeFileSync(
      file1,
      jsonl(
        { type: 'session_meta', payload: { id: 'r1', cwd: repoDir } },
        {
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'exec_command',
            call_id: 'c_cat',
            arguments: JSON.stringify({ cmd: 'cat src/codex.ts' })
          }
        },
        {
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'c_cat',
            output: 'Chunk ID: 1\nProcess exited with code 0\nOutput:\nrejected by user'
          }
        }
      )
    )
    fs.writeFileSync(file2, jsonl({ type: 'session_meta', payload: { id: 'r2', cwd: repo2 } }))

    const files: CodexFileOp[] = []
    const failures: string[] = []
    let releaseLookup: (dir: string | null) => void = () => undefined
    let firstLookup = true
    const tailer = new CodexSessionTailer({
      codexHome: () => codexDir,
      pollMs: 0,
      home: root,
      resolveCwd: (id) => {
        if (id === 'p-cd') return Promise.resolve(repoDir)
        if (id === 'p-race' && firstLookup) {
          firstLookup = false
          return new Promise<string | null>((resolve) => {
            releaseLookup = resolve
          })
        }
        return Promise.resolve(null)
      },
      onCwd: () => undefined,
      onTool: () => undefined,
      onToolFailed: (_id, label, err) => failures.push(`${label}: ${err}`),
      onFiles: (_id, ops) => files.push(...ops)
    })

    try {
      // Spawned in root (stale cwd), user cd'd to repoDir without OSC 7: resolveCwd finds repoDir.
      tailer.attach('p-cd', root)
      await tailer.poll('p-cd')
      expect(tailer.claimedFile('p-cd')).toBe(file1)
      // Exit-0 plain text mentioning "rejected by user" records the read file with no false failure.
      expect(failures).toEqual([])
      expect(files).toEqual([
        { path: path.join(repoDir, 'src/codex.ts'), change: 'read', added: 0, removed: 0 }
      ])

      // While async resolveCwd is in flight, OSC 7 setCwd(repo2) arrives and must win over stale lookup.
      tailer.attach('p-race', root)
      tailer.setCwd('p-race', repo2)
      releaseLookup(root)
      await tailer.poll('p-race')
      expect(tailer.claimedFile('p-race')).toBe(file2)
    } finally {
      tailer.close()
    }
  })
})
