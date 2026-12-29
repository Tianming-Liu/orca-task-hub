import { assert, test, mockHost, mountWorker } from 'orca/testing'
import { capture, migrate, merge, decode, encode, slots, confirmSlot } from './sync'
import { apply, evaluate } from './model'
import {
  bindingKey,
  decodeKey,
  initialState,
  type State,
  type Session,
  type Action
} from './protocol'
import { Circuit, scoped, openChat, sendMessage, discover, type Run } from './cli'
import { start, deactivate } from './worker'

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
    assert.deepEqual(a.tasks, b.tasks)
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
  assert.ok(a.dismissedAutoSignatures?.[bindingKey(other)])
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
  assert.deepEqual(timeouts, [1500, 2000, 3500, 8000, 8000, 8000])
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

test('Two failed scans keep the last remote row offline and suppress further remote commands', async () => {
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
    await w.request('hub.act', { kind: 'refresh' })
    await w.request('hub.sync')
    await tick()
    assert.equal(count, calls)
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
    assert.equal(next.mirror!.sessionPrefs[k].state, 'normal')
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

test('A mirror without Sessions backs off on transport failures and recovers through a single status probe', async () => {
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
      if (args[0] === 'bot') throw Error('Sessions disabled')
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
    assert.equal(scans, 2)
    offline = false
    Date.now = () => original() + 16000
    await w.request('hub.act', { kind: 'refresh' })
    await tick()
    const s = await w.request('hub.get')
    assert.equal(probes, 1)
    assert.equal(s.hosts?.[0].enabled, false)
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
  apply(a, pin, [chat], 100)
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
