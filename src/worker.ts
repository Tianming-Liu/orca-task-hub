import {
  eligibleReply,
  captureBaseline,
  fullMsgHash,
  assistantHistory,
  scheduleDigest,
  hash,
  parsePlan,
  parseTriggerSig,
  nextClock,
  clockText,
  reconcileItems,
  shortId,
  handshake,
  statusText
} from './schedule'
// @ts-ignore Shared browser module
import { draftText } from './envelope.js'
// @ts-ignore Shared with the panel so sidebar clearing follows the visible session list.
import { activeRows } from './panel-view.js'
import { answer } from './decisions'
import type { OrcaWorkerApi } from 'orca/worker'
import { localHubPresent, cleanState, capture, resume, merge, slots, rememberLocal, reconcileHosts, type Mirror } from './sync'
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
  remoteSessions,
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

export function resolveHost(h: Environment, state: State): Environment {
  const prior = state.environments?.[h.id]
  const same = !h.installationId || !prior?.installationId || h.installationId === prior.installationId
  const known = (same && prior?.runtimeId) || state.runtimeAliases?.[h.runtimeId]
  return { ...h, liveRuntimeId: h.runtimeId, runtimeId: validId(known) ? known : h.runtimeId }
}

let stop: (() => void) | undefined
export function deactivate() {
  stop?.()
}

export async function start(
  orca: OrcaWorkerApi,
  raw: Run,
  fixture?: Session[],
  production = false,
  detectHub?: () => Promise<boolean>
) {
  const run = production ? scoped(raw, 'local') : raw
  let state = ((await orca.storage.get('hub')) as State | null) ?? initialState()
  let reported: string | undefined
  if (production) {
    reported = await run(['status', '--json'], 2000)
      .then(runtime)
      .catch(() => undefined)
    if (!state.mirror && (await orca.storage.get('hub.v1.backup')) == null) {
      const original = await orca.storage.get('hub')
      if (original) await orca.storage.set('hub.v1.backup', original)
    }
    state = resume(state, reported)
    await orca.storage.set('hub', JSON.parse(JSON.stringify(state)))
  }
  if (!production) state = cleanState(state)
  const local = state.localRuntimeId
  let hosts: Environment[] = []
  // Picker demand is transient. Old per-host preferences never schedule polling.
  let pickerHost = ''
  let pickerUntil = 0
  let pickerGeneration = 0
  function boundIds(source: State) {
    const ids = new Set<string>()
    const add = (b: Binding) => {
      const id = canonical(b, source).runtimeId
      if (id && id !== local) ids.add(id)
    }
    for (const w of source.watches ?? []) add(w)
    for (const task of source.tasks) if (!task.done && task.binding) add(task.binding)
    return ids
  }
  function needed(h: Environment, source = state, ids = boundIds(source)) {
    const cfg = source.syncConfig
    return (pickerHost === h.id && pickerUntil > Date.now()) ||
      (cfg?.mode === 'client' && cfg.targetEnvId === h.id) || ids.has(h.runtimeId)
  }
  let discoveryFailed = false
  let syncStatus = state.syncConfig?.mode === 'off' ? '' : 'Pending'
  const circuits = new Map<string, Circuit>()
  const active = new Set<string>()
  const loading = new Set<string>()
  const scanErrors = new Set<string>()
  const cache = new Map<string, Session[]>()
  function canonical<T extends Binding>(b: T, source = state): T {
    const owner = b.runtimeId && source.runtimeAliases?.[b.runtimeId]
    return owner ? { ...b, runtimeId: owner } : b
  }
  const isLocal = (b: Binding) => canonical(b).runtimeId === local
  function hostFor(b: Binding) {
    const id = canonical(b).runtimeId
    return hosts.find((h) => h.runtimeId === id)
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
    return cfg?.mode === 'client' && cfg.targetEnvId === h.id
  }
  function circuitFor(id: string) {
    const circuit = circuits.get(id) ?? new Circuit()
    circuits.set(id, circuit)
    return circuit
  }
  const syncCircuit = new Circuit()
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
      if (cfg.mode === 'client' && (!target || syncCircuit.retryAt > Date.now())) throw Error('Offline')
      if (target && syncCircuit.retryAt) {
        transportFailed = true
        await syncCircuit.probe(scoped(raw, target.id), target.liveRuntimeId === target.id ? undefined : target.liveRuntimeId)
        transportFailed = false
      }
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
      if (!validId(reported)) {
        reported = await run(['status', '--json'], 2000).then(runtime)
        await enqueue(() => publish())
      }
      const slot = await slots(transport, local, cfg.mode === 'hub', cfg.hubRepoId, state)
      if (stopped || epoch !== generation) return
      const data = await enqueue(async () => {
        if (stopped || epoch !== generation) return
        await publish(undefined, undefined, slot)
        return state.mirror
      })
      if (!data || stopped || epoch !== generation) return
      const saved = await slot.save(data, reported, state.knownLocalRuntimeIds, state.environments)
      if (target && epoch === generation) syncCircuit.reset()
      if (epoch === generation) syncStatus = saved ? 'Ready · ' + slot.count : 'Pending'
    } catch (error) {
      if (transportFailed && target && epoch === generation) syncCircuit.fail()
      if (epoch === generation)
        syncStatus = error instanceof Error && error.message === '128 KB' ? '128 KB'
          : error instanceof Error && error.message === 'Hub unavailable' && target ? 'Setup' : 'Pending'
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

  // The send guard must take effect even while another publication holds the queue.
  const staleDecisionBots = new Set<string>()
  const decisionBotKey = (envId: string, bot: string) => JSON.stringify([envId, bot])
  const decisionHost = (c: Session) => isLocal(c) ? 'local' : hostFor(c)?.id
  function decisionRead(envId: string) {
    return (bot: string, success: boolean) => {
      if (stopped) return
      const key = decisionBotKey(envId, bot)
      if (success) {
        // Only a fresh session snapshot may replace an already marked decision.
        staleDecisionBots.delete(key)
        return
      }
      staleDecisionBots.add(key)
      void enqueue(async () => {
        if (stopped) return
        let changed = false
        for (const c of sessions) {
          if (c.botName !== bot || !c.needs || c.decisionStale || decisionHost(c) !== envId) continue
          c.decisionStale = true
          changed = true
        }
        if (changed) await publish()
      }).catch(() => orca.log('Decision status unavailable'))
    }
  }
  function decisionUnavailable(c: Session) {
    const envId = decisionHost(c)
    return !envId || c.decisionStale || c.stale || c.envOffline ||
      staleDecisionBots.has(decisionBotKey(envId, c.botName))
  }

  const failedReads = new Map<string, { sig: string; retryAt: number; delay: number }>()
  const reading = new Set<string>()
  type RunState = {
    running: boolean
    runEpoch: number
    settledIdleEpoch: number
    runningSig?: string
  }
  const runs = new Map<string, RunState>()
  function observe(c: Session) {
    const key = bindingKey(c)
    const run = runs.get(key) ?? { running: false, runEpoch: 0, settledIdleEpoch: 0 }
    if (c.running && !run.running) {
      run.runEpoch++
      delete run.runningSig
    }
    run.running = c.running
    runs.set(key, run)
  }
  function needsRead(t: State['tasks'][number], c: Session, run: RunState) {
    if (t.handshakeState === 'unsent') return false
    const sig = parseTriggerSig(c)
    if (c.running) return !!c.replySignature && run.runningSig !== sig
    return (
      (t.planStatus === 'pending' && t.handshakeAt != null && !t.lastParsedSig) ||
      run.settledIdleEpoch < run.runEpoch ||
      ((!!c.replySignature || t.handshakeState === 'waiting') &&
        (t.lastParsedSig ?? t.bindingBaseline) !== sig)
    )
  }
  function scan(c: Session) {
    const key = bindingKey(c)
    const run = runs.get(key)
    if (!run || c.stale || c.envOffline || reading.has(key)) return
    const epoch = run.runEpoch
    const sig = parseTriggerSig(c)
    const attempt = JSON.stringify([epoch, sig])
    const tasks = state.tasks.filter((t) => !t.done && t.binding && bindingKey(t.binding) === key)
    if (!tasks.some((t) => needsRead(t, c, run))) return
    if (!isLocal(c) && (!hostFor(c) || circuits.get(c.runtimeId!)?.retryAt)) return
    const failed = failedReads.get(key)
    if (failed?.sig === attempt && Date.now() < failed.retryAt) return
    const client = route(c)
    // Reserve the read's logical timestamp before releasing the publication queue.
    state.seenClock = nextClock(state, Date.now())
    const started = clockText(state.seenClock)
    reading.add(key)
    void readSession(client, c.chatId, true)
      .then(({ messages }) =>
        enqueue(async () => {
          const latest = lookup(sessions, c)
          if (stopped || !latest || run.runEpoch !== epoch || parseTriggerSig(latest) !== sig)
            return
          await publish(undefined, undefined, {
            reply: { key, sig, started, messages, running: c.running }
          })
          if (c.running) run.runningSig = sig
          else run.settledIdleEpoch = epoch
          failedReads.delete(key)
        })
      )
      .catch(() => {
        const delay = failed?.sig === attempt ? Math.min(failed.delay * 2, 120000) : 30000
        failedReads.set(key, { sig: attempt, retryAt: Date.now() + delay, delay })
        orca.log('Plan read failed')
      })
      .finally(() => {
        reading.delete(key)
        void enqueue(async () => {
          const latest = lookup(sessions, c)
          if (!stopped && latest && (run.runEpoch !== epoch || parseTriggerSig(latest) !== sig))
            scan(latest)
        })
      })
  }
  async function publish(
    action?: Action,
    sample?: Session[],
    changes: {
      light?: boolean
      reply?: { key:string;sig:string;messages:Transcript['messages'];running:boolean;started:string }
      peers?: Mirror[]
      repoId?: string
      writers?: Map<string, string>
      discovered?: Environment[]
    } = {}
  ) {
    const { peers, repoId, writers, discovered } = changes
    const now = Date.now()
    const next: State = JSON.parse(JSON.stringify(state))
    let nextHosts = hosts
    let nextSessions = sessions
    const moved: [string, string][] = []
    if (delivered.size) next.sent = [...delivered].slice(-500)
    if (action && 'binding' in action) action = { ...action, binding: canonical(action.binding) }
    if (action && 'edit' in action && action.edit.binding)
      action = { ...action, edit: { ...action.edit, binding: canonical(action.edit.binding) } }
    const rescan: Environment[] = []
    if (local && reported && !next.knownLocalRuntimeIds?.includes(reported))
      rememberLocal(next, reported)
    if (local && (peers || discovered)) {
      const before = nextHosts
      const resolved = reconcileHosts(next, discovered ?? nextHosts, writers)
      if (state.syncConfig?.mode === 'client' && next.syncConfig?.mode === 'off') {
        generation++
        syncStatus = ''
      }
      nextHosts = resolved.filter(
        (h, i) =>
          h.runtimeId !== local && resolved.findIndex((x) => x.runtimeId === h.runtimeId) === i
      )
      for (const h of nextHosts) {
        const old = before.find((x) => x.id === h.id)
        if (!old || old.runtimeId === h.runtimeId) continue
        moved.push([old.runtimeId, h.runtimeId])
        if (!discovered) rescan.push(h)
      }
      nextSessions = nextSessions.map((c) => canonical(c, next))
      if (peers || JSON.stringify(next.runtimeAliases) !== JSON.stringify(state.runtimeAliases))
        merge(next, peers ?? [])
      if (peers && next.syncConfig) next.syncConfig.hubRepoId = repoId
    }
    if (sample) syncReads(next, sample, snapshot?.sessions ?? [], now)
    if (action && apply(next, action, nextSessions, now) === false) return snapshot
    // Publish exactly one outcome. New bindings survive failure, re-plans retain the old task.
    let planSendFailed = false
    if (action?.kind === 'create' || action?.kind === 'edit' || action?.kind === 'replan') {
      const t = action.kind === 'create' ? next.tasks.at(-1) : next.tasks.find((x) => x.id === action.id)
      const old = state.tasks.find((x) => x.id === t?.id)
      if (t?.binding && !t.done && t.handshakeToken && t.handshakeToken !== old?.handshakeToken) {
        try {
          const tail = await readSession(route(t.binding), t.binding.chatId, true, 8)
          const prior = tail.messages.reverse().find((m) => m.role === 'assistant')
          if (prior) captureBaseline(t, prior.text, now)
        } catch {
          // An unavailable baseline leaves the stricter preview gate in place.
          orca.log('Plan baseline read failed')
        }
        try {
          await sendMessage(route(t.binding), t.binding.chatId, handshake(t, next.settings, now))
          refreshBot(t.binding)
        } catch {
          orca.log('Plan request failed')
          if (action.kind === 'replan') return { ...snapshot, planSendFailed: true }
          delete t.handshakeToken
          t.handshakeState = 'unsent'
          planSendFailed = true
        }
      }
    }
    if (action?.kind === 'mirror' && action.mode === 'client' && next.syncConfig)
      next.syncConfig.targetRuntimeId = nextHosts.find(
        (h) => h.id === action.targetEnvId
      )?.runtimeId
    if (local) {
      const ids = boundIds(next)
      const wanted = nextHosts.filter(h => needed(h, next, ids))
      const owners = new Set(wanted.map(h => h.runtimeId))
      nextSessions = nextSessions.filter(c => c.runtimeId === local || owners.has(c.runtimeId!))
      if (!discovered && (action || peers)) {
        for (const h of wanted)
          if (!needed(h) && !rescan.includes(h)) rescan.push(h)
      }
    }
    // 仅保留任务与盯盘会话的长回复基线。
    if (nextSessions.length || next.observations) {
      const bound = new Set(next.tasks.flatMap((t) => (t.binding ? [bindingKey(t.binding)] : [])))
      for (const w of next.watches ?? []) bound.add(bindingKey(w))
      const seen = new Set(nextSessions.map(bindingKey))
      const observations: NonNullable<State['observations']> = nextSessions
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
    let planned = false
    const reply = changes.reply
    if (reply) {
      const bound = next.tasks.filter(
        (t) => !t.done && t.binding && bindingKey(t.binding) === reply.key
      )
      for (const t of bound) {
        if (t.scheduleHlc && t.scheduleHlc > reply.started) continue
        if (t.handshakeState === 'unsent') continue
        if (!reply.running) {
          delete t.bindingBaseline
          t.lastParsedSig = reply.sig
        }
        const text = eligibleReply(t, reply.messages, now, bound.length === 1)
        if (!text) continue
        const plan = parsePlan(text, shortId(t), bound.length === 1, now)
        if (!plan) continue
        const statusOnly = !plan.checkpoints.length
        if (statusOnly) plan.checkpoints = t.checkpoints ?? []
        const digest = scheduleDigest(plan)
        t.currentAssistantHash = fullMsgHash(text)
        t.seenAssistantHashes = assistantHistory(...(t.seenAssistantHashes ?? []), t.currentAssistantHash)
        if (t.scheduleDigest === digest && t.handshakeState !== 'waiting') continue
        if (t.handshakeState === 'waiting') t.handshakeState = 'cleared'
        if (!statusOnly) reconcileItems(plan.checkpoints, t, reply.started)
        t.scheduleDigest = digest
        Object.assign(t, plan, {
          scheduleBindingKey: reply.key,
          scheduleHlc: reply.started,
          risk: undefined
        })
        if (t.targetSlot === 'agent_estimate') t.targetAt = plan.checkpoints.at(-1)?.endAt ?? null
        planned = true
      }
    }
    const visible = nextSessions.map((c) => {
      if (!c.needs) return c
      const decisionSig = hash(
        JSON.stringify([
          c.needs.key,
          c.needs.text,
          c.needs.items?.map((item) => [
            item.eventId,
            item.title,
            item.gist,
            item.text,
            item.decisions
          ])
        ])
      )
      c.decisionSig = decisionSig
      return next.dismissedDecisions?.[bindingKey(c)]?.dismissedDecisionSig === decisionSig
        ? { ...c, needs: undefined }
        : c
    })
    if (sample && !changes.light) for (const c of sample) if (!c.stale && !c.envOffline) observe(c)
    const pendingReads = new Set<string>()
    for (const t of next.tasks) {
      if (!t.binding || t.done) continue
      const key = bindingKey(t.binding)
      const c = lookup(nextSessions, t.binding)
      const run = runs.get(key)
      if (!run || !c || c.stale || c.envOffline || (key !== reply?.key && needsRead(t, c, run)))
        pendingReads.add(key)
    }
    const { notices, summary, urgent } = evaluate(next, visible, now, pendingReads)
    const taskEdit =
      planned ||
      (!!action &&
        [
          'check',
          'replan',
          'create',
          'edit',
          'move',
          'reorder',
          'delete',
          'toggle-pin',
          'pin',
          'unpin',
          'plan',
          'to-watch',
          'dismiss'
        ].includes(action.kind))
    const edited = local && capture(next, now, taskEdit)
    if (JSON.stringify(next) !== JSON.stringify(state))
      await orca.storage.set('hub', JSON.parse(JSON.stringify(next)))
    state = next
    hosts = nextHosts
    sessions = nextSessions
    if (peers || discovered) {
      delivered.clear()
      for (const receipt of next.sent ?? []) delivered.add(receipt)
    }
    for (const [previous, owner] of moved) {
      const rows = cache.get(previous)
      if (rows && next.runtimeAliases?.[previous] === owner)
        cache.set(
          owner,
          rows.map((c) => canonical(c))
        )
      cache.delete(previous)
    }
    if (peers || discovered || action) identifyMissing()
    for (const h of rescan) void remote(h.id)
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
      discoveryFailed,
      hosts: hosts.map((h) => ({
        id: h.id,
        name: h.name,
        runtimeId: h.runtimeId,
        hostPlatform: h.hostPlatform,
        enabled: needed(h),
        loading: loading.has(h.runtimeId),
        scanError: scanErrors.has(h.runtimeId),
        offline: !!circuits.get(h.runtimeId)?.retryAt
      })),
      syncConfig: state.syncConfig,
      syncStatus,
      settings: state.settings,
      watches: state.watches,
      manualUnread: state.manualUnread,
      reads: state.reads,
      sent: state.sent,
      tasks: state.tasks,
      follow: state.follow,
      rules: state.rules,
      summary,
      urgent,
      now,
      sessions: visible,
      degraded
    })
    if (sample && !changes.light) for (const c of sample) scan(c)
    orca.panels.post('hub.changed', snapshot)
    return planSendFailed ? { ...snapshot, planSendFailed } : snapshot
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
      : syncSessions(run, prev, state.observations, onlyBot, local, false, decisionRead('local'))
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
          return publish(undefined, result.sessions, { light })
        })
      )
      .finally(() => {
        flight = undefined
      })
    return flight
  }
  const pending = new Set<string>()
  async function remote(envId: string, light = false, force = false) {
    const h = hosts.find((host) => host.id === envId)
    if (!h || stopped) return
    const id = h.runtimeId
    if (!needed(h)) return
    const circuit = circuitFor(id)
    if (active.has(id)) {
      if (force || (!light && !loading.has(id) && !circuit.retryAt)) pending.add(id)
      return
    }
    if (circuit.retryAt > Date.now()) return
    active.add(id)
    const full = !light && !circuit.retryAt
    if (full) {
      loading.add(id)
      scanErrors.delete(id)
    }
    const prev = cache.get(id) ?? []
    let sample = prev
    const client = scoped(raw, h.id)
    try {
      if (circuit.retryAt) {
        if (await circuit.probe(client, h.liveRuntimeId === h.id ? undefined : h.liveRuntimeId ?? id)) {
          pending.add(id)
          return
        }
      } else if (light) {
        // A sidebar-only poll is not a connectivity test.
        sample = await syncHosts(client, prev).catch(() => prev)
      } else {
        await enqueue(() => publish()).catch(() => orca.log('Host status unavailable'))
        const result = await remoteSessions(client, prev, state.observations, id, async (batch) => {
          await enqueue(async () => {
            if (stopped || !hosts.some((x) => x.id === h.id && x.runtimeId === id) ||
                !needed(h)) return
            // Keep existing rich state until enrichment finishes.
            const added = batch.filter((c) => !lookup(sessions, c))
            if (!added.length) return
            sessions = sessions.concat(added.map((c) => ({ ...c, envName: h.name, stale: true })))
            await publish()
          }).catch(() => orca.log('Chat preview unavailable'))
        }, decisionRead(h.id))
        if (result.partial) scanErrors.add(id)
        sample = result.sessions
        circuit.reset()
      }
    } catch {
      scanErrors.add(id)
      circuit.fail()
    } finally {
      active.delete(id)
      loading.delete(id)
      if (!stopped)
        await enqueue(() => {
          if (!hosts.some((x) => x.id === h.id && x.runtimeId === id) || stopped)
            return Promise.resolve(snapshot)
          if (!circuit.failures) cache.set(id, sample)
          if (!needed(h)) return publish()
          const rows = sample.map((c) => ({ ...c, envName: h.name, envOffline: !!circuit.retryAt }))
          sessions = [...sessions.filter((c) => c.runtimeId !== id), ...rows]
          return publish(undefined, circuit.failures ? undefined : rows, { light })
        }).catch(() => {})
      if (pending.delete(id)) {
        const current = hosts.find((x) => x.runtimeId === id)
        if (current) void remote(current.id)
      }
    }
  }
  // Key successful probes by the advertised identity and unresolved bindings.
  // A status result must not invalidate its own cooldown on the next discovery.
  const advertised = new Map<string, { runtimeId: string; installationId?: string; confirmed?: string }>()
  const probes = new Map<string, { key: string; retryAt: number }>()
  async function identify(h: Environment, missing: string[]) {
    const key = JSON.stringify([h.installationId, advertised.get(h.id)?.runtimeId, missing])
    const previous = probes.get(h.id)
    if (previous?.key === key && previous.retryAt > Date.now()) return
    const probe = { key, retryAt: Infinity }
    probes.set(h.id, probe)
    try {
      const live = runtime(await scoped(raw, h.id)(['status', '--json']))
      if (!validId(live)) throw Error('Missing runtime')
      if (live === local || live === h.liveRuntimeId) return
      await enqueue(async () => {
        if (stopped || probes.get(h.id) !== probe) return
        const entry = advertised.get(h.id)
        if (entry) entry.confirmed = live
        await publish(undefined, undefined, { discovered: hosts.map(x =>
          x.id === h.id ? { ...x, liveRuntimeId: live } : x) })
        const current = hosts.find(x => x.id === h.id)
        if (current && !active.has(current.runtimeId)) void remote(h.id)
      })
    } catch {
      probe.retryAt = Date.now() + 30000
    }
  }
  function identifyMissing() {
    const unknown = boundIds(state)
    for (const h of hosts) unknown.delete(h.runtimeId)
    const missing = [...unknown].sort()
    for (const id of probes.keys())
      if (!missing.length || !hosts.some(h => h.id === id)) probes.delete(id)
    if (missing.length) for (const h of hosts) void identify(h, missing)
  }
  function remotes(light = false) {
    for (const h of hosts) void remote(h.id, light)
  }
  let discovering: Promise<void> | undefined
  function discoverHosts() {
    if (!local || stopped) return Promise.resolve()
    return discovering ??= refreshHosts().finally(() => { discovering = undefined })
  }
  async function refreshHosts() {
    try {
      const list = await discover(raw)
      discoveryFailed = false
      if (stopped) return
      await enqueue(() => {
        for (const id of advertised.keys())
          if (!list.some(h => h.id === id)) advertised.delete(id)
        const discovered = list.map(h => {
          const prior = advertised.get(h.id)
          // A stale environment list must not undo a more recent online check.
          if (prior?.confirmed && prior.runtimeId === h.runtimeId && prior.installationId === h.installationId)
            return resolveHost({ ...h, runtimeId: prior.confirmed }, state)
          advertised.set(h.id, { runtimeId: h.runtimeId, installationId: h.installationId })
          return resolveHost(h, state)
        })
        return publish(undefined, undefined, { discovered })
      })
    } catch {
      discoveryFailed = true
      if (!stopped) await enqueue(() => publish())
      orca.log('Environment list unavailable')
    }
    remotes()
  }
  function refreshBot(b: Binding) {
    if (isLocal(b)) void refresh(b.botName).catch(() => orca.log('刷新失败'))
    else {
      const h = hostFor(b)
      if (h) void remote(h.id, false, true)
    }
  }
  const ready = enqueue(() => publish())
  orca.panels.handle('hub.read', async (binding) => {
    const target = await enqueue(async () => {
      const c = lookup(sessions, canonical(binding))
      if (c && !c.envOffline) return { run: route(c), id: c.chatId }
    })
    if (!target) return sanitizeJson({ messages: [] })
    return sanitizeJson(await readSession(target.run, target.id).catch(() => ({ messages: [] })))
  })
  orca.panels.handle('hub.sync', async (input) => {
    // An unloaded panel cannot renew the preview lease.
    if (pickerHost && input?.picker === pickerHost) pickerUntil = Date.now() + 20000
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
  const statusAt = new Map<string, number>()
  const replying = new Set<{ session: Session; event?: string }>()
  async function act(action: Action): Promise<Snapshot> {
    if (action.kind === 'create' || action.kind === 'edit' || action.kind === 'replan')
      return enqueue(() => publish(action))
    if (action.kind === 'status' || action.kind === 'reply-session' || action.kind === 'decide') {
      // Resolve old card keys and reserve the send under the same lock as mirror
      // publication. Keep slow CLI operations outside the queue.
      const event = action.kind === 'decide' ? action.eventId : undefined
      const target = await enqueue(async () => {
        const binding = canonical(action.binding)
        const key = bindingKey(binding)
        const busy = [...replying].some(
          (r) => r.event === event && bindingKey(canonical(r.session)) === key
        )
        const c = lookup(sessions, binding)
        if (action.kind === 'status' && (busy || Date.now() - (statusAt.get(key) ?? 0) < 2200))
          return
        let text: string
        if (action.kind === 'decide') {
          if (busy || delivered.has(JSON.stringify([key, event]))) return
          const item = c?.needs?.items?.find((i) => i.eventId === event)
          if (!item || !c || decisionUnavailable(c)) throw Error('Decision unavailable')
          text = answer(item, action, state.settings?.language)
        } else {
          if (action.kind === 'status') {
            const tasks = state.tasks.filter(
              (t) =>
                !t.done &&
                t.binding &&
                bindingKey(t.binding) === key &&
                (!action.taskId || t.id === action.taskId)
            )
            if (action.taskId && !tasks.length) throw Error('Task unavailable')
            text = statusText(tasks, state.settings)
          } else text = draftText(action.text)
          if (!c || !text || busy) throw Error('Reply unavailable')
        }
        const client = route(c)
        const lock = { session: c, event }
        replying.add(lock)
        return { client, lock, text }
      })
      if (!target) return snapshot
      const { client, lock, text } = target
      try {
        // A read can fail after reservation but before this continuation runs.
        if (action.kind === 'decide' && decisionUnavailable(lock.session))
          throw Error('Decision unavailable')
        await sendMessage(client, lock.session.chatId, text)
        if (action.kind === 'status') statusAt.set(bindingKey(canonical(lock.session)), Date.now())
        const result =
          action.kind === 'decide'
            ? await enqueue(() => {
                delivered.add(JSON.stringify([bindingKey(canonical(lock.session)), event]))
                return publish()
              })
            : await act({ kind: 'read-session', binding: action.binding }).catch(() => {
                orca.log('标为已读失败')
                return snapshot
              })
        refreshBot(lock.session)
        return result
      } finally {
        replying.delete(lock)
      }
    }
    if (action.kind === 'environment') {
      const request = ++pickerGeneration
      // Discovery may replace every host object while this action waits in the queue.
      const toggle = () => enqueue(async () => {
        if (request !== pickerGeneration) return snapshot
        const host = hosts.find((h) => h.id === action.id)
        if (!action.enabled) {
          if (pickerHost === action.id) pickerHost = ''
          return publish()
        }
        if (!host || !local) return
        pickerHost = action.id
        pickerUntil = Date.now() + 20000
        circuitFor(host.runtimeId).reset()
        scanErrors.delete(host.runtimeId)
        const result = await publish()
        void remote(action.id, false, true)
        return result
      })
      const result = await toggle()
      if (result) return result
      // Discovery itself publishes through this queue, so await it outside the lock.
      await discoverHosts()
      const retry = await toggle()
      if (!retry) throw Error('Unknown host')
      return retry
    }
    if (action.kind === 'mirror') {
      if (!local || (action.mode === 'client' && !hosts.some((h) => h.id === action.targetEnvId)))
        throw Error('Unknown host')
      if (!['off', 'hub', 'client'].includes(action.mode)) throw Error('Unknown mode')
      syncCircuit.reset()
      const target = hosts.find(h => h.id === action.targetEnvId)
      if (target) circuitFor(target.runtimeId).reset()
      generation++
      syncStatus = action.mode === 'off' ? '' : 'Pending'
      const result = await enqueue(() => publish(action))
      schedule()
      return result
    }
    if (action.kind === 'refresh') {
      syncCircuit.reset()
      for (const h of hosts)
        if (needed(h) && circuits.get(h.runtimeId)?.retryAt)
          circuitFor(h.runtimeId).reset()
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
        'binding' in action ? canonical(action.binding) : state.tasks.find((t) => t.id === action.id)?.binding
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
  async function autoConnect() {
    if (!detectHub || !local || state.syncConfig?.mode !== 'off' || state.localSyncPaused ||
        !(await detectHub())) return
    await enqueue(async () => {
      if (stopped || state.syncConfig?.mode !== 'off' || state.localSyncPaused) return
      generation++
      syncStatus = 'Pending'
      await publish({ kind: 'mirror', mode: 'hub', targetEnvId: null })
      schedule()
    })
  }
  const poll = setInterval(() => {
    void autoConnect().catch(() => orca.log('Panel sync detection unavailable'))
    sync()
    void discoverHosts()
  }, 30000)
  const quick = setInterval(() => remotes(true), 12000)
  const retry = setInterval(() => {
    for (const h of hosts) if (circuits.get(h.runtimeId)?.retryAt) void remote(h.id)
  }, 1000)
  const replicate = setInterval(() => void mirror(), 15000)
  void Promise.all([autoConnect(), discoverHosts()]).then(() => {
    clearTimeout(syncTimer)
    return mirror()
  }).catch(() => orca.log('Panel sync unavailable'))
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
  return start(orca, cli(), undefined, true, localHubPresent)
}
