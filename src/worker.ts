// @ts-ignore Shared with the panel so sidebar clearing follows the visible session list.
import { activeRows } from './panel-view.js'
import { answer } from './decisions'
import type { OrcaWorkerApi } from 'orca/worker'
import { cli, sendMessage, readSession, openChat, syncHosts, syncSessions, type Run } from './cli'
import { apply, evaluate, lookup, syncReads } from './model'
import {
  DEFAULT_SETTINGS,
  bindingKey,
  initialState,
  type Action,
  type Transcript,
  type Session,
  type Snapshot,
  type State
} from './protocol'

// The Orca bridge checks the entire tree before serialization. A JSON round trip
// omits undefined properties and maps non-finite numbers and array holes to null.
export function sanitizeJson(value: Transcript): Transcript
export function sanitizeJson(value: Snapshot | null | undefined): Snapshot
export function sanitizeJson(value: Snapshot | Transcript | null | undefined) {
  const fallback = () => ({
    ...initialState(),
    sessions: [],
    degraded: [],
    now: Date.now(),
    summary: 'TASK HUB',
    urgent: false
  })
  return JSON.parse(JSON.stringify(value ?? fallback()))
}

let stop: (() => void) | undefined
export function deactivate() {
  stop?.()
}

export async function start(orca: OrcaWorkerApi, run: Run, fixture?: Session[]) {
  let state = ((await orca.storage.get('hub')) as State | null) ?? initialState()
  state.settings ??= { ...DEFAULT_SETTINGS }
  const delivered = new Set(state.sent)
  let sessions = fixture ?? []
  let degraded: string[] = []
  let snapshot: Snapshot
  let sidebar = Promise.resolve()
  let tail = Promise.resolve()
  let stopped = false
  function enqueue<T>(job: () => Promise<T>) {
    const result = tail.then(job)
    tail = result.then(
      () => {},
      () => {}
    )
    return result
  }

  async function publish(action?: Action, sample?: Session[]) {
    const now = Date.now()
    const next: State = JSON.parse(JSON.stringify(state))
    if (delivered.size) next.sent = [...delivered].slice(-500)
    if (sample) syncReads(next, sample, snapshot?.sessions ?? [], now)
    if (action) apply(next, action, sessions, now)
    // 保留计划、自由盯盘与忽略会话长回复的观测值，重启后沿用时间戳基线。
    if (sessions.length || next.observations) {
      const bound = new Set(next.tasks.flatMap((t) => (t.binding ? [bindingKey(t.binding)] : [])))
      for (const w of next.watches ?? []) bound.add(bindingKey(w))
      for (const key of Object.keys(next.dismissedAutoSignatures ?? {})) bound.add(key)
      const seen = new Set(sessions.map(bindingKey))
      const observations = sessions
        .filter((c) => c.lastSaid.length >= 200 && bound.has(bindingKey(c)))
        .map(({ botName, chatId, lastAsked, lastSaid, lastActivityAt, replySignature }) => ({
          botName,
          chatId,
          lastAsked,
          lastSaid,
          lastActivityAt,
          replySignature
        }))
      for (const old of next.observations ?? []) {
        if (bound.has(bindingKey(old)) && !seen.has(bindingKey(old))) observations.push(old)
      }
      if (observations.length) next.observations = observations
      else delete next.observations
    }
    const { notices, summary, urgent } = evaluate(next, sessions, now)
    if (JSON.stringify(next) !== JSON.stringify(state))
      await orca.storage.set('hub', JSON.parse(JSON.stringify(next)))
    state = next
    for (const notice of notices) {
      await orca.host.call('notifications.show', notice).catch(() => orca.log('通知发送失败'))
    }
    if (snapshot?.summary !== summary) {
      await orca.host
        .call('statusBar.update', {
          id: 'task-hub',
          text: summary,
          tone: 'neutral'
        })
        .catch(() => orca.log('状态栏不可用'))
    }
    snapshot = sanitizeJson({
      settings: state.settings,
      watches: state.watches,
      manualUnread: state.manualUnread,
      reads: state.reads,
      dismissedAutoSignatures: state.dismissedAutoSignatures,
      sent: state.sent,
      tasks: state.tasks,
      follow: state.follow,
      rules: state.rules,
      summary,
      urgent,
      now,
      sessions,
      degraded
    })
    orca.panels.post('hub.changed', snapshot)
    return snapshot
  }

  let flight: Promise<Snapshot> | undefined
  let partial = false
  function refresh(onlyBot?: string): Promise<Snapshot> {
    if (flight) {
      if (onlyBot || partial) return flight.then(() => refresh(onlyBot))
      return flight
    }
    partial = !!onlyBot
    if (fixture) return enqueue(() => publish())
    return (flight ??= syncSessions(run, sessions, state.observations, onlyBot)
      .then((result) =>
        enqueue(() => {
          if (stopped) return Promise.resolve(snapshot)
          sessions = onlyBot
            ? [...sessions.filter((c) => c.botName !== onlyBot), ...result.sessions]
            : result.sessions
          degraded = onlyBot
            ? [...new Set([...degraded.filter((b) => b !== onlyBot), ...result.degraded])]
            : result.degraded
          return publish(undefined, result.sessions)
        })
      )
      .finally(() => {
        flight = undefined
      }))
  }

  const ready = enqueue(() => publish())
  orca.panels.handle('hub.read', async (binding) => {
    const c = lookup(sessions, binding)
    if (!c) return sanitizeJson({ messages: [] })
    return sanitizeJson(await readSession(run, c.chatId).catch(() => ({ messages: [] })))
  })
  // Only visible panels request this cheap poll. Full refreshes queue behind it.
  orca.panels.handle('hub.sync', async () => {
    if (fixture || flight || !sessions.length) return false
    partial = true
    flight = syncHosts(run, sessions)
      .then((sample) => enqueue(async () => {
        if (stopped) return snapshot
        const changed = sample.some((c, i) =>
          c.worktreeId !== sessions[i].worktreeId ||
          c.hostActive !== sessions[i].hostActive ||
          c.hostUnread !== sessions[i].hostUnread
        )
        if (!changed && !Object.keys(state.manualUnread ?? {}).length) return snapshot
        sessions = sample
        return publish(undefined, sample)
      }))
      .finally(() => { flight = undefined })
    await flight
    return true
  })
  orca.panels.handle('hub.get', async () => sanitizeJson(snapshot ?? (await ready)))
  orca.panels.handle('hub.act', async (input) => {
    // The panel uses kind. CLI requests without --data deliver null.
    const action =
      input == null || ('type' in input && input.type === 'refresh' && !('kind' in input))
        ? { kind: 'refresh' as const }
        : input
    return sanitizeJson(await act(action))
  })
  const replying = new Set<string>()
  async function act(action: Action): Promise<Snapshot> {
    if (action.kind === 'reply-session') {
      const c = lookup(sessions, action.binding)
      const text = action.text.trim()
      if (!c || !text || replying.has(c.chatId)) throw Error('Reply unavailable')
      replying.add(c.chatId)
      try {
        await sendMessage(run, c.chatId, text)
        const result = await act({ kind: 'read-session', binding: action.binding }).catch(() => {
          orca.log('标为已读失败')
          return snapshot
        })
        void refresh(c.botName).catch(() => orca.log('刷新失败'))
        return result
      } finally {
        replying.delete(c.chatId)
      }
    }
    if (action.kind === 'decide') {
      const result = await enqueue(async () => {
        const c = lookup(sessions, action.binding)
        const item = c?.needs?.items?.find((i) => i.eventId === action.eventId)
        const key = JSON.stringify([bindingKey(action.binding), action.eventId])
        if (delivered.has(key)) return snapshot
        if (!item || !c || c.stale) throw Error('Decision unavailable')
        const message = answer(item, action, state.settings?.language)
        await sendMessage(run, c.chatId, message)
        delivered.add(key)
        return publish()
      })
      void refresh(action.binding.botName).catch(() => orca.log('刷新失败'))
      return result
    }
    if (action.kind === 'refresh') return refresh()
    if (
      action.kind !== 'open' &&
      action.kind !== 'read' &&
      action.kind !== 'open-session' &&
      action.kind !== 'read-session' &&
      action.kind !== 'toggle-unread'
    )
      return enqueue(() => publish(action))

    const target = await enqueue(async () => {
      const binding =
        'binding' in action ? action.binding : state.tasks.find((t) => t.id === action.id)?.binding
      if (!binding) throw Error('没有绑定会话')
      await publish(action)
      const worktreeId = lookup(sessions, binding)?.worktreeId
      const markUnread = !!state.manualUnread?.[bindingKey(binding)]
      const remaining = activeRows(snapshot).some(
        ({ c, fresh }: { c: Session; fresh: boolean }) => fresh && c.botName === binding.botName
      )
      return { binding, follow: state.follow, worktreeId, markUnread, remaining }
    })
    const { worktreeId, markUnread, remaining } = target
    if (worktreeId && (markUnread || !remaining)) {
      // Serialize host writes independently of storage, including rapid double toggles.
      sidebar = sidebar
        .then(() =>
          run([
            'worktree',
            'set',
            '--worktree',
            worktreeId,
            markUnread ? '--unread' : '--read',
            '--json'
          ])
        )
        .then(
          () => {},
          () => {}
        )
    }
    if (action.kind === 'open' || action.kind === 'open-session')
      await openChat(run, target.binding, target.follow)
    return snapshot
  }
  await ready
  if (fixture) return
  const sync = () => void refresh().catch(() => orca.log('刷新失败'))
  let timer: ReturnType<typeof setTimeout>
  let urgent = false
  const sub = orca.events.on('agent.status.changed', (payload) => {
    if (urgent) return
    urgent = [payload.state, payload.mainAgent?.state].some(
      (s) => s === 'waiting' || s === 'blocked'
    )
    clearTimeout(timer)
    timer = setTimeout(
      () => {
        const again = urgent && flight
        urgent = false
        if (again) void again.then(sync, sync)
        else sync()
      },
      urgent ? 120 : 800
    )
  })
  const poll = setInterval(sync, 30000)
  const tick = setInterval(
    () => void enqueue(() => publish()).catch(() => orca.log('提醒检查失败')),
    15000
  )
  stop = () => {
    stopped = true
    sub.dispose()
    clearTimeout(timer)
    clearInterval(poll)
    clearInterval(tick)
  }
  sync()
}

export default async function activate(orca: OrcaWorkerApi) {
  // 无头场景使用独立的模拟存储，避免读取真实侧聊。
  const fixture = await orca.storage.get('checkSessions')
  if (Array.isArray(fixture))
    return start(
      orca,
      async () => {
        throw Error('模拟场景禁用外部命令')
      },
      fixture as Session[]
    )
  return start(orca, cli())
}
