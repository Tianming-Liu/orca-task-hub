import {
  DEFAULT_SETTINGS,
  initialState,
  validId,
  bindingKey,
  buckets,
  decodeKey,
  priorities,
  type State,
  type Binding,
  type Task
} from './protocol'
import type { Run } from './cli'
// @ts-ignore Node APIs supplied by trusted-worker
import { createHash } from 'node:crypto'
// @ts-ignore Node APIs supplied by trusted-worker
import { deflateRawSync, inflateRawSync } from 'node:zlib'
// @ts-ignore Node APIs supplied by trusted-worker
import { Buffer } from 'node:buffer'
// @ts-ignore Node APIs supplied by trusted-worker
import { execFile } from 'node:child_process'
// @ts-ignore Node APIs supplied by trusted-worker
import { promisify } from 'node:util'
// @ts-ignore Node APIs supplied by trusted-worker
import { mkdir, realpath, readdir } from 'node:fs/promises'
// @ts-ignore Node APIs supplied by trusted-worker
import { homedir } from 'node:os'
// @ts-ignore Node APIs supplied by trusted-worker
import { join } from 'node:path'

type Clock = [number, number, string]
type Stamp = { hlc: Clock; deletedAt?: number }
type Pref = {
  state: 'watch' | 'ignore' | 'normal'
  pinned: boolean
  title?: string
  auto?: boolean
  dismissedAutoSig?: string
  ignoredAtActivityMs?: number
}
type Read = { readSignature?: string; manualUnread: boolean }
type View = { rules: State['rules']; taskSort?: string; taskGroup?: string }
export type Mirror = {
  sessionPrefs: Record<string, Pref & Stamp>
  readState: Record<string, Read & Stamp>
  tasksById: Record<string, (Task & Stamp) | { deletedAt: number; hlc: Clock; binding?: Binding }>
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
    if (task.binding?.runtimeId === 'local') {
      remapped = true
      task.binding.runtimeId = id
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
function validTask(t: Task) {
  return (
    typeof t.id === 'string' &&
    safe(t.id) &&
    typeof t.title === 'string' &&
    priorities.includes(t.priority) &&
    buckets.includes(t.bucket) &&
    Number.isFinite(t.order) &&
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
          m.tasksById[key] = { ...sharedTask(v as Task), hlc: v.hlc }
          continue
        } else if (table === 'view') {
          if (key !== 'shared' || !priorities.every((p) => validRule(v.rules?.[p]))) throw Error()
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
            if (v.state === 'normal') {
              m.sessionPrefs[key] = { state: 'normal', pinned: false, hlc: v.hlc }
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
  if (!record(s.rules)) s.rules = defaults.rules
  if (s.environments && !record(s.environments)) delete s.environments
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
  s.authNotified = s.authNotified?.map(key)
  s.sent = s.sent?.map((entry) => {
    try {
      const [k, event] = JSON.parse(entry)
      return JSON.stringify([key(k), event])
    } catch {
      return entry
    }
  })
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
    notifiedDue,
    ...fields
  } = t
  return fields
}
export function capture(s: State, now: number) {
  if (!validId(s.localRuntimeId)) return false
  const m = (s.mirror ??= empty())
  let clock: Clock = [now, 0, s.localRuntimeId]
  const seen = s.seenClock
  if (seen && seen[0] >= now) clock = [seen[0], seen[1] + 1, s.localRuntimeId]
  for (const table of tables)
    for (const { hlc } of Object.values(m[table])) {
      if (hlc[0] >= clock[0] && (hlc[0] > clock[0] || hlc[1] >= clock[1]))
        clock = [hlc[0], hlc[1] + 1, s.localRuntimeId]
    }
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
    ...Object.keys(m.sessionPrefs)
  ])) {
    const w = watches.get(k)
    const state = w ? 'watch' : s.dismissedAutoSignatures?.[k] ? 'ignore' : 'normal'
    update<Pref>(m.sessionPrefs, k, {
      state,
      pinned: !!w?.pinned,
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
  for (const t of s.tasks) update<Task>(m.tasksById, t.id, sharedTask(t))
  // Only an explicit local removal creates a tombstone. An absent row is not a delete.
  for (const key of s.removedTasks ?? []) {
    if (!safe(key)) continue
    m.tasksById[key] = { hlc: clock, deletedAt: now }
    changed = true
  }
  delete s.removedTasks
  update<View>(m.view, 'shared', {
    rules: s.rules,
    taskSort: s.settings?.taskSort,
    taskGroup: s.settings?.taskGroup
  })
  return changed
}

export function merge(s: State, others: Mirror[]) {
  const m = s.mirror!
  for (const table of tables) {
    const map: Record<string, Stamp> = m[table]
    for (const other of others) {
      for (const [key, v] of Object.entries(other[table])) {
        if (!own(map, key) || compare(v.hlc, map[key].hlc) > 0) map[key] = copy(v)
      }
    }
    // A missing key never acknowledges a deletion, even in our own last saved slot.
    for (const v of Object.values(map))
      if (!s.seenClock || compare(v.hlc, s.seenClock) > 0) s.seenClock = v.hlc
  }
  const local = new Map(s.tasks.map((t) => [t.id, t]))
  s.tasks = Object.values(m.tasksById)
    .filter((t): t is Task & Stamp => t.deletedAt == null)
    .map(({ hlc, ...t }) => {
      const old = local.get(t.id)
      if (!old) return t
      const {
        lastNotifiedSignature,
        lastNotifiedAt,
        lastEscalatedAt,
        pendingKey,
        pendingSince,
        notifiedDue
      } = old
      return copy({
        ...t,
        lastNotifiedSignature,
        lastNotifiedAt,
        lastEscalatedAt,
        pendingKey,
        pendingSince,
        notifiedDue
      })
    })
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  s.watches = []
  s.reads = {}
  s.manualUnread = {}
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
      taskSort: v.taskSort === 'manual' ? 'manual' : 'smart',
      taskGroup: v.taskGroup === 'priority' ? 'priority' : 'schedule'
    }
  }
}

const digest = (data: string) => createHash('sha256').update(data).digest('hex')
export function encode(m: Mirror, writer: string) {
  slotName(writer)
  const body = JSON.stringify(m)
  if (Buffer.byteLength(body) > 2097152) throw Error('128 KB')
  const data = deflateRawSync(body).toString('base64')
  const json = JSON.stringify({ schema: 2, writer, data, checksum: digest(writer + data) })
  if (Buffer.byteLength(json) >= snapshotLimit) throw Error('128 KB')
  return json
}
export function decode(json: string, slot: string): Mirror | undefined {
  try {
    if (!json || json.length >= snapshotLimit) return
    const { schema, writer, data, checksum } = JSON.parse(json)
    if (schema !== 2 || slot !== slotName(writer) || checksum !== digest(writer + data)) return
    const m = JSON.parse(
      inflateRawSync(Buffer.from(data, 'base64'), { maxOutputLength: 2097152 }).toString()
    )
    return cleanMirror(m, false)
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

export async function slots(run: Run, writer: string, hub: boolean, expected?: string) {
  const name = slotName(writer)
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
  if (!project || (expected && project.id !== expected)) throw Error('Hub unavailable')
  const list = await run(['worktree', 'list', '--repo', 'id:' + project.id, '--json'])
  if (list.truncated) throw Error('Incomplete hub')
  const trees = list.worktrees as Tree[]
  const main = trees.find((t) => t.isMainWorktree)
  if (!main) throw Error('Missing main')
  if (hub && !main.comment) await write(run, main, registration([]))
  const queue = requests(main.comment)
  const peers: Mirror[] = []
  let ownSlot: Tree | undefined
  const indexed = new Set<string>()
  for (const tree of trees) {
    const branch = tree.branch?.replace(/^refs\/heads\//, '')
    if (!/^slot-[a-zA-Z0-9][a-zA-Z0-9_-]{0,7}$/.test(branch)) continue
    indexed.add(branch)
    const pending = pendingWriter(tree.comment, branch)
    if (pending) {
      if (pending === writer) ownSlot = tree
      continue
    }
    const data = decode(tree.comment, branch)
    if (data) {
      // Earlier hubs used a fully empty encoded mirror to reserve a slot.
      if (tables.some((table) => Object.keys(data[table]).length)) peers.push(data)
    }
    if (branch === name && data && JSON.parse(tree.comment).writer === writer) ownSlot = tree
  }
  // Provisioning must never delay importing replicas or advancing the local clock.
  return {
    peers,
    repoId: project.id,
    get count() {
      return indexed.size
    },
    async save(m: Mirror) {
      if (hub) {
        if (!ownSlot) {
          await provision(writer)
          ownSlot = await confirmSlot(run, writer)
          if (ownSlot) indexed.add(name)
        }
        if (ownSlot) await write(run, ownSlot, encode(m, writer))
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
      await write(run, ownSlot, encode(m, writer))
      return true
    }
  }
}
