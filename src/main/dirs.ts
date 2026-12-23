import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { CockpitConfig, RecentDir } from '@shared/config'
import type { DirEntry } from '@shared/ipc'
import type { AgentKind } from '@shared/widgets'
import { agyLastUsed, claudeLastUsed, codexLastUsed } from './agents/history'
import { detectAgent } from './agents/launch'
import { abbreviateHome, expandHome } from './paths'

type Dir = Omit<DirEntry, 'usedMs' | 'usedPresetId'>

/** Subdirectories of the projects dir, most recently modified first. */
export async function listProjects(projectsDir: string, limit = 200): Promise<Dir[]> {
  const root = expandHome(projectsDir)
  let names: string[]
  try {
    names = await fs.readdir(root)
  } catch {
    return []
  }
  const entries = await Promise.all(
    names
      .filter((n) => !n.startsWith('.'))
      .map(async (name) => {
        const full = path.join(root, name)
        try {
          // stat follows symlinks, so linked project dirs are included.
          const st = await fs.stat(full)
          return st.isDirectory() ? { path: abbreviateHome(full), name, mtimeMs: st.mtimeMs } : null
        } catch {
          return null
        }
      })
  )
  return entries
    .filter((e): e is Dir => e !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit)
}

/** Task worktrees, which the start screen lists as their repository. */
export interface TaskDirs {
  /** The repository of the task a directory is in, or null. */
  repoOf(dir: string): string | null
  /** Whether a directory is in the worktrees folder at all. */
  holds(dir: string): boolean
}

const NO_TASKS: TaskDirs = { repoOf: () => null, holds: () => false }

/**
 * Recent dirs with each task's worktree counted as its repository, so a
 * repository is as recent as its newest task, and the worktrees themselves
 * stay off the list (the Tasks panel has them).
 */
export function foldTaskDirs(dirs: readonly RecentDir[], tasks: TaskDirs): RecentDir[] {
  const out = new Map<string, RecentDir>()
  for (const d of dirs) {
    const repo = tasks.repoOf(d.path)
    if (!repo && tasks.holds(d.path)) continue
    const path = repo ?? d.path
    const prev = out.get(path)
    if (!prev || d.at > prev.at) out.set(path, { ...d, path })
  }
  return [...out.values()]
}

/**
 * The projects dir's subdirectories plus recent dirs elsewhere, most recently
 * used first: by a Cockpit pane, or by Claude Code, Codex, or agy run anywhere.
 * Dirs never used sort by modification time. Recent dirs that are gone are
 * left out.
 */
export async function listDirs(
  config: Pick<CockpitConfig, 'projectsDir' | 'recentDirs' | 'presets'>,
  homes: { claude: string; codex: string; agy: string },
  tasks: TaskDirs = NO_TASKS
): Promise<DirEntry[]> {
  const projects = await listProjects(config.projectsDir)
  const listed = new Set(projects.map((p) => p.path))
  const recentDirs = foldTaskDirs(config.recentDirs, tasks)
  const others = await Promise.all(
    recentDirs
      .filter((d) => !listed.has(d.path))
      .map(async (d): Promise<Dir | null> => {
        try {
          const st = await fs.stat(expandHome(d.path))
          return st.isDirectory()
            ? { path: d.path, name: path.basename(d.path), mtimeMs: st.mtimeMs }
            : null
        } catch {
          return null
        }
      })
  )
  const dirs = [...projects, ...others.filter((d): d is Dir => d !== null)]
  const full = dirs.map((d) => expandHome(d.path))
  const [claude, codex, agy] = await Promise.all([
    claudeLastUsed(full, homes.claude),
    codexLastUsed(homes.codex),
    agyLastUsed(homes.agy)
  ])

  const recent = new Map(recentDirs.map((d) => [d.path, d]))
  const presetFor = (agent: AgentKind): string | null =>
    config.presets.find((p) => detectAgent(p.command)?.agent === agent)?.id ?? null
  const claudePreset = presetFor('claude')
  const codexPreset = presetFor('codex')
  const agyPreset = presetFor('agy')

  return dirs
    .map((d, i): DirEntry => {
      const abs = full[i] ?? d.path
      const own = recent.get(d.path)
      const uses = [
        { at: own?.at ?? 0, presetId: own?.presetId ?? null },
        { at: claude.get(abs) ?? 0, presetId: claudePreset },
        { at: codex.get(abs) ?? 0, presetId: codexPreset },
        { at: agy.get(abs) ?? 0, presetId: agyPreset }
      ]
      const last = uses.reduce((a, b) => (b.at > a.at ? b : a))
      return { ...d, usedMs: last.at, usedPresetId: last.at > 0 ? last.presetId : null }
    })
    .sort((a, b) => b.usedMs - a.usedMs || b.mtimeMs - a.mtimeMs)
}

/** Expand `~` and normalize an absolute path (stripping trailing slashes except `/`), or null if relative. */
export function normalizeAbsolutePath(p: string): string | null {
  const trimmed = p.trim()
  if (!trimmed) return null
  const expanded = expandHome(trimmed)
  if (!path.isAbsolute(expanded)) return null
  return path.resolve(expanded)
}

/** Whether `dir`, which may start with ~, is a folder on this machine. */
export async function isFolder(dir: string): Promise<boolean> {
  const abs = normalizeAbsolutePath(dir)
  if (!abs) return false
  return fs.stat(abs).then(
    (st) => st.isDirectory(),
    () => false
  )
}

/** Resolve a cwd from config/layout to an existing absolute directory. */
export async function resolveCwd(cwd: string | undefined, fallback: string): Promise<string> {
  for (const candidate of [cwd, fallback]) {
    if (!candidate) continue
    const abs = normalizeAbsolutePath(candidate)
    if (!abs) continue
    try {
      if ((await fs.stat(abs)).isDirectory()) return abs
    } catch {
      // try the next one
    }
  }
  return path.resolve(expandHome('~'))
}

function parseLsofCwd(out: string): string | null {
  const line = out.split('\n').find((l) => l.startsWith('n'))
  return line ? line.slice(1) : null
}

/** Parse `lsof -a -p <pids> -d cwd -Fn` output into a map from PID to working directory. */
export function parseLsofCwds(out: string): Map<number, string> {
  const cwds = new Map<number, string>()
  let pid: number | null = null
  let fd: string | null = null
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) {
      const n = Number(line.slice(1))
      pid = Number.isInteger(n) && n > 0 ? n : null
      fd = null
    } else if (line.startsWith('f')) {
      fd = line.slice(1)
    } else if (line.startsWith('n') && pid !== null && (fd === null || fd === 'cwd')) {
      const dir = line.slice(1)
      if (dir) cwds.set(pid, dir)
    }
  }
  return cwds
}

/** The current working directory of a process, via lsof. */
export function processCwd(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'lsof',
      ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'],
      { timeout: 2000 },
      (err, stdout) => {
        resolve(err ? null : parseLsofCwd(stdout))
      }
    )
  })
}

/**
 * Recover live PIDs from a non-zero `lsof` error only when `lsof` exited cleanly
 * with status 1 (some PIDs in the batch had already exited), never on timeout or signal.
 */
export function parseLsofError(err: unknown): Map<number, string> {
  if (typeof err !== 'object' || err === null) return new Map()
  const e = err as {
    status?: unknown
    signal?: unknown
    killed?: unknown
    code?: unknown
    stdout?: unknown
  }
  if (
    e.status === 1 &&
    (e.signal === null || e.signal === undefined) &&
    e.killed !== true &&
    e.code !== 'ETIMEDOUT' &&
    typeof e.stdout === 'string' &&
    e.stdout.length > 0
  ) {
    return parseLsofCwds(e.stdout)
  }
  return new Map()
}

/** Current working directories for multiple processes in a single `lsof` call. */
export function processCwdsSync(pids: readonly number[]): Map<number, string> {
  const valid = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))]
  if (valid.length === 0) return new Map()
  try {
    return parseLsofCwds(
      execFileSync('lsof', ['-a', '-p', valid.join(','), '-d', 'cwd', '-Fn'], {
        timeout: 2000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      })
    )
  } catch (err) {
    return parseLsofError(err)
  }
}

export function processCwdSync(pid: number): string | null {
  return processCwdsSync([pid]).get(pid) ?? null
}

/**
 * Current working directories of all live processes owned by the current user,
 * via a single `lsof -d cwd` call. Used to avoid removing non-Cockpit worktrees
 * where an external terminal or subagent process is still active.
 */
export function activeProcessCwds(timeoutMs = 3000): Promise<Set<string>> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  const args =
    uid !== null ? ['-w', '-a', '-u', String(uid), '-d', 'cwd', '-Fn'] : ['-w', '-d', 'cwd', '-Fn']
  return new Promise((resolve) => {
    execFile('lsof', args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      const out = err
        ? parseLsofError({
            status: typeof err.code === 'number' ? err.code : undefined,
            signal: err.signal,
            killed: err.killed,
            code: err.code,
            stdout
          })
        : parseLsofCwds(stdout)
      const dirs = new Set<string>()
      for (const dir of out.values()) {
        if (dir.startsWith('/')) dirs.add(dir)
      }
      resolve(dirs)
    })
  })
}
