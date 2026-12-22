import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_KEYBINDINGS,
  validHost,
  type Action,
  type CockpitConfig,
  type Keybindings
} from '@shared/config'
import {
  ITEM_FIELDS,
  ITEM_KINDS,
  MAX_ITEM_ACTIONS,
  WORKTREE_KINDS,
  type ActionTarget,
  type ItemKind
} from '@shared/itemActions'
import { EFFORTS, inputPattern, MAX_QUICK_COMMANDS, type Effort } from '@shared/quickCommands'
import { chordLabel } from '../keybindings'
import { AppearanceTab } from './settings/AppearanceTab'
import { KeyRecorder } from './settings/KeyRecorder'
import {
  ACTION_LABELS,
  ITEM_KIND_LABELS,
  MODEL_RE,
  QUICK_ID_RE,
  createRowUid,
  draftToSettingsPatch,
  findDuplicateKeybindings,
  isSettingsDraftDirty,
  isStrictSaveShortcut,
  toItemActionsDraft,
  toPresetDrafts,
  toQuickDrafts,
  toTaskRowDrafts,
  validateSettingsDraft,
  wrapFocusIndex,
  type ItemActionDraft,
  type ItemActionsDraft,
  type PresetDraft,
  type QuickDraft,
  type SettingsDraft,
  type SettingsTab,
  type TaskRowDraft
} from './settings/settingsModel'
import { WidgetsTab } from './settings/WidgetsTab'

export interface SettingsDialogProps {
  config: CockpitConfig
  onClose: () => void
  /** Optional starting tab when opening Settings to a specific section. */
  initialTab?: SettingsTab
  /** Optional hook for App to reload widget iframes in addition to refreshing discovery. */
  onReloadWidgets?: () => void
  /** Optional hook for App to reload a single widget iframe. */
  onReloadWidget?: (widgetId: string) => void
}

const TABS: { id: SettingsTab; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'presets', label: 'Presets' },
  { id: 'quickCommands', label: 'Quick Commands' },
  { id: 'itemActions', label: 'Item Actions' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'widgets', label: 'Widgets' },
  { id: 'keybindings', label: 'Keybindings' }
]

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])'
].join(', ')

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (el) => el.getClientRects().length > 0 && !el.hasAttribute('inert')
  )
}

/**
 * Tabbed in-app Settings studio (Cmd+,). Edits General, Appearance, Presets,
 * Quick Commands, Item Actions, Tasks, Widgets, and Keybindings, writing
 * validated updates to ~/.cockpit/config.json through main.
 */
export function SettingsDialog({
  config,
  onClose,
  initialTab = 'general',
  onReloadWidgets,
  onReloadWidget
}: SettingsDialogProps): React.JSX.Element {
  const [tab, setTab] = useState<SettingsTab>(initialTab)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [recordingAction, setRecordingAction] = useState<Action | null>(null)
  const [keyFilter, setKeyFilter] = useState('')

  const dialogRef = useRef<HTMLDivElement>(null)
  const keepEditingRef = useRef<HTMLButtonElement>(null)
  const tabRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({})

  // General
  const [editor, setEditor] = useState(config.editor ?? '')
  const [projectsDir, setProjectsDir] = useState(config.projectsDir)
  const [fontFamily, setFontFamily] = useState(config.terminal.fontFamily)
  const [fontSize, setFontSize] = useState(String(config.terminal.fontSize))
  const [scrollback, setScrollback] = useState(String(config.terminal.scrollback))
  const [copyOnSelect, setCopyOnSelect] = useState(config.terminal.copyOnSelect)
  const [turns, setTurns] = useState(config.turns)

  // Presets (keyed by stable unique uid)
  const [presets, setPresets] = useState<PresetDraft[]>(() => toPresetDrafts(config.presets))

  // Quick Commands (keyed by stable unique uid)
  const [quickCommands, setQuickCommands] = useState<QuickDraft[]>(() =>
    toQuickDrafts(config.quickCommands)
  )

  // Item Actions (keyed by stable unique uid)
  const [itemKind, setItemKind] = useState<ItemKind>('pr')
  const [itemActions, setItemActions] = useState<ItemActionsDraft>(() =>
    toItemActionsDraft(config.itemActions)
  )

  // Tasks (keyed by stable unique uid)
  const [taskRows, setTaskRows] = useState<TaskRowDraft[]>(() => toTaskRowDrafts(config.tasks))
  const [detectingUid, setDetectingUid] = useState<string | null>(null)

  // Keybindings
  const [keybindings, setKeybindings] = useState<Keybindings>(() => ({ ...config.keybindings }))

  const draft = useMemo<SettingsDraft>(
    () => ({
      editor,
      projectsDir,
      fontFamily,
      fontSize,
      scrollback,
      copyOnSelect,
      turns,
      presets,
      quickCommands,
      itemActions,
      taskRows,
      keybindings
    }),
    [
      editor,
      projectsDir,
      fontFamily,
      fontSize,
      scrollback,
      copyOnSelect,
      turns,
      presets,
      quickCommands,
      itemActions,
      taskRows,
      keybindings
    ]
  )

  const isDirty = useMemo(() => isSettingsDraftDirty(config, draft), [config, draft])
  const showDiscardConfirm = confirmDiscard && isDirty

  const duplicates = useMemo(
    () => findDuplicateKeybindings(keybindings, ACTION_LABELS),
    [keybindings]
  )
  const duplicateActions = useMemo(
    () => new Set<Action>(duplicates.flatMap((d) => d.actions)),
    [duplicates]
  )
  const validationError = useMemo(() => validateSettingsDraft(draft, ACTION_LABELS), [draft])

  // Auto-focus inside the dialog on mount so keystrokes never leak into the terminal behind it.
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (document.activeElement instanceof HTMLElement && !dialog.contains(document.activeElement)) {
      document.activeElement.blur()
    }
    const activeTabBtn = dialog.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    const firstFocusable = activeTabBtn ?? getFocusableElements(dialog)[0] ?? dialog
    firstFocusable.focus()
  }, [])

  // When the inline unsaved-changes confirmation strip opens, focus the safe default ("Keep editing").
  useEffect(() => {
    if (showDiscardConfirm) {
      keepEditingRef.current?.focus()
    }
  }, [showDiscardConfirm])

  const selectTab = useCallback((next: SettingsTab): void => {
    setRecordingAction(null)
    setTab(next)
  }, [])

  const requestClose = useCallback((): void => {
    if (saving) return
    setRecordingAction(null)
    if (isDirty) {
      setConfirmDiscard(true)
      return
    }
    onClose()
  }, [saving, isDirty, onClose])

  const save = useCallback(async (): Promise<void> => {
    if (saving || validationError !== null) return
    setSaving(true)
    setSaveError(null)
    setConfirmDiscard(false)
    setRecordingAction(null)
    const patch = draftToSettingsPatch(draft)
    try {
      await window.cockpit.config.save(patch)
      onClose()
    } catch (err: unknown) {
      setSaveError(String(err))
      setSaving(false)
    }
  }, [saving, validationError, draft, onClose])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (recordingAction !== null) return

      if (e.key === 'Tab') {
        const dialog = dialogRef.current
        if (!dialog) return
        const focusables = getFocusableElements(dialog)
        if (focusables.length === 0) {
          e.preventDefault()
          dialog.focus()
          return
        }
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
        const currentIndex = active ? focusables.indexOf(active) : -1
        const nextIndex = wrapFocusIndex(currentIndex, focusables.length, e.shiftKey)
        if (nextIndex !== null) {
          e.preventDefault()
          focusables[nextIndex]?.focus()
        }
        return
      }

      if (e.key === 'Escape' && !saving) {
        e.preventDefault()
        if (showDiscardConfirm) {
          setConfirmDiscard(false)
        } else {
          requestClose()
        }
        return
      }

      if (isStrictSaveShortcut(e)) {
        e.preventDefault()
        void save()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [recordingAction, saving, showDiscardConfirm, requestClose, save])

  const onTabListKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') {
      return
    }
    e.preventDefault()
    const currentIdx = TABS.findIndex((t) => t.id === tab)
    let nextIdx: number
    if (e.key === 'ArrowRight') nextIdx = (currentIdx + 1) % TABS.length
    else if (e.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + TABS.length) % TABS.length
    else if (e.key === 'Home') nextIdx = 0
    else nextIdx = TABS.length - 1
    const nextTab = TABS[nextIdx]
    if (nextTab) {
      selectTab(nextTab.id)
      tabRefs.current[nextTab.id]?.focus()
    }
  }

  const updatePreset = (uid: string, patch: Partial<PresetDraft>): void => {
    setPresets((list) => list.map((p) => (p.uid === uid ? { ...p, ...patch } : p)))
  }

  const updateQuick = (uid: string, patch: Partial<QuickDraft>): void => {
    setQuickCommands((list) => list.map((q) => (q.uid === uid ? { ...q, ...patch } : q)))
  }

  const updateItemAction = (kind: ItemKind, uid: string, patch: Partial<ItemActionDraft>): void => {
    setItemActions((all) => ({
      ...all,
      [kind]: all[kind].map((a) => (a.uid === uid ? { ...a, ...patch } : a))
    }))
  }

  const updateTaskRow = (uid: string, patch: Partial<TaskRowDraft>): void => {
    setTaskRows((list) => list.map((r) => (r.uid === uid ? { ...r, ...patch } : r)))
  }

  const detectForRow = async (row: TaskRowDraft): Promise<void> => {
    if (!row.repo.trim() || detectingUid !== null) return
    setDetectingUid(row.uid)
    try {
      const suggestion = await window.cockpit.tasks.detectSetup(row.repo.trim())
      if (suggestion) {
        updateTaskRow(row.uid, {
          repo: suggestion.repo,
          ...(suggestion.setup ? { setup: suggestion.setup } : {}),
          ...(suggestion.copy.length > 0 ? { copyText: suggestion.copy.join('\n') } : {})
        })
      }
    } finally {
      setDetectingUid(null)
    }
  }

  const visibleActions = useMemo(() => {
    const q = keyFilter.trim().toLowerCase()
    const all = Object.keys(DEFAULT_KEYBINDINGS) as Action[]
    if (!q) return all
    return all.filter((action) => {
      const name = ACTION_LABELS[action].toLowerCase()
      const chord = keybindings[action].toLowerCase()
      const symbol = (chordLabel(keybindings[action].trim()) ?? '').toLowerCase()
      return (
        name.includes(q) ||
        action.toLowerCase().includes(q) ||
        chord.includes(q) ||
        symbol.includes(q)
      )
    })
  }, [keyFilter, keybindings])

  return (
    <div
      className="picker-backdrop"
      onMouseDown={() => {
        requestClose()
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="secret-prompt settings-dialog"
        style={{ width: 'min(860px, 94vw)' }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-dialog-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="settings-head">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              paddingBottom: 10,
              flex: 'none'
            }}
          >
            <span
              id="settings-dialog-title"
              className="settings-title"
              style={{ paddingBottom: 0 }}
            >
              Settings
            </span>
            {isDirty && (
              <span
                title="Unsaved changes"
                aria-label="Unsaved changes"
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: 'var(--accent)',
                  display: 'inline-block'
                }}
              />
            )}
          </div>
          <div
            className="settings-tabs"
            role="tablist"
            aria-label="Settings sections"
            onKeyDown={onTabListKeyDown}
          >
            {TABS.map((t) => (
              <button
                key={t.id}
                ref={(el) => {
                  tabRefs.current[t.id] = el
                }}
                type="button"
                role="tab"
                id={`settings-tab-${t.id}`}
                aria-selected={tab === t.id}
                aria-controls={`settings-panel-${t.id}`}
                className={tab === t.id ? 'on' : ''}
                style={{ padding: '6px 9px 10px' }}
                onClick={() => selectTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div
          className="settings-body"
          role="tabpanel"
          id={`settings-panel-${tab}`}
          aria-labelledby={`settings-tab-${tab}`}
        >
          {tab === 'general' && (
            <div className="settings-section">
              <div className="settings-field">
                <label className="secret-label" htmlFor="settings-editor">
                  Editor command
                </label>
                <input
                  id="settings-editor"
                  className="picker-input"
                  spellCheck={false}
                  placeholder="Default app (e.g. zed, code -g, cursor)"
                  value={editor}
                  onChange={(e) => setEditor(e.target.value)}
                />
                <span className="settings-help">
                  Runs through your login shell with the file or project path appended. Leave blank
                  for macOS default app / Finder.
                </span>
              </div>

              <div className="settings-field">
                <label className="secret-label" htmlFor="settings-projects-dir">
                  Projects directory
                </label>
                <input
                  id="settings-projects-dir"
                  className="picker-input"
                  spellCheck={false}
                  placeholder="~/dev"
                  value={projectsDir}
                  onChange={(e) => setProjectsDir(e.target.value)}
                />
                <span className="settings-help">
                  Subdirectories listed in the start screen and Cmd+T picker.
                </span>
              </div>

              <div className="settings-divider" />

              <div className="settings-field">
                <label className="secret-label" htmlFor="settings-font-family">
                  Terminal font family
                </label>
                <input
                  id="settings-font-family"
                  className="picker-input settings-mono"
                  spellCheck={false}
                  value={fontFamily}
                  onChange={(e) => setFontFamily(e.target.value)}
                />
              </div>

              <div className="settings-row-2">
                <div className="settings-field">
                  <label className="secret-label" htmlFor="settings-font-size">
                    Font size (6–48)
                  </label>
                  <input
                    id="settings-font-size"
                    type="number"
                    min={6}
                    max={48}
                    className="picker-input settings-mono"
                    value={fontSize}
                    onChange={(e) => setFontSize(e.target.value)}
                  />
                </div>
                <div className="settings-field">
                  <label className="secret-label" htmlFor="settings-scrollback">
                    Scrollback lines (0–100000)
                  </label>
                  <input
                    id="settings-scrollback"
                    type="number"
                    min={0}
                    max={100_000}
                    step={500}
                    className="picker-input settings-mono"
                    value={scrollback}
                    onChange={(e) => setScrollback(e.target.value)}
                  />
                </div>
              </div>

              <label className="settings-check">
                <input
                  type="checkbox"
                  checked={copyOnSelect}
                  onChange={(e) => setCopyOnSelect(e.target.checked)}
                />
                <span>Copy text to clipboard on mouse selection</span>
              </label>

              <div className="settings-divider" />

              <label className="settings-check">
                <input
                  type="checkbox"
                  checked={turns}
                  onChange={(e) => setTurns(e.target.checked)}
                />
                <span>Keep track of what each agent turn changes</span>
              </label>
              <span className="settings-help">
                Copies changed files to ~/.cockpit/turns before and after each turn, for the
                Activity panel&apos;s Turns tab. Your repositories aren&apos;t written to, and the
                copies are deleted the next time Cockpit starts.
              </span>
            </div>
          )}

          {tab === 'appearance' && (
            <AppearanceTab
              config={config}
              fontFamily={fontFamily}
              fontSize={fontSize}
              copyOnSelect={copyOnSelect}
              onFontSizeChange={setFontSize}
              onCopyOnSelectChange={setCopyOnSelect}
            />
          )}

          {tab === 'presets' && (
            <div className="settings-section">
              <div className="settings-toolbar">
                <span className="settings-help">
                  Presets appear in the start screen and Cmd+T picker. Leave command empty for a
                  login shell; add an SSH host for remote machines.
                </span>
                <button
                  type="button"
                  className="settings-add"
                  onClick={() =>
                    setPresets((list) => [
                      ...list,
                      {
                        uid: createRowUid('preset'),
                        locked: false,
                        id: `preset-${String(list.length + 1)}`,
                        name: 'New Preset',
                        command: '',
                        cwd: projectsDir.trim() || '~',
                        host: ''
                      }
                    ])
                  }
                >
                  + Add preset
                </button>
              </div>
              {presets.map((p) => {
                const isShell = p.locked
                const hostInvalid = Boolean(p.host.trim() && !validHost(p.host.trim()))
                return (
                  <div className="settings-card" key={p.uid}>
                    <div className="settings-card-grid">
                      <label className="settings-mini">
                        <span>ID</span>
                        <input
                          className="picker-input settings-mono"
                          spellCheck={false}
                          disabled={isShell}
                          value={p.id}
                          onChange={(e) => updatePreset(p.uid, { id: e.target.value })}
                        />
                      </label>
                      <label className="settings-mini">
                        <span>Name</span>
                        <input
                          className="picker-input"
                          value={p.name}
                          onChange={(e) => updatePreset(p.uid, { name: e.target.value })}
                        />
                      </label>
                      <label className="settings-mini">
                        <span>Command</span>
                        <input
                          className="picker-input settings-mono"
                          spellCheck={false}
                          placeholder="Interactive shell"
                          value={p.command}
                          onChange={(e) => updatePreset(p.uid, { command: e.target.value })}
                        />
                      </label>
                      <label className="settings-mini">
                        <span>Default cwd</span>
                        <input
                          className="picker-input settings-mono"
                          spellCheck={false}
                          placeholder="~"
                          value={p.cwd}
                          onChange={(e) => updatePreset(p.uid, { cwd: e.target.value })}
                        />
                      </label>
                      <label className="settings-mini">
                        <span>SSH host (optional)</span>
                        <input
                          className={`picker-input settings-mono${hostInvalid ? ' invalid' : ''}`}
                          spellCheck={false}
                          placeholder="user@host"
                          value={p.host}
                          onChange={(e) => updatePreset(p.uid, { host: e.target.value })}
                        />
                      </label>
                      <div className="settings-card-actions">
                        <button
                          type="button"
                          disabled={isShell}
                          title={isShell ? 'The shell preset is required' : 'Remove preset'}
                          onClick={() => setPresets((list) => list.filter((x) => x.uid !== p.uid))}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {tab === 'quickCommands' && (
            <div className="settings-section">
              <div className="settings-toolbar">
                <span className="settings-help">
                  Prompts launched from Cmd+Shift+J. Use <code>{'{input}'}</code> where typed or
                  clipboard input should be inserted.
                </span>
                <button
                  type="button"
                  className="settings-add"
                  disabled={quickCommands.length >= MAX_QUICK_COMMANDS}
                  onClick={() => {
                    const uid = createRowUid('quick')
                    setQuickCommands((list) => [
                      ...list,
                      {
                        uid,
                        id: `cmd-${String(list.length + 1)}`,
                        label: 'New command',
                        preset: presets.find((p) => p.command)?.id ?? presets[0]?.id ?? 'shell',
                        prompt: '',
                        model: '',
                        effort: '',
                        cwd: '',
                        background: true,
                        hasInput: false,
                        inputLabel: 'Input',
                        inputPattern: ''
                      }
                    ])
                  }}
                >
                  + Add command
                </button>
              </div>
              {quickCommands.length === 0 ? (
                <p className="settings-empty">No quick commands configured yet.</p>
              ) : (
                quickCommands.map((q) => {
                  const badRegex = Boolean(
                    q.hasInput && q.inputPattern.trim() && !inputPattern(q.inputPattern.trim())
                  )
                  return (
                    <div className="settings-card" key={q.uid}>
                      <div className="settings-card-grid">
                        <label className="settings-mini">
                          <span>ID</span>
                          <input
                            className={`picker-input settings-mono${q.id && !QUICK_ID_RE.test(q.id.trim()) ? ' invalid' : ''}`}
                            spellCheck={false}
                            value={q.id}
                            onChange={(e) => updateQuick(q.uid, { id: e.target.value })}
                          />
                        </label>
                        <label className="settings-mini">
                          <span>Label</span>
                          <input
                            className="picker-input"
                            value={q.label}
                            onChange={(e) => updateQuick(q.uid, { label: e.target.value })}
                          />
                        </label>
                        <label className="settings-mini">
                          <span>Preset</span>
                          <select
                            className="picker-input"
                            value={q.preset}
                            onChange={(e) => updateQuick(q.uid, { preset: e.target.value })}
                          >
                            {presets.map((p) => (
                              <option key={p.uid} value={p.id}>
                                {p.name} ({p.id})
                              </option>
                            ))}
                            {!presets.some((p) => p.id === q.preset) && (
                              <option value={q.preset}>{q.preset} (missing)</option>
                            )}
                          </select>
                        </label>
                        <label className="settings-mini">
                          <span>Model (optional)</span>
                          <input
                            className={`picker-input settings-mono${q.model.trim() && !MODEL_RE.test(q.model.trim()) ? ' invalid' : ''}`}
                            spellCheck={false}
                            placeholder="opus, gpt-5.5"
                            value={q.model}
                            onChange={(e) => updateQuick(q.uid, { model: e.target.value })}
                          />
                        </label>
                        <label className="settings-mini">
                          <span>Effort (optional)</span>
                          <select
                            className="picker-input"
                            value={q.effort}
                            onChange={(e) =>
                              updateQuick(q.uid, { effort: e.target.value as Effort | '' })
                            }
                          >
                            <option value="">Default</option>
                            {EFFORTS.map((ef) => (
                              <option key={ef} value={ef}>
                                {ef}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="settings-mini">
                          <span>Directory (optional)</span>
                          <input
                            className="picker-input settings-mono"
                            spellCheck={false}
                            placeholder="Preset default"
                            value={q.cwd}
                            onChange={(e) => updateQuick(q.uid, { cwd: e.target.value })}
                          />
                        </label>
                      </div>
                      <label className="settings-mini settings-full">
                        <span>Prompt</span>
                        <textarea
                          className="picker-input task-prompt"
                          rows={2}
                          spellCheck={false}
                          placeholder="/standup or /approve-ship {input}"
                          value={q.prompt}
                          onChange={(e) => updateQuick(q.uid, { prompt: e.target.value })}
                        />
                      </label>
                      <div className="settings-inline-row">
                        <label className="settings-check">
                          <input
                            type="checkbox"
                            checked={q.background}
                            onChange={(e) => updateQuick(q.uid, { background: e.target.checked })}
                          />
                          <span>Run in background</span>
                        </label>
                        <label className="settings-check">
                          <input
                            type="checkbox"
                            checked={q.hasInput}
                            onChange={(e) => updateQuick(q.uid, { hasInput: e.target.checked })}
                          />
                          <span>Prompt for input</span>
                        </label>
                        <button
                          type="button"
                          className="settings-remove-inline"
                          onClick={() =>
                            setQuickCommands((list) => list.filter((x) => x.uid !== q.uid))
                          }
                        >
                          Remove
                        </button>
                      </div>
                      {q.hasInput && (
                        <div className="settings-row-2">
                          <label className="settings-mini">
                            <span>Input label</span>
                            <input
                              className="picker-input"
                              placeholder="Slack link"
                              value={q.inputLabel}
                              onChange={(e) => updateQuick(q.uid, { inputLabel: e.target.value })}
                            />
                          </label>
                          <label className="settings-mini">
                            <span>Validation regex (optional)</span>
                            <input
                              className={`picker-input settings-mono${badRegex ? ' invalid' : ''}`}
                              spellCheck={false}
                              placeholder="^https://"
                              value={q.inputPattern}
                              onChange={(e) => updateQuick(q.uid, { inputPattern: e.target.value })}
                            />
                          </label>
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          )}

          {tab === 'itemActions' && (
            <div className="settings-section">
              <div className="settings-toolbar">
                <div className="picker-presets" role="tablist" aria-label="Item kind">
                  {ITEM_KINDS.map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      role="tab"
                      aria-selected={itemKind === kind}
                      className={itemKind === kind ? 'on' : ''}
                      onClick={() => setItemKind(kind)}
                    >
                      {ITEM_KIND_LABELS[kind]} ({itemActions[kind].length})
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="settings-add"
                  disabled={itemActions[itemKind].length >= MAX_ITEM_ACTIONS}
                  onClick={() =>
                    setItemActions((all) => ({
                      ...all,
                      [itemKind]: [
                        ...all[itemKind],
                        {
                          uid: createRowUid(`item-${itemKind}`),
                          label: 'New action',
                          command: ''
                        }
                      ]
                    }))
                  }
                >
                  + Add action
                </button>
              </div>
              <p className="settings-help">
                Placeholders:{' '}
                {ITEM_FIELDS[itemKind].map((f) => (
                  <code key={f} className="settings-token">{`{${f}}`}</code>
                ))}
              </p>
              {itemActions[itemKind].length === 0 ? (
                <p className="settings-empty">
                  No right-click actions for {ITEM_KIND_LABELS[itemKind].toLowerCase()}.
                </p>
              ) : (
                itemActions[itemKind].map((a) => (
                  <div className="settings-card" key={a.uid}>
                    <div className="settings-item-action-row">
                      <label className="settings-mini">
                        <span>Label</span>
                        <input
                          className="picker-input"
                          value={a.label}
                          onChange={(e) =>
                            updateItemAction(itemKind, a.uid, { label: e.target.value })
                          }
                        />
                      </label>
                      <label className="settings-mini">
                        <span>Command / Prompt</span>
                        <input
                          className="picker-input settings-mono"
                          spellCheck={false}
                          placeholder="/code-review"
                          value={a.command}
                          onChange={(e) =>
                            updateItemAction(itemKind, a.uid, { command: e.target.value })
                          }
                        />
                      </label>
                      <label className="settings-mini">
                        <span>Target</span>
                        <select
                          className="picker-input"
                          value={a.target ?? ''}
                          onChange={(e) => {
                            const val = e.target.value as ActionTarget | ''
                            updateItemAction(itemKind, a.uid, {
                              target: val || undefined
                            })
                          }}
                        >
                          <option value="">Submenu (ask)</option>
                          <option value="here">here (focused pane)</option>
                          <option value="new">new (new tab)</option>
                          {WORKTREE_KINDS.includes(itemKind) && (
                            <option value="worktree">worktree</option>
                          )}
                        </select>
                      </label>
                      <div className="settings-card-actions">
                        <button
                          type="button"
                          onClick={() =>
                            setItemActions((all) => ({
                              ...all,
                              [itemKind]: all[itemKind].filter((x) => x.uid !== a.uid)
                            }))
                          }
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {tab === 'tasks' && (
            <div className="settings-section">
              <div className="settings-toolbar">
                <span className="settings-help">
                  Per-repository files to copy from the main checkout and setup command to run in
                  each new task worktree.
                </span>
                <button
                  type="button"
                  className="settings-add"
                  onClick={() => {
                    setTaskRows((list) => [
                      ...list,
                      {
                        uid: createRowUid('task'),
                        repo: `${projectsDir.trim().replace(/\/+$/, '') || '~/dev'}/`,
                        setup: '',
                        copyText: ''
                      }
                    ])
                  }}
                >
                  + Add repository
                </button>
              </div>
              {taskRows.length === 0 ? (
                <p className="settings-empty">
                  No per-repository task settings yet. Creating a task in a repo with .env files or
                  a lockfile will also offer to auto-detect them.
                </p>
              ) : (
                taskRows.map((row) => (
                  <div className="settings-card" key={row.uid}>
                    <div className="settings-row-2">
                      <label className="settings-mini">
                        <span>Repository path</span>
                        <input
                          className={`picker-input settings-mono${row.repo.trim() && !/^[~/]/.test(row.repo.trim()) ? ' invalid' : ''}`}
                          spellCheck={false}
                          placeholder="~/dev/cockpit"
                          value={row.repo}
                          onChange={(e) => updateTaskRow(row.uid, { repo: e.target.value })}
                        />
                      </label>
                      <label className="settings-mini">
                        <span>Setup command (optional)</span>
                        <input
                          className="picker-input settings-mono"
                          spellCheck={false}
                          placeholder="bun install"
                          value={row.setup}
                          onChange={(e) => updateTaskRow(row.uid, { setup: e.target.value })}
                        />
                      </label>
                    </div>
                    <label className="settings-mini settings-full">
                      <span>Files/folders to copy (one relative path per line)</span>
                      <textarea
                        className="picker-input task-prompt"
                        rows={2}
                        spellCheck={false}
                        placeholder={'.env\n.env.local'}
                        value={row.copyText}
                        onChange={(e) => updateTaskRow(row.uid, { copyText: e.target.value })}
                      />
                    </label>
                    <div className="settings-inline-row">
                      <button
                        type="button"
                        disabled={!row.repo.trim() || detectingUid !== null}
                        onClick={() => void detectForRow(row)}
                      >
                        {detectingUid === row.uid ? 'Detecting…' : 'Auto-detect'}
                      </button>
                      <button
                        type="button"
                        className="settings-remove-inline"
                        onClick={() => setTaskRows((list) => list.filter((r) => r.uid !== row.uid))}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {tab === 'widgets' && (
            <WidgetsTab onReloadWidgets={onReloadWidgets} onReloadWidget={onReloadWidget} />
          )}

          {tab === 'keybindings' && (
            <div className="settings-section">
              <div className="settings-toolbar">
                <span className="settings-help">
                  Click <strong>Record</strong> and press a chord (e.g. <code>Cmd+Shift+G</code>),
                  or edit directly. Clear to unbind; Esc cancels recording.
                </span>
                <button
                  type="button"
                  className="settings-add"
                  onClick={() => {
                    setRecordingAction(null)
                    setKeybindings({ ...DEFAULT_KEYBINDINGS })
                  }}
                >
                  Reset all defaults
                </button>
              </div>

              <input
                className="picker-input"
                aria-label="Filter keybindings"
                placeholder="Filter actions or shortcuts…"
                spellCheck={false}
                value={keyFilter}
                onChange={(e) => setKeyFilter(e.target.value)}
              />

              {duplicates.length > 0 && (
                <div
                  role="alert"
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    padding: '8px 10px',
                    borderRadius: 'var(--radius)',
                    border: '1px solid var(--danger)',
                    background: 'color-mix(in srgb, var(--danger) 12%, var(--bg))',
                    color: 'var(--danger)',
                    fontSize: 11
                  }}
                >
                  <strong>Resolve duplicate keybindings before saving:</strong>
                  {duplicates.map((dup) => (
                    <span key={dup.key}>
                      <code className="settings-mono" style={{ color: 'var(--fg)' }}>
                        {dup.label}
                      </code>{' '}
                      is assigned to {dup.actionNames.map((n) => `"${n}"`).join(', ')}.
                    </span>
                  ))}
                </div>
              )}

              <div className="settings-keys">
                {visibleActions.length === 0 ? (
                  <p className="settings-empty">No keybindings match &ldquo;{keyFilter}&rdquo;.</p>
                ) : (
                  visibleActions.map((action) => {
                    const val = keybindings[action]
                    const trimmed = val.trim()
                    const label = trimmed ? chordLabel(trimmed) : null
                    const invalid = Boolean(trimmed && !label)
                    const dup = duplicateActions.has(action)
                    const isDefault = trimmed === DEFAULT_KEYBINDINGS[action]
                    return (
                      <div
                        className="settings-key-row"
                        key={action}
                        style={{
                          gridTemplateColumns:
                            'minmax(160px, 1.05fr) minmax(260px, 1.6fr) 92px auto'
                        }}
                      >
                        <span className="settings-key-name">{ACTION_LABELS[action]}</span>
                        <KeyRecorder
                          actionLabel={ACTION_LABELS[action]}
                          value={val}
                          invalid={invalid}
                          duplicate={dup}
                          recording={recordingAction === action}
                          onRecordingChange={(active) => setRecordingAction(active ? action : null)}
                          onChange={(next) =>
                            setKeybindings((prev) => ({ ...prev, [action]: next }))
                          }
                        />
                        <span
                          className={`settings-key-badge${invalid ? ' invalid' : dup ? ' warn' : ''}`}
                        >
                          {invalid
                            ? 'Invalid'
                            : dup
                              ? `${label ?? ''} (dup)`
                              : (label ?? 'Unbound')}
                        </span>
                        <button
                          type="button"
                          className="settings-key-reset"
                          disabled={isDefault}
                          title={`Reset to ${DEFAULT_KEYBINDINGS[action]}`}
                          onClick={() => {
                            if (recordingAction === action) setRecordingAction(null)
                            setKeybindings((prev) => ({
                              ...prev,
                              [action]: DEFAULT_KEYBINDINGS[action]
                            }))
                          }}
                        >
                          Reset
                        </button>
                      </div>
                    )
                  })
                )}
              </div>
            </div>
          )}
        </div>

        {showDiscardConfirm && (
          <div
            role="alert"
            aria-live="assertive"
            style={{
              flex: 'none',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: '8px 16px',
              borderTop: '1px solid color-mix(in srgb, var(--yellow) 55%, var(--border))',
              background: 'color-mix(in srgb, var(--yellow) 12%, var(--bg-raised))',
              color: 'var(--fg)',
              fontSize: 12
            }}
          >
            <span>You have unsaved changes — discard them?</span>
            <div className="secret-actions">
              <button ref={keepEditingRef} type="button" onClick={() => setConfirmDiscard(false)}>
                Keep editing
              </button>
              <button
                type="button"
                style={{
                  borderColor: 'var(--danger)',
                  color: 'var(--danger)',
                  background: 'color-mix(in srgb, var(--danger) 14%, var(--bg-hover))'
                }}
                onClick={onClose}
              >
                Discard
              </button>
            </div>
          </div>
        )}

        <div className="settings-foot">
          <span className={`settings-status${validationError || saveError ? ' error' : ''}`}>
            {saveError ??
              validationError ??
              (isDirty
                ? 'Unsaved changes — press Cmd+S or click Save to apply.'
                : 'Changes save to ~/.cockpit/config.json and apply immediately.')}
          </span>
          <div className="secret-actions">
            <button type="button" disabled={saving} onClick={requestClose}>
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              disabled={saving || validationError !== null}
              onClick={() => void save()}
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
