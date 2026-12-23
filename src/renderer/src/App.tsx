import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import {
  activeLayout,
  isTerminalPane,
  type Action,
  type AppearanceSettings,
  type CockpitConfig,
  type Layout,
  type PaneNode,
  type Tab,
  type WindowView
} from '@shared/config'
import {
  edges,
  hasTerminals,
  panels,
  placeWidgets,
  updateNode,
  visiblePanels,
  type FrameNode,
  type FramePanel,
  type FrameState
} from '@shared/frame'
import { builtInLayout, layoutChoices } from '@shared/layouts'
import { resolveTheme, themeVars, type ResolvedTheme, type ThemeDefinition } from '@shared/theme'
import type { BashCommand } from '@shared/activity'
import type { ConversationHit } from '@shared/conversations'
import type {
  AppearanceCommand,
  PaneSession,
  PrPaneRequest,
  ReviewPaneRequest,
  TeamOpenMemberRequest,
  WindowInfo
} from '@shared/ipc'
import { prRefFromUrl } from '@shared/prs'
import { cleanInput, quickPrompt, type QuickCommand } from '@shared/quickCommands'
import type { RunDraft } from '@shared/runs'
import { taskAt, type TaskDraft } from '@shared/tasks'
import type {
  TeamBoardPaneRequest,
  TeamCreateResult,
  TeamMemberView,
  TeamView
} from '@shared/teams'
import type { TeamForm } from '@shared/teamTemplates'
import type { SecretPrompt, SessionStatus, WidgetInfo } from '@shared/widgets'
import { ActivityPanel } from './activity/ActivityPanel'
import { PlanDialog } from './activity/PlanDialog'
import { newSessionTarget, presetAgent } from './agentSessions'
import { CommandPalette } from './components/CommandPalette'
import type { PaletteEffect } from './components/commandPaletteModel'
import { Launcher } from './components/Launcher'
import { CompareAgentsDialog, type CompareChoice } from './components/CompareAgentsDialog'
import { Picker } from './components/Picker'
import { QuickCommandDialog } from './components/QuickCommandDialog'
import { SaveCommandDialog } from './components/SaveCommandDialog'
import { SecretPromptDialog } from './components/SecretPromptDialog'
import { SessionList } from './components/SessionList'
import { SettingsDialog } from './components/SettingsDialog'
import { TabBar } from './components/TabBar'
import { Toolbar } from './components/Toolbar'
import { Workspace } from './components/Workspace'
import { ConversationDialog, type ConversationScope } from './conversations/ConversationDialog'
import { resumePreset } from './conversations/model'
import { FollowUpDialog } from './followUps/FollowUpDialog'
import { AgentHandoffContext, type AgentHandoffEnv } from './handoff/context'
import type { AgentHandoffTarget } from './handoff/model'
import { Clock } from './frame/Clock'
import { FrameView, type PanelPlace } from './frame/FrameView'
import { ImagePanel } from './frame/ImagePanel'
import { slotName } from './frame/layout'
import { Monitor } from './frame/Monitor'
import { takesPrompts, type PromptRequest } from './itemActions'
import { KidsMode, type KidsStatus } from './kids/KidsMode'
import { actionFor, compileKeymap } from './keybindings'
import {
  allPanes,
  buildTeamSplitTree,
  findPane,
  findPrPane,
  findReviewPane,
  findTeamBoardPane,
  findWebPane,
  makePane,
  makePrPane,
  makeReviewPane,
  makeTeamBoardPane,
  makeWebPane
} from './layout/model'
import { CommandsPanel, type RunWhere } from './panels/CommandsPanel'
import { PrPanel } from './panels/PrPanel'
import { PrPaneContext, type PrPaneEnv } from './prs/context'
import type { HandOffTarget } from './prs/model'
import { activeTab, layoutReducer } from './layout/reducer'
import { foregroundTabs, normalizePath, shownTabs, tabDirs, tabFolders } from './layout/tabs'
import { nextAttentionTarget, sessionDisplayName } from './sessions'
import { terminalFinders, terminals } from './terminal/registry'
import { queueRun } from './terminal/run'
import { applyTheme } from './theme'
import { OpenUrlDialog, type OpenWhere } from './web/OpenUrlDialog'
import { webPanes } from './web/registry'
import { sessionsIn } from './runs/model'
import { RunDialog } from './runs/RunDialog'
import { RunsPanel } from './runs/RunsPanel'
import { useRuns } from './runs/useRuns'
import { sessionsByTask, sessionToShow } from './tasks/model'
import { TaskDialog, type CreatedTask } from './tasks/TaskDialog'
import { TasksPanel } from './tasks/TasksPanel'
import { useTasks } from './tasks/useTasks'
import { TeamDialog } from './teams/TeamDialog'
import { TeamsPanel } from './teams/TeamsPanel'
import { useTeams } from './teams/useTeams'
import type { TurnActions } from './turns/TurnsView'
import { useTurns } from './turns/useTurns'
import { setWidgetTheme, startWidgetHost } from './widgets/host'
import { WidgetFrame } from './widgets/WidgetFrame'

declare global {
  interface Window {
    /** For the e2e driver. */
    __cockpitSessions?: () => PaneSession[]
  }
}

interface PickerState {
  mode: 'tab' | 'row' | 'column'
  /** Pane being split; null for a new tab. */
  paneId: string | null
  currentDir: string | null
  presetId: string
}

const PICKER_TITLES: Record<PickerState['mode'], string> = {
  tab: 'New tab',
  row: 'Split right',
  column: 'Split down'
}

const SAVE_DELAY_MS = 150

const tabIds = (tabs: readonly Tab[]): string[] => tabs.map((t) => t.id)

/** Actions a window without terminals still runs itself; it forwards the rest. */
const OWN_ACTIONS: readonly Action[] = [
  'toggleSidebar',
  'kidsMode',
  'showPlan',
  'nextAttention',
  'commandPalette',
  'openSettings',
  'followUp'
]

/** Give a pane the keyboard, whether it's a terminal or a web page. */
function focusPane(paneId: string): void {
  const term = terminals.get(paneId)
  if (term) term.focus()
  else webPanes.get(paneId)?.focus()
}

export function App(): React.JSX.Element {
  const api = window.cockpit
  const [config, setConfig] = useState<CockpitConfig | null>(null)
  /** Which window this is, and what main says about it. */
  const [windowInfo, setWindowInfo] = useState<WindowInfo | null>(null)
  /** This window's layout and Cmd+B state; the appearance is shared by all windows. */
  const [view, setView] = useState<WindowView | null>(null)
  const [themes, setThemes] = useState<ThemeDefinition[] | null>(null)
  const [layout, dispatch] = useReducer(layoutReducer, { tabs: [], activeTabId: null })
  const [picker, setPicker] = useState<PickerState | null>(null)
  const [widgets, setWidgets] = useState<WidgetInfo[]>([])
  /** Heights reported by content-sized widgets. */
  const [contentHeights, setContentHeights] = useState<Record<string, number>>({})
  /** Bumped to reload a widget. */
  const [reloads, setReloads] = useState<Record<string, number>>({})
  const [imagesRevision, setImagesRevision] = useState(0)
  const [prompts, setPrompts] = useState<SecretPrompt[]>([])
  const [windowVisible, setWindowVisible] = useState(() => document.visibilityState === 'visible')
  const [sessions, setSessions] = useState<PaneSession[]>([])
  /** The layout saved last time, until a project is launched or it is restored. */
  const [restorable, setRestorable] = useState<Layout | null>(null)
  const [kids, setKids] = useState(false)
  const [kidsStatus, setKidsStatus] = useState<KidsStatus>('idle')
  /** The prompt being saved as a command, and the pane it came from. */
  const [saving, setSaving] = useState<{ prompt: string; paneId: string | null } | null>(null)
  /** The plan dialog: whose plan, which one (null for the newest), and a line naming the pane. */
  const [planShown, setPlanShown] = useState<{
    paneId: string
    key: string | null
    label: string
  } | null>(null)
  /** Bumped when a command is saved, so the Commands panel reads its list again. */
  const [commandsRevision, setCommandsRevision] = useState(0)
  /** The Open web page dialog is up. */
  const [openingUrl, setOpeningUrl] = useState(false)
  /** The Quick command dialog is up. */
  const [quickOpen, setQuickOpen] = useState(false)
  /** Requested focus file per review pane id, when opened from Activity Git/Files. */
  const [reviewFocusFiles, setReviewFocusFiles] = useState<Record<string, string>>({})
  /** Live terminal OSC 0/2 titles by pane id (ephemeral; never triggers layoutSave). */
  const [terminalTitles, setTerminalTitles] = useState<ReadonlyMap<string, string>>(() => new Map())
  /** The Settings dialog is up. */
  const [settingsOpen, setSettingsOpen] = useState(false)
  /** A quick command picked from the command palette that needs an input. */
  const [quickInitial, setQuickInitial] = useState<QuickCommand | null>(null)
  /** The unified command palette is up. */
  const [paletteOpen, setPaletteOpen] = useState(false)
  /** The Compare agents dialog is up. */
  const [compareOpen, setCompareOpen] = useState(false)
  /** The New agent team dialog is up. */
  const [teamDialogOpen, setTeamDialogOpen] = useState(false)
  // The team a new one starts from, and what was typed in the dialog when it
  // last closed without launching.
  const [teamSource, setTeamSource] = useState<TeamView | null>(null)
  const [teamDraft, setTeamDraft] = useState<TeamForm | null>(null)
  /** The Follow up dialog is up, and the pane it was opened for. */
  const [followUp, setFollowUp] = useState<{ paneId: string | null } | null>(null)
  /** The conversation search is up, and the project it can be kept to. */
  const [searching, setSearching] = useState<{ here: ConversationScope | null } | null>(null)
  /** The New task dialog: what it starts with, and the repository it suggests. */
  const [taskDialog, setTaskDialog] = useState<{
    key: number
    draft: TaskDraft
    repo: string
  } | null>(null)
  const taskDialogs = useRef(0)
  const tasks = useTasks()
  const runs = useRuns()
  const teams = useTeams()
  const turns = useTurns()
  /** Submitted runs waiting for the user, each with the repository the dialog suggests; the first is shown. */
  const [runDrafts, setRunDrafts] = useState<{ draft: RunDraft; repo: string }[]>([])
  const loaded = useRef(false)
  /** The appearance main has on disk, as JSON, so it isn't saved back to it. */
  const savedAppearance = useRef<string | null>(null)
  /** The same for this window's view. */
  const savedView = useRef<string | null>(null)
  const launcherInput = useRef<HTMLInputElement>(null)

  const statuses = useMemo(
    () => new Map<string, SessionStatus>(sessions.map((s) => [s.id, s.status])),
    [sessions]
  )
  const labels = useMemo(
    () => new Map(sessions.filter((s) => s.labels.length > 0).map((s) => [s.id, s.labels])),
    [sessions]
  )

  const appearance = config?.appearance ?? null
  // A widget runs in one window only; main says which ones are this window's.
  const here = useMemo(() => new Set(windowInfo?.widgets ?? []), [windowInfo])
  const widgetMap = useMemo(
    () => new Map(widgets.filter((w) => here.has(w.id)).map((w) => [w.id, w])),
    [widgets, here]
  )
  // This window's widgets that its layout doesn't place go into its widget group.
  const tree = useMemo(
    () =>
      appearance && view
        ? placeWidgets(activeLayout(appearance, view.layout), [...widgetMap.keys()])
        : null,
    [appearance, view, widgetMap]
  )
  /** A window of panels only passes pane actions to the one with terminals. */
  const terminals = tree ? hasTerminals(tree) : true
  // The pane the user works in, in whichever window; Activity and the other
  // panels follow it.
  const focused = sessions.find((s) => s.focused) ?? null
  const hasFocus = focused !== null
  // Opening a pull request focuses its pane, which isn't a session, so the
  // PRs panel keeps listing the repository of the last terminal focused.
  const [lastFocusedId, setLastFocusedId] = useState<string | null>(null)
  if (focused && focused.id !== lastFocusedId) setLastFocusedId(focused.id)
  const prsSession = focused ?? sessions.find((s) => s.id === lastFocusedId) ?? null
  // Panels with nothing to show take no room.
  const frameState = useMemo<FrameState>(() => {
    const absent = new Set<string>()
    for (const p of tree ? panels(tree) : []) {
      if (p.panel === 'activity' && !hasFocus) absent.add(p.id)
      if (p.panel === 'widget' && p.widget && !widgetMap.has(p.widget)) absent.add(p.id)
    }
    // Cmd+B keeps the terminals; a window without them has nothing to keep.
    return { absent, panelsHidden: terminals && (view?.panelsHidden ?? false) }
  }, [tree, hasFocus, widgetMap, terminals, view?.panelsHidden])
  const visible = useMemo(
    () => (tree ? visiblePanels(tree, frameState) : new Set<string>()),
    [tree, frameState]
  )
  const frameEdges = useMemo(() => (tree ? edges(tree, frameState) : new Map()), [tree, frameState])
  // Widgets whose panel is on screen.
  const shownWidgets = useMemo(
    () =>
      new Set(
        (tree ? panels(tree) : []).flatMap((p) => (p.widget && visible.has(p.id) ? [p.widget] : []))
      ),
    [tree, visible]
  )
  // A hidden widget's prompt waits until the widget is shown. Kids mode leaves
  // widgets on screen, but their prompts wait until it ends.
  const prompt = useMemo(
    () =>
      windowVisible && !kids ? (prompts.find((p) => shownWidgets.has(p.widgetId)) ?? null) : null,
    [windowVisible, kids, shownWidgets, prompts]
  )
  const workspaceShown = (tree ? panels(tree) : []).some(
    (p) => p.panel === 'workspace' && visible.has(p.id)
  )
  const monitorOn =
    windowVisible &&
    (tree ? panels(tree) : []).some((p) => p.panel === 'monitor' && visible.has(p.id))

  const projectsDir = config?.projectsDir ?? '~/dev'
  const homeDir = windowInfo?.homeDir
  const fullScreen = windowInfo?.fullScreen ?? false
  const hiddenDirs = view?.hiddenDirs
  // A task's tabs are in its repository's folder.
  const repoOf = useCallback((cwd: string) => taskAt(tasks, cwd)?.repo ?? null, [tasks])
  // The tabs the tab bar shows; the tab shortcuts go through these only.
  const shown = useMemo(
    () => shownTabs(layout, hiddenDirs ?? [], projectsDir, repoOf, homeDir),
    [layout, hiddenDirs, projectsDir, repoOf, homeDir]
  )
  /** A tab is on screen; with only background runs (or nothing) open, the start screen is. */
  const onScreen = shown.length > 0
  const folders = useMemo(
    () => tabFolders(layout, projectsDir, repoOf, homeDir),
    [layout, projectsDir, repoOf, homeDir]
  )

  // Drop the 78px traffic-light gap while in macOS full screen (or kiosk mode).
  useEffect(() => {
    document.documentElement.toggleAttribute('data-fullscreen', fullScreen)
    return () => {
      document.documentElement.removeAttribute('data-fullscreen')
    }
  }, [fullScreen])

  // Protect the terminal behind SettingsDialog so typing never leaks into it on open.
  useEffect(() => {
    if (!settingsOpen) return
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    const frame = requestAnimationFrame(() => {
      const dialog = document.querySelector<HTMLElement>('.settings-dialog')
      if (!dialog || dialog.contains(document.activeElement)) return
      const focusable = dialog.querySelector<HTMLElement>(
        'input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)'
      )
      focusable?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [settingsOpen])

  const configRef = useRef(config)
  const layoutRef = useRef(layout)
  const shownRef = useRef(shown)
  const pickerRef = useRef(picker)
  const promptRef = useRef(prompt)
  const savingRef = useRef(saving)
  const sessionsRef = useRef(sessions)
  const kidsRef = useRef(kids)
  const openingUrlRef = useRef(openingUrl)
  const planShownRef = useRef(planShown)
  const taskDialogRef = useRef(taskDialog)
  const quickOpenRef = useRef(quickOpen)
  const settingsOpenRef = useRef(settingsOpen)
  const paletteOpenRef = useRef(paletteOpen)
  const compareOpenRef = useRef(compareOpen)
  const teamDialogOpenRef = useRef(teamDialogOpen)
  const followUpRef = useRef(followUp)
  const searchingRef = useRef(searching)
  const runDraftsRef = useRef(runDrafts)
  const tasksRef = useRef(tasks)
  const teamsRef = useRef(teams)
  const openReviewRef = useRef<(req: ReviewPaneRequest) => void>(() => undefined)
  useEffect(() => {
    configRef.current = config
    layoutRef.current = layout
    shownRef.current = shown
    pickerRef.current = picker
    promptRef.current = prompt
    savingRef.current = saving
    sessionsRef.current = sessions
    kidsRef.current = kids
    openingUrlRef.current = openingUrl
    planShownRef.current = planShown
    taskDialogRef.current = taskDialog
    quickOpenRef.current = quickOpen
    settingsOpenRef.current = settingsOpen
    paletteOpenRef.current = paletteOpen
    compareOpenRef.current = compareOpen
    teamDialogOpenRef.current = teamDialogOpen
    followUpRef.current = followUp
    searchingRef.current = searching
    runDraftsRef.current = runDrafts
    tasksRef.current = tasks
    teamsRef.current = teams
  })

  // Pane statuses from the main process, for the tab badges and the session list.
  useEffect(() => {
    let cancelled = false
    let pushed = false
    const off = api.sessions.onChange((list) => {
      pushed = true
      setSessions(list)
    })
    void api.sessions.list().then((list) => {
      if (!cancelled && !pushed) setSessions(list)
    })
    window.__cockpitSessions = () => sessionsRef.current
    return () => {
      cancelled = true
      off()
    }
  }, [api])

  // Load config. The window opens on the start screen, which offers its saved
  // tabs for restoring; nothing is saved over them until the user picks.
  useEffect(() => {
    let cancelled = false
    let id: string | null = null
    /** This window's layout from a config main sent, or null if it has none for it. */
    const takeView = (c: CockpitConfig): void => {
      const mine = c.windows.find((w) => w.id === id)
      if (!mine) return
      const next: WindowView = {
        layout: mine.layout,
        panelsHidden: mine.panelsHidden,
        hiddenDirs: mine.hiddenDirs
      }
      savedView.current = JSON.stringify(next)
      setView(next)
    }
    void Promise.all([api.config.get(), api.window.info()]).then(([c, info]) => {
      if (cancelled) return
      id = info.id
      setWindowInfo(info)
      savedAppearance.current = JSON.stringify(c.appearance)
      setConfig(c)
      takeView(c)
      const mine = c.windows.find((w) => w.id === info.id)
      // A background run's process is gone, and its prompt mustn't run twice.
      setRestorable(mine && foregroundTabs(mine.tabs).length > 0 ? mine : null)
      loaded.current = true
    })
    // Only hand edits arrive here, the appearance among them. Saving that back
    // would rewrite the user's file a moment after they saved it.
    const off = api.config.onChange((c) => {
      savedAppearance.current = JSON.stringify(c.appearance)
      setConfig(c)
      takeView(c)
    })
    // Another window changed the appearance they share.
    const offAppearance = api.config.onAppearanceChange((a) => {
      savedAppearance.current = JSON.stringify(a)
      setConfig((c) => c && { ...c, appearance: a })
    })
    const offWindow = api.window.onChange(setWindowInfo)
    return () => {
      cancelled = true
      off()
      offAppearance()
      offWindow()
    }
  }, [api])

  useEffect(() => {
    let cancelled = false
    let pushed = false
    const off = api.themes.onChange((list) => {
      pushed = true
      setThemes(list)
    })
    void api.themes.list().then((list) => {
      if (!cancelled && !pushed) setThemes(list)
    })
    return () => {
      cancelled = true
      off()
    }
  }, [api])

  useEffect(() => api.images.onChange(setImagesRevision), [api])

  useEffect(() => {
    api.system.watch(monitorOn)
  }, [api, monitorOn])

  const updateAppearance = useCallback((fn: (a: AppearanceSettings) => AppearanceSettings) => {
    setConfig((c) => c && { ...c, appearance: fn(c.appearance) })
  }, [])

  const updateView = useCallback((fn: (v: WindowView) => WindowView) => {
    setView((v) => v && fn(v))
  }, [])

  // Opening a tab in a hidden folder unhides that folder. Hidden folders with
  // no tabs left are dropped, so they can't hide a tab opened there later. The
  // start screen has no tabs, so the saved filter is kept until a restore.
  const tabsBefore = useRef(new Set<string>())
  useEffect(() => {
    const added = layout.tabs.filter((t) => !tabsBefore.current.has(t.id) && !t.background)
    tabsBefore.current = new Set(tabIds(layout.tabs))
    if (!hiddenDirs?.length || layout.tabs.length === 0) return
    const live = new Set(tabFolders(layout, projectsDir, repoOf, homeDir).map((f) => f.dir))
    // A restore adds every tab at once; a new tab comes alone.
    const opened =
      added.length === 1 && added[0] ? tabDirs(added[0], projectsDir, repoOf, homeDir) : []
    const next = hiddenDirs.filter((d) => {
      const norm = normalizePath(d, homeDir)
      return live.has(norm) && !opened.includes(norm)
    })
    if (next.length !== hiddenDirs.length) updateView((v) => ({ ...v, hiddenDirs: next }))
  }, [layout, hiddenDirs, projectsDir, repoOf, homeDir, updateView])

  // This window's view, saved the same way.
  useEffect(() => {
    if (!view) return
    const json = JSON.stringify(view)
    if (json === savedView.current) return
    const t = setTimeout(() => {
      savedView.current = json
      api.window.save(view)
    }, SAVE_DELAY_MS)
    return () => {
      clearTimeout(t)
    }
  }, [api, view])

  // The chrome owns the appearance. Save it shortly after it settles (divider
  // drags change it on every frame); a hand edit comes back here unchanged.
  useEffect(() => {
    if (!appearance) return
    const json = JSON.stringify(appearance)
    if (json === savedAppearance.current) return
    const t = setTimeout(() => {
      savedAppearance.current = json
      api.config.saveAppearance(appearance)
    }, SAVE_DELAY_MS)
    return () => {
      clearTimeout(t)
    }
  }, [api, appearance])

  /** A change to the layout in use. Saved as that layout's own copy. */
  const layoutId = view?.layout ?? null
  const setTree = useCallback(
    (next: FrameNode) => {
      if (layoutId === null) return
      updateAppearance((a) => ({ ...a, layouts: { ...a.layouts, [layoutId]: next } }))
    },
    [updateAppearance, layoutId]
  )

  useEffect(() => {
    startWidgetHost()
    let cancelled = false
    let pushed = false
    const offChange = api.widgets.onChange((list) => {
      pushed = true
      setWidgets(list)
    })
    // A change pushed while this is in flight is newer than its answer.
    void api.widgets.list().then((list) => {
      if (!cancelled && !pushed) setWidgets(list)
    })
    const offPrompt = api.widgets.onSecretPrompt((p) => {
      setPrompts((ps) => [...ps, p])
    })
    // Answered here or in another window.
    const offDone = api.widgets.onSecretDone((promptId) => {
      setPrompts((ps) => ps.filter((p) => p.promptId !== promptId))
    })
    const onVisibility = (): void => {
      setWindowVisible(document.visibilityState === 'visible')
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      offChange()
      offPrompt()
      offDone()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [api])

  // Keyed by value, so unrelated config edits don't restyle every terminal.
  const themeKey =
    config && themes
      ? JSON.stringify(
          resolveTheme(
            themes,
            config.appearance.theme,
            config.appearance.overrides,
            config.terminal.fontFamily
          )
        )
      : null
  const resolved = useMemo(
    () => (themeKey ? (JSON.parse(themeKey) as ResolvedTheme) : null),
    [themeKey]
  )
  const theme = resolved?.tokens ?? null
  const terminalTheme = resolved?.terminal ?? null

  useEffect(() => {
    if (!resolved || !themes) return
    applyTheme(resolved, themes)
    setWidgetTheme(themeVars(resolved.tokens))
  }, [resolved, themes])

  // Persist the layout shortly after it settles (divider drags fire per frame).
  useEffect(() => {
    if (!loaded.current) return
    const t = setTimeout(() => {
      api.config.saveLayout(layout)
    }, SAVE_DELAY_MS)
    return () => {
      clearTimeout(t)
    }
  }, [api, layout])

  const keymap = useMemo(() => {
    if (!config) return []
    const { keymap, invalid } = compileKeymap(config.keybindings)
    if (invalid.length) console.warn('Ignoring keybindings that could not be parsed:', invalid)
    return keymap
  }, [config])

  /** Give the keyboard to the active terminal, or to the start screen when no tab is open. */
  const focusWorkspace = useCallback(() => {
    const tab = activeTab(layoutRef.current)
    if (tab) focusPane(tab.activePaneId)
    else launcherInput.current?.focus()
  }, [])

  /**
   * Sets the hidden folders. When they hide the active tab, the first tab
   * still shown becomes active, and that tab's terminal takes the keyboard by
   * itself. Calling focusWorkspace here would focus the old pane, which makes
   * the old tab active again.
   */
  const setHiddenDirs = useCallback(
    (dirs: string[]) => {
      updateView((v) => ({ ...v, hiddenDirs: dirs }))
      const l = layoutRef.current
      const left = shownTabs({ ...l, activeTabId: null }, dirs, projectsDir, repoOf, homeDir)
      const first = left[0]
      if (first && !left.some((t) => t.id === l.activeTabId)) {
        dispatch({ type: 'selectTab', tabId: first.id })
      } else requestAnimationFrame(focusWorkspace)
    },
    [updateView, projectsDir, repoOf, homeDir, focusWorkspace]
  )

  const runAppearance = useCallback(
    (command: AppearanceCommand) => {
      switch (command.type) {
        case 'theme':
          updateAppearance((a) => ({ ...a, theme: command.id }))
          return
        case 'layout':
          updateView((v) => ({ ...v, layout: command.id }))
          break
        case 'resetLayout': {
          // A layout written by hand has no built-in version to go back to.
          const id = layoutId
          if (id === null || !builtInLayout(id)) break
          updateAppearance((a) => ({
            ...a,
            layouts: Object.fromEntries(Object.entries(a.layouts).filter(([name]) => name !== id))
          }))
          break
        }
        case 'togglePanels':
          updateView((v) => ({ ...v, panelsHidden: !v.panelsHidden }))
          break
      }
      // A panel that had the keyboard may be gone.
      requestAnimationFrame(focusWorkspace)
    },
    [updateAppearance, updateView, layoutId, focusWorkspace]
  )

  // The View menu asks; the chrome carries it out.
  useEffect(() => api.config.onAppearanceCommand(runAppearance), [api, runAppearance])

  const openPicker = useCallback(
    async (mode: PickerState['mode'], paneId?: string) => {
      const tab = activeTab(layoutRef.current)
      const targetId = paneId ?? tab?.activePaneId ?? null
      const pane = tab && targetId ? findPane(tab.root, targetId) : null
      if (mode !== 'tab' && !pane) return
      const live = pane ? await api.pty.cwd(pane.id) : null
      setPicker({
        mode,
        paneId: pane?.id ?? null,
        currentDir: live ?? pane?.cwd ?? null,
        presetId: pane?.presetId ?? 'shell'
      })
    },
    [api]
  )

  /**
   * A plain terminal: a new tab running the first preset with no command (a
   * login shell), in the directory the focused pane is in now.
   */
  const openShell = useCallback(async () => {
    const preset = configRef.current?.presets.find((p) => !p.command)
    if (!preset) return
    const tab = activeTab(layoutRef.current)
    const pane = tab ? findPane(tab.root, tab.activePaneId) : null
    const live = pane ? await api.pty.cwd(pane.id) : null
    setPicker(null)
    setRestorable(null)
    dispatch({ type: 'newTab', pane: makePane(preset.id, live ?? pane?.cwd ?? preset.cwd) })
  }, [api])

  /**
   * A new shell tab that runs a command from the Activity log, in the
   * directory it ran in there. If that directory is gone, the pane says so
   * instead of running it somewhere else.
   */
  const runCommand = useCallback((command: BashCommand) => {
    const preset = configRef.current?.presets.find((p) => !p.command)
    if (!preset) return
    const tab = activeTab(layoutRef.current)
    const from = tab ? findPane(tab.root, tab.activePaneId) : null
    const pane = makePane(preset.id, command.cwd ?? from?.cwd ?? preset.cwd)
    queueRun(pane.id, { text: command.text, strictCwd: command.cwd !== null })
    setPicker(null)
    setRestorable(null)
    dispatch({ type: 'newTab', pane })
  }, [])

  const showPlan = useCallback((pane: PaneSession, key: string | null) => {
    const trimmedTab = pane.tabName?.trim()
    const title =
      trimmedTab && trimmedTab.length > 0 ? trimmedTab : (pane.title ?? sessionDisplayName(pane))
    setPlanShown({ paneId: pane.id, key, label: `${title} · ${pane.cwd}` })
  }, [])

  /**
   * The New task dialog, suggesting the focused pane's repository: its task's
   * repository when it's in one, else the top of its git checkout.
   */
  const openTaskDialog = useCallback(
    async (draft: TaskDraft) => {
      if (kidsRef.current) return
      const focusedNow = sessionsRef.current.find((s) => s.focused) ?? null
      const inTask = focusedNow ? taskAt(tasksRef.current, focusedNow.cwd) : null
      const repo =
        draft.repo ??
        inTask?.repo ??
        (focusedNow ? ((await api.activity.git(focusedNow.id))?.root ?? '') : '')
      setPicker(null)
      setOpeningUrl(false)
      setTaskDialog({ key: ++taskDialogs.current, draft, repo })
    },
    [api]
  )

  /** The conversation search, which can be kept to the focused pane's repository and its tasks. */
  const openSearch = useCallback(async () => {
    if (kidsRef.current) return
    const focusedNow = sessionsRef.current.find((s) => s.focused) ?? null
    const inTask = focusedNow ? taskAt(tasksRef.current, focusedNow.cwd) : null
    const scopeOf = (root: string | null | undefined): ConversationScope | null =>
      root
        ? {
            label: root.split('/').filter(Boolean).pop() ?? root,
            dirs: [root, ...tasksRef.current.filter((t) => t.repo === root).map((t) => t.path)]
          }
        : null
    setPicker(null)
    setPaletteOpen(false)
    setOpeningUrl(false)
    const opened = { here: scopeOf(inTask?.repo) }
    setSearching(opened)
    if (inTask || !focusedNow) return
    // Git can take a while in a large repository, so the dialog doesn't wait for it.
    const git = await api.activity.git(focusedNow.id)
    setSearching((s) => (s === opened ? { here: scopeOf(git?.root) } : s))
  }, [api])

  const openFollowUp = useCallback((paneId: string | null) => {
    if (kidsRef.current) return
    setPicker(null)
    setPaletteOpen(false)
    setOpeningUrl(false)
    setFollowUp({ paneId })
  }, [])

  /** The dialog for a submitted run, suggesting the focused pane's repository like the New task dialog. */
  const openRunDialog = useCallback(
    async (draft: RunDraft) => {
      const focusedNow = sessionsRef.current.find((s) => s.focused) ?? null
      const inTask = focusedNow ? taskAt(tasksRef.current, focusedNow.cwd) : null
      const repo =
        inTask?.repo ?? (focusedNow ? ((await api.activity.git(focusedNow.id))?.root ?? '') : '')
      setPicker(null)
      setOpeningUrl(false)
      setRunDrafts((list) => [...list.filter((d) => d.draft.id !== draft.id), { draft, repo }])
    },
    [api]
  )

  useEffect(() => api.runs.onDraft((d) => void openRunDialog(d)), [api, openRunDialog])

  /** Show a pane of this window and give it the keyboard (a notification or main asked). */
  const showPane = useCallback((paneId: string) => {
    setPicker(null)
    dispatch({ type: 'focusPane', paneId })
    requestAnimationFrame(() => focusPane(paneId))
  }, [])

  useEffect(() => api.sessions.onFocusRequest(showPane), [api, showPane])

  /** Show a pane (the session list or attention queue asked); main brings forward another window's. */
  const revealPane = useCallback(
    (paneId: string) => {
      const mine = layoutRef.current.tabs.some((t) => findPane(t.root, paneId))
      if (mine) showPane(paneId)
      else api.sessions.reveal(paneId)
    },
    [api, showPane]
  )

  const runAction = useCallback(
    (action: Action) => {
      if (!terminals && !OWN_ACTIONS.includes(action)) {
        api.window.forward(action)
        return
      }
      const tab = activeTab(layoutRef.current)
      switch (action) {
        case 'newTab':
          void openPicker('tab')
          return
        case 'newShell':
          void openShell()
          return
        case 'newTask':
          void openTaskDialog({})
          return
        case 'newTeam':
          if (kidsRef.current) return
          setPicker(null)
          setPaletteOpen(false)
          setOpeningUrl(false)
          setTeamSource(null)
          setTeamDialogOpen(true)
          return
        case 'openUrl': {
          const focusAddr = tab ? webPanes.get(tab.activePaneId)?.focusAddress : undefined
          if (focusAddr) {
            focusAddr()
            return
          }
          setPicker(null)
          setOpeningUrl(true)
          return
        }
        case 'reloadPage':
          if (tab) webPanes.get(tab.activePaneId)?.reload()
          return
        case 'splitRight':
          void openPicker('row')
          return
        case 'splitDown':
          void openPicker('column')
          return
        case 'closePane':
          if (tab)
            dispatch({
              type: 'closePane',
              paneId: tab.activePaneId,
              shown: tabIds(shownRef.current)
            })
          return
        case 'clearPane':
          if (tab) dispatch({ type: 'clearPane', paneId: tab.activePaneId })
          return
        case 'resumePane':
          if (tab) dispatch({ type: 'clearPane', paneId: tab.activePaneId, resume: true })
          return
        case 'openEditor':
          if (tab) api.editor.openProject(tab.activePaneId)
          return
        case 'showPlan': {
          // The pane the toolbar names: this window's, or in a window of
          // panels, the one the user works in. With no plan, nothing opens.
          const id = terminals ? tab?.activePaneId : sessionsRef.current.find((s) => s.focused)?.id
          const pane = sessionsRef.current.find((s) => s.id === id)
          if (pane) showPlan(pane, null)
          return
        }
        case 'focusLeft':
          dispatch({ type: 'focusDirection', direction: 'left' })
          return
        case 'focusRight':
          dispatch({ type: 'focusDirection', direction: 'right' })
          return
        case 'focusUp':
          dispatch({ type: 'focusDirection', direction: 'up' })
          return
        case 'focusDown':
          dispatch({ type: 'focusDirection', direction: 'down' })
          return
        case 'nextTab':
          dispatch({ type: 'cycleTab', delta: 1, shown: tabIds(shownRef.current) })
          return
        case 'prevTab':
          dispatch({ type: 'cycleTab', delta: -1, shown: tabIds(shownRef.current) })
          return
        case 'toggleSidebar':
          runAppearance({ type: 'togglePanels' })
          return
        case 'kidsMode':
          api.kids.set(true)
          return
        case 'quickCommand':
          setPicker(null)
          setPaletteOpen(false)
          setQuickInitial(null)
          setQuickOpen(true)
          return
        case 'reviewDiff': {
          const pane = tab ? findPane(tab.root, tab.activePaneId) : null
          const session = sessionsRef.current.find((s) => s.id === tab?.activePaneId) ?? null
          const dir = session?.cwd ?? pane?.cwd
          if (dir) {
            void api.activity.git(tab?.activePaneId ?? '').then((g) => {
              const targetDir = g?.root ?? dir
              openReviewRef.current({
                review: { dir: targetDir, ...(g?.branch ? { branch: g.branch } : {}) },
                where: 'row'
              })
            })
          }
          return
        }
        case 'openSettings':
          if (kidsRef.current) return
          setPicker(null)
          setSettingsOpen(true)
          return
        case 'commandPalette':
          setPicker(null)
          setQuickOpen(false)
          setQuickInitial(null)
          setOpeningUrl(false)
          setPaletteOpen(true)
          return
        case 'nextAttention': {
          const currentId =
            sessionsRef.current.find((s) => s.focused)?.id ??
            activeTab(layoutRef.current)?.activePaneId ??
            null
          const target = nextAttentionTarget(sessionsRef.current, currentId)
          if (target) revealPane(target.id)
          return
        }
        case 'findInPane':
          if (tab) terminalFinders.get(tab.activePaneId)?.()
          return
        case 'searchConversations':
          void openSearch()
          return
        case 'followUp':
          openFollowUp(sessionsRef.current.find((s) => s.focused)?.id ?? null)
          return
        default: {
          const n = /^goToTab(\d)$/.exec(action)?.[1]
          if (n)
            dispatch({
              type: 'selectTabIndex',
              index: Number(n) - 1,
              shown: tabIds(shownRef.current)
            })
        }
      }
    },
    [
      api,
      terminals,
      openPicker,
      openShell,
      openTaskDialog,
      openSearch,
      openFollowUp,
      runAppearance,
      showPlan,
      revealPane
    ]
  )

  // A window without terminals passed this one an action.
  useEffect(() => api.window.onAction(runAction), [api, runAction])

  /** True whenever kids mode or any modal dialog owns keyboard focus. */
  const hasModal = useCallback(
    (): boolean =>
      kidsRef.current ||
      pickerRef.current !== null ||
      promptRef.current !== null ||
      savingRef.current !== null ||
      openingUrlRef.current ||
      planShownRef.current !== null ||
      taskDialogRef.current !== null ||
      quickOpenRef.current ||
      settingsOpenRef.current ||
      paletteOpenRef.current ||
      compareOpenRef.current ||
      teamDialogOpenRef.current ||
      followUpRef.current !== null ||
      searchingRef.current !== null ||
      runDraftsRef.current.length > 0,
    []
  )

  // App shortcuts run in the capture phase, before xterm sees the key.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // Kids mode and modal dialogs take every key themselves; no shortcut may fire behind them.
      if (hasModal()) return
      // Let Cmd+Shift+G step to Find Previous when the terminal find bar is open/focused.
      if (
        e.metaKey &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.altKey &&
        (e.code === 'KeyG' || e.key.toLowerCase() === 'g')
      ) {
        const target = e.target instanceof Element ? e.target : null
        const activeEl = document.activeElement instanceof Element ? document.activeElement : null
        const inFind = Boolean(
          target?.closest('.terminal-find') ??
          activeEl?.closest('.terminal-find') ??
          target?.closest('.terminal-pane')?.querySelector('.terminal-find')
        )
        if (inFind) return
      }
      const action = actionFor(keymap, e)
      if (!action) return
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat || action.startsWith('focus') || action.endsWith('Tab')) runAction(action)
    }
    window.addEventListener('keydown', onKey, true)
    // Keys pressed while a widget has focus never reach this window; the
    // main process forwards Cmd chords instead.
    const offAppKey = api.onAppKey((key) => {
      if (hasModal()) return
      const action = actionFor(keymap, key)
      if (action) runAction(action)
    })
    return () => {
      window.removeEventListener('keydown', onKey, true)
      offAppKey()
    }
  }, [api, keymap, runAction, hasModal])

  // When the window comes back, Chromium can hand focus to the first button in
  // the page, where a stray Enter would close a tab. Give it to the terminal
  // (or the start screen) unless something that takes typing (the picker, a
  // prompt, a widget) has it.
  useEffect(() => {
    const onFocus = (): void => {
      requestAnimationFrame(() => {
        if (hasModal()) return
        const el = document.activeElement
        if (!el || el === document.body || el.tagName === 'BUTTON') focusWorkspace()
      })
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
    }
  }, [focusWorkspace, hasModal])

  // Main owns kids mode (it also comes from the View menu and survives a reload).
  useEffect(() => {
    let cancelled = false
    let pushed = false
    const off = api.kids.onChange((active) => {
      pushed = true
      setKids(active)
      if (active) {
        // Kids mode leaves the rest of the window on screen, where these
        // would sit inert until it ends.
        setPicker(null)
        setOpeningUrl(false)
        setSaving(null)
        setPlanShown(null)
        setTaskDialog(null)
        setQuickOpen(false)
        setQuickInitial(null)
        setPaletteOpen(false)
        setCompareOpen(false)
        setTeamDialogOpen(false)
        setSettingsOpen(false)
        setFollowUp(null)
        setSearching(null)
      } else requestAnimationFrame(focusWorkspace)
    })
    void api.kids.active().then((active) => {
      if (!cancelled && !pushed) setKids(active)
    })
    return () => {
      cancelled = true
      off()
    }
  }, [api, focusWorkspace])

  const closePicker = useCallback(() => {
    setPicker(null)
    requestAnimationFrame(focusWorkspace)
  }, [focusWorkspace])

  // Stable, since the dialog closes itself from an effect when its plan is gone.
  const closePlan = useCallback(() => {
    setPlanShown(null)
    requestAnimationFrame(focusWorkspace)
  }, [focusWorkspace])

  const launch = useCallback(
    (presetId: string, cwd: string) => {
      dispatch({ type: 'newTab', pane: makePane(presetId, cwd) })
      setRestorable(null)
      const launcher = { presetId }
      api.config.saveLauncher(launcher)
      setConfig((c) => c && { ...c, launcher })
    },
    [api]
  )

  /** A new tab running an agent that starts with `prompt`. */
  const openSession = useCallback(
    (prompt: string) => {
      const target = config && newSessionTarget(config.presets, focused)
      if (!target) return
      setPicker(null)
      setRestorable(null)
      dispatch({ type: 'newTab', pane: { ...makePane(target.presetId, target.cwd), prompt } })
    },
    [config, focused]
  )

  /** Types `prompt` into a pane's agent and shows that pane. */
  const sendPrompt = useCallback(
    (paneId: string, prompt: string) => {
      void api.sessions.send(paneId, prompt).then((ok) => {
        if (ok) revealPane(paneId)
      })
    },
    [api, revealPane]
  )

  useEffect(() => api.sessions.onOpenRequest((req) => openSession(req.prompt)), [api, openSession])

  const runPrompt = useCallback(
    (prompt: string, where: RunWhere) => {
      if (where === 'here' && focused?.agent) sendPrompt(focused.id, prompt)
      else openSession(prompt)
    },
    [focused, sendPrompt, openSession]
  )

  const savePrompt = useCallback(
    (prompt: string) => setSaving({ prompt, paneId: focused?.id ?? null }),
    [focused]
  )

  /** A web page in a new tab, or beside the focused pane. */
  const openUrl = useCallback(
    (url: string, where: OpenWhere) => {
      setOpeningUrl(false)
      setRestorable(null)
      const tab = activeTab(layoutRef.current)
      const pane = makeWebPane(url, focused?.cwd ?? '~')
      if (where === 'row' && tab) {
        dispatch({ type: 'split', paneId: tab.activePaneId, direction: 'row', pane })
      } else {
        dispatch({ type: 'newTab', pane })
      }
    },
    [focused]
  )

  /** Opens (or focuses) a split web pane beside `paneId` at a detected local server URL. */
  const openPort = useCallback(
    (paneId: string, url: string) => {
      const tab = layoutRef.current.tabs.find((t) => findPane(t.root, paneId))
      if (!tab) {
        api.web.openPane({ paneId, url })
        return
      }
      const existing = findWebPane(tab.root, url)
      if (existing) {
        showPane(existing.id)
        return
      }
      const target = findPane(tab.root, paneId)
      if (!target) return
      setPicker(null)
      setRestorable(null)
      const webPane = makeWebPane(url, target.cwd)
      dispatch({ type: 'split', paneId, direction: 'row', pane: webPane })
      dispatch({ type: 'focusPane', paneId: webPane.id })
    },
    [api, showPane]
  )

  useEffect(() => api.web.onOpenPane(({ paneId, url }) => openPort(paneId, url)), [api, openPort])

  /**
   * A new tab in a task's worktree, running the preset (the start screen's
   * agent if none). A window of panels has the terminal window open it.
   */
  const openInTask = useCallback(
    (
      path: string,
      presetId?: string,
      prompt?: string,
      background = false,
      resume?: boolean | 'last'
    ) => {
      const c = configRef.current
      if (!c) return
      const preset =
        c.presets.find((p) => p.id === presetId) ??
        c.presets.find((p) => p.id === c.launcher.presetId) ??
        c.presets[0]
      if (!preset) return
      if (!terminals) {
        api.tasks.open({
          path,
          presetId: preset.id,
          ...(prompt ? { prompt } : {}),
          ...(resume ? { resume } : {})
        })
        return
      }
      if (!background) {
        setPicker(null)
        setRestorable(null)
      }
      const pane = makePane(preset.id, path)
      dispatch({
        type: 'newTab',
        pane: {
          ...pane,
          ...(prompt ? { prompt } : {}),
          ...(resume ? { resume } : {})
        },
        background
      })
    },
    [api, terminals]
  )

  /** The dialog made the worktree, or found the branch's: show its pane or open one. */
  const taskCreated = useCallback(
    (created: CreatedTask) => {
      setTaskDialog(null)
      const here = created.existing
        ? sessionsRef.current.filter(
            (s) => s.cwd === created.path || s.cwd.startsWith(`${created.path}/`)
          )
        : []
      const open = sessionToShow(here)
      if (open?.agent && created.prompt) sendPrompt(open.id, created.prompt)
      else if (open) revealPane(open.id)
      else openInTask(created.path, created.presetId, created.prompt || undefined)
    },
    [sendPrompt, revealPane, openInTask]
  )

  useEffect(() => api.tasks.onDraft((d) => void openTaskDialog(d)), [api, openTaskDialog])

  /**
   * A panel's item action: into a pane's agent, a new session, or the agent
   * running in a worktree. A worktree with none running gets a new one.
   */
  const runItemPrompt = useCallback(
    ({ prompt, target }: PromptRequest) => {
      if (target.kind === 'pane') sendPrompt(target.paneId, prompt)
      else if (target.kind === 'new') openSession(prompt)
      else {
        const open = sessionToShow(
          sessionsRef.current.filter(
            (s) => takesPrompts(s) && (s.cwd === target.path || s.cwd.startsWith(`${target.path}/`))
          )
        )
        const agent =
          target.presetId ?? newSessionTarget(configRef.current?.presets ?? [], focused)?.presetId
        if (open) sendPrompt(open.id, prompt)
        else openInTask(target.path, agent, prompt)
      }
    },
    [focused, sendPrompt, openSession, openInTask]
  )

  /** A pull request in a new tab or beside the focused pane, or its pane if one is open. */
  const openPr = useCallback(
    (req: PrPaneRequest) => {
      if (!terminals) {
        api.prs.openPane(req)
        return
      }
      const open = findPrPane(layoutRef.current.tabs, req.pr)
      if (open) {
        revealPane(open.paneId)
        return
      }
      setPicker(null)
      setRestorable(null)
      const pane = makePrPane(req.pr, req.cwd, req.title)
      const tab = activeTab(layoutRef.current)
      if (req.where === 'row' && tab) {
        dispatch({ type: 'split', paneId: tab.activePaneId, direction: 'row', pane })
      } else dispatch({ type: 'newTab', pane })
    },
    [api, terminals, revealPane]
  )

  useEffect(() => api.prs.onOpenPane(openPr), [api, openPr])

  /** A diff review pane in a new tab or beside the focused pane, or its pane if one is open. */
  const openReview = useCallback(
    (req: ReviewPaneRequest) => {
      if (!terminals) {
        api.review.openPane(req)
        return
      }
      const open = findReviewPane(layoutRef.current.tabs, req.review.dir)
      if (open) {
        dispatch({ type: 'setReviewTurn', paneId: open.paneId, turn: req.review.turn ?? null })
        const focusFile = req.focusFile
        if (focusFile) {
          setReviewFocusFiles((prev) => ({ ...prev, [open.paneId]: focusFile }))
        }
        const showing = open.tabId === layoutRef.current.activeTabId
        if (!req.keepFocus || !showing) revealPane(open.paneId)
        return
      }
      setPicker(null)
      setRestorable(null)
      const pane = makeReviewPane(req.review, req.title)
      const focusFile = req.focusFile
      if (focusFile) {
        setReviewFocusFiles((prev) => ({ ...prev, [pane.id]: focusFile }))
      }
      const tab = activeTab(layoutRef.current)
      if (req.where === 'row' && tab) {
        dispatch({
          type: 'split',
          paneId: tab.activePaneId,
          direction: 'row',
          pane,
          keepFocus: req.keepFocus
        })
      } else dispatch({ type: 'newTab', pane })
    },
    [api, terminals, revealPane]
  )

  useEffect(() => {
    openReviewRef.current = openReview
  }, [openReview])

  useEffect(() => api.review.onOpenPane(openReview), [api, openReview])

  /** A team's shared message board in a new tab or beside the focused pane, or its open pane. */
  const openTeamBoard = useCallback(
    (req: TeamBoardPaneRequest) => {
      if (!terminals) {
        api.teams.openBoard(req)
        return
      }
      const open = findTeamBoardPane(layoutRef.current.tabs, req.teamId)
      if (open) {
        revealPane(open.paneId)
        return
      }
      setPicker(null)
      setRestorable(null)
      const team = teamsRef.current.find((t) => t.id === req.teamId)
      const pane = makeTeamBoardPane(req.teamId, team?.cwd ?? '~', req.title ?? team?.title)
      const tab = activeTab(layoutRef.current)
      if (req.where === 'row' && tab) {
        dispatch({ type: 'split', paneId: tab.activePaneId, direction: 'row', pane })
      } else {
        dispatch({
          type: 'newTab',
          pane,
          name: `Board · ${req.title ?? team?.title ?? req.teamId}`,
          color: 'cyan'
        })
      }
    },
    [api, terminals, revealPane]
  )

  useEffect(() => api.teams.onOpenBoard(openTeamBoard), [api, openTeamBoard])

  const openReopenedMember = useCallback(
    (req: TeamOpenMemberRequest) => {
      if (!terminals) {
        api.teams.openMember(req)
        return
      }
      setPicker(null)
      setRestorable(null)
      const { launch } = req
      const pane: PaneNode = {
        type: 'pane',
        id: launch.paneId,
        presetId: launch.presetId,
        cwd: launch.cwd,
        ...(launch.prompt ? { prompt: launch.prompt } : {}),
        team: { teamId: req.teamId, memberId: launch.memberId }
      }
      const prefix = launch.role === 'leader' ? '★ ' : ''
      dispatch({
        type: 'newTab',
        pane,
        name: `${prefix}@${launch.memberId} · ${req.teamTitle}`,
        color: 'cyan'
      })
    },
    [api, terminals]
  )

  useEffect(() => api.teams.onOpenMember(openReopenedMember), [api, openReopenedMember])

  const reopenTeamMember = useCallback(
    (team: TeamView, member: TeamMemberView) => {
      void api.teams.reopen(team.id, member.id).then((res) => {
        if (res.ok) {
          openReopenedMember({ teamId: team.id, teamTitle: team.title, launch: res.launch })
        }
      })
    },
    [api, openReopenedMember]
  )

  const newTeamFrom = useCallback((team: TeamView) => {
    if (kidsRef.current) return
    setTeamSource(team)
    setTeamDialogOpen(true)
  }, [])

  const handleTeamCreated = useCallback((res: Extract<TeamCreateResult, { ok: true }>) => {
    setTeamDialogOpen(false)
    setRestorable(null)
    // Order leader first so split layouts place the leader prominently on the left.
    const ordered = [
      ...res.launches.filter((l) => l.role === 'leader'),
      ...res.launches.filter((l) => l.role !== 'leader')
    ]
    const panes: PaneNode[] = ordered.map((l) => ({
      type: 'pane',
      id: l.paneId,
      presetId: l.presetId,
      cwd: l.cwd,
      ...(l.prompt ? { prompt: l.prompt } : {}),
      team: { teamId: res.team.id, memberId: l.memberId }
    }))
    const leaderPane = panes[0]
    // Open the shared message board tab first (in background after team panes become active).
    const boardPane = makeTeamBoardPane(res.team.id, res.team.cwd, res.team.title)
    dispatch({
      type: 'newTab',
      pane: boardPane,
      name: `Board · ${res.team.title}`,
      color: 'cyan'
    })
    if (res.layoutMode === 'split' && leaderPane) {
      dispatch({
        type: 'newTeamTab',
        root: buildTeamSplitTree(panes),
        activePaneId: leaderPane.id,
        name: `Team · ${res.team.title}`,
        color: 'cyan'
      })
    } else {
      // Open workers first, then leader last so the leader tab is focused.
      const workers = ordered.filter((l) => l.role !== 'leader')
      const leaderLaunch = ordered.find((l) => l.role === 'leader')
      for (const l of [...workers, ...(leaderLaunch ? [leaderLaunch] : [])]) {
        const pane: PaneNode = {
          type: 'pane',
          id: l.paneId,
          presetId: l.presetId,
          cwd: l.cwd,
          ...(l.prompt ? { prompt: l.prompt } : {}),
          team: { teamId: res.team.id, memberId: l.memberId }
        }
        dispatch({
          type: 'newTab',
          pane,
          name: `${l.role === 'leader' ? '★ ' : ''}@${l.memberId} · ${res.team.title}`,
          color: 'cyan'
        })
      }
    }
  }, [])

  /** Feedback from a pull request pane goes to an agent pane, a task, a new task, or a new agent tab. */
  const handOff = useCallback(
    async (prompt: string, target: HandOffTarget): Promise<boolean> => {
      switch (target.kind) {
        case 'pane': {
          const ok = await api.sessions.send(target.paneId, prompt)
          if (ok) revealPane(target.paneId)
          return ok
        }
        case 'task':
          openInTask(target.path, undefined, prompt)
          return true
        case 'newTask':
          await openTaskDialog({ branch: target.branch, prompt, repo: target.repo })
          return true
        case 'newSession': {
          const c = configRef.current
          const agent = c && newSessionTarget(c.presets, null)
          if (!agent) return false
          setRestorable(null)
          dispatch({ type: 'newTab', pane: { ...makePane(agent.presetId, target.cwd), prompt } })
          return true
        }
      }
    },
    [api, revealPane, openInTask, openTaskDialog]
  )

  const prEnv = useMemo<PrPaneEnv>(() => ({ sessions, tasks, handOff }), [sessions, tasks, handOff])

  /** Sends a plan or terminal selection to an existing agent pane, a new split, or a new tab. */
  const handOffAgent = useCallback(
    async (prompt: string, target: AgentHandoffTarget): Promise<boolean> => {
      switch (target.kind) {
        case 'pane': {
          const ok = await api.sessions.send(target.paneId, prompt)
          if (ok) api.sessions.reveal(target.paneId)
          return ok
        }
        case 'split': {
          if (!terminals) {
            api.tasks.open({ path: target.cwd, presetId: target.presetId, prompt })
            return true
          }
          setRestorable(null)
          dispatch({
            type: 'split',
            paneId: target.sourcePaneId,
            direction: 'row',
            pane: { ...makePane(target.presetId, target.cwd), prompt },
            fallbackNewTab: true
          })
          return true
        }
        case 'newTab': {
          if (!terminals) {
            api.tasks.open({ path: target.cwd, presetId: target.presetId, prompt })
            return true
          }
          setRestorable(null)
          dispatch({
            type: 'newTab',
            pane: { ...makePane(target.presetId, target.cwd), prompt }
          })
          return true
        }
      }
    },
    [api, terminals]
  )

  const turnActions = useMemo<TurnActions>(
    () => ({
      onReview: (turn) =>
        openReview({
          review: {
            dir: turn.root,
            turn: turn.id,
            ...(turn.branch ? { branch: turn.branch } : {})
          },
          ...(turn.branch ? { title: turn.branch } : {}),
          where: 'row',
          // The Turns list follows the focused pane, so moving the focus would take it away.
          keepFocus: true
        }),
      onHandOff: handOffAgent
    }),
    [openReview, handOffAgent]
  )

  /** The turn a review pane on screen shows, which the Turns list marks. */
  const shownTurn = useMemo(() => {
    const tab = activeTab(layout)
    return (tab && allPanes(tab.root).find((p) => p.review?.turn)?.review?.turn) ?? null
  }, [layout])

  /** Picks a past conversation up again where it ran, or shows the pane it's open in. */
  const openConversation = useCallback(
    (hit: ConversationHit, where: 'tab' | 'row') => {
      const c = configRef.current
      setSearching(null)
      if (hit.paneId) {
        revealPane(hit.paneId)
        return
      }
      const preset = c && resumePreset(c.presets, hit.agent, c.launcher.presetId)
      if (!preset) return
      setRestorable(null)
      const pane: PaneNode = {
        ...makePane(preset.id, hit.cwd),
        resume: 'last',
        sessionId: hit.id
      }
      const tab = activeTab(layoutRef.current)
      if (where === 'row' && tab) {
        dispatch({ type: 'split', paneId: tab.activePaneId, direction: 'row', pane })
      } else dispatch({ type: 'newTab', pane })
    },
    [revealPane]
  )

  const agentHandoffEnv = useMemo<AgentHandoffEnv>(
    () => ({ presets: config?.presets ?? [], sessions, handOff: handOffAgent }),
    [config?.presets, sessions, handOffAgent]
  )

  /** Starts a comparison: its agents side by side in a new tab, each in its own worktree if asked. */
  const openCompare = useCallback(
    async ({ presetIds, cwd, prompt, name }: CompareChoice): Promise<string | null> => {
      let at = presetIds.map((presetId) => ({ presetId, path: cwd }))
      if (name !== null) {
        const r = await api.tasks.compare({ repo: cwd, name, presetIds })
        if (!r.ok) return r.error
        at = r.contenders
      }
      const panes = at.map((a) => ({ ...makePane(a.presetId, a.path), prompt }))
      const first = panes[0]
      if (!first) return 'There are no agents to compare'
      setCompareOpen(false)
      setRestorable(null)
      // The tab gets no name of its own: it would go in front of each agent's in Sessions.
      dispatch({ type: 'newTeamTab', root: buildTeamSplitTree(panes), activePaneId: first.id })
      return null
    },
    [api]
  )

  const closeCompare = useCallback(() => {
    setCompareOpen(false)
    requestAnimationFrame(focusWorkspace)
  }, [focusWorkspace])
  useEffect(
    () =>
      api.tasks.onOpen((req) =>
        openInTask(req.path, req.presetId, req.prompt, req.background, req.resume)
      ),
    [api, openInTask]
  )
  // Main is removing the task these panes are in.
  useEffect(
    () =>
      api.sessions.onCloseRequest((ids) => {
        for (const paneId of ids) {
          dispatch({ type: 'closePane', paneId, shown: tabIds(shownRef.current) })
        }
      }),
    [api]
  )

  /** Where the picker was asked to put a new pane: a new tab, or split beside a pane. */
  const placePicked = useCallback((picked: PickerState, pane: PaneNode) => {
    setRestorable(null)
    if (picked.mode === 'tab') dispatch({ type: 'newTab', pane })
    else if (picked.paneId)
      dispatch({ type: 'split', paneId: picked.paneId, direction: picked.mode, pane })
    setPicker(null)
  }, [])

  const restore = useCallback(
    (resume: boolean) => {
      // Background runs started from the start screen carry on beside the restored tabs.
      if (restorable) dispatch({ type: 'restore', layout: restorable, resume })
      setRestorable(null)
    },
    [restorable]
  )

  /** Start a quick command: out of sight in the background, or in a new tab. */
  const runQuick = useCallback(
    (cmd: QuickCommand, prompt: string, input: string) => {
      setQuickOpen(false)
      setQuickInitial(null)
      requestAnimationFrame(focusWorkspace)
      const preset = configRef.current?.presets.find((p) => p.id === cmd.preset)
      if (!preset) return
      const pane: PaneNode = {
        ...makePane(preset.id, cmd.cwd ?? preset.cwd),
        prompt,
        quick: cmd.id
      }
      const value = cleanInput(input)
      if (cmd.background) {
        dispatch({
          type: 'newRun',
          pane,
          run: { label: cmd.label, ...(value ? { input: value } : {}) }
        })
        return
      }
      setRestorable(null)
      dispatch({ type: 'newTab', pane })
    },
    [focusWorkspace]
  )

  const closeQuick = useCallback(() => {
    setQuickOpen(false)
    setQuickInitial(null)
    requestAnimationFrame(focusWorkspace)
  }, [focusWorkspace])

  const closePalette = useCallback(() => {
    setPaletteOpen(false)
    requestAnimationFrame(focusWorkspace)
  }, [focusWorkspace])

  const runPaletteEffect = useCallback(
    (effect: PaletteEffect) => {
      setPaletteOpen(false)
      switch (effect.type) {
        case 'session':
          revealPane(effect.paneId)
          return
        case 'task': {
          const open = sessionToShow(
            sessionsByTask([effect.task], sessionsRef.current).get(effect.task.path) ?? []
          )
          if (open) revealPane(open.id)
          else openInTask(effect.task.path)
          return
        }
        case 'runItem': {
          const { run, item } = effect
          const s = item.state
          const open = sessionToShow(sessionsIn(item, sessionsRef.current))
          if (open) revealPane(open.id)
          else if (s.pr && s.path && (s.phase === 'review' || s.phase === 'done')) {
            const pr = prRefFromUrl(s.pr.url)
            if (pr) openPr({ pr, cwd: s.path, title: s.pr.title, where: 'tab' })
            else api.prs.open(s.pr.url)
          } else if (s.path && !item.external) {
            openInTask(s.path, item.presetId ?? run.presetId)
          } else if (
            !item.external &&
            !run.cancelled &&
            (s.phase === 'waiting' || s.phase === 'ready')
          ) {
            void api.runs.act(run.id, 'startNow', item.id)
            requestAnimationFrame(focusWorkspace)
          } else if (item.url) {
            api.web.openExternal(item.url)
            requestAnimationFrame(focusWorkspace)
          } else {
            requestAnimationFrame(focusWorkspace)
          }
          return
        }
        case 'runToggle':
          void api.runs.act(effect.runId, effect.action)
          requestAnimationFrame(focusWorkspace)
          return
        case 'teamBoard':
          openTeamBoard({ teamId: effect.team.id, title: effect.team.title, where: 'tab' })
          return
        case 'quickCommand': {
          if (effect.command.input) {
            setQuickInitial(effect.command)
            setQuickOpen(true)
            return
          }
          const prompt = quickPrompt(effect.command, '')
          if (prompt !== null) runQuick(effect.command, prompt, '')
          else requestAnimationFrame(focusWorkspace)
          return
        }
        case 'slashCommand': {
          const hasAgent =
            focused?.agent !== undefined && focused.agent !== null && focused.status !== 'exited'
          runPrompt(`/${effect.command.name}`, hasAgent ? 'here' : 'new')
          return
        }
        case 'action':
          runAction(effect.action)
          return
        case 'compareAgents':
          setPicker(null)
          setCompareOpen(true)
          return
        case 'cleanUpMerged':
          void api.tasks.cleanUp()
          requestAnimationFrame(focusWorkspace)
          return
        case 'windows':
          api.window.setCount(effect.count)
          requestAnimationFrame(focusWorkspace)
          return
        case 'layout':
          runAppearance({ type: 'layout', id: effect.layoutId })
          return
        case 'resetLayout':
          runAppearance({ type: 'resetLayout' })
          return
        case 'theme':
          runAppearance({ type: 'theme', id: effect.themeId })
          requestAnimationFrame(focusWorkspace)
          return
      }
    },
    [
      api,
      focused,
      focusWorkspace,
      openInTask,
      openPr,
      openTeamBoard,
      revealPane,
      runAction,
      runAppearance,
      runPrompt,
      runQuick
    ]
  )

  const answerPrompt = useCallback(
    (prompt: SecretPrompt, value: string | null) => {
      api.widgets.answerSecret(prompt.promptId, value)
      setPrompts((ps) => ps.filter((p) => p.promptId !== prompt.promptId))
      requestAnimationFrame(focusWorkspace)
    },
    [api, focusWorkspace]
  )

  const setContentHeight = useCallback((id: string, height: number) => {
    setContentHeights((h) => (h[id] === height ? h : { ...h, [id]: height }))
  }, [])

  const reloadWidget = useCallback((id: string) => {
    setReloads((r) => ({ ...r, [id]: (r[id] ?? 0) + 1 }))
  }, [])

  const reloadWidgets = useCallback(() => {
    void api.widgets.reload().then(setWidgets)
  }, [api])

  const handleTerminalTitle = useCallback((paneId: string, title: string | null) => {
    setTerminalTitles((prev) => {
      const cur = prev.get(paneId) ?? null
      if (cur === title) return prev
      const next = new Map(prev)
      if (title === null) next.delete(paneId)
      else next.set(paneId, title)
      return next
    })
  }, [])

  // The theme and the config arrive together before anything shows; after
  // that neither goes back to null, so the terminals are never unmounted.
  if (!config || !terminalTheme || !tree || !view || !windowInfo || !resolved) {
    return <div className="app" />
  }

  // The toolbar names this window's own pane; a window of panels names the
  // one the user works in.
  const ownTab = activeTab(layout)
  const toolbarPane = terminals
    ? (sessions.find((s) => s.id === ownTab?.activePaneId) ?? null)
    : focused

  const renderPanel = (p: FramePanel, place: PanelPlace): React.ReactNode => {
    switch (p.panel) {
      case 'tabbar':
        return (
          <TabBar
            layout={layout}
            shown={shown}
            folders={folders}
            hiddenDirs={view.hiddenDirs}
            projectsDir={projectsDir}
            homeDir={homeDir}
            repoOf={repoOf}
            presets={config.presets}
            statuses={statuses}
            terminalTitles={terminalTitles}
            kids={
              kids
                ? {
                    label: `${config.kids.name || 'Kids'} · work`,
                    status: kidsStatus,
                    exitWord: config.kids.exitWord
                  }
                : null
            }
            dispatch={dispatch}
            onNewTab={() => void openPicker('tab')}
            onCloseTab={(tabId) => dispatch({ type: 'closeTab', tabId, shown: tabIds(shown) })}
            onHiddenDirs={setHiddenDirs}
            onDone={() => requestAnimationFrame(focusWorkspace)}
          />
        )
      case 'sessions':
        return (
          <SessionList
            sessions={sessions}
            tasks={tasks}
            collapsed={place.collapsed}
            onToggle={place.canCollapse ? place.toggleCollapsed : undefined}
            onSelect={revealPane}
            onCompact={(paneId) => sendPrompt(paneId, '/compact')}
            onFreshPane={(s) => openInTask(s.cwd, s.presetId)}
            onFollowUp={openFollowUp}
            onOpenPort={openPort}
            onDismiss={
              terminals
                ? (paneId) => {
                    if (layoutRef.current.tabs.some((t) => findPane(t.root, paneId)))
                      dispatch({ type: 'closePane', paneId, shown: tabIds(shownRef.current) })
                  }
                : undefined
            }
            onApprove={(paneId) => api.pty.write(paneId, '\r')}
            onDeny={(paneId) => api.pty.write(paneId, '\x1b')}
            onReply={(paneId, text) => {
              const session = sessionsRef.current.find((s) => s.id === paneId)
              if (session?.agent) void api.sessions.send(paneId, text)
              else api.pty.write(paneId, `${text}\r`)
            }}
            onDone={() => requestAnimationFrame(focusWorkspace)}
            onHidePanels={() => runAppearance({ type: 'togglePanels' })}
          />
        )
      case 'activity':
        return focused ? (
          <ActivityPanel
            session={focused}
            settings={{ tab: p.tab ?? 'log', collapsed: place.collapsed }}
            canCollapse={place.canCollapse}
            onChange={(next) => {
              setTree(
                updateNode(tree, p.id, (n) => {
                  if (n.type !== 'panel') return n
                  const updated: FramePanel = { ...n, tab: next.tab }
                  if (next.collapsed) updated.collapsed = true
                  else delete updated.collapsed
                  return updated
                })
              )
            }}
            visible={windowVisible && place.visible}
            onSavePrompt={savePrompt}
            onRunCommand={runCommand}
            onShowPlan={(file) => {
              showPlan(focused, file)
            }}
            fileActions={config.itemActions.file}
            onReview={(dir, focusFile) =>
              openReview({ review: { dir }, ...(focusFile ? { focusFile } : {}), where: 'row' })
            }
            onPrompt={runItemPrompt}
            turns={turns}
            turnsEnabled={config.turns}
            turnActions={turnActions}
            shownTurn={shownTurn}
            presets={config.presets}
            sessions={sessions}
            canSplit={terminals && layout.tabs.some((t) => findPane(t.root, focused.id) !== null)}
          />
        ) : null
      case 'prs':
        return (
          <PrPanel
            session={prsSession}
            visible={windowVisible && place.visible}
            actions={config.itemActions.pr}
            onPrompt={runItemPrompt}
            onOpen={(pr, title, where) => {
              if (prsSession) openPr({ pr, cwd: prsSession.cwd, title, where })
            }}
          />
        )
      case 'tasks':
        return (
          <TasksPanel
            tasks={tasks}
            sessions={sessions}
            presets={config.presets}
            actions={config.itemActions.task}
            visible={windowVisible && place.visible}
            onNew={() => runAction('newTask')}
            onOpen={(task, presetId) => openInTask(task.path, presetId)}
            onReveal={revealPane}
            onReview={(task, where) =>
              openReview({
                review: { dir: task.path, ...(task.branch ? { branch: task.branch } : {}) },
                ...(task.branch ? { title: task.branch } : {}),
                where
              })
            }
            onOpenPort={openPort}
            onPrompt={runItemPrompt}
          />
        )
      case 'runs':
        return (
          <RunsPanel
            runs={runs}
            sessions={sessions}
            presets={config.presets}
            actions={config.itemActions.runItem}
            onReveal={revealPane}
            onOpen={(path, presetId, resume) =>
              openInTask(path, presetId, undefined, false, resume)
            }
            onOpenPr={(url, cwd, title) => {
              const pr = prRefFromUrl(url)
              if (pr) openPr({ pr, cwd, title, where: 'tab' })
              else api.prs.open(url)
            }}
            onPrompt={runItemPrompt}
          />
        )
      case 'teams':
        return (
          <TeamsPanel
            teams={teams}
            onNew={() => runAction('newTeam')}
            onNewFrom={newTeamFrom}
            onReveal={revealPane}
            onOpenBoard={(team, where) =>
              openTeamBoard({ teamId: team.id, title: team.title, where })
            }
            onReopenMember={reopenTeamMember}
          />
        )
      case 'commands':
        return (
          <CommandsPanel
            session={focused}
            visible={windowVisible && place.visible}
            revision={commandsRevision}
            onRun={runPrompt}
            onSave={savePrompt}
          />
        )
      case 'clock':
        return <Clock panel={p} visible={windowVisible && place.visible} />
      case 'image':
        return (
          <ImagePanel
            panel={p}
            themeId={resolved.id}
            revision={imagesRevision}
            sessions={sessions}
            visible={windowVisible && place.visible}
            onFocusSession={place.onFocusSession}
            onNextAttention={place.onNextAttention}
          />
        )
      case 'monitor':
        return <Monitor />
      default:
        return null
    }
  }

  // Widgets in a fixed order: React moves reordered siblings in the DOM, and
  // a moved iframe reloads.
  const floatingWidgets = [...widgetMap.values()]
    .filter((w) => w.manifest)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  return (
    <div className={`app${fullScreen ? ' fullscreen' : ''}`}>
      {/* Kids mode draws over the terminals; the rest stays on screen but can't be used. */}
      <div className="app-main" inert={kids}>
        <div className="app-chrome" inert={settingsOpen}>
          <div className="frame-root">
            <FrameView
              tree={tree}
              state={frameState}
              visible={visible}
              edges={frameEdges}
              widgets={widgetMap}
              sizing={{
                contentWidgets: new Set(
                  widgets.filter((w) => w.manifest?.sizing === 'content').map((w) => w.id)
                ),
                state: frameState
              }}
              contentHeights={contentHeights}
              onChange={setTree}
              onReloadWidget={reloadWidget}
              onReloadWidgets={reloadWidgets}
              onFocusSession={revealPane}
              onNextAttention={() => runAction('nextAttention')}
              renderPanel={renderPanel}
            />
            {/* Not positioned: the items' containing block must be .frame-root,
              the ancestor of the placeholders they anchor to. */}
            <div className="frame-floating">
              {/* Kept while a window of panels has tabs from before, so they live on. */}
              {(terminals || layout.tabs.length > 0) && (
                <div
                  className="floating-item"
                  style={{
                    ['--anchor' as string]: slotName('workspace'),
                    display: workspaceShown ? undefined : 'none'
                  }}
                >
                  {/* Background runs keep the workspace mounted under the start screen. */}
                  {layout.tabs.length > 0 && (
                    <div style={{ display: onScreen ? 'contents' : 'none' }}>
                      <PrPaneContext.Provider value={prEnv}>
                        <AgentHandoffContext.Provider value={agentHandoffEnv}>
                          <Workspace
                            layout={layout}
                            presets={config.presets}
                            settings={config.terminal}
                            theme={terminalTheme}
                            labels={labels}
                            reviewFocusFiles={reviewFocusFiles}
                            turns={turns}
                            teams={teams}
                            onRevealPane={revealPane}
                            onReopenTeamMember={reopenTeamMember}
                            onTerminalTitle={handleTerminalTitle}
                            onSplitPane={(paneId, dir) => void openPicker(dir, paneId)}
                            dispatch={dispatch}
                          />
                        </AgentHandoffContext.Provider>
                      </PrPaneContext.Provider>
                    </div>
                  )}
                  {!onScreen && (
                    <Launcher
                      presets={config.presets}
                      initialPresetId={config.launcher.presetId}
                      projectsDir={config.projectsDir}
                      restoreTabs={restorable ? foregroundTabs(restorable.tabs).length : 0}
                      canResume={
                        restorable !== null &&
                        foregroundTabs(restorable.tabs).some((t) =>
                          allPanes(t.root).some(
                            (p) =>
                              isTerminalPane(p) &&
                              presetAgent(
                                config.presets.find((x) => x.id === p.presetId)?.command
                              ) !== null
                          )
                        )
                      }
                      inputRef={launcherInput}
                      onLaunch={launch}
                      onRestore={restore}
                      onSearch={() => void openSearch()}
                    />
                  )}
                </div>
              )}
              {floatingWidgets.map((w) =>
                w.manifest ? (
                  <div
                    key={w.id}
                    className="floating-item"
                    style={{
                      ['--anchor' as string]: slotName(`w-${w.id}`),
                      display: shownWidgets.has(w.id) ? undefined : 'none'
                    }}
                  >
                    <WidgetFrame
                      key={`${String(w.revision)}:${String(reloads[w.id] ?? 0)}`}
                      id={w.id}
                      manifest={w.manifest}
                      visible={windowVisible && shownWidgets.has(w.id)}
                      onSize={(h) => setContentHeight(w.id, h)}
                      onReload={() => reloadWidget(w.id)}
                    />
                  </div>
                ) : null
              )}
            </div>
          </div>
          <Toolbar
            focused={toolbarPane}
            sessions={sessions}
            keybindings={config.keybindings}
            layouts={layoutChoices(config.appearance)}
            layout={view.layout}
            panelsHidden={view.panelsHidden}
            active={windowVisible}
            onAction={runAction}
            onLayout={(id) => runAppearance({ type: 'layout', id })}
            windows={windowInfo.count}
            displays={windowInfo.displays}
            onWindows={(n) => api.window.setCount(n)}
            onShowPlan={() => {
              if (toolbarPane) showPlan(toolbarPane, null)
            }}
            onCompact={(paneId) => sendPrompt(paneId, '/compact')}
            onFreshPane={(s) => openInTask(s.cwd, s.presetId)}
            onFollowUp={openFollowUp}
            onCompare={
              terminals
                ? () => {
                    setPicker(null)
                    setCompareOpen(true)
                  }
                : undefined
            }
            onOpenPort={openPort}
            waitingCount={sessions.filter((s) => s.status === 'needs-input').length}
          />
        </div>
        {picker && (
          <Picker
            title={PICKER_TITLES[picker.mode]}
            presets={config.presets}
            initialPresetId={picker.presetId}
            currentDir={picker.currentDir}
            onCancel={closePicker}
            onSubmit={(presetId, cwd) => placePicked(picker, makePane(presetId, cwd))}
            onOpenPage={(url) => placePicked(picker, makeWebPane(url, picker.currentDir ?? '~'))}
            onTask={
              picker.mode === 'tab'
                ? (presetId, dir) => void openTaskDialog({ repo: dir, presetId })
                : undefined
            }
          />
        )}
        {quickOpen && (
          <QuickCommandDialog
            commands={config.quickCommands}
            presets={config.presets}
            initialCommand={quickInitial}
            onRun={runQuick}
            onCancel={closeQuick}
          />
        )}
        {paletteOpen && (
          <CommandPalette
            focusedPaneId={focused?.id ?? null}
            sessions={sessions}
            tasks={tasks}
            runs={runs}
            teams={teams}
            quickCommands={config.quickCommands}
            presets={config.presets}
            themes={themes ?? []}
            currentTheme={config.appearance.theme}
            layouts={layoutChoices(config.appearance)}
            currentLayout={view.layout}
            canResetLayout={Boolean(
              builtInLayout(view.layout) && config.appearance.layouts[view.layout]
            )}
            panelsHidden={view.panelsHidden}
            windowCount={windowInfo.count}
            displays={windowInfo.displays}
            keybindings={config.keybindings}
            hasFocusedPane={toolbarPane !== null || (terminals && ownTab !== null)}
            canCompare={terminals}
            onSelect={runPaletteEffect}
            onCancel={closePalette}
          />
        )}
        {openingUrl && (
          <OpenUrlDialog
            canSplit={onScreen}
            onOpen={openUrl}
            onCancel={() => {
              setOpeningUrl(false)
              requestAnimationFrame(focusWorkspace)
            }}
          />
        )}
        {prompt && (
          <SecretPromptDialog
            key={prompt.promptId}
            prompt={prompt}
            onAnswer={(value) => answerPrompt(prompt, value)}
          />
        )}
        {compareOpen && (
          <CompareAgentsDialog
            presets={config.presets}
            focusedPresetId={toolbarPane?.presetId ?? null}
            initialDir={toolbarPane?.cwd ?? config.projectsDir}
            onCompare={openCompare}
            onCancel={closeCompare}
          />
        )}
        {followUp && (
          <FollowUpDialog
            sessions={sessions}
            paneId={followUp.paneId}
            onClose={() => {
              setFollowUp(null)
              requestAnimationFrame(focusWorkspace)
            }}
          />
        )}
        {searching && (
          <ConversationDialog
            here={searching.here}
            presets={config.presets}
            canSplit={onScreen}
            onOpen={openConversation}
            onCancel={() => {
              setSearching(null)
              requestAnimationFrame(focusWorkspace)
            }}
          />
        )}
        {teamDialogOpen && (
          <TeamDialog
            presets={config.presets}
            initialDir={toolbarPane?.cwd ?? config.projectsDir}
            source={teamSource}
            draft={teamDraft}
            templates={config.teamTemplates}
            onDraft={setTeamDraft}
            onCreated={handleTeamCreated}
            onCancel={() => {
              setTeamDialogOpen(false)
              requestAnimationFrame(focusWorkspace)
            }}
          />
        )}
        {planShown && (
          <PlanDialog
            paneId={planShown.paneId}
            chosen={planShown.key}
            label={planShown.label}
            presets={config.presets}
            sessions={sessions}
            canSplit={
              terminals && layout.tabs.some((t) => findPane(t.root, planShown.paneId) !== null)
            }
            onHandOff={handOffAgent}
            onChoose={(key) => {
              setPlanShown({ ...planShown, key })
            }}
            onClose={closePlan}
          />
        )}
        {taskDialog && (
          <TaskDialog
            key={taskDialog.key}
            presets={config.presets}
            initialPresetId={config.launcher.presetId}
            draft={taskDialog.draft}
            repo={taskDialog.repo}
            taskSettings={config.tasks}
            onCreated={taskCreated}
            onCancel={() => {
              setTaskDialog(null)
              requestAnimationFrame(focusWorkspace)
            }}
          />
        )}
        {settingsOpen && (
          <SettingsDialog
            config={config}
            onReloadWidgets={reloadWidgets}
            onReloadWidget={reloadWidget}
            onClose={() => {
              setSettingsOpen(false)
              requestAnimationFrame(focusWorkspace)
            }}
          />
        )}
        {runDrafts[0] && !kids && (
          <RunDialog
            key={runDrafts[0].draft.id}
            draft={runDrafts[0].draft}
            presets={config.presets}
            initialPresetId={config.launcher.presetId}
            repo={runDrafts[0].repo}
            onDone={() => {
              setRunDrafts((list) => list.slice(1))
              requestAnimationFrame(focusWorkspace)
            }}
          />
        )}
        {saving && (
          <SaveCommandDialog
            prompt={saving.prompt}
            paneId={saving.paneId}
            onClose={(saved) => {
              setSaving(null)
              if (saved) setCommandsRevision((r) => r + 1)
              requestAnimationFrame(focusWorkspace)
            }}
          />
        )}
      </div>
      {kids && theme && (
        <KidsMode
          settings={config.kids}
          terminal={config.terminal}
          theme={theme}
          xtermTheme={terminalTheme}
          onStatus={setKidsStatus}
          onExit={() => api.kids.set(false)}
        />
      )}
    </div>
  )
}
