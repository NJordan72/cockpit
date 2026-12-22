import { useEffect, useRef, useState } from 'react'
import { MAX_WINDOWS, type Action, type Keybindings } from '@shared/config'
import type { MenuItem, PaneSession } from '@shared/ipc'
import { planStatus } from '../activity/PlanDialog'
import { useGit, usePanePlans } from '../activity/useActivity'
import { queueTooltip } from '../followUps/model'
import { chordLabel } from '../keybindings'
import {
  contextLimit,
  contextPressure,
  formatDuration,
  formatTokens,
  sessionActiveMs,
  STATUS_LABEL
} from '../sessions'
import { PortPills } from './PortPills'

interface Props {
  /**
   * The focused pane of the active tab; null on the start screen. In a window
   * without terminals, the one the user last worked in.
   */
  focused: PaneSession | null
  sessions: readonly PaneSession[]
  keybindings: Keybindings
  layouts: { id: string; name: string }[]
  layout: string
  panelsHidden: boolean
  /** Whether git may be read (the window is on screen). */
  active: boolean
  onAction: (action: Action) => void
  onLayout: (id: string) => void
  /** Windows open now, and displays to put them on. */
  windows: number
  displays: number
  /** Open or close windows to make `count`, and arrange them on the displays. */
  onWindows: (count: number) => void
  /** Open the plan dialog on the focused pane's newest plan. */
  onShowPlan: () => void
  /** Send `/compact` to an agent pane. */
  onCompact: (paneId: string) => void
  /** Open a fresh pane in the same directory with the same preset. */
  onFreshPane: (session: PaneSession) => void
  /** Open the Compare agents dialog to launch two presets side by side. */
  /** Queue a prompt for a pane's agent, or look at what's waiting for it. */
  onFollowUp: (paneId: string) => void
  onCompare?: () => void
  /** Open (or focus) a split web pane beside a pane at a detected local server URL. */
  onOpenPort: (paneId: string, url: string) => void
  /** Panes waiting for user input across all windows and background runs. */
  waitingCount: number
}

const COUNTS = Array.from({ length: MAX_WINDOWS }, (_, i) => i + 1)

function windowsTitle(count: number, open: number, displays: number): string {
  const what = count === 1 ? '1 window' : `${String(count)} windows`
  const where =
    displays >= count
      ? count === 1
        ? ''
        : ', one per display'
      : displays === 1
        ? ', side by side'
        : `, on ${String(displays)} displays`
  return count === open
    ? `Arrange ${what}${where}`
    : `${what[0]?.toUpperCase() ?? ''}${what.slice(1)}${where}`
}

type ToolbarTier = 'full' | 'medium' | 'compact' | 'narrow'

const TIER_RANK: Record<ToolbarTier, number> = {
  narrow: 0,
  compact: 1,
  medium: 2,
  full: 3
}

/** Responsive breakpoint tier for collapsing secondary toolbar controls into an overflow menu. */
export function toolbarTier(width: number): ToolbarTier {
  if (width >= 1420) return 'full'
  if (width >= 960) return 'medium'
  if (width >= 660) return 'compact'
  return 'narrow'
}

interface ToolbarButton {
  action: Action
  label: string
  menuLabel: string
  title: string
  needsPane: boolean
  /** Minimum width tier at which this button stays inline instead of the overflow menu; `menu` never does. */
  minTier: ToolbarTier | 'menu'
}

const inlineFrom = (b: ToolbarButton): number =>
  b.minTier === 'menu' ? Infinity : TIER_RANK[b.minTier]

const BUTTONS: readonly ToolbarButton[] = [
  {
    action: 'newTab',
    label: '+ Tab',
    menuLabel: 'New tab',
    title: 'New tab',
    needsPane: false,
    minTier: 'narrow'
  },
  {
    action: 'newShell',
    label: '>_ Shell',
    menuLabel: 'New shell',
    title: 'New shell (no agent)',
    needsPane: false,
    minTier: 'medium'
  },
  {
    action: 'newTask',
    label: '⎇ Task',
    menuLabel: 'New task',
    title: 'New task: a branch in a worktree of its own',
    needsPane: false,
    minTier: 'medium'
  },
  {
    action: 'newTeam',
    label: '◈ Team',
    menuLabel: 'New agent team',
    title: 'New agent team across harnesses with a shared message board',
    needsPane: false,
    minTier: 'medium'
  },
  {
    action: 'openUrl',
    label: '◍ Web',
    menuLabel: 'Open web page',
    title: 'Open a web page',
    needsPane: false,
    minTier: 'full'
  },
  {
    action: 'quickCommand',
    label: '⚡ Quick',
    menuLabel: 'Quick command…',
    title: 'Run a quick command from config.json',
    needsPane: false,
    minTier: 'full'
  },
  {
    action: 'commandPalette',
    label: '⌕ Palette',
    menuLabel: 'Command palette…',
    title: 'Open command palette',
    needsPane: false,
    minTier: 'compact'
  },
  {
    action: 'splitRight',
    label: '◫ Right',
    menuLabel: 'Split right',
    title: 'Split right',
    needsPane: true,
    minTier: 'compact'
  },
  {
    action: 'splitDown',
    label: '⊟ Down',
    menuLabel: 'Split down',
    title: 'Split down',
    needsPane: true,
    minTier: 'medium'
  },
  {
    action: 'clearPane',
    label: '⟲ Clear',
    menuLabel: 'Clear session',
    title: 'Clear session',
    needsPane: true,
    minTier: 'full'
  },
  {
    action: 'resumePane',
    label: '↺ Resume',
    menuLabel: 'Resume session',
    title: 'Open an old session',
    needsPane: true,
    minTier: 'full'
  },
  {
    action: 'openEditor',
    label: '✎ Editor',
    menuLabel: 'Open in editor',
    title: "Open the pane's project in your editor",
    needsPane: true,
    minTier: 'full'
  },
  {
    action: 'reviewDiff',
    label: '± Diff',
    menuLabel: 'Review diff',
    title: 'Review branch diff',
    needsPane: true,
    minTier: 'medium'
  },
  {
    action: 'followUp',
    label: '⇥ Follow up',
    menuLabel: 'Follow up…',
    title: 'Queue a prompt for when the turn finishes',
    needsPane: true,
    minTier: 'menu'
  },
  {
    action: 'searchConversations',
    label: '⌕ Conversations',
    menuLabel: 'Search conversations…',
    title: 'Search past conversations with any agent',
    needsPane: false,
    minTier: 'menu'
  }
]

function SettingsIcon(): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M6.7 1.5h2.6l.4 1.7a5 5 0 0 1 1.3.7l1.6-.6 1.3 2.2-1.3 1.1c.1.4.1.9.1 1.4s0 1-.1 1.4l1.3 1.1-1.3 2.2-1.6-.6a5 5 0 0 1-1.3.7l-.4 1.7H6.7l-.4-1.7a5 5 0 0 1-1.3-.7l-1.6.6-1.3-2.2 1.3-1.1a5.7 5.7 0 0 1 0-2.8L2.1 5.5l1.3-2.2 1.6.6a5 5 0 0 1 1.3-.7l.4-1.7Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.25" />
    </svg>
  )
}

/** The bar along the bottom of the window: the focused pane, and the actions most used on it. */
export function Toolbar({
  focused,
  sessions,
  keybindings,
  layouts,
  layout,
  panelsHidden,
  active,
  onAction,
  onLayout,
  windows,
  displays,
  onWindows,
  onShowPlan,
  onCompact,
  onFreshPane,
  onFollowUp,
  onCompare,
  onOpenPort,
  waitingCount
}: Props): React.JSX.Element {
  const barRef = useRef<HTMLDivElement>(null)
  const [tier, setTier] = useState<ToolbarTier>(() =>
    toolbarTier(typeof window !== 'undefined' ? window.innerWidth : 1280)
  )

  useEffect(() => {
    const el = barRef.current
    if (!el) return
    const update = (width: number): void => {
      if (width > 0) setTier(toolbarTier(width))
    }
    update(el.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (entry) update(entry.contentRect.width)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const tip = (title: string, action: Action): string => {
    const keys = chordLabel(keybindings[action])
    return keys ? `${title} (${keys})` : title
  }
  const menuLabel = (label: string, action: Action): string => {
    const keys = chordLabel(keybindings[action])
    return keys ? `${label}   ${keys}` : label
  }
  // Buttons keep the keyboard where it was, in the terminal.
  const keepFocus = (e: React.MouseEvent): void => {
    e.preventDefault()
  }

  const rank = TIER_RANK[tier]
  const inlineButtons = BUTTONS.filter((b) => inlineFrom(b) <= rank)
  const overflowButtons = BUTTONS.filter((b) => inlineFrom(b) > rank)
  const showCompareInline = tier === 'full'
  const showLayoutInline = rank >= TIER_RANK.compact
  const showWindowsInline = rank >= TIER_RANK.medium
  const hasOverflow =
    overflowButtons.length > 0 ||
    (Boolean(onCompare) && !showCompareInline) ||
    !showLayoutInline ||
    !showWindowsInline

  const openOverflowMenu = async (): Promise<void> => {
    const items: MenuItem[] = overflowButtons.map((b) => ({
      id: `action:${b.action}`,
      label: menuLabel(b.menuLabel, b.action),
      enabled: !b.needsPane || focused !== null
    }))
    if (onCompare && !showCompareInline) {
      items.push({ id: 'compare', label: 'Compare agents…' })
    }
    if (!showLayoutInline || !showWindowsInline) {
      if (items.length > 0) items.push({ type: 'separator' })
      if (!showLayoutInline) {
        items.push({
          label: 'Layout',
          submenu: layouts.map((l) => ({
            id: `layout:${l.id}`,
            label: l.name,
            checked: l.id === layout
          }))
        })
      }
      if (!showWindowsInline) {
        items.push({
          label: 'Windows',
          submenu: COUNTS.map((n) => ({
            id: `windows:${String(n)}`,
            label: windowsTitle(n, windows, displays),
            checked: n === windows
          }))
        })
      }
    }
    const chosen = await window.cockpit.menu(items)
    if (!chosen) return
    if (chosen === 'compare') {
      onCompare?.()
    } else if (chosen.startsWith('action:')) {
      const action = chosen.slice('action:'.length) as Action
      onAction(action)
    } else if (chosen.startsWith('layout:')) {
      onLayout(chosen.slice('layout:'.length))
    } else if (chosen.startsWith('windows:')) {
      const count = Number(chosen.slice('windows:'.length))
      if (Number.isInteger(count)) onWindows(count)
    }
  }

  return (
    <div className="toolbar" role="toolbar" aria-label="Pane" ref={barRef}>
      <div className="toolbar-pane">
        {focused ? (
          <FocusedPane
            session={focused}
            sessions={sessions}
            active={active}
            planTip={tip('Click to read it', 'showPlan')}
            onShowPlan={onShowPlan}
            onCompact={onCompact}
            onFreshPane={onFreshPane}
            onFollowUp={onFollowUp}
            onOpenPort={onOpenPort}
          />
        ) : (
          <span>No pane</span>
        )}
      </div>
      <div className="toolbar-actions">
        {waitingCount > 0 && (
          <button
            type="button"
            tabIndex={-1}
            className="toolbar-attention"
            title={tip(
              waitingCount === 1
                ? 'Jump to waiting pane'
                : `Jump to next waiting pane (${String(waitingCount)} waiting)`,
              'nextAttention'
            )}
            onMouseDown={keepFocus}
            onClick={() => onAction('nextAttention')}
          >
            <span className="status-dot needs-input" aria-hidden />
            {waitingCount} waiting
          </button>
        )}
        {inlineButtons.map((b) => (
          <button
            key={b.action}
            type="button"
            tabIndex={-1}
            disabled={b.needsPane && !focused}
            title={tip(b.title, b.action)}
            onMouseDown={keepFocus}
            onClick={() => onAction(b.action)}
          >
            {b.label}
          </button>
        ))}
        {onCompare && showCompareInline && (
          <button
            type="button"
            tabIndex={-1}
            title="Compare two agents side by side with the same prompt"
            onMouseDown={keepFocus}
            onClick={onCompare}
          >
            ⇄ Compare
          </button>
        )}
        {hasOverflow && (
          <button
            type="button"
            tabIndex={-1}
            className="toolbar-more"
            aria-label="More actions"
            title="More actions"
            onMouseDown={keepFocus}
            onClick={() => void openOverflowMenu()}
          >
            ⋯
          </button>
        )}
        <button
          type="button"
          tabIndex={-1}
          className={panelsHidden ? undefined : 'on'}
          aria-pressed={!panelsHidden}
          title={tip(panelsHidden ? 'Show panels' : 'Hide panels', 'toggleSidebar')}
          onMouseDown={keepFocus}
          onClick={() => onAction('toggleSidebar')}
        >
          Panels
        </button>
        {showLayoutInline && (
          <select
            tabIndex={-1}
            aria-label="Layout"
            title="Layout"
            value={layout}
            onChange={(e) => onLayout(e.target.value)}
          >
            {layouts.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        )}
        {showWindowsInline && (
          <div className="toolbar-windows" role="group" aria-label="Windows">
            <span aria-hidden>▭</span>
            {COUNTS.map((n) => (
              <button
                key={n}
                type="button"
                tabIndex={-1}
                className={n === windows ? 'on' : undefined}
                aria-pressed={n === windows}
                title={windowsTitle(n, windows, displays)}
                onMouseDown={keepFocus}
                onClick={() => onWindows(n)}
              >
                {n}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          tabIndex={-1}
          className="toolbar-settings"
          aria-label="Settings"
          title={tip('Settings', 'openSettings')}
          onMouseDown={keepFocus}
          onClick={() => onAction('openSettings')}
        >
          <SettingsIcon />
        </button>
      </div>
    </div>
  )
}

function FocusedPane({
  session,
  sessions,
  active,
  planTip,
  onShowPlan,
  onCompact,
  onFreshPane,
  onFollowUp,
  onOpenPort
}: {
  session: PaneSession
  sessions: readonly PaneSession[]
  active: boolean
  /** The last line of the Plan button's tooltip, with its shortcut. */
  planTip: string
  onShowPlan: () => void
  onCompact: (paneId: string) => void
  onFreshPane: (session: PaneSession) => void
  onFollowUp: (paneId: string) => void
  onOpenPort: (paneId: string, url: string) => void
}): React.JSX.Element {
  // Read git again when the agent finishes something; it may have committed.
  const git = useGit(session.id, active, `${session.status}:${String(session.since)}`)
  const label = STATUS_LABEL[session.status]
  const pressure = contextPressure(session.tokens, contextLimit(session.model, session.tokens))
  const canCompact = session.agent !== null && session.status !== 'exited'
  const keepFocus = (e: React.MouseEvent): void => {
    e.preventDefault()
  }

  const openContextMenu = async (): Promise<void> => {
    const items: MenuItem[] = [
      ...(canCompact ? [{ id: 'compact', label: 'Compact (/compact)' }] : []),
      { id: 'fresh', label: 'Open fresh pane' }
    ]
    const chosen = await window.cockpit.menu(items)
    if (chosen === 'compact') onCompact(session.id)
    else if (chosen === 'fresh') onFreshPane(session)
  }

  const ctxTitle = ((): string => {
    if (!pressure) return ''
    const lines = [
      `Context: ${formatTokens(pressure.tokens)} / ${formatTokens(pressure.limit)} (${String(pressure.percent)}%)`
    ]
    if (session.model) lines.push(session.model)
    const activeMs = sessionActiveMs(session)
    const stats: string[] = []
    if (activeMs >= 1000) stats.push(`Active ${formatDuration(activeMs)}`)
    if (session.toolCalls > 0) {
      stats.push(`${String(session.toolCalls)} ${session.toolCalls === 1 ? 'tool' : 'tools'}`)
    }
    if (stats.length > 0) lines.push(stats.join(' · '))
    lines.push('Click for Compact or Fresh pane')
    return lines.join('\n')
  })()

  const trimmedTab = session.tabName?.trim()
  const tabName = trimmedTab && trimmedTab.length > 0 ? trimmedTab : null
  return (
    <>
      <span className="toolbar-status" title={session.message ?? label}>
        <span className={`status-dot ${session.status}`} aria-hidden />
        {label}
      </span>
      {session.team && (
        <span
          className={`team-session-badge${session.team.role === 'leader' ? ' leader' : ''}`}
          title={`Team: ${session.team.teamTitle} (${session.team.role}${session.team.yolo ? ', YOLO' : ''})`}
        >
          {session.team.role === 'leader' ? '★ ' : ''}@{session.team.memberId}
        </span>
      )}
      <span
        className="toolbar-name"
        title={tabName && session.title ? `${tabName} · ${session.title}` : undefined}
      >
        {tabName ?? session.title ?? session.name}
      </span>
      <span className="toolbar-cwd" title={session.cwd}>
        <bdi dir="ltr">{session.cwd}</bdi>
      </span>
      {git && (
        <span className="toolbar-git" title={git.upstream ?? git.root}>
          {git.branch ?? git.head ?? 'detached'}
          {git.ahead > 0 && ` ↑${String(git.ahead)}`}
          {git.behind > 0 && ` ↓${String(git.behind)}`}
          {git.changed > 0 && <span className="toolbar-changed"> ±{git.changed}</span>}
        </span>
      )}
      {pressure && (
        <>
          <button
            type="button"
            tabIndex={-1}
            className={`toolbar-ctx ${pressure.tone}`}
            title={ctxTitle}
            onMouseDown={keepFocus}
            onClick={() => void openContextMenu()}
            onContextMenu={(e) => {
              e.preventDefault()
              void openContextMenu()
            }}
          >
            <span className={`ctx-bar ${pressure.tone}`} aria-hidden="true">
              <span className="ctx-bar-fill" style={{ width: `${String(pressure.barPercent)}%` }} />
            </span>
            <span className="toolbar-ctx-tokens">{formatTokens(pressure.tokens)}</span>
            <span className="toolbar-ctx-pct">{String(pressure.percent)}%</span>
          </button>
          {pressure.tone !== 'normal' && (
            <>
              {canCompact && (
                <button
                  type="button"
                  tabIndex={-1}
                  className={`toolbar-ctx-action ${pressure.tone}`}
                  title="Send /compact to free context"
                  onMouseDown={keepFocus}
                  onClick={() => onCompact(session.id)}
                >
                  Compact
                </button>
              )}
              <button
                type="button"
                tabIndex={-1}
                className="toolbar-ctx-action"
                title="Open a fresh pane in this directory"
                onMouseDown={keepFocus}
                onClick={() => onFreshPane(session)}
              >
                Fresh
              </button>
            </>
          )}
        </>
      )}
      <PortPills
        items={session.ports.map((server) => ({ paneId: session.id, server }))}
        sessions={sessions}
        className="toolbar-ports"
        onOpenPort={onOpenPort}
      />
      {session.followUps && (
        <button
          type="button"
          tabIndex={-1}
          className={`toolbar-queue${session.followUps.paused ? ' paused' : ''}`}
          title={`${queueTooltip(session.followUps)}\nClick to see them all`}
          onMouseDown={keepFocus}
          onClick={() => onFollowUp(session.id)}
        >
          {session.followUps.paused ? '⏸' : '⇥'} {session.followUps.count} queued
        </button>
      )}
      <PlanButton paneId={session.id} tip={planTip} onShow={onShowPlan} />
    </>
  )
}

/**
 * Appears once the pane's agent has proposed a plan, and opens it. Its mark
 * is yellow while waiting for approval, green once approved, and muted/danger
 * with a Rejected badge when turned down.
 */
function PlanButton({
  paneId,
  tip,
  onShow
}: {
  paneId: string
  tip: string
  onShow: () => void
}): React.JSX.Element | null {
  const plans = usePanePlans(paneId)
  const plan = plans?.[0]
  if (!plans || !plan) return null
  const status = planStatus(plan)
  const others = plans.length > 1 ? `\n${String(plans.length)} plans in this session` : ''
  return (
    <button
      type="button"
      tabIndex={-1}
      className={`toolbar-plan ${plan.status}`}
      title={`${plan.title || 'Plan'}\n${status.label} ${status.when}${others}\n${tip}`}
      // Keeps the keyboard where it is until the dialog takes it.
      onMouseDown={(e) => {
        e.preventDefault()
      }}
      onClick={onShow}
    >
      <span className="toolbar-plan-mark" aria-hidden>
        ▤
      </span>
      Plan
      {plan.status === 'rejected' && <span className="toolbar-plan-badge">{status.label}</span>}
      {plans.length > 1 && <span className="toolbar-plan-count">{plans.length}</span>}
    </button>
  )
}
