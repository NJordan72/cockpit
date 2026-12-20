import { useEffect, useMemo, useRef, useState } from 'react'
import {
  formatRemoteCwd,
  moveSelection,
  parseRemoteCwd,
  rankSshHosts,
  validHost,
  validRemoteDir,
  type Preset,
  type RecentPage,
  type SshHostEntry
} from '@shared/config'
import type { DirEntry } from '@shared/ipc'
import { rankDirs } from './rankDirs'
import { rankPages } from './rankPages'

type CockpitWithSsh = typeof window.cockpit & {
  ssh?: {
    list?: () => Promise<SshHostEntry[]>
  }
}

export interface PickerItem {
  key: string
  label: string
  detail: string
  tag?: string
}

/** Local directory candidates for Picker, plus a direct `host:dir` target if typed. */
export function buildPickerDirItems(
  query: string,
  currentDir: string | null,
  dirs: readonly DirEntry[]
): PickerItem[] {
  const ranked: PickerItem[] = rankDirs(query, currentDir, dirs).map((d) => ({
    key: d.path,
    label: d.label,
    detail: d.path,
    ...(d.tag ? { tag: d.tag } : {})
  }))
  const remote = parseRemoteCwd(query)
  if (!remote) return ranked
  const target = formatRemoteCwd(remote.host, remote.dir)
  if (!target || ranked.some((i) => i.key === target)) return ranked
  return [{ key: target, label: remote.dir, detail: target, tag: 'remote' }, ...ranked]
}

interface Props {
  title: string
  presets: Preset[]
  initialPresetId: string
  /** Shown first: usually the focused pane's directory. */
  currentDir: string | null
  onSubmit: (presetId: string, cwd: string) => void
  onOpenPage: (url: string) => void
  /** Cmd+Enter: a new task in the chosen directory's repository instead. */
  onTask?: (presetId: string, dir: string) => void
  onCancel: () => void
  /** Discovered SSH hosts from ~/.ssh/config (optional; also loaded from window.cockpit.ssh.list if wired). */
  sshHosts?: readonly SshHostEntry[]
}

export function Picker({
  title,
  presets,
  initialPresetId,
  currentDir,
  onSubmit,
  onOpenPage,
  onTask,
  onCancel,
  sshHosts
}: Props): React.JSX.Element {
  const [dirs, setDirs] = useState<DirEntry[]>([])
  const [pages, setPages] = useState<RecentPage[]>([])
  const [discoveredHosts, setDiscoveredHosts] = useState<SshHostEntry[]>([])
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const [presetIdx, setPresetIdx] = useState(() =>
    Math.max(
      0,
      presets.findIndex((p) => p.id === initialPresetId)
    )
  )
  const initialPreset = presets[presetIdx] ?? presets[0]
  const currentRemote = currentDir ? parseRemoteCwd(currentDir) : null
  const [useRemote, setUseRemote] = useState(() => Boolean(initialPreset?.host))
  const [hostQuery, setHostQuery] = useState(() => initialPreset?.host ?? currentRemote?.host ?? '')
  const [remoteDir, setRemoteDir] = useState(
    () =>
      (currentRemote && (!initialPreset?.host || currentRemote.host === initialPreset.host)
        ? currentRemote.dir
        : initialPreset?.cwd) ?? '~'
  )
  const [hostSelected, setHostSelected] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const dirInputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const presetsRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
    let cancelled = false
    void window.cockpit.dirs.list().then((l) => {
      if (!cancelled) setDirs(l.dirs)
    })
    void window.cockpit.web.recent().then((recent) => {
      if (!cancelled) setPages(recent)
    })
    const listSsh = (window.cockpit as CockpitWithSsh).ssh?.list
    if (!sshHosts && listSsh) {
      void listSsh()
        .then((hosts) => {
          if (!cancelled) setDiscoveredHosts(hosts)
        })
        .catch(() => undefined)
    }
    return () => {
      cancelled = true
    }
  }, [sshHosts])

  // Web comes after the presets.
  const web = presetIdx === presets.length
  const preset = presets[presetIdx] ?? presets[0]
  const isRemotePreset = !web && Boolean(preset?.host)
  const remoteMode = !web && useRemote
  const allSshHosts = sshHosts ?? discoveredHosts

  const items = useMemo(
    () =>
      web
        ? rankPages(query, pages).map((p) => ({
            key: p.url,
            label: p.label,
            detail: p.url,
            ...(p.tag ? { tag: p.tag } : {})
          }))
        : buildPickerDirItems(query, currentDir, dirs),
    [web, query, pages, currentDir, dirs]
  )
  const hostOptions = useMemo(
    () => rankSshHosts(hostQuery, allSshHosts, preset?.host),
    [hostQuery, allSshHosts, preset?.host]
  )

  const clampedSelected = items.length === 0 ? 0 : Math.min(selected, Math.max(0, items.length - 1))
  const clampedHostSelected =
    hostOptions.length === 0 ? 0 : Math.min(hostSelected, Math.max(0, hostOptions.length - 1))

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [clampedSelected, clampedHostSelected, remoteMode])

  // The preset row scrolls when it's too wide, so keep the chosen one in view.
  useEffect(() => {
    presetsRef.current
      ?.querySelector('[aria-checked="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [presetIdx])

  const submit = (index: number): void => {
    const item = items[index]
    if (!item) return
    if (web) onOpenPage(item.key)
    else if (preset) onSubmit(preset.id, item.key)
  }

  const effectiveRemoteHost = validHost(hostQuery.trim())
    ? hostQuery.trim()
    : (hostOptions[clampedHostSelected]?.host ?? '')
  const canSubmitRemote = Boolean(
    preset && !web && effectiveRemoteHost && validRemoteDir(remoteDir)
  )

  const submitRemote = (hostOverride?: string): void => {
    if (!preset || web) return
    const host = (hostOverride ?? effectiveRemoteHost).trim()
    const target = formatRemoteCwd(host, remoteDir)
    if (target) onSubmit(preset.id, target)
  }

  const choose = (i: number): void => {
    setPresetIdx(i)
    setSelected(0)
    setHostSelected(0)
    const next = i < presets.length ? presets[i] : undefined
    const nextRemote = Boolean(next?.host)
    setUseRemote(nextRemote)
    if (next) {
      setHostQuery(next.host ?? currentRemote?.host ?? '')
      setRemoteDir(
        currentRemote && (!next.host || currentRemote.host === next.host)
          ? currentRemote.dir
          : next.cwd || '~'
      )
    }
    inputRef.current?.focus()
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault()
      onCancel()
      return
    }

    if (remoteMode) {
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          setHostSelected((s) => moveSelection(s, 1, hostOptions.length))
          break
        case 'ArrowUp':
          e.preventDefault()
          setHostSelected((s) => moveSelection(s, -1, hostOptions.length))
          break
        case 'Enter': {
          e.preventDefault()
          if (document.activeElement === dirInputRef.current) {
            if (canSubmitRemote) submitRemote()
            else inputRef.current?.focus()
          } else {
            const picked =
              hostOptions[clampedHostSelected]?.host ??
              (validHost(hostQuery.trim()) ? hostQuery.trim() : '')
            if (!picked) break
            if (picked !== hostQuery.trim()) {
              setHostQuery(picked)
              setHostSelected(0)
              dirInputRef.current?.focus()
            } else if (validRemoteDir(remoteDir)) {
              submitRemote(picked)
            } else {
              dirInputRef.current?.focus()
            }
          }
          break
        }
      }
      return
    }

    switch (e.key) {
      case 'Enter': {
        e.preventDefault()
        const item = items[clampedSelected]
        if (e.metaKey && onTask && !web && preset && item && item.tag !== 'remote') {
          onTask(preset.id, item.key)
        } else {
          submit(clampedSelected)
        }
        break
      }
      case 'ArrowDown':
        e.preventDefault()
        setSelected((s) => moveSelection(s, 1, items.length))
        break
      case 'ArrowUp':
        e.preventDefault()
        setSelected((s) => moveSelection(s, -1, items.length))
        break
      case 'Tab': {
        e.preventDefault()
        const options = presets.length + 1
        choose((presetIdx + (e.shiftKey ? -1 : 1) + options) % options)
        break
      }
    }
  }

  return (
    <div className="picker-backdrop" onMouseDown={onCancel}>
      <div
        className="picker"
        role="dialog"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="picker-head">
          <span className="picker-title">{title}</span>
          <div className="picker-presets" role="radiogroup" aria-label="Preset" ref={presetsRef}>
            {presets.map((p, i) => (
              <button
                type="button"
                key={p.id}
                role="radio"
                aria-checked={i === presetIdx}
                className={i === presetIdx ? 'on' : ''}
                onClick={() => choose(i)}
              >
                {p.name}
              </button>
            ))}
            <button
              type="button"
              role="radio"
              aria-checked={web}
              className={web ? 'on' : ''}
              onClick={() => choose(presets.length)}
            >
              Web
            </button>
          </div>
          <span className="picker-hint">
            {!remoteMode && (
              <>
                <kbd>⇥</kbd> preset
              </>
            )}
            {onTask && !web && !remoteMode && (
              <>
                {' · '}
                <kbd>⌘⏎</kbd> task
              </>
            )}
          </span>
        </div>
        {!web && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '0 12px 4px',
              fontSize: 11
            }}
          >
            {isRemotePreset ? (
              <>
                <div className="picker-presets" role="radiogroup" aria-label="Remote target mode">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={useRemote}
                    className={useRemote ? 'on' : ''}
                    title={`Open a directory directly on ${preset?.host ?? 'an SSH host'}`}
                    onClick={() => {
                      setUseRemote(true)
                      setHostSelected(0)
                      inputRef.current?.focus()
                    }}
                  >
                    Remote path
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!useRemote}
                    className={!useRemote ? 'on' : ''}
                    title={`Copy a local directory to ${preset?.host ?? 'the remote host'} with rsync`}
                    onClick={() => {
                      setUseRemote(false)
                      setSelected(0)
                      inputRef.current?.focus()
                    }}
                  >
                    Copy local dir
                  </button>
                </div>
                <span style={{ color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                  {useRemote
                    ? `Opens directly on host`
                    : `Copies local dir to ${preset?.host ?? 'remote'} via rsync`}
                </span>
              </>
            ) : (
              <div className="picker-presets" role="radiogroup" aria-label="Destination">
                <button
                  type="button"
                  role="radio"
                  aria-checked={!useRemote}
                  className={!useRemote ? 'on' : ''}
                  onClick={() => {
                    setUseRemote(false)
                    setSelected(0)
                    inputRef.current?.focus()
                  }}
                >
                  Local dir
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={useRemote}
                  className={useRemote ? 'on' : ''}
                  title="Pick an SSH host from ~/.ssh/config and a remote directory"
                  onClick={() => {
                    setUseRemote(true)
                    setHostSelected(0)
                    if (!remoteDir.trim()) setRemoteDir(preset?.cwd ?? '~')
                    inputRef.current?.focus()
                  }}
                >
                  SSH remote
                </button>
              </div>
            )}
          </div>
        )}
        {remoteMode ? (
          <>
            <div style={{ display: 'flex', gap: 6, margin: '4px 12px 8px', alignItems: 'center' }}>
              <input
                ref={inputRef}
                className="picker-input"
                style={{ flex: 1, margin: 0 }}
                aria-label="SSH host"
                placeholder="Filter SSH hosts, or type user@host"
                value={hostQuery}
                spellCheck={false}
                onChange={(e) => {
                  setHostQuery(e.target.value)
                  setHostSelected(0)
                }}
              />
              <input
                ref={dirInputRef}
                className="picker-input"
                style={{ flex: 1, margin: 0 }}
                aria-label="Remote directory"
                placeholder="Remote directory (~/dev/repo or /srv/app)"
                value={remoteDir}
                spellCheck={false}
                onChange={(e) => setRemoteDir(e.target.value)}
              />
              <button
                type="button"
                className="launcher-restore launcher-restore-resume"
                style={{ padding: '6px 12px', opacity: canSubmitRemote ? 1 : 0.45 }}
                disabled={!canSubmitRemote}
                onClick={() => submitRemote()}
              >
                Open
              </button>
            </div>
            <ul className="picker-list" ref={listRef} role="listbox" aria-label="SSH hosts">
              {hostOptions.map((opt, i) => (
                <li
                  key={opt.host}
                  role="option"
                  aria-selected={i === clampedHostSelected}
                  className={i === clampedHostSelected ? 'selected' : ''}
                  onMouseEnter={() => setHostSelected(i)}
                  onClick={() => {
                    setHostQuery(opt.host)
                    setHostSelected(i)
                    dirInputRef.current?.focus()
                  }}
                  onDoubleClick={() => submitRemote(opt.host)}
                >
                  <span className="dir-name">{opt.label}</span>
                  <span className="dir-path">{opt.detail}</span>
                  {opt.tag && <span className="dir-tag">{opt.tag}</span>}
                </li>
              ))}
              {hostOptions.length === 0 && (
                <li className="picker-empty">
                  {hostQuery
                    ? 'Type a valid SSH host (e.g. user@host or alias)'
                    : 'No hosts in ~/.ssh/config. Type an SSH destination above.'}
                </li>
              )}
            </ul>
          </>
        ) : (
          <>
            <input
              ref={inputRef}
              className="picker-input"
              placeholder={
                web
                  ? 'Filter recent pages, or type an address'
                  : isRemotePreset
                    ? `Pick a local dir to copy to ${preset?.host ?? 'remote'}, or type host:~/path`
                    : 'Filter directories, or type a path'
              }
              value={query}
              spellCheck={false}
              onChange={(e) => {
                setQuery(e.target.value)
                setSelected(0)
              }}
            />
            <ul className="picker-list" ref={listRef} role="listbox">
              {items.map((item, i) => (
                <li
                  key={item.key}
                  role="option"
                  aria-selected={i === clampedSelected}
                  className={i === clampedSelected ? 'selected' : ''}
                  onMouseEnter={() => setSelected(i)}
                  onClick={() => submit(i)}
                >
                  <span className="dir-name">{item.label}</span>
                  <span className="dir-path">{item.detail}</span>
                  {item.tag && <span className="dir-tag">{item.tag}</span>}
                </li>
              ))}
              {items.length === 0 && (
                <li className="picker-empty">
                  {!web
                    ? 'No matching directories'
                    : pages.length > 0
                      ? 'No matching pages'
                      : 'No recent pages. Type an address to open one.'}
                </li>
              )}
            </ul>
          </>
        )}
      </div>
    </div>
  )
}
