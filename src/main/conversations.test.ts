import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { ConversationHit, ConversationQuery } from '@shared/conversations'
import { encodeClaudeDir } from './agents/history'
import { Conversations, eachLine, parseAgyHistory } from './conversations'

let home: string
let app: string
let search: Conversations
let open: Record<string, string>

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const T = (minute: number): string => new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString()
const jsonl = (records: unknown[]): string => records.map((r) => JSON.stringify(r) + '\n').join('')

const user = (text: string, cwd: string, minute = 0): object => ({
  parentUuid: null,
  isSidechain: false,
  type: 'user',
  message: { role: 'user', content: text },
  timestamp: T(minute),
  cwd
})
const reply = (text: string, minute = 1): object => ({
  message: { role: 'assistant', content: [{ type: 'text', text }] },
  type: 'assistant',
  timestamp: T(minute)
})

function put(file: string, text: string, minute: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  const at = new Date(T(minute))
  fs.utimesSync(file, at, at)
}
const claude = (n: number, cwd: string, records: object[], minute: number): string => {
  const file = path.join(home, 'claude/projects', encodeClaudeDir(cwd), `${id(n)}.jsonl`)
  put(file, jsonl(records), minute)
  return file
}
const codex = (n: number, cwd: string, messages: [string, string][], minute: number): void => {
  put(
    path.join(home, `codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-${id(n)}.jsonl`),
    jsonl([
      { type: 'session_meta', payload: { id: id(n), cwd } },
      ...messages.map(([role, text]) => ({
        type: 'response_item',
        timestamp: T(minute),
        payload: { type: 'message', role, content: [{ type: 'input_text', text }] }
      }))
    ]),
    minute
  )
}

async function find(
  q: Partial<ConversationQuery> | string,
  signal = new AbortController().signal
): Promise<ConversationHit[]> {
  const query = { text: '', agent: null, dirs: null, ...(typeof q === 'string' ? { text: q } : q) }
  const hits: ConversationHit[] = []
  let done = false
  await search.search(
    query,
    (u) => {
      hits.push(...u.hits)
      done = u.done
    },
    signal
  )
  expect(done).toBe(!signal.aborted)
  return hits
}
const ids = (hits: ConversationHit[]): string[] => hits.map((h) => h.id)

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-conv-')))
  app = path.join(home, 'dev/my.app')
  fs.mkdirSync(path.join(app, 'web'), { recursive: true })
  open = {}
  search = new Conversations({
    homes: () => ({
      claude: path.join(home, 'claude'),
      codex: path.join(home, 'codex'),
      agy: path.join(home, 'agy')
    }),
    paneOf: (_agent, conversation) => open[conversation] ?? null
  })
})

afterEach(() => {
  search.close()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('Conversations', () => {
  it('searches what was said to all three agents, newest first', async () => {
    claude(
      1,
      app,
      [
        user('why does the retry loop spin?', app),
        {
          type: 'user',
          message: { content: [{ type: 'tool_result', content: 'retry in a tool result' }] }
        },
        reply('The Retry loop never sleeps.'),
        { type: 'ai-title', aiTitle: 'Fix the busy loop' }
      ],
      10
    )
    codex(
      2,
      app,
      [
        ['user', 'add a retry'],
        ['assistant', 'Added.']
      ],
      20
    )
    put(
      path.join(home, 'agy/history.jsonl'),
      jsonl([
        {
          display: '/model',
          timestamp: Date.parse(T(29)),
          workspace: app,
          conversationId: id(3),
          type: 'slash_command'
        },
        {
          display: 'explain the retry policy',
          timestamp: Date.parse(T(30)),
          workspace: app,
          conversationId: id(3)
        },
        { display: 'retry, but no conversation yet', timestamp: 1, workspace: app }
      ]),
      30
    )
    open = { [id(2)]: 'pane-7' }

    const hits = await find('RETRY')
    expect(hits.map((h) => [h.agent, h.id, h.title, h.matches, h.paneId])).toEqual([
      ['agy', id(3), 'explain the retry policy', 1, null],
      ['codex', id(2), 'add a retry', 1, 'pane-7'],
      ['claude', id(1), 'Fix the busy loop', 2, null]
    ])
    // The latest of the messages that match, not the tool result between them.
    expect(hits[2]).toMatchObject({
      snippet: 'The Retry loop never sleeps.',
      gone: false,
      at: Date.parse(T(10))
    })
    expect(ids(await find({ text: 'retry', agent: 'codex' }))).toEqual([id(2)])
  })

  it('needs every word somewhere in the conversation, its title, or its folder', async () => {
    claude(1, app, [user('fix the login page', app), reply('Done, with a test.')], 1)
    expect(ids(await find('test login'))).toEqual([id(1)])
    expect(ids(await find('login my.app'))).toEqual([id(1)])
    expect(ids(await find('"login page"'))).toEqual([id(1)])
    expect(await find('"page login"')).toEqual([])
    expect(await find('login logout')).toEqual([])
    // Matched by its folder alone, so there's no message to quote.
    expect(await find('my.app')).toMatchObject([{ snippet: '', matches: 0 }])
  })

  it('lists the latest with nothing typed, without the ones whose folder is gone', async () => {
    claude(1, app, [user('first', app), user('and then this', app, 1), reply('ok', 2)], 1)
    claude(2, '/nope/gone', [user('where did it go', '/nope/gone')], 2)
    expect(await find('')).toMatchObject([{ id: id(1), title: 'first', snippet: 'and then this' }])
    expect(await find('where')).toMatchObject([{ id: id(2), gone: true }])
  })

  it('keeps to some folders and what is below them', async () => {
    const other = path.join(home, 'dev/my.app-two')
    fs.mkdirSync(other)
    claude(1, app, [user('hello', app)], 1)
    claude(2, path.join(app, 'web'), [user('hello', path.join(app, 'web'))], 2)
    claude(3, other, [user('hello', other)], 3)
    codex(4, other, [['user', 'hello']], 4)
    expect(ids(await find({ text: 'hello', dirs: [app] }))).toEqual([id(2), id(1)])
    expect(ids(await find({ text: 'hello', dirs: [other] }))).toEqual([id(4), id(3)])
  })

  it('resumes from the folder a session started in, even after Claude moved', async () => {
    const web = path.join(app, 'web')
    claude(1, web, [user('hi', app), user('in web', web), user('back in app', app)], 1)
    const [hit] = await find('hi')
    expect(hit?.cwd.endsWith('/my.app/web')).toBe(true)
  })

  it('reads a conversation again once it has grown, and forgets on close', async () => {
    const file = claude(1, app, [user('one', app)], 1)
    expect(await find('two')).toEqual([])
    fs.appendFileSync(file, jsonl([reply('two')]))
    expect(ids(await find('two'))).toEqual([id(1)])
    search.close()
    expect(ids(await find('two'))).toEqual([id(1)])
  })

  it('stops when a newer search replaces it', async () => {
    for (let n = 1; n <= 5; n++) claude(n, app, [user('hello', app)], n)
    const stop = new AbortController()
    stop.abort()
    expect(await find('hello', stop.signal)).toEqual([])
    // Nothing half-read was kept.
    expect(await find('hello')).toHaveLength(5)
  })

  it('previews the messages around a match', async () => {
    const said = Array.from({ length: 300 }, (_, i) => reply(`message ${String(i)}`))
    claude(1, app, [user('start', app), ...said], 1)
    const [hit] = await find('"message 150"')
    const part = hit ? await search.part(hit.key, hit.index) : null
    if (!hit || !part) throw new Error('no preview')
    expect(part.total).toBe(301)
    expect(part.messages[hit.index - part.offset]?.text).toBe('message 150')
    expect(part.messages.length).toBeLessThan(150)
    // Only conversations it listed can be read.
    expect(await search.part('/etc/passwd', 0)).toBeNull()
  })
})

describe('eachLine', () => {
  it('reads lines across chunks, and drops ones too long to be conversation', async () => {
    const file = path.join(home, 'big.jsonl')
    const lines = ['a', '', 'b'.repeat(3_000_000), 'c'.repeat(3_000_000), 'é'.repeat(1_500_000)]
    fs.writeFileSync(
      file,
      [...lines, 'x'.repeat(9_000_000), 'after', 'last, no newline'].join('\n')
    )
    const got: string[] = []
    await eachLine(file, (l) => got.push(l.toString('utf8')))
    expect(got.length).toBe(7)
    expect(got.slice(0, 5).every((l, i) => l === lines[i])).toBe(true)
    expect(got.slice(5)).toEqual(['after', 'last, no newline'])
  })
})

describe('parseAgyHistory', () => {
  it('skips broken lines and ids that are not file names', () => {
    const docs = parseAgyHistory(
      '{"display":"ok","timestamp":5,"workspace":"/x","conversationId":"abc-1"}\n{oops\n' +
        '{"display":"no","timestamp":5,"workspace":"/x","conversationId":"../../etc"}\n'
    )
    expect([...docs.keys()]).toEqual(['abc-1'])
  })
})
