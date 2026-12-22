// When Claude Code, Codex, and agy last ran in each directory, read from files
// they keep anyway. Claude Code has one folder of transcripts per working
// directory (~/.claude/projects/<dir>/*.jsonl). Codex logs each session to
// ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, whose first line names the
// directory. agy keeps each conversation in a SQLite file
// (~/.gemini/antigravity-cli/conversations/<id>.db) and names each
// directory's latest one in cache/last_conversations.json. A session writes
// to its file as it goes, so the file's mtime is when it last ran.
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { validSessionId } from '@shared/config'
import type { AgentKind } from '@shared/widgets'

/** Codex session files read per listing, newest first. */
const CODEX_FILES = 500
/** The cwd comes early in the first line; the rest of it is the system prompt. */
const CODEX_HEAD_BYTES = 8192
/** Open files at once while reading Codex sessions. */
const BATCH = 32
/** Cap on cached session-file cwds so long-running sessions stay bounded. */
export const MAX_CODEX_CWD_CACHE = 2000
/** Reuse a recent Codex scan across panes restored together. */
export const CODEX_SCAN_TTL_MS = 2000
const MAX_CODEX_SCAN_CACHE = 32

/** Inserts or refreshes a key in a bounded LRU Map. */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/** The folder name Claude Code makes of a path, symlinks as given. */
export function encodeClaudeDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-')
}

function realpathOrRaw(cwd: string): string {
  try {
    return fsSync.realpathSync(cwd)
  } catch {
    return cwd
  }
}

/**
 * Claude Code's folder for a working directory: resolves symlinks (falling back
 * to `cwd` if missing), then replaces everything but letters and digits with '-'.
 */
export function claudeProjectDir(cwd: string): string {
  return encodeClaudeDir(realpathOrRaw(cwd))
}

function claudeProjectDirs(cwd: string): string[] {
  const resolved = claudeProjectDir(cwd)
  const raw = encodeClaudeDir(cwd)
  return raw === resolved ? [resolved] : [resolved, raw]
}

/** The last time Claude Code wrote a transcript in each of `dirs` (absolute paths). */
export async function claudeLastUsed(
  dirs: readonly string[],
  claudeHome: string
): Promise<Map<string, number>> {
  const used = new Map<string, number>()
  await Promise.all(
    dirs.map(async (dir) => {
      let last = 0
      for (const project of claudeProjectDirs(dir)) {
        const folder = path.join(claudeHome, 'projects', project)
        let names: string[]
        try {
          names = await fs.readdir(folder)
        } catch {
          continue
        }
        const times = await Promise.all(
          names
            .filter((n) => n.endsWith('.jsonl'))
            .map((n) =>
              fs.stat(path.join(folder, n)).then(
                (st) => st.mtimeMs,
                () => 0
              )
            )
        )
        last = Math.max(last, ...times)
      }
      if (last > 0) used.set(dir, last)
    })
  )
  return used
}

/** The cwd in the first line of a Codex session file, which may be cut off. */
export function parseCodexCwd(head: string): string | null {
  const line = head.split('\n', 1)[0] ?? ''
  if (!/"type"\s*:\s*"session_meta"/.test(line)) return null
  const quoted = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(line)?.[1]
  if (!quoted) return null
  try {
    const cwd: unknown = JSON.parse(quoted)
    return typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : null
  } catch {
    return null
  }
}

/** A session file's cwd never changes once written. Bounded LRU to cap memory. */
const codexCwds = new Map<string, string>()

async function codexCwd(file: string): Promise<string | null> {
  const cached = codexCwds.get(file)
  if (cached !== undefined) {
    setBounded(codexCwds, file, cached, MAX_CODEX_CWD_CACHE)
    return cached
  }
  const fh = await fs.open(file, 'r')
  try {
    const buf = Buffer.alloc(CODEX_HEAD_BYTES)
    const { bytesRead } = await fh.read(buf, 0, CODEX_HEAD_BYTES, 0)
    const cwd = parseCodexCwd(buf.toString('utf8', 0, bytesRead))
    // A file that was just created may not have its first line yet.
    if (cwd) setBounded(codexCwds, file, cwd, MAX_CODEX_CWD_CACHE)
    return cwd
  } finally {
    await fh.close()
  }
}

/** Up to `limit` session files, newest first by the date in their path and name. */
export async function newestCodexFiles(sessions: string, limit: number): Promise<string[]> {
  const files: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch {
      return
    }
    names.sort().reverse()
    for (const name of names) {
      if (files.length >= limit) return
      const full = path.join(dir, name)
      // sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl
      if (depth < 3) {
        if (/^\d+$/.test(name)) await walk(full, depth + 1)
      } else if (name.startsWith('rollout-') && name.endsWith('.jsonl')) {
        files.push(full)
      }
    }
  }
  await walk(sessions, 0)
  return files
}

interface CachedScan {
  at: number
  promise: Promise<Map<string, number>>
}

const codexScans = new Map<string, CachedScan>()

async function scanCodexLastUsed(codexHome: string, limit: number): Promise<Map<string, number>> {
  const used = new Map<string, number>()
  const files = await newestCodexFiles(path.join(codexHome, 'sessions'), limit)
  for (let i = 0; i < files.length; i += BATCH) {
    await Promise.all(
      files.slice(i, i + BATCH).map(async (file) => {
        try {
          const [cwd, st] = await Promise.all([codexCwd(file), fs.stat(file)])
          if (cwd && st.mtimeMs > (used.get(cwd) ?? 0)) used.set(cwd, st.mtimeMs)
        } catch {
          // removed since it was listed
        }
      })
    )
  }
  return used
}

/**
 * The last time a recent Codex session ran in each directory, keyed by absolute path.
 * Deduplicates concurrent calls and caches briefly so restoring multiple Codex panes
 * doesn't re-scan 500 session files per pane.
 */
export function codexLastUsed(
  codexHome: string,
  limit = CODEX_FILES
): Promise<Map<string, number>> {
  const key = `${codexHome}\0${String(limit)}`
  const now = Date.now()
  const cached = codexScans.get(key)
  if (cached && now - cached.at < CODEX_SCAN_TTL_MS) {
    return cached.promise.then((m) => new Map(m))
  }
  const promise = scanCodexLastUsed(codexHome, limit)
  void promise.catch(() => {
    if (codexScans.get(key)?.promise === promise) codexScans.delete(key)
  })
  setBounded(codexScans, key, { at: now, promise }, MAX_CODEX_SCAN_CACHE)
  return promise.then((m) => new Map(m))
}

/** Directory to conversation id, from agy's last_conversations.json. Ids must be plain file names. */
export function parseAgyLatest(json: unknown): [string, string][] {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return []
  return Object.entries(json).filter(
    (e): e is [string, string] =>
      path.isAbsolute(e[0]) && typeof e[1] === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(e[1])
  )
}

/** The last time agy wrote to each directory's latest conversation, keyed by absolute path. */
export async function agyLastUsed(agyHome: string): Promise<Map<string, number>> {
  const used = new Map<string, number>()
  let latest: [string, string][]
  try {
    const file = path.join(agyHome, 'cache', 'last_conversations.json')
    latest = parseAgyLatest(JSON.parse(await fs.readFile(file, 'utf8')))
  } catch {
    return used
  }
  await Promise.all(
    latest.map(async ([cwd, id]) => {
      const db = path.join(agyHome, 'conversations', `${id}.db`)
      // A running session writes to the write-ahead log first.
      const times = await Promise.all(
        [db, `${db}-wal`].map((f) =>
          fs.stat(f).then(
            (st) => st.mtimeMs,
            () => 0
          )
        )
      )
      const last = Math.max(...times)
      if (last > 0) used.set(cwd, last)
    })
  )
  return used
}

export interface AgentHomes {
  claude: string
  codex: string
  agy: string
}

/**
 * Whether `agent` has a resumable conversation on disk for `cwd`: the one
 * `sessionId` names when it's given, otherwise any.
 */
export async function hasAgentSession(
  agent: AgentKind,
  cwd: string,
  homes: AgentHomes,
  sessionId?: string
): Promise<boolean> {
  switch (agent) {
    case 'claude': {
      if (sessionId && !validSessionId(sessionId)) return false
      for (const project of claudeProjectDirs(cwd)) {
        const folder = path.join(homes.claude, 'projects', project)
        if (sessionId) {
          const ok = await fs.stat(path.join(folder, `${sessionId}.jsonl`)).then(
            (st) => st.isFile(),
            () => false
          )
          if (ok) return true
          continue
        }
        try {
          const names = await fs.readdir(folder)
          if (names.some((n) => n.endsWith('.jsonl'))) return true
        } catch {
          // try next candidate
        }
      }
      return false
    }
    case 'codex': {
      if (sessionId) {
        if (!validSessionId(sessionId)) return false
        const files = await newestCodexFiles(path.join(homes.codex, 'sessions'), Infinity)
        return files.some((f) => f.endsWith(`-${sessionId}.jsonl`))
      }
      const used = await codexLastUsed(homes.codex)
      return used.has(cwd) || used.has(realpathOrRaw(cwd))
    }
    case 'agy': {
      if (sessionId) {
        if (!validSessionId(sessionId)) return false
        return fs.stat(path.join(homes.agy, 'conversations', `${sessionId}.db`)).then(
          (st) => st.isFile(),
          () => false
        )
      }
      const used = await agyLastUsed(homes.agy)
      return used.has(cwd) || used.has(realpathOrRaw(cwd))
    }
  }
}
