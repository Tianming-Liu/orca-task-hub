export const priorities = ['P0', 'P1', 'P2', 'P3'] as const
export const buckets = ['today', 'active', 'later'] as const
export type Priority = (typeof priorities)[number]
export type Bucket = (typeof buckets)[number]
export type Binding = { runtimeId?: string; botName: string; chatId: string }

export type WatchedSession = Binding & { title: string; pinned?: boolean; auto?: boolean }

export type Checkpoint = {
  id: string
  label: string
  startAt: number
  endAt: number
  auto?: boolean
  items: {
    id: string
    text: string
    done: boolean
    agentDone?: boolean
    agentHlc?: string
    manualDone?: boolean
    manualHlc?: string
    manualBaseDigest?: string
  }[]
}
export type Task = {
  targetSlot?: string
  planStatus?: 'pending' | 'on_track' | 'at_risk'
  riskText?: string
  handshakeAt?: number
  handshakeState?: 'unsent' | 'waiting' | 'cleared'
  handshakeToken?: string
  preHandshakeSaidHash?: string
  preHandshakeDigest?: string
  preHandshakeFullCaptured?: boolean
  seenAssistantHashes?: string[]
  currentAssistantHash?: string
  scheduleDigest?: string
  scheduleBindingKey?: string
  scheduleHlc?: string
  checkpoints?: Checkpoint[]
  bindingBaseline?: string
  lastParsedSig?: string
  notifiedRiskSig?: string
  risk?: string

  pinned?: boolean
  id: string
  source: 'bot-session' | 'manual' | 'bot-item'
  title: string
  alias?: string
  binding?: Binding
  priority: Priority
  bucket: Bucket
  order: number
  targetAt?: number | null
  reminderAt?: number | null
  done?: boolean
  notes?: string
  lastReadSignature?: string
  lastNotifiedSignature?: string
  lastNotifiedAt?: number
  lastEscalatedAt?: number
  pendingKey?: string
  pendingSince?: number
  notifiedDue?: Partial<Record<'targetAt' | 'reminderAt', number>>
  dependencies?: string[]
  externalNotifyChannels?: string[]
}

export type Question = {
  eventId: string
  number: string
  title: string
  gist: string
  text: string
  decisions: {
    question: string
    multi: boolean
    replies: { label: string; detail: string; recommended: boolean }[]
  }[]
}
export type Session = Binding & {
  decisionSig?: string
  decisionStale?: boolean
  authKnown?: boolean
  envName?: string
  envOffline?: boolean
  title: string
  lastActivityAt: number
  lastAsked: string
  lastSaid: string
  replySignature: string
  needs?: { key: string; text: string; items?: Question[] }
  worktreeId?: string
  hostActive?: boolean
  hostUnread?: boolean
  permissionBlocked?: boolean
  toolName?: string
  workerCount?: number
  running: boolean
  stale?: boolean
}

export type Rule = { enabled: boolean; timeoutMinutes: number }
export type Observation = Pick<
  Session,
  | 'runtimeId'
  | 'botName'
  | 'chatId'
  | 'lastAsked'
  | 'lastSaid'
  | 'lastActivityAt'
  | 'replySignature'
>
export type Environment = {
  id: string
  name: string
  runtimeId: string
  liveRuntimeId?: string
  installationId?: string
  hostPlatform?: string
  loading?: boolean
  scanError?: boolean
  offline?: boolean
  enabled?: boolean
}
export type SyncConfig = {
  mode: 'off' | 'client' | 'hub'
  targetEnvId: string | null
  targetRuntimeId?: string
  hubRepoId?: string
}
export type State = {
  localRuntimeId?: string
  machineId?: string
  knownLocalRuntimeIds?: string[]
  knownWriterIds?: string[]
  environments?: Record<
    string,
    {
      disabled?: boolean
      enabled: boolean
      runtimeId?: string
      installationId?: string
      seenRuntimeIds?: string[]
    }
  >
  runtimeAliases?: Record<string, string>
  localSyncPaused?: boolean
  syncConfig?: SyncConfig
  mirror?: import('./sync').Mirror
  seq?: number
  dismissedDecisions?: Record<
    string,
    { dismissedDecisionSig: string; dismissedDecisionHlc: string }
  >
  settings?: {
    workStartHour?: number
    workEndHour?: number
    language: 'en' | 'zh'
    taskSort?: 'smart' | 'manual'
    taskGroup?: 'schedule' | 'priority'
  }
  watches?: WatchedSession[]
  ignoredAtActivityMs?: Record<string, number>
  removedTasks?: string[]
  seenClock?: [number, number, string]
  dismissedAutoSignatures?: Record<string, string>
  hostStates?: Record<string, { active: boolean; unread: boolean }>
  unreadWhileActive?: Record<string, { signature: string; asked: string }>
  manualUnreadAt?: Record<string, number>
  manualUnread?: Record<string, true>
  reads?: Record<string, string>
  authNotified?: string[]
  sent?: string[]
  observations?: Observation[]
  tasks: Task[]
  follow: boolean
  rules: Record<Priority, Rule>
}
export type Snapshot = State & {
  planSendFailed?: boolean
  hosts?: Environment[]
  discoveryFailed?: boolean
  syncStatus?: string
  sessions: Session[]
  degraded: string[]
  now: number
  summary: string
  urgent: boolean
}

export type Edit = Partial<
  Pick<
    Task,
    'targetSlot' | 'title' | 'priority' | 'bucket' | 'notes' | 'targetAt' | 'reminderAt' | 'done'
  >
> & {
  binding?: Binding | null
}
export type Transcript = { messages: { role: string; text: string; at?: number }[] }
export type Action =
  | { kind: 'dismiss-decision'; binding: Binding; sig: string }
  | { kind: 'status'; binding: Binding; taskId?: string }
  | { kind: 'check'; id: string; item: string; done: boolean }
  | { kind: 'replan'; id: string }
  | { kind: 'environment'; id: string; enabled: boolean }
  | { kind: 'mirror'; mode: SyncConfig['mode']; targetEnvId: string | null }
  | { kind: 'reply-session'; binding: Binding; text: string }
  | { kind: 'task-sort'; mode: 'smart' | 'manual' }
  | { kind: 'task-group'; mode: 'schedule' | 'priority' }
  | { kind: 'language'; language: 'zh' | 'en' }
  | { kind: 'toggle-pin' | 'watch' | 'dismiss' | 'plan'; binding: Binding }
  | {
      kind: 'decide'
      binding: Binding
      eventId: string
      choices: number[][]
      other?: string[]
      note: string
    }
  | { kind: 'create'; edit: Edit }
  | { kind: 'edit'; id: string; edit: Edit }
  | { kind: 'toggle-unread' | 'pin' | 'unpin' | 'read-session' | 'open-session'; binding: Binding }
  | { kind: 'delete' | 'to-watch' | 'read' | 'open'; id: string }
  | ({ kind: 'move'; id: string; direction: -1 | 1 } & (
      { visibleGroups: string[][] } | { visibleIds: string[] }
    ))
  | { kind: 'reorder' | 'refresh' }
  | { kind: 'follow'; value: boolean }
  | { kind: 'rule'; start?: number; end?: number; priority: Priority; rule: Rule }

export const DEFAULT_SETTINGS = {
  workStartHour: 14,
  workEndHour: 22,
  language: 'en',
  taskSort: 'smart',
  taskGroup: 'schedule'
} as const

export const initialState = (): State => ({
  settings: { ...DEFAULT_SETTINGS },
  tasks: [],
  follow: true,
  rules: {
    P0: { enabled: true, timeoutMinutes: 30 },
    P1: { enabled: true, timeoutMinutes: 30 },
    P2: { enabled: true, timeoutMinutes: 30 },
    P3: { enabled: true, timeoutMinutes: 30 }
  }
})

// @ts-ignore Shared with the HTML panel
import * as keys from './keys.js'
export const validSessionPart: (value: unknown) => boolean = keys.validSessionPart
export const bindingKey: (b: Binding) => string = keys.bindingKey
export const decodeKey: (key: string, local?: string) => Binding = keys.decodeKey
export const unread = (task: Task, session?: Session) =>
  Boolean(session?.replySignature && session.replySignature !== task.lastReadSignature)

declare module 'orca' {
  interface PluginRequests {
    'hub.read': { input: Binding; output: Transcript }
    'hub.sync': { input: { picker?: string } | undefined; output: boolean }
    'hub.get': { output: Snapshot }
    'hub.act': { input: Action; output: Snapshot }
  }
  interface PluginPanelEvents {
    'hub.changed': Snapshot
  }
}

export function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value) &&
    !/^(local|unknown|undefined|null)$/i.test(value) &&
    !Object.hasOwn(Object.prototype, value)
  )
}
