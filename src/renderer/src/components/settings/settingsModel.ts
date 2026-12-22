import {
  DEFAULT_KEYBINDINGS,
  validHost,
  type Action,
  type CockpitConfig,
  type Keybindings,
  type Preset,
  type SettingsPatch
} from '@shared/config'
import { ITEM_KINDS, type ActionTarget, type ItemAction, type ItemKind } from '@shared/itemActions'
import { inputPattern, MODEL_RE, type Effort, type QuickCommand } from '@shared/quickCommands'
import { isRepoPath, type RepoTaskSettings, type TaskSettings } from '@shared/tasks'
import { resolveTheme, type ThemeDefinition, type ThemeOverrides } from '@shared/theme'
import { BUILT_IN_THEMES } from '@shared/themes'
import type { WidgetPermissions } from '@shared/widgets'
import { chordLabel, parseChord, type KeyEventLike } from '../../keybindings'

export type SettingsTab =
  | 'general'
  | 'appearance'
  | 'presets'
  | 'quickCommands'
  | 'itemActions'
  | 'tasks'
  | 'widgets'
  | 'keybindings'

export const ACTION_LABELS: Record<Action, string> = {
  newTab: 'New tab',
  newShell: 'New shell tab',
  newTask: 'New task',
  newTeam: 'New agent team',
  openUrl: 'Open web page',
  reloadPage: 'Reload web page',
  splitRight: 'Split right',
  splitDown: 'Split down',
  closePane: 'Close pane',
  clearPane: 'Clear pane',
  resumePane: 'Resume session',
  openEditor: 'Open project in editor',
  showPlan: 'Show plan',
  focusLeft: 'Focus pane left',
  focusRight: 'Focus pane right',
  focusUp: 'Focus pane up',
  focusDown: 'Focus pane down',
  nextTab: 'Next tab',
  prevTab: 'Previous tab',
  goToTab1: 'Go to tab 1',
  goToTab2: 'Go to tab 2',
  goToTab3: 'Go to tab 3',
  goToTab4: 'Go to tab 4',
  goToTab5: 'Go to tab 5',
  goToTab6: 'Go to tab 6',
  goToTab7: 'Go to tab 7',
  goToTab8: 'Go to tab 8',
  goToTab9: 'Go to tab 9',
  toggleSidebar: 'Toggle panels',
  kidsMode: 'Kids mode',
  quickCommand: 'Quick command',
  nextAttention: 'Next waiting or done agent',
  findInPane: 'Find in terminal',
  commandPalette: 'Command palette',
  openSettings: 'Open Settings',
  reviewDiff: 'Review branch diff',
  searchConversations: 'Search past conversations',
  followUp: 'Queue a follow-up'
}

export const ITEM_KIND_LABELS: Record<ItemKind, string> = {
  pr: 'Pull requests',
  task: 'Tasks',
  runItem: 'Run items',
  file: 'Activity files'
}

export { MODEL_RE }
export const QUICK_ID_RE = /^[A-Za-z0-9_-]{1,40}$/

let uidCounter = 0

/** Generates a stable unique React row id that never shifts on deletion or reorder. */
export function createRowUid(prefix = 'row'): string {
  uidCounter += 1
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return `${prefix}-${globalThis.crypto.randomUUID()}`
  }
  return `${prefix}-${String(uidCounter)}`
}

export interface PresetDraft {
  uid: string
  /** True only for the built-in shell preset so typing "shell-..." on a new row never locks it. */
  locked: boolean
  id: string
  name: string
  command: string
  cwd: string
  host: string
}

export interface QuickDraft {
  uid: string
  id: string
  label: string
  preset: string
  prompt: string
  model: string
  effort: Effort | ''
  cwd: string
  background: boolean
  hasInput: boolean
  inputLabel: string
  inputPattern: string
}

export interface ItemActionDraft {
  uid: string
  label: string
  command: string
  target?: ActionTarget
}

export type ItemActionsDraft = Record<ItemKind, ItemActionDraft[]>

export interface TaskRowDraft {
  uid: string
  repo: string
  setup: string
  copyText: string
}

export interface SettingsDraft {
  editor: string
  projectsDir: string
  fontFamily: string
  fontSize: string
  scrollback: string
  copyOnSelect: boolean
  turns: boolean
  presets: PresetDraft[]
  quickCommands: QuickDraft[]
  itemActions: ItemActionsDraft
  taskRows: TaskRowDraft[]
  keybindings: Keybindings
}

export function toPresetDrafts(
  presets: readonly Preset[],
  makeUid: (prefix: string) => string = createRowUid
): PresetDraft[] {
  return presets.map((p) => ({
    uid: makeUid('preset'),
    locked: p.id === 'shell',
    id: p.id,
    name: p.name,
    command: p.command ?? '',
    cwd: p.cwd,
    host: p.host ?? ''
  }))
}

export function toQuickDrafts(
  commands: readonly QuickCommand[],
  makeUid: (prefix: string) => string = createRowUid
): QuickDraft[] {
  return commands.map((c) => ({
    uid: makeUid('quick'),
    id: c.id,
    label: c.label,
    preset: c.preset,
    prompt: c.prompt,
    model: c.model ?? '',
    effort: c.effort ?? '',
    cwd: c.cwd ?? '',
    background: c.background,
    hasInput: c.input !== undefined,
    inputLabel: c.input?.label ?? 'Input',
    inputPattern: c.input?.pattern ?? ''
  }))
}

export function toItemActionsDraft(
  itemActions: Record<ItemKind, readonly ItemAction[]>,
  makeUid: (prefix: string) => string = createRowUid
): ItemActionsDraft {
  const mapKind = (kind: ItemKind): ItemActionDraft[] =>
    itemActions[kind].map((a) => ({
      uid: makeUid(`item-${kind}`),
      label: a.label,
      command: a.command,
      ...(a.target ? { target: a.target } : {})
    }))
  return {
    pr: mapKind('pr'),
    task: mapKind('task'),
    runItem: mapKind('runItem'),
    file: mapKind('file')
  }
}

export function toTaskRowDrafts(
  tasks: TaskSettings,
  makeUid: (prefix: string) => string = createRowUid
): TaskRowDraft[] {
  return Object.entries(tasks).map(([repo, s]) => ({
    uid: makeUid('task'),
    repo,
    setup: s.setup ?? '',
    copyText: s.copy.join('\n')
  }))
}

export function configToDraft(
  config: CockpitConfig,
  makeUid: (prefix: string) => string = createRowUid
): SettingsDraft {
  return {
    editor: config.editor ?? '',
    projectsDir: config.projectsDir,
    fontFamily: config.terminal.fontFamily,
    fontSize: String(config.terminal.fontSize),
    scrollback: String(config.terminal.scrollback),
    copyOnSelect: config.terminal.copyOnSelect,
    turns: config.turns,
    presets: toPresetDrafts(config.presets, makeUid),
    quickCommands: toQuickDrafts(config.quickCommands, makeUid),
    itemActions: toItemActionsDraft(config.itemActions, makeUid),
    taskRows: toTaskRowDrafts(config.tasks, makeUid),
    keybindings: { ...config.keybindings }
  }
}

/** Normalized save patch built from a validated draft. */
export function draftToSettingsPatch(draft: SettingsDraft): SettingsPatch {
  const tasks: TaskSettings = {}
  for (const row of draft.taskRows) {
    const repo = row.repo.trim().replace(/\/+$/, '')
    const copy = row.copyText
      .split('\n')
      .map((l) => l.trim().replace(/\/+$/, ''))
      .filter((l) => l.length > 0 && isRepoPath(l))
    const entry: RepoTaskSettings = { copy: [...new Set(copy)] }
    if (row.setup.trim()) entry.setup = row.setup.trim()
    tasks[repo] = entry
  }

  return {
    editor: draft.editor.trim() || null,
    projectsDir: draft.projectsDir.trim(),
    terminal: {
      fontFamily: draft.fontFamily.trim(),
      fontSize: Number(draft.fontSize),
      scrollback: Number(draft.scrollback),
      copyOnSelect: draft.copyOnSelect
    },
    turns: draft.turns,
    presets: draft.presets.map((p) => {
      const out: Preset = { id: p.id.trim(), name: p.name.trim(), cwd: p.cwd.trim() || '~' }
      if (p.command.trim()) out.command = p.command.trim()
      if (p.host.trim()) out.host = p.host.trim()
      return out
    }),
    quickCommands: draft.quickCommands.map((q) => {
      const out: QuickCommand = {
        id: q.id.trim(),
        label: q.label.trim(),
        preset: q.preset.trim(),
        prompt: q.prompt.trim(),
        background: q.background
      }
      if (q.model.trim()) out.model = q.model.trim()
      if (q.effort) out.effort = q.effort
      if (q.cwd.trim()) out.cwd = q.cwd.trim()
      if (q.hasInput) {
        out.input = {
          label: q.inputLabel.trim() || 'Input',
          ...(q.inputPattern.trim() ? { pattern: q.inputPattern.trim() } : {})
        }
      }
      return out
    }),
    itemActions: {
      pr: draft.itemActions.pr.map((a) => ({
        label: a.label.trim(),
        command: a.command.trim(),
        ...(a.target ? { target: a.target } : {})
      })),
      task: draft.itemActions.task.map((a) => ({
        label: a.label.trim(),
        command: a.command.trim(),
        ...(a.target ? { target: a.target } : {})
      })),
      runItem: draft.itemActions.runItem.map((a) => ({
        label: a.label.trim(),
        command: a.command.trim(),
        ...(a.target ? { target: a.target } : {})
      })),
      file: draft.itemActions.file.map((a) => ({
        label: a.label.trim(),
        command: a.command.trim(),
        ...(a.target ? { target: a.target } : {})
      }))
    },
    tasks,
    keybindings: Object.fromEntries(
      (Object.keys(DEFAULT_KEYBINDINGS) as Action[]).map((a) => [a, draft.keybindings[a].trim()])
    )
  }
}

/**
 * Canonical JSON snapshot of all Save-able settings fields. Excludes live-applied
 * sections (`appearance`, `windows`, etc.) so theme/layout switches do not create
 * false dirty state.
 */
export function serializeDraftForDirtyCheck(draft: SettingsDraft): string {
  const normalizedTasks = draft.taskRows.map((row) => ({
    repo: row.repo.trim().replace(/\/+$/, ''),
    setup: row.setup.trim(),
    copy: row.copyText
      .split('\n')
      .map((l) => l.trim().replace(/\/+$/, ''))
      .filter((l) => l.length > 0)
  }))
  const normalizedActions = Object.fromEntries(
    ITEM_KINDS.map((kind) => [
      kind,
      draft.itemActions[kind].map((a) => ({
        label: a.label.trim(),
        command: a.command.trim(),
        target: a.target ?? ''
      }))
    ])
  )
  const normalizedKeys = Object.fromEntries(
    (Object.keys(DEFAULT_KEYBINDINGS) as Action[]).map((a) => [a, draft.keybindings[a].trim()])
  )
  return JSON.stringify({
    editor: draft.editor.trim(),
    projectsDir: draft.projectsDir.trim(),
    fontFamily: draft.fontFamily.trim(),
    fontSize: draft.fontSize.trim(),
    scrollback: draft.scrollback.trim(),
    copyOnSelect: draft.copyOnSelect,
    turns: draft.turns,
    presets: draft.presets.map((p) => ({
      id: p.id.trim(),
      name: p.name.trim(),
      command: p.command.trim(),
      cwd: p.cwd.trim() || '~',
      host: p.host.trim()
    })),
    quickCommands: draft.quickCommands.map((q) => ({
      id: q.id.trim(),
      label: q.label.trim(),
      preset: q.preset.trim(),
      prompt: q.prompt.trim(),
      model: q.model.trim(),
      effort: q.effort,
      cwd: q.cwd.trim(),
      background: q.background,
      hasInput: q.hasInput,
      inputLabel: q.hasInput ? q.inputLabel.trim() || 'Input' : '',
      inputPattern: q.hasInput ? q.inputPattern.trim() : ''
    })),
    itemActions: normalizedActions,
    taskRows: normalizedTasks,
    keybindings: normalizedKeys
  })
}

export function serializeConfigForDirtyCheck(config: CockpitConfig): string {
  return serializeDraftForDirtyCheck(configToDraft(config, () => 'baseline'))
}

export function isSettingsDraftDirty(config: CockpitConfig, draft: SettingsDraft): boolean {
  return serializeConfigForDirtyCheck(config) !== serializeDraftForDirtyCheck(draft)
}

// ---- Key-event-to-chord formatting & duplicate detection ----

const MODIFIER_CODES = new Set([
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'CapsLock',
  'Fn'
])

const CODE_TO_KEY_TOKEN: Record<string, string> = {
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Escape: 'Esc',
  Space: 'Space',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  Backslash: '\\'
}

export type KeyRecordOutcome =
  | { ok: true; chord: string }
  | { ok: false; reason: 'cancel' | 'modifier-only' | 'needs-modifier' | 'unsupported' }

/** Convert a physical KeyboardEvent.code into Cockpit's canonical chord key token. */
export function codeToChordKey(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit[0-9]$/.test(code)) return code.slice(5)
  if (/^F([1-9]|1[0-9]|20)$/.test(code)) return code
  return CODE_TO_KEY_TOKEN[code] ?? null
}

/**
 * Convert a KeyboardEvent-like object into a normalized Cockpit chord string
 * such as `Cmd+Shift+G` or `Cmd+Alt+Left`.
 *
 * - Bare `Escape` cancels recording.
 * - Modifier-only presses are ignored while the user holds modifiers.
 * - Non-function keys require at least one primary modifier (`Cmd`, `Ctrl`, or `Alt`)
 *   so users cannot accidentally hijack plain typing in terminals or inputs.
 */
export function formatKeyEventChord(e: KeyEventLike): KeyRecordOutcome {
  if (MODIFIER_CODES.has(e.code)) {
    return { ok: false, reason: 'modifier-only' }
  }
  const hasPrimaryMod = e.metaKey || e.ctrlKey || e.altKey
  const hasAnyMod = hasPrimaryMod || e.shiftKey

  if (e.code === 'Escape' && !hasAnyMod) {
    return { ok: false, reason: 'cancel' }
  }

  const keyToken = codeToChordKey(e.code)
  if (!keyToken) {
    return { ok: false, reason: 'unsupported' }
  }

  const isFunctionKey = /^F([1-9]|1[0-9]|20)$/.test(keyToken)
  if (!hasPrimaryMod && !isFunctionKey) {
    return { ok: false, reason: 'needs-modifier' }
  }

  const parts: string[] = []
  if (e.metaKey) parts.push('Cmd')
  if (e.ctrlKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  parts.push(keyToken)

  const chord = parts.join('+')
  if (!parseChord(chord)) {
    return { ok: false, reason: 'unsupported' }
  }
  return { ok: true, chord }
}

/** Format currently held modifier keys for live recorder preview (e.g. "Cmd+Shift+…"). */
export function formatHeldModifiers(
  e: Pick<KeyEventLike, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>
): string {
  const parts: string[] = []
  if (e.metaKey) parts.push('Cmd')
  if (e.ctrlKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  return parts.length > 0 ? `${parts.join('+')}+…` : ''
}

/** Normalized identity key for duplicate comparison, or null if blank / invalid. */
export function chordIdentity(binding: string): string | null {
  const c = parseChord(binding.trim())
  if (!c) return null
  return `${c.meta ? 'M' : ''}${c.ctrl ? 'C' : ''}${c.alt ? 'A' : ''}${c.shift ? 'S' : ''}:${c.code}`
}

export interface DuplicateChordGroup {
  key: string
  /** First configured binding string in the conflict group. */
  chord: string
  /** Human-readable macOS shortcut label (e.g. "⇧⌘D"). */
  label: string
  actions: Action[]
  actionNames: string[]
}

/** Find all chords assigned to more than one action, normalized via parseChord. */
export function findDuplicateKeybindings(
  keybindings: Keybindings,
  labels: Record<Action, string> = ACTION_LABELS
): DuplicateChordGroup[] {
  const groups = new Map<string, { chord: string; label: string; actions: Action[] }>()
  for (const action of Object.keys(DEFAULT_KEYBINDINGS) as Action[]) {
    const raw = keybindings[action].trim()
    if (!raw) continue
    const id = chordIdentity(raw)
    if (!id) continue
    const existing = groups.get(id)
    if (existing) {
      existing.actions.push(action)
    } else {
      groups.set(id, { chord: raw, label: chordLabel(raw) ?? raw, actions: [action] })
    }
  }
  const duplicates: DuplicateChordGroup[] = []
  for (const [key, group] of groups) {
    if (group.actions.length > 1) {
      duplicates.push({
        key,
        chord: group.chord,
        label: group.label,
        actions: group.actions,
        actionNames: group.actions.map((a) => labels[a])
      })
    }
  }
  return duplicates
}

/** Format a human-readable blocking error naming conflicting actions, or null if none. */
export function duplicateKeybindingError(
  duplicates: readonly DuplicateChordGroup[]
): string | null {
  const first = duplicates[0]
  if (!first) return null
  const quoted = first.actionNames.map((n) => `"${n}"`)
  const joined =
    quoted.length === 2
      ? `${quoted[0] ?? ''} and ${quoted[1] ?? ''}`
      : `${quoted.slice(0, -1).join(', ')}, and ${quoted[quoted.length - 1] ?? ''}`
  const suffix =
    duplicates.length > 1
      ? ` (+${String(duplicates.length - 1)} more ${duplicates.length === 2 ? 'conflict' : 'conflicts'})`
      : ''
  return `Duplicate keybinding ${first.label} shared by ${joined}.${suffix}`
}

// ---- Validation ----

export function validateSettingsDraft(
  draft: SettingsDraft,
  labels: Record<Action, string> = ACTION_LABELS
): string | null {
  const sizeNum = Number(draft.fontSize)
  if (!draft.fontSize.trim() || !Number.isFinite(sizeNum) || sizeNum < 6 || sizeNum > 48) {
    return 'Terminal font size must be between 6 and 48.'
  }
  const scrollNum = Number(draft.scrollback)
  if (
    !draft.scrollback.trim() ||
    !Number.isInteger(scrollNum) ||
    scrollNum < 0 ||
    scrollNum > 100_000
  ) {
    return 'Scrollback must be a whole number from 0 to 100000.'
  }
  if (!draft.projectsDir.trim()) return 'Projects directory cannot be empty.'
  if (!draft.fontFamily.trim()) return 'Terminal font family cannot be empty.'

  const presetIds = new Set<string>()
  for (const p of draft.presets) {
    const id = p.id.trim()
    if (!id || !p.name.trim()) return 'Every preset needs an id and a name.'
    if (presetIds.has(id)) return `Duplicate preset id "${id}".`
    presetIds.add(id)
    if (p.host.trim() && !validHost(p.host.trim())) {
      return `Preset "${p.name}" has an invalid SSH host.`
    }
  }

  const quickIds = new Set<string>()
  for (const q of draft.quickCommands) {
    const id = q.id.trim()
    if (!QUICK_ID_RE.test(id)) {
      return `Quick command id "${id || '(empty)'}" must use letters, digits, - or _.`
    }
    if (quickIds.has(id)) return `Duplicate quick command id "${id}".`
    quickIds.add(id)
    if (!q.label.trim() || !q.prompt.trim() || !q.preset.trim()) {
      return `Quick command "${id}" needs a label, preset, and prompt.`
    }
    if (q.model.trim() && !MODEL_RE.test(q.model.trim())) {
      return `Quick command "${q.label}" has an invalid model name.`
    }
    if (q.hasInput && q.inputPattern.trim() && !inputPattern(q.inputPattern.trim())) {
      return `Quick command "${q.label}" has an invalid regular expression.`
    }
  }

  for (const kind of ITEM_KINDS) {
    for (const a of draft.itemActions[kind]) {
      if (!a.label.trim() || !a.command.trim()) {
        return `Every ${ITEM_KIND_LABELS[kind].toLowerCase()} action needs a label and command.`
      }
    }
  }

  const seenRepos = new Set<string>()
  for (const row of draft.taskRows) {
    const repo = row.repo.trim().replace(/\/+$/, '')
    if (!/^[~/]/.test(repo)) {
      return `Task repository "${repo || '(empty)'}" must start with ~ or /.`
    }
    if (seenRepos.has(repo)) return `Duplicate task repository "${repo}".`
    seenRepos.add(repo)
    for (const line of row.copyText.split('\n')) {
      const p = line.trim().replace(/\/+$/, '')
      if (p && !isRepoPath(p)) {
        return `Copy path "${p}" in ${repo} must be relative with no "..".`
      }
    }
  }

  for (const action of Object.keys(DEFAULT_KEYBINDINGS) as Action[]) {
    const val = draft.keybindings[action].trim()
    if (val && !parseChord(val)) {
      return `Keybinding for "${labels[action]}" ("${val}") could not be parsed.`
    }
  }

  const duplicateErr = duplicateKeybindingError(findDuplicateKeybindings(draft.keybindings, labels))
  if (duplicateErr) return duplicateErr

  return null
}

// ---- Keyboard & focus-trap helpers ----

export interface SaveKeyEventLike {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  key: string
}

/** Strict Cmd+S only (ignores Cmd+Shift+S, Ctrl+Cmd+S, Alt+Cmd+S). */
export function isStrictSaveShortcut(e: SaveKeyEventLike): boolean {
  return e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's'
}

/** Compute next focus index for modal Tab containment, or null when focus can proceed normally. */
export function wrapFocusIndex(
  currentIndex: number,
  total: number,
  shiftKey: boolean
): number | null {
  if (total <= 0) return null
  if (currentIndex < 0) return shiftKey ? total - 1 : 0
  if (shiftKey && currentIndex === 0) return total - 1
  if (!shiftKey && currentIndex === total - 1) return 0
  return null
}

// ---- Appearance helpers ----

export interface ThemeCardModel {
  id: string
  name: string
  isBuiltIn: boolean
  isLight: boolean
  extendsId?: string
  dir?: string
  error?: string
  swatches: {
    bg: string
    surface: string
    hover: string
    border: string
    accent: string
    accentFg: string
    fg: string
    muted: string
    red: string
    green: string
    yellow: string
    blue: string
  }
}

const BUILT_IN_THEME_IDS = new Set(BUILT_IN_THEMES.map((t) => t.id))

/** Build live preview swatch data for every built-in and user theme. */
export function buildThemeCards(
  themes: readonly ThemeDefinition[],
  terminalFont: string
): ThemeCardModel[] {
  const source = themes.length > 0 ? themes : BUILT_IN_THEMES
  return source.map((def) => {
    const resolved = resolveTheme(source, def.id, {}, terminalFont)
    const t = resolved.tokens
    return {
      id: def.id,
      name: def.name,
      isBuiltIn: BUILT_IN_THEME_IDS.has(def.id),
      isLight: t.colorScheme === 'light',
      ...(def.extends ? { extendsId: def.extends } : {}),
      ...(def.dir ? { dir: def.dir } : {}),
      ...(def.error ? { error: def.error } : {}),
      swatches: {
        bg: t.bg,
        surface: t.bgRaised,
        hover: t.bgHover,
        border: t.border,
        accent: t.accent,
        accentFg: t.accentFg,
        fg: t.fg,
        muted: t.muted,
        red: t.red,
        green: t.green,
        yellow: t.yellow,
        blue: t.blue
      }
    }
  })
}

/** Update or clear a single token in ThemeOverrides cleanly without undefined keys. */
export function withThemeOverride(
  overrides: ThemeOverrides,
  key: keyof ThemeOverrides,
  value: string | null
): ThemeOverrides {
  const next: ThemeOverrides = { ...overrides }
  if (value === null || value === '') {
    Reflect.deleteProperty(next, key)
  } else {
    next[key] = value
  }
  return next
}

// ---- Widget permission badges ----

export type PermissionTone = 'neutral' | 'accent' | 'warn'

export interface PermissionBadge {
  key: string
  label: string
  detail: string
  tone: PermissionTone
}

/** Summarize a widget manifest's declared permissions into human-readable badges. */
export function summarizeWidgetPermissions(permissions: WidgetPermissions): PermissionBadge[] {
  const badges: PermissionBadge[] = []

  if (permissions.network.length > 0) {
    const detail = permissions.network.join(', ')
    badges.push({
      key: 'network',
      label:
        permissions.network.length === 1
          ? `Network: ${permissions.network[0] ?? ''}`
          : `Network (${String(permissions.network.length)} hosts)`,
      detail: `Allowed fetch hosts: ${detail}`,
      tone: 'accent'
    })
  }

  if (permissions.openExternal.length > 0) {
    const detail = permissions.openExternal.join(', ')
    badges.push({
      key: 'openExternal',
      label:
        permissions.openExternal.length === 1
          ? 'External links (1)'
          : `External links (${String(permissions.openExternal.length)})`,
      detail: `Allowed external URLs: ${detail}`,
      tone: 'neutral'
    })
  }

  if (permissions.sessions === 'read') {
    badges.push({
      key: 'sessions',
      label: 'Sessions: read',
      detail: 'May list open terminal sessions and read their status.',
      tone: 'neutral'
    })
  } else if (permissions.sessions === 'label') {
    badges.push({
      key: 'sessions',
      label: 'Sessions: read',
      detail: 'May list open terminal sessions and read their status.',
      tone: 'neutral'
    })
    badges.push({
      key: 'labels',
      label: 'Labels',
      detail: 'May show label strips above terminal panes.',
      tone: 'accent'
    })
  } else if (permissions.sessions === 'prompt') {
    badges.push({
      key: 'sessions',
      label: 'Sessions: prompt',
      detail: 'May read sessions, start new agent sessions, and send prompts to agents.',
      tone: 'warn'
    })
    badges.push({
      key: 'labels',
      label: 'Labels',
      detail: 'May show label strips above terminal panes.',
      tone: 'accent'
    })
    badges.push({
      key: 'tasks-runs',
      label: 'Tasks & Runs',
      detail: 'May draft new tasks and submit multi-item runs (always requires confirmation).',
      tone: 'warn'
    })
  }

  if (permissions.storage) {
    badges.push({
      key: 'storage',
      label: 'Storage',
      detail: 'May persist JSON data under ~/.cockpit/data/.',
      tone: 'neutral'
    })
  }

  if (permissions.secrets.length > 0) {
    const detail = permissions.secrets.join(', ')
    badges.push({
      key: 'secrets',
      label:
        permissions.secrets.length === 1
          ? `Secret: ${permissions.secrets[0] ?? ''}`
          : `Secrets (${String(permissions.secrets.length)})`,
      detail: `Keychain-encrypted secrets: ${detail}`,
      tone: 'warn'
    })
  }

  if (badges.length === 0) {
    badges.push({
      key: 'sandboxed',
      label: 'No extra permissions',
      detail: 'Runs strictly sandboxed with no network, session, storage, or secret access.',
      tone: 'neutral'
    })
  }

  return badges
}
