import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { ActivityUpdate } from '@shared/activity'
import type { Action, AppearanceSettings, CockpitConfig } from '@shared/config'
import type { ConversationUpdate } from '@shared/conversations'
import type { FollowUpQueue } from '@shared/followUps'
import {
  IPC,
  type AppearanceCommand,
  type AppKey,
  type OpenSessionRequest,
  type PrPaneRequest,
  type ReviewPaneRequest,
  type CockpitApi,
  type TaskOpenRequest,
  type PaneSession,
  type PtyCreateOptions,
  type PtyExitInfo,
  type SystemSample,
  type TeamOpenMemberRequest,
  type WebPaneRequest,
  type WindowInfo
} from '@shared/ipc'
import type { RunDraft, RunView } from '@shared/runs'
import type { TaskDraft, TaskInfo } from '@shared/tasks'
import type { TeamBoardPaneRequest, TeamView } from '@shared/teams'
import type { ThemeDefinition } from '@shared/theme'
import type { TurnInfo } from '@shared/turns'
import type { SecretPrompt, WidgetEventTopic, WidgetInfo } from '@shared/widgets'

// One IPC listener per channel, fanned out by PTY id, so panes don't each add
// a listener to ipcRenderer.
const dataSubs = new Map<string, Set<(data: string) => void>>()
const exitSubs = new Map<string, Set<(info: PtyExitInfo) => void>>()

ipcRenderer.on(IPC.ptyData, (_e: IpcRendererEvent, id: string, data: string) => {
  dataSubs.get(id)?.forEach((cb) => cb(data))
})
ipcRenderer.on(IPC.ptyExit, (_e: IpcRendererEvent, id: string, info: PtyExitInfo) => {
  exitSubs.get(id)?.forEach((cb) => cb(info))
})

const configSubs = new Set<(config: CockpitConfig) => void>()
ipcRenderer.on(IPC.configChanged, (_e: IpcRendererEvent, config: CockpitConfig) => {
  configSubs.forEach((cb) => cb(config))
})

type Subscribe<A extends unknown[]> = (cb: (...args: A) => void) => () => void

/**
 * One IPC listener per channel, fanned out to any number of callbacks. The
 * payload types are whatever main sends on that channel (see CockpitApi).
 */
function channel(name: string): Subscribe<never[]> {
  const subs = new Set<(...args: never[]) => void>()
  ipcRenderer.on(name, (_e: IpcRendererEvent, ...args: unknown[]) => {
    subs.forEach((cb) => cb(...(args as never[])))
  })
  return (cb) => {
    subs.add(cb)
    return () => subs.delete(cb)
  }
}

const onWidgetsChanged: Subscribe<[WidgetInfo[]]> = channel(IPC.widgetsChanged)
const onWidgetEvent: Subscribe<[string, WidgetEventTopic, unknown]> = channel(IPC.widgetEvent)
const onSecretPrompt: Subscribe<[SecretPrompt]> = channel(IPC.secretPrompt)
const onAppKey: Subscribe<[AppKey]> = channel(IPC.appKey)
const onSessionsChanged: Subscribe<[PaneSession[]]> = channel(IPC.sessionsChanged)
const onPaneFocus: Subscribe<[string]> = channel(IPC.paneFocus)
const onOpenSession: Subscribe<[OpenSessionRequest]> = channel(IPC.sessionsOpen)
const onActivityUpdate: Subscribe<[ActivityUpdate]> = channel(IPC.activityUpdate)
const onKidsChanged: Subscribe<[boolean]> = channel(IPC.kidsChanged)
const onAppearanceCommand: Subscribe<[AppearanceCommand]> = channel(IPC.appearanceCommand)
const onThemesChanged: Subscribe<[ThemeDefinition[]]> = channel(IPC.themesChanged)
const onImagesChanged: Subscribe<[number]> = channel(IPC.imagesChanged)
const onSystemSample: Subscribe<[SystemSample]> = channel(IPC.systemSample)
const onAppearanceChange: Subscribe<[AppearanceSettings]> = channel(IPC.appearanceChanged)
const onWindowChanged: Subscribe<[WindowInfo]> = channel(IPC.windowChanged)
const onAppAction: Subscribe<[Action]> = channel(IPC.appAction)
const onSecretDone: Subscribe<[string]> = channel(IPC.secretDone)
const onPanesClose: Subscribe<[string[]]> = channel(IPC.panesClose)
const onTasksChanged: Subscribe<[TaskInfo[]]> = channel(IPC.tasksChanged)
const onTaskOpen: Subscribe<[TaskOpenRequest]> = channel(IPC.tasksOpen)
const onTaskDraft: Subscribe<[TaskDraft]> = channel(IPC.tasksDraft)
const onRunsChanged: Subscribe<[RunView[]]> = channel(IPC.runsChanged)
const onRunDraft: Subscribe<[RunDraft]> = channel(IPC.runsDraft)
const onTeamsChanged: Subscribe<[TeamView[]]> = channel(IPC.teamsChanged)
const onTeamOpenBoard: Subscribe<[TeamBoardPaneRequest]> = channel(IPC.teamsOpenBoard)
const onTeamOpenMember: Subscribe<[TeamOpenMemberRequest]> = channel(IPC.teamsOpenMember)
const onPrPane: Subscribe<[PrPaneRequest]> = channel(IPC.prsPane)
const onReviewPane: Subscribe<[ReviewPaneRequest]> = channel(IPC.reviewPane)
const onWebOpenPane: Subscribe<[WebPaneRequest]> = channel(IPC.webOpenPane)
const onTurnChanged: Subscribe<[TurnInfo]> = channel(IPC.turnsChanged)
const onFollowUpsChanged: Subscribe<[FollowUpQueue]> = channel(IPC.followUpsChanged)
const onConversationsFound: Subscribe<[ConversationUpdate]> = channel(IPC.conversationsFound)

function subscribe<T>(map: Map<string, Set<T>>, id: string, cb: T): () => void {
  let set = map.get(id)
  if (!set) map.set(id, (set = new Set()))
  set.add(cb)
  return () => {
    set.delete(cb)
    if (set.size === 0) map.delete(id)
  }
}

const api: CockpitApi = {
  pty: {
    create: (opts: PtyCreateOptions) => ipcRenderer.invoke(IPC.ptyCreate, opts),
    write: (id, data) => ipcRenderer.send(IPC.ptyWrite, id, data),
    resize: (id, cols, rows) => ipcRenderer.send(IPC.ptyResize, id, cols, rows),
    kill: (id) => ipcRenderer.send(IPC.ptyKill, id),
    cwd: (id) => ipcRenderer.invoke(IPC.ptyCwd, id),
    onData: (id, cb) => subscribe(dataSubs, id, cb),
    onExit: (id, cb) => subscribe(exitSubs, id, cb),
    ack: (id, chars) => ipcRenderer.send(IPC.ptyAck, id, chars)
  },
  clipboard: {
    readText: () => ipcRenderer.invoke(IPC.clipboardRead),
    writeText: (text) => ipcRenderer.send(IPC.clipboardWrite, text)
  },
  config: {
    get: () => ipcRenderer.invoke(IPC.configGet),
    save: (patch) => ipcRenderer.invoke(IPC.configSave, patch),
    onChange: (cb) => {
      configSubs.add(cb)
      return () => configSubs.delete(cb)
    },
    saveLayout: (layout) => ipcRenderer.send(IPC.layoutSave, layout),
    saveLauncher: (launcher) => ipcRenderer.send(IPC.launcherSave, launcher),
    saveAppearance: (appearance) => ipcRenderer.send(IPC.appearanceSave, appearance),
    onAppearanceCommand,
    onAppearanceChange
  },
  window: {
    info: () => ipcRenderer.invoke(IPC.windowInfo),
    onChange: onWindowChanged,
    save: (view) => ipcRenderer.send(IPC.windowSave, view),
    setCount: (count) => ipcRenderer.send(IPC.windowCount, count),
    forward: (action) => ipcRenderer.send(IPC.windowForward, action),
    onAction: onAppAction
  },
  themes: {
    list: () => ipcRenderer.invoke(IPC.themesList),
    onChange: onThemesChanged
  },
  images: {
    onChange: onImagesChanged
  },
  system: {
    watch: (on) => ipcRenderer.send(IPC.systemWatch, on),
    onSample: onSystemSample
  },
  dirs: {
    list: () => ipcRenderer.invoke(IPC.dirsList)
  },
  ssh: {
    list: () => ipcRenderer.invoke(IPC.sshList)
  },
  widgets: {
    list: () => ipcRenderer.invoke(IPC.widgetsList),
    reload: () => ipcRenderer.invoke(IPC.widgetsReload),
    openDir: () => ipcRenderer.invoke(IPC.widgetsOpenDir),
    onChange: (cb) => onWidgetsChanged(cb),
    call: (widgetId, method, params) =>
      ipcRenderer.invoke(IPC.widgetCall, widgetId, method, params),
    onEvent: (cb) => onWidgetEvent(cb),
    onSecretPrompt: (cb) => onSecretPrompt(cb),
    answerSecret: (promptId, value) => ipcRenderer.send(IPC.secretAnswer, promptId, value),
    onSecretDone,
    started: (widgetId) => ipcRenderer.send(IPC.widgetStarted, widgetId),
    openLabel: (paneId, widgetId) => ipcRenderer.send(IPC.widgetLabelOpen, paneId, widgetId)
  },
  sessions: {
    list: () => ipcRenderer.invoke(IPC.sessionsList),
    onChange: (cb) => onSessionsChanged(cb),
    onFocusRequest: (cb) => onPaneFocus(cb),
    reveal: (paneId) => ipcRenderer.send(IPC.sessionsReveal, paneId),
    send: (paneId, prompt) => ipcRenderer.invoke(IPC.sessionsSend, paneId, prompt),
    onOpenRequest: (cb) => onOpenSession(cb),
    onCloseRequest: onPanesClose
  },
  tasks: {
    list: () => ipcRenderer.invoke(IPC.tasksList),
    onChange: onTasksChanged,
    refresh: (force) => ipcRenderer.send(IPC.tasksRefresh, force === true),
    create: (req) => ipcRenderer.invoke(IPC.tasksCreate, req),
    remove: (path) => ipcRenderer.invoke(IPC.tasksRemove, path),
    cleanUp: () => ipcRenderer.invoke(IPC.tasksCleanUp),
    listCleanup: () => ipcRenderer.invoke(IPC.tasksListCleanup),
    applyCleanup: (selected) => ipcRenderer.invoke(IPC.tasksApplyCleanup, selected),
    open: (req) => ipcRenderer.send(IPC.tasksOpen, req),
    onOpen: onTaskOpen,
    onDraft: onTaskDraft,
    detectSetup: (repo) => ipcRenderer.invoke(IPC.tasksDetectSetup, repo),
    compare: (req) => ipcRenderer.invoke(IPC.tasksCompare, req),
    keep: (path) => ipcRenderer.invoke(IPC.tasksKeep, path)
  },
  turns: {
    list: () => ipcRenderer.invoke(IPC.turnsList),
    onChange: onTurnChanged,
    restore: (id) => ipcRenderer.invoke(IPC.turnsRestore, id),
    reviewPrompt: (id) => ipcRenderer.invoke(IPC.turnsReview, id)
  },
  followUps: {
    get: (paneId) => ipcRenderer.invoke(IPC.followUpsGet, paneId),
    onChange: onFollowUpsChanged,
    add: (paneId, text) => ipcRenderer.invoke(IPC.followUpsAdd, paneId, text),
    act: (paneId, action, id) => ipcRenderer.send(IPC.followUpsAct, paneId, action, id)
  },
  conversations: {
    search: (searchId, query) => ipcRenderer.send(IPC.conversationsSearch, searchId, query),
    onFound: onConversationsFound,
    part: (key, index) => ipcRenderer.invoke(IPC.conversationsPart, key, index),
    release: () => ipcRenderer.send(IPC.conversationsRelease)
  },
  runs: {
    list: () => ipcRenderer.invoke(IPC.runsList),
    onChange: onRunsChanged,
    onDraft: onRunDraft,
    start: (req) => ipcRenderer.invoke(IPC.runsStart, req),
    discard: (id) => ipcRenderer.send(IPC.runsDiscard, id),
    act: (id, action, itemId) => ipcRenderer.invoke(IPC.runsAct, id, action, itemId)
  },
  teams: {
    list: () => ipcRenderer.invoke(IPC.teamsList),
    onChange: onTeamsChanged,
    create: (req) => ipcRenderer.invoke(IPC.teamsCreate, req),
    post: (req) => ipcRenderer.invoke(IPC.teamsPost, req),
    setLeader: (teamId, memberId) => ipcRenderer.invoke(IPC.teamsSetLeader, teamId, memberId),
    setDelivery: (teamId, mode) => ipcRenderer.invoke(IPC.teamsSetDelivery, teamId, mode),
    nudge: (teamId, memberId) => ipcRenderer.invoke(IPC.teamsNudge, teamId, memberId),
    act: (teamId, action, summary) => ipcRenderer.invoke(IPC.teamsAct, teamId, action, summary),
    answer: (req) => ipcRenderer.invoke(IPC.teamsAnswer, req),
    round: (teamId, move) => ipcRenderer.invoke(IPC.teamsRound, teamId, move),
    reopen: (teamId, memberId) => ipcRenderer.invoke(IPC.teamsReopen, teamId, memberId),
    openBoard: (req) => ipcRenderer.send(IPC.teamsOpenBoard, req),
    onOpenBoard: onTeamOpenBoard,
    openMember: (req) => ipcRenderer.send(IPC.teamsOpenMember, req),
    onOpenMember: onTeamOpenMember
  },
  prs: {
    list: (paneId) => ipcRenderer.invoke(IPC.prsList, paneId),
    open: (url) => ipcRenderer.send(IPC.openGitHub, url),
    view: (pr) => ipcRenderer.invoke(IPC.prsView, pr),
    act: (pr, act) => ipcRenderer.invoke(IPC.prsAct, pr, act),
    log: (pr, jobId) => ipcRenderer.invoke(IPC.prsLog, pr, jobId),
    openPane: (req) => ipcRenderer.send(IPC.prsPane, req),
    onOpenPane: onPrPane
  },
  review: {
    diff: (dir, turn) => ipcRenderer.invoke(IPC.reviewDiff, dir, turn),
    openPane: (req) => ipcRenderer.send(IPC.reviewPane, req),
    onOpenPane: onReviewPane
  },
  files: {
    existing: (paneId, paths) => ipcRenderer.invoke(IPC.filesExisting, paneId, paths),
    open: (paneId, path) => ipcRenderer.send(IPC.filesOpen, paneId, path)
  },
  editor: {
    openFile: (path) => ipcRenderer.send(IPC.editorFile, path),
    openProject: (paneId) => ipcRenderer.send(IPC.editorProject, paneId)
  },
  commands: {
    list: (paneId) => ipcRenderer.invoke(IPC.commandsList, paneId),
    save: (paneId, req) => ipcRenderer.invoke(IPC.commandsSave, paneId, req),
    delete: (paneId, name, scope) => ipcRenderer.invoke(IPC.commandsDelete, paneId, name, scope)
  },
  web: {
    openExternal: (url) => ipcRenderer.send(IPC.openWeb, url),
    recent: () => ipcRenderer.invoke(IPC.webRecent),
    openPane: (req) => ipcRenderer.send(IPC.webOpenPane, req),
    onOpenPane: onWebOpenPane
  },
  menu: (items) => ipcRenderer.invoke(IPC.menuPopup, items),
  activity: {
    get: (paneId) => ipcRenderer.invoke(IPC.activityGet, paneId),
    onUpdate: (cb) => onActivityUpdate(cb),
    git: (paneId) => ipcRenderer.invoke(IPC.activityGit, paneId)
  },
  onAppKey: (cb) => onAppKey(cb),
  kids: {
    active: () => ipcRenderer.invoke(IPC.kidsGet),
    set: (active) => ipcRenderer.send(IPC.kidsSet, active),
    onChange: (cb) => onKidsChanged(cb),
    characters: () => ipcRenderer.invoke(IPC.kidsCharacters)
  }
}

contextBridge.exposeInMainWorld('cockpit', api)
