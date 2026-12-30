import { assert, test, mockHost, mountWorker } from 'orca/testing'
// @ts-ignore Shared panel model
import { activeRows } from './panel-view.js'
// @ts-ignore Node test APIs
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from 'node:fs/promises'
// @ts-ignore Node test APIs
import { tmpdir } from 'node:os'
// @ts-ignore Node test APIs
import { join } from 'node:path'
import { localHubPresent, capture, readSlots, reconcileHosts, resume, migrate, merge, decode, encode, slots, confirmSlot } from './sync'
import { apply, evaluate } from './model'
import {
  bindingKey,
  decodeKey,
  initialState,
  type State,
  type Session,
  type Action
} from './protocol'
import { Circuit, scoped, openChat, sendMessage, discover, syncSessions, type Run } from './cli'
import { start, deactivate, resolveHost } from './worker'

const binding = { runtimeId: 'A', botName: 'Studio', chatId: 'one' }
const chat: Session = {
  ...binding,
  title: 'Review',
  lastSaid: 'Hello',
  lastAsked: '',
  lastActivityAt: 1,
  replySignature: 'response',
  running: false
}
const other = { ...binding, runtimeId: 'B' }
const old = { botName: 'Studio', chatId: 'one' }
const key = bindingKey(old)
const archive: State = {
  ...initialState(),
  watches: [{ ...old, title: 'Review', pinned: true }],
  reads: { [key]: 'response' },
  manualUnread: { [key]: true },
  sent: [JSON.stringify([key, 'evt'])]
}

test('Legacy keys, nested decision receipts and storage backup migrate only once', async () => {
  const s = migrate(archive, 'A')
  assert.deepEqual(decodeKey(key, 'A'), binding)
  assert.deepEqual(migrate(s, 'A'), s)
  assert.deepEqual(s.mirror?.sessionPrefs[bindingKey(binding)].hlc, [1, 0, 'A'])
  assert.equal(s.manualUnread?.[bindingKey(binding)], true)
  assert.equal(s.sent?.[0], JSON.stringify([bindingKey(binding), 'evt']))
  const host = mockHost({ storage: { hub: JSON.parse(JSON.stringify(archive)) } })
  const w = await mountWorker(
    {
      default: (api) =>
        start(
          api,
          async () => ({
            runtime: { runtimeId: 'A' },
            bots: [],
            agents: [],
            worktrees: [],
            environments: []
          }),
          undefined,
          true
        ),
      deactivate
    },
    { host }
  )
  try {
    assert.deepEqual(host.data().storage['hub.v1.backup'], archive)
    assert.equal((await w.request('hub.get')).watches?.[0].runtimeId, 'A')
  } finally {
    await w.deactivate()
  }
})

test('Two independent writers converge after offline edits, moves, reads, pin, ignore and deletion', () => {
  const a = migrate(initialState(), 'A'),
    b = migrate(initialState(), 'B')
  let now = 100
  const edit = (s: State, action: Action) => {
    apply(s, action, [chat, { ...chat, ...other }], ++now)
    capture(s, now)
  }
  const wire = (s: State) =>
    decode(encode(s.mirror!, s.localRuntimeId!), 'slot-' + s.localRuntimeId)!
  const exchange = () => {
    const pair = [wire(a), wire(b)]
    merge(a, pair)
    merge(b, pair.reverse())
    assert.deepEqual(wire(a), wire(b))
    const shared = (s: State) => s.tasks.map(({
      bindingBaseline, lastParsedSig, notifiedRiskSig, risk,
      ...task
    }) => task)
    assert.deepEqual(shared(a),shared(b))
    assert.deepEqual(a.reads, b.reads)
  }
  edit(a, { kind: 'watch', binding })
  edit(b, { kind: 'dismiss', binding: other })
  edit(a, { kind: 'toggle-pin', binding })
  edit(b, { kind: 'read-session', binding })
  edit(a, { kind: 'create', edit: { title: 'one' } })
  edit(b, { kind: 'create', edit: { title: 'two', binding: other } })
  exchange()
  assert.equal(a.watches?.[0].pinned, true)
  assert.equal(b.tasks.length, 2)
  assert.equal(a.tasks[1].binding?.runtimeId, 'B')
  assert.equal(a.dismissedAutoSignatures?.[bindingKey(other)], undefined)
  const [first, second] = a.tasks.map((t) => t.id)
  edit(a, { kind: 'move', id: first, direction: 1, visibleIds: [first, second] })
  exchange()
  edit(a, { kind: 'edit', id: first, edit: { title: 'offline' } })
  edit(b, { kind: 'delete', id: first })
  edit(b, { kind: 'edit', id: second, edit: { bucket: 'later' } })
  edit(a, { kind: 'toggle-unread', binding })
  edit(b, { kind: 'task-sort', mode: 'manual' })
  exchange()
  assert.equal(a.tasks.length, 1)
  assert.equal(a.tasks[0].bucket, 'later')
  assert.ok(b.manualUnread?.[bindingKey(binding)])
  assert.equal(a.settings?.taskSort, 'manual')
  assert.ok(a.mirror?.tasksById[first].deletedAt)
  assert.equal(decode('broken', 'slot-A'), undefined)
  assert.equal(decode(encode(a.mirror!, 'A').replace('checksum', 'invalid'), 'slot-A'), undefined)
})

test('Host circuit backs off, probes once due, and recovers with bounded timeouts', async () => {
  const c = new Circuit()
  c.fail(0)
  assert.equal(c.retryAt, 0)
  for (const delay of [15, 30, 60, 120, 120]) {
    c.fail(10)
    assert.equal(c.retryAt, 10 + delay * 1000)
  }
  let probes = 0
  const probe: Run = async (args) => {
    assert.equal(args[0], 'status')
    probes++
    return { runtime: { runtimeId: 'B' } }
  }
  assert.equal(await c.probe(probe, 'B', c.retryAt - 1), false)
  assert.equal(await c.probe(probe, 'B', c.retryAt), true)
  assert.equal(probes, 1)
  assert.equal(c.retryAt, 0)
  const timeouts: number[] = []
  const run: Run = async (_, timeout) => {
    timeouts.push(timeout!)
    return {}
  }
  await scoped(run, 'local')(['worktree', 'ps'])
  for (const args of [
    ['status'],
    ['bot', 'list'],
    ['agent', 'send'],
    ['agent', 'read'],
    ['bot', 'chats', 'open']
  ])
    await scoped(run, 'paired')(args)
  assert.deepEqual(timeouts, [1500, 8000, 10000, 8000, 8000, 8000])
})

test('Disabled peers stay untouched, remote scans cannot block local polls, and navigation stays client-side', async () => {
  const calls: string[][] = []
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  const run: Run = async (args) => {
    calls.push(args)
    const [cmd, sub] = args
    if (cmd === 'status') return { runtime: { runtimeId: 'A' } }
    if (cmd === 'environment')
      return { environments: [{ id: 'paired', runtimeId: 'B', name: 'RemoteHost' }] }
    if (args.includes('paired') && cmd === 'bot' && sub === 'list') await wait
    if (cmd === 'worktree')
      return { worktrees: [{ worktreeId: 'folder:sample', bot: 'Studio', botHome: true }] }
    if (cmd === 'agent') return { agents: [] }
    if (cmd === 'bot' && sub === 'list') return { bots: [{ name: 'Studio' }] }
    if (sub === 'chats') return { chats: [{ id: 'one', title: 'Review' }] }
    return { items: [] }
  }
  const host = mockHost()
  const w = await mountWorker(
    {
      default: (api) =>
        start(
          {
            ...api,
            grantedCapabilities: ['workspace:write'],
            host: {
              ...api.host,
              call: async (method: any, params: any) => {
                calls.push([method, params.workspaceId])
                return {} as any
              }
            }
          },
          run,
          undefined,
          true
        ),
      deactivate
    },
    { host }
  )
  try {
    await w.request('hub.act', { kind: 'refresh' })
    assert.ok(!calls.some((c) => c.includes('paired')))
    await w.request('hub.act', { kind: 'environment', id: 'paired', enabled: true })
    assert.ok(await w.request('hub.sync'))
    release()
    for (let i = 0; i < 20 && (await w.request('hub.get')).sessions.length < 2; i++)
      await new Promise((r) => setTimeout(r, 2))
    await w.request('hub.act', { kind: 'open-session', binding: other })
    const open = calls.find((c) => c[2] === 'open')!
    assert.ok(open.includes('paired') && !open.includes('--focus'))
    assert.ok(calls.some((c) => c[0] === 'workspace.open' && c[1] === 'folder:sample'))
    assert.ok(calls.some((c) => c[0] === 'plugin' && c[1] === 'open' && c.includes('local')))
  } finally {
    release()
    await w.deactivate()
  }
})

test('Session resets defeat an older replica without time-based expiry', () => {
  const a = migrate(archive, 'A')
  const stale = decode(encode(a.mirror!, 'A'), 'slot-A')!
  apply(a, { kind: 'dismiss', binding }, [chat], 100)
  capture(a, 100)
  merge(a, [stale])
  assert.equal(a.watches?.length, 0)
  assert.equal(a.mirror?.sessionPrefs[bindingKey(binding)].state, 'ignore')
  const blank = migrate(archive, 'B')
  blank.watches = []
  capture(blank, 100)
  assert.equal(blank.mirror?.sessionPrefs[bindingKey(other)].state, 'normal')
  merge(blank, [])
  assert.deepEqual(blank.mirror?.sessionPrefs[bindingKey(other)], {
    state: 'normal',
    pinned: false,
    hlc: [100, 0, 'B']
  })
})

test('Ordinary host reads and rules cannot overwrite newer edits after a clock rollback', () => {
  const a = migrate(initialState(), 'A')
  const b = migrate(initialState(), 'B')
  apply(a, { kind: 'task-group', mode: 'priority' }, [], 100)
  capture(a, 100)
  merge(b, [a.mirror!])
  assert.equal(capture(b, 20), false)
  apply(b, { kind: 'task-group', mode: 'schedule' }, [], 21)
  capture(b, 21)
  assert.deepEqual(b.mirror?.view.shared.hlc, [100, 1, 'B'])
  merge(a, [b.mirror!])
  assert.equal(a.settings?.taskGroup, 'schedule')
})

test('Two failed chat scans keep cached rows and manual refresh immediately clears backoff', async () => {
  let fail = false
  let count = 0
  const run: Run = async (args) => {
    const remote = args.includes('paired')
    if (remote) {
      count++
      if (fail) throw Error('timeout')
    }
    if (args[0] === 'status') return { runtime: { runtimeId: 'A' } }
    if (args[0] === 'environment')
      return { environments: [{ id: 'paired', runtimeId: 'B', name: 'RemoteHost' }] }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[0] === 'agent') return { agents: [] }
    if (args[1] === 'list') return { bots: [{ name: 'Studio' }] }
    if (args[1] === 'chats') return { chats: [{ id: 'one', title: 'Review' }] }
    return { items: [] }
  }
  const w = await mountWorker(
    { default: (api) => start(api, run, undefined, true), deactivate },
    { host: mockHost() }
  )
  const tick = () => new Promise((r) => setTimeout(r, 5))
  try {
    await w.request('hub.act', { kind: 'refresh' })
    await w.request('hub.act', { kind: 'environment', id: 'paired', enabled: true })
    await tick()
    assert.equal((await w.request('hub.get')).sessions.length, 2)
    fail = true
    for (let n = 0; n < 2; n++) {
      await w.request('hub.act', { kind: 'refresh' })
      await tick()
    }
    const s = await w.request('hub.get')
    assert.ok(s.hosts?.[0].offline)
    assert.ok(s.sessions.find((c) => c.runtimeId === 'B')?.envOffline)
    const calls = count
    fail = false
    await w.request('hub.act', { kind: 'refresh' })
    await w.request('hub.sync')
    await tick()
    assert.ok(count > calls)
    assert.ok(!(await w.request('hub.get')).hosts?.[0].offline)
    fail = true
    for (let i = 0; i < 2; i++) {
      await w.request('hub.act', { kind: 'refresh' })
      await tick()
    }
    assert.ok((await w.request('hub.get')).hosts?.[0].offline)
    fail = false
    await w.request('hub.act', { kind: 'environment', id: 'paired', enabled: true })
    await tick()
    const retried = await w.request('hub.get')
    assert.ok(!retried.hosts?.[0].offline && !retried.hosts?.[0].scanError)
    assert.ok(!retried.sessions.find((c) => c.runtimeId === 'B')?.envOffline)
  } finally {
    await w.deactivate()
  }
})

test('A newer read cannot cancel an ignore, nor can an older cache or a running transition', () => {
  const a = migrate(initialState(), 'A'),
    b = migrate(initialState(), 'B')
  const c = { ...chat, lastActivityAt: 110 }
  const k = bindingKey(c)
  apply(a, { kind: 'dismiss', binding }, [c], 120)
  capture(a, 120)
  apply(b, { kind: 'read-session', binding }, [c], 130)
  capture(b, 130)
  merge(b, [a.mirror!])
  for (const sample of [
    { ...c, lastActivityAt: 109, replySignature: 'older' },
    { ...c, replySignature: 'different' },
    { ...c, running: true, lastActivityAt: 112 }
  ]) {
    evaluate(b, [sample], 150)
    capture(b, 150)
    assert.deepEqual(b.mirror!.sessionPrefs[k].hlc, [120, 0, 'A'])
    assert.equal(b.mirror!.sessionPrefs[k].ignoredAtActivityMs, 110)
    assert.ok(b.dismissedAutoSignatures?.[k])
  }
  merge(a, [b.mirror!])
  assert.equal(a.reads?.[k], chat.replySignature)
  for (const change of [{ replySignature: 'fresh' }, { needs: { key: 'new', text: '?' } }]) {
    const next = migrate(a, 'A')
    evaluate(next, [{ ...c, ...change, lastActivityAt: 111 }], 170)
    capture(next, 170)
    assert.equal(next.mirror!.sessionPrefs[k].state, 'ignore')
  }
})

test('Repeated stale reads never remove a deletion marker', () => {
  const a = migrate(initialState(), 'A')
  apply(a, { kind: 'create', edit: { title: 'retired' } }, [], 10)
  capture(a, 10)
  const live = decode(encode(a.mirror!, 'B'), 'slot-B')!
  const id = a.tasks[0].id
  apply(a, { kind: 'delete', id }, [], 20)
  capture(a, 20)
  for (let day = 31; day < 34; day++) {
    capture(a, day * 86400000)
    merge(a, [live])
    assert.ok(a.mirror!.tasksById[id].deletedAt)
    assert.equal(a.tasks.length, 0)
  }
  merge(a, [])
  assert.ok(a.mirror!.tasksById[id])
  merge(a, [migrate(initialState(), 'B').mirror!])
  assert.deepEqual(a.mirror!.tasksById[id], { deletedAt: 20, hlc: [20, 0, 'A'] })
})

function fakeRepo() {
  const primary = migrate(initialState(), 'A')
  apply(primary, { kind: 'create', edit: { title: 'from primary' } }, [], 800)
  capture(primary, 800)
  const main = { id: 'main', branch: 'main', isMainWorktree: true, comment: 'task-hub.sync.v2:' }
  const trees = [
    main,
    { id: 'A', branch: 'slot-A', isMainWorktree: false, comment: encode(primary.mirror!, 'A') }
  ]
  const run: Run = async (args) => {
    if (args[0] === 'repo')
      return {
        repos: [{ id: 'repo', hiddenAt: 1, path: '/.orca/plugin-data/task-hub-sync/hub-repo' }]
      }
    if (args[1] === 'list') return { worktrees: trees.map((t) => ({ ...t })) }
    const id = args[args.indexOf('--worktree') + 1].slice(3)
    const tree = trees.find((t) => t.id === id)!
    if (args[1] === 'show') return { worktree: { ...tree } }
    assert.ok(args[4].startsWith('--comment='))
    tree.comment = args[4].slice('--comment='.length)
    return {}
  }
  return { run, main, trees }
}

test('Concurrent unprovisioned clients import primary data and clocks before registering, then flush', async () => {
  const { run, main, trees } = fakeRepo()
  const b = migrate(initialState(), 'B')
  const [one, two] = await Promise.all([slots(run, 'B', false), slots(run, 'C', false)])
  merge(b, one.peers)
  assert.equal(b.tasks[0].title, 'from primary')
  apply(b, { kind: 'task-sort', mode: 'manual' }, [], 11)
  capture(b, 11)
  assert.deepEqual(b.mirror!.view.shared.hlc, [800, 1, 'B'])
  await Promise.all([one.save(b.mirror!), two.save(migrate(initialState(), 'C').mirror!)])
  assert.deepEqual(JSON.parse(main.comment).pendingSlots, ['B', 'C'])
  trees.push({
    id: 'B',
    isMainWorktree: false,
    branch: 'slot-B',
    comment: encode(migrate(initialState(), 'B').mirror!, 'B')
  })
  const ready = await slots(run, 'B', false)
  assert.ok(await ready.save(b.mirror!))
  assert.equal(decode(trees[2].comment, 'slot-B')!.view.shared.taskSort, 'manual')
})

test('Slot confirmation retries indexing, reserves an uninitialized slot and reads it back', async () => {
  let attempts = 0,
    comment = ''
  const result = await confirmSlot(async (args) => {
    if (args[1] === 'set') {
      comment = args[4].slice('--comment='.length)
      return {}
    }
    if (++attempts === 1) throw Error('not indexed')
    return { worktree: { id: 'slot', branch: 'refs/heads/slot-B', comment } }
  }, 'B')
  assert.equal(attempts, 3)
  assert.equal(decode(result!.comment, 'slot-B'), undefined)
  assert.equal(JSON.parse(result!.comment).uninitialized, true)
})

test('Flag-like replies are a single value, unsafe runtime and environment selectors are refused', async () => {
  const calls: string[][] = []
  const run: Run = async (args) => {
    calls.push(args)
    return {}
  }
  for (const text of ['--note', '--environment=other', '-x\n--json']) {
    await sendMessage(run, 'one', text)
    assert.equal(calls.at(-1)![4], '--text=' + text)
  }
  for (const id of ['', 'local', 'UNKNOWN', '--flag', 'x/y', 'a b', '..', '__proto__']) {
    let rejected = false
    try {
      migrate(initialState(), id)
    } catch {
      rejected = true
    }
    assert.ok(rejected)
    assert.deepEqual(await discover(async () => ({ environments: [{ id, runtimeId: 'A' }] })), [])
  }
})

test('Reinstalled runtime remaps local bindings, keeps remote records and suppresses stale keys', () => {
  const s = migrate(archive, 'A')
  apply(s, { kind: 'watch', binding: other }, [{ ...chat, ...other }], 10)
  apply(s, { kind: 'create', edit: { title: 'bound', binding } }, [chat], 11)
  capture(s, 12)
  const next = migrate(s, 'C')
  const local = { ...binding, runtimeId: 'C' }
  assert.deepEqual(next.tasks[0].binding, local)
  assert.equal(next.reads?.[bindingKey(local)], 'response')
  assert.equal(next.mirror!.tasksById[next.tasks[0].id].hlc[2], 'C')
  merge(next, [s.mirror!])
  assert.deepEqual(
    next.watches?.map((w) => w.runtimeId),
    ['B']
  )
  assert.equal(next.reads?.[bindingKey(binding)], undefined)
  assert.deepEqual(migrate(next, 'C'), next)
})

test('Panel sync scans its target and manual refresh bypasses both transport backoffs', async () => {
  const { run, trees } = fakeRepo()
  const state = migrate(initialState(), 'B')
  state.syncConfig = { mode: 'client', targetEnvId: 'paired', targetRuntimeId: 'A' }
  trees.push({
    id: 'B',
    branch: 'slot-B',
    isMainWorktree: false,
    comment: encode(state.mirror!, 'B')
  })
  const host = mockHost({ storage: { hub: JSON.parse(JSON.stringify(state)) } })
  let offline = true,
    probes = 0,
    scans = 0
  const original = Date.now
  const raw: Run = async (args) => {
    if (args[0] === 'environment')
      return { environments: [{ id: 'paired', name: 'RemoteHost', runtimeId: 'A' }] }
    if (args.includes('paired')) {
      if (args[0] === 'status') {
        probes++
        return { runtime: { runtimeId: 'A' } }
      }
      if (args[0] === 'bot' && !offline) return { bots: [] }
      if (args[1] === 'ps') return { worktrees: [] }
      if (args[0] === 'agent') return { agents: [] }
      if (args[0] === 'repo') scans++
      if (offline) throw Error('timeout')
      return run(args)
    }
    return { runtime: { runtimeId: 'B' }, bots: [], agents: [], worktrees: [] }
  }
  const w = await mountWorker(
    { default: (api) => start(api, raw, undefined, true), deactivate },
    { host }
  )
  const tick = () => new Promise((r) => setTimeout(r, 8))
  try {
    await tick()
    await w.request('hub.act', { kind: 'refresh' })
    await tick()
    assert.ok((await w.request('hub.get')).hosts?.[0].offline)
    await w.request('hub.act', { kind: 'refresh' })
    await tick()
    assert.equal(scans, 3)
    offline = false
    Date.now = () => original() + 16000
    await w.request('hub.act', { kind: 'refresh' })
    await tick()
    const s = await w.request('hub.get')
    assert.equal(probes, 0)
    assert.equal(s.hosts?.[0].enabled, true)
    assert.equal(s.hosts?.[0].offline, false)
    assert.equal(s.tasks[0].title, 'from primary')
    assert.equal(s.syncStatus, 'Ready · 2')
  } finally {
    Date.now = original
    await w.deactivate()
  }
})

test('A reserved writer returning after day 32 cannot restore a compacted task on first upload', async () => {
  const { run, trees } = fakeRepo()
  const a = migrate(initialState(), 'A'),
    b = migrate(initialState(), 'B')
  const pending = await slots(run, 'B', false)
  merge(b, pending.peers)
  const stale = decode(encode(b.mirror!, 'B'), 'slot-B')!
  const id = b.tasks[0].id
  merge(a, pending.peers)
  apply(a, { kind: 'create', edit: { title: 'survives' } }, [], 851)
  capture(a, 851)
  apply(a, { kind: 'delete', id }, [], 900)
  capture(a, 900)
  trees[1].comment = encode(a.mirror!, 'A')
  trees.push({
    id: 'B',
    branch: 'slot-B',
    isMainWorktree: false,
    comment: JSON.stringify({ schema: 2, writer: 'B', uninitialized: true })
  })
  const hub = await slots(run, 'A', false)
  assert.equal(hub.peers.length, 1)
  capture(a, 32 * 86400000)
  merge(a, hub.peers)
  assert.deepEqual(a.mirror!.tasksById[id], { deletedAt: 900, hlc: [900, 0, 'A'] })
  await hub.save(a.mirror!)
  const returning = await slots(run, 'B', false)
  merge(b, returning.peers)
  assert.deepEqual(
    b.tasks.map((t) => t.title),
    ['survives']
  )
  assert.ok(await returning.save(b.mirror!))
  merge(a, [stale])
  assert.equal(a.tasks.length, 1)
  merge(b, [stale])
  assert.equal(b.tasks.length, 1)
  apply(b, { kind: 'create', edit: { title: 'new' } }, [], 100)
  capture(b, 100)
  const newer = b.mirror!.tasksById[b.tasks[1].id]
  assert.deepEqual(newer.hlc, [900, 1, 'B'])
  merge(a, [b.mirror!])
  assert.equal(a.tasks.length, 2)
})

test('Malformed hub markers reject reads before any imported peer or hub lock', async () => {
  const { run, main } = fakeRepo()
  for (const comment of [
    '',
    'foreign',
    '{"schema":"task-hub.sync.v2","pendingSlots":["--bad"]}',
    '{'
  ]) {
    main.comment = comment
    let refused = false
    try {
      await slots(run, 'B', false)
    } catch {
      refused = true
    }
    assert.ok(refused)
  }
  const s = migrate(initialState(), 'B')
  s.syncConfig = { mode: 'client', targetEnvId: 'paired', targetRuntimeId: 'A' }
  const host = mockHost({ storage: { hub: JSON.parse(JSON.stringify(s)) } })
  const w = await mountWorker(
    {
      default: (api) =>
        start(
          api,
          async (args) => {
            if (args[0] === 'environment')
              return { environments: [{ id: 'paired', runtimeId: 'A', name: 'RemoteHost' }] }
            if (args.includes('paired')) return run(args)
            return { runtime: { runtimeId: 'B' }, bots: [], agents: [], worktrees: [] }
          },
          undefined,
          true
        ),
      deactivate
    },
    { host }
  )
  try {
    await new Promise((resolve) => setTimeout(resolve, 10))
    const snapshot = await w.request('hub.get')
    assert.equal(snapshot.tasks.length, 0)
    assert.equal((host.data().storage.hub as State).syncConfig?.hubRepoId, undefined)
  } finally {
    await w.deactivate()
  }
})

test('Leading dashes are data in both open paths and replica keys', async () => {
  const b = { ...binding, chatId: '--focus', botName: '-studio' }
  assert.deepEqual(decodeKey(bindingKey(b)), b)
  const s = migrate(initialState(), 'A')
  s.mirror!.sessionPrefs[bindingKey(b)] = { state: 'watch', pinned: true, hlc: [23, 1, 'A'] }
  assert.ok(decode(encode(s.mirror!, 'A'), 'slot-A')?.sessionPrefs[bindingKey(b)].pinned)
  for (const focus of [true, false]) {
    const calls: string[][] = []
    await openChat(
      async (args) => {
        calls.push(args)
        return {}
      },
      b,
      false,
      focus
    )
    assert.deepEqual(calls, [
      [
        'bot',
        'chats',
        'open',
        '--chat=--focus',
        '--bot=-studio',
        ...(focus ? ['--focus'] : []),
        '--json'
      ]
    ])
  }
  for (const bad of ['', 'a\u0000b', 'line\n', 'x'.repeat(2048)]) {
    assert.throws(() => bindingKey({ ...b, botName: bad }))
    assert.throws(() => decodeKey(JSON.stringify(['A', 'bot', bad])))
  }
})

test('Legacy local keys, tombstones and clock writers are repaired even with a cached real identity', () => {
  const a = migrate(archive, 'A')
  apply(a, { kind: 'create', edit: { title: 'keep', binding } }, [chat], 20)
  capture(a, 20)
  const k = bindingKey({ ...binding, chatId: 'deleted' })
  a.mirror!.sessionPrefs[k] = { state: 'normal', pinned: false, deletedAt: 21, hlc: [21, 0, 'A'] }
  a.seenClock = [21, 0, 'A']
  for (const owner of ['A', 'local']) {
    const dirty = JSON.parse(
      JSON.stringify(a).replaceAll('"A"', '"local"').replaceAll('\\"A\\"', '\\"local\\"')
    )
    dirty.localRuntimeId = owner
    const repaired = migrate(dirty, 'A')
    const wire = decode(encode(repaired.mirror!, 'A'), 'slot-A')!
    assert.ok(wire)
    assert.ok(!JSON.stringify(repaired).includes('local\\\"'))
    assert.equal(wire.sessionPrefs[k].state, 'normal')
    assert.equal(wire.readState[bindingKey(binding)].readSignature, 'response')
    assert.equal(wire.tasksById[a.tasks[0].id].binding?.runtimeId, 'A')
    assert.equal(repaired.seenClock?.[2], 'A')
    assert.deepEqual(migrate(repaired, 'A'), repaired)
  }
})

test('Deleting X cannot remove migrated baseline tasks or unrelated offline Y during first sync', () => {
  const a = migrate(initialState(), 'A')
  apply(a, { kind: 'create', edit: { title: 'X' } }, [], 800)
  capture(a, 800)
  const x = a.tasks[0].id
  apply(a, { kind: 'delete', id: x }, [], 900)
  capture(a, 900)
  const later = 365 * 86400000
  merge(a, [])
  const legacy = initialState()
  apply(legacy, { kind: 'create', edit: { title: 'legacy' } }, [], 1)
  const b = migrate(legacy, 'B')
  assert.deepEqual(b.mirror!.tasksById[b.tasks[0].id].hlc, [1, 0, 'B'])
  apply(b, { kind: 'create', edit: { title: 'Y' } }, [], 40)
  capture(b, 40)
  const peers = [
    decode(encode(a.mirror!, 'A'), 'slot-A')!,
    decode(encode(b.mirror!, 'B'), 'slot-B')!
  ]
  for (const s of [a, b]) {
    merge(s, peers)
    assert.deepEqual(
      s.tasks.map((t) => t.title),
      ['legacy', 'Y']
    )
    assert.deepEqual(s.mirror!.tasksById[x], { hlc: [900, 0, 'A'], deletedAt: 900 })
    s.tasks = []
    capture(s, later)
    merge(s, [])
    assert.equal(s.tasks.length, 2)
  }
})

test('Unpin while a client is awaiting provisioning survives the first upload after 33 days', async () => {
  const { run, trees } = fakeRepo()
  const a = migrate(initialState(), 'A'),
    b = migrate(initialState(), 'B')
  const pin: Action = { kind: 'toggle-pin', binding }
  a.watches = [{ ...binding, title: chat.title, pinned: true, auto: true }]
  capture(a, 100)
  trees[1].comment = encode(a.mirror!, 'A')
  const pending = await slots(run, 'B', false)
  merge(b, pending.peers)
  assert.equal(b.watches![0].pinned, true)
  assert.equal(await pending.save(b.mirror!), false)
  apply(a, pin, [chat], 120)
  capture(a, 120)
  const k = bindingKey(binding)
  capture(a, 33 * 86400000)
  trees[1].comment = encode(a.mirror!, 'A')
  trees.push({
    id: 'B',
    branch: 'slot-B',
    isMainWorktree: false,
    comment: JSON.stringify({ schema: 2, writer: 'B', uninitialized: true })
  })
  const hub = await slots(run, 'A', false)
  merge(a, hub.peers)
  const stale = decode(encode(b.mirror!, 'B'), 'slot-B')!
  merge(a, [stale])
  assert.deepEqual(a.mirror!.sessionPrefs[k], {
    state: 'normal',
    pinned: false,
    hlc: [120, 0, 'A']
  })
  const fresh = await slots(run, 'B', false)
  merge(b, fresh.peers)
  assert.equal(b.watches?.length, 0)
  assert.ok(await fresh.save(b.mirror!))
  assert.equal(decode(trees[2].comment, 'slot-B')!.sessionPrefs[k].pinned, false)
})

test('A failed write above 1500 markers and a peer disconnect after reading cannot revive X', async () => {
  const { run, trees } = fakeRepo()
  const a = migrate(initialState(), 'A')
  const b = migrate(initialState(), 'B')
  for (let i = 1; i <= 1500; i++) {
    const marker = { deletedAt: i, hlc: [i, 0, 'A'] as [number, number, string] }
    a.mirror!.tasksById[String(i)] = b.mirror!.tasksById[String(i)] = marker
  }
  apply(a, { kind: 'create', edit: { title: 'X' } }, [], 2000)
  capture(a, 2000)
  const id = a.tasks[0].id
  trees[1].comment = encode(a.mirror!, 'A')
  trees.push({ id: 'B', branch: 'slot-B', isMainWorktree: false, comment: encode(b.mirror!, 'B') })
  // B reads X, then disconnects before its first write containing X.
  merge(b, (await slots(run, 'B', false)).peers)
  assert.equal(b.tasks[0].id, id)
  apply(a, { kind: 'delete', id }, [], 2100)
  capture(a, 2100)
  const timeout: Run = async (args) => {
    if (args[1] === 'set') throw Error('timeout')
    return run(args)
  }
  const failed = await slots(timeout, 'A', false)
  merge(a, failed.peers)
  await assert.rejects(failed.save(a.mirror!), /timeout/)
  const restarted = migrate(a, 'A')
  const retry = await slots(run, 'A', false)
  merge(restarted, retry.peers)
  assert.equal(restarted.tasks.length, 0)
  assert.ok(await retry.save(restarted.mirror!))
  const reconnect = await slots(run, 'B', false)
  merge(b, reconnect.peers)
  assert.equal(b.tasks.length, 0)
  assert.ok(await reconnect.save(b.mirror!))
  for (const tree of trees.slice(1)) {
    const records = decode(tree.comment, tree.branch)!.tasksById
    assert.equal(Object.keys(records).length, 1501)
    assert.deepEqual(records[id], { deletedAt: 2100, hlc: [2100, 0, 'A'] })
  }
})

test('Compressed snapshots above 32 KB round-trip and pause at 128 KB', () => {
  const m = migrate(initialState(), 'A').mirror!
  for (let i = 1; i <= 20000; i++) {
    m.tasksById[String(i)] = { deletedAt: i, hlc: [i, 0, 'A'] }
    if (i === 5000) {
      const data = encode(m, 'A')
      assert.ok(data.length > 32768)
      assert.equal(Object.keys(decode(data, 'slot-A')!.tasksById).length, i)
    }
  }
  assert.throws(() => encode(m, 'A'), /128 KB/)
})

test('Damaged rows in v1 and v2 do not prevent handler registration or discard valid dash-prefixed sessions', async () => {
  const special = { botName: '-studio', chatId: '--focus' }
  const canonical = { ...special, runtimeId: 'A' }
  const k = bindingKey(canonical)
  const good = {
    ...initialState(),
    watches: [{ ...special, title: 'keep', pinned: true }],
    reads: { [bindingKey(special)]: 'ok' }
  }
  for (const s of [good, migrate(good, 'A')] as State[]) {
    s.watches!.push({ botName: '', chatId: 'bad', title: 'bad' })
    s.reads!['not JSON'] = 'dirty'
    s.dismissedAutoSignatures = { [k]: 'broken' }
    if (s.mirror) {
      s.mirror.readState['bad'] = { hlc: [200, 0, 'A'], manualUnread: true }
      s.mirror.sessionPrefs['bad'] = { hlc: [200, 0, 'A'], state: 'watch', pinned: true }
      const wire = decode(encode(s.mirror, 'A'), 'slot-A')!
      assert.equal(wire.readState[k].readSignature, 'ok')
      assert.ok(!wire.readState.bad && !wire.sessionPrefs.bad)
      assert.ok(wire.sessionPrefs[k].pinned)
    }
    const host = mockHost({ storage: { hub: JSON.parse(JSON.stringify(s)) } })
    const w = await mountWorker(
      {
        default: (api) =>
          start(
            api,
            async (args) => {
              if (args[0] === 'status') return { runtime: { runtimeId: 'A' } }
              if (args[0] === 'environment') return { environments: [] }
              if (args[0] === 'worktree') return { worktrees: [] }
              if (args[0] === 'agent') return { agents: [], messages: [] }
              if (args[1] === 'list') return { bots: [{ name: '-studio' }, { name: 'bad\n' }] }
              if (args[1] === 'chats') return { chats: [{ id: '--focus' }, { id: '\u0000' }] }
              return { items: [] }
            },
            undefined,
            true
          ),
        deactivate
      },
      { host }
    )
    try {
      assert.equal((await w.request('hub.get')).watches?.length, 1)
      const next = await w.request('hub.act', { kind: 'refresh' })
      assert.equal(next.sessions.length, 1)
      assert.equal(bindingKey(next.sessions[0]), k)
      assert.equal(next.reads?.[k], 'ok')
      assert.ok(await w.request('hub.sync'))
      assert.deepEqual(await w.request('hub.read', canonical), { messages: [] })
    } finally {
      await w.deactivate()
    }
  }
})

test('Restarts reuse the original slot and preserve pinned watches and open bindings on both hosts', async () => {
  const { run, trees, main } = fakeRepo()
  let primary = migrate(archive, 'A')
  const planned = { ...binding, chatId: 'two' }
  apply(primary, { kind: 'plan', binding: planned }, [{ ...chat, ...planned }], 10)
  capture(primary, 11)
  primary.syncConfig = { mode: 'hub', targetEnvId: null, hubRepoId: 'repo' }
  const peer = migrate(initialState(), 'B')
  peer.environments = { paired: { enabled: true, runtimeId: 'A', installationId: 'stable' } }
  const original = JSON.stringify(primary.mirror)
  for (const live of ['A', 'restart1', 'restart2']) {
    primary = resume(primary, live)
    assert.equal(primary.localRuntimeId, 'A')
    assert.equal(primary.syncConfig?.hubRepoId, 'repo')
    assert.equal(JSON.stringify(primary.mirror), original)
    const own = await slots(run, primary.localRuntimeId!, false, 'repo')
    assert.ok(await own.save(primary.mirror!, live))
    const replica = await slots(run, 'B', false)
    assert.equal(replica.writers.get(live), 'A')
    assert.equal(replica.count, 1)
    assert.equal(trees.length, 2)
    assert.equal(main.comment, 'task-hub.sync.v2:')
    merge(peer, replica.peers)
    const remote = resolveHost({ id: 'paired', name: 'Host', runtimeId: live, installationId: 'stable' }, peer)
    assert.equal(remote.liveRuntimeId, live)
    for (const state of [primary, peer]) {
      assert.equal(state.watches?.length, 1)
      assert.equal(state.watches?.[0].pinned, true)
      assert.equal(state.watches?.[0].runtimeId, remote.runtimeId)
      assert.deepEqual(state.tasks[0].binding, planned)
    }
  }
  assert.equal(resolveHost({ id: 'paired', name: 'Host', runtimeId: 'other', installationId: 'replacement' }, peer).runtimeId, 'other')
})

test('A newly paired client matches scanned chats to a restarted writer through the v2 slot', async () => {
  const { run, trees } = fakeRepo()
  const primary = migrate(archive, 'A')
  trees[1].comment = encode(primary.mirror!, 'A', 'restart')
  const client = migrate(initialState(), 'B')
  client.environments = { paired: { enabled: false, runtimeId: 'restart', installationId: 'stable' } }
  client.syncConfig = { mode: 'client', targetEnvId: 'paired', targetRuntimeId: 'restart' }
  const raw: Run = async (args) => {
    if (args[0] === 'status') return { runtime: { runtimeId: 'B2' } }
    if (args[0] === 'environment')
      return { environments: [{ id: 'paired', runtimeId: 'restart', installationId: 'stable' }] }
    if (args[0] === 'repo' || (args[0] === 'worktree' && args[1] !== 'ps')) return run(args)
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[0] === 'agent') return { agents: [] }
    if (args[1] === 'list') return { bots: args.includes('paired') ? [{ name: 'Studio' }] : [] }
    if (args[1] === 'chats') {
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { chats: [{ id: 'one', title: 'Review' }] }
    }
    return { items: [] }
  }
  const host = mockHost({ storage: { hub: JSON.parse(JSON.stringify(client)) } })
  const w = await mountWorker({ default: (api) => start(api, raw, undefined, true), deactivate }, { host })
  try {
    for (let i = 0; i < 30; i++) {
      const snapshot = await w.request('hub.get')
      if (snapshot.syncConfig?.targetRuntimeId === 'A' && snapshot.sessions.length) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const s = await w.request('hub.get')
    assert.equal(s.localRuntimeId, 'B')
    assert.equal(s.syncConfig?.targetRuntimeId, 'A')
    assert.equal(s.hosts?.[0].enabled, true)
    assert.equal(s.watches?.[0].pinned, true)
    assert.equal(bindingKey(s.sessions[0]), bindingKey(binding))
    assert.equal(bindingKey(s.watches![0]), bindingKey(binding))
  } finally {
    await w.deactivate()
  }
})

test('Remote dismissal defeats late watches and all new activity until explicit re-add', () => {
  const a = migrate(archive, 'A')
  const b = migrate(initialState(), 'B')
  const stale = decode(encode(a.mirror!, 'A'), 'slot-A')!
  merge(b, [stale])
  apply(b, { kind: 'dismiss', binding }, [chat], 20)
  capture(b, 20)
  merge(a, [b.mirror!, stale])
  const next = { ...chat, running: true, lastActivityAt: 50, lastSaid: 'new', replySignature: 'new',
    permissionBlocked: true, needs: { key: 'decision', text: '?' } }
  for (const s of [a, b]) {
    const result = evaluate(s, [next], 51)
    assert.deepEqual(result.notices, [])
    assert.equal(result.urgent, false)
    assert.ok(!/Unread|Auth|Decision/.test(result.summary))
    capture(s, 51)
    merge(s, [stale])
    assert.equal(s.watches?.length, 0)
    assert.equal(s.mirror!.sessionPrefs[bindingKey(binding)].state, 'ignore')
  }
  apply(a, { kind: 'watch', binding }, [next], 60)
  capture(a, 60)
  merge(b, [a.mirror!])
  assert.equal(b.watches?.length, 1)
})

test('Late replica keys normalize before rebuilding watches and retain newer removals', () => {
  const peer = migrate(initialState(), 'B')
  const transient = migrate(archive, 'restart')
  const planned = { ...binding, runtimeId: 'restart', chatId: 'two' }
  apply(transient, { kind: 'plan', binding: planned }, [{ ...chat, ...planned }], 8)
  capture(transient, 9)
  peer.runtimeAliases = { restart: 'A' }
  merge(peer, [transient.mirror!])
  assert.equal(peer.tasks[0].binding?.runtimeId, 'A')
  assert.equal(peer.watches?.[0].runtimeId, 'A')
  assert.equal(peer.reads?.[bindingKey(binding)], 'response')
  apply(peer, { kind: 'dismiss', binding }, [chat], 10)
  capture(peer, 10)
  merge(peer, [transient.mirror!])
  assert.equal(peer.watches?.length, 0)
  assert.equal(Object.keys(peer.mirror!.sessionPrefs).length, 1)
})

test('Passive reads and titles cannot advance task clocks or revive a concurrent Ignore', () => {
  for (const editNotes of [false, true]) {
    const a = migrate(initialState(), 'A')
    const b = migrate(initialState(), 'B')
    apply(a, { kind: 'pin', binding }, [chat], 10)
    capture(a, 10)
    const id = a.tasks[0].id
    merge(b, [a.mirror!])
    apply(a, { kind: 'dismiss', binding }, [chat], 20)
    capture(a, 20)
    const fresh = { ...chat, title: 'Updated', replySignature: 'new', permissionBlocked: true }
    apply(b, { kind: 'read-session', binding }, [fresh], 30)
    evaluate(b, [fresh], 30)
    capture(b, 30)
    assert.deepEqual(b.mirror!.tasksById[id].hlc, [10, 0, 'A'])
    assert.deepEqual(b.mirror!.readState[bindingKey(binding)].hlc, [30, 0, 'B'])
    if (editNotes) {
      apply(b, { kind: 'edit', id, edit: { notes: 'retain me' } }, [fresh], 40)
      capture(b, 40)
    }
    const pair = [decode(encode(a.mirror!, 'A'), 'slot-A')!, decode(encode(b.mirror!, 'B'), 'slot-B')!]
    for (const state of [a, b]) {
      merge(state, pair)
      assert.equal(state.tasks[0].binding, undefined)
      if (editNotes) assert.equal(state.tasks[0].notes, 'retain me')
      assert.deepEqual(evaluate(state, [fresh], 50).notices, [])
      assert.equal(capture(state, 50), false)
    }
    apply(a, { kind: 'edit', id, edit: { binding } }, [fresh], 60)
    capture(a, 60)
    merge(b, [a.mirror!])
    assert.deepEqual(b.tasks[0].binding, binding)
  }
})

test('An offline intermediate startup survives a second restart without a slot write', async () => {
  const { run, trees } = fakeRepo()
  const second = resume(migrate(initialState(), 'A'), 'A2')
  const third = resume(JSON.parse(JSON.stringify(second)), 'A3')
  const b = migrate(initialState(), 'B')
  const transient = { ...chat, runtimeId: 'A2' }
  apply(b, { kind: 'watch', binding: transient }, [transient], 5)
  capture(b, 5)
  merge(third, [b.mirror!])
  assert.equal(third.watches![0].runtimeId, 'A')
  const slot = await slots(run, 'A', false)
  await slot.save(third.mirror!, 'A3', third.knownLocalRuntimeIds)
  const incoming = await slots(run, 'B', false)
  assert.equal(incoming.writers.get('A2'), 'A')
  assert.equal(incoming.writers.get('A3'), 'A')
  reconcileHosts(b, [], incoming.writers)
  merge(b, incoming.peers)
  assert.deepEqual(b.watches, third.watches)
  assert.equal(trees.length, 2)
})

test('A missing installation ID preserves Sessions and migrates legacy mirror selectors', () => {
  for (const targetEnvId of ['paired', 'stable', 'A2']) {
    const s = migrate(initialState(), 'B')
    const host = { id: 'paired', name: 'Host', runtimeId: 'A2', installationId: 'stable' }
    reconcileHosts(s, [host])
    apply(s, { kind: 'environment', id: host.id, enabled: true }, [], 1)
    s.syncConfig = { mode: 'client', targetEnvId, targetRuntimeId: 'A2' }
    const [current] = reconcileHosts(s, [{ ...host, installationId: undefined, runtimeId: 'A3' }])
    assert.equal(current.runtimeId, 'A2')
    assert.equal(s.environments!.paired.enabled, true)
    assert.equal(s.environments!.paired.installationId, 'stable')
    assert.deepEqual(s.environments!.paired.seenRuntimeIds, ['A2', 'A3'])
    assert.equal(s.syncConfig.targetEnvId, 'paired')
    assert.equal(s.syncConfig.targetRuntimeId, 'A2')
  }
})

test('A stale A2 slot reconciles A3 discovery, cached watches and live remote routing', async () => {
  const { run, trees } = fakeRepo()
  trees[1].comment = encode(migrate(initialState(), 'A').mirror!, 'A', 'A2')
  const b = migrate(initialState(), 'B')
  const provisional = { ...chat, runtimeId: 'A2' }
  apply(b, { kind: 'watch', binding: provisional }, [provisional], 10)
  capture(b, 10)
  b.environments = { paired: { enabled: true, runtimeId: 'A2', installationId: 'stable' } }
  b.syncConfig = { mode: 'client', targetEnvId: 'A2', targetRuntimeId: 'A2' }
  const calls: string[][] = []
  const raw: Run = async (args) => {
    calls.push(args)
    if (args[0] === 'status') return { runtime: { runtimeId: 'B2' } }
    if (args[0] === 'environment') return { environments: [{ id: 'paired', runtimeId: 'A3' }] }
    if (args[0] === 'repo' || (args[0] === 'worktree' && args[1] !== 'ps')) {
      await new Promise((resolve) => setTimeout(resolve, 3))
      return run(args)
    }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[0] === 'agent') return { agents: [], entries: [] }
    if (args[1] === 'list') return { bots: args.includes('paired') ? [{ name: 'Studio' }] : [] }
    if (args[1] === 'chats') return { chats: [{ id: 'one', title: 'Review' }] }
    return { items: [] }
  }
  const host = mockHost({ storage: { hub: JSON.parse(JSON.stringify(b)) } })
  const w = await mountWorker({ default: (api) => start(api, raw, undefined, true), deactivate }, { host })
  try {
    for (let i = 0; i < 50 && (await w.request('hub.get')).hosts?.[0]?.runtimeId !== 'A'; i++)
      await new Promise((resolve) => setTimeout(resolve, 4))
    const s = await w.request('hub.get')
    assert.equal(s.syncConfig?.targetEnvId, 'paired')
    assert.equal(s.syncConfig?.targetRuntimeId, 'A')
    assert.equal(s.hosts?.[0].enabled, true)
    assert.deepEqual(s.sessions.map(bindingKey), [bindingKey(binding)])
    assert.deepEqual(s.watches?.map(bindingKey), [bindingKey(binding)])
    await w.request('hub.read', provisional)
    await w.request('hub.read', binding)
    assert.equal(calls.filter((args) => args[1] === 'read' && args.includes('paired')).length, 2)
  } finally {
    await w.deactivate()
  }
})

test('Legacy task clocks survive a passive refresh and a newer removal from an unaware peer', () => {
  const a = migrate(initialState(), 'A')
  const b = migrate(initialState(), 'B')
  apply(a, { kind: 'plan', binding }, [chat], 10)
  capture(a, 10)
  const id = a.tasks[0].id
  const row = a.mirror!.tasksById[id]
  if ('bindingHlc' in row) delete row.bindingHlc
  const legacy = decode(encode(a.mirror!, 'A'), 'slot-A')!
  merge(a, [legacy])
  apply(a, { kind: 'read-session', binding }, [{ ...chat, replySignature: 'new' }], 30)
  capture(a, 30)
  assert.deepEqual(a.mirror!.tasksById[id].hlc, [10, 0, 'A'])
  apply(b, { kind: 'dismiss', binding }, [chat], 20)
  capture(b, 20)
  merge(a, [b.mirror!])
  assert.equal(a.tasks[0].binding, undefined)
  merge(b, [decode(encode(a.mirror!, 'A'), 'slot-A')!, legacy])
  assert.equal(b.tasks[0].binding, undefined)
  assert.equal(b.tasks.length, 1)
})

test('A confirmed replacement must not inherit access to the old installation', () => {
  const state = migrate(initialState(), 'B')
  state.environments = { paired: { runtimeId: 'A', installationId: 'old', enabled: true } }
  state.syncConfig = { mode: 'client', targetEnvId: 'paired', targetRuntimeId: 'A' }
  const [host] = reconcileHosts(state, [
    { id: 'paired', runtimeId: 'C', installationId: 'other', name: 'Host' }
  ])
  assert.equal(host.runtimeId, 'C')
  assert.equal(state.environments.paired.enabled, false)
  assert.equal(state.syncConfig.mode, 'off')
})

test('Migrating a legacy mirror selector preserves the previous offline pin in the same pass', () => {
  const s = migrate(initialState(), 'B')
  const old = { ...chat, runtimeId: 'A1' }
  apply(s, { kind: 'watch', binding: old }, [old], 10)
  apply(s, { kind: 'toggle-pin', binding: old }, [old], 11)
  capture(s, 11)
  s.environments = { paired: { enabled: true, runtimeId: 'A2' } }
  s.syncConfig = { mode: 'client', targetEnvId: 'A1', targetRuntimeId: 'A2' }
  const [h] = reconcileHosts(s, [{ id: 'paired', runtimeId: 'A2', name: 'Host' }])
  merge(s, [])
  assert.equal(s.syncConfig.targetEnvId, 'paired')
  assert.ok(s.environments.paired.seenRuntimeIds?.includes('A1'))
  assert.equal(s.watches?.[0].pinned, true)
  assert.equal(s.watches?.[0].runtimeId, h.runtimeId)
  assert.equal(s.runtimeAliases?.A1, 'A2')
})

test('Create and rebind clear Ignore, and later normal records never unlink pinned tasks', () => {
  for (const create of [true, false]) {
    const s = migrate(initialState(), 'A')
    const k = bindingKey(binding)
    apply(s, { kind: 'dismiss', binding }, [chat], 10)
    capture(s, 10)
    apply(s, { kind: 'create', edit: { title: 'Keep', binding: create ? binding : undefined } }, [chat], 20)
    if (!create)
      apply(s, { kind: 'edit', id: s.tasks[0].id, edit: { binding } }, [chat], 21)
    assert.equal(s.dismissedAutoSignatures?.[k], undefined)
    assert.equal(s.ignoredAtActivityMs?.[k], undefined)
    capture(s, 22)
    assert.equal(s.mirror!.sessionPrefs[k].state, 'normal')
    for (const pinned of [true, false]) {
      apply(s, { kind: 'toggle-pin', binding }, [chat], pinned ? 30 : 50)
      capture(s, pinned ? 30 : 50)
      const peer = migrate(initialState(), 'B')
      peer.mirror!.sessionPrefs[k] = { state: 'normal', pinned, hlc: [pinned ? 40 : 60, 0, 'B'] }
      merge(s, [peer.mirror!])
      assert.deepEqual(s.tasks[0].binding, binding)
      assert.equal(s.tasks[0].pinned, pinned)
    }
  }
})

test('Alias merge deduplicates local approvals and nested decision keys', () => {
  const s = migrate(initialState(), 'B')
  const keys = [bindingKey(binding), bindingKey({ ...binding, runtimeId: 'A2' })]
  s.authNotified = keys
  s.sent = keys.map((key) => JSON.stringify([key, 'done']))
  s.runtimeAliases = { A2: 'A' }
  merge(s, [])
  assert.deepEqual(s.authNotified, [keys[0]])
  assert.deepEqual(s.sent, [JSON.stringify([keys[0], 'done'])])
})

test('Old card requests during a delayed alias write use the committed route and receipts', async () => {
  const { run, trees } = fakeRepo()
  trees[1].comment = encode(migrate(initialState(), 'A').mirror!, 'A', 'A2')
  const b = migrate(initialState(), 'B')
  const provisional = { ...binding, runtimeId: 'A2' }
  apply(b, { kind: 'watch', binding: provisional }, [{ ...chat, ...provisional }], 10)
  capture(b, 10)
  b.sent = [JSON.stringify([bindingKey(provisional), 'done'])]
  b.environments = { paired: { enabled: true, runtimeId: 'A2' } }
  b.syncConfig = { mode: 'client', targetEnvId: 'paired', targetRuntimeId: 'A2' }
  let startMerge!: () => void, release!: () => void, writing = false
  const gate = new Promise<void>((resolve) => { startMerge = resolve })
  const disk = new Promise<void>((resolve) => { release = resolve })
  const calls: string[][] = []
  const raw: Run = async (args) => {
    calls.push(args)
    if (args[0] === 'status') return { runtime: { runtimeId: 'B' } }
    if (args[0] === 'environment') return { environments: [{ id: 'paired', runtimeId: 'A2' }] }
    if (args[0] === 'repo' || (args[0] === 'worktree' && args[1] !== 'ps')) {
      await gate
      return run(args)
    }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[0] === 'agent') return { agents: [{ orcaSessionId: 'one', state: 'waiting' }], entries: [] }
    if (args[1] === 'list') return { bots: args.includes('paired') ? [{ name: 'Studio' }] : [] }
    if (args[1] === 'chats') return { chats: [{ id: 'one', title: 'Review' }] }
    return { items: [] }
  }
  const host = mockHost({ storage: { hub: JSON.parse(JSON.stringify(b)) } })
  const w = await mountWorker({
    default: (api) => start({
      ...api,
      storage: {
        ...api.storage,
        set: async (key, value) => {
          if (key === 'hub' && (value as State).runtimeAliases?.A2 === 'A') {
            writing = true
            await disk
          }
          return api.storage.set(key, value)
        }
      }
    }, raw, undefined, true),
    deactivate
  }, { host })
  try {
    const notices = () => host.calls.filter((x) => x.method === 'notifications.show').length
    for (let i = 0; i < 50 && !notices(); i++) await new Promise((r) => setTimeout(r, 3))
    assert.equal(notices(), 1)
    startMerge()
    for (let i = 0; i < 50 && !writing; i++) await new Promise((r) => setTimeout(r, 3))
    assert.ok(writing)
    const requests = Promise.all([
      w.request('hub.read', provisional),
      w.request('hub.act', { kind: 'toggle-pin', binding: provisional }),
      w.request('hub.act', { kind: 'decide', binding: provisional, choices: [], eventId: 'done', note: 'duplicate' }),
      w.request('hub.act', { kind: 'reply-session', binding: provisional, text: 'once' })
    ])
    await new Promise((r) => setTimeout(r, 3))
    release()
    await requests
    const s = await w.request('hub.get')
    assert.equal(s.watches?.[0].pinned, true)
    assert.equal(s.watches?.[0].runtimeId, 'A')
    assert.deepEqual(s.sent, [JSON.stringify([bindingKey(binding), 'done'])])
    assert.equal(notices(), 1)
    for (const command of ['read', 'send'])
      assert.equal(calls.filter((args) => args[1] === command && args.includes('paired')).length, 1)
  } finally {
    startMerge()
    release()
    await w.deactivate()
  }
})

test('Three legacy slots converge to two machines and Ignore survives repeated imports', async () => {
  const { run, trees } = fakeRepo()
  const legacy = { ...chat, runtimeId: 'A1' }
  const live = { ...chat, runtimeId: 'A2' }
  const first = migrate(initialState(), 'A1')
  apply(first, { kind: 'create', edit: { title: 'Only in A1' } }, [], 1)
  apply(first, { kind: 'watch', binding: legacy }, [legacy], 1)
  apply(first, { kind: 'read-session', binding: legacy }, [legacy], 1)
  capture(first, 1)
  const second = migrate(initialState(), 'A2')
  const oldClient = migrate(initialState(), 'B1')
  apply(oldClient, { kind: 'watch', binding: legacy }, [legacy], 10)
  apply(oldClient, { kind: 'toggle-pin', binding: legacy }, [legacy], 11)
  apply(oldClient, { kind: 'read-session', binding: legacy }, [legacy], 12)
  capture(oldClient, 13)
  oldClient.environments = { paired: { enabled: true, runtimeId: 'A1', installationId: 'same' } }
  trees.splice(1, 1, ...[first, second, oldClient].map((s) => ({
    id: s.localRuntimeId!, branch: 'slot-' + s.localRuntimeId!, isMainWorktree: false,
    comment: encode(s.mirror!, s.localRuntimeId!)
  })))
  const a = resume(second, 'A2')
  const b = resume(oldClient, 'B1')
  assert.ok(a.machineId && b.machineId && a.machineId !== b.machineId)
  assert.equal(resume(JSON.parse(JSON.stringify(a)), 'A3').machineId, a.machineId)
  a.knownWriterIds = ['A1', 'A2', 'B1']
  const host = { id: 'paired', runtimeId: 'A2', installationId: 'same', name: 'Host' }
  reconcileHosts(b, [host])
  async function sync(s: State, hub: boolean, transport = run) {
    const writer = s.localRuntimeId!
    const slot = await readSlots(transport, writer, hub, 'repo', s)
    reconcileHosts(s, hub ? [] : [host], slot.writers)
    merge(s, slot.peers)
    assert.ok(await slot.save(s.mirror!, writer, s.knownLocalRuntimeIds, s.environments))
    return slot.count
  }
  assert.equal(await sync(b, false), 3)
  const unmerged = await readSlots(run, 'A2', true, 'repo', a)
  let premature = false
  try {
    await unmerged.save(a.mirror!, 'A2', a.knownLocalRuntimeIds)
  } catch (error) {
    premature = error instanceof Error && error.message === 'Legacy slot not merged'
  }
  assert.ok(premature)
  assert.equal(unmerged.count, 3)
  const failed: Run = async (args) => {
    if (args[1] === 'set') throw Error('disk full')
    return run(args)
  }
  let rejected = false
  try { await sync(a, true, failed) } catch { rejected = true }
  assert.ok(rejected)
  assert.equal((await readSlots(run, 'A2', true, 'repo', a)).count, 3)
  assert.equal(await sync(a, true), 2)
  assert.equal(JSON.parse(trees[2].comment).machineId, a.machineId)
  assert.equal(JSON.parse(trees[3].comment).machineId, b.machineId)
  const next = await readSlots(run, 'B1', false, 'repo', b)
  assert.equal(next.count, 2)
  assert.equal(next.peers.length, 2)
  assert.equal(next.writers.get('A1'), 'A2')
  for (const s of [a, b]) {
    assert.equal(s.tasks[0].title, 'Only in A1')
    const rows = activeRows({ ...s, sessions: [live], now: 14 })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].c.runtimeId, 'A2')
    assert.equal(rows[0].pinned, true)
    assert.ok(!rows[0].c.envOffline)
    assert.deepEqual(s.reads, { [bindingKey(live)]: 'response' })
    assert.equal(s.mirror!.sessionPrefs[bindingKey(legacy)], undefined)
  }
  apply(a, { kind: 'dismiss', binding: live }, [live], 20)
  capture(a, 20)
  for (const s of [a, b, a, b]) {
    assert.equal(await sync(s, s === a), 2)
    assert.deepEqual(activeRows({ ...s, sessions: [live], now: 30 }), [])
  }
  // A late legacy write must be merged before the new checksum can be retired.
  apply(first, { kind: 'create', edit: { title: 'Late edit' } }, [], 40)
  capture(first, 40)
  trees[1].comment = encode(first.mirror!, 'A1')
  assert.equal(await sync(a, true), 2)
  assert.ok(a.tasks.some((t) => t.title === 'Late edit'))
})

test('Local history retires legacy data but cannot retire a distinct identified machine', async () => {
  for (const identified of [true, false]) {
    const { run, trees } = fakeRepo()
    const a = resume(initialState(), 'A2')
    a.knownLocalRuntimeIds = ['A', 'A2']
    if (identified) trees[1].comment = encode(migrate(initialState(), 'A').mirror!, 'A',
      'A', ['A'], undefined, { machineId: 'separate' })
    trees.push({ id: 'A2', branch: 'slot-A2', isMainWorktree: false, comment: encode(a.mirror!, 'A2') })
    const slot = await readSlots(run, 'A2', true, 'repo', a)
    reconcileHosts(a, [], slot.writers)
    merge(a, slot.peers)
    await slot.save(a.mirror!, 'A2', a.knownLocalRuntimeIds)
    assert.equal(slot.count, identified ? 2 : 1)
    assert.equal(a.runtimeAliases?.A, identified ? undefined : 'A2')
  }
})

test('Upgrade conveys a paired host’s pre-upgrade pin to a writer that never saw A1', async () => {
  const { run, trees } = fakeRepo()
  const a = resume(initialState(), 'A2')
  const b = migrate(initialState(), 'B')
  const legacy = { ...chat, runtimeId: 'A1' }
  const current = { ...binding, runtimeId: 'A2' }
  const planned = { ...legacy, chatId: 'planned' }
  apply(b, { kind: 'watch', binding: legacy }, [legacy], 10)
  apply(b, { kind: 'toggle-pin', binding: legacy }, [legacy], 11)
  apply(b, { kind: 'read-session', binding: legacy }, [legacy], 12)
  apply(b, { kind: 'plan', binding: planned }, [planned], 13)
  capture(b, 13)
  b.environments = { paired: { enabled: true, runtimeId: 'A1', installationId: 'same' } }
  trees[1] = { id: 'A2', branch: 'slot-A2', isMainWorktree: false, comment: encode(a.mirror!, 'A2') }
  trees.push({ id: 'B', branch: 'slot-B', isMainWorktree: false, comment: encode(b.mirror!, 'B') })
  const old = decode(trees[2].comment, 'slot-B')!
  // A2 has already read the old B slot, but only B can prove the pairing.
  merge(a, [old])
  const source = await slots(run, 'B', false)
  reconcileHosts(b, [{ id: 'paired', runtimeId: 'A2', installationId: 'same', name: 'Host' }], source.writers)
  merge(b, source.peers)
  assert.deepEqual(b.mirror!.sessionPrefs[bindingKey(current)].hlc, [13, 0, 'B'])
  assert.ok(await source.save(b.mirror!, 'B', ['B'], b.environments))
  const incoming = await slots(run, 'A2', false)
  assert.equal(incoming.writers.get('A1'), 'A2')
  reconcileHosts(a, [], incoming.writers)
  merge(a, incoming.peers)
  for (const s of [a, b]) {
    assert.deepEqual(s.watches?.map(bindingKey), [bindingKey(current)])
    assert.equal(s.watches?.[0].pinned, true)
    assert.deepEqual(s.reads, { [bindingKey(current)]: 'response' })
    assert.equal(s.tasks[0].binding?.runtimeId, 'A2')
    assert.equal(s.mirror!.sessionPrefs[bindingKey(legacy)], undefined)
  }
  // A late, equal-clock row must not displace the canonical key or its value.
  old.sessionPrefs[bindingKey(legacy)].pinned = false
  old.readState[bindingKey(legacy)].readSignature = 'obsolete'
  merge(a, [old])
  assert.equal(a.watches?.[0].pinned, true)
  assert.deepEqual(a.reads, b.reads)
})

test('Neither paired claims nor overlapping histories can collapse independent slots', async () => {
  const { run, trees } = fakeRepo()
  const state = migrate(initialState(), 'C')
  trees.push({
    id: 'B', branch: 'slot-B', isMainWorktree: false,
    comment: encode(state.mirror!, 'B', 'B', ['A'], [['A', 'B', 'orphan'], ['A', 'conflict']])
  })
  trees.push({
    id: 'C', branch: 'slot-C', isMainWorktree: false,
    comment: encode(state.mirror!, 'C', 'C', [], [['B', 'conflict'], ['A', '--bad']])
  })
  state.runtimeAliases = { A: 'B' }
  state.environments = { paired: { runtimeId: 'A', enabled: true, seenRuntimeIds: ['A', 'B'] } }
  for (const order of [false, true]) {
    if (order) trees.reverse()
    const { writers } = await slots(run, 'C', false)
    assert.equal(writers.get('A'), 'A')
    assert.equal(writers.get('B'), 'B')
    assert.ok(!writers.has('orphan') && !writers.has('conflict') && !writers.has('--bad'))
    reconcileHosts(state, [], writers)
    reconcileHosts(state, [])
    assert.deepEqual(state.runtimeAliases, {})
  }
})

test('Local startup before the paired scan cannot re-notify an unresolved remote approval', async () => {
  const s = migrate(archive, 'A')
  apply(s, { kind: 'watch', binding: other }, [{ ...chat, ...other }], 10)
  capture(s, 10)
  s.environments = { paired: { enabled: true, runtimeId: 'B' } }
  s.authNotified = [bindingKey(other)]
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const raw: Run = async (args) => {
    const remote = args.includes('paired')
    if (args[0] === 'status') return { runtime: { runtimeId: 'A2' } }
    if (args[0] === 'environment') return { environments: [{ id: 'paired', runtimeId: 'B' }] }
    if (remote) await gate
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[0] === 'agent') return { agents: [{ orcaSessionId: 'one', state: 'blocked' }] }
    if (args[1] === 'list') return { bots: [{ name: 'Studio' }] }
    if (args[1] === 'chats') return { chats: [{ id: 'one', title: 'Review' }] }
    return { items: [] }
  }
  const host = mockHost({ storage: { hub: JSON.parse(JSON.stringify(s)) } })
  const w = await mountWorker({ default: (api) => start(api, raw, undefined, true), deactivate }, { host })
  try {
    const notices = () => host.calls.filter((x) => x.method === 'notifications.show').length
    for (let i = 0; i < 50 && !notices(); i++) await new Promise((r) => setTimeout(r, 3))
    assert.equal(notices(), 1)
    assert.ok((host.data().storage.hub as State).authNotified?.includes(bindingKey(other)))
    release()
    for (let i = 0; i < 50 && (await w.request('hub.get')).sessions.length < 2; i++)
      await new Promise((r) => setTimeout(r, 3))
    assert.equal((await w.request('hub.get')).sessions.filter((x) => x.permissionBlocked).length, 2)
    assert.equal(notices(), 1)
  } finally {
    release()
    await w.deactivate()
  }
})

test('Only a live clear or removal ends the approval notification cycle', () => {
  const s = migrate(archive, 'A')
  const blocked = { ...chat, permissionBlocked: true }
  assert.equal(evaluate(s, [blocked], 1).notices.length, 1)
  for (const sample of [[], [{ ...chat, stale: true }], [{ ...chat, envOffline: true }], [blocked]]) {
    assert.equal(evaluate(s, sample, 2).notices.length, 0)
    assert.deepEqual(s.authNotified, [bindingKey(chat)])
  }
  evaluate(s, [chat], 3)
  assert.equal(s.authNotified, undefined)
  assert.equal(evaluate(s, [blocked], 4).notices.length, 1)
  apply(s, { kind: 'dismiss', binding }, [], 5)
  evaluate(s, [], 6)
  assert.equal(s.authNotified, undefined)
})

test('Conflicting machine claims keep a legacy slot active in either traversal order', async () => {
  for (const reverse of [false, true]) {
    const { run, trees } = fakeRepo()
    const hub = resume(initialState(), 'H')
    const legacy = migrate(archive, 'A1')
    trees[1] = {
      id: 'A1', branch: 'slot-A1', isMainWorktree: false, comment: encode(legacy.mirror!, 'A1')
    }
    for (const id of ['A2', 'B2', 'H']) {
      const meta = id === 'H'
        ? { machineId: hub.machineId }
        : { machineId: 'machine-' + id, verifiedHistories: [['A1', id]] }
      trees.push({
        id, branch: 'slot-' + id, isMainWorktree: false,
        comment: encode(migrate(initialState(), id).mirror!, id, id, [id], undefined, meta)
      })
    }
    if (reverse) trees.reverse()
    const slot = await readSlots(run, 'H', true, 'repo', hub)
    assert.equal(slot.writers.get('A1'), 'A1')
    reconcileHosts(hub, [], slot.writers)
    merge(hub, slot.peers)
    assert.equal(hub.watches?.[0].runtimeId, 'A1')
    assert.ok(await slot.save(hub.mirror!, 'H', ['H']))
    assert.equal(slot.count, 4)
    const after = await readSlots(run, 'H', true, 'repo', hub)
    assert.equal(after.count, 4)
    assert.equal(after.writers.get('A1'), 'A1')
  }
})

test('A paired server without runtime metadata is selectable and keeps an explicit opt-out', async () => {
  const hosts = await discover(async () => ({ environments: [{ id: 'paired', name: 'Studio' }] }))
  const s = resume(initialState(), 'A')
  reconcileHosts(s, hosts)
  assert.equal(hosts[0].runtimeId, 'paired')
  apply(s, { kind: 'environment', id: 'paired', enabled: false }, [], 1)
  reconcileHosts(s, [{ ...hosts[0], runtimeId: 'B' }])
  assert.equal(s.environments?.paired.disabled, true)
  assert.equal(s.environments?.paired.enabled, false)
  assert.equal(s.runtimeAliases?.B, 'paired')
  assert.equal(s.syncConfig?.mode, 'off')
})

test('Slow tunnel budgets allow core reads and Home is watchable before failed enrichment', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const calls: string[] = []
  const run: Run = async (args, timeout) => {
    const remote = args.includes('paired')
    if (args[0] === 'environment') return { environments: [{ id: 'paired', runtimeId: 'B' }] }
    if (args[0] === 'status') {
      if (remote && timeout! < 2500) throw Error('probe timed out')
      return { runtime: { runtimeId: remote ? 'B' : 'A' } }
    }
    if (!remote) return { bots: [], worktrees: [], agents: [] }
    if (timeout! < 6000) throw Error('tunnel timed out')
    calls.push(args.slice(0, 2).join(' '))
    if (args[0] === 'bot' && args[1] === 'list') return { bots: [{ name: 'Studio' }] }
    if (args[1] === 'chats') return { chats: [{ id: 'one', home: true, title: 'Home' }] }
    await gate
    throw Error('optional metadata unavailable')
  }
  const c = new Circuit()
  c.fail(0)
  c.fail(1)
  assert.ok(await c.probe(scoped(run, 'paired'), 'B', c.retryAt))
  const host = mockHost()
  const w = await mountWorker({ default: (api) => start(api, run, undefined, true), deactivate }, { host })
  const tick = () => new Promise((resolve) => setTimeout(resolve, 3))
  try {
    await w.request('hub.act', { kind: 'refresh' })
    const enable = { kind: 'environment' as const, id: 'paired', enabled: true }
    await w.request('hub.act', enable)
    await tick()
    assert.deepEqual(calls.slice(0, 2), ['bot list', 'bot chats'])
    assert.ok((await w.request('hub.get')).hosts?.[0].loading)
    const watched = await w.request('hub.act', { kind: 'watch', binding: other })
    assert.equal(watched.watches?.[0].title, 'Home')
    release()
    await tick()
    await w.request('hub.act', { kind: 'refresh' })
    await tick()
    const result = await w.request('hub.get')
    assert.ok(!result.hosts?.[0].offline && !result.hosts?.[0].scanError)
    assert.ok(!result.hosts?.[0].loading)
    assert.equal(result.sessions[0].chatId, 'one')
    assert.equal(activeRows(result)[0].c.runtimeId, 'B')
    for (const cmd of ['worktree ps', 'agent list', 'bot item', 'bot work'])
      assert.ok(calls.includes(cmd))
  } finally {
    release()
    await w.deactivate()
  }
})

test('A remote item timeout keeps chats usable but rejects cached decisions until revalidated', async () => {
  let timeout = false
  let sends = 0
  const raw: Run = async (args) => {
    if (args[0] === 'status') return { runtime: { runtimeId: 'A' } }
    if (args[0] === 'environment') return { environments: [{ id: 'paired', runtimeId: 'B' }] }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'send') sends++
    if (args[0] === 'agent') return { agents: [] }
    if (args[1] === 'list') return { bots: args.includes('paired') ? [{ name: 'Studio' }] : [] }
    if (args[1] === 'chats') return { chats: [{ id: 'one', title: 'Review' }] }
    if (args[1] !== 'item') return { items: [] }
    if (timeout) throw Error('item timeout')
    return { items: [{
      status: 'needs_you', number: 1, chat: { id: 'one' },
      question: { eventId: 'event', text: 'Continue?' }
    }] }
  }
  const w = await mountWorker(
    { default: (api) => start(api, raw, undefined, true), deactivate },
    { host: mockHost() }
  )
  const scan = async () => {
    await w.request('hub.act', { kind: 'environment', id: 'paired', enabled: true })
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 2))
      const s = await w.request('hub.get')
      if (!s.hosts?.[0].loading && s.sessions[0]?.needs) return s.sessions[0]
    }
    throw Error('Missing decision')
  }
  const submit = () => w.request('hub.act', {
    kind: 'decide', binding: other, eventId: 'event', choices: [], note: 'Continue'
  })
  try {
    assert.ok(!(await scan()).decisionStale)
    timeout = true
    const cached = await scan()
    assert.equal(cached.needs?.items?.[0].eventId, 'event')
    assert.ok(cached.decisionStale && !cached.stale && !cached.envOffline)
    await assert.rejects(submit(), /Decision unavailable/)
    assert.equal(sends, 0)
    timeout = false
    assert.ok(!(await scan()).decisionStale)
    await submit()
    assert.equal(sends, 1)
  } finally {
    await w.deactivate()
  }
})

test('Enabling a host during queued rediscovery scans the replacement immediately', async () => {
  let release!: () => void
  const disk = new Promise<void>((resolve) => { release = resolve })
  let writing = false
  let replacement = false
  let scans = 0
  const raw: Run = async (args) => {
    if (args[0] === 'status') return { runtime: { runtimeId: 'A' } }
    if (args[0] === 'environment') return { environments: [{
      id: 'paired', runtimeId: replacement ? 'B2' : 'B', name: 'Studio'
    }] }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[0] === 'agent') return { agents: [] }
    if (args[1] === 'list') {
      if (!args.includes('paired')) return { bots: [] }
      scans++
      return { bots: [{ name: 'Studio' }] }
    }
    if (args[1] === 'chats') return { chats: [{ id: 'one' }] }
    return { items: [] }
  }
  const w = await mountWorker({
    default: (api) => start({
      ...api,
      storage: {
        ...api.storage,
        set: async (key, value) => {
          if (key === 'hub' && (value as State).runtimeAliases?.B2 === 'B') {
            writing = true
            await disk
          }
          return api.storage.set(key, value)
        }
      }
    }, raw, undefined, true),
    deactivate
  }, { host: mockHost() })
  const tick = () => new Promise((resolve) => setTimeout(resolve, 2))
  try {
    for (let i = 0; i < 50 && !(await w.request('hub.get')).hosts?.length; i++) await tick()
    assert.equal((await w.request('hub.get')).hosts?.[0].runtimeId, 'B')
    replacement = true
    const refresh = w.request('hub.act', { kind: 'refresh' })
    for (let i = 0; i < 50 && !writing; i++) await tick()
    assert.ok(writing)
    const enable = w.request('hub.act', { kind: 'environment', id: 'paired', enabled: true })
    await tick()
    assert.equal(scans, 0)
    release()
    await Promise.all([refresh, enable])
    for (let i = 0; i < 50 && !(await w.request('hub.get')).sessions.length; i++) await tick()
    assert.equal(scans, 1)
    assert.equal((await w.request('hub.get')).sessions[0].runtimeId, 'B')
  } finally {
    release()
    await w.deactivate()
  }
})

test('Unknown approval state preserves a persisted receipt even without a warm session cache', async () => {
  for (const failed of ['agent', 'worktree']) {
    const s = migrate(archive, 'A')
    s.authNotified = [bindingKey(other)]
    s.watches = [{ ...other, title: 'Review' }]
    let missing = true
    let blocked = true
    const read = async () => (await syncSessions(async (args) => {
      if (missing && args[0] === failed) throw Error('timeout')
      if (args[0] === 'worktree') return { worktrees: [] }
      if (args[0] === 'agent') return { agents: [
        { orcaSessionId: 'one', state: blocked && !missing ? 'blocked' : 'idle' }
      ] }
      if (args[1] === 'chats') return { chats: [{ id: 'one' }] }
      return { items: [] }
    }, [], [], 'Studio', 'B', true)).sessions
    const unknown = await read()
    assert.equal(unknown[0].authKnown, false)
    assert.ok(!unknown[0].permissionBlocked && !unknown[0].stale)
    assert.equal(evaluate(s, unknown, 1).notices.length, 0)
    assert.deepEqual(s.authNotified, [bindingKey(other)])
    missing = false
    assert.equal(evaluate(s, await read(), 2).notices.length, 0)
    blocked = false
    evaluate(s, await read(), 3)
    assert.equal(s.authNotified, undefined)
    blocked = true
    assert.equal(evaluate(s, await read(), 4).notices.length, 1)
  }
})

test('A missing host is rediscovered once outside the publication queue before enabling', async () => {
  let available = false
  let discoveries = 0
  let scans = 0
  const raw: Run = async (args) => {
    if (args[0] === 'status') return { runtime: { runtimeId: 'A' } }
    if (args[0] === 'environment') {
      discoveries++
      return { environments: available ? [{ id: 'paired', runtimeId: 'B' }] : [] }
    }
    if (args.includes('paired') && args[0] === 'bot' && args[1] === 'list') scans++
    return { bots: [], agents: [], worktrees: [] }
  }
  const w = await mountWorker(
    { default: (api) => start(api, raw, undefined, true), deactivate },
    { host: mockHost() }
  )
  try {
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(discoveries, 1)
    available = true
    const s = await w.request('hub.act', { kind: 'environment', id: 'paired', enabled: true })
    assert.equal(s.hosts?.[0].enabled, true)
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(discoveries, 2)
    assert.equal(scans, 1)
  } finally {
    await w.deactivate()
  }
})

test('A failed Alpha item read blocks its cached decision while Beta work is still pending', async () => {
  let release!: () => void
  const betaWork = new Promise<void>((resolve) => { release = resolve })
  let failAlpha = false
  let alphaFailed = false
  let betaWaiting = false
  let sends = 0
  const raw: Run = async (args) => {
    if (args[0] === 'status') return { runtime: { runtimeId: 'A' } }
    if (args[0] === 'environment') return { environments: [{ id: 'paired', runtimeId: 'B' }] }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'send') sends++
    if (args[0] === 'agent') return { agents: [] }
    if (args[1] === 'list') return {
      bots: args.includes('paired') ? [{ name: 'Alpha' }, { name: 'Beta' }] : []
    }
    const alpha = args.includes('--bot=Alpha')
    if (args[1] === 'chats') return { chats: [{ id: alpha ? 'one' : 'two' }] }
    if (args[1] === 'work') {
      if (failAlpha && !alpha) {
        betaWaiting = true
        await betaWork
        betaWaiting = false
      }
      return { items: [] }
    }
    if (failAlpha && alpha) {
      alphaFailed = true
      throw Error('Alpha item timeout')
    }
    return { items: [{
      status: 'needs_you', number: 1, chat: { id: alpha ? 'one' : 'two' },
      question: { eventId: alpha ? 'evt1' : 'evt2', text: 'Continue?' }
    }] }
  }
  const w = await mountWorker(
    { default: (api) => start(api, raw, undefined, true), deactivate },
    { host: mockHost() }
  )
  const scan = () => w.request('hub.act', { kind: 'environment', id: 'paired', enabled: true })
  const submit = () => w.request('hub.act', {
    kind: 'decide', binding: { ...other, botName: 'Alpha' }, eventId: 'evt1', choices: [], note: 'Yes'
  })
  const tick = () => new Promise((resolve) => setTimeout(resolve, 2))
  const settled = async () => {
    for (let i = 0; i < 50; i++) {
      await tick()
      const s = await w.request('hub.get')
      if (!s.hosts?.[0].loading && s.sessions.length === 2) return s.sessions
    }
    throw Error('Scan did not settle')
  }
  try {
    await scan()
    assert.equal((await settled())[0].needs?.items?.[0].eventId, 'evt1')
    failAlpha = true
    await scan()
    for (let i = 0; i < 50 && !(alphaFailed && betaWaiting); i++) await tick()
    assert.ok(alphaFailed && betaWaiting)
    await assert.rejects(submit(), /Decision unavailable/)
    assert.equal(sends, 0)
    const mid = await w.request('hub.get')
    assert.ok(mid.hosts?.[0].loading && betaWaiting)
    assert.ok(mid.sessions.find((c) => c.botName === 'Alpha')?.decisionStale)
    assert.ok(!mid.sessions.find((c) => c.botName === 'Beta')?.decisionStale)
    release()
    assert.ok((await settled())[0].decisionStale)
    failAlpha = false
    await scan()
    assert.ok(!(await settled())[0].decisionStale)
    await submit()
    assert.equal(sends, 1)
  } finally {
    release()
    await w.deactivate()
  }
})

test('A marked local repository connects automatically and Off survives restart until This Mac', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'panel-sync-')))
  const repo = join(dir, 'hub-repo')
  const git = join(repo, '.git')
  const host = mockHost()
  let checks = 0
  const launch = () => mountWorker({
    default: api => start(api, async args => {
      if (args[0] === 'repo') throw Error('isolate native registration')
      return { runtime: { runtimeId: 'A' }, environments: [], worktrees: [], agents: [], bots: [] }
    }, undefined, true, () => {
      checks++
      return localHubPresent(repo)
    }), deactivate
  }, { host })
  try {
    await mkdir(join(git, 'objects'), { recursive: true })
    await mkdir(join(git, 'refs'))
    await mkdir(join(git, 'logs'))
    await writeFile(join(git, 'HEAD'), 'ref: refs/heads/main\n')
    assert.ok(!await localHubPresent(repo))
    await writeFile(join(git, 'logs', 'HEAD'),
      '0'.repeat(40) + ' ' + 'a'.repeat(40) + ' Task Hub <task-hub@localhost> 100 +0000\tcommit (initial): Task Hub sync\n')
    assert.ok(await localHubPresent(repo))
    await writeFile(join(git, 'logs', 'HEAD'), '')
    await writeFile(join(git, 'task-hub.sync.v2'), 'task-hub.sync.v2')
    await symlink(repo, join(dir, 'link'))
    assert.ok(!await localHubPresent(join(dir, 'link')))
    const w = await launch()
    try {
      for (let i = 0; i < 50 && (await w.request('hub.get')).syncConfig?.mode !== 'hub'; i++)
        await new Promise(r => setTimeout(r, 3))
      assert.equal((await w.request('hub.get')).syncConfig?.mode, 'hub')
      await w.request('hub.act', { kind: 'mirror', mode: 'off', targetEnvId: null })
      assert.equal((host.data().storage.hub as State).localSyncPaused, true)
    } finally { await w.deactivate() }
    const again = await launch()
    try {
      assert.equal((await again.request('hub.get')).syncConfig?.mode, 'off')
      assert.equal(checks, 1)
      await again.request('hub.act', { kind: 'mirror', mode: 'hub', targetEnvId: null })
      assert.equal((host.data().storage.hub as State).localSyncPaused, false)
      assert.equal((await again.request('hub.get')).syncConfig?.mode, 'hub')
    } finally { await again.deactivate() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('Legacy preferences never poll idle machines, a picker retries immediately and Watch keeps demand', async () => {
  const s = migrate(initialState(), 'A')
  s.environments = { paired: { enabled: true, runtimeId: 'B' } }
  Object.assign(s.settings!, { enabledEnvironments: ['paired'] })
  const calls: string[] = []
  let fail = true
  const raw: Run = async args => {
    if (args[0] === 'environment') return { environments: [{ id: 'paired', runtimeId: 'B' }, { id: 'idle' }] }
    if (args.includes('idle')) calls.push('idle')
    if (args.includes('paired')) {
      calls.push(args[1])
      if (fail) throw Error('timeout')
      if (args[1] === 'list') return { bots: [{ name: 'Studio' }] }
      if (args[1] === 'chats') return { chats: [{ id: 'one', title: 'Review' }] }
    }
    return { runtime: { runtimeId: 'A' }, worktrees: [], agents: [], bots: [], items: [] }
  }
  const w = await mountWorker({ default: api => start(api, raw, undefined, true), deactivate },
    { host: mockHost({ storage: { hub: JSON.parse(JSON.stringify(s)) } }) })
  const tick = () => new Promise(r => setTimeout(r, 8))
  const select = (enabled: boolean) => w.request('hub.act', { kind: 'environment', id: 'paired', enabled })
  try {
    await tick()
    await w.request('hub.act', { kind: 'refresh' })
    await tick()
    assert.equal(calls.length, 0)
    await select(true)
    await tick()
    await w.request('hub.act', { kind: 'refresh' })
    await tick()
    assert.ok((await w.request('hub.get')).hosts?.[0].offline)
    fail = false
    await select(true)
    await tick()
    assert.equal((await w.request('hub.get')).sessions[0].runtimeId, 'B')
    await w.request('hub.act', { kind: 'watch', binding: other })
    await select(false)
    calls.length = 0
    await w.request('hub.act', { kind: 'refresh' })
    await tick()
    assert.ok(calls.includes('chats') && !calls.includes('idle'))
    await w.request('hub.act', { kind: 'dismiss', binding: other })
    calls.length = 0
    await w.request('hub.act', { kind: 'refresh' })
    await tick()
    assert.deepEqual(calls, [])
  } finally { await w.deactivate() }
})

test('An unassigned task probes each unknown runtime once, then polls only the matching installation', async () => {
  const s = migrate(initialState(), 'A')
  apply(s, { kind: 'create', edit: { title: 'Bound', binding: other } }, [{ ...chat, ...other }], 10)
  capture(s, 10)
  const calls: string[] = []
  const raw: Run = async (args, timeout) => {
    if (args[0] === 'environment') return { environments: [{ id: 'paired' }, { id: 'idle' }] }
    const env = args.at(-1)
    if (env !== 'local') {
      calls.push(env + ':' + args[0])
      if (args[0] === 'status') {
        assert.equal(timeout, 8000)
        return { runtime: { runtimeId: env === 'paired' ? 'B' : 'C' } }
      }
    }
    return { runtime: { runtimeId: 'A' }, worktrees: [], agents: [], bots: [], items: [] }
  }
  const w = await mountWorker({ default: api => start(api, raw, undefined, true), deactivate },
    { host: mockHost({ storage: { hub: JSON.parse(JSON.stringify(s)) } }) })
  try {
    for (let i = 0; i < 3; i++) {
      await new Promise(r => setTimeout(r, 10))
      await w.request('hub.act', { kind: 'refresh' })
    }
    assert.deepEqual(calls.filter(x => x.startsWith('idle:')), ['idle:status'])
    assert.equal(calls.filter(x => x === 'paired:status').length, 1)
    assert.ok(calls.filter(x => x === 'paired:bot').length >= 2)
  } finally { await w.deactivate() }
})

test('A missing sync source asks for setup without remote creation, then imported watches wake a third host', async () => {
  const { run, trees } = fakeRepo()
  const primary = migrate(initialState(), 'A')
  const third = { ...binding, runtimeId: 'C' }
  apply(primary, { kind: 'watch', binding: third }, [{ ...chat, ...third }], 10)
  capture(primary, 10)
  trees[1].comment = encode(primary.mirror!, 'A', 'A')
  const client = migrate(initialState(), 'B')
  client.syncConfig = { mode: 'client', targetEnvId: 'paired' }
  let available = false
  const commands: string[] = []
  const raw: Run = async args => {
    if (args[0] === 'environment') return { environments: [
      { id: 'paired', runtimeId: 'A' }, { id: 'third', runtimeId: 'C' }
    ] }
    if (args[0] === 'repo') {
      commands.push(args[1])
      if (!available) return { repos: [] }
      return run(args)
    }
    if (args[0] === 'worktree' && args[1] !== 'ps') return run(args)
    if (args.includes('third')) {
      commands.push('third')
      if (args[1] === 'list') return { bots: [{ name: 'Studio' }] }
      if (args[1] === 'chats') return { chats: [{ id: 'one', title: 'Review' }] }
    }
    return { runtime: { runtimeId: 'B' }, agents: [], bots: [], worktrees: [], items: [] }
  }
  const w = await mountWorker({ default: api => start(api, raw, undefined, true), deactivate },
    { host: mockHost({ storage: { hub: JSON.parse(JSON.stringify(client)) } }) })
  try {
    for (let i = 0; i < 50 && (await w.request('hub.get')).syncStatus !== 'Setup'; i++)
      await new Promise(r => setTimeout(r, 3))
    assert.equal((await w.request('hub.get')).syncStatus, 'Setup')
    assert.deepEqual(commands, ['list'])
    available = true
    await w.request('hub.act', { kind: 'refresh' })
    for (let i = 0; i < 50 && !(await w.request('hub.get')).sessions.length; i++)
      await new Promise(r => setTimeout(r, 3))
    const snapshot = await w.request('hub.get')
    assert.equal(snapshot.watches?.[0].runtimeId, 'C')
    assert.equal(activeRows(snapshot)[0].c.runtimeId, 'C')
    assert.ok(commands.includes('third'))
  } finally { await w.deactivate() }
})

test('Verified histories collapse placeholder and rotated watches without a third writer slot', async () => {
  for (const old of ['primaryEnv', 'C1']) {
    const { run, trees } = fakeRepo()
    const primary = resume(initialState(), 'A')
    const peer = resume(initialState(), 'B')
    for (const [s, runtimeId] of [[primary, old], [peer, 'C2']] as const) {
      const b = { ...binding, runtimeId }
      apply(s, { kind: 'watch', binding: b }, [{ ...chat, ...b }], 12)
      capture(s, 12)
    }
    primary.environments = { primaryEnv: {
      enabled: false, installationId: 'compute', runtimeId: old, seenRuntimeIds: [old, 'C2']
    } }
    const primarySlot = await readSlots(run, 'A', false, 'repo', primary)
    await primarySlot.save(primary.mirror!, 'A', ['A'], primary.environments)
    const slot = await readSlots(run, 'B', false, 'repo', peer)
    assert.equal(slot.writers.get(old), 'C2')
    const [host] = reconcileHosts(peer, [{ id: 'secondaryEnv', name: 'Compute', runtimeId: 'C2' }], slot.writers)
    merge(peer, slot.peers)
    assert.equal(peer.watches?.length, 1)
    assert.equal(peer.watches?.[0].runtimeId, host.runtimeId)
    assert.equal(host.runtimeId, 'C2')
    assert.equal(trees.length, 2)
  }
})

test('Ambiguous verified non-writer histories never redirect a shared key or independent machines', async () => {
  const { run, trees } = fakeRepo()
  for (const id of ['A', 'B']) {
    const s = resume(initialState(), id)
    const comment = encode(s.mirror!, id, id, [id], undefined, {
      machineId: s.machineId, verifiedHistories: [['C1', id + 'new'], ['A', 'B', 'mixed']]
    })
    if (id === 'A') trees[1].comment = comment
    else trees.push({ id, branch: 'slot-B', comment, isMainWorktree: false })
  }
  for (let i = 0; i < 2; i++) {
    trees.reverse()
    const { writers } = await readSlots(run, 'H', false, 'repo')
    assert.ok(!writers.has('C1') && !writers.has('mixed'))
    assert.equal(writers.get('A'), 'A')
    assert.equal(writers.get('B'), 'B')
  }
})

test('An imported C2 watch rechecks an old C1 pairing once despite absent or stale discovery', async () => {
  for (const runtimeId of [undefined, 'C1']) {
    const { run, trees } = fakeRepo()
    const primary = resume(initialState(), 'A')
    const b = { ...binding, runtimeId: 'C2' }
    apply(primary, { kind: 'watch', binding: b }, [{ ...chat, ...b }], 11)
    capture(primary, 11)
    trees[1].comment = encode(primary.mirror!, 'A', 'A')
    const client = resume(initialState(), 'B')
    client.environments = { compute: { enabled: false, runtimeId: 'C1', seenRuntimeIds: ['C1'] } }
    client.syncConfig = { mode: 'client', targetEnvId: 'primary' }
    let probes = 0
    const raw: Run = async args => {
      if (args[0] === 'environment') return { environments: [
        { id: 'primary', runtimeId: 'A' }, { id: 'compute', runtimeId }
      ] }
      if (args[0] === 'repo' || (args[0] === 'worktree' && args[1] !== 'ps')) return run(args)
      if (args[0] === 'status') {
        if (args.includes('compute')) probes++
        return { runtime: { runtimeId: args.includes('compute') ? 'C2' : args.includes('primary') ? 'A' : 'B' } }
      }
      if (args.includes('compute') && args[1] === 'list') return { bots: [{ name: 'Studio' }] }
      if (args[1] === 'chats') return { chats: [{ id: 'one', title: 'Review' }] }
      return { worktrees: [], agents: [], bots: [], items: [] }
    }
    const w = await mountWorker({ default: api => start(api, raw, undefined, true), deactivate },
      { host: mockHost({ storage: { hub: JSON.parse(JSON.stringify(client)) } }) })
    try {
      for (let i = 0; i < 50 && !(await w.request('hub.get')).sessions.length; i++)
        await new Promise(r => setTimeout(r, 3))
      for (let i = 0; i < 2; i++) {
        await w.request('hub.act', { kind: 'refresh' })
        await new Promise(r => setTimeout(r, 8))
      }
      const s = await w.request('hub.get')
      assert.equal(probes, 1)
      assert.equal(s.sessions.length, 1)
      assert.equal(s.watches?.length, 1)
      assert.equal(bindingKey(s.watches![0]), bindingKey(s.sessions[0]))
    } finally { await w.deactivate() }
  }
})

test('Unrelated online identities stay quiet until advertised identity changes', async () => {
  const client = resume(initialState(), 'B')
  const missing = { ...binding, runtimeId: 'C2' }
  apply(client, { kind: 'watch', binding: missing }, [{ ...chat, ...missing }], 10)
  capture(client, 10)
  let installationId = 'first'
  const calls: string[] = []
  const raw: Run = async args => {
    if (args[0] === 'environment') return { environments: [{ id: 'server', installationId }] }
    if (args.includes('server')) calls.push(args[0])
    return { runtime: { runtimeId: args.includes('server') ? 'other' : 'B' }, bots: [], agents: [], worktrees: [] }
  }
  const w = await mountWorker({ default: api => start(api, raw, undefined, true), deactivate },
    { host: mockHost({ storage: { hub: JSON.parse(JSON.stringify(client)) } }) })
  try {
    for (const id of ['first', 'first', 'second', 'second']) {
      installationId = id
      await w.request('hub.act', { kind: 'refresh' })
      await new Promise(r => setTimeout(r, 8))
    }
    assert.deepEqual(calls, ['status', 'status'])
  } finally { await w.deactivate() }
})
