export const priorities = ['P0', 'P1', 'P2', 'P3'] as const
export const buckets = ['today', 'active', 'later'] as const
export type Priority = (typeof priorities)[number]
export type Bucket = (typeof buckets)[number]
export type Binding = { botName: string; chatId: string }

export type WatchedSession = Binding & { title: string; pinned?: boolean; auto?: boolean }

export type Task = {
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
  'botName' | 'chatId' | 'lastAsked' | 'lastSaid' | 'lastActivityAt' | 'replySignature'
>
export type State = {
  settings?: { language: 'en' | 'zh' }
  watches?: WatchedSession[]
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
  sessions: Session[]
  degraded: string[]
  now: number
  summary: string
  urgent: boolean
}

export type Edit = Partial<
  Pick<Task, 'title' | 'priority' | 'bucket' | 'notes' | 'targetAt' | 'reminderAt' | 'done'>
> & {
  binding?: Binding | null
}
export type Transcript = { messages: { role: string; text: string }[] }
export type Action =
  | { kind: 'reply-session'; binding: Binding; text: string }
  | { kind: 'language'; language: 'zh' | 'en' }
  | { kind: 'toggle-pin' | 'watch' | 'dismiss' | 'plan'; binding: Binding }
  | { kind: 'decide'; binding: Binding; eventId: string; choices: number[][]; note: string }
  | { kind: 'create'; edit: Edit }
  | { kind: 'edit'; id: string; edit: Edit }
  | { kind: 'toggle-unread' | 'pin' | 'unpin' | 'read-session' | 'open-session'; binding: Binding }
  | { kind: 'delete' | 'to-watch' | 'read' | 'open'; id: string }
  | { kind: 'move'; id: string; direction: -1 | 1 }
  | { kind: 'reorder' | 'refresh' }
  | { kind: 'follow'; value: boolean }
  | { kind: 'rule'; priority: Priority; rule: Rule }

export const DEFAULT_SETTINGS = { language: 'en' } as const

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

export const bindingKey = ({ botName, chatId }: Binding) => JSON.stringify([botName, chatId])
export const unread = (task: Task, session?: Session) =>
  Boolean(session?.replySignature && session.replySignature !== task.lastReadSignature)

declare module 'orca' {
  interface PluginRequests {
    'hub.read': { input: Binding; output: Transcript }
    'hub.sync': { output: boolean }
    'hub.get': { output: Snapshot }
    'hub.act': { input: Action; output: Snapshot }
  }
  interface PluginPanelEvents {
    'hub.changed': Snapshot
  }
}
