import { useEffect, useMemo, useRef, useState } from 'react'
import {
  formatRemoteCwd,
  moveSelection,
  parseRemoteCwd,
  rankSshHosts,
  resolveRemoteHost,
  validRemoteDir,
  type Preset,
  type SshHostEntry
} from '@shared/config'
import type { DirEntry } from '@shared/ipc'
import { formatAgo } from '../sessions'
import { rankDirs, type DirItem } from './rankDirs'

export interface LauncherItem {
  path: string
  label: string
  tag?: DirItem['tag'] | 'remote'
}

/** Local directory candidates for Launcher, plus a direct `host:dir` target if typed. */
export function buildLauncherItems(query: string, dirs: readonly DirEntry[]): LauncherItem[] {
  const ranked: LauncherItem[] = rankDirs(query, null, dirs)
  const remote = parseRemoteCwd(query)
  if (!remote) return ranked
  const target = formatRemoteCwd(remote.host, remote.dir)
  if (!target || ranked.some((i) => i.path === target)) return ranked
  return [{ path: target, label: remote.dir, tag: 'remote' }, ...ranked]
}

interface Props {
  presets: Preset[]
  /** The agent launched last time. */
  initialPresetId: string
  projectsDir: string
  /** Tabs in the saved layout, offered for restoring; 0 for none. */
  restoreTabs: number
  /** Whether the saved layout has at least one agent pane that can be resumed. */
  canResume: boolean
  inputRef: React.RefObject<HTMLInputElement | null>
  onLaunch: (presetId: string, cwd: string) => void
  onRestore: (resume: boolean) => void
  /** Search past conversations, to pick one up again. */
  onSearch: () => void
  /** Discovered SSH hosts from ~/.ssh/config (optional; also loaded from window.cockpit.ssh.list if wired). */
  sshHosts?: readonly SshHostEntry[]
}

/**
 * The start screen, shown while no tabs are open: projects, most recently
 * used first, and a switch for the agent to open one with.
 */
export function Launcher({
  presets,
  initialPresetId,
  projectsDir,
  restoreTabs,
  canResume,
  inputRef,
  onLaunch,
  onRestore,
  onSearch,
  sshHosts
}: Props): React.JSX.Element {
  // Presets that run a command are the agents; a plain shell is a Cmd+T away.
  const agents = useMemo(() => {
    const withCommand = presets.filter((p) => p.command)
    return withCommand.length > 0 ? withCommand : presets
  }, [presets])
  const [agentIdx, setAgentIdx] = useState(() =>
    Math.max(
      0,
      agents.findIndex((p) => p.id === initialPresetId)
    )
  )
  const initialAgent = agents[agentIdx] ?? agents[0]
  /** The directories, and when they were listed (what "2h ago" counts from). */
  const [listing, setListing] = useState<{ dirs: DirEntry[]; at: number } | null>(null)
  const [discoveredHosts, setDiscoveredHosts] = useState<SshHostEntry[]>([])
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const [useRemote, setUseRemote] = useState(() => Boolean(initialAgent?.host))
  const [hostQuery, setHostQuery] = useState(() => initialAgent?.host ?? '')
  const [remoteDir, setRemoteDir] = useState(() => initialAgent?.cwd ?? '~')
  const [hostSelected, setHostSelected] = useState(0)
  const listRef = useRef<HTMLUListElement>(null)
  const dirInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
    let cancelled = false
    void window.cockpit.dirs.list().then((l) => {
      if (!cancelled) setListing({ dirs: l.dirs, at: Date.now() })
    })
    if (!sshHosts) {
      void window.cockpit.ssh
        .list()
        .then((hosts) => {
          if (!cancelled) setDiscoveredHosts(hosts)
        })
        .catch(() => undefined)
    }
    return () => {
      cancelled = true
    }
  }, [inputRef, sshHosts])

  const agent = agents[agentIdx] ?? agents[0]
  const isRemotePreset = Boolean(agent?.host)
  const allSshHosts = sshHosts ?? discoveredHosts

  const dirs = listing?.dirs
  const byPath = useMemo(() => new Map((dirs ?? []).map((d) => [d.path, d])), [dirs])
  const items = useMemo(() => buildLauncherItems(query, dirs ?? []), [query, dirs])
  const hostOptions = useMemo(
    () => rankSshHosts(hostQuery, allSshHosts, agent?.host),
    [hostQuery, allSshHosts, agent?.host]
  )

  const clampedSelected = items.length === 0 ? 0 : Math.min(selected, Math.max(0, items.length - 1))
  const clampedHostSelected =
    hostOptions.length === 0 ? 0 : Math.min(hostSelected, Math.max(0, hostOptions.length - 1))

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [clampedSelected, clampedHostSelected, useRemote])

  const selectAgent = (idx: number): void => {
    const next = agents[idx] ?? agents[0]
    setAgentIdx(idx)
    setSelected(0)
    setHostSelected(0)
    setUseRemote(Boolean(next?.host))
    setHostQuery(next?.host ?? '')
    setRemoteDir(next?.cwd ?? '~')
    inputRef.current?.focus()
  }

  const launch = (index: number): void => {
    const item = items[index]
    if (agent && item) onLaunch(agent.id, item.path)
  }

  const effectiveRemoteHost = resolveRemoteHost(hostQuery, hostOptions, clampedHostSelected)
  const canLaunchRemote = Boolean(agent && effectiveRemoteHost && validRemoteDir(remoteDir))

  const launchRemote = (hostOverride?: string): void => {
    if (!agent) return
    const host = (hostOverride ?? effectiveRemoteHost).trim()
    const target = formatRemoteCwd(host, remoteDir)
    if (target) onLaunch(agent.id, target)
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (useRemote) {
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
            if (canLaunchRemote) launchRemote()
            else inputRef.current?.focus()
          } else {
            const picked = resolveRemoteHost(hostQuery, hostOptions, clampedHostSelected)
            if (!picked) break
            if (picked !== hostQuery.trim()) {
              setHostQuery(picked)
              setHostSelected(0)
              dirInputRef.current?.focus()
            } else if (validRemoteDir(remoteDir)) {
              launchRemote(picked)
            } else {
              dirInputRef.current?.focus()
            }
          }
          break
        }
        case 'Escape':
          e.preventDefault()
          if (hostQuery && hostQuery !== (agent?.host ?? '')) {
            setHostQuery(agent?.host ?? '')
            setHostSelected(0)
          } else if (!isRemotePreset) {
            setUseRemote(false)
            setSelected(0)
            inputRef.current?.focus()
          }
          break
      }
      return
    }

    switch (e.key) {
      case 'Enter':
        e.preventDefault()
        launch(clampedSelected)
        break
      case 'ArrowDown':
        e.preventDefault()
        setSelected((s) => moveSelection(s, 1, items.length))
        break
      case 'ArrowUp':
        e.preventDefault()
        setSelected((s) => moveSelection(s, -1, items.length))
        break
      case 'Tab':
        e.preventDefault()
        selectAgent((agentIdx + (e.shiftKey ? -1 : 1) + agents.length) % agents.length)
        break
      case 'Escape':
        e.preventDefault()
        setQuery('')
        setSelected(0)
        break
    }
  }

  return (
    <div className="launcher" onKeyDown={onKeyDown}>
      <div className="launcher-inner">
        <h1 className="launcher-title">Cockpit</h1>
        <div className="launcher-controls">
          <div className="launcher-agents" role="radiogroup" aria-label="Agent">
            {agents.map((p, i) => (
              <button
                type="button"
                tabIndex={-1}
                key={p.id}
                role="radio"
                aria-checked={i === agentIdx}
                className={i === agentIdx ? 'on' : ''}
                onClick={() => selectAgent(i)}
              >
                {p.name}
              </button>
            ))}
          </div>
          {isRemotePreset ? (
            <div className="launcher-agents" role="radiogroup" aria-label="Remote target mode">
              <button
                type="button"
                tabIndex={-1}
                role="radio"
                aria-checked={useRemote}
                className={useRemote ? 'on' : ''}
                title={`Open a directory directly on ${agent?.host ?? 'an SSH host'}`}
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
                tabIndex={-1}
                role="radio"
                aria-checked={!useRemote}
                className={!useRemote ? 'on' : ''}
                title={`Copy a local directory to ${agent?.host ?? 'the remote host'} with rsync`}
                onClick={() => {
                  setUseRemote(false)
                  setSelected(0)
                  inputRef.current?.focus()
                }}
              >
                Copy local dir
              </button>
            </div>
          ) : (
            <button
              type="button"
              tabIndex={-1}
              className="launcher-restore"
              aria-pressed={useRemote}
              title="Pick an SSH host from ~/.ssh/config and a remote directory"
              style={
                useRemote
                  ? {
                      color: 'var(--fg)',
                      borderColor: 'var(--accent)',
                      background: 'color-mix(in srgb, var(--accent) 18%, transparent)'
                    }
                  : undefined
              }
              onClick={() => {
                const next = !useRemote
                setUseRemote(next)
                setSelected(0)
                setHostSelected(0)
                if (next && !remoteDir.trim()) setRemoteDir(agent?.cwd ?? '~')
                inputRef.current?.focus()
              }}
            >
              {useRemote ? 'Local dirs' : 'SSH remote…'}
            </button>
          )}
          {agents.length > 1 && !useRemote && (
            <span className="picker-hint">
              <kbd>⇥</kbd> switch
            </span>
          )}
          <span className="launcher-spacer" />
          <button
            type="button"
            tabIndex={-1}
            className="launcher-restore"
            title="Find a past conversation with any agent by what was said, and pick it up again"
            onClick={onSearch}
          >
            Search conversations…
          </button>
          {restoreTabs > 0 && (
            <div className="launcher-restore-group">
              {canResume && (
                <button
                  type="button"
                  tabIndex={-1}
                  className="launcher-restore launcher-restore-resume"
                  title="Restore tabs and resume each agent's last conversation"
                  onClick={() => onRestore(true)}
                >
                  Restore &amp; resume
                </button>
              )}
              <button
                type="button"
                tabIndex={-1}
                className="launcher-restore"
                title="Restore tabs with fresh sessions"
                onClick={() => onRestore(false)}
              >
                Restore last session ({restoreTabs} {restoreTabs === 1 ? 'tab' : 'tabs'})
              </button>
            </div>
          )}
        </div>
        {useRemote ? (
          <>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
              <input
                ref={inputRef}
                className="picker-input launcher-input"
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
                className="picker-input launcher-input"
                style={{ flex: 1, margin: 0 }}
                aria-label="Remote directory"
                placeholder="Remote directory (e.g. ~/dev/repo or /srv/app)"
                value={remoteDir}
                spellCheck={false}
                onChange={(e) => setRemoteDir(e.target.value)}
              />
              <button
                type="button"
                className="launcher-restore launcher-restore-resume"
                style={{ padding: '8px 14px', opacity: canLaunchRemote ? 1 : 0.45 }}
                disabled={!canLaunchRemote}
                onClick={() => launchRemote()}
              >
                Open
              </button>
            </div>
            <ul
              className="picker-list launcher-list"
              ref={listRef}
              role="listbox"
              aria-label="SSH hosts"
            >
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
                  onDoubleClick={() => launchRemote(opt.host)}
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
              className="picker-input launcher-input"
              placeholder={
                isRemotePreset
                  ? `Pick a local dir to copy to ${agent?.host ?? 'remote'}, or type host:~/path`
                  : `Filter projects in ${projectsDir}, or type a path`
              }
              value={query}
              spellCheck={false}
              onChange={(e) => {
                setQuery(e.target.value)
                setSelected(0)
              }}
            />
            <ul className="picker-list launcher-list" ref={listRef} role="listbox">
              {items.map((item, i) => {
                const entry = byPath.get(item.path)
                const usedWith = presets.find((p) => p.id === entry?.usedPresetId)?.name
                return (
                  <li
                    key={item.path}
                    role="option"
                    aria-selected={i === clampedSelected}
                    className={i === clampedSelected ? 'selected' : ''}
                    onMouseEnter={() => setSelected(i)}
                    onClick={() => launch(i)}
                  >
                    <span className="dir-name">{item.label}</span>
                    <span className="dir-path">{item.path}</span>
                    {listing && entry && entry.usedMs > 0 && (
                      <span className="launcher-used">
                        {usedWith && `${usedWith} · `}
                        {formatAgo(entry.usedMs, listing.at)}
                      </span>
                    )}
                    {item.tag && <span className="dir-tag">{item.tag}</span>}
                  </li>
                )
              })}
              {dirs && items.length === 0 && (
                <li className="picker-empty">
                  {query ? 'No matching directories' : `Nothing in ${projectsDir} yet`}
                </li>
              )}
            </ul>
          </>
        )}
      </div>
    </div>
  )
}
