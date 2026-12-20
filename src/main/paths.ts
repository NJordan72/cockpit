import os from 'node:os'
import path from 'node:path'

const envPath = (env: NodeJS.ProcessEnv, name: string, fallback: string): string => {
  const value = env[name]?.trim()
  return value ? expandHome(value) : fallback
}

/** Root of Cockpit's user data. COCKPIT_HOME overrides it (tests, e2e). */
export const cockpitHome = (env: NodeJS.ProcessEnv = process.env): string =>
  envPath(env, 'COCKPIT_HOME', path.join(os.homedir(), '.cockpit'))

/** Claude Code's config and transcripts. */
export const claudeHome = (env: NodeJS.ProcessEnv = process.env): string =>
  envPath(env, 'CLAUDE_CONFIG_DIR', path.join(os.homedir(), '.claude'))

/** Codex's config and session logs. */
export const codexHome = (env: NodeJS.ProcessEnv = process.env): string =>
  envPath(env, 'CODEX_HOME', path.join(os.homedir(), '.codex'))

/** Antigravity CLI's settings, conversations, and caches. */
export const agyHome = (): string => path.join(os.homedir(), '.gemini', 'antigravity-cli')

export function expandHome(p: string): string {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

export function abbreviateHome(p: string): string {
  const home = os.homedir()
  if (p === home) return '~'
  if (p.startsWith(home + path.sep)) return '~' + p.slice(home.length)
  return p
}
