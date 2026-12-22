// Finds past conversations by what was said in them. Claude Code and Codex
// keep each one in a JSONL file, most of which is tool output: a 40 MB file
// holds a few hundred KB of conversation. So a search reads the files
// themselves, newest first, skipping lines nobody said anything in, and
// reports results as it goes. What was said is kept in memory while the
// dialog is up, which makes the next keystroke fast, and dropped soon after.
// Antigravity CLI keeps its conversations in a format of its own, but logs
// the prompts typed into it, so those are what's searched.
import fs from 'node:fs/promises'
import path from 'node:path'
import { validSessionId } from '@shared/config'
import {
  queryTerms,
  snippetOf,
  termPattern,
  type ConversationHit,
  type ConversationMessage,
  type ConversationPart,
  type ConversationQuery
} from '@shared/conversations'
import { pathContains } from '@shared/tasks'
import type { AgentKind } from '@shared/widgets'
import { encodeClaudeDir, newestCodexFiles, type AgentHomes } from './agents/history'
import { claudeMessage, codexMessage } from './agents/messages'
import { abbreviateHome, expandHome } from './paths'

const CHUNK_BYTES = 4 * 1024 * 1024
/** A longer line is a pasted image or a huge tool result, not something to search. */
const MAX_LINE_BYTES = 8 * 1024 * 1024
const MAX_HITS = 200
/** With nothing typed, the latest conversations are listed. */
const MAX_RECENT = 60
/** Characters of conversation kept in memory. Past this, files are read again for each search. */
const MAX_KEPT = 80_000_000
const KEEP_MS = 60_000
const MAX_CODEX_FILES = 5000
/** How often results go out while a search runs, and how long it may hold up the main process. */
const UPDATE_MS = 80
const YIELD_MS = 8
/** Messages the preview gets on each side of the one asked for, and how much of a long one. */
const AROUND = 60
const MAX_MESSAGE = 20_000

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A conversation there is, before anything in it is read. */
interface Source {
  key: string
  agent: AgentKind
  id: string
  /** Null for Antigravity CLI, whose prompts are all in one file. */
  file: string | null
  size: number
  at: number
  /** Claude Code's folder for the directory it ran in. */
  folder?: string
}

interface Doc {
  title: string | null
  /** Absolute. */
  cwd: string | null
  messages: ConversationMessage[]
  chars: number
}

const pause = (): Promise<void> => new Promise((r) => setImmediate(r))

/**
 * Calls `onLine` with each line of a file. Reading in chunks keeps memory
 * down and lets the main process do other things in between. Stops early
 * when `stop` says so.
 */
export async function eachLine(
  file: string,
  onLine: (line: Buffer) => void,
  stop: () => boolean = () => false
): Promise<void> {
  const fh = await fs.open(file, 'r')
  try {
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES)
    let rest: Buffer[] = []
    let held = 0
    /** Inside a line too long to keep. */
    let skipping = false
    for (;;) {
      const { bytesRead } = await fh.read(chunk, 0, CHUNK_BYTES, null)
      if (bytesRead === 0 || stop()) break
      let start = 0
      for (;;) {
        const nl = chunk.indexOf(0x0a, start)
        if (nl === -1 || nl >= bytesRead) break
        if (skipping) skipping = false
        else if (held === 0) onLine(chunk.subarray(start, nl))
        else if (held + nl - start <= MAX_LINE_BYTES) {
          onLine(Buffer.concat([...rest, chunk.subarray(start, nl)]))
        }
        rest = []
        held = 0
        start = nl + 1
      }
      if (skipping || start >= bytesRead) continue
      // Copied: the chunk is used again.
      const tail = Buffer.from(chunk.subarray(start, bytesRead))
      held += tail.length
      if (held > MAX_LINE_BYTES) {
        skipping = true
        rest = []
        held = 0
      } else rest.push(tail)
    }
    if (held > 0 && !skipping) onLine(Buffer.concat(rest))
  } finally {
    await fh.close()
  }
}

const parse = (line: Buffer): unknown => {
  try {
    return JSON.parse(line.toString('utf8'))
  } catch {
    return null
  }
}

// Bytes looked for before a line is parsed. Quotes inside a JSON string are
// escaped, so text that mentions one of these can't be taken for it.
const USER = Buffer.from('"type":"user"')
const ASSISTANT = Buffer.from('"type":"assistant"')
const TEXT_BLOCK = Buffer.from('"type":"text"')
const TOOL_RESULT = Buffer.from('"type":"tool_result"')
const TITLES = ['"type":"ai-title"', '"type":"custom-title"'].map((s) => Buffer.from(s))
const CODEX_MESSAGE = Buffer.from('"type":"message"')

async function readClaude(source: Source, stop: () => boolean): Promise<Doc> {
  const doc: Doc = { title: null, cwd: null, messages: [], chars: 0 }
  let named = false
  await eachLine(
    source.file ?? '',
    (line) => {
      const user = line.includes(USER)
      if (user ? line.includes(TOOL_RESULT) : !line.includes(ASSISTANT)) {
        if (user || !TITLES.some((t) => line.includes(t))) return
        const e = parse(line)
        if (!isObj(e)) return
        // The user's own name for it wins over Claude's.
        if (e.type === 'custom-title' && typeof e.customTitle === 'string') {
          doc.title = e.customTitle.trim() || doc.title
          named = true
        } else if (!named && e.type === 'ai-title' && typeof e.aiTitle === 'string') {
          doc.title = e.aiTitle.trim() || doc.title
        }
        return
      }
      if (!user && !line.includes(TEXT_BLOCK)) return
      const e = parse(line)
      if (!isObj(e)) return
      // Claude can move to another folder. Resuming works from the one the
      // session started in, which its file is under.
      if (typeof e.cwd === 'string' && path.isAbsolute(e.cwd)) {
        if (!doc.cwd || encodeClaudeDir(doc.cwd) !== source.folder) doc.cwd = e.cwd
      }
      const said = claudeMessage(e)
      if (said) add(doc, said)
    },
    stop
  )
  return doc
}

async function readCodex(source: Source, stop: () => boolean): Promise<Doc> {
  const doc: Doc = { title: null, cwd: null, messages: [], chars: 0 }
  let first = true
  await eachLine(
    source.file ?? '',
    (line) => {
      if (first) {
        first = false
        const meta = parse(line)
        const payload = isObj(meta) && isObj(meta.payload) ? meta.payload : {}
        if (typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd)) doc.cwd = payload.cwd
        return
      }
      if (!line.includes(CODEX_MESSAGE)) return
      const said = codexMessage(parse(line))
      if (said) add(doc, said)
    },
    stop
  )
  return doc
}

function add(doc: Doc, message: ConversationMessage): void {
  doc.messages.push(message)
  doc.chars += message.text.length
}

/** agy's history.jsonl: a line for each prompt, with the conversation and folder it was for. */
export function parseAgyHistory(text: string): Map<string, Doc & { at: number }> {
  const docs = new Map<string, Doc & { at: number }>()
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue
    let e: unknown
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObj(e) || !validSessionId(e.conversationId)) continue
    const said = typeof e.display === 'string' ? e.display.trim() : ''
    const at = typeof e.timestamp === 'number' && Number.isFinite(e.timestamp) ? e.timestamp : 0
    // Slash commands and shell lines aren't part of the conversation.
    if (!said || (typeof e.type === 'string' && e.type)) continue
    let doc = docs.get(e.conversationId)
    if (!doc) {
      doc = { title: null, cwd: null, messages: [], chars: 0, at: 0 }
      docs.set(e.conversationId, doc)
    }
    if (typeof e.workspace === 'string' && path.isAbsolute(e.workspace)) doc.cwd ??= e.workspace
    doc.at = Math.max(doc.at, at)
    add(doc, { role: 'user', text: said, at: at || null })
  }
  return docs
}

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i

async function claudeSources(home: string): Promise<Source[]> {
  const root = path.join(home, 'projects')
  const folders = await fs.readdir(root).catch(() => [])
  const lists = await Promise.all(
    folders.map(async (folder) => {
      const names = await fs.readdir(path.join(root, folder)).catch(() => [])
      return names.flatMap((name) => {
        const id = name.endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : ''
        return UUID.test(id) ? [{ id, folder, file: path.join(root, folder, name) }] : []
      })
    })
  )
  return stamped(
    lists.flat().map((f) => ({ ...f, key: f.file, agent: 'claude' as const, size: 0, at: 0 }))
  )
}

async function codexSources(home: string): Promise<Source[]> {
  const files = await newestCodexFiles(path.join(home, 'sessions'), MAX_CODEX_FILES)
  return stamped(
    files.flatMap((file) => {
      const id = /([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/i.exec(file)?.[1]
      return id ? [{ key: file, agent: 'codex' as const, id, file, size: 0, at: 0 }] : []
    })
  )
}

/** With each file's size and time. One that's gone by now is left out. */
async function stamped(sources: (Source & { file: string })[]): Promise<Source[]> {
  const out = await Promise.all(
    sources.map((s) =>
      fs.stat(s.file).then(
        (st) => (st.isFile() && st.size > 0 ? { ...s, size: st.size, at: st.mtimeMs } : null),
        () => null
      )
    )
  )
  return out.filter((s) => s !== null)
}

interface Match {
  index: number
  matches: number
  /** Terms found in the title or the folder count towards a match, but show no snippet. */
  inText: boolean
}

/** Where a conversation matches: every term somewhere in it, and the message with the most of them. */
export function matchDoc(
  head: string,
  messages: readonly ConversationMessage[],
  patterns: readonly RegExp[]
): Match | null {
  const all = 2 ** patterns.length - 1
  const bits = (text: string): number =>
    patterns.reduce((n, p, i) => (p.test(text) ? n | (1 << i) : n), 0)
  const count = (n: number): number => n.toString(2).replaceAll('0', '').length
  let found = bits(head)
  let best = 0
  let index = -1
  let matches = 0
  for (const [i, m] of messages.entries()) {
    const b = bits(m.text)
    if (b === 0) continue
    found |= b
    const c = count(b)
    if (c > best) {
      best = c
      matches = 0
    }
    if (c === best) {
      // The latest one says how it turned out.
      index = i
      matches++
    }
  }
  if (found !== all) return null
  return index === -1
    ? { index: messages.length - 1, matches: 0, inText: false }
    : { index, matches, inText: true }
}

export interface ConversationsOptions {
  homes: () => AgentHomes
  /** The pane a conversation is open in, or null. */
  paneOf: (agent: AgentKind, id: string) => string | null
  keepMs?: number
}

export class Conversations {
  private sources = new Map<string, Source>()
  private docs = new Map<string, { size: number; at: number; doc: Doc }>()
  private agy: { size: number; at: number; docs: Map<string, Doc & { at: number }> } | null = null
  private kept = 0
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly opts: ConversationsOptions) {}

  /**
   * Reports conversations that match, newest first, in batches. Resolves when
   * every one has been looked at, or soon after `signal` aborts.
   */
  async search(
    query: ConversationQuery,
    onUpdate: (u: { hits: ConversationHit[]; read: number; total: number; done: boolean }) => void,
    signal: AbortSignal
  ): Promise<void> {
    this.hold()
    const terms = queryTerms(query.text)
    const patterns = terms.map(termPattern)
    const dirs = query.dirs?.map((d) => expandHome(d)) ?? null
    const sources = (await this.list()).filter(
      (s) => (!query.agent || s.agent === query.agent) && couldBeIn(s, dirs)
    )
    const stop = (): boolean => signal.aborted
    const limit = terms.length > 0 ? MAX_HITS : MAX_RECENT
    const gone = new Map<string, boolean>()
    let hits: ConversationHit[] = []
    let sent = 0
    let found = 0
    let read = 0
    let worked = Date.now()
    for (const source of sources) {
      if (stop()) return
      if (Date.now() - worked > YIELD_MS) {
        await pause()
        worked = Date.now()
      }
      const doc = await this.load(source, stop)
      read++
      if (doc && doc.messages.length > 0 && doc.cwd && inDirs(doc.cwd, dirs)) {
        const { cwd } = doc
        const title = titleOf(doc)
        const m = matchDoc(`${title}\n${cwd}`, doc.messages, patterns)
        if (m) {
          let missing = gone.get(cwd)
          if (missing === undefined) {
            missing = !(await isDir(cwd))
            gone.set(cwd, missing)
          }
          // The latest list is for picking something up again.
          if (terms.length > 0 || !missing) {
            const shown = m.inText || terms.length === 0 ? doc.messages[m.index] : undefined
            hits.push({
              key: source.key,
              agent: source.agent,
              id: source.id,
              title,
              cwd: abbreviateHome(cwd),
              gone: missing,
              at: source.at,
              snippet:
                terms.length === 0
                  ? snippetOf(lastPrompt(doc), [])
                  : shown
                    ? snippetOf(shown.text, terms)
                    : '',
              index: m.index,
              matches: m.matches,
              paneId: this.opts.paneOf(source.agent, source.id)
            })
            found++
          }
        }
      }
      if (found >= limit) break
      if (Date.now() - sent > UPDATE_MS && !stop()) {
        sent = Date.now()
        onUpdate({ hits, read, total: sources.length, done: false })
        hits = []
      }
    }
    if (!stop()) onUpdate({ hits, read, total: sources.length, done: true })
  }

  /** The part of a conversation around a message, for the preview. */
  async part(key: string, index: number): Promise<ConversationPart | null> {
    this.hold()
    const source = this.sources.get(key) ?? (await this.list()).find((s) => s.key === key)
    const doc = source && (await this.load(source, () => false))
    if (!doc) return null
    const at = Math.min(Math.max(0, Math.floor(index)), Math.max(0, doc.messages.length - 1))
    const offset = Math.max(0, at - AROUND)
    return {
      key,
      messages: doc.messages.slice(offset, at + AROUND + 1).map((m) => ({
        ...m,
        text: m.text.length > MAX_MESSAGE ? `${m.text.slice(0, MAX_MESSAGE)}…` : m.text
      })),
      offset,
      total: doc.messages.length
    }
  }

  /** The dialog closed. What was read is dropped unless it opens again soon. */
  release(): void {
    this.hold()
    this.timer = setTimeout(() => this.close(), this.opts.keepMs ?? KEEP_MS)
    this.timer.unref()
  }

  close(): void {
    this.hold()
    this.docs.clear()
    this.sources.clear()
    this.agy = null
    this.kept = 0
  }

  private hold(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private async list(): Promise<Source[]> {
    const homes = this.opts.homes()
    const lists = await Promise.all([
      claudeSources(homes.claude),
      codexSources(homes.codex),
      this.agySources(homes.agy)
    ])
    const all = lists.flat().sort((a, b) => b.at - a.at)
    this.sources = new Map(all.map((s) => [s.key, s]))
    return all
  }

  private async agySources(home: string): Promise<Source[]> {
    const file = path.join(home, 'history.jsonl')
    try {
      const st = await fs.stat(file)
      if (this.agy?.size !== st.size || this.agy.at !== st.mtimeMs) {
        const docs = parseAgyHistory(await fs.readFile(file, 'utf8'))
        this.agy = { size: st.size, at: st.mtimeMs, docs }
      }
    } catch {
      return []
    }
    return [...this.agy.docs].map(([id, doc]) => ({
      key: `agy:${id}`,
      agent: 'agy',
      id,
      file: null,
      size: doc.chars,
      at: doc.at
    }))
  }

  private async load(source: Source, stop: () => boolean): Promise<Doc | null> {
    if (source.agent === 'agy') return this.agy?.docs.get(source.id) ?? null
    const had = this.docs.get(source.key)
    if (had?.size === source.size && had.at === source.at) return had.doc
    let doc: Doc
    try {
      doc = await (source.agent === 'claude' ? readClaude : readCodex)(source, stop)
    } catch {
      return null
    }
    // Cut short, so not worth keeping.
    if (stop()) return null
    if (had) this.kept -= had.doc.chars
    this.docs.delete(source.key)
    if (this.kept + doc.chars <= MAX_KEPT) {
      this.docs.set(source.key, { size: source.size, at: source.at, doc })
      this.kept += doc.chars
    }
    return doc
  }
}

const isDir = (dir: string): Promise<boolean> =>
  fs.stat(dir).then(
    (st) => st.isDirectory(),
    () => false
  )

const inDirs = (cwd: string, dirs: readonly string[] | null): boolean =>
  dirs === null || dirs.some((d) => pathContains(d, cwd))

/** False when a Claude Code session's folder rules the directories out, so it needn't be read. */
function couldBeIn(s: Source, dirs: readonly string[] | null): boolean {
  const { folder } = s
  return !folder || dirs === null || dirs.some((d) => folder.startsWith(encodeClaudeDir(d)))
}

const lastPrompt = (doc: Doc): string =>
  doc.messages.findLast((m) => m.role === 'user')?.text ?? doc.messages.at(-1)?.text ?? ''

/** The agent's title for it, or else the first thing it was asked that isn't a command. */
function titleOf(doc: Doc): string {
  if (doc.title) return doc.title
  const prompts = doc.messages.filter((m) => m.role === 'user')
  const first = prompts.find((m) => !m.text.startsWith('/')) ?? prompts[0] ?? doc.messages[0]
  const line = (first?.text ?? '').replace(/\s+/g, ' ').trim()
  return line.length > 100 ? `${line.slice(0, 99)}…` : line || 'Untitled'
}
