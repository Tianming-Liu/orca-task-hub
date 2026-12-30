import { assistantHistory, resetHandshake, saidHash, clockText, nextClock, scheduleDigest, mergeManual } from './schedule'
import {
  DEFAULT_SETTINGS,
  initialState,
  validId,
  bindingKey,
  buckets,
  decodeKey,
  priorities,
  type State,
  type Environment,
  type Binding,
  type Task
} from './protocol'
import type { Run } from './cli'
// @ts-ignore Node APIs supplied by trusted-worker
import { createHash, randomUUID } from 'node:crypto'
// @ts-ignore Node APIs supplied by trusted-worker
import { deflateRawSync, inflateRawSync } from 'node:zlib'
// @ts-ignore Node APIs supplied by trusted-worker
import { Buffer } from 'node:buffer'
// @ts-ignore Node APIs supplied by trusted-worker
import { execFile } from 'node:child_process'
// @ts-ignore Node APIs supplied by trusted-worker
import { promisify } from 'node:util'
// @ts-ignore Node APIs supplied by trusted-worker
import { mkdir, realpath, readdir, readFile, writeFile, lstat } from 'node:fs/promises'
// @ts-ignore Node APIs supplied by trusted-worker
import { homedir } from 'node:os'
// @ts-ignore Node APIs supplied by trusted-worker
import { join } from 'node:path'

type Clock = [number, number, string]
type Stamp = { hlc: Clock; deletedAt?: number }
type TaskRow = Task & Stamp & { bindingHlc?: Clock }
type Pref = {
  dismissedDecisionSig?: string
  dismissedDecisionHlc?: string
  state: 'watch' | 'ignore' | 'normal'
  pinned: boolean
  title?: string
  auto?: boolean
  dismissedAutoSig?: string
  ignoredAtActivityMs?: number
}
type Read = { readSignature?: string; manualUnread: boolean }
type View = {
  workStartHour?: number
  workEndHour?: number
  rules: State['rules']
  taskSort?: string
  taskGroup?: string
}
export type Mirror = {
  sessionPrefs: Record<string, Pref & Stamp>
  readState: Record<string, Read & Stamp>
  tasksById: Record<string, TaskRow | { deletedAt: number; hlc: Clock; binding?: Binding }>
  view: Record<string, View & Stamp>
}
const tables = ['sessionPrefs', 'readState', 'tasksById', 'view'] as const
const empty = (): Mirror => ({ sessionPrefs: {}, readState: {}, tasksById: {}, view: {} })
const compare = (a: Clock, b: Clock) =>
  a[0] - b[0] || a[1] - b[1] || (a[2] > b[2] ? 1 : a[2] < b[2] ? -1 : 0)
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x))
const own = (o: object, k: string) => Object.hasOwn(o, k)
const safe = (k: string) => k && !own(Object.prototype, k)
const snapshotLimit = 128 * 1024

function validClock(value: unknown, local = false): value is Clock {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    Number.isSafeInteger(value[0]) &&
    Number.isSafeInteger(value[1]) &&
    (validId(value[2]) || (local && value[2] === 'local'))
  )
}

// A placeholder may survive in metadata even when the active runtime is already correct.
// Resolve collisions by the original stamp before assigning the replacement writer.
function repairLocal(s: State, id: string) {
  const m = s.mirror!
  let remapped = false
  const restamp = (clock: Clock): Clock =>
    clock[2] === 'local' ? [clock[0], clock[1] + 1, id] : clock
  if (s.seenClock) s.seenClock = restamp(s.seenClock)
  for (const table of tables) {
    const map: Record<string, Stamp> = m[table]
    for (const [k, v] of Object.entries(map)) {
      if (table === 'sessionPrefs' || table === 'readState') {
        const binding = decodeKey(k, id)
        if (binding.runtimeId === 'local') binding.runtimeId = id
        const next = bindingKey(binding)
        if (next !== k) {
          remapped = true
          if (!own(map, next) || compare(v.hlc, map[next].hlc) > 0) {
            map[next] = v
            v.hlc = [v.hlc[0], v.hlc[1] + 1, id]
          }
          delete map[k]
        }
      }
    }
    for (const v of Object.values(map)) v.hlc = restamp(v.hlc)
  }
  for (const task of Object.values(m.tasksById)) {
    if ('bindingHlc' in task && task.bindingHlc) task.bindingHlc = restamp(task.bindingHlc)
    if (task.binding?.runtimeId === 'local') {
      remapped = true
      const oldKey=bindingKey(task.binding)
      task.binding.runtimeId = id
      if ('id' in task && task.scheduleBindingKey === oldKey)
        task.scheduleBindingKey = bindingKey(task.binding)
      task.hlc = [task.hlc[0], task.hlc[1] + 1, id]
    }
  }
  return remapped
}

function record(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function validBinding(value: unknown, local: boolean) {
  if (!record(value)) return false
  try {
    const { runtimeId } = decodeKey(bindingKey(value as Binding))
    return validId(runtimeId) || (local && (runtimeId == null || runtimeId === 'local'))
  } catch {
    return false
  }
}
function validKey(k: string, local: boolean) {
  try {
    return validBinding(decodeKey(k), local)
  } catch {
    return false
  }
}
function signature(value: unknown) {
  try {
    return typeof value === 'string' && Array.isArray(JSON.parse(value))
  } catch {
    return false
  }
}
function validHours(a = 14, b = 22) {
  return Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a < b && b <= 24
}
const validHash = (h: unknown) => typeof h === 'string' && /^[a-f0-9]{16}$/.test(h)
function validTask(t: Task) {
  return (
    typeof t.id === 'string' &&
    safe(t.id) &&
    typeof t.title === 'string' &&
    priorities.includes(t.priority) &&
    buckets.includes(t.bucket) &&
    Number.isFinite(t.order) &&
    (t.handshakeAt == null || Number.isFinite(t.handshakeAt)) &&
    (t.handshakeState == null || ['unsent', 'waiting', 'cleared'].includes(t.handshakeState)) &&
    (t.preHandshakeFullCaptured == null || typeof t.preHandshakeFullCaptured === 'boolean') &&
    (t.currentAssistantHash == null || validHash(t.currentAssistantHash)) &&
    (t.seenAssistantHashes == null ||
      (Array.isArray(t.seenAssistantHashes) && t.seenAssistantHashes.length <= 8 &&
        t.seenAssistantHashes.every(validHash))) &&
    [t.handshakeToken, t.preHandshakeDigest, t.preHandshakeSaidHash].every(
      (x) => x == null || (typeof x === 'string' && x.length <= 64)
    ) &&
    [t.targetSlot, t.riskText, t.scheduleHlc, t.scheduleBindingKey, t.scheduleDigest].every(
      (x) => x == null || typeof x === 'string'
    ) &&
    (t.planStatus == null || ['pending', 'on_track', 'at_risk'].includes(t.planStatus)) &&
    (t.checkpoints == null ||
      (Array.isArray(t.checkpoints) &&
        t.checkpoints.length <= 8 &&
        t.checkpoints.every(
          (c) =>
            c &&
            typeof c.id === 'string' &&
            typeof c.label === 'string' &&
            Number.isFinite(c.startAt) &&
            Number.isFinite(c.endAt) &&
            c.endAt > c.startAt &&
            c.endAt - c.startAt <= 180000000 &&
            (c.auto == null || typeof c.auto === 'boolean') &&
            Array.isArray(c.items) &&
            c.items.length <= 6 &&
            c.items.every(
              (i) =>
                i &&
                typeof i.id === 'string' &&
                typeof i.text === 'string' &&
                Array.from(i.text).length <= 80 &&
                typeof i.done === 'boolean' &&
                (i.agentDone == null || typeof i.agentDone === 'boolean') &&
                (i.agentHlc == null || typeof i.agentHlc === 'string') &&
                (i.manualDone == null || typeof i.manualDone === 'boolean') &&
                (i.manualBaseDigest == null || typeof i.manualBaseDigest === 'string') &&
                (i.manualHlc == null || typeof i.manualHlc === 'string')
            )
        ))) &&
    [t.alias, t.notes, t.lastReadSignature].every((v) => v == null || typeof v === 'string') &&
    [t.targetAt, t.reminderAt].every((v) => v == null || Number.isFinite(v))
  )
}
function validRule(rule: unknown) {
  return record(rule) && typeof rule.enabled === 'boolean' && Number.isFinite(rule.timeoutMinutes)
}

// A broken row must not discard its siblings.
function cleanMirror(input: unknown, local: boolean) {
  const m = empty()
  if (!record(input)) return
  for (const table of tables) {
    const rows = input[table]
    if (!record(rows)) {
      if (!local) return
      continue
    }
    for (const [key, v] of Object.entries(rows)) {
      try {
        if (!safe(key) || !record(v) || !validClock(v.hlc, local)) throw Error()
        if (v.deletedAt != null && !Number.isFinite(v.deletedAt)) throw Error()
        if (table === 'tasksById') {
          if (v.deletedAt != null) {
            m.tasksById[key] = { hlc: v.hlc, deletedAt: v.deletedAt }
            continue
          }
          if (
            v.id !== key ||
            !validTask(v as Task) ||
            (v.binding != null && !validBinding(v.binding, local))
          )
            throw Error()
          const { bindingHlc, hlc, ...task } = v
          m.tasksById[key] = {
            ...sharedTask(task as Task),
            ...(validClock(bindingHlc, local) ? { bindingHlc } : {}),
            hlc
          }
          continue
        } else if (table === 'view') {
          if (
            !validHours(v.workStartHour, v.workEndHour) ||
            key !== 'shared' ||
            !priorities.every((p) => validRule(v.rules?.[p]))
          )
            throw Error()
        } else {
          if (!validKey(key, local)) throw Error()
          if (v.dismissedAutoSig != null && !signature(v.dismissedAutoSig)) throw Error()
          if (table === 'sessionPrefs') {
            if (
              !['normal', 'watch', 'ignore'].includes(v.state) ||
              typeof v.pinned !== 'boolean' ||
              (v.title != null && typeof v.title !== 'string') ||
              (v.ignoredAtActivityMs != null && !Number.isFinite(v.ignoredAtActivityMs))
            )
              throw Error()
            if (
              v.dismissedDecisionSig != null &&
              (typeof v.dismissedDecisionSig !== 'string' ||
                typeof v.dismissedDecisionHlc !== 'string')
            )
              throw Error()
            if (v.state === 'normal') {
              m.sessionPrefs[key] = {
                state: 'normal',
                pinned: false,
                hlc: v.hlc,
                ...(v.dismissedDecisionSig
                  ? {
                      dismissedDecisionSig: v.dismissedDecisionSig,
                      dismissedDecisionHlc: v.dismissedDecisionHlc
                    }
                  : {})
              }
              continue
            }
          } else if (
            typeof v.manualUnread !== 'boolean' ||
            (v.readSignature != null && typeof v.readSignature !== 'string')
          )
            throw Error()
        }
        const out: Record<string, Stamp> = m[table]
        out[key] = v as Stamp
      } catch {
        continue
      }
    }
  }
  if (!local) upgradeIgnore(m)
  return m
}

export function cleanState(input: State): State {
  if (!record(input)) return initialState()
  const s = copy(input)
  const defaults = initialState()
  if (s.settings && !validHours(s.settings.workStartHour, s.settings.workEndHour)) {
    s.settings = { ...s.settings, workStartHour: 14, workEndHour: 22 }
  }
  if (!record(s.rules)) s.rules = defaults.rules
  if (s.environments && !record(s.environments)) delete s.environments
  if (s.knownWriterIds && !Array.isArray(s.knownWriterIds)) delete s.knownWriterIds
  if (!record(s.runtimeAliases)) delete s.runtimeAliases
  else for (const [live, owner] of Object.entries(s.runtimeAliases))
    if (!validId(live) || !validId(owner) || live === s.localRuntimeId) delete s.runtimeAliases[live]
  if (
    s.syncConfig &&
    (!record(s.syncConfig) || !['off', 'client', 'hub'].includes(s.syncConfig.mode))
  )
    delete s.syncConfig
  if (s.hostStates && !record(s.hostStates)) delete s.hostStates
  for (const p of priorities) if (!validRule(s.rules[p])) s.rules[p] = defaults.rules[p]
  if (!Array.isArray(s.tasks)) s.tasks = []
  s.tasks = s.tasks.filter((t) => record(t) && validTask(t))
  for (const t of s.tasks) {
    // Older local snapshots kept a raw preview. Never publish that text to peers.
    const legacy = t as Task & { handshakeCleared?: boolean; preHandshakeLastSaid?: string }
    if (typeof legacy.preHandshakeLastSaid === 'string') {
      t.preHandshakeSaidHash = saidHash(legacy.preHandshakeLastSaid)
      t.handshakeState ??= legacy.handshakeCleared ? 'cleared' : 'waiting'
      t.preHandshakeDigest = t.preHandshakeDigest?.slice(0, 24) ?? 'none'
    }
    delete legacy.handshakeCleared
    delete legacy.preHandshakeLastSaid
    if (!validBinding(t.binding, true)) delete t.binding
    if (!signature(t.lastNotifiedSignature)) delete t.lastNotifiedSignature
    if (!record(t.notifiedDue)) delete t.notifiedDue
  }
  for (const name of ['watches', 'observations'] as const) {
    if (s[name] !== undefined)
      Object.assign(s, {
        [name]: Array.isArray(s[name]) ? s[name].filter((b) => validBinding(b, true)) : []
      })
  }
  for (const name of [
    'reads',
    'manualUnread',
    'manualUnreadAt',
    'ignoredAtActivityMs',
    'dismissedAutoSignatures',
    'dismissedDecisions',
    'unreadWhileActive'
  ] as const) {
    const map = s[name]
    if (!record(map)) {
      delete s[name]
      continue
    }
    for (const [k, v] of Object.entries(map)) {
      if (
        !validKey(k, true) ||
        (name === 'dismissedDecisions' &&
          (!record(v) ||
            typeof v.dismissedDecisionSig !== 'string' ||
            typeof v.dismissedDecisionHlc !== 'string')) ||
        (name === 'dismissedAutoSignatures' && !signature(v)) ||
        (name === 'reads' && typeof v !== 'string') ||
        (name === 'manualUnread' && v !== true) ||
        ((name === 'manualUnreadAt' || name === 'ignoredAtActivityMs') && !Number.isFinite(v))
      )
        delete map[k]
    }
  }
  for (const field of ['sent', 'authNotified'] as const) {
    if (s[field] !== undefined)
      s[field] = Array.isArray(s[field]) ? s[field].filter((v) => typeof v === 'string') : []
  }
  delete s.removedTasks
  if (!validClock(s.seenClock, true)) delete s.seenClock
  if (s.mirror) s.mirror = cleanMirror(s.mirror, true)
  return s
}

// Keep the first real writer ID as the permanent host namespace, including v2 slots.
// Process UUIDs are only for discovery and liveness probes.
export function resume(original: State, reported?: string) {
  const writer = validId(original.localRuntimeId) ? original.localRuntimeId : reported
  if (!validId(writer)) throw Error('Local runtime unavailable. Restart Task Hub.')
  const state = migrate(original, writer)
  if (!validId(state.machineId)) state.machineId = randomUUID()
  rememberLocal(state, reported)
  return state
}

export function migrate(original: State, id: string): State {
  if (!validId(id)) throw Error('Runtime unavailable')
  const s = cleanState(original)
  const previous = s.localRuntimeId
  if (s.mirror) {
    upgradeIgnore(s.mirror, s)
    if (repairLocal(s, id)) merge(s, [])
  }
  const key = (k: string) => {
    try {
      const b = decodeKey(k, id)
      if (b.runtimeId === previous || b.runtimeId === 'local') b.runtimeId = id
      return bindingKey(b)
    } catch {
      return k
    }
  }
  for (const name of [
    'reads',
    'manualUnread',
    'manualUnreadAt',
    'ignoredAtActivityMs',
    'dismissedAutoSignatures',
    'dismissedDecisions',
    'unreadWhileActive'
  ] as const) {
    if (s[name])
      Object.assign(s, {
        [name]: Object.fromEntries(Object.entries(s[name]!).map(([k, v]) => [key(k), v]))
      })
  }
  for (const b of [
    ...(s.watches ?? []),
    ...(s.observations ?? []),
    ...s.tasks.map((t) => t.binding)
  ])
    if (b && (!b.runtimeId || b.runtimeId === previous || b.runtimeId === 'local')) b.runtimeId = id
  for (const t of s.tasks) if (t.scheduleBindingKey) t.scheduleBindingKey = key(t.scheduleBindingKey)
  if (s.hostStates)
    s.hostStates = Object.fromEntries(
      Object.entries(s.hostStates).map(([k, v]) => {
        if (!s.mirror) return [JSON.stringify([id, k]), v]
        try {
          const [owner, workspace] = JSON.parse(k)
          return [owner === previous || owner === 'local' ? JSON.stringify([id, workspace]) : k, v]
        } catch {
          return [k, v]
        }
      })
    )
  remapReceipts(s, key)
  s.settings = { ...DEFAULT_SETTINGS, ...s.settings }
  s.localRuntimeId = id
  for (const k of Object.keys(s.dismissedAutoSignatures ?? {})) {
    ;(s.ignoredAtActivityMs ??= {})[k] ??=
      s.observations?.find((o) => bindingKey(o) === k)?.lastActivityAt ?? 0
  }
  s.syncConfig ??= { mode: 'off', targetEnvId: null }
  s.environments ??= {}
  if (s.mirror && previous === id) return copy(s)
  if (s.mirror && s.syncConfig.mode === 'hub') delete s.syncConfig.hubRepoId
  // Capture stamps the new bindings and suppresses the old keys against late replicas.
  capture(s, s.mirror ? Date.now() : 1)
  return copy(s)
}

// Accept snapshots produced before the ignore baseline moved out of readState.
function upgradeIgnore(m: Mirror, s?: State) {
  for (const [k, p] of Object.entries(m.sessionPrefs)) {
    if (p.state !== 'ignore') continue
    const old = m.readState[k] as Read & { dismissedAutoSig?: string }
    p.dismissedAutoSig ??= old?.dismissedAutoSig ?? s?.dismissedAutoSignatures?.[k] ?? '[]'
    p.ignoredAtActivityMs ??= s?.ignoredAtActivityMs?.[k] ?? p.hlc[0]
    if (s) {
      ;(s.dismissedAutoSignatures ??= {})[k] = p.dismissedAutoSig
      ;(s.ignoredAtActivityMs ??= {})[k] = p.ignoredAtActivityMs
    }
  }
  for (const r of Object.values(m.readState))
    delete (r as { dismissedAutoSig?: string }).dismissedAutoSig
}

// Only user-facing task fields travel. Notification bookkeeping stays on each host.
function sharedTask(t: Task) {
  const {
    lastNotifiedSignature,
    lastNotifiedAt,
    lastEscalatedAt,
    pendingKey,
    pendingSince,
    risk,
    bindingBaseline,
    lastParsedSig,
    notifiedRiskSig,
    notifiedDue,
    ...fields
  } = t
  return fields
}
export function capture(s: State, now: number, captureTasks = true) {
  if (!validId(s.localRuntimeId)) return false
  const m = (s.mirror ??= empty())
  const clock = nextClock(s, now)
  let changed = false
  function update<T extends object>(map: Record<string, Stamp>, k: string, value: T) {
    if (!safe(k)) return
    if (own(map, k)) {
      const { hlc, deletedAt, ...old } = map[k]
      if (deletedAt == null && JSON.stringify(old) === JSON.stringify(value)) return
    }
    map[k] = { ...value, hlc: clock }
    changed = true
  }
  const watches = new Map(s.watches?.map((w) => [bindingKey(w), w]))
  for (const k of new Set([
    ...watches.keys(),
    ...Object.keys(s.dismissedAutoSignatures ?? {}),
    ...Object.keys(s.dismissedDecisions ?? {}),
    ...Object.keys(m.sessionPrefs)
  ])) {
    const w = watches.get(k)
    const state = w ? 'watch' : s.dismissedAutoSignatures?.[k] ? 'ignore' : 'normal'
    update<Pref>(m.sessionPrefs, k, {
      state,
      pinned: !!w?.pinned,
      ...s.dismissedDecisions?.[k],
      ...(w ? { title: w.title, auto: w.auto } : {}),
      ...(state === 'ignore'
        ? {
            dismissedAutoSig: s.dismissedAutoSignatures![k],
            ignoredAtActivityMs: s.ignoredAtActivityMs?.[k] ?? 0
          }
        : {})
    })
  }
  for (const k of new Set(
    [s.reads, s.manualUnread, m.readState].flatMap((o) => Object.keys(o ?? {}))
  )) {
    update<Read>(m.readState, k, {
      readSignature: s.reads?.[k],
      manualUnread: !!s.manualUnread?.[k]
    })
  }
  if (captureTasks) {
    for (const t of s.tasks) {
      const old = m.tasksById[t.id]
      if (t.planStatus === 'on_track' || t.planStatus === 'at_risk')
        t.scheduleDigest = scheduleDigest(t)
      const row = sharedTask(t)
      if (row.binding && row.scheduleHlc && !row.scheduleBindingKey)
        row.scheduleBindingKey = bindingKey(row.binding)
      let bindingHlc = clock
      if (old && 'id' in old) {
        // Chat titles and read receipts are observations, never task edits.
        if (row.source === 'bot-session' && old.source === row.source) row.title = old.title
        if ((row.binding && bindingKey(row.binding)) === (old.binding && bindingKey(old.binding))) {
          row.lastReadSignature = old.lastReadSignature
          bindingHlc = old.bindingHlc ?? old.hlc
        }
        // Older snapshots lack bindingHlc. Upgrade only on the next explicit edit.
        const { hlc, bindingHlc: previous, ...fields } = old
        if (JSON.stringify(fields) === JSON.stringify(row)) continue
      }
      update(m.tasksById, t.id, { ...row, bindingHlc })
    }
  }
  // Only an explicit local removal creates a tombstone. An absent row is not a delete.
  for (const key of s.removedTasks ?? []) {
    if (!safe(key)) continue
    m.tasksById[key] = { hlc: clock, deletedAt: now }
    changed = true
  }
  delete s.removedTasks
  update<View>(m.view, 'shared', {
    rules: s.rules,
    workStartHour: s.settings?.workStartHour,
    workEndHour: s.settings?.workEndHour,
    taskSort: s.settings?.taskSort,
    taskGroup: s.settings?.taskGroup
  })
  return changed
}

// A new client may have watched a live UUID before seeing its first writer snapshot.
// Normalize both local and late peer records without creating a newer HLC edit.
function normalizeHosts(m: Mirror, aliases: Record<string, string>) {
  for (const rows of [m.sessionPrefs, m.readState] as Record<string, Stamp>[]) {
    for (const [key, value] of Object.entries(rows)) {
      const b = decodeKey(key)
      const owner = b.runtimeId && aliases[b.runtimeId]
      if (!validId(owner) || owner === b.runtimeId) continue
      const next = bindingKey({ ...b, runtimeId: owner })
      // The canonical row wins equal clocks regardless of slot traversal order.
      if (!rows[next] || compare(value.hlc, rows[next].hlc) > 0) rows[next] = value
      delete rows[key]
    }
  }
  for (const t of Object.values(m.tasksById)) {
    const owner = t.binding?.runtimeId && aliases[t.binding.runtimeId]
    if (t.binding && validId(owner)) t.binding.runtimeId = owner
  }
}

function remapReceipts(s: State, key: (value: string) => string) {
  if (s.authNotified) s.authNotified = [...new Set(s.authNotified.map(key))]
  if (!s.sent) return
  const receipts = s.sent.map((entry) => {
    try {
      const [session, event] = JSON.parse(entry)
      return JSON.stringify([key(session), event])
    } catch {
      return entry
    }
  })
  s.sent = [...new Set(receipts)]
}

function normalizedKey(b: Binding | undefined, aliases?: Record<string, string>) {
  if (!b) return
  const owner = b.runtimeId && aliases?.[b.runtimeId]
  return bindingKey(owner ? { ...b, runtimeId: owner } : b)
}
function validateSchedule(row: TaskRow, aliases?: Record<string, string>) {
  const key = normalizedKey(row.binding, aliases)
  let planned = key
  if (row.scheduleBindingKey) {
    try {
      planned = normalizedKey(decodeKey(row.scheduleBindingKey), aliases)
    } catch {
      planned = undefined
    }
  }
  if (
    !key ||
    key !== planned ||
    (row.bindingHlc && row.scheduleHlc && clockText(row.bindingHlc) > row.scheduleHlc)
  ) {
    delete row.checkpoints
    delete row.planStatus
    delete row.riskText
    delete row.scheduleBindingKey
    resetHandshake(row)
    delete row.handshakeAt
    delete row.scheduleDigest
    delete row.scheduleHlc
    if (row.targetSlot === 'agent_estimate') row.targetAt = null
  } else if (row.scheduleHlc) row.scheduleBindingKey = key
}
// Resolve the binding independently so a concurrent notes edit cannot undo an unlink.
function mergeTask(a: TaskRow, b: TaskRow, aliases?: Record<string, string>) {
  const stamp = compare(a.hlc, b.hlc)
  const oldOwner = a.binding?.runtimeId
  const canonicalPeer =
    oldOwner && aliases?.[oldOwner] && b.binding?.runtimeId === aliases[oldOwner]
  const winner = stamp > 0 || (stamp === 0 && !canonicalPeer) ? a : b
  const order = compare(a.bindingHlc ?? a.hlc, b.bindingHlc ?? b.hlc)
  const link = order === 0 ? winner : order > 0 ? a : b
  const result = copy(winner)
  const sameLink = normalizedKey(a.binding, aliases) === normalizedKey(b.binding, aliases)
  // A peer still reading the previous delegation cannot supersede a newer request.
  const requestOrder = (a.handshakeAt ?? 0) - (b.handshakeAt ?? 0)
  let plan = winner
  if (!sameLink) plan = link
  else if (requestOrder) plan = requestOrder > 0 ? a : b
  else if (a.scheduleHlc !== b.scheduleHlc)
    plan = (a.scheduleHlc ?? '') > (b.scheduleHlc ?? '') ? a : b
  if (result.done) {
    resetHandshake(result)
    delete result.handshakeAt
    delete result.scheduleDigest
    delete result.checkpoints
    delete result.riskText
    delete result.planStatus
  } else if (plan.scheduleHlc) {
    resetHandshake(result)
    if (plan.handshakeToken) result.handshakeToken = plan.handshakeToken
    if (plan.handshakeState) result.handshakeState = plan.handshakeState
    if (plan.preHandshakeDigest) result.preHandshakeDigest = plan.preHandshakeDigest
    if (plan.preHandshakeSaidHash) result.preHandshakeSaidHash = plan.preHandshakeSaidHash
    result.scheduleHlc = plan.scheduleHlc
    if (plan.handshakeAt != null) result.handshakeAt = plan.handshakeAt
    else delete result.handshakeAt
    if (plan.scheduleDigest) result.scheduleDigest = plan.scheduleDigest
    else delete result.scheduleDigest
    if (plan.scheduleBindingKey) result.scheduleBindingKey = plan.scheduleBindingKey
    if (plan.checkpoints) result.checkpoints = copy(plan.checkpoints)
    else delete result.checkpoints
    if (plan.riskText) result.riskText = plan.riskText
    else delete result.riskText
    if (plan.planStatus) result.planStatus = plan.planStatus
    else delete result.planStatus
    if (result.targetSlot === 'agent_estimate') result.targetAt = plan.targetAt
    const other = plan === a ? b : a
    if (plan.preHandshakeFullCaptured != null)
      result.preHandshakeFullCaptured = plan.preHandshakeFullCaptured
    if (plan.currentAssistantHash) result.currentAssistantHash = plan.currentAssistantHash
    const history = assistantHistory(
      ...(sameLink ? other.seenAssistantHashes ?? [] : []),
      ...(plan.seenAssistantHashes ?? []),
      ...(plan.currentAssistantHash ? [plan.currentAssistantHash] : [])
    )
    if (history.length) result.seenAssistantHashes = history
    const digest = plan.scheduleDigest ?? scheduleDigest(plan)
    const sameContent = digest === (other.scheduleDigest ?? scheduleDigest(other))
    const items = new Map(
      (sameLink ? other.checkpoints : [])?.flatMap((c) => c.items.map((i) => [i.id, i] as const))
    )
    for (const cp of result.checkpoints ?? [])
      for (const item of cp.items) {
        const peer = items.get(item.id)
        if (peer) mergeManual(item, peer, plan.scheduleHlc, sameContent)
      }
  }
  if (winner !== link) {
    result.bindingHlc = link.bindingHlc ?? link.hlc
    result.binding = copy(link).binding
    result.lastReadSignature = link.lastReadSignature
    result.pinned = link.pinned
    if (!link.binding && result.source === 'bot-session') {
      result.source = 'manual'
      result.title = result.alias || result.title
      delete result.alias
    }
  }
  return result
}

export function merge(s: State, others: Mirror[]) {
  const m = s.mirror!
  for (const table of tables) {
    const map: Record<string, Stamp> = m[table]
    for (const other of others) {
      for (const [key, v] of Object.entries(other[table])) {
        if (
          table === 'tasksById' &&
          own(map, key) &&
          map[key].deletedAt == null &&
          v.deletedAt == null
        )
          m.tasksById[key] = mergeTask(map[key] as TaskRow, v as TaskRow, s.runtimeAliases)
        else if (table === 'sessionPrefs' && own(map, key)) {
          const local = m.sessionPrefs[key],
            peer = other.sessionPrefs[key]
          const row = compare(peer.hlc, local.hlc) > 0 ? copy(peer) : local
          const choice =
            (peer.dismissedDecisionHlc ?? '') > (local.dismissedDecisionHlc ?? '') ? peer : local
          if (choice.dismissedDecisionSig)
            Object.assign(row, {
              dismissedDecisionSig: choice.dismissedDecisionSig,
              dismissedDecisionHlc: choice.dismissedDecisionHlc
            })
          m.sessionPrefs[key] = row
        } else if (!own(map, key) || compare(v.hlc, map[key].hlc) > 0) map[key] = copy(v)
      }
    }
    // A missing key never acknowledges a deletion, even in our own last saved slot.
    for (const v of Object.values(map))
      if (!s.seenClock || compare(v.hlc, s.seenClock) > 0) s.seenClock = v.hlc
  }
  if (s.runtimeAliases) {
    normalizeHosts(m, s.runtimeAliases)
    remapReceipts(s, (value) => {
      try {
        const b = decodeKey(value)
        const owner = b.runtimeId && s.runtimeAliases?.[b.runtimeId]
        return owner ? bindingKey({ ...b, runtimeId: owner }) : value
      } catch {
        return value
      }
    })
  }
  // Ignore may also arrive from a peer that had not yet seen this task.
  // An explicit rebind writes a later link clock and is therefore allowed.
  for (const row of Object.values(m.tasksById)) {
    if (!('id' in row) || !row.binding || row.done) continue
    const pref = m.sessionPrefs[bindingKey(row.binding)]
    if (!pref || pref.state !== 'ignore' || compare(pref.hlc, row.bindingHlc ?? row.hlc) <= 0) continue
    if (row.source === 'bot-session') {
      row.source = 'manual'
      row.title = row.alias || row.title
      delete row.alias
    }
    delete row.binding
    delete row.checkpoints
    delete row.planStatus
    delete row.riskText
    delete row.pinned
    row.lastReadSignature = ''
    row.bindingHlc = pref.hlc
  }
  for (const row of Object.values(m.tasksById))
    if ('id' in row) validateSchedule(row, s.runtimeAliases)
  const local = new Map(s.tasks.map((t) => [t.id, t]))
  s.tasks = Object.values(m.tasksById)
    .filter((t): t is TaskRow => t.deletedAt == null)
    .map(({ hlc, bindingHlc, ...t }) => {
      const read = t.binding && m.readState[bindingKey(t.binding)]
      if (read?.readSignature != null && compare(read.hlc, bindingHlc ?? hlc) > 0)
        t.lastReadSignature = read.readSignature
      const old = local.get(t.id)
      if (
        !old ||
        normalizedKey(old.binding, s.runtimeAliases) !==
          normalizedKey(t.binding, s.runtimeAliases) ||
        (!t.scheduleHlc && old.scheduleHlc)
      )
        return t
      const {
        lastNotifiedSignature,
        lastNotifiedAt,
        lastEscalatedAt,
        pendingKey,
        pendingSince,
        bindingBaseline,
        lastParsedSig,
        notifiedRiskSig,
        risk,
        notifiedDue
      } = old
      return copy({
        ...t,
        ...(old.handshakeAt === t.handshakeAt && old.handshakeToken === t.handshakeToken
          ? { bindingBaseline, lastParsedSig } : {}),
        lastNotifiedSignature,
        lastNotifiedAt,
        lastEscalatedAt,
        pendingKey,
        pendingSince,
        notifiedRiskSig,
        risk,
        notifiedDue
      })
    })
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  s.watches = []
  s.reads = {}
  s.manualUnread = {}
  s.dismissedDecisions = {}
  for (const [k, p] of Object.entries(m.sessionPrefs))
    if (p.dismissedDecisionSig && p.dismissedDecisionHlc)
      s.dismissedDecisions[k] = {
        dismissedDecisionSig: p.dismissedDecisionSig,
        dismissedDecisionHlc: p.dismissedDecisionHlc
      }
  s.dismissedAutoSignatures = {}
  s.ignoredAtActivityMs = {}
  for (const [k, p] of Object.entries(m.sessionPrefs).sort(([a], [b]) => (a < b ? -1 : 1)))
    if (p.state === 'watch') {
      const b = decodeKey(k)
      s.watches.push({
        ...b,
        title: p.title ?? b.chatId,
        pinned: p.pinned,
        ...(p.auto !== undefined ? { auto: p.auto } : {})
      })
    } else if (p.state === 'ignore') {
      s.dismissedAutoSignatures[k] = p.dismissedAutoSig!
      s.ignoredAtActivityMs[k] = p.ignoredAtActivityMs!
    }
  for (const [k, r] of Object.entries(m.readState)) {
    if (r.readSignature != null) s.reads[k] = r.readSignature
    if (r.manualUnread) {
      s.manualUnread[k] = true
      ;(s.manualUnreadAt ??= {})[k] = r.hlc[0]
    }
  }
  const v = m.view.shared
  if (v) {
    s.rules = copy(v.rules)
    s.settings = {
      language: s.settings?.language ?? 'en',
      workStartHour: v.workStartHour ?? 14,
      workEndHour: v.workEndHour ?? 22,
      taskSort: v.taskSort === 'manual' ? 'manual' : 'smart',
      taskGroup: v.taskGroup === 'priority' ? 'priority' : 'schedule'
    }
  }
}

const digest = (data: string) => createHash('sha256').update(data).digest('hex')
type Retirements = Record<string, { target: string; checksum: string }>

// A retirement is valid only alongside a durable copy of every legacy row, or
// a newer edit/tombstone for it. The original tree remains available for recovery.
function coversLegacy(merged: Mirror, legacy: Mirror, writers: Map<string, string>) {
  for (const table of tables) {
    for (const [key, row] of Object.entries(legacy[table])) {
      let current = key
      if (table === 'sessionPrefs' || table === 'readState') {
        const b = decodeKey(key)
        const owner = b.runtimeId && writers.get(b.runtimeId)
        if (owner) current = bindingKey({ ...b, runtimeId: owner })
      }
      const saved = merged[table][current]
      if (!saved || compare(saved.hlc, row.hlc) < 0) return false
    }
  }
  return true
}

type SlotMetadata = {
  machineId?: string
  verifiedHistories?: string[][]
  retiredSlots?: Retirements
}

export function encode(
  m: Mirror, writer: string, liveRuntimeId?: string, knownRuntimeIds?: string[],
  pairedHistories?: string[][], metadata: SlotMetadata = {}
) {
  slotName(writer)
  const body = JSON.stringify({ ...m, liveRuntimeId, knownRuntimeIds, pairedHistories, ...metadata })
  if (Buffer.byteLength(body) > 2097152) throw Error('128 KB')
  const data = deflateRawSync(body).toString('base64')
  const json = JSON.stringify({
    schema: 2, writer, machineId: metadata.machineId, data, checksum: digest(writer + data)
  })
  if (Buffer.byteLength(json) >= snapshotLimit) throw Error('128 KB')
  return json
}
export function decode(
  json: string, slot: string, writers?: Map<string, string>, histories?: string[][],
  metadata?: SlotMetadata
): Mirror | undefined {
  try {
    if (!json || json.length >= snapshotLimit) return
    const { schema, writer, machineId, data, checksum } = JSON.parse(json)
    if (schema !== 2 || slot !== slotName(writer) || checksum !== digest(writer + data)) return
    const m = JSON.parse(
      inflateRawSync(Buffer.from(data, 'base64'), { maxOutputLength: 2097152 }).toString()
    )
    if (machineId !== m.machineId || (machineId != null && !validId(machineId))) return
    const dataMirror = cleanMirror(m, false)
    if (metadata && dataMirror && machineId) {
      metadata.machineId = machineId
      if (record(m.retiredSlots)) metadata.retiredSlots = m.retiredSlots
      if (Array.isArray(m.verifiedHistories))
        metadata.verifiedHistories = m.verifiedHistories.slice(0, 64).filter((group: unknown) =>
          Array.isArray(group) && group.length >= 2 && group.length <= 64 && group.every(validId))
    }
    if (dataMirror && writers)
      for (const id of historyIds(m.knownRuntimeIds, m.liveRuntimeId)) writers.set(id, writer)
    if (dataMirror && histories && Array.isArray(m.pairedHistories))
      for (const group of m.pairedHistories.slice(0, 64))
        if (Array.isArray(group) && group.length >= 2 && group.length <= 64 && group.every(validId))
          histories.push(group)
    return dataMirror
  } catch {
    return
  }
}

const root = join(homedir(), '.orca', 'plugin-data', 'task-hub-sync')
const repo = join(root, 'hub-repo')
const execute = promisify(execFile)
const git = (...args: string[]) =>
  execute('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...args], { timeout: 5000 })
function slotName(id: string) {
  if (!validId(id)) throw Error('Invalid writer')
  return 'slot-' + id.slice(0, 8)
}

// Existing installations have the dedicated initial commit in the main reflog.
// Use a durable private marker too, since Git can expire old reflog entries.
export async function localHubPresent(path = repo) {
  try {
    const dir = join(path, '.git')
    if (await realpath(dir) !== dir) return false
    for (const name of ['objects', 'refs'])
      if (!(await lstat(join(dir, name))).isDirectory()) return false
    async function small(name: string) {
      const file = join(dir, name)
      const stat = await lstat(file)
      if (!stat.isFile() || stat.size > 65536 || await realpath(file) !== file) return ''
      return await readFile(file, 'utf8') as string
    }
    if ((await small('HEAD')).trim() !== 'ref: refs/heads/main') return false
    if ((await small(marker).catch(() => '')) === marker) return true
    return /^0{40} [0-9a-f]{40} Task Hub <task-hub@localhost> [0-9]+ [+-][0-9]{4}\tcommit \(initial\): Task Hub sync$/m.test(
      await small('logs/HEAD')
    )
  } catch {
    return false
  }
}

async function prepare() {
  await mkdir(repo, { recursive: true, mode: 0o700 })
  if ((await realpath(repo)) !== repo) throw Error('Unexpected repository path')
  if (!(await readdir(repo)).length) await git('init', '-b', 'main')
  if ((await git('rev-parse', '--show-toplevel')).stdout.trim() !== repo)
    throw Error('Unexpected repository')
  if ((await git('rev-list', '--all', '--count')).stdout.trim() === '0')
    await git(
      '-c',
      'user.name=Task Hub',
      '-c',
      'user.email=task-hub@localhost',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'Task Hub sync'
    )
}
async function provision(writer: string) {
  const name = slotName(writer)
  const dir = join(root, 'slots', name)
  if ((await git('worktree', 'list', '--porcelain')).stdout.split('\n').includes('worktree ' + dir))
    return
  await git('worktree', 'add', '-b', name, dir, 'HEAD')
}

type Tree = { id: string; branch: string; comment: string; isMainWorktree: boolean }
type Repo = { id: string; path: string; hiddenAt?: number; externalWorktreeVisibility?: string }
const marker = 'task-hub.sync.v2'
const registration = (pendingSlots: string[]) => JSON.stringify({ schema: marker, pendingSlots })
function requests(comment: string) {
  // Earlier builds stored one request directly after the marker.
  if (comment.startsWith(marker + ':')) {
    const id = comment.slice(marker.length + 1)
    if (!id || validId(id)) return new Set(id ? [id] : [])
    throw Error('Invalid slot request')
  }
  const { schema, pendingSlots } = JSON.parse(comment)
  if (schema !== marker || !Array.isArray(pendingSlots) || !pendingSlots.every(validId))
    throw Error('Invalid slot request')
  return new Set<string>(pendingSlots)
}
async function write(run: Run, tree: Tree, payload: string) {
  if (tree.comment !== payload) {
    await run(['worktree', 'set', '--worktree', 'id:' + tree.id, '--comment=' + payload, '--json'])
    tree.comment = payload
  }
}
async function show(run: Run, selector: string) {
  return (await run(['worktree', 'show', '--worktree', selector, '--json'])).worktree as Tree
}
// Orca comments have no CAS. Re-read before each union and verify after writing.
// A missing slot re-registers on every sync until its writer sees it.
async function register(run: Run, main: Tree, add: string[], done: string[]) {
  if (![...add, ...done].every(validId)) throw Error('Invalid slot request')
  const wanted = new Set(add)
  for (let i = 0; i < 3; i++) {
    const current = await show(run, 'id:' + main.id)
    const ids = requests(current.comment)
    for (const id of ids) wanted.add(id)
    for (const id of done) wanted.delete(id)
    if ([...wanted].every((id) => ids.has(id)) && !done.some((id) => ids.has(id))) return
    await write(run, current, registration([...wanted].sort()))
    const after = requests((await show(run, 'id:' + main.id)).comment)
    if ([...wanted].every((id) => after.has(id)) && !done.some((id) => after.has(id))) return
    for (const id of after) wanted.add(id)
  }
  throw Error('Pending')
}

const placeholder = (writer: string) => JSON.stringify({ schema: 2, writer, uninitialized: true })
function pendingWriter(comment: string, branch: string) {
  try {
    const { writer } = JSON.parse(comment)
    return branch === slotName(writer) && comment === placeholder(writer) ? writer : undefined
  } catch {
    return undefined
  }
}

export async function confirmSlot(run: Run, writer: string) {
  const name = slotName(writer)
  const selector = 'path:' + join(root, 'slots', name)
  for (let attempt = 0; attempt < 3; attempt++) {
    const tree = await show(run, selector).catch(() => undefined)
    if (tree?.branch?.replace(/^refs\/heads\//, '') === name) {
      if (!tree.comment) await write(run, tree, placeholder(writer))
      const confirmed = await show(run, 'id:' + tree.id)
      if (pendingWriter(confirmed.comment, name) === writer) return confirmed
      if (decode(confirmed.comment, name) && JSON.parse(confirmed.comment).writer === writer)
        return confirmed
      throw Error('Slot conflict')
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)))
  }
}

export async function slots(run: Run, writer: string, hub: boolean, expected?: string, identity?: State) {
  slotName(writer)
  const repos = (await run(['repo', 'list', '--json'])).repos as Repo[]
  const candidates = repos.filter((r) =>
    hub
      ? r.path === repo
      : r.hiddenAt && r.path.endsWith('/.orca/plugin-data/task-hub-sync/hub-repo')
  )
  if (candidates.length > 1) throw Error('Ambiguous hub')
  let project = candidates[0]
  if (hub) {
    await prepare()
    if (!project) project = (await run(['repo', 'add', '--path', repo, '--json'])).repo as Repo
    if (!project.hiddenAt) await run(['repo', 'hide', '--repo', 'id:' + project.id, '--json'])
    if (project.externalWorktreeVisibility !== 'show')
      await run([
        'repo',
        'set',
        '--repo',
        'id:' + project.id,
        '--external-worktree-visibility',
        'show',
        '--json'
      ])
  }
  if (!project) throw Error('Hub unavailable')
  if (expected && project.id !== expected) throw Error('Repository changed')
  const result = await readSlots(run, writer, hub, project.id, identity)
  if (hub) {
    const dir = join(repo, '.git')
    if (await realpath(dir) !== dir) throw Error('Unexpected Git directory')
    await writeFile(join(dir, marker), marker, { flag: 'wx', mode: 0o600 })
      .catch((error: { code: string }) => { if (error.code !== 'EEXIST') throw error })
  }
  return result
}

// Separate provisioning from snapshot I/O so migrations can run entirely in memory.
export async function readSlots(run: Run, writer: string, hub: boolean, repoId: string, identity?: State) {
  const name = slotName(writer)
  const list = await run(['worktree', 'list', '--repo', 'id:' + repoId, '--json'])
  if (list.truncated) throw Error('Incomplete hub')
  const trees = list.worktrees as Tree[]
  const main = trees.find((t) => t.isMainWorktree)
  if (!main) throw Error('Missing main')
  if (hub && !main.comment) await write(run, main, registration([]))
  const queue = requests(main.comment)
  const peers: Mirror[] = []
  const snapshots = new Map<string, { data: Mirror; checksum: string; meta: SlotMetadata }>()
  const machines = new Map<string, string>()
  const verified: string[][] = []
  if (validId(identity?.machineId)) machines.set(writer, identity.machineId)
  if (identity) verified.push(...installationHistories(identity.environments))
  const owners = new Set([writer])
  const histories: string[][] = []
  const claims = new Map<string, Set<string>>()
  let ownSlot: Tree | undefined
  const indexed = new Set<string>()
  for (const tree of trees) {
    const branch = tree.branch?.replace(/^refs\/heads\//, '')
    if (!/^slot-[a-zA-Z0-9][a-zA-Z0-9_-]{0,7}$/.test(branch)) continue
    indexed.add(branch)
    const pending = pendingWriter(tree.comment, branch)
    if (pending) {
      owners.add(pending)
      if (pending === writer) ownSlot = tree
      continue
    }
    const direct = new Map<string, string>()
    const meta: SlotMetadata = {}
    const data = decode(tree.comment, branch, direct, histories, meta)
    if (data) {
      const { writer: owner, checksum } = JSON.parse(tree.comment)
      if (meta.machineId) {
        if (machines.has(owner) && machines.get(owner) !== meta.machineId) throw Error('Slot conflict')
        machines.set(owner, meta.machineId)
        verified.push(...(meta.verifiedHistories ?? []))
        verified.push([...direct.keys(), owner])
      }
      snapshots.set(owner, { data, checksum, meta })
      owners.add(owner)
      if (branch === name && owner === writer) ownSlot = tree
      for (const [id, owner] of direct) {
        if (!claims.has(id)) claims.set(id, new Set())
        claims.get(id)!.add(owner)
      }
    }
  }
  // Resolve evidence only after enumerating every independent slot. A peer can
  // identify an orphan, but cannot redirect a writer or override its own history.
  const writers = new Map<string, string>()
  for (const id of owners) writers.set(id, id)
  for (const [id, candidates] of claims)
    if (!indexed.has(slotName(id)) && !owners.has(id) && candidates.size === 1)
      writers.set(id, [...candidates][0])
  const indirect = new Map<string, Set<string>>()
  for (const group of histories) {
    const targets = new Set(group.flatMap((id) => writers.get(id) ?? []))
    if (targets.size !== 1) continue
    const [owner] = targets
    for (const id of group) {
      if (writers.has(id) || claims.has(id) || indexed.has(slotName(id))) continue
      if (!indirect.has(id)) indirect.set(id, new Set())
      indirect.get(id)!.add(owner)
    }
  }
  for (const [id, candidates] of indirect)
    if (candidates.size === 1) writers.set(id, [...candidates][0])
  // A v2 branch alone is not proof of a distinct installation. Upgrade verified
  // histories before importing rows, including the current writer's first save.
  if (identity) verified.push([...historyIds(identity.knownLocalRuntimeIds), writer])
  const byMachine = new Map<string, string[]>()
  for (const [id, machine] of machines) {
    if (!byMachine.has(machine)) byMachine.set(machine, [])
    byMachine.get(machine)!.push(id)
  }
  for (const ids of byMachine.values()) {
    ids.sort()
    for (const id of ids) writers.set(id, ids[0])
  }

  // Collect against the unchanged writer map. Each machine now has one canonical
  // writer, so two distinct candidates mean the legacy key must stay independent.
  const candidates = new Map<string, Set<string>>()
  const legacyGroups: string[][] = []
  const claim = (id: string, target: string) => {
    if (!candidates.has(id)) candidates.set(id, new Set())
    candidates.get(id)!.add(target)
  }
  for (const group of verified) {
    const ids = [...new Set(group.map((id) => writers.get(id) ?? id))]
    const active = ids.filter((id) => machines.has(id))
    if (!active.length) legacyGroups.push(ids)
    for (const id of ids) {
      if (machines.has(id)) continue
      for (const target of active) claim(id, target)
    }
  }
  const retired: Retirements = {}
  for (const { meta, data } of snapshots.values()) {
    for (const [id, entry] of Object.entries(meta.retiredSlots ?? {})) {
      const old = snapshots.get(id)
      if (!old || old.meta.machineId || !entry || old.checksum !== entry.checksum ||
          !machines.has(entry.target) || machines.has(id)) continue
      const aliases = new Map(writers).set(id, entry.target)
      if (!coversLegacy(data, old.data, aliases)) continue
      claim(id, writers.get(entry.target)!)
      retired[id] = entry
    }
  }
  for (const [id, targets] of candidates) {
    if (targets.size !== 1) {
      delete retired[id]
      continue
    }
    writers.set(id, [...targets][0])
    if (retired[id]) indexed.delete(slotName(id))
  }
  // A paired server may have no Task Hub writer at all. Collect its ordered
  // history separately so traversal order cannot resolve competing claims.
  const unowned = new Map<string, Set<string>>()
  for (const group of legacyGroups) {
    const eligible = group.filter((id) => (candidates.get(id)?.size ?? 0) <= 1)
    const ids = [...new Set(eligible.map((id) => writers.get(id) ?? id))]
    const active = ids.filter((id) => machines.has(id))
    if (active.length > 1) continue
    const target = active[0] ?? ids.filter((id) => owners.has(id)).at(-1)
    if (!target) {
      if (group.some(id => writers.has(id) || indexed.has(slotName(id)) ||
          claims.has(id) || indirect.has(id) || candidates.has(id))) continue
      const latest = group.at(-1)!
      for (const id of group) {
        if (id === latest) continue
        if (!unowned.has(id)) unowned.set(id, new Set())
        unowned.get(id)!.add(latest)
      }
      continue
    }
    for (const id of ids) if (!machines.has(id)) writers.set(id, target)
  }
  // Resolve successive rotations only along unambiguous, acyclic paths.
  for (const id of unowned.keys()) {
    const path = new Set<string>()
    let target = id
    while (!path.has(target) && unowned.get(target)?.size === 1) {
      path.add(target)
      target = unowned.get(target)!.values().next().value!
    }
    if (!unowned.has(target) && !writers.has(target)) writers.set(id, target)
  }
  // A direct runtime claim may itself point at a writer just canonicalized above.
  for (const [id, target] of writers) {
    let owner = target
    while (writers.has(owner) && writers.get(owner) !== owner) owner = writers.get(owner)!
    writers.set(id, owner)
  }
  const pendingRetirement: Retirements = {}
  for (const [id, row] of snapshots) {
    if (retired[id]) continue
    if (tables.some((table) => Object.keys(row.data[table]).length)) peers.push(row.data)
    const target = writers.get(id)
    if (hub && target && id !== target && machines.has(target) && !row.meta.machineId)
      pendingRetirement[id] = { target, checksum: row.checksum }
  }
  // Provisioning must never delay importing replicas or advancing the local clock.
  return {
    peers,
    writers,
    repoId,
    get count() {
      return indexed.size
    },
    async save(
      m: Mirror, liveRuntimeId?: string, knownRuntimeIds?: string[], environments?: State['environments']
    ) {
      // Export only observed IDs from the same pairing, never installation IDs,
      // environment names or an unverified transitive runtimeAliases table.
      const groups = new Map<string, string[]>()
      for (const [id, config] of Object.entries(environments ?? {})) {
        const group = validId(config?.installationId) ? 'installation:' + config.installationId : 'env:' + id
        groups.set(group, historyIds(groups.get(group), ...historyIds(config?.seenRuntimeIds)))
      }
      const paired = [...groups.values()].filter((ids) => ids.length > 1).slice(0, 64)
      // Publish the retirement ledger in the same checked snapshot as the merged
      // data. A failed write leaves the legacy slot live. Changed checksums reimport.
      const ledger = hub ? { ...retired, ...pendingRetirement } : {}
      for (const id of Object.keys(ledger))
        if (!coversLegacy(m, snapshots.get(id)!.data, writers))
          throw Error('Legacy slot not merged')
      const snapshot = () =>
        encode(m, writer, liveRuntimeId, knownRuntimeIds, paired.length ? paired : undefined, {
          machineId: identity?.machineId,
          verifiedHistories: identity?.machineId ? installationHistories(environments) : undefined,
          retiredSlots: hub && Object.keys(ledger).length ? ledger : undefined
        })
      if (hub) {
        if (!ownSlot) {
          await provision(writer)
          ownSlot = await confirmSlot(run, writer)
          if (ownSlot) indexed.add(name)
        }
        if (ownSlot) {
          await write(run, ownSlot, snapshot())
          if (identity?.machineId)
            for (const id of Object.keys(pendingRetirement)) indexed.delete(slotName(id))
        }
        const done: string[] = []
        for (const request of queue) {
          try {
            await provision(request)
            if (await confirmSlot(run, request)) {
              done.push(request)
              indexed.add(slotName(request))
            }
          } catch {
            // Keep this request for retry without starving other writers.
          }
        }
        if (done.length) await register(run, main, [], done)
        return !!ownSlot
      } else if (!ownSlot) await register(run, main, [writer], [])
      if (!ownSlot) return false
      await write(run, ownSlot, snapshot())
      return true
    }
  }
}

function installationHistories(environments: State['environments']) {
  const groups = new Map<string, string[]>()
  for (const config of Object.values(environments ?? {})) {
    const key = config?.installationId
    if (!validId(key)) continue
    groups.set(key, historyIds(groups.get(key), config.runtimeId, ...historyIds(config.seenRuntimeIds)))
  }
  return [...groups.values()].filter((ids) => ids.length > 1).slice(0, 64)
}

function historyIds(previous: unknown, ...ids: unknown[]) {
  const all = [...(Array.isArray(previous) ? previous : []), ...ids].filter(validId)
  return [...new Set(all.reverse())].slice(0, 64).reverse()
}

export function rememberLocal(s: State, live?: string) {
  s.knownLocalRuntimeIds = historyIds(s.knownLocalRuntimeIds ?? [s.localRuntimeId], live)
  if (!s.localRuntimeId) return
  for (const id of s.knownLocalRuntimeIds)
    if (id !== s.localRuntimeId && !s.knownWriterIds?.includes(id))
      (s.runtimeAliases ??= {})[id] = s.localRuntimeId
}

// Link histories in both directions. Slot writers outrank provisional discovery IDs,
// and the local writer always owns its own namespace, even before the first upload.
export function reconcileHosts(s: State, hosts: Environment[], writers = new Map<string, string>()) {
  const configs = (s.environments ??= {})
  const owners = new Set(Array.isArray(s.knownWriterIds) ? s.knownWriterIds.filter(validId) : [])
  if (s.localRuntimeId) owners.add(s.localRuntimeId)
  for (const [id, owner] of writers) if (id !== owner) owners.delete(id)
  for (const writer of writers.values()) owners.add(writer)
  s.knownWriterIds = [...owners].sort()
  const parent = new Map<string, string>()
  function root(id: string): string {
    let current = id
    while (parent.has(current)) current = parent.get(current)!
    if (id !== current) parent.set(id, current)
    return current
  }
  function link(id: string, owner: string) {
    const from = root(id)
    const to = root(owner)
    if (from === to || (owners.has(from) && owners.has(to))) return
    if (owners.has(from)) parent.set(to, from)
    else parent.set(from, to)
  }
  for (const [live, writer] of writers) link(live, writer)
  for (const [id, owner] of Object.entries(s.runtimeAliases ?? {})) link(id, owner)
  if (s.localRuntimeId)
    for (const id of historyIds(s.knownLocalRuntimeIds)) link(id, s.localRuntimeId)
  for (const h of hosts) {
    const live = h.liveRuntimeId ?? h.runtimeId
    const prior = configs[h.id]
    const replaced = prior?.installationId && h.installationId && prior.installationId !== h.installationId
    // A positive installation change is different from a missing discovery field.
    if (replaced && s.syncConfig?.mode === 'client' && s.syncConfig.targetEnvId === h.id)
      s.syncConfig = { mode: 'off', targetEnvId: null }
    const config = replaced || !prior ? { enabled: false } : prior
    if (config.disabled) config.enabled = false
    configs[h.id] = config
    config.installationId = h.installationId ?? config.installationId
    config.runtimeId ??= live
    // Missing metadata is not a rotation back to the pairing placeholder.
    const previous = config.seenRuntimeIds ?? [config.runtimeId]
    config.seenRuntimeIds = live === h.id
      ? historyIds([h.id, ...historyIds(previous).filter(id => id !== h.id).slice(-63)])
      : historyIds(previous, live)
  }
  const installations = new Map<string, string>()
  for (const config of Object.values(configs)) {
    if (!validId(config?.runtimeId)) continue
    const owner = config.runtimeId
    for (const id of historyIds(config.seenRuntimeIds)) link(id, owner)
    if (validId(config.installationId)) {
      link(owner, installations.get(config.installationId) ?? owner)
      installations.set(config.installationId, owner)
    }
  }
  // Older clients sometimes kept a process UUID in the environment selector
  // while already tracking the newer UUID separately. Retain both before migration.
  const cfg = s.syncConfig
  if (cfg?.mode === 'client' && validId(cfg.targetEnvId)) {
    const selector = cfg.targetEnvId
    const runtime = cfg.targetRuntimeId
    const match = hosts.find((h) => h.id === selector) ??
      hosts.find((h) => configs[h.id].installationId === selector) ??
      hosts.find((h) => root(h.runtimeId) === root(selector)) ??
      hosts.find((h) => validId(runtime) && root(h.runtimeId) === root(runtime))
    if (match) {
      const config = configs[match.id]
      const legacy = selector !== match.id && selector !== config.installationId ? selector : runtime
      if (validId(legacy) && !config.seenRuntimeIds?.includes(legacy) &&
          root(legacy) !== s.localRuntimeId && !configs[legacy] &&
          !hosts.some((h) => h.id !== match.id && root(h.runtimeId) === root(legacy))) {
        config.seenRuntimeIds = historyIds(config.seenRuntimeIds, legacy)
        link(legacy, match.runtimeId)
      }
      cfg.targetEnvId = match.id
    }
  }
  const canonical = root
  const aliases: Record<string, string> = {}
  for (const id of [...parent.keys(), ...parent.values()]) {
    const owner = canonical(id)
    if (owner !== id) aliases[id] = owner
  }
  s.runtimeAliases = aliases
  for (const config of Object.values(configs))
    if (validId(config?.runtimeId)) config.runtimeId = canonical(config.runtimeId)
  const resolved = hosts.map((h) => ({
    ...h,
    liveRuntimeId: h.liveRuntimeId ?? h.runtimeId,
    runtimeId: canonical(h.liveRuntimeId ?? h.runtimeId)
  }))
  if (cfg?.mode === 'client') {
    const host = resolved.find((h) => h.id === cfg.targetEnvId)
    if (host) cfg.targetRuntimeId = host.runtimeId
  }
  return resolved
}
