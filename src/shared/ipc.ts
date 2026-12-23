// IPC channel names and payload types shared by main, preload, and renderer.
import type { ActivityUpdate, GitStatus, PaneActivity } from './activity'
import type { CommandList, CommandScope, SaveCommand, SaveResult } from './commands'
import type { CompareRequest, CompareResult } from './compare'
import type {
  Action,
  AppearanceSettings,
  BackgroundRun,
  CockpitConfig,
  LauncherSettings,
  Layout,
  RecentPage,
  SettingsPatch,
  SshHostEntry,
  WindowView
} from './config'
import type { ConversationPart, ConversationQuery, ConversationUpdate } from './conversations'
import type { FollowUpAction, FollowUpQueue, FollowUpResult, FollowUpSummary } from './followUps'
import type { LocalServer } from './ports'
import type { PrAct, PrActResult, PrDetailResult, PrList, PrLogResult, PrRef } from './prs'
import type { ReviewDiffResult, ReviewRef } from './review'
import type { RunAction, RunDraft, RunStartRequest, RunView } from './runs'
import type {
  CleanupApplyResult,
  CleanupCandidate,
  CleanupSelection,
  NewTask,
  NewTaskResult,
  RepoSetupSuggestion,
  TaskDraft,
  TaskInfo
} from './tasks'
import type {
  PaneTeamInfo,
  RoundMove,
  TeamAction,
  TeamAnswerRequest,
  TeamBoardPaneRequest,
  TeamCreateRequest,
  TeamCreateResult,
  TeamDeliveryMode,
  TeamLaunchPane,
  TeamPostRequest,
  TeamPostResult,
  TeamRef,
  TeamReopenResult,
  TeamResult,
  TeamView
} from './teams'
import type { ThemeDefinition } from './theme'
import type { RestoreResult, TurnInfo } from './turns'
import type {
  PaneLabel,
  SecretPrompt,
  SessionInfo,
  WidgetCallResult,
  WidgetEventTopic,
  WidgetInfo,
  WidgetMethod
} from './widgets'

export const IPC = {
  ptyCreate: 'pty:create',
  ptyWrite: 'pty:write',
  ptyResize: 'pty:resize',
  ptyKill: 'pty:kill',
  ptyCwd: 'pty:cwd',
  ptyData: 'pty:data',
  ptyExit: 'pty:exit',
  ptyAck: 'pty:ack',
  clipboardRead: 'clipboard:read',
  clipboardWrite: 'clipboard:write',
  configGet: 'config:get',
  configSave: 'config:save',
  configChanged: 'config:changed',
  layoutSave: 'layout:save',
  launcherSave: 'launcher:save',
  appearanceSave: 'appearance:save',
  appearanceCommand: 'appearance:command',
  appearanceChanged: 'appearance:changed',
  windowInfo: 'window:info',
  windowSave: 'window:save',
  windowChanged: 'window:changed',
  windowCount: 'window:count',
  windowForward: 'window:forward',
  appAction: 'app:action',
  themesList: 'themes:list',
  themesChanged: 'themes:changed',
  imagesChanged: 'images:changed',
  systemWatch: 'system:watch',
  systemSample: 'system:sample',
  dirsList: 'dirs:list',
  sshList: 'ssh:list',
  widgetsList: 'widgets:list',
  widgetsReload: 'widgets:reload',
  widgetsOpenDir: 'widgets:open-dir',
  widgetsChanged: 'widgets:changed',
  widgetCall: 'widget:call',
  widgetEvent: 'widget:event',
  secretPrompt: 'secret:prompt',
  secretAnswer: 'secret:answer',
  secretDone: 'secret:done',
  widgetStarted: 'widget:started',
  widgetLabelOpen: 'widget:label-open',
  sessionsList: 'sessions:list',
  sessionsChanged: 'sessions:changed',
  paneFocus: 'pane:focus',
  sessionsReveal: 'sessions:reveal',
  activityGet: 'activity:get',
  activityUpdate: 'activity:update',
  activityGit: 'activity:git',
  sessionsSend: 'sessions:send',
  sessionsOpen: 'sessions:open',
  prsList: 'prs:list',
  prsView: 'prs:view',
  prsAct: 'prs:act',
  prsLog: 'prs:log',
  prsPane: 'prs:pane',
  reviewDiff: 'review:diff',
  reviewPane: 'review:pane',
  turnsList: 'turns:list',
  turnsChanged: 'turns:changed',
  turnsRestore: 'turns:restore',
  turnsReview: 'turns:review',
  followUpsGet: 'follow-ups:get',
  followUpsChanged: 'follow-ups:changed',
  followUpsAdd: 'follow-ups:add',
  followUpsAct: 'follow-ups:act',
  conversationsSearch: 'conversations:search',
  conversationsFound: 'conversations:found',
  conversationsPart: 'conversations:part',
  conversationsRelease: 'conversations:release',
  tasksList: 'tasks:list',
  tasksChanged: 'tasks:changed',
  tasksRefresh: 'tasks:refresh',
  tasksCreate: 'tasks:create',
  tasksRemove: 'tasks:remove',
  tasksCleanUp: 'tasks:cleanup',
  tasksListCleanup: 'tasks:list-cleanup',
  tasksApplyCleanup: 'tasks:apply-cleanup',
  tasksOpen: 'tasks:open',
  tasksDraft: 'tasks:draft',
  tasksDetectSetup: 'tasks:detect-setup',
  tasksCompare: 'tasks:compare',
  tasksKeep: 'tasks:keep',
  runsList: 'runs:list',
  runsChanged: 'runs:changed',
  runsDraft: 'runs:draft',
  runsStart: 'runs:start',
  runsDiscard: 'runs:discard',
  runsAct: 'runs:act',
  teamsList: 'teams:list',
  teamsChanged: 'teams:changed',
  teamsCreate: 'teams:create',
  teamsPost: 'teams:post',
  teamsSetLeader: 'teams:set-leader',
  teamsSetDelivery: 'teams:set-delivery',
  teamsNudge: 'teams:nudge',
  teamsAct: 'teams:act',
  teamsAnswer: 'teams:answer',
  teamsRound: 'teams:round',
  teamsReopen: 'teams:reopen',
  teamsOpenBoard: 'teams:open-board',
  teamsOpenMember: 'teams:open-member',
  panesClose: 'panes:close',
  commandsList: 'commands:list',
  commandsSave: 'commands:save',
  commandsDelete: 'commands:delete',
  menuPopup: 'menu:popup',
  openGitHub: 'open:github',
  openWeb: 'open:web',
  webRecent: 'web:recent',
  webOpenPane: 'web:open-pane',
  filesExisting: 'files:existing',
  filesOpen: 'files:open',
  editorFile: 'editor:file',
  editorProject: 'editor:project',
  appKey: 'app:key',
  kidsGet: 'kids:get',
  kidsSet: 'kids:set',
  kidsChanged: 'kids:changed',
  kidsCharacters: 'kids:characters'
} as const

/**
 * A session as the chrome sees it. Widgets get SessionInfo without
 * `message`, which can quote a command waiting for approval, and without
 * `labels`.
 */
export interface PaneSession extends SessionInfo {
  /** The user's name for the pane's tab, when renamed. */
  tabName?: string | null
  /** What the agent is waiting for, while status is needs-input. */
  message: string | null
  /** What widgets show in a strip above the pane, ordered by widget id. */
  labels: PaneLabel[]
  /** Set while the pane's tab is a quick command running out of sight. */
  background: BackgroundRun | null
  /** Cumulative ms spent in working status before any current working stretch. */
  activeMs: number
  /** Cumulative tool calls started in this session (Claude Code hooks). */
  toolCalls: number
  /** The model that last answered, which sets the context window (Claude Code only). */
  model: string | null
  /** Local dev-server URLs detected in the pane's output. */
  ports: LocalServer[]
  /** Team membership metadata when this pane belongs to a cross-harness team. */
  team?: PaneTeamInfo | null
  /** Prompts waiting for the agent's turn to finish, or null with none. */
  followUps?: FollowUpSummary | null
}

export interface PtyCreateOptions {
  id: string
  cols: number
  rows: number
  /** Which preset to run. The main process looks up its command. */
  presetId: string
  /** Working directory; falls back to the preset's, then home. */
  cwd?: string
  /** Fail instead of falling back when `cwd` isn't a directory. */
  strictCwd?: boolean
  /**
   * Resume a past session instead of starting fresh: `true` opens the agent's
   * session picker; `'last'` resumes `sessionId` or the directory's latest.
   */
  resume?: boolean | 'last'
  /** Specific agent session to resume, used with `resume: 'last'`. */
  sessionId?: string
  /** The agent's first prompt, for a new session. */
  prompt?: string
  /** The quick command the pane runs, by id; main passes on its model and effort. */
  quick?: string
  /** Team membership binding so main injects COCKPIT_TEAM_* env vars and tracks delivery. */
  team?: TeamRef
}

/** A widget asks for a new agent session that starts with a prompt. */
export interface OpenSessionRequest {
  prompt: string
}

/** A tab to open in a task's worktree, asked for by a window of panels or by a run. */
export interface TaskOpenRequest {
  /** The worktree, with ~ for home. */
  path: string
  /** The preset to run; the start screen's agent when missing. */
  presetId?: string
  /** The agent's first prompt. */
  prompt?: string
  /** Resume the agent's last session in the worktree instead of starting fresh. */
  resume?: boolean | 'last'
  /** Open the tab without switching to it, so a run doesn't pull the user away from their tab. */
  background?: boolean
}

export type RunResult = { ok: true } | { ok: false; error: string }

/** A pull request pane to open, asked for by a window of panels. */
export interface PrPaneRequest {
  pr: PrRef
  /** The checkout it was opened from, with ~ for home. */
  cwd: string
  title?: string
  /** A new tab, or split beside the focused pane. */
  where: 'tab' | 'row'
}

/** A diff review pane to open, asked for by a window of panels. */
export interface ReviewPaneRequest {
  review: ReviewRef
  title?: string
  /** Optional repo-relative file path to scroll to on open. */
  focusFile?: string
  /** A new tab, or split beside the focused pane. */
  where: 'tab' | 'row'
  /** Leave the focused pane as it is when the review shows beside it. */
  keepFocus?: boolean
}

/** A local dev-server web pane to open beside a terminal pane. */
export interface WebPaneRequest {
  paneId: string
  url: string
}

/** Asks a terminal window to open a reopened team member pane. */
export interface TeamOpenMemberRequest {
  teamId: string
  teamTitle: string
  launch: TeamLaunchPane
}

/** A native context menu. The chosen item's id comes back, or null. */
export type MenuItem =
  | { id: string; label: string; enabled?: boolean; checked?: boolean }
  | { type: 'separator' }
  | { label: string; submenu: MenuItem[] }

export interface PtyCreated {
  pid: number
  /** The directory it actually started in, with ~ for home. */
  cwd: string
}

export interface PtyExitInfo {
  exitCode: number
  signal?: number
}

/**
 * A terminal acknowledges output in steps of this many characters once it
 * has parsed it, so main can pause a PTY whose terminal is falling behind.
 */
export const PTY_ACK_CHARS = 5000

export interface DirEntry {
  /** Path with ~ for home. */
  path: string
  name: string
  mtimeMs: number
  /**
   * When a Cockpit pane, Claude Code, or Codex last ran here (ms since the
   * epoch), or 0 if never.
   */
  usedMs: number
  /** The preset that ran then, if one matches. */
  usedPresetId: string | null
}

export interface DirListing {
  /** Recent dirs and the projects dir's subdirectories, most recently used first. */
  dirs: DirEntry[]
}

/** A key press forwarded from the main process (matches KeyboardEvent's fields). */
export interface AppKey {
  code: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}

/** A picture from ~/.cockpit/kids/, for kids mode. */
export interface KidsCharacter {
  /** From the file name: "Peppa Pig.png" is "Peppa Pig". */
  name: string
  /** The letter key that shows it (the name's first letter), or null. */
  letter: string | null
  /** A data: URL. */
  src: string
}

/** What a window's chrome needs to know about itself and the other windows. */
export interface WindowInfo {
  /** Its WindowState id in config.json. */
  id: string
  /** The widgets this window shows; each runs in one window only (see widgetHomes). */
  widgets: string[]
  /** How many windows are open, and how many displays there are to put them on. */
  count: number
  displays: number
  /** Whether this window is in macOS full screen or kiosk mode (traffic lights hidden). */
  fullScreen: boolean
  /** The user's home directory, for normalizing `~` against absolute paths. */
  homeDir: string
}

/** A View menu choice, carried out by the chrome, which owns the appearance. */
export type AppearanceCommand =
  | { type: 'theme'; id: string }
  | { type: 'layout'; id: string }
  | { type: 'resetLayout' }
  | { type: 'togglePanels' }

/** A reading for the System panel. */
export interface SystemSample {
  /** Share of all cores' time spent busy since the last reading, 0 to 1. */
  cpu: number
  cores: number
  /** 1, 5, and 15 minute load averages. */
  load: [number, number, number]
  /** Bytes, counted as Activity Monitor's "Memory Used". */
  memUsed: number
  memTotal: number
  /** Seconds since boot. */
  uptime: number
  /** Bytes on the volume holding the home folder, or null if it couldn't be read. */
  disk: { free: number; total: number } | null
}

export interface CockpitApi {
  pty: {
    create(opts: PtyCreateOptions): Promise<PtyCreated>
    write(id: string, data: string): void
    resize(id: string, cols: number, rows: number): void
    kill(id: string): void
    /** Current working directory of the pane's process, with ~ for home. */
    cwd(id: string): Promise<string | null>
    onData(id: string, cb: (data: string) => void): () => void
    onExit(id: string, cb: (info: PtyExitInfo) => void): () => void
    /** The terminal is done with `chars` more characters of output (see PTY_ACK_CHARS). */
    ack(id: string, chars: number): void
  }
  clipboard: {
    readText(): Promise<string>
    writeText(text: string): void
  }
  config: {
    get(): Promise<CockpitConfig>
    /** Validate and save editable settings sections, returning the saved config. */
    save(patch: SettingsPatch): Promise<CockpitConfig>
    onChange(cb: (config: CockpitConfig) => void): () => void
    saveLayout(layout: Layout): void
    saveLauncher(launcher: LauncherSettings): void
    saveAppearance(appearance: AppearanceSettings): void
    /** The View menu asks for a change. */
    onAppearanceCommand(cb: (command: AppearanceCommand) => void): () => void
    /** Another window changed the appearance every window shares. */
    onAppearanceChange(cb: (appearance: AppearanceSettings) => void): () => void
  }
  window: {
    info(): Promise<WindowInfo>
    /** Main has new widgets or a new window count for this window. */
    onChange(cb: (info: WindowInfo) => void): () => void
    /** This window's own layout and Cmd+B state. */
    save(view: WindowView): void
    /** Open or close windows until there are `count`, and put them on the displays. */
    setCount(count: number): void
    /** Run a pane action in the window with the terminals the user last worked in. */
    forward(action: Action): void
    /** Another window forwarded an action here. */
    onAction(cb: (action: Action) => void): () => void
  }
  themes: {
    /** Built-in themes, then the ones in ~/.cockpit/themes/. */
    list(): Promise<ThemeDefinition[]>
    onChange(cb: (themes: ThemeDefinition[]) => void): () => void
  }
  images: {
    /** Something in ~/.cockpit/images/ changed; the number goes up each time. */
    onChange(cb: (revision: number) => void): () => void
  }
  system: {
    /** Take readings while a System panel is visible. */
    watch(on: boolean): void
    onSample(cb: (sample: SystemSample) => void): () => void
  }
  dirs: {
    list(): Promise<DirListing>
  }
  ssh: {
    /** Concrete Host entries discovered from ~/.ssh/config (including Include files). */
    list(): Promise<SshHostEntry[]>
  }
  widgets: {
    list(): Promise<WidgetInfo[]>
    /** Force a rescan of the widgets folder and return the refreshed widget list. */
    reload(): Promise<WidgetInfo[]>
    /** Open the widgets folder (~/.cockpit/widgets or $COCKPIT_HOME/widgets) in Finder. */
    openDir(): Promise<void>
    onChange(cb: (widgets: WidgetInfo[]) => void): () => void
    /** Run a widget's API call. The caller must have identified the widget. */
    call(widgetId: string, method: WidgetMethod, params: unknown): Promise<WidgetCallResult>
    onEvent(cb: (widgetId: string, topic: WidgetEventTopic, data: unknown) => void): () => void
    onSecretPrompt(cb: (prompt: SecretPrompt) => void): () => void
    /** null when the user cancelled. */
    answerSecret(promptId: string, value: string | null): void
    /** A prompt was answered, maybe in another window. */
    onSecretDone(cb: (promptId: string) => void): () => void
    /** A widget's page has started (again); main drops what its last one left. */
    started(widgetId: string): void
    /** Opens the URL of a widget's label on a pane, if the widget may still open it. */
    openLabel(paneId: string, widgetId: string): void
  }
  sessions: {
    /** One entry per pane, with its status. */
    list(): Promise<PaneSession[]>
    onChange(cb: (sessions: PaneSession[]) => void): () => void
    /** The user clicked a notification about this pane, or another window asked. */
    onFocusRequest(cb: (paneId: string) => void): () => void
    /** Bring forward the window a pane is in, and focus the pane. */
    reveal(paneId: string): void
    /** Type a prompt into an agent pane and submit it. False if it isn't running one. */
    send(paneId: string, prompt: string): Promise<boolean>
    /** A widget asked for a new session. */
    onOpenRequest(cb: (req: OpenSessionRequest) => void): () => void
    /** Main closes these panes, in whichever window they're in: their task is being removed. */
    onCloseRequest(cb: (paneIds: string[]) => void): () => void
  }
  tasks: {
    /** The worktrees Cockpit made, newest first, as last read. */
    list(): Promise<TaskInfo[]>
    onChange(cb: (tasks: TaskInfo[]) => void): () => void
    /** Read the worktrees again, and the pull requests not read lately, or all of them with `force`. */
    refresh(force?: boolean): void
    /** Makes the worktree, or finds the one the branch has. */
    create(req: NewTask): Promise<NewTaskResult>
    /**
     * Removes a task's worktree, asking first when that would lose work or
     * close terminals. True once it's gone.
     */
    remove(path: string): Promise<boolean>
    /** Removes every task whose pull request merged with nothing newer, after asking. How many went. */
    cleanUp(): Promise<number>
    /** Scans known repositories for finished worktrees, prunable metadata, and merged local branches. */
    listCleanup(): Promise<CleanupCandidate[]>
    /** Safely removes user-selected cleanup candidates after re-verifying safety checks. */
    applyCleanup(selected: CleanupSelection[]): Promise<CleanupApplyResult>
    /** Opens a tab in a task in the window with terminals the user last worked in. */
    open(req: TaskOpenRequest): void
    /** Another window asked this one to open a tab in a task. */
    onOpen(cb: (req: TaskOpenRequest) => void): () => void
    /** A widget asked for the New task dialog, filled in. */
    onDraft(cb: (draft: TaskDraft) => void): () => void
    /** Inspect a repo for untracked .env* files and lockfiles to suggest worktree setup. */
    detectSetup(repo: string): Promise<RepoSetupSuggestion | null>
    /** Makes a task for each agent being compared, all or none. */
    compare(req: CompareRequest): Promise<CompareResult>
    /** Keeps this task of a comparison and discards the others, after asking. True once they're gone. */
    keep(path: string): Promise<boolean>
  }
  turns: {
    /** Every turn since Cockpit started, in any pane, oldest first. */
    list(): Promise<TurnInfo[]>
    /** A turn started, or something about it changed. */
    onChange(cb: (turn: TurnInfo) => void): () => void
    /** Puts the checkout's files back to how they were before a turn, after asking. */
    restore(id: string): Promise<RestoreResult>
    /** A prompt that asks another agent to review a turn's changes, or null when there are none. */
    reviewPrompt(id: string): Promise<string | null>
  }
  followUps: {
    get(paneId: string): Promise<FollowUpQueue>
    onChange(cb: (queue: FollowUpQueue) => void): () => void
    /** Queues a prompt for when the agent's turn finishes, or sends it now if it's at its prompt. */
    add(paneId: string, text: string): Promise<FollowUpResult>
    /** `id` names the prompt to remove or to send now. */
    act(paneId: string, action: FollowUpAction, id?: string): void
  }
  conversations: {
    /** Starts a search, in place of this window's last one. Results come through onFound. */
    search(searchId: number, query: ConversationQuery): void
    onFound(cb: (update: ConversationUpdate) => void): () => void
    /** The messages around one of a conversation's, for the preview. */
    part(key: string, index: number): Promise<ConversationPart | null>
    /** The dialog closed: stop searching, and let go of what was read. */
    release(): void
  }
  runs: {
    /** Every confirmed run, newest first, with its items' states. */
    list(): Promise<RunView[]>
    onChange(cb: (runs: RunView[]) => void): () => void
    /** A widget or cockpit-run submitted a run, for this window to ask about. */
    onDraft(cb: (draft: RunDraft) => void): () => void
    /** Starts a submitted run with what the user chose. */
    start(req: RunStartRequest): Promise<RunResult>
    /** The user closed the dialog without starting the run. */
    discard(id: string): void
    act(id: string, action: RunAction, itemId?: string): Promise<RunResult>
  }
  teams: {
    /** Every cross-harness team, newest first, with live roster status and board messages. */
    list(): Promise<TeamView[]>
    onChange(cb: (teams: TeamView[]) => void): () => void
    /** Creates a team, its shared board and instructions, and returns pane launch specs. */
    create(req: TeamCreateRequest): Promise<TeamCreateResult>
    /** Posts a user message or steering directive to a team's shared board. */
    post(req: TeamPostRequest): Promise<TeamPostResult>
    /** Delegates team leadership to another member. */
    setLeader(teamId: string, memberId: string): Promise<TeamResult>
    /** Updates automated PTY delivery mode for a team. */
    setDelivery(teamId: string, mode: TeamDeliveryMode): Promise<TeamResult>
    /** Immediately nudges an idle member to check unread board messages. */
    nudge(teamId: string, memberId: string): Promise<TeamResult>
    /** Pauses, resumes, completes, stops, or removes a team. */
    act(teamId: string, action: TeamAction, summary?: string): Promise<TeamResult>
    /** Answers the leader's question, which lets the team go on. */
    answer(req: TeamAnswerRequest): Promise<TeamResult>
    /** Starts another round, or shows a sealed one's answers without waiting for the rest. */
    round(teamId: string, move: RoundMove): Promise<TeamResult>
    /** Prepares a fresh pane launch to bring an offline member back into the team. */
    reopen(teamId: string, memberId: string): Promise<TeamReopenResult>
    /** Opens a team's shared message board pane in the terminal window. */
    openBoard(req: TeamBoardPaneRequest): void
    /** Another window asked this one to open a team board pane. */
    onOpenBoard(cb: (req: TeamBoardPaneRequest) => void): () => void
    /** Opens a reopened team member pane in the terminal window. */
    openMember(req: TeamOpenMemberRequest): void
    /** Another window asked this one to open a reopened team member pane. */
    onOpenMember(cb: (req: TeamOpenMemberRequest) => void): () => void
  }
  prs: {
    /** Open pull requests for the pane's repository, through gh. */
    list(paneId: string): Promise<PrList>
    /** Opens a https://github.com/ URL in the browser. */
    open(url: string): void
    /** A pull request with its comments, reviews, threads, and checks. */
    view(pr: PrRef): Promise<PrDetailResult>
    /** Comments, replies, resolves, reviews, closes, or merges. Main asks first before closing or merging. */
    act(pr: PrRef, act: PrAct): Promise<PrActResult>
    /** The end of a failed GitHub Actions job's log. */
    log(pr: PrRef, jobId: number): Promise<PrLogResult>
    /** Opens a pull request pane in the window with terminals the user last worked in. */
    openPane(req: PrPaneRequest): void
    /** Another window asked this one to open a pull request pane. */
    onOpenPane(cb: (req: PrPaneRequest) => void): () => void
  }
  review: {
    /**
     * Unified diff of changes since merge-base with the remote default branch, plus
     * uncommitted/untracked files. With `turn`, only what that agent turn changed.
     */
    diff(dir: string, turn?: string): Promise<ReviewDiffResult>
    /** Opens a diff review pane in the window with terminals the user last worked in. */
    openPane(req: ReviewPaneRequest): void
    /** Another window asked this one to open a diff review pane. */
    onOpenPane(cb: (req: ReviewPaneRequest) => void): () => void
  }
  files: {
    /** Which of these paths exist, relative to the pane's directory. */
    existing(paneId: string, paths: string[]): Promise<string[]>
    /** Opens a path from the pane's terminal in its default app. */
    open(paneId: string, path: string): void
  }
  editor: {
    /** Opens an absolute path in config.json's editor. */
    openFile(path: string): void
    /** Opens the pane's repository, or its directory outside one, in config.json's editor. */
    openProject(paneId: string): void
  }
  commands: {
    /** Saved commands for the pane's repository and everywhere. */
    list(paneId: string | null): Promise<CommandList>
    /** Saves a command; a repo command goes in the pane's repository. */
    save(paneId: string | null, req: Omit<SaveCommand, 'cwd'>): Promise<SaveResult>
    delete(paneId: string | null, name: string, scope: CommandScope): Promise<boolean>
  }
  web: {
    /** Opens a web pane's page in the default browser. */
    openExternal(url: string): void
    /** Pages most recently loaded in web panes, newest first. */
    recent(): Promise<RecentPage[]>
    /** Opens or focuses a split web pane beside `paneId`, even from another window. */
    openPane(req: WebPaneRequest): void
    /** Another window asked this one to open a web pane beside one of its panes. */
    onOpenPane(cb: (req: WebPaneRequest) => void): () => void
  }
  /** Shows a native context menu at the pointer. */
  menu(items: MenuItem[]): Promise<string | null>
  activity: {
    /** Everything kept about a pane's activity so far. */
    get(paneId: string): Promise<PaneActivity>
    /** What changed since; sent for every pane. */
    onUpdate(cb: (update: ActivityUpdate) => void): () => void
    /** The pane's repository, or null when its directory isn't in one. */
    git(paneId: string): Promise<GitStatus | null>
  }
  /** App shortcuts pressed while a widget or a web pane had keyboard focus. */
  onAppKey(cb: (key: AppKey) => void): () => void
  kids: {
    /** Whether kids mode is on. It stays on if the chrome reloads. */
    active(): Promise<boolean>
    set(active: boolean): void
    onChange(cb: (active: boolean) => void): () => void
    /** The pictures in ~/.cockpit/kids/, read again on each call. */
    characters(): Promise<KidsCharacter[]>
  }
}
