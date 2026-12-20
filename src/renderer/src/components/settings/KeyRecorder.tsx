import { useEffect, useRef, useState } from 'react'
import { formatHeldModifiers, formatKeyEventChord } from './settingsModel'

export interface KeyRecorderProps {
  actionLabel: string
  value: string
  invalid: boolean
  duplicate: boolean
  recording: boolean
  onRecordingChange: (recording: boolean) => void
  onChange: (value: string) => void
}

/**
 * Interactive shortcut control combining direct chord editing with live
 * click-to-record capture, Esc-to-cancel, and one-click Clear (unbind).
 */
export function KeyRecorder({
  actionLabel,
  value,
  invalid,
  duplicate,
  recording,
  onRecordingChange,
  onChange
}: KeyRecorderProps): React.JSX.Element {
  const [heldPreview, setHeldPreview] = useState('')
  const [hint, setHint] = useState<string | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const recordBtnRef = useRef<HTMLButtonElement>(null)
  const captureRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!recording) return
    captureRef.current?.focus()

    const onKeyDown = (e: KeyboardEvent): void => {
      e.preventDefault()
      e.stopPropagation()
      const outcome = formatKeyEventChord(e)
      if (outcome.ok) {
        setHeldPreview('')
        setHint(null)
        onChange(outcome.chord)
        onRecordingChange(false)
        requestAnimationFrame(() => recordBtnRef.current?.focus())
        return
      }
      switch (outcome.reason) {
        case 'cancel':
          setHeldPreview('')
          setHint(null)
          onRecordingChange(false)
          requestAnimationFrame(() => recordBtnRef.current?.focus())
          return
        case 'modifier-only':
          setHint(null)
          setHeldPreview(formatHeldModifiers(e))
          return
        case 'needs-modifier':
          setHeldPreview('')
          setHint('Hold Cmd, Ctrl, or Alt + key')
          return
        case 'unsupported':
          setHeldPreview('')
          setHint('Unsupported key (Esc cancels)')
          return
      }
    }

    const onKeyUp = (e: KeyboardEvent): void => {
      setHeldPreview(formatHeldModifiers(e))
    }

    const onMouseDown = (e: MouseEvent): void => {
      if (e.target instanceof Node && containerRef.current?.contains(e.target)) return
      setHeldPreview('')
      setHint(null)
      onRecordingChange(false)
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('mousedown', onMouseDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('mousedown', onMouseDown, true)
    }
  }, [recording, onChange, onRecordingChange])

  const startOrCancel = (): void => {
    setHeldPreview('')
    setHint(null)
    onRecordingChange(!recording)
  }

  const hasValue = value.trim().length > 0

  return (
    <div ref={containerRef} style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
      {recording ? (
        <div
          ref={captureRef}
          tabIndex={0}
          role="status"
          aria-live="polite"
          aria-label={`Recording shortcut for ${actionLabel}`}
          className="picker-input settings-mono"
          style={{
            flex: 1,
            minWidth: 0,
            borderColor: hint ? 'var(--yellow)' : 'var(--accent)',
            background: 'color-mix(in srgb, var(--accent) 14%, var(--bg))',
            color: hint ? 'var(--yellow)' : 'var(--fg)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            userSelect: 'none'
          }}
        >
          {heldPreview !== '' ? heldPreview : (hint ?? 'Press shortcut… (Esc cancels)')}
        </div>
      ) : (
        <input
          className={`picker-input settings-mono${invalid ? ' invalid' : ''}`}
          style={{
            flex: 1,
            minWidth: 0,
            ...(duplicate && !invalid ? { borderColor: 'var(--yellow)' } : {})
          }}
          spellCheck={false}
          aria-label={actionLabel}
          placeholder="Unbound"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      )}

      <button
        ref={recordBtnRef}
        type="button"
        className="settings-key-reset"
        aria-pressed={recording}
        aria-label={
          recording ? `Cancel recording ${actionLabel}` : `Record shortcut for ${actionLabel}`
        }
        title={recording ? 'Cancel recording (Esc)' : 'Click and press a key combination'}
        style={
          recording
            ? {
                borderColor: 'var(--accent)',
                background: 'color-mix(in srgb, var(--accent) 22%, var(--bg-hover))',
                color: 'var(--fg)',
                flex: 'none'
              }
            : { flex: 'none' }
        }
        onClick={startOrCancel}
      >
        {recording ? 'Cancel' : 'Record'}
      </button>

      <button
        type="button"
        className="settings-key-reset"
        disabled={!hasValue || recording}
        aria-label={`Clear shortcut for ${actionLabel}`}
        title="Unbind shortcut"
        style={{ flex: 'none', padding: '4px 7px' }}
        onClick={() => onChange('')}
      >
        Clear
      </button>
    </div>
  )
}
