import { useEffect, useMemo, useState } from 'react'
import {
  terminalFontStack,
  type AppearanceSettings,
  type CockpitConfig,
  type WindowView
} from '@shared/config'
import { builtInLayout, DEFAULT_LAYOUT_ID, layoutChoices } from '@shared/layouts'
import { resolveTheme, type ThemeDefinition, type ThemeOverrides } from '@shared/theme'
import { BUILT_IN_THEMES } from '@shared/themes'
import { buildThemeCards, withThemeOverride } from './settingsModel'

export interface AppearanceTabProps {
  config: CockpitConfig
  fontFamily: string
  fontSize: string
  copyOnSelect: boolean
  onFontSizeChange: (next: string) => void
  onCopyOnSelectChange: (next: boolean) => void
}

const LAYOUT_DESCRIPTIONS: Record<string, string> = {
  classic: 'Top tab bar, terminals, and right sidebar.',
  cockpit: 'Banner & clock across the top with 3-column workspace.',
  panels: 'Dedicated panels display with no terminals.'
}

const RADIUS_OPTIONS: { label: string; value: string }[] = [
  { label: 'Theme default', value: '' },
  { label: 'Sharp (0px)', value: '0px' },
  { label: 'Subtle (4px)', value: '4px' },
  { label: 'Rounded (8px)', value: '8px' }
]

const GAP_OPTIONS: { label: string; value: string }[] = [
  { label: 'Theme default', value: '' },
  { label: 'Edge-to-edge (0px)', value: '0px' },
  { label: 'Boxed (6px)', value: '6px' },
  { label: 'Spacious (10px)', value: '10px' }
]

function LayoutDiagram({ id, active }: { id: string; active: boolean }): React.JSX.Element {
  const stroke = active ? 'var(--accent)' : 'var(--border)'
  const blockBg = active
    ? 'color-mix(in srgb, var(--accent) 16%, var(--bg-raised))'
    : 'var(--bg-raised)'
  const boxStyle: React.CSSProperties = {
    border: `1px solid ${stroke}`,
    borderRadius: 2,
    background: blockBg
  }
  const frameStyle: React.CSSProperties = {
    width: 44,
    height: 30,
    flex: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    padding: 2,
    border: `1px solid ${stroke}`,
    borderRadius: 3,
    background: 'var(--bg)'
  }

  if (id === 'cockpit') {
    return (
      <div style={frameStyle} aria-hidden="true">
        <div style={{ display: 'flex', gap: 2, height: 7 }}>
          <div style={{ ...boxStyle, flex: 3 }} />
          <div style={{ ...boxStyle, flex: 1 }} />
        </div>
        <div style={{ display: 'flex', gap: 2, flex: 1 }}>
          <div style={{ ...boxStyle, width: 9 }} />
          <div style={{ ...boxStyle, flex: 1, background: 'var(--bg)' }} />
          <div style={{ ...boxStyle, width: 10 }} />
        </div>
      </div>
    )
  }

  if (id === 'panels') {
    return (
      <div style={{ ...frameStyle, flexDirection: 'row' }} aria-hidden="true">
        <div style={{ ...boxStyle, flex: 1 }} />
        <div style={{ ...boxStyle, flex: 1.2 }} />
        <div style={{ ...boxStyle, flex: 1 }} />
      </div>
    )
  }

  if (id === 'classic') {
    return (
      <div style={frameStyle} aria-hidden="true">
        <div style={{ ...boxStyle, height: 5 }} />
        <div style={{ display: 'flex', gap: 2, flex: 1 }}>
          <div style={{ ...boxStyle, flex: 1, background: 'var(--bg)' }} />
          <div style={{ ...boxStyle, width: 13 }} />
        </div>
      </div>
    )
  }

  return (
    <div style={frameStyle} aria-hidden="true">
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2, flex: 1 }}>
        <div style={boxStyle} />
        <div style={boxStyle} />
        <div style={boxStyle} />
        <div style={boxStyle} />
      </div>
    </div>
  )
}

function windowViewFromConfig(config: CockpitConfig, windowId: string | null): WindowView {
  const win =
    (windowId ? config.windows.find((w) => w.id === windowId) : undefined) ?? config.windows[0]
  return {
    layout: win?.layout ?? DEFAULT_LAYOUT_ID,
    panelsHidden: win?.panelsHidden ?? false,
    hiddenDirs: win?.hiddenDirs ?? []
  }
}

/**
 * Live Appearance studio: built-in & custom theme cards with swatches,
 * window layout switcher & reset, chrome style/effect overrides, and
 * synced terminal appearance preview.
 */
export function AppearanceTab({
  config,
  fontFamily,
  fontSize,
  copyOnSelect,
  onFontSizeChange,
  onCopyOnSelectChange
}: AppearanceTabProps): React.JSX.Element {
  const [themes, setThemes] = useState<ThemeDefinition[]>(() => [...BUILT_IN_THEMES])
  const [windowId, setWindowId] = useState<string | null>(null)
  const [statusNote, setStatusNote] = useState<string | null>(null)

  const [optimisticAppearance, setOptimisticAppearance] = useState<{
    base: AppearanceSettings
    value: AppearanceSettings
  } | null>(null)
  const appearance =
    optimisticAppearance?.base === config.appearance
      ? optimisticAppearance.value
      : config.appearance

  const configView = useMemo(() => windowViewFromConfig(config, windowId), [config, windowId])
  const [optimisticView, setOptimisticView] = useState<{
    base: WindowView
    value: WindowView
  } | null>(null)
  const view = optimisticView?.base === configView ? optimisticView.value : configView

  const configMacOptionIsMeta = config.terminal.macOptionIsMeta ?? true
  const [optimisticMacOption, setOptimisticMacOption] = useState<{
    base: boolean
    value: boolean
  } | null>(null)
  const macOptionIsMeta =
    optimisticMacOption?.base === configMacOptionIsMeta
      ? optimisticMacOption.value
      : configMacOptionIsMeta

  useEffect(() => {
    let cancelled = false
    let pushed = false
    const offThemes = window.cockpit.themes.onChange((list) => {
      pushed = true
      setThemes(list)
    })
    void window.cockpit.themes
      .list()
      .then((list) => {
        if (!cancelled && !pushed && list.length > 0) setThemes(list)
      })
      .catch(() => {
        // Fall back to BUILT_IN_THEMES
      })

    const offWindow = window.cockpit.window.onChange((info) => {
      setWindowId(info.id)
    })
    void window.cockpit.window
      .info()
      .then((info) => {
        if (!cancelled) setWindowId(info.id)
      })
      .catch(() => {
        // Default to first window
      })

    return () => {
      cancelled = true
      offThemes()
      offWindow()
    }
  }, [])

  const applyAppearance = (updater: (prev: AppearanceSettings) => AppearanceSettings): void => {
    const next = updater(appearance)
    setOptimisticAppearance({ base: config.appearance, value: next })
    setStatusNote(null)
    window.cockpit.config.saveAppearance(next)
    void window.cockpit.config.save({}).catch((err: unknown) => {
      setStatusNote(`Could not apply appearance: ${String(err)}`)
    })
  }

  const applyView = (updater: (prev: WindowView) => WindowView): void => {
    const next = updater(view)
    setOptimisticView({ base: configView, value: next })
    setStatusNote(null)
    window.cockpit.window.save(next)
    void window.cockpit.config.save({}).catch((err: unknown) => {
      setStatusNote(`Could not update layout: ${String(err)}`)
    })
  }

  const applyMacOptionIsMeta = (next: boolean): void => {
    setOptimisticMacOption({ base: configMacOptionIsMeta, value: next })
    setStatusNote(null)
    void window.cockpit.config
      .save({ terminal: { macOptionIsMeta: next } })
      .catch((err: unknown) => {
        setOptimisticMacOption(null)
        setStatusNote(`Could not update Option as Meta: ${String(err)}`)
      })
  }

  const themeCards = useMemo(
    () => buildThemeCards(themes, fontFamily.trim() || config.terminal.fontFamily),
    [themes, fontFamily, config.terminal.fontFamily]
  )

  const resolvedCurrent = useMemo(
    () =>
      resolveTheme(
        themes.length > 0 ? themes : BUILT_IN_THEMES,
        appearance.theme,
        appearance.overrides,
        fontFamily.trim() || config.terminal.fontFamily
      ),
    [themes, appearance.theme, appearance.overrides, fontFamily, config.terminal.fontFamily]
  )

  const layouts = useMemo(() => layoutChoices(appearance), [appearance])
  const canResetLayout = Boolean(builtInLayout(view.layout) && appearance.layouts[view.layout])
  const overrideCount = Object.keys(appearance.overrides).length

  const setOverride = (key: keyof ThemeOverrides, value: string | null): void => {
    applyAppearance((prev) => ({
      ...prev,
      overrides: withThemeOverride(prev.overrides, key, value)
    }))
  }

  const toggleEffect = (key: 'scanlines' | 'glow' | 'vignette', onValue: string): void => {
    const activeNow = Number.parseFloat(resolvedCurrent.tokens[key]) > 0
    setOverride(key, activeNow ? '0' : onValue)
  }

  const parsedPreviewSize = Number(fontSize)
  const previewFontSize =
    Number.isFinite(parsedPreviewSize) && parsedPreviewSize >= 6 && parsedPreviewSize <= 48
      ? Math.min(20, Math.max(10, parsedPreviewSize))
      : 13

  const radiusVal = appearance.overrides.radius ?? ''
  const gapVal = appearance.overrides.gap ?? ''
  const hasRadiusPreset = RADIUS_OPTIONS.some((o) => o.value === radiusVal)
  const hasGapPreset = GAP_OPTIONS.some((o) => o.value === gapVal)

  return (
    <div className="settings-section">
      <div className="settings-toolbar">
        <span className="settings-help">
          Theme, layout, and chrome style changes apply live and persist automatically.
        </span>
        <button
          type="button"
          className="settings-add"
          onClick={() => window.cockpit.editor.openFile('~/.cockpit/themes')}
          title="Open ~/.cockpit/themes/"
        >
          Open Themes Folder
        </button>
      </div>

      {statusNote && (
        <div
          role="alert"
          style={{
            padding: '6px 10px',
            border: '1px solid var(--danger)',
            borderRadius: 'var(--radius)',
            background: 'color-mix(in srgb, var(--danger) 12%, var(--bg))',
            color: 'var(--danger)',
            fontSize: 11
          }}
        >
          {statusNote}
        </div>
      )}

      {/* Themes */}
      <div className="settings-field" style={{ gap: 8 }}>
        <span className="secret-label">Theme</span>
        <div
          role="radiogroup"
          aria-label="Theme"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(195px, 1fr))',
            gap: 8
          }}
        >
          {themeCards.map((card) => {
            const selected = appearance.theme === card.id
            const disabled = Boolean(card.error)
            const s = card.swatches
            return (
              <button
                key={card.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                onClick={() => {
                  if (!disabled) {
                    applyAppearance((prev) => ({ ...prev, theme: card.id }))
                  }
                }}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  padding: 10,
                  textAlign: 'left',
                  border: `1px solid ${
                    card.error ? 'var(--danger)' : selected ? 'var(--accent)' : 'var(--border)'
                  }`,
                  borderRadius: 'var(--radius)',
                  background: selected
                    ? 'color-mix(in srgb, var(--accent) 12%, var(--bg))'
                    : 'var(--bg)',
                  boxShadow: selected ? 'inset 0 0 0 1px var(--accent)' : 'none',
                  opacity: disabled ? 0.65 : 1,
                  cursor: disabled ? 'not-allowed' : 'pointer'
                }}
              >
                {/* Live mini theme preview strip */}
                <div
                  aria-hidden="true"
                  style={{
                    width: '100%',
                    height: 36,
                    borderRadius: 'var(--radius)',
                    border: `1px solid ${s.border}`,
                    background: s.bg,
                    overflow: 'hidden',
                    display: 'flex',
                    flexDirection: 'column'
                  }}
                >
                  <div
                    style={{
                      height: 12,
                      background: s.surface,
                      borderBottom: `1px solid ${s.border}`,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '0 6px'
                    }}
                  >
                    <span
                      style={{
                        width: 5,
                        height: 5,
                        borderRadius: '50%',
                        background: s.red
                      }}
                    />
                    <span
                      style={{
                        width: 5,
                        height: 5,
                        borderRadius: '50%',
                        background: s.yellow
                      }}
                    />
                    <span
                      style={{
                        width: 5,
                        height: 5,
                        borderRadius: '50%',
                        background: s.green
                      }}
                    />
                    <span
                      style={{
                        marginLeft: 'auto',
                        width: 18,
                        height: 3,
                        borderRadius: 1,
                        background: s.accent
                      }}
                    />
                  </div>
                  <div
                    style={{
                      flex: 1,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 5,
                      padding: '0 7px',
                      fontFamily: 'var(--font-mono)',
                      fontSize: 9,
                      color: s.fg
                    }}
                  >
                    <span style={{ color: s.accent }}>$</span>
                    <span style={{ opacity: 0.9 }}>cockpit</span>
                    <span style={{ color: s.muted }}>~</span>
                  </div>
                </div>

                {/* Title & status badge */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                    width: '100%'
                  }}
                >
                  <span
                    style={{
                      fontWeight: 600,
                      fontSize: 12,
                      color: 'var(--fg)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    {card.name}
                  </span>
                  {card.error ? (
                    <span
                      style={{
                        fontSize: 10,
                        padding: '1px 5px',
                        borderRadius: 'var(--radius)',
                        border: '1px solid var(--danger)',
                        color: 'var(--danger)'
                      }}
                    >
                      Error
                    </span>
                  ) : selected ? (
                    <span
                      style={{
                        fontSize: 10,
                        padding: '1px 6px',
                        borderRadius: 'var(--radius)',
                        background: 'var(--accent)',
                        color: 'var(--accent-fg)',
                        fontWeight: 600
                      }}
                    >
                      Active
                    </span>
                  ) : (
                    <span style={{ fontSize: 10, color: 'var(--muted)' }}>
                      {card.isBuiltIn ? (card.isLight ? 'Light' : 'Dark') : 'Custom'}
                    </span>
                  )}
                </div>

                {/* Live 4-color swatches: background, surface, accent, text */}
                {card.error ? (
                  <span
                    style={{
                      fontSize: 10,
                      color: 'var(--danger)',
                      fontFamily: 'var(--font-mono)',
                      wordBreak: 'break-word'
                    }}
                  >
                    {card.error}
                  </span>
                ) : (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      width: '100%',
                      gap: 6
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      {(
                        [
                          ['Background', s.bg],
                          ['Surface', s.surface],
                          ['Accent', s.accent],
                          ['Text', s.fg]
                        ] as const
                      ).map(([label, color]) => (
                        <span
                          key={label}
                          title={`${label}: ${color}`}
                          style={{
                            width: 14,
                            height: 14,
                            borderRadius: 3,
                            background: color,
                            border: '1px solid color-mix(in srgb, var(--fg) 22%, var(--border))',
                            display: 'inline-block'
                          }}
                        />
                      ))}
                    </div>
                    <span className="settings-mono" style={{ fontSize: 10, color: 'var(--muted)' }}>
                      {card.extendsId ? `extends ${card.extendsId}` : card.id}
                    </span>
                  </div>
                )}
              </button>
            )
          })}
        </div>
      </div>

      <div className="settings-divider" />

      {/* Layouts */}
      <div className="settings-field" style={{ gap: 8 }}>
        <div className="settings-toolbar">
          <span className="secret-label">Window layout</span>
          <button
            type="button"
            className="settings-add"
            disabled={!canResetLayout}
            title={
              canResetLayout
                ? `Restore "${view.layout}" to its built-in panel sizes`
                : 'Active layout matches its default arrangement'
            }
            onClick={() => {
              if (!canResetLayout) return
              applyAppearance((prev) => ({
                ...prev,
                layouts: Object.fromEntries(
                  Object.entries(prev.layouts).filter(([name]) => name !== view.layout)
                )
              }))
            }}
          >
            Reset layout
          </button>
        </div>

        <div
          role="radiogroup"
          aria-label="Window layout"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
            gap: 8
          }}
        >
          {layouts.map((l) => {
            const active = view.layout === l.id
            const isCustomized = Boolean(builtInLayout(l.id) && appearance.layouts[l.id])
            const desc = LAYOUT_DESCRIPTIONS[l.id] ?? 'Custom layout from config.json.'
            return (
              <button
                key={l.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => applyView((prev) => ({ ...prev, layout: l.id }))}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: 10,
                  textAlign: 'left',
                  border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
                  borderRadius: 'var(--radius)',
                  background: active
                    ? 'color-mix(in srgb, var(--accent) 12%, var(--bg))'
                    : 'var(--bg)',
                  boxShadow: active ? 'inset 0 0 0 1px var(--accent)' : 'none',
                  cursor: 'pointer'
                }}
              >
                <LayoutDiagram id={l.id} active={active} />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontWeight: 600, fontSize: 12, color: 'var(--fg)' }}>
                      {l.name}
                    </span>
                    {isCustomized && (
                      <span
                        style={{
                          fontSize: 10,
                          color: 'var(--muted)',
                          border: '1px solid var(--border)',
                          borderRadius: 'var(--radius)',
                          padding: '0 4px'
                        }}
                      >
                        Modified
                      </span>
                    )}
                  </div>
                  <span style={{ fontSize: 11, color: 'var(--muted)', lineHeight: 1.3 }}>
                    {desc}
                  </span>
                </div>
              </button>
            )
          })}
        </div>

        <label className="settings-check" style={{ marginTop: 2 }}>
          <input
            type="checkbox"
            checked={!view.panelsHidden}
            onChange={(e) => applyView((prev) => ({ ...prev, panelsHidden: !e.target.checked }))}
          />
          <span>Show side panels (Cmd+B toggles quickly)</span>
        </label>
      </div>

      <div className="settings-divider" />

      {/* Chrome style & theme overrides */}
      <div className="settings-field" style={{ gap: 8 }}>
        <div className="settings-toolbar">
          <span className="secret-label">Chrome style &amp; effects</span>
          <button
            type="button"
            className="settings-add"
            disabled={overrideCount === 0}
            onClick={() => applyAppearance((prev) => ({ ...prev, overrides: {} }))}
          >
            Reset overrides{overrideCount > 0 ? ` (${String(overrideCount)})` : ''}
          </button>
        </div>

        <div className="settings-row-2">
          <label className="settings-mini">
            <span>Corner radius</span>
            <select
              className="picker-input"
              aria-label="Corner radius"
              value={radiusVal}
              onChange={(e) => setOverride('radius', e.target.value || null)}
            >
              {RADIUS_OPTIONS.map((o) => (
                <option key={o.label} value={o.value}>
                  {o.label}
                </option>
              ))}
              {!hasRadiusPreset && <option value={radiusVal}>Custom ({radiusVal})</option>}
            </select>
          </label>
          <label className="settings-mini">
            <span>Panel spacing</span>
            <select
              className="picker-input"
              aria-label="Panel spacing"
              value={gapVal}
              onChange={(e) => setOverride('gap', e.target.value || null)}
            >
              {GAP_OPTIONS.map((o) => (
                <option key={o.label} value={o.value}>
                  {o.label}
                </option>
              ))}
              {!hasGapPreset && <option value={gapVal}>Custom ({gapVal})</option>}
            </select>
          </label>
        </div>

        <div className="settings-inline-row" style={{ flexWrap: 'wrap' }}>
          <label className="settings-check">
            <input
              type="checkbox"
              checked={Number.parseFloat(resolvedCurrent.tokens.scanlines) > 0}
              onChange={() => toggleEffect('scanlines', '0.5')}
            />
            <span>CRT scanlines</span>
          </label>
          <label className="settings-check">
            <input
              type="checkbox"
              checked={Number.parseFloat(resolvedCurrent.tokens.glow) > 0}
              onChange={() => toggleEffect('glow', '0.6')}
            />
            <span>Phosphor glow</span>
          </label>
          <label className="settings-check">
            <input
              type="checkbox"
              checked={Number.parseFloat(resolvedCurrent.tokens.vignette) > 0}
              onChange={() => toggleEffect('vignette', '0.5')}
            />
            <span>Screen vignette</span>
          </label>
        </div>
      </div>

      <div className="settings-divider" />

      {/* Terminal appearance preview & synced controls */}
      <div className="settings-field" style={{ gap: 8 }}>
        <span className="secret-label">Terminal appearance</span>
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--radius)',
            border: '1px solid var(--border)',
            background: resolvedCurrent.terminal.background,
            color: resolvedCurrent.terminal.foreground,
            fontFamily: terminalFontStack(fontFamily.trim() || config.terminal.fontFamily),
            fontSize: previewFontSize,
            lineHeight: 1.4,
            overflow: 'hidden'
          }}
        >
          <div>
            <span style={{ color: resolvedCurrent.terminal.green }}>~/dev/cockpit</span>{' '}
            <span style={{ color: resolvedCurrent.terminal.blue }}>main</span>{' '}
            <span style={{ color: resolvedCurrent.terminal.yellow }}>$</span> bun run verify
          </div>
          <div style={{ color: resolvedCurrent.terminal.brightBlack }}>
            ✓ 801 pass · 0 fail{' '}
            <span
              style={{
                display: 'inline-block',
                width: 7,
                height: '1em',
                verticalAlign: 'text-bottom',
                background: resolvedCurrent.terminal.cursor
              }}
            />
          </div>
        </div>

        <div className="settings-row-2" style={{ alignItems: 'center' }}>
          <label className="settings-mini">
            <span>Terminal font size (6–48, saved with Save)</span>
            <input
              type="number"
              min={6}
              max={48}
              className="picker-input settings-mono"
              value={fontSize}
              onChange={(e) => onFontSizeChange(e.target.value)}
            />
          </label>
          <label className="settings-check" style={{ paddingTop: 14 }}>
            <input
              type="checkbox"
              checked={copyOnSelect}
              onChange={(e) => onCopyOnSelectChange(e.target.checked)}
            />
            <span>Copy text on mouse selection</span>
          </label>
        </div>

        <label className="settings-check">
          <input
            type="checkbox"
            checked={macOptionIsMeta}
            onChange={(e) => applyMacOptionIsMeta(e.target.checked)}
          />
          <span>Option as Meta (Alt) in terminals</span>
        </label>

        <span className="settings-help">
          Applies live to open terminals. Disable to compose accented characters with macOS Option.
          Font family and scrollback are editable in the General tab.
        </span>
      </div>
    </div>
  )
}
