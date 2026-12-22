import { describe, expect, it } from 'bun:test'
import { DEFAULT_KEYBINDINGS, defaultConfig } from '@shared/config'
import type { ThemeDefinition } from '@shared/theme'
import { BUILT_IN_THEMES } from '@shared/themes'
import { matches, parseChord, type KeyEventLike } from '../../keybindings'
import {
  buildThemeCards,
  chordIdentity,
  configToDraft,
  createRowUid,
  draftToSettingsPatch,
  duplicateKeybindingError,
  findDuplicateKeybindings,
  formatHeldModifiers,
  formatKeyEventChord,
  isSettingsDraftDirty,
  isStrictSaveShortcut,
  summarizeWidgetPermissions,
  toItemActionsDraft,
  toPresetDrafts,
  validateSettingsDraft,
  withThemeOverride,
  wrapFocusIndex
} from './settingsModel'

const keyEv = (
  code: string,
  mods: { meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean } = {}
): KeyEventLike => ({
  code,
  metaKey: Boolean(mods.meta),
  ctrlKey: Boolean(mods.ctrl),
  altKey: Boolean(mods.alt),
  shiftKey: Boolean(mods.shift)
})

describe('formatKeyEventChord', () => {
  it('formats modifier + key chords in canonical order and round-trips through parseChord/matches', () => {
    const cases: { event: KeyEventLike; expected: string }[] = [
      { event: keyEv('KeyG', { meta: true, shift: true }), expected: 'Cmd+Shift+G' },
      { event: keyEv('KeyT', { meta: true }), expected: 'Cmd+T' },
      { event: keyEv('Digit9', { meta: true }), expected: 'Cmd+9' },
      { event: keyEv('ArrowLeft', { meta: true, alt: true }), expected: 'Cmd+Alt+Left' },
      { event: keyEv('BracketRight', { meta: true, shift: true }), expected: 'Cmd+Shift+]' },
      { event: keyEv('Comma', { meta: true }), expected: 'Cmd+,' },
      { event: keyEv('Backspace', { meta: true, shift: true }), expected: 'Cmd+Shift+Backspace' },
      {
        event: keyEv('KeyK', { meta: true, ctrl: true, alt: true, shift: true }),
        expected: 'Cmd+Ctrl+Alt+Shift+K'
      },
      { event: keyEv('Space', { ctrl: true }), expected: 'Ctrl+Space' },
      { event: keyEv('F12', { alt: true }), expected: 'Alt+F12' },
      { event: keyEv('F5'), expected: 'F5' },
      { event: keyEv('Escape', { meta: true }), expected: 'Cmd+Esc' },
      { event: keyEv('Minus', { meta: true }), expected: 'Cmd+-' },
      { event: keyEv('Equal', { meta: true }), expected: 'Cmd+=' },
      { event: keyEv('Backslash', { ctrl: true, shift: true }), expected: 'Ctrl+Shift+\\' }
    ]

    for (const { event, expected } of cases) {
      const result = formatKeyEventChord(event)
      expect(result).toEqual({ ok: true, chord: expected })
      if (result.ok) {
        const parsed = parseChord(result.chord)
        expect(parsed).not.toBeNull()
        if (parsed) {
          expect(matches(parsed, event)).toBe(true)
        }
      }
    }
  })

  it('treats bare Escape as cancel', () => {
    expect(formatKeyEventChord(keyEv('Escape'))).toEqual({ ok: false, reason: 'cancel' })
  })

  it('ignores modifier-only key presses', () => {
    for (const code of [
      'MetaLeft',
      'MetaRight',
      'ControlLeft',
      'AltRight',
      'ShiftLeft',
      'CapsLock'
    ]) {
      expect(formatKeyEventChord(keyEv(code, { meta: true }))).toEqual({
        ok: false,
        reason: 'modifier-only'
      })
    }
  })

  it('requires a primary modifier (Cmd/Ctrl/Alt) for non-function keys', () => {
    expect(formatKeyEventChord(keyEv('KeyA'))).toEqual({ ok: false, reason: 'needs-modifier' })
    expect(formatKeyEventChord(keyEv('KeyA', { shift: true }))).toEqual({
      ok: false,
      reason: 'needs-modifier'
    })
    expect(formatKeyEventChord(keyEv('Tab'))).toEqual({ ok: false, reason: 'needs-modifier' })
  })

  it('reports unsupported key codes cleanly', () => {
    expect(formatKeyEventChord(keyEv('MediaPlayPause', { meta: true }))).toEqual({
      ok: false,
      reason: 'unsupported'
    })
  })
})

describe('formatHeldModifiers', () => {
  it('returns empty string when no modifiers are held', () => {
    expect(
      formatHeldModifiers({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })
    ).toBe('')
  })

  it('formats held modifiers in canonical order', () => {
    expect(
      formatHeldModifiers({ metaKey: true, ctrlKey: false, altKey: true, shiftKey: true })
    ).toBe('Cmd+Alt+Shift+…')
  })
})

describe('duplicate keybinding detection', () => {
  it('finds no duplicates in DEFAULT_KEYBINDINGS', () => {
    expect(findDuplicateKeybindings(DEFAULT_KEYBINDINGS)).toEqual([])
    expect(duplicateKeybindingError([])).toBeNull()
  })

  it('detects alias-equivalent chords and formats conflicting action names', () => {
    const bindings = {
      ...DEFAULT_KEYBINDINGS,
      reviewDiff: 'Shift+Command+d'
    }
    const dups = findDuplicateKeybindings(bindings)
    expect(dups).toHaveLength(1)
    expect(dups[0]?.actions).toEqual(['splitDown', 'reviewDiff'])
    expect(dups[0]?.actionNames).toEqual(['Split down', 'Review branch diff'])
    expect(duplicateKeybindingError(dups)).toBe(
      'Duplicate keybinding ⇧⌘D shared by "Split down" and "Review branch diff".'
    )
  })

  it('ignores unbound empty strings and unparseable values', () => {
    const bindings = {
      ...DEFAULT_KEYBINDINGS,
      newTab: '',
      newShell: '   ',
      openUrl: 'Hyper+X',
      reloadPage: 'Hyper+X'
    }
    expect(chordIdentity('')).toBeNull()
    expect(chordIdentity('Hyper+X')).toBeNull()
    expect(findDuplicateKeybindings(bindings)).toEqual([])
  })

  it('summarizes 3-way conflicts and multiple conflict groups', () => {
    const bindings = {
      ...DEFAULT_KEYBINDINGS,
      reviewDiff: 'Cmd+Shift+D',
      showPlan: 'Cmd+Shift+D',
      newShell: 'Cmd+T'
    }
    const dups = findDuplicateKeybindings(bindings)
    expect(dups).toHaveLength(2)
    expect(duplicateKeybindingError(dups)).toBe(
      'Duplicate keybinding ⌘T shared by "New tab" and "New shell tab". (+1 more conflict)'
    )
    const threeWay = dups.filter((d) => d.actions.length === 3)
    expect(duplicateKeybindingError(threeWay)).toBe(
      'Duplicate keybinding ⇧⌘D shared by "Split down", "Show plan", and "Review branch diff".'
    )
  })
})

describe('isStrictSaveShortcut', () => {
  it('matches strict Cmd+S only', () => {
    expect(
      isStrictSaveShortcut({
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        key: 's'
      })
    ).toBe(true)
    expect(
      isStrictSaveShortcut({
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        key: 'S'
      })
    ).toBe(true)
  })

  it('rejects extra modifiers and other keys', () => {
    expect(
      isStrictSaveShortcut({
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: true,
        key: 's'
      })
    ).toBe(false)
    expect(
      isStrictSaveShortcut({
        metaKey: true,
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
        key: 's'
      })
    ).toBe(false)
    expect(
      isStrictSaveShortcut({
        metaKey: true,
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
        key: 's'
      })
    ).toBe(false)
    expect(
      isStrictSaveShortcut({
        metaKey: false,
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
        key: 's'
      })
    ).toBe(false)
    expect(
      isStrictSaveShortcut({
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        key: 'd'
      })
    ).toBe(false)
  })
})

describe('wrapFocusIndex', () => {
  it('wraps Tab and Shift+Tab inside modal bounds', () => {
    expect(wrapFocusIndex(0, 0, false)).toBeNull()
    expect(wrapFocusIndex(-1, 4, false)).toBe(0)
    expect(wrapFocusIndex(-1, 4, true)).toBe(3)
    expect(wrapFocusIndex(0, 4, true)).toBe(3)
    expect(wrapFocusIndex(3, 4, false)).toBe(0)
    expect(wrapFocusIndex(1, 4, false)).toBeNull()
    expect(wrapFocusIndex(2, 4, true)).toBeNull()
  })
})

describe('stable row UIDs, dirty-state tracking, and validation', () => {
  it('assigns unique UIDs to presets and item actions independent of array index', () => {
    const cfg = defaultConfig()
    const presets = toPresetDrafts(cfg.presets)
    const uids = new Set(presets.map((p) => p.uid))
    expect(uids.size).toBe(presets.length)
    expect(presets.filter((p) => p.locked).map((p) => p.id)).toEqual(['shell'])
    expect(createRowUid('x')).not.toBe(createRowUid('x'))

    const actions = toItemActionsDraft(cfg.itemActions)
    const allActionUids = [...actions.pr, ...actions.task, ...actions.runItem, ...actions.file].map(
      (a) => a.uid
    )
    expect(new Set(allActionUids).size).toBe(allActionUids.length)
  })

  it('tracks dirty state accurately and ignores live appearance/window changes', () => {
    const cfg = defaultConfig()
    const draft = configToDraft(cfg)
    expect(isSettingsDraftDirty(cfg, draft)).toBe(false)

    // Whitespace-only edit on empty editor is not dirty
    expect(isSettingsDraftDirty(cfg, { ...draft, editor: '   ' })).toBe(false)

    // Real edit marks dirty
    const edited = { ...draft, editor: 'zed' }
    expect(isSettingsDraftDirty(cfg, edited)).toBe(true)
    expect(isSettingsDraftDirty(cfg, { ...draft, turns: false })).toBe(true)
    expect(draftToSettingsPatch({ ...draft, turns: false }).turns).toBe(false)

    // Reverting restores clean state
    expect(isSettingsDraftDirty(cfg, { ...edited, editor: '' })).toBe(false)

    // Live theme/layout change on config does not create false dirty state
    const themeChangedConfig = {
      ...cfg,
      appearance: { ...cfg.appearance, theme: 'amber' }
    }
    expect(isSettingsDraftDirty(themeChangedConfig, draft)).toBe(false)
  })

  it('blocks saving when duplicate keybindings or invalid settings exist', () => {
    const cfg = defaultConfig()
    const draft = configToDraft(cfg)
    expect(validateSettingsDraft(draft)).toBeNull()

    const dupDraft = {
      ...draft,
      keybindings: { ...draft.keybindings, reviewDiff: 'Cmd+Shift+D' }
    }
    expect(validateSettingsDraft(dupDraft)).toContain('Duplicate keybinding')
    expect(validateSettingsDraft(dupDraft)).toContain('Split down')
    expect(validateSettingsDraft(dupDraft)).toContain('Review branch diff')

    expect(validateSettingsDraft({ ...draft, fontSize: '4' })).toContain('font size')
    expect(validateSettingsDraft({ ...draft, scrollback: '-1' })).toContain('Scrollback')
    expect(validateSettingsDraft({ ...draft, projectsDir: '   ' })).toContain('Projects directory')
    expect(
      validateSettingsDraft({
        ...draft,
        keybindings: { ...draft.keybindings, openSettings: 'Hyper+,' }
      })
    ).toContain('could not be parsed')
  })

  it('produces clean SettingsPatch from a draft', () => {
    const cfg = defaultConfig()
    const draft = configToDraft(cfg)
    draft.editor = ' code -g '
    draft.taskRows = [
      { uid: 't1', repo: '~/dev/cockpit/', setup: ' bun install ', copyText: '.env\n.env\n../bad' }
    ]
    const patch = draftToSettingsPatch(draft)
    expect(patch.editor).toBe('code -g')
    expect(patch.tasks).toEqual({
      '~/dev/cockpit': { setup: 'bun install', copy: ['.env'] }
    })
  })
})

describe('buildThemeCards and withThemeOverride', () => {
  it('resolves built-in and custom theme swatches including extends and errors', () => {
    const custom: ThemeDefinition = {
      id: 'neon',
      name: 'Neon',
      extends: 'amber',
      tokens: { accent: '#00ffaa' },
      terminal: {},
      dir: '~/.cockpit/themes/neon'
    }
    const broken: ThemeDefinition = {
      id: 'broken',
      name: 'broken',
      tokens: {},
      terminal: {},
      error: 'theme.json is not valid JSON'
    }
    const cards = buildThemeCards([...BUILT_IN_THEMES, custom, broken], 'Menlo')
    expect(cards.map((c) => c.id)).toEqual(['midnight', 'amber', 'paper', 'neon', 'broken'])

    const paper = cards.find((c) => c.id === 'paper')
    expect(paper?.isLight).toBe(true)
    expect(paper?.isBuiltIn).toBe(true)
    expect(paper?.swatches.bg).toBe('#f7f5f0')

    const neon = cards.find((c) => c.id === 'neon')
    expect(neon?.isBuiltIn).toBe(false)
    expect(neon?.extendsId).toBe('amber')
    expect(neon?.swatches.bg).toBe('#0c0d0f')
    expect(neon?.swatches.accent).toBe('#00ffaa')

    const errCard = cards.find((c) => c.id === 'broken')
    expect(errCard?.error).toBe('theme.json is not valid JSON')
  })

  it('sets and clears theme overrides cleanly', () => {
    const a = withThemeOverride({}, 'radius', '8px')
    expect(a).toEqual({ radius: '8px' })
    const b = withThemeOverride(a, 'radius', null)
    expect(b).toEqual({})
    expect('radius' in b).toBe(false)
  })
})

describe('summarizeWidgetPermissions', () => {
  it('returns sandboxed badge when no permissions are declared', () => {
    const badges = summarizeWidgetPermissions({
      network: [],
      openExternal: [],
      secrets: [],
      storage: false,
      sessions: null
    })
    expect(badges.map((b) => b.label)).toEqual(['No extra permissions'])
  })

  it('summarizes full permissions including sessions, labels, tasks/runs, network, storage, secrets', () => {
    const badges = summarizeWidgetPermissions({
      network: ['api.app.shortcut.com', 'uploads.shortcut.com'],
      openExternal: ['https://app.shortcut.com/*'],
      secrets: ['shortcut-token'],
      storage: true,
      sessions: 'prompt'
    })
    expect(badges.map((b) => b.label)).toEqual([
      'Network (2 hosts)',
      'External links (1)',
      'Sessions: prompt',
      'Labels',
      'Tasks & Runs',
      'Storage',
      'Secret: shortcut-token'
    ])
  })

  it('distinguishes label-only session access from prompt access', () => {
    const badges = summarizeWidgetPermissions({
      network: ['example.com'],
      openExternal: [],
      secrets: [],
      storage: false,
      sessions: 'label'
    })
    expect(badges.map((b) => b.label)).toEqual(['Network: example.com', 'Sessions: read', 'Labels'])
  })
})
