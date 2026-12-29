// @ts-ignore Shared browser module
import { draftText } from './envelope.js'
// @ts-ignore Shared with the panel so sidebar clearing follows the visible session list.
import { activeRows } from './panel-view.js'
import { answer } from './decisions'
import type { OrcaWorkerApi } from 'orca/worker'
import { cleanState, capture, migrate, merge, slots, type Mirror } from './sync'
import {
  scoped,
  runtime,
  discover,
  Circuit,
  followPanel,
  cli,
  sendMessage,
  readSession,
  openChat,
  syncHosts,
  syncSessions,
  type Run
} from './cli'
import { apply, evaluate, lookup, syncReads } from './model'
import {
  DEFAULT_SETTINGS,
  validId,
  bindingKey,
  initialState,
  type Action,
  type Transcript,
  type Binding,
  type Environment,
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

export async function start(
  orca: OrcaWorkerApi,
  raw: Run,
  fixture?: Session[],
  production = false
) {
  const run = production ? scoped(raw, 'local') : raw
  let state = ((await orca.storage.get('hub')) as State | null) ?? initialState()
  if (production) {
    const reported = await run(['status', '--json'], 2000)
      .then(runtime)
      .catch(() => undefined)
    const id = reported ?? (state.mirror ? state.localRuntimeId : undefined)
    if (!validId(id)) throw Error('Local runtime unavailable. Restart Task Hub.')
    if (!state.mirror && (await orca.storage.get('hub.v1.backup')) == null) {
      const original = await orca.storage.get('hub')
      if (original) await orca.storage.set('hub.v1.backup', original)
    }
    state = migrate(state, id)
    await orca.storage.set('hub', JSON.parse(JSON.stringify(state)))
  }
  if (!production) state = cleanState(state)
  const local = state.localRuntimeId
  let hosts: Environment[] = []
  let syncStatus = state.syncConfig?.mode === 'off' ? '' : 'Pending'
  const circuits = new Map<string, Circuit>()
  const active = new Set<string>()
  const cache = new Map<string, Session[]>()
  const isLocal = (b: Binding) => b.runtimeId === local
  function hostFor(b: Binding) {
    return hosts.find((h) => h.runtimeId === b.runtimeId && state.environments?.[h.id]?.enabled)
  }
  function route(b: Binding) {
    if (isLocal(b)) return run
    const h = hostFor(b)
    if (!h || circuits.get(h.runtimeId)?.retryAt) throw Error('Offline')
    return scoped(raw, h.id)
  }
  state.settings = { ...DEFAULT_SETTINGS, ...state.settings }
  const delivered = new Set(state.sent)
  let sessions = fixture ?? []
  let degraded: string[] = []
  let snapshot: Snapshot
  const sidebars = new Map<string, Promise<void>>()
  let syncTimer: ReturnType<typeof setTimeout>
  let syncing = false,
    dirty = false
  function schedule() {
    if (!local || state.syncConfig?.mode === 'off' || stopped) return
    clearTimeout(syncTimer)
    syncTimer = setTimeout(() => void mirror(), 400)
  }
  function mirrorTarget(h: Environment) {
    const cfg = state.syncConfig
    return cfg?.mode === 'client' && cfg.targetEnvId === h.id && cfg.targetRuntimeId === h.runtimeId
  }
  function circuitFor(id: string) {
    const circuit = circuits.get(id) ?? new Circuit()
    circuits.set(id, circuit)
    return circuit
  }
  let generation = 0
  async function mirror() {
    const cfg = state.syncConfig
    if (!local || !cfg || cfg.mode === 'off' || stopped) return
    if (syncing) {
      dirty = true
      return
    }
    const epoch = generation
    syncing = true
    let transportFailed = false
    const target = hosts.find(mirrorTarget)
    try {
      if (
        cfg.mode === 'client' &&
        (!target ||
          cfg.targetRuntimeId !== target.runtimeId ||
          circuits.get(target.runtimeId)?.retryAt)
      )
        throw Error('Offline')
      const transport: Run = target
        ? async (args, timeout) => {
            try {
              return await scoped(raw, target.id)(args, timeout)
            } catch (error) {
              transportFailed = true
              throw error
            }
          }
        : run
      const slot = await slots(transport, local, cfg.mode === 'hub', cfg.hubRepoId)
      if (stopped || epoch !== generation) return
      const data = await enqueue(async () => {
        if (stopped || epoch !== generation) return
        await publish(undefined, undefined, slot.peers, slot.repoId)
        return state.mirror
      })
      if (!data || stopped || epoch !== generation) return
      const saved = await slot.save(data)
      if (target && !circuitFor(target.runtimeId).retryAt) circuitFor(target.runtimeId).reset()
      if (epoch === generation) syncStatus = saved ? 'Ready · ' + slot.count : 'Pending'
    } catch (error) {
      if (transportFailed && target && epoch === generation) {
        const circuit = circuitFor(target.runtimeId)
        if (!circuit.retryAt) circuit.fail()
        if (circuit.retryAt)
          sessions = sessions.map((c) =>
            c.runtimeId === target.runtimeId ? { ...c, envOffline: true } : c
          )
      }
      if (epoch === generation)
        syncStatus = error instanceof Error && error.message === '128 KB' ? '128 KB' : 'Pending'
    } finally {
      syncing = false
      if (dirty) {
        dirty = false
        schedule()
      }
      if (!stopped) void enqueue(() => publish()).catch(() => {})
    }
  }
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

  async function publish(action?: Action, sample?: Session[], peers?: Mirror[], repoId?: string) {
    const now = Date.now()
    const next: State = JSON.parse(JSON.stringify(state))
    if (peers && next.syncConfig) {
      merge(next, peers)
      next.syncConfig.hubRepoId = repoId
    }
    if (local)
      for (const h of hosts) {
        const configs = (next.environments ??= {})
        if (configs[h.id]?.runtimeId !== h.runtimeId)
          configs[h.id] = { enabled: false, runtimeId: h.runtimeId }
      }
    if (delivered.size) next.sent = [...delivered].slice(-500)
    if (sample) syncReads(next, sample, snapshot?.sessions ?? [], now)
    if (action && apply(next, action, sessions, now) === false) return snapshot
    if (action?.kind === 'mirror' && action.mode === 'client' && next.syncConfig)
      next.syncConfig.targetRuntimeId = hosts.find((h) => h.id === action.targetEnvId)?.runtimeId
    if (action?.kind === 'environment') {
      const h = hosts.find((h) => h.id === action.id)!
      next.environments![action.id].runtimeId = h.runtimeId
      if (!action.enabled) sessions = sessions.filter((c) => c.runtimeId !== h.runtimeId)
    }
    // 保留计划、自由盯盘与忽略会话长回复的观测值，重启后沿用时间戳基线。
    if (sessions.length || next.observations) {
      const bound = new Set(next.tasks.flatMap((t) => (t.binding ? [bindingKey(t.binding)] : [])))
      for (const w of next.watches ?? []) bound.add(bindingKey(w))
      for (const key of Object.keys(next.dismissedAutoSignatures ?? {})) bound.add(key)
      const seen = new Set(sessions.map(bindingKey))
      const observations: NonNullable<State['observations']> = sessions
        .filter((c) => c.lastSaid.length >= 200 && bound.has(bindingKey(c)))
        .map(
          ({
            runtimeId,
            botName,
            chatId,
            lastAsked,
            lastSaid,
            lastActivityAt,
            replySignature
          }) => ({
            runtimeId,
            botName,
            chatId,
            lastAsked,
            lastSaid,
            lastActivityAt,
            replySignature
          })
        )
      for (const old of next.observations ?? []) {
        if (bound.has(bindingKey(old)) && !seen.has(bindingKey(old))) observations.push(old)
      }
      if (observations.length) next.observations = observations
      else delete next.observations
    }
    const { notices, summary, urgent } = evaluate(next, sessions, now)
    const edited = local && capture(next, now)
    if (JSON.stringify(next) !== JSON.stringify(state))
      await orca.storage.set('hub', JSON.parse(JSON.stringify(next)))
    state = next
    if (edited && !peers) schedule()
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
      localRuntimeId: local,
      hosts: hosts.map((h) => ({
        ...h,
        enabled: !!state.environments?.[h.id]?.enabled,
        offline: !!circuits.get(h.runtimeId)?.retryAt
      })),
      syncConfig: state.syncConfig,
      syncStatus,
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
  function refresh(onlyBot?: string, light = false): Promise<Snapshot> {
    if (fixture) return enqueue(() => publish())
    if (flight) {
      if (!light && (onlyBot || partial))
        return flight.then(
          () => refresh(onlyBot),
          () => refresh(onlyBot)
        )
      return flight
    }
    partial = light || !!onlyBot
    const prev = sessions.filter(isLocal)
    const job = light
      ? syncHosts(run, prev).then((sample) => ({ sessions: sample, degraded }))
      : syncSessions(run, prev, state.observations, onlyBot, local)
    flight = job
      .then((result) =>
        enqueue(() => {
          if (stopped) return Promise.resolve(snapshot)
          if (
            light &&
            !Object.keys(state.manualUnread ?? {}).length &&
            JSON.stringify(prev) === JSON.stringify(result.sessions)
          )
            return Promise.resolve(snapshot)
          sessions = [
            ...sessions.filter((c) => isLocal(c) && onlyBot && c.botName !== onlyBot),
            ...result.sessions,
            ...sessions.filter((c) => !isLocal(c))
          ]
          degraded = onlyBot
            ? [...new Set([...degraded.filter((b) => b !== onlyBot), ...result.degraded])]
            : result.degraded
          return publish(undefined, result.sessions)
        })
      )
      .finally(() => {
        flight = undefined
      })
    return flight
  }
  const pending = new Set<string>()
  async function remote(h: Environment, light = false, force = false) {
    const id = h.runtimeId
    const enabled = state.environments?.[h.id]?.enabled
    if (stopped || !hosts.includes(h) || (!enabled && !mirrorTarget(h))) return
    const circuit = circuitFor(id)
    if (!enabled && !circuit.retryAt) return
    if (active.has(id)) {
      if (force || (!light && !circuits.get(id)?.retryAt)) pending.add(id)
      return
    }
    if (circuit.retryAt > Date.now()) return
    active.add(id)
    const prev = cache.get(id) ?? []
    let sample = prev
    const client = scoped(raw, h.id)
    try {
      if (circuit.retryAt) {
        if (await circuit.probe(client, id)) {
          if (enabled) pending.add(id)
          if (mirrorTarget(h)) void mirror()
          return
        }
      } else if (light) sample = await syncHosts(client, prev)
      else {
        const result = await syncSessions(client, prev, state.observations, undefined, id, true)
        if (
          result.degraded.includes('Bot 列表') ||
          result.degraded.includes('运行态') ||
          (result.degraded.length && result.sessions.every((c) => c.stale))
        )
          throw Error('Offline')
        sample = result.sessions
      }
      circuit.reset()
      cache.set(id, sample)
    } catch {
      circuit.fail()
    } finally {
      active.delete(id)
      if (!stopped)
        await enqueue(() => {
          if (!hosts.some((x) => x.id === h.id && x.runtimeId === id) || stopped)
            return Promise.resolve(snapshot)
          if (!state.environments?.[h.id]?.enabled) return publish()
          const rows = sample.map((c) => ({ ...c, envName: h.name, envOffline: !!circuit.retryAt }))
          sessions = [...sessions.filter((c) => c.runtimeId !== id), ...rows]
          return publish(undefined, circuit.failures ? undefined : rows)
        }).catch(() => {})
      if (pending.delete(id)) {
        const current = hosts.find((x) => x.runtimeId === id)
        if (current) void remote(current)
      }
    }
  }
  function remotes(light = false) {
    for (const h of hosts) void remote(h, light)
  }
  let discovering = false
  async function discoverHosts() {
    if (!local || discovering || stopped) return
    discovering = true
    try {
      const list = await discover(raw)
      if (stopped) return
      await enqueue(() => {
        hosts = list.filter(
          (h, i) =>
            h.runtimeId !== local && list.findIndex((x) => x.runtimeId === h.runtimeId) === i
        )
        sessions = sessions.filter((c) => isLocal(c) || hostFor(c))
        return publish()
      })
    } catch {
      orca.log('Environment list unavailable')
    } finally {
      discovering = false
    }
    remotes()
  }
  function refreshBot(b: Binding) {
    if (isLocal(b)) void refresh(b.botName).catch(() => orca.log('刷新失败'))
    else {
      const h = hostFor(b)
      if (h) void remote(h, false, true)
    }
  }
  const ready = enqueue(() => publish())
  orca.panels.handle('hub.read', async (binding) => {
    const c = lookup(sessions, binding)
    if (!c || c.envOffline) return sanitizeJson({ messages: [] })
    return sanitizeJson(await readSession(route(c), c.chatId).catch(() => ({ messages: [] })))
  })
  orca.panels.handle('hub.sync', async () => {
    if (fixture || flight || !sessions.some(isLocal)) return false
    await refresh(undefined, true)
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
      const text = draftText(action.text)
      if (!c || !text || replying.has(bindingKey(c))) throw Error('Reply unavailable')
      replying.add(bindingKey(c))
      try {
        await sendMessage(route(c), c.chatId, text)
        const result = await act({ kind: 'read-session', binding: action.binding }).catch(() => {
          orca.log('标为已读失败')
          return snapshot
        })
        refreshBot(c)
        return result
      } finally {
        replying.delete(bindingKey(c))
      }
    }
    if (action.kind === 'decide') {
      const c = lookup(sessions, action.binding)
      const item = c?.needs?.items?.find((i) => i.eventId === action.eventId)
      const key = JSON.stringify([bindingKey(action.binding), action.eventId])
      if (delivered.has(key) || replying.has(key)) return snapshot
      if (!item || !c || c.stale || c.envOffline) throw Error('Decision unavailable')
      replying.add(key)
      try {
        await sendMessage(route(c), c.chatId, answer(item, action, state.settings?.language))
        delivered.add(key)
        const result = await enqueue(() => publish())
        refreshBot(c)
        return result
      } finally {
        replying.delete(key)
      }
    }
    if (action.kind === 'environment' || action.kind === 'mirror') {
      const id = action.kind === 'environment' ? action.id : action.targetEnvId
      const h = hosts.find((h) => h.id === id)
      if (!local || (!h && (action.kind === 'environment' || action.mode === 'client')))
        throw Error('Unknown host')
      if (action.kind === 'mirror') {
        if (!['off', 'hub', 'client'].includes(action.mode)) throw Error('Unknown mode')
        generation++
        syncStatus = action.mode === 'off' ? '' : 'Pending'
      }
      const result = await enqueue(() => publish(action))
      if (action.kind === 'environment' && h) void remote(h)
      else schedule()
      return result
    }
    if (action.kind === 'refresh') {
      void discoverHosts()
      void mirror()
      return refresh()
    }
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
      route(binding)
      await publish(action)
      const worktreeId = lookup(sessions, binding)?.worktreeId
      const markUnread = !!state.manualUnread?.[bindingKey(binding)]
      const remaining = activeRows(snapshot).some(
        ({ c, fresh }: { c: Session; fresh: boolean }) =>
          fresh && c.runtimeId === binding.runtimeId && c.botName === binding.botName
      )
      return { binding, follow: state.follow, worktreeId, markUnread, remaining }
    })
    const { worktreeId, markUnread, remaining } = target
    if (worktreeId && (markUnread || !remaining)) {
      // Serialize host writes independently of storage, including rapid double toggles.
      const id = target.binding.runtimeId ?? ''
      const sidebar = (sidebars.get(id) ?? Promise.resolve())
        .then(() =>
          route(target.binding)([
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
      sidebars.set(id, sidebar)
    }
    if (action.kind === 'open' || action.kind === 'open-session') {
      const b = target.binding
      if (isLocal(b)) await openChat(run, b, target.follow)
      else {
        await openChat(route(b), b, false, false)
        if (
          worktreeId?.startsWith('folder:') &&
          orca.grantedCapabilities?.includes('workspace:write')
        )
          await orca.host
            .call('workspace.open', { workspaceId: worktreeId })
            .catch(() => orca.log('Workspace unavailable'))
        if (target.follow) await followPanel(run)
      }
    }
    return snapshot
  }
  await ready
  if (fixture) return
  const sync = () => void refresh().catch(() => orca.log('刷新失败'))
  let timer: ReturnType<typeof setTimeout>
  let urgent = false
  const cheap = () => void refresh(undefined, true).catch(() => {})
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
        if (again) void again.then(cheap, cheap)
        else cheap()
      },
      urgent ? 120 : 800
    )
  })
  const poll = setInterval(() => {
    sync()
    void discoverHosts()
  }, 30000)
  const quick = setInterval(() => remotes(true), 12000)
  const retry = setInterval(() => {
    for (const h of hosts) if (circuits.get(h.runtimeId)?.retryAt) void remote(h)
  }, 1000)
  const replicate = setInterval(() => void mirror(), 15000)
  void discoverHosts().then(() => mirror())
  const tick = setInterval(
    () => void enqueue(() => publish()).catch(() => orca.log('提醒检查失败')),
    15000
  )
  stop = () => {
    stopped = true
    sub.dispose()
    clearTimeout(timer)
    clearInterval(poll)
    clearInterval(quick)
    clearInterval(retry)
    clearInterval(replicate)
    clearTimeout(syncTimer)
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
  return start(orca, cli(), undefined, true)
}
