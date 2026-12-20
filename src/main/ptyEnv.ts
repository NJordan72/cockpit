/**
 * Variables that describe where Cockpit itself was launched from: the parent
 * terminal (tmux, iTerm, ...) when started with `bun run dev`, a Claude Code
 * session it was started from, and Electron's own. Passing them on makes
 * programs think they run inside that parent. Claude Code warns about tmux
 * focus events when it sees TMUX, and turns off transcript saving when it
 * sees it's a child of another Claude Code session. A Cockpit started from a
 * Cockpit pane gets its own COCKPIT_* values. User settings such as API keys
 * or CLAUDE_CODE_USE_BEDROCK are left alone.
 *
 * NODE_ENV is electron-vite's, not the user's: `electron-vite preview` (`bun
 * start`) sets it to `production` in Electron's environment. Passed on, every
 * Node tool in a pane runs as production, which, for one, loads Vue's
 * production build, and Vue Test Utils then records no component emits.
 */
const INHERITED_TERMINAL_VARS = new RegExp(
  '^(' +
    [
      'TMUX',
      'TMUX_PANE',
      'STY',
      'TERM_SESSION_ID',
      'TERM_PROGRAM_VERSION',
      'LC_TERMINAL',
      'LC_TERMINAL_VERSION',
      'ITERM_.*',
      'KITTY_.*',
      'GHOSTTY_.*',
      'WEZTERM_.*',
      'ALACRITTY_.*',
      'VSCODE_.*',
      'WT_SESSION',
      'ELECTRON_.*',
      'NODE_ENV',
      'CLAUDECODE',
      'CLAUDE_PID',
      'CLAUDE_CODE_ENTRYPOINT',
      'CLAUDE_CODE_EXECPATH',
      'CLAUDE_CODE_CHILD_SESSION',
      'CLAUDE_CODE_SESSION_.*',
      'CLAUDE_CODE_MESSAGING_.*',
      'COCKPIT_SESSION_ID',
      'COCKPIT_SOCKET',
      'COCKPIT_CLAUDE_SETTINGS',
      'COCKPIT_TEAM_.*'
    ].join('|') +
    ')$'
)

/** The environment a pane starts with: Cockpit's own, minus what describes where Cockpit was launched. */
export function paneEnv(parent: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(parent)) {
    if (v !== undefined && !INHERITED_TERMINAL_VARS.test(k)) env[k] = v
  }
  return env
}

/**
 * Tells Claude Code to wrap each redraw in synchronized output (DEC mode
 * 2026), so the terminal shows it in one frame instead of flickering. The
 * xterm.js in a pane supports it, but Claude Code turns it on only for
 * terminals it recognizes, and TERM_PROGRAM=Cockpit isn't one. Only Claude
 * Code reads it, so every pane gets it, shell panes and remote panes too.
 */
export const SYNC_OUTPUT_ENV = { CLAUDE_CODE_FORCE_SYNC_OUTPUT: '1' }

/**
 * Tells Antigravity CLI (agy) to emit OSC 7501 Program Status reports without
 * requiring a terminal probe reply. Only agy reads it, so every pane gets it
 * (including Shell panes, where a user may start `agy` by hand).
 */
export const AGY_OSC7501_ENV = { AGY_CLI_OSC7501: 'on' }

/** Prepends non-empty directories to a colon-separated PATH, dropping duplicates. */
export function prependPath(current: string | undefined, dirs: readonly string[]): string {
  const seen = new Set<string>()
  const out: string[] = []
  for (const d of dirs) {
    if (!d || seen.has(d)) continue
    seen.add(d)
    out.push(d)
  }
  if (current) {
    for (const d of current.split(':')) {
      if (!d || seen.has(d)) continue
      seen.add(d)
      out.push(d)
    }
  }
  return out.join(':')
}

/** Removes exact occurrences of `dir` from a colon-separated PATH. */
export function stripPathDir(current: string | undefined, dir: string): string {
  if (!current) return ''
  return current
    .split(':')
    .filter((d) => d.length > 0 && d !== dir)
    .join(':')
}

export interface SpawnEnvOptions {
  /** Cockpit pane session token, injected when provided. */
  sessionId?: string
  /** Cockpit event socket path, injected when provided. */
  socket?: string
  /** Directories prepended to PATH (e.g. ~/.cockpit/agents/bin for local Shell panes). */
  prependPath?: readonly string[]
}

/** A local pane's whole environment. `extra`, from the agent monitor, wins over the rest. */
export function spawnEnv(
  parent: NodeJS.ProcessEnv,
  extra: Record<string, string> = {},
  opts: SpawnEnvOptions = {}
): Record<string, string> {
  const env: Record<string, string> = {
    ...paneEnv(parent),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'Cockpit',
    ...SYNC_OUTPUT_ENV,
    ...AGY_OSC7501_ENV,
    LANG: parent.LANG ?? 'en_US.UTF-8',
    ...(opts.sessionId ? { COCKPIT_SESSION_ID: opts.sessionId } : {}),
    ...(opts.socket ? { COCKPIT_SOCKET: opts.socket } : {}),
    ...extra
  }
  if (opts.prependPath && opts.prependPath.length > 0) {
    env.PATH = prependPath(env.PATH, opts.prependPath)
  }
  return env
}
