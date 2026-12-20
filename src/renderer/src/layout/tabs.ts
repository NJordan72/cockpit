// Which tabs the tab bar shows. The bar can leave out the tabs of chosen
// project folders; pinned tabs and the active tab always show. Background
// runs never show until they're opened.
import type { Layout, Preset, Tab } from '@shared/config'
import { pageLabel } from '@shared/web'
import { allPanes, findPane } from './model'

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') : p)

/**
 * Normalize trailing slashes and abbreviate a `homeDir` prefix to `~` so paths
 * compare equal whether written as `~/dev` or `/Users/<me>/dev`.
 */
export function normalizePath(p: string, homeDir?: string): string {
  const trimmed = trimSlash(p)
  if (!homeDir) return trimmed
  const home = trimSlash(homeDir)
  if (!home || home === '/') return trimmed
  if (trimmed === home) return '~'
  if (trimmed.startsWith(`${home}/`)) return `~${trimmed.slice(home.length)}`
  return trimmed
}

/** The repository of the task a directory is in, or null outside one. */
export type RepoOf = (cwd: string) => string | null

const noTasks: RepoOf = () => null

/**
 * The project folder a directory is in: the folder right under the projects
 * directory that holds it (`~/dev/cockpit` for `~/dev/cockpit/src`), or the
 * directory itself when it's outside the projects directory. A task's
 * worktree is in its repository's folder.
 */
export function projectDir(
  cwd: string,
  projectsDir: string,
  repoOf: RepoOf = noTasks,
  homeDir?: string
): string {
  const normCwd = normalizePath(cwd, homeDir)
  const repo = repoOf(normCwd) ?? (normCwd !== cwd ? repoOf(cwd) : null)
  const dir = normalizePath(repo ?? normCwd, homeDir)
  const root = normalizePath(projectsDir, homeDir)
  const prefix = root === '/' ? '/' : `${root}/`
  if (!dir.startsWith(prefix)) return dir
  const first = dir.slice(prefix.length).split('/')[0]
  return first ? `${prefix}${first}` : dir
}

/** The project folders a tab's panes started in, once each. */
export function tabDirs(
  tab: Tab,
  projectsDir: string,
  repoOf: RepoOf = noTasks,
  homeDir?: string
): string[] {
  return [
    ...new Set(allPanes(tab.root).map((p) => projectDir(p.cwd, projectsDir, repoOf, homeDir)))
  ]
}

/** True when the tab isn't pinned and every pane in it is in a hidden folder. */
export function folderHidden(
  tab: Tab,
  hiddenDirs: readonly string[],
  projectsDir: string,
  repoOf: RepoOf = noTasks,
  homeDir?: string
): boolean {
  if (tab.pinned || hiddenDirs.length === 0) return false
  const hidden = new Set(hiddenDirs.map((d) => normalizePath(d, homeDir)))
  return tabDirs(tab, projectsDir, repoOf, homeDir).every((d) => hidden.has(d))
}

/** The tabs that aren't background runs: the same list when there are none. */
export const foregroundTabs = (tabs: Tab[]): Tab[] =>
  tabs.some((t) => t.background) ? tabs.filter((t) => !t.background) : tabs

/** The tabs the bar shows: the ones the filter doesn't hide, and the active one. */
export function shownTabs(
  layout: Layout,
  hiddenDirs: readonly string[],
  projectsDir: string,
  repoOf: RepoOf = noTasks,
  homeDir?: string
): Tab[] {
  const tabs = foregroundTabs(layout.tabs)
  if (hiddenDirs.length === 0) return tabs
  return tabs.filter(
    (t) => t.id === layout.activeTabId || !folderHidden(t, hiddenDirs, projectsDir, repoOf, homeDir)
  )
}

export interface TabFolder {
  dir: string
  /** How many of the tabs the filter applies to (not pinned) have a pane there. */
  tabs: number
}

/** The folders the filter can hide, sorted by path. */
export function tabFolders(
  layout: Layout,
  projectsDir: string,
  repoOf: RepoOf = noTasks,
  homeDir?: string
): TabFolder[] {
  const counts = new Map<string, number>()
  for (const t of layout.tabs) {
    if (t.pinned || t.background) continue
    for (const d of tabDirs(t, projectsDir, repoOf, homeDir)) {
      counts.set(d, (counts.get(d) ?? 0) + 1)
    }
  }
  return [...counts]
    .map(([dir, tabs]) => ({ dir, tabs }))
    .sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
}

/**
 * The index `moveTab` takes for a tab dropped at position `to` among `group`,
 * the tab ids the bar shows in the dragged tab's group (pinned or not). It
 * lands next to the shown tab it was dropped by; hidden tabs keep their places.
 */
export function dropIndex(
  tabs: readonly Tab[],
  group: readonly string[],
  tabId: string,
  to: number
): number {
  const rest = tabs.filter((t) => t.id !== tabId).map((t) => t.id)
  const others = group.filter((id) => id !== tabId)
  const before = others[to]
  if (before !== undefined) return rest.indexOf(before)
  const last = others[others.length - 1]
  return last === undefined ? rest.length : rest.indexOf(last) + 1
}

/** Maximum length kept for a terminal-reported OSC 0/2 title. */
export const MAX_TERMINAL_TITLE = 120

// Strip stray ANSI escape sequences, C0/C1 control noise, and leading braille
// spinner glyphs (e.g. Claude Code's animated working prefix).
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g
const LEADING_SPINNER = /^[\u2800-\u28ff]+/

/**
 * Clean a terminal OSC 0/2 title for tab display: remove control noise and
 * animated braille spinner prefixes, collapse whitespace, and ignore blank titles.
 */
export function normalizeTerminalTitle(raw: string): string | null {
  const cleaned = raw
    .replace(ANSI_ESCAPE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS, '')
    .trim()
    .replace(LEADING_SPINNER, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return null
  return cleaned.length > MAX_TERMINAL_TITLE
    ? cleaned.slice(0, MAX_TERMINAL_TITLE).trimEnd()
    : cleaned
}

const pathBasename = (p: string): string =>
  p === '~' ? '~' : (p.split('/').filter(Boolean).pop() ?? p)

export interface TabTitleOptions {
  presets: readonly Pick<Preset, 'id' | 'name'>[]
  /** Live terminal OSC 0/2 titles keyed by pane id. */
  terminalTitles?: ReadonlyMap<string, string>
}

/** Active terminal pane's normalized OSC title for `tab`, or null if absent/non-terminal. */
export function activeTerminalTitle(
  tab: Tab,
  terminalTitles?: ReadonlyMap<string, string>
): string | null {
  if (!terminalTitles) return null
  const pane = findPane(tab.root, tab.activePaneId)
  if (!pane || pane.url || pane.pr || pane.review || pane.teamBoard) return null
  const raw = terminalTitles.get(pane.id)
  return raw ? normalizeTerminalTitle(raw) : null
}

/**
 * Automatic label for a tab without an explicit user name: web/PR/review titles
 * for non-terminal panes, else the active terminal pane's OSC title when set,
 * falling back to `<preset> · <folder>`.
 */
export function tabAutoTitle(tab: Tab, { presets, terminalTitles }: TabTitleOptions): string {
  const pane = findPane(tab.root, tab.activePaneId)
  if (!pane) return 'Tab'
  if (pane.url) return pane.title ?? pageLabel(pane.url)
  if (pane.pr) return `#${String(pane.pr.number)}${pane.title ? ` ${pane.title}` : ''}`
  if (pane.review) {
    return `Diff · ${pane.title ?? pane.review.branch ?? pathBasename(pane.review.dir)}`
  }
  if (pane.teamBoard) {
    return `Board · ${pane.title ?? pane.teamBoard}`
  }
  const osc = activeTerminalTitle(tab, terminalTitles)
  if (osc) return osc
  const preset = presets.find((p) => p.id === pane.presetId)
  return `${preset?.name ?? pane.presetId} · ${pathBasename(pane.cwd)}`
}

/** Displayed label for a tab: an explicit user `tab.name` always wins over automatic/OSC titles. */
export function tabDisplayTitle(tab: Tab, opts: TabTitleOptions): string {
  const explicit = tab.name?.trim()
  return explicit && explicit.length > 0 ? explicit : tabAutoTitle(tab, opts)
}
