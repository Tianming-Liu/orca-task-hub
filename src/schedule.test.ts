import { test, assert, mountWorker, mockHost } from 'orca/testing'
import {
  eligibleReply,
  captureBaseline,
  scheduleDigest,
  reconcileItems,
  parsePlan,
  risk,
  bucket,
  handshake,
  statusText,
  stamp,
  shortId
} from './schedule'
import { initialState, bindingKey, type Task, type Session } from './protocol'
import { apply, evaluate } from './model'
import { capture, merge, migrate, encode, decode } from './sync'
import * as worker from './worker'
import { readSession } from './cli'
// @ts-ignore Shared panel helpers
import { cardState, computeTelemetry } from './panel-view.js'
// @ts-ignore shared panel helper
import { slots } from './slots.js'

const at = (h: number, m = 0) => +new Date(2026, 11, 30, h, m)
const binding = { botName: 'Example', chatId: 'chat' }
const chat: Session = {
  ...binding,
  title: 'goal',
  lastActivityAt: at(16),
  lastAsked: '',
  lastSaid: '',
  replySignature: '',
  running: false
}
const block =
  '### [TASK-HUB abc]\n> status: ON_TRACK\n#### 12-30 14:00–18:00\n- [ ] test\n- [ ] publish'
const task = (): Task => ({
  id: 'abc',
  source: 'manual',
  priority: 'P0',
  title: 'goal',
  bucket: 'today',
  binding,
  order: 1,
  ...parsePlan(block, 'abc', true, at(14))
})

test('Last assistant block isolates body lists, task IDs and first-turn risk', () => {
  assert.equal(parsePlan('- [x] task', 'abc', true, at(14)), undefined)
  assert.equal(parsePlan(block, 'def', true, at(14)), undefined)
  assert.equal(
    parsePlan(block + '\n### [TASK-HUB other]', 'abc', true, at(14))?.planStatus,
    'on_track'
  )
  const bare = block.replace(' abc', '')
  assert.equal(parsePlan(bare, 'abc', false, at(14)), undefined)
  const plan = parsePlan(
    '- [ ] ignore\n' +
      bare.replace(': ON_TRACK', '： at_risk： 需延期').replace('[ ] test', '[x] test'),
    'abc',
    true,
    at(14)
  )!
  assert.equal(plan.riskText, '需延期')
  assert.equal(plan.checkpoints[0].items.length, 2)
  assert.equal(plan.checkpoints[0].items[0].done, true)
  assert.equal(plan.checkpoints[0].items[0].id, task().checkpoints![0].items[0].id)
  assert.equal(parsePlan(block.replace('12-30', '02-30'), 'abc', true, at(14)), undefined)
})
test('Plan limits, AUTO midnight and explicit next day', () => {
  for (const next of ['次日', '']) {
    const plan = parsePlan(
      block + '\n#### 2026-12-30 22:00—' + next + '14:00 [AUTO]\n- [ ] batch',
      'abc',
      true,
      at(14)
    )!
    const cp = plan.checkpoints[1]
    assert.equal(cp.endAt, at(38))
    const t = { ...task(), checkpoints: [cp] }
    assert.equal(risk(t, chat, at(32), undefined), undefined)
    assert.equal(risk(t, chat, at(38), undefined), 'overdue')
  }
  const many =
    block +
    Array.from(
      { length: 10 },
      (_, i) =>
        '\n#### 12-31 14:00-18:00' +
        Array.from({ length: 9 }, (_, j) => '\n- [ ] ' + i + j + 'x'.repeat(90)).join('')
    ).join('')
  const cps = parsePlan(many, 'abc', true, at(14))!.checkpoints
  assert.equal(cps.length, 8)
  assert.equal(cps[1].items.length, 6)
  assert.equal(cps[1].items[0].text.length, 80)
})
test('Slots and automatic grouping respect custom hours and local cutoff', () => {
  assert.equal(slots(at(20, 59))[0].id, 'tonight_end')
  assert.equal(slots(at(21))[0].at, at(42))
  assert.equal(slots(at(21)).length, 4)
  assert.equal(slots(at(21), {}, true).at(-1).id, 'agent_estimate')
  assert.equal(slots(at(18), { workStartHour: 10, workEndHour: 19 })[0].at, at(39))
  const t = task()
  assert.equal(bucket(t, chat, at(12), undefined), 'today')
  assert.equal(bucket(t, chat, at(14), undefined), 'active')
  assert.equal(
    bucket({ ...t, checkpoints: [], targetAt: at(42) }, chat, at(23), undefined),
    'later'
  )
  assert.equal(bucket(t, { ...chat, running: true }, at(12), undefined), 'active')
})
test('Lag requires 75%, 35 points and 20 idle minutes, recovers and never chimes on completion', () => {
  const t = task(),
    s = initialState()
  s.tasks = [t]
  assert.equal(risk(t, chat, at(16, 59), s.settings), undefined)
  assert.equal(risk(t, { ...chat, lastActivityAt: at(16, 41) }, at(17), s.settings), undefined)
  assert.equal(evaluate(s, [chat], at(17)).notices.length, 1)
  assert.equal(evaluate(s, [chat], at(17, 1)).notices.length, 0)
  evaluate(s, [{ ...chat, running: true }], at(17, 2))
  assert.equal(t.risk, undefined)
  assert.equal(evaluate(s, [chat], at(17, 3)).notices.length, 0)
  assert.equal(risk(t, chat, at(18), undefined), 'overdue')
  assert.equal(risk(t, chat, at(22), undefined), undefined)
  assert.equal(risk(t, chat, at(37, 59), undefined), undefined)
  assert.equal(risk(t, chat, at(38), undefined), 'overdue')
  for (const item of t.checkpoints![0].items) item.agentDone = item.done = true
  assert.equal(evaluate(s, [chat], at(18)).notices.length, 0)
  assert.equal(t.risk, undefined)
})
test('Sleep excluded from elapsed work, explicit risk and disabled priority', () => {
  const s = initialState(),
    t = task()
  s.tasks = [t]
  Object.assign(t.checkpoints![0], { startAt: at(20), endAt: at(40) })
  assert.equal(risk(t, chat, at(38), undefined), undefined)
  assert.equal(risk(t, chat, at(39), undefined), 'lag')
  t.planStatus = 'at_risk'
  s.rules.P0.enabled = false
  assert.equal(evaluate(s, [chat], at(21)).notices.length, 0)
  assert.equal(t.risk, 'explicit')
  assert.equal(risk(t, chat, at(23), undefined), 'explicit')
})
test('Two hosts merge manual overrides by item and discard them on later agent replan', () => {
  const a = migrate(initialState(), 'A'),
    b = migrate(initialState(), 'B')
  const t = task()
  t.binding = { ...binding, runtimeId: 'A' }
  t.scheduleHlc = stamp(a, 10)
  t.lastParsedSig = 'private'
  t.notifiedRiskSig = 'private'
  a.tasks.push(t)
  capture(a, 10)
  const peer = decode(encode(a.mirror!, 'A'), 'slot-A')!
  assert.ok(!JSON.stringify(peer).includes('private'))
  merge(b, [peer])
  const item = t.checkpoints![0].items[0].id
  apply(a, { kind: 'check', id: t.id, item, done: true }, [], 20)
  apply(b, { kind: 'check', id: t.id, item, done: false }, [], 21)
  capture(a, 20)
  capture(b, 21)
  merge(a, [b.mirror!])
  assert.equal(a.tasks[0].checkpoints![0].items[0].manualDone, false)
  Object.assign(a.tasks[0], parsePlan(block.replace('[ ] test', '[x] test'), 'abc', true, at(14)), {
    scheduleHlc: stamp(a, 30)
  })
  capture(a, 30)
  merge(b, [a.mirror!])
  const updated = b.tasks[0].checkpoints![0].items[0]
  assert.equal(updated.done, true)
  assert.equal(updated.manualDone, undefined)
  apply(b, { kind: 'edit', id: t.id, edit: { done: true } }, [], 40)
  assert.equal(b.tasks[0].checkpoints, undefined)
})
test('Dismiss is silent, replicated for normal preferences, and a new question returns', async () => {
  const calls: string[][] = []
  const c = { ...chat, needs: { key: 'same', text: 'first' } }
  const hub = migrate(initialState(), 'A')
  const session = { ...c, runtimeId: 'A' }
  const host = mockHost({ storage: { hub } })
  const w = await mountWorker(
    {
      default: (orca) =>
        worker.start(
          orca,
          async (args) => {
            calls.push(args)
            return {}
          },
          [session]
        ),
      deactivate: worker.deactivate
    },
    { host }
  )
  try {
    const sig = (await w.request('hub.get')).sessions[0].decisionSig!
    const hidden = await w.request('hub.act', { kind: 'dismiss-decision', binding: session, sig })
    assert.equal(hidden.sessions[0].needs, undefined)
    assert.equal(calls.length, 0)
    const peer = migrate(initialState(), 'B')
    merge(peer, [decode(encode((host.data().storage.hub as typeof hub).mirror!, 'A'), 'slot-A')!])
    assert.equal(peer.dismissedDecisions?.[bindingKey(session)].dismissedDecisionSig, sig)
    session.needs.text = 'next'
    assert.equal((await w.request('hub.act', { kind: 'refresh' })).sessions[0].needs?.text, 'next')
  } finally {
    await w.deactivate()
  }
})
test('Bound creation, replan and debounced bilingual Status use agent send', async () => {
  const calls: string[][] = []
  const w = await mountWorker(
    {
      default: (orca) =>
        worker.start(
          orca,
          async (args) => {
            calls.push(args)
            return {}
          },
          [chat]
        ),
      deactivate: worker.deactivate
    },
    { host: mockHost() }
  )
  try {
    const t = (
      await w.request('hub.act', {
        kind: 'create',
        edit: { binding, title: 'ship', targetSlot: 'agent_estimate' }
      })
    ).tasks[0]
    assert.equal(calls[0][1], 'read')
    assert.ok(calls[1].join(' ').includes('AT_RISK'))
    assert.ok(handshake(t, { language: 'zh' }, at(14)).includes('22:00-14:00 [AUTO]'))
    await w.request('hub.act', { kind: 'replan', id: t.id })
    await Promise.all([1, 2].map(() => w.request('hub.act', { kind: 'status', binding })))
    assert.deepEqual(calls.map((args) => args[1]), ['read', 'send', 'read', 'send', 'send'])
    assert.ok(calls[4].join(' ').includes('### [TASK-HUB ' + shortId(t) + ']'))
    assert.ok(statusText(undefined, { language: 'zh' }).includes('请勿打断'))
    assert.ok(!statusText(undefined, undefined).includes('TASK-HUB'))
  } finally {
    await w.deactivate()
  }
})
test('Full scans read only changed signatures once and parse only the latest assistant message', async () => {
  const hub = initialState()
  const t = task()
  delete t.checkpoints
  delete t.riskText
  t.planStatus = 'pending'
  hub.tasks = [t]
  let sig = 'one',
    reads = 0
  const host = mockHost({ storage: { hub } })
  const w = await mountWorker(
    {
      default: (orca) =>
        worker.start(orca, async ([cmd, sub]) => {
          if (cmd === 'bot' && sub === 'list') return { bots: [{ name: binding.botName }] }
          if (sub === 'chats') return { chats: [{ id: binding.chatId, lastSaid: sig }] }
          if (cmd === 'agent' && sub === 'read') {
            reads++
            return {
              entries: [
                { kind: 'message', role: 'assistant', text: block },
                {
                  kind: 'message',
                  role: 'assistant',
                  text: sig === 'one' ? 'ordinary' : block.replace('[ ] test', '[x] test')
                },
                { kind: 'message', role: 'user', text: block }
              ]
            }
          }
          return { worktrees: [], items: [], agents: [] }
        }),
      deactivate: worker.deactivate
    },
    { host }
  )
  try {
    const refresh = () => w.request('hub.act', { kind: 'refresh' })
    await refresh()
    await refresh()
    assert.equal(reads, 1)
    assert.equal((await w.request('hub.get')).tasks[0].checkpoints, undefined)
    sig = 'two'
    await refresh()
    await refresh()
    assert.equal(reads, 2)
    assert.equal((await w.request('hub.get')).tasks[0].checkpoints?.[0].items[0].done, true)
  } finally {
    await w.deactivate()
  }
})

test('Yearless blocks use nearest year and explicit risk overrides future AUTO and sleep', () => {
  const ref = +new Date(2027, 0, 1)
  for (const [date, now, year] of [
    ['12-31', ref, 2026],
    ['01-01', ref - 86400000, 2027]
  ] as const) {
    const plan = parsePlan(
      block
        .replace('12-30', date)
        .replace('18:00', '18:00 [AUTO]')
        .replace('ON_TRACK', 'AT_RISK: too short'),
      'abc',
      true,
      now
    )!
    assert.equal(new Date(plan.checkpoints[0].startAt).getFullYear(), year)
    const t = { ...task(), ...plan }
    assert.equal(risk(t, chat, now, undefined), 'explicit')
    assert.equal(risk({ ...t, done: true }, chat, now, undefined), undefined)
  }
})
test('Editing estimated tasks keeps the negotiated deadline', () => {
  const s = initialState()
  const t = { ...task(), targetSlot: 'agent_estimate', targetAt: at(18) }
  s.tasks = [t]
  apply(
    s,
    {
      kind: 'edit',
      id: t.id,
      edit: { title: 'new', priority: 'P2', targetSlot: 'agent_estimate' }
    },
    [chat],
    at(16)
  )
  assert.equal(t.targetAt, at(18))
})
test('Older peer changing the binding cannot retain a plan, even if the task edit wins locally', () => {
  for (const next of [undefined, 'different', 'chat']) {
    const s = migrate(initialState(), 'A')
    const t = {
      ...task(),
      binding: { ...binding, runtimeId: 'A' },
      scheduleHlc: stamp(s, 10),
      riskText: 'late',
      planStatus: 'at_risk' as const
    }
    s.tasks = [t]
    capture(s, 10)
    const m = decode(encode(s.mirror!, 'A'), 'slot-A')!
    const row = m.tasksById.abc
    if (!('id' in row)) throw Error()
    row.binding = next ? { ...t.binding, chatId: next } : undefined
    row.bindingHlc = row.hlc = [20, 0, 'B']
    if (next !== 'chat') {
      delete row.scheduleBindingKey
      delete row.scheduleHlc
      delete row.checkpoints
      delete row.planStatus
    }
    t.title = 'new'
    capture(s, 30)
    merge(s, [m])
    assert.equal(s.tasks[0].binding?.chatId, next)
    for (const key of ['checkpoints', 'riskText', 'planStatus', 'scheduleBindingKey'] as const)
      assert.equal(s.tasks[0][key], undefined)
  }
})
test('Status targets one card or lists every open task and routes each trailing block', async () => {
  const second = { ...task(), id: 'xyz' }
  const combined = block + '\n' + block.replace('abc', 'xyz').replace('ON_TRACK', 'AT_RISK: late')
  assert.equal(parsePlan(combined, 'abc', false, at(14))?.planStatus, 'on_track')
  assert.equal(parsePlan(combined, 'xyz', false, at(14))?.planStatus, 'at_risk')
  for (const taskId of ['xyz', undefined]) {
    const sent: string[] = []
    const hub = initialState()
    hub.tasks = [task(), second, { ...task(), id: 'closed', done: true }]
    const host = mockHost({ storage: JSON.parse(JSON.stringify({ hub })) })
    const w = await mountWorker(
      {
        default: (orca) =>
          worker.start(
            orca,
            async (args) => {
              sent.push(args.join(' '))
              return {}
            },
            [chat]
          ),
        deactivate: worker.deactivate
      },
      { host }
    )
    try {
      await w.request('hub.act', { kind: 'status', binding, ...(taskId ? { taskId } : {}) })
      assert.equal(sent[0].includes('[TASK-HUB abc]'), !taskId)
      assert.ok(sent[0].includes('[TASK-HUB xyz]'))
      assert.ok(!sent[0].includes('closed'))
    } finally {
      await w.deactivate()
    }
  }
})

async function livePlan(
  t: Task | undefined,
  read: () => Promise<string | { role: string; text: string }[]>,
  initialSaid = 'a'.repeat(250)
) {
  const hub = initialState()
  hub.tasks = t ? [t] : []
  hub.localRuntimeId = t?.binding?.runtimeId
  const host = mockHost({ storage: JSON.parse(JSON.stringify({ hub })) })
  const live = { running: false, sig: initialSaid, reads: 0, failSend: false, activity: 1, sent: [] as string[] }
  const w = await mountWorker(
    {
      default: (orca) =>
        worker.start(orca, async ([cmd, sub, ...args]) => {
          if (cmd === 'bot' && sub === 'list') return { bots: [{ name: binding.botName }] }
          if (sub === 'chats')
            return { chats: [{ id: binding.chatId, lastSaid: live.sig, lastActivityAt: live.activity }] }
          if (sub === 'send') {
            if (live.failSend) throw Error('send failed')
            live.sent.push(args.join(' '))
          }
          if (cmd === 'agent' && sub === 'read') {
            if (args[args.indexOf('--limit') + 1] !== '8') live.reads++
            const data = await read()
            const entries = typeof data === 'string' ? [{ role: 'assistant', text: data }] : data
            return { entries: entries.map((entry) => ({ kind: 'message', ...entry })) }
          }
          return {
            worktrees: [],
            items: [],
            agents: [{ orcaSessionId: binding.chatId, state: live.running ? 'working' : 'idle' }]
          }
        }),
      deactivate: worker.deactivate
    },
    { host }
  )
  const refresh = async () => {
    await w.request('hub.act', { kind: 'refresh' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    return (await w.request('hub.get')).tasks[0]
  }
  return { live, w, refresh, host }
}
test('Cold cache and in-flight manual edits survive an older reply; sibling edits stay intact', async () => {
  const original = Date.now
  Date.now = () => at(15)
  let release!: (s: string) => void
  const gate = new Promise<string>((r) => (release = r))
  const t = task()
  t.planStatus = 'at_risk'
  t.riskText = 'stale'
  const items = t.checkpoints![0].items
  items[0].manualDone = true
  items[0].manualHlc = '0000000000000001-0000000000-A'
  let reply = gate
  const { w, refresh, live, host } = await livePlan(t, () => reply)
  try {
    await refresh()
    assert.equal(live.reads, 1)
    await w.request('hub.act', { kind: 'check', id: t.id, item: items[1].id, done: false })
    release(block.replace('[ ] publish', '[x] publish'))
    const updated = await refresh()
    const [one, two] = updated.checkpoints![0].items
    assert.equal(one.manualDone, true)
    assert.equal(two.agentDone, true)
    assert.equal(two.manualDone, false)
    assert.equal(host.calls.filter((c) => c.method === 'notifications.show').length, 0)
    live.sig = 'next'
    reply = Promise.resolve(block)
    const next = await refresh()
    assert.equal(next.checkpoints![0].items[0].manualDone, true)
    assert.equal(next.checkpoints![0].items[1].manualDone, undefined)
  } finally {
    Date.now = original
    await w.deactivate()
  }
})
test('Read timeout backs off, retries, then reads the unchanged long prefix on idle exactly once', async () => {
  const original = Date.now
  let now = at(15)
  Date.now = () => now
  let count = 0
  const { w, live, refresh } = await livePlan(task(), async () => {
    if (++count === 1) throw Error('timeout')
    return count === 4 ? block.replace('[ ] test', '[x] test') : block
  })
  try {
    assert.equal((await refresh()).lastParsedSig, undefined)
    now += 29999
    await refresh()
    assert.equal(live.reads, 1)
    now++
    await refresh()
    assert.equal(live.reads, 2)
    live.running = true
    await refresh()
    assert.equal(live.reads, 3)
    live.running = false
    assert.equal((await refresh()).checkpoints![0].items[0].agentDone, true)
    await refresh()
    assert.equal(live.reads, 4)
  } finally {
    Date.now = original
    await w.deactivate()
  }
})

test('Concurrent replan and manual checkbox on an unchanged sibling converge in either order', () => {
  const a = migrate(initialState(), 'A'),
    b = migrate(initialState(), 'B')
  const t = { ...task(), binding: { ...binding, runtimeId: 'A' }, scheduleHlc: stamp(a, 10) }
  a.tasks = [t]
  capture(a, 10)
  merge(b, [decode(encode(a.mirror!, 'A'), 'slot-A')!])
  const item = t.checkpoints![0].items[0].id
  apply(a, { kind: 'check', id: t.id, item, done: true }, [], 20)
  capture(a, 20)
  const update = parsePlan(block.replace('[ ] publish', '[x] publish'), 'abc', true, at(14))!
  const started = stamp(b, 30)
  reconcileItems(update.checkpoints, b.tasks[0], started)
  Object.assign(b.tasks[0], update, { scheduleHlc: started })
  capture(b, 30)
  const pair = [a.mirror!, b.mirror!].map((m, i) =>
    decode(encode(m, i ? 'B' : 'A'), i ? 'slot-B' : 'slot-A')!
  )
  for (const host of [a, b]) {
    merge(host, pair.reverse())
    const [first, second] = host.tasks[0].checkpoints![0].items
    assert.equal(first.manualDone, true)
    assert.equal(second.agentDone, true)
  }
  assert.deepEqual(a.tasks[0].checkpoints, b.tasks[0].checkpoints)
})

test('Changed binding drops local checkpoints and rekeys only the pending handshake', () => {
  const s = initialState()
  s.tasks = [{ ...task(), scheduleBindingKey: bindingKey(chat), riskText: 'old', risk: 'explicit' }]
  const other = { ...chat, chatId: 'new' }
  apply(s, { kind: 'edit', id: 'abc', edit: { binding: other } }, [other], at(14))
  const t = s.tasks[0]
  assert.equal(t.checkpoints, undefined)
  assert.equal(t.riskText, undefined)
  assert.equal(t.scheduleBindingKey, bindingKey(other))
  apply(s, { kind: 'edit', id: 'abc', edit: { binding: null } }, [], at(14))
  assert.equal(t.scheduleBindingKey, undefined)
  assert.equal(t.planStatus, undefined)
})

test('Each run must settle idle even after a failed or still pending read of an identical prefix', async () => {
  for (const failure of ['timeout', 'inflight']) {
    let finish!: (text: string) => void
    const pending = new Promise<string>((resolve) => (finish = resolve))
    let n = 0
    const { w, live, refresh } = await livePlan(task(), async () => {
      n++
      if (n === 2) {
        if (failure === 'timeout') throw Error('timeout')
        return pending
      }
      return n === 1 ? block : block.replace('[ ] test', '[x] test')
    })
    try {
      const sig = (await refresh()).lastParsedSig
      live.running = true
      assert.equal((await refresh()).lastParsedSig, sig)
      live.running = false
      await refresh()
      finish(block)
      const t = await refresh()
      assert.equal(t.checkpoints![0].items[0].agentDone, true)
      assert.equal(live.reads, 3)
      await refresh()
      assert.equal(live.reads, 3)
    } finally {
      finish(block)
      await w.deactivate()
    }
  }
})
test('Unsettled idle retries at 30, 60, 120, 120 seconds without advancing its successful signature', async () => {
  const original = Date.now
  let now = at(15)
  Date.now = () => now
  let n = 0
  const { w, live, refresh } = await livePlan(task(), async () => {
    if (++n > 2 && n < 7) throw Error('timeout')
    return n === 7 ? block.replace('[ ] test', '[x] test') : block
  })
  try {
    await refresh()
    live.running = true
    await refresh()
    live.running = false
    await refresh()
    let count = 3
    for (const delay of [30, 60, 120, 120]) {
      now += delay * 1000 - 1
      await refresh()
      assert.equal(live.reads, count)
      now++
      await refresh()
      assert.equal(live.reads, ++count)
    }
    assert.equal((await refresh()).checkpoints![0].items[0].agentDone, true)
    assert.equal(live.reads, 7)
  } finally {
    Date.now = original
    await w.deactivate()
  }
})
test('Handshake gates retain trailing user messages and reject earlier named or bare blocks', async () => {
  const s = initialState()
  apply(s, { kind: 'create', edit: { binding, title: 'goal' } }, [chat], at(14))
  const t = s.tasks[0]
  const named = block.replace('abc', shortId(t))
  const request = handshake(t, s.settings, at(14))
  const user = { kind: 'message', role: 'user', text: request }
  for (const text of [named, block.replace(' abc', '')]) {
    const old = { kind: 'message', role: 'assistant', text }
    const history = await readSession(async () => ({ entries: [old, user] }), chat.chatId, true)
    assert.equal(history.messages.length, 2)
    assert.equal(eligibleReply(t, history.messages), undefined)
    assert.equal(eligibleReply(t, [{ ...old, at: at(13) }]), undefined)
    assert.equal(eligibleReply(t, [old, user, { ...old, at: at(15) }]), text)
  }
  apply(s, { kind: 'replan', id: t.id }, [chat], at(16))
  assert.equal(t.planStatus, 'pending')
  const assistant = { role: 'assistant', text: named }
  assert.equal(eligibleReply(t, [user, assistant]), undefined)
  const newRequest = { ...user, text: handshake(t, s.settings, at(16)) }
  assert.equal(eligibleReply(t, [user, assistant, newRequest]), undefined)
  assert.equal(eligibleReply(t, [newRequest, assistant]), named)
  const other = { ...chat, chatId: 'other' }
  apply(s, { kind: 'edit', id: t.id, edit: { binding: other } }, [other], at(17))
  assert.equal(t.handshakeAt, at(17))
  assert.equal(eligibleReply(t, [newRequest, assistant]), undefined)
})
test('Independent reads of identical content merge manual cancellation by its own clock', () => {
  const a = migrate(initialState(), 'A'),
    b = migrate(initialState(), 'B')
  for (const [host, time] of [
    [a, 10],
    [b, 1000]
  ] as const) {
    const t = task()
    t.binding = { ...binding, runtimeId: 'A' }
    Object.assign(t, parsePlan(block.replace('[ ] test', '[x] test'), 'abc', true, at(14)))
    t.scheduleHlc = stamp(host, time)
    reconcileItems(t.checkpoints!, { ...t, checkpoints: [] }, t.scheduleHlc)
    host.tasks = [t]
    capture(host, time)
  }
  const item = a.tasks[0].checkpoints![0].items[0]
  apply(a, { kind: 'check', id: 'abc', item: item.id, done: false }, [], 20)
  capture(a, 20)
  assert.equal(item.manualBaseDigest, scheduleDigest(b.tasks[0]))
  const peerA = decode(encode(a.mirror!, 'A'), 'slot-A')!
  const peerB = decode(encode(b.mirror!, 'B'), 'slot-B')!
  merge(a, [peerB])
  merge(b, [peerA])
  assert.deepEqual(a.tasks, b.tasks)
  assert.equal(b.tasks[0].checkpoints![0].items[0].manualDone, false)
  const merged = JSON.stringify(b.tasks)
  merge(b, [peerA, peerB, peerA])
  assert.equal(JSON.stringify(b.tasks), merged)
  apply(b, { kind: 'check', id: 'abc', item: item.id, done: true }, [], 1100)
  capture(b, 1100)
  merge(a, [b.mirror!])
  assert.equal(a.tasks[0].checkpoints![0].items[0].manualDone, true)
})
test('Closed siblings and bare fallback never hide the last explicit block for a task', () => {
  const other = block.replace('abc', 'def')
  const updated = block.replace('[ ] test', '[x] test')
  const bare = block.replace(' abc', '')
  for (const text of [
    [block, updated, other],
    [updated, other, bare],
    [other, updated, other]
  ])
    assert.equal(
      parsePlan(text.join('\n'), 'abc', true, at(14))?.checkpoints[0].items[0].agentDone,
      true
    )
  assert.equal(parsePlan(other, 'abc', true, at(14)), undefined)
  assert.equal(parsePlan(other + '\n' + bare, 'abc', false, at(14)), undefined)
  assert.ok(parsePlan(bare + '\n' + other, 'abc', true, at(14)))
})
test('Cold and failed reads keep explicit risk visible without consuming the desktop receipt', async () => {
  const t = task()
  t.planStatus = 'at_risk'
  t.riskText = 'late'
  const { w, host, refresh } = await livePlan(t, async () => {
    throw Error('offline')
  })
  try {
    await refresh()
    const snap = await w.request('hub.get')
    assert.equal(snap.tasks[0].risk, 'explicit')
    assert.equal(computeTelemetry(snap).overdue, 1)
    assert.equal(
      cardState(snap, { ...chat, envOffline: true }, snap.tasks[0]).interventionLevel,
      'focus'
    )
    assert.equal(snap.tasks[0].notifiedRiskSig, undefined)
    assert.equal(host.calls.filter((c) => c.method === 'notifications.show').length, 0)
    const s = initialState()
    s.tasks = snap.tasks
    assert.equal(evaluate(s, [chat], at(15)).notices.length, 1)
    assert.equal(
      evaluate(s, [{ ...chat, stale: true }], at(15), new Set([bindingKey(chat)])).notices.length,
      0
    )
    assert.equal(s.tasks[0].risk, 'explicit')
    assert.equal(evaluate(s, [chat], at(15)).notices.length, 0)
  } finally {
    await w.deactivate()
  }
})

test('The worker waits for a post-request assistant and ignores a prior bare plan during a run', async () => {
  const t = task()
  delete t.checkpoints
  t.planStatus = 'pending'
  t.handshakeAt = at(15)
  const history = [
    {
      role: 'assistant',
      text: block.replace(' abc', '').replace('ON_TRACK', 'AT_RISK: historical')
    },
    { role: 'user', text: handshake(t, undefined, at(15)) }
  ]
  const { w, live, refresh, host } = await livePlan(t, async () => history)
  try {
    assert.equal((await refresh()).planStatus, 'pending')
    live.running = true
    assert.equal((await refresh()).checkpoints, undefined)
    history.push({ role: 'assistant', text: block.replace('[ ] publish', '[x] publish') })
    live.running = false
    const result = await refresh()
    assert.equal(result.planStatus, 'on_track')
    assert.equal(result.checkpoints![0].items[1].agentDone, true)
    assert.equal(result.scheduleDigest, scheduleDigest(result))
    assert.ok(
      !host.calls.some(
        (c) => JSON.stringify(c).includes('historical') && c.method === 'notifications.show'
      )
    )
  } finally {
    await w.deactivate()
  }
})

test('HLC ordering of late history reads cannot override a newer delegation on the other host', () => {
  const a = migrate(initialState(), 'A'),
    b = migrate(initialState(), 'B')
  const t = {
    ...task(),
    binding: { ...binding, runtimeId: 'A' },
    handshakeAt: 10,
    scheduleHlc: stamp(a, 10)
  }
  a.tasks = [t]
  capture(a, 10)
  merge(b, [decode(encode(a.mirror!, 'A'), 'slot-A')!])
  apply(a, { kind: 'replan', id: t.id }, [], 20)
  capture(a, 20)
  Object.assign(b.tasks[0], { planStatus: 'at_risk', riskText: 'stale', scheduleHlc: stamp(b, 30) })
  capture(b, 30)
  const pair = [
    decode(encode(a.mirror!, 'A'), 'slot-A')!,
    decode(encode(b.mirror!, 'B'), 'slot-B')!
  ]
  for (const host of [a, b]) {
    merge(host, pair.reverse())
    assert.equal(host.tasks[0].handshakeAt, 20)
    assert.equal(host.tasks[0].planStatus, 'pending')
    assert.equal(host.tasks[0].riskText, undefined)
  }
})

test('Timestamp-free tool entries count toward the 80-entry delegation window', async () => {
  for (const count of [25, 100]) for (const bare of [false, true]) {
    const s = initialState()
    apply(s, { kind: 'create', edit: { binding, title: 'goal' } }, [chat], Date.now() - 1000)
    const t = s.tasks[0]
    const text = block.replace(' abc', bare ? '' : ' ' + shortId(t))
    const entries = [
      { kind: 'message', role: 'user', text: handshake(t, s.settings, Date.now() - 1000) },
      ...Array.from({ length: count }, () => ({ kind: 'tool' })),
      { kind: 'message', role: 'assistant', text }
    ]
    const { messages } = await readSession(async (args) => {
      const limit = Number(args[args.indexOf('--limit') + 1])
      assert.equal(limit, 80)
      return { entries: entries.slice(-limit) }
    }, chat.chatId, true)
    assert.equal(messages.length, count === 25 ? 2 : 1)
    const { w, refresh } = await livePlan(t, async () => messages)
    try {
      const result = await refresh()
      assert.equal(result.handshakeState, 'cleared')
      assert.equal(result.planStatus, 'on_track')
      assert.equal(result.checkpoints![0].items.length, 2)
    } finally {
      await w.deactivate()
    }
  }
})

test('A stale bare plan and an unanswered anchor stay retryable through a later sliding window', async () => {
  const s = initialState()
  const bare = block.replace(' abc', '')
  const old = { role: 'assistant', text: bare }
  apply(s, { kind: 'create', edit: { binding, title: 'goal' } },
    [{ ...chat, lastSaid: bare, replySignature: bare }], Date.now() - 1000)
  const t = s.tasks[0]
  let history = [old]
  const { w, live, refresh } = await livePlan(t, async () => history)
  try {
    live.sig = bare
    const stale = await refresh()
    assert.equal(stale.planStatus, 'pending')
    assert.ok(stale.lastParsedSig)
    assert.equal(stale.handshakeState, 'waiting')
    live.activity++
    history = [{ role: 'user', text: handshake(t, s.settings, Date.now() - 1000) }]
    const waiting = await refresh()
    assert.equal(waiting.handshakeState, 'waiting')
    assert.ok(waiting.lastParsedSig)
    live.activity++
    history.push({ role: 'assistant', text: 'checking' })
    assert.equal((await refresh()).planStatus, 'pending')
    const entries = Array.from({ length: 10 }, () => [
      { kind: 'message', role: 'user', text: 'continue' },
      ...Array.from({ length: 8 }, () => ({ kind: 'tool' })),
      { kind: 'message', role: 'assistant', text: 'checking' }
    ]).flat()
    history = (await readSession(async () => ({
      entries: [...entries, { kind: 'message', ...old, text: 'new\n' + bare }].slice(-80)
    }), chat.chatId, true)).messages
    live.sig = 'later'
    assert.equal((await refresh()).planStatus, 'on_track')
  } finally {
    await w.deactivate()
  }
})

test('A named re-plan can change below an identical preview without accepting its old digest', () => {
  const s = initialState()
  const t = task()
  s.tasks = [t]
  const text = 'a'.repeat(250) + '\n' + block
  apply(s, { kind: 'replan', id: t.id }, [{ ...chat, lastSaid: text.slice(0, 240) }], at(15))
  assert.equal(eligibleReply(t, [{ role: 'assistant', text }], at(15)), undefined)
  const changed = text.replace('[ ] test', '[x] test')
  assert.equal(eligibleReply(t, [{ role: 'assistant', text: changed }], at(15)), changed)
  assert.equal(t.handshakeState, 'waiting')
})

test('A failed 17:58 re-plan preserves the 18:00 checkpoint and its 18:01 alert', async () => {
  const original = Date.now
  Date.now = () => at(17, 58)
  const t = task()
  t.handshakeAt = at(14)
  t.handshakeState = 'cleared'
  t.scheduleDigest = scheduleDigest(t)
  const { w, live, refresh, host } = await livePlan(t, async () => block)
  try {
    live.running = true
    const before = await refresh()
    const notices = () => host.calls.filter((c) => c.method === 'notifications.show').length
    const prior = notices()
    live.failSend = true
    const failed = await w.request('hub.act', { kind: 'replan', id: t.id })
    assert.equal(failed.planSendFailed, true)
    assert.deepEqual(failed.tasks[0], before)
    Date.now = () => at(18, 1)
    const after = await refresh()
    assert.equal(after.risk, 'overdue')
    assert.ok(after.notifiedRiskSig)
    assert.equal(notices(), prior + 1)
  } finally {
    Date.now = original
    await w.deactivate()
  }
})

test('A failed initial send keeps the binding pending without clearing the handshake', async () => {
  const w = await mountWorker({
    default: (orca) => worker.start(orca, async () => { throw Error('send failed') }, [chat]),
    deactivate: worker.deactivate
  }, { host: mockHost() })
  try {
    const result = await w.request('hub.act', { kind: 'create', edit: { binding, title: 'ship' } })
    assert.equal(result.planSendFailed, true)
    const [t] = (await w.request('hub.get')).tasks
    assert.equal(t.binding?.chatId, binding.chatId)
    assert.equal(t.planStatus, 'pending')
    assert.equal(t.handshakeState, 'unsent')
  } finally {
    await w.deactivate()
  }
})

test('An old Status response cannot restore risk after a successful re-plan', async () => {
  const t = task()
  const text = block.replace('ON_TRACK', 'AT_RISK: old blocker')
  const history = [
    { role: 'user', text: statusText(t, undefined) },
    { role: 'assistant', text }
  ]
  const { w, live, refresh } = await livePlan(t, async () => history, text.slice(0, 240))
  try {
    assert.equal((await refresh()).planStatus, 'at_risk')
    const request = async () => (await w.request('hub.act', { kind: 'replan', id: t.id })).tasks[0]
    const first = await request()
    assert.ok(live.sent[0].includes('#' + first.handshakeToken + ']'))
    const stale = await refresh()
    assert.equal(stale.planStatus, 'pending')
    assert.equal(stale.riskText, undefined)
    assert.equal(stale.handshakeState, 'waiting')
    const count = live.reads
    await refresh()
    assert.equal(live.reads, count)
    await w.request('hub.act', { kind: 'status', binding })
    const status = await refresh()
    assert.equal(status.handshakeToken, first.handshakeToken)
    assert.equal(status.handshakeState, 'waiting')
    assert.ok(!live.sent[1].includes(first.handshakeToken!))
    const second = await request()
    assert.notEqual(first.handshakeToken, second.handshakeToken)
    history.push({ role: 'user', text: live.sent[2] }, { role: 'assistant', text })
    live.activity++
    assert.equal((await refresh()).handshakeState, 'cleared')
  } finally {
    await w.deactivate()
  }
})

async function rolledPlan(t: Task, count: number, text: string) {
  const entries = [
    { kind: 'message', role: 'user', text: handshake(t, undefined, Date.now()) },
    ...Array.from({ length: count }, () => ({ kind: 'tool' })),
    { kind: 'message', role: 'assistant', text }
  ]
  return (await readSession(async (args) => ({
    entries: entries.slice(-Number(args[args.indexOf('--limit') + 1]))
  }), binding.chatId, true)).messages
}

test('A bare checkbox beyond the entire 240-character preview changes after 100 tools exactly once', async () => {
  const text = 'x'.repeat(250) + '\n' + block.replace(' abc', '')
  let history = [{ role: 'assistant', text }]
  const { w, live, refresh } = await livePlan(task(), async () => history, text.slice(0, 240))
  try {
    await refresh()
    const pending = (await w.request('hub.act', { kind: 'replan', id: 'abc' })).tasks[0]
    assert.equal((await refresh()).handshakeState, 'waiting')
    const count = live.reads
    history = await rolledPlan(pending, 100, text.replace('[ ] test', '[x] test'))
    live.activity++
    const result = await refresh()
    assert.equal(result.checkpoints![0].items[0].agentDone, true)
    assert.equal(result.handshakeState, 'cleared')
    for (let i = 0; i < 5; i++) await refresh()
    assert.equal(live.reads, count + 1)
  } finally {
    await w.deactivate()
  }
})

test('A shared delegation rejects the old named snapshot on B and accepts a bare update after 101 tools', async () => {
  const a = migrate(initialState(), 'A')
  const b = migrate(initialState(), 'B')
  const t = task()
  t.binding = { ...binding, runtimeId: 'B' }
  a.tasks = [t]
  const text = 'x'.repeat(250) + '\n' + block
  const now = Date.now() - 1000
  apply(a, { kind: 'replan', id: t.id }, [{ ...chat, runtimeId: 'B', lastSaid: text.slice(0, 240) }], now)
  captureBaseline(t, text, now)
  capture(a, now)
  merge(b, [decode(encode(a.mirror!, 'A'), 'slot-A')!])
  const peer = b.tasks[0]
  for (const field of ['handshakeState', 'handshakeToken', 'preHandshakeSaidHash', 'preHandshakeDigest'] as const) {
    assert.ok(t[field])
    assert.equal(peer[field], t[field])
  }
  let history = [{ role: 'assistant', text }]
  const { w, live, refresh } = await livePlan(peer, async () => history, text.slice(0, 240))
  try {
    assert.equal((await refresh()).planStatus, 'pending')
    await refresh()
    assert.equal(live.reads, 1)
    history = await rolledPlan(peer, 101, text.replace(' abc', '').replace('[ ] test', '[x] test'))
    live.activity++
    const plan = await refresh()
    assert.equal(plan.handshakeState, 'cleared')
    assert.equal(plan.checkpoints![0].items[0].agentDone, true)
    assert.equal(live.reads, 2)
    b.tasks = [plan]
    capture(b, Date.now())
    merge(a, [decode(encode(b.mirror!, 'B'), 'slot-B')!])
    assert.equal(a.tasks[0].handshakeState, 'cleared')
    assert.equal(a.tasks[0].handshakeToken, peer.handshakeToken)
  } finally {
    await w.deactivate()
  }
})

test('An unsent binding ignores unrelated plans for five idle polls and starts reading only after retry', async () => {
  let history = [{ role: 'assistant', text: block.replace(' abc', '') }]
  const { w, live, refresh } = await livePlan(undefined, async () => history)
  try {
    await refresh()
    live.failSend = true
    const created = await w.request('hub.act', { kind: 'create', edit: { binding, title: 'ship' } })
    assert.equal(created.planSendFailed, true)
    for (let i = 0; i < 5; i++) {
      live.activity++
      live.sig = history[0].text
      const t = await refresh()
      assert.equal(t.handshakeState, 'unsent')
      assert.equal(t.handshakeToken, undefined)
      assert.equal(t.checkpoints, undefined)
      assert.equal(eligibleReply(t, history), undefined)
    }
    assert.equal(live.reads, 0)
    live.failSend = false
    history = []
    const retry = await w.request('hub.act', { kind: 'replan', id: created.tasks[0].id })
    assert.equal(retry.tasks[0].handshakeState, 'waiting')
    assert.ok(retry.tasks[0].handshakeToken)
    await refresh()
    await refresh()
    assert.equal(live.reads, 1)
  } finally {
    await w.deactivate()
  }
})

test('A change after character 200 proves a new reply even with an identical schedule', () => {
  const s = initialState()
  const t = task()
  s.tasks = [t]
  const text = 'x'.repeat(210) + 'A\n' + block
  apply(s, { kind: 'replan', id: t.id }, [{ ...chat, lastSaid: text.slice(0, 240) }], at(15))
  const changed = text.replace('A\n', 'B\n')
  assert.equal(eligibleReply(t, [{ role: 'assistant', text }], at(15)), undefined)
  assert.equal(eligibleReply(t, [{ role: 'assistant', text: changed }], at(15)), changed)
})

for (const captured of [true, false]) {
  test('Long bare risk before binding stays pending with baseline capture ' + captured, async () => {
    const old = 'a'.repeat(250) + '\n' + block.replace(' abc', '').replace('ON_TRACK', 'AT_RISK: prior')
    let history = [{ role: 'assistant', text: old }]
    let first = true
    const { w, refresh, live, host } = await livePlan(undefined, async () => {
      if (first && !captured) {
        first = false
        throw Error('offline')
      }
      return history
    }, old.slice(0, 240))
    try {
      await refresh()
      const t = (await w.request('hub.act', { kind: 'create', edit: { binding, title: 'ship' } })).tasks[0]
      assert.equal(t.preHandshakeFullCaptured, captured)
      live.activity++
      const stale = await refresh()
      assert.equal(stale.handshakeState, 'waiting')
      assert.equal(stale.planStatus, 'pending')
      assert.equal(stale.scheduleHlc, t.scheduleHlc)
      assert.equal(host.calls.filter((c) => c.method === 'notifications.show').length, 0)
      let changed = old.replace('[ ] test', '[x] test')
      if (!captured) {
        history = await rolledPlan(t, 101, changed)
        live.activity++
        assert.equal((await refresh()).handshakeState, 'waiting')
        changed = changed.slice(0, 161) + 'b' + changed.slice(162)
      }
      history = await rolledPlan(t, 101, changed)
      live.activity++
      const fresh = await refresh()
      assert.equal(fresh.handshakeState, 'cleared')
      assert.equal(fresh.checkpoints![0].items[0].agentDone, true)
    } finally {
      await w.deactivate()
    }
  })
}

test('A cleared mirror rejects a lagging first risk snapshot and preserves completion on return', async () => {
  const a = migrate(initialState(), 'A')
  const b = migrate(initialState(), 'B')
  const t = task()
  t.binding = { ...binding, runtimeId: 'A' }
  a.tasks = [t]
  apply(a, { kind: 'replan', id: t.id }, [{ ...chat, runtimeId: 'A' }], Date.now() - 1000)
  capture(a, t.handshakeAt!)
  const first = block.replace('ON_TRACK', 'AT_RISK: old')
  const second = block.replaceAll('[ ]', '[x]')
  const request = { role: 'user', text: handshake(t, undefined, Date.now()) }
  let reply = first
  const primary = await livePlan(t, async () => [request, { role: 'assistant', text: reply }])
  try {
    assert.equal((await primary.refresh()).planStatus, 'at_risk')
    reply = second
    primary.live.activity++
    const done = await primary.refresh()
    assert.equal(done.planStatus, 'on_track')
    assert.equal(done.handshakeState, 'cleared')
    assert.equal(done.seenAssistantHashes?.length, 2)
    a.tasks = [done]
  } finally {
    await primary.w.deactivate()
  }
  const clock = a.tasks[0].scheduleHlc
  capture(a, Date.now())
  merge(b, [decode(encode(a.mirror!, 'A'), 'slot-A')!])
  const peer = await livePlan(b.tasks[0], async () => [request, { role: 'assistant', text: first }])
  try {
    const kept = await peer.refresh()
    assert.equal(peer.live.reads, 1)
    assert.equal(kept.scheduleHlc, clock)
    assert.equal(kept.planStatus, 'on_track')
    assert.ok(kept.checkpoints![0].items.every((i) => i.agentDone))
    assert.equal(peer.host.calls.filter((c) => c.method === 'notifications.show').length, 0)
    b.tasks = [kept]
    capture(b, Date.now())
    merge(a, [decode(encode(b.mirror!, 'B'), 'slot-B')!])
    assert.equal(a.tasks[0].scheduleHlc, clock)
    assert.equal(a.tasks[0].planStatus, 'on_track')
    assert.ok(a.tasks[0].checkpoints![0].items.every((i) => i.agentDone))
  } finally {
    await peer.w.deactivate()
  }
})

test('Mirror history keeps eight distinct hashes with the newer schedule last in either order', () => {
  const a = migrate(initialState(), 'A')
  const b = migrate(initialState(), 'B')
  const t = task()
  t.binding = { ...binding, runtimeId: 'A' }
  a.tasks = [t]
  capture(a, 1)
  merge(b, [decode(encode(a.mirror!, 'A'), 'slot-A')!])
  const hashes = Array.from({ length: 10 }, (_, i) => i.toString().padStart(16, '0'))
  for (const [host, time, history] of [
    [a, 10, hashes.slice(0, 7)],
    [b, 20, [hashes[5], ...hashes.slice(7)]]
  ] as const) {
    Object.assign(host.tasks[0], {
      scheduleHlc: stamp(host, time),
      currentAssistantHash: history.at(-1),
      seenAssistantHashes: history
    })
    capture(host, time)
  }
  const left = decode(encode(a.mirror!, 'A'), 'slot-A')!
  const right = decode(encode(b.mirror!, 'B'), 'slot-B')!
  merge(a, [right])
  merge(b, [left])
  for (const host of [a, b]) {
    const result = host.tasks[0]
    assert.equal(result.currentAssistantHash, hashes[9])
    assert.deepEqual(result.seenAssistantHashes, [2, 3, 4, 6, 5, 7, 8, 9].map((i) => hashes[i]))
  }
})
