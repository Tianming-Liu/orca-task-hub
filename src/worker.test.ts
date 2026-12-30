import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { apply, evaluate, syncReads } from './model'
import { bindingKey, initialState, priorities, unread, type Session } from './protocol'
import { cli, openChat, parseQuestion, parseResult, syncSessions } from './cli'

const binding = { botName: 'Bot $(touch x)', chatId: 'chat;echo' }
const c: Session = {
  ...binding,
  title: '会话',
  lastActivityAt: 100,
  lastAsked: '问',
  lastSaid: '旧',
  replySignature: '旧',
  running: false
}

test('手动任务持久化、排序、换桶、绑定及完成与删除', async () => {
  const host = mockHost({ storage: { checkSessions: [c] } })
  const w = await mountWorker(main, { host })
  const a = await w.request('hub.act', { kind: 'create', edit: { title: '甲' } })
  const id = a.tasks[0].id
  const b = await w.request('hub.act', { kind: 'create', edit: { title: '乙', priority: 'P0' } })
  const r = await w.request('hub.act', { kind: 'reorder' })
  assert.equal(r.tasks[1].order, 1)
  const moved = await w.request('hub.act', { kind: 'move', id, direction: -1, visibleIds: [b.tasks[1].id, id] })
  assert.equal(moved.tasks[0].order, 1)
  const changed = await w.request('hub.act', {
    kind: 'edit',
    id,
    edit: { bucket: 'later', binding, done: true }
  })
  assert.equal(changed.tasks[0].bucket, 'later')
  assert.equal(changed.tasks[0].lastReadSignature, '旧')
  assert.equal(changed.tasks[0].done, true)
  const restored = await w.request('hub.act', {
    kind: 'edit',
    id,
    edit: { binding: null, done: false }
  })
  assert.equal(restored.tasks[0].binding, undefined)
  const deleted = await w.request('hub.act', { kind: 'delete', id })
  assert.equal(deleted.tasks[0].id, b.tasks[1].id)
  assert.deepEqual(host.data().storage.hub, { ...initialState(), settings: { ...initialState().settings, taskSort: 'manual' }, tasks: deleted.tasks })
  assert.deepEqual(w.refusals, [])
  await w.deactivate()
})

test('关注幂等、跨等级未读、到期静默和超时一次催办', () => {
  for (const priority of priorities) {
    const s = initialState()
    for (let i = 0; i < 2; i++) apply(s, { kind: 'pin', binding }, [c], 0)
    assert.equal(s.tasks.length, 1)
    const t = s.tasks[0]
    t.priority = priority
    assert.equal(unread(t, c), false)
    const reply = { ...c, replySignature: '新' }
    assert.equal(unread(t, reply), true)
    const first = evaluate(s, [reply], 0)
    assert.equal(first.notices.length, priority === 'P0' ? 1 : 0)
    assert.equal(first.summary.includes('Unread'), priority !== 'P3')
    const q = { ...reply, needs: { key: 'q', text: '确认？' } }
    assert.equal(evaluate(s, [q], 1).notices.length, priority <= 'P1' ? 1 : 0)
    assert.equal(evaluate(s, [q], 1799999).notices.length, 0)
    assert.equal(evaluate(s, [q], 1800001).notices.length, priority === 'P0' ? 1 : 0)
    assert.equal(evaluate(s, [q], 3900000).notices.length, 0)
    apply(s, { kind: 'read', id: t.id }, [q], 3900001)
    assert.equal(unread(t, q), false)
    assert.equal(evaluate(s, [q], 3900002).notices.length, 0)
    t.targetAt = 4000000
    t.reminderAt = 5000000
    assert.equal(evaluate(s, [reply], 4000000).notices.length, 0)
    assert.equal(evaluate(s, [reply], 5000000).notices.length, 0)
    assert.equal(evaluate(s, [reply], 6000000).notices.length, 0)
    s.rules[priority].enabled = false
    t.reminderAt = 6000001
    assert.equal(evaluate(s, [reply], 7000000).notices.length, 0)
    apply(s, { kind: 'unpin', binding }, [q], 0)
    assert.equal(s.tasks.length, 0)
  }
})

test('单 Bot 降级，剔除主页并匹配问题与运行态', async () => {
  assert.throws(() => parseResult('x'))
  assert.throws(() => parseResult('{"ok":false}'))
  const result = await syncSessions(async (args) => {
    if (args[0] === 'worktree')
      return {
        worktrees: [
          { bot: '甲', botHome: true, agents: [{ state: 'working', orcaSessionId: 'a' }] }
        ]
      }
    if (args[1] === 'list') return { bots: [{ name: '甲' }, { name: '乙' }] }
    if (args.includes('--bot=乙')) throw Error('超时')
    if (args[1] === 'chats')
      return {
        chats: [
          null,
          { id: 'a', title: '甲', lastSaid: '原始回复' },
          { id: 'b', home: true },
          { id: 'c', closed: true }
        ]
      }
    return {
      items: [{ chat: { id: 'a' }, status: 'needs_you', uid: 1, question: { text: '确认？' } }]
    }
  }, [])
  assert.deepEqual(result.degraded, ['乙'])
  assert.deepEqual(result.sessions.map((c) => c.chatId), ['a', 'b'])
  assert.equal(result.sessions[0].running, true)
  assert.equal(result.sessions[0].lastSaid, '原始回复')
  assert.equal(result.sessions[0].needs?.text, '确认？')
})

test('跳转以独立参数执行，按开关跟随', async () => {
  const calls: string[][] = []
  const run = cli((file, args, opts, cb) => {
    assert.equal(file, '/mock cli')
    assert.ok(opts.timeout > 0)
    calls.push(args)
    cb(null, '{"ok":true,"result":{}}')
  }, '/mock cli')
  for (const follow of [false, true]) {
    calls.length = 0
    await openChat(run, binding, follow)
    assert.deepEqual(calls[0], [
      'bot',
      'chats',
      'open',
      '--chat=' + binding.chatId,
      '--bot='+binding.botName,
      '--focus',
      '--json'
    ])
    assert.equal(calls.length, follow ? 3 : 1)
    if (follow) assert.deepEqual(calls[1], ['plugin', 'list', '--json'])
    if (follow)
      assert.deepEqual(calls[2], [
        'plugin',
        'open',
        'tianming-liu.task-hub',
        '--panel',
        'task-hub',
        '--json'
      ])
  }
})

test('并发刷新共享查询，状态栏更新且旧提醒静默', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let lists = 0
  const host = mockHost()
  const w = await mountWorker(
    {
      default: (orca) =>
        main.start(orca, async (args) => {
          if (args[0] === 'worktree') return { worktrees: [] }
          if (args[0] === 'agent') return { agents: [] }
          lists++
          await gate
          return { bots: [] }
        }),
      deactivate: main.deactivate
    },
    { host }
  )
  try {
    const jobs = [
      w.request('hub.act', { kind: 'refresh' }),
      w.request('hub.act', { kind: 'refresh' })
    ]
    release()
    await Promise.all(jobs)
    assert.equal(lists, 1)
    await w.request('hub.act', { kind: 'create', edit: { title: '回看', reminderAt: 1 } })
    assert.ok(host.calls.some((x) => x.method === 'statusBar.update'))
    assert.equal(host.calls.filter((x) => x.method === 'notifications.show').length, 0)
    assert.deepEqual(w.refusals, [])
  } finally {
    await w.deactivate()
  }
  const after = mockHost({ storage: { ...host.data().storage, checkSessions: [] } })
  const restored = await mountWorker(main, { host: after })
  assert.equal(after.calls.filter((x) => x.method === 'notifications.show').length, 0)
  await restored.deactivate()
})

test('截断摘要仅在提问稳定后结合活跃时间更新，重启保留基线', async () => {
  const prefix = '文'.repeat(200)
  async function poll(
    previous: Session[],
    lastActivityAt: number,
    lastAsked: string,
    saved: Session[] = [],
    lastSaid = prefix
  ) {
    return (
      await syncSessions(
        async (args) => {
          if (args[0] === 'worktree') return { worktrees: [] }
          if (args[1] === 'list') return { bots: [{ name: binding.botName }] }
          if (args[1] === 'chats')
            return { chats: [{ id: binding.chatId, lastAsked, lastSaid, lastActivityAt }] }
          return { items: [] }
        },
        previous,
        saved
      )
    ).sessions
  }
  const first = await poll([], 100, '甲')
  const asked = await poll(first, 200, '乙')
  assert.equal(asked[0].replySignature, first[0].replySignature)
  const replied = await poll(asked, 300, '乙')
  assert.notEqual(replied[0].replySignature, asked[0].replySignature)
  const restored = await poll([], 400, '丙', replied)
  assert.equal(restored[0].replySignature, replied[0].replySignature)
  assert.equal((await poll(restored, 400, '丙'))[0].replySignature, replied[0].replySignature)
  const short = await poll([], 100, '甲', [], '短')
  assert.equal((await poll(short, 200, '甲', [], '短'))[0].replySignature, '短')
})

test('跳转前持久化已读，慢命令期间仍可写入并返回最新快照', async () => {
  let release!: () => void, entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const state = initialState()
  apply(state, { kind: 'pin', binding }, [c], 1)
  const host = mockHost({ storage: { hub: state } })
  const w = await mountWorker(
    {
      default: (orca) =>
        main.start(orca, async () => {
          entered()
          await gate
          return {}
        }, [{ ...c, replySignature: '新' }])
    },
    { host }
  )
  try {
    const opening = w.request('hub.act', { kind: 'open', id: state.tasks[0].id })
    await started
    assert.equal((host.data().storage.hub as typeof state).tasks[0].lastReadSignature, '新')
    const update = w.request('hub.act', { kind: 'follow', value: false })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        update,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('写入阻塞')), 1000)
        })
      ])
    } finally {
      clearTimeout(timer)
      release()
    }
    assert.equal((await opening).follow, false)
  } finally {
    release()
    await w.deactivate()
  }
})

test('open-session 支持未关注与已关注会话跳转，并对已绑定任务自动标记已读', async () => {
  const calls: string[][] = []
  const state = initialState()
  apply(state, { kind: 'pin', binding }, [c], 1)
  const unpinned: Session = {
    botName: 'API Bot',
    chatId: 'chat-api-1',
    title: 'api-server',
    lastActivityAt: 200,
    lastAsked: '问',
    lastSaid: '答',
    replySignature: '答',
    running: false
  }
  const host = mockHost({ storage: { hub: state } })
  const w = await mountWorker(
    {
      default: (orca) =>
        main.start(
          orca,
          async (args) => {
            calls.push(args)
            return {}
          },
          [{ ...c, replySignature: '未读' }, unpinned]
        ),
      deactivate: main.deactivate
    },
    { host }
  )
  try {
    await w.request('hub.act', { kind: 'open-session', binding })
    assert.equal((host.data().storage.hub as typeof state).tasks[0].lastReadSignature, '未读')
    assert.deepEqual(calls[0], [
      'bot',
      'chats',
      'open',
      '--chat=' + binding.chatId,
      '--bot='+binding.botName,
      '--focus',
      '--json'
    ])
    calls.length = 0
    await w.request('hub.act', {
      kind: 'open-session',
      binding: { botName: unpinned.botName, chatId: unpinned.chatId }
    })
    assert.deepEqual(calls[0], [
      'bot',
      'chats',
      'open',
      '--chat=' + unpinned.chatId,
      '--bot='+unpinned.botName,
      '--focus',
      '--json'
    ])
  } finally {
    await w.deactivate()
  }
})

test('首次状态栏更新尚未结束时读取快照会等待初始化', async () => {
  let release!: () => void, entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  let get!: () => Promise<import('./protocol').Snapshot>
  const api = {
    storage: { get: async () => null },
    panels: {
      handle: (name: string, handler: typeof get) => {
        if (name === 'hub.get') get = handler
      },
      post: () => {}
    },
    host: {
      call: async () => {
        entered()
        await gate
      }
    }
  } as unknown as Parameters<typeof main.start>[0]
  const activation = main.start(api, async () => ({}), [])
  await started
  const cold = get()
  release()
  await activation
  assert.equal((await cold).summary, 'TASK HUB · Today 0')
})

test('旧版 hub 快照切换规则后保持原有字段，不写入面板预设', async () => {
  const hub = initialState()
  apply(hub, { kind: 'create', edit: { title: '旧版任务', notes: '保留备注' } }, [], 1)
  const host = mockHost({ storage: { hub, checkSessions: [] } })
  const worker = await mountWorker(main, { host })
  try {
    const before = await worker.request('hub.get')
    assert.deepEqual(before.tasks, hub.tasks)
    const rule = { enabled: false, timeoutMinutes: 60 }
    await worker.request('hub.act', { kind: 'rule', priority: 'P0', rule })
    assert.deepEqual(host.data().storage.hub, { ...hub, rules: { ...hub.rules, P0: rule } })
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('盯盘、忽略签名和计划升级互相独立', () => {
  const state = initialState()
  const chat = { ...c }
  for (const kind of ['watch', 'watch', 'dismiss'] as const)
    apply(state, { kind, binding }, [chat], 1)
  evaluate(state, [chat], 2)
  assert.equal(Object.keys(state.dismissedAutoSignatures!).length, 1)
  assert.equal(state.tasks.length, 0)
  for (const change of [
    { replySignature: 'new' },
    { needs: { key: 'q', text: '?' } }
  ]) {
    apply(state, { kind: 'dismiss', binding }, [chat], 3)
    Object.assign(chat, change)
    chat.lastActivityAt++
    evaluate(state, [chat], 4)
    assert.equal(Object.keys(state.dismissedAutoSignatures!).length, 1)
  }
  for (const kind of ['watch', 'plan', 'plan'] as const) apply(state, { kind, binding }, [chat], 5)
  assert.equal(state.tasks.length, 1)
  assert.equal(state.watches?.length, 0)
  apply(state, { kind: 'to-watch', id: state.tasks[0].id }, [], 6)
  assert.equal(state.tasks.length, 0)
  assert.deepEqual(state.watches, [{ ...binding, title: chat.title }])
  apply(state, { kind: 'dismiss', binding }, [chat], 7)
  assert.deepEqual(state.watches, [])
  apply(state, { kind: 'read-session', binding }, [chat], 8)
  assert.deepEqual(Object.values(state.reads!), [chat.replySignature])
})

test('模拟 execFile 解析选项、单选多选、纯文本和并发锁定，无窗口切换', async () => {
  const sends: string[][] = []
  const replies = [{ label: 'A', detail: 'safe', recommended: true }, { label: 'B' }]
  const decisions = [
    { question: 'Q1', replies },
    { question: 'Q2', multi: true, replies }
  ]
  const run = cli((_, args, _opts, cb) => {
    if (args[1] === 'send') sends.push(args)
    const result =
      args[0] === 'worktree'
        ? { worktrees: [] }
        : args[1] === 'list'
          ? { bots: [{ name: binding.botName }] }
          : args[1] === 'chats'
            ? { chats: [{ id: binding.chatId }] }
            : {
                items: [decisions, decisions.slice(0, 1), [], decisions, decisions, decisions].map((ds, i) => ({
                  status: 'needs_you',
                  number: i,
                  title: 'Item',
                  chat: { id: binding.chatId },
                  question: { eventId: 'e' + i, text: '?', gist: 'Context', decisions: ds }
                }))
              }
    cb(null, JSON.stringify({ ok: true, result }))
  }, '/mock')
  const { sessions } = await syncSessions(run, [])
  assert.equal(sessions[0].needs?.items?.[0].decisions[0].replies[0].detail, 'safe')
  const w = await mountWorker(
    { default: (orca) => main.start(orca, run, sessions) },
    { host: mockHost() }
  )
  try {
    const submit = (eventId: string, choices: number[][], note = '') =>
      w.request('hub.act', { kind: 'decide', binding, eventId, choices, note })
    await Promise.all([submit('e0', [[0], [0, 1]], 'OK'), submit('e0', [[1], [1]])])
    await submit('e1', [[1]])
    await submit('e2', [], '$(echo hi)\n下一行\n')
    await submit('e3', [[], [1]])
    await submit('e4', [[1], [0, 1]])
    await w.request('hub.act', {
      kind: 'decide', binding, eventId: 'e5', choices: [[0], [1]],
      other: ['  自定义  ', ' extra '], note: ''
    })
    assert.deepEqual(
      sends,
      [
        '[Task Hub decision item#0]\n- Q1 → A\n- Q2 → A, B\nOK',
        '[Task Hub decision item#1] Q1 → B',
        '[Task Hub decision item#2] $(echo hi)\n下一行\n',
        '[Task Hub decision item#3]\n- Q2 → B',
        '[Task Hub decision item#4]\n- Q1 → B\n- Q2 → A, B',
        '[Task Hub decision item#5]\n- Q1 → 自定义\n- Q2 → B, extra'
      ].map((text) => ['agent', 'send', '--id', 'orca_session_id:' + binding.chatId, '--text='+text, '--json'])
    )
    assert.equal((await w.request('hub.get')).sent?.length, 6)
  } finally {
    await w.deactivate()
  }
})

test('语言同步状态栏与提醒', async () => {
  const host = mockHost({ storage: { checkSessions: [] } })
  const w = await mountWorker(main, { host })
  try {
    await w.request('hub.act', { kind: 'language', language: 'en' })
    await w.request('hub.act', { kind: 'create', edit: { title: 'Test', targetAt: 1 } })
    assert.ok(JSON.stringify(host.calls).includes('Today'))
    assert.ok(!JSON.stringify(host.calls).includes('Target due'))
  } finally {
    await w.deactivate()
  }
})

test('无 chat 的问题关联 Home，接单后增量刷新为运行中', async () => {
  let status = 'needs_you'
  const run = cli((_, args, _options, callback) => {
    assert.ok(!args.includes('open') && args[0] !== 'agent' && args[1] !== 'list')
    const result =
      args[0] === 'worktree'
        ? { worktrees: [] }
        : args[1] === 'chats'
          ? { chats: [{ home: true, id: 'home' }] }
          : { items: [{ number: 12, status, chat: null, question: { text: 'Continue?' } }] }
    callback(null, JSON.stringify({ ok: true, result }))
  }, '/mock')
  const first = await syncSessions(run, [], [], 'A')
  assert.equal(first.sessions[0].needs?.items?.[0].text, 'Continue?')
  status = 'in_progress'
  const next = await syncSessions(run, first.sessions, [], 'A')
  assert.equal(next.sessions[0].needs, undefined)
  assert.equal(next.sessions[0].running, true)
})

function assertJsonTree(value: unknown) {
  assert.ok(value !== undefined)
  if (typeof value === 'number') assert.ok(Number.isFinite(value))
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) assertJsonTree(child)
  }
}

test('请求与事件在宿主校验前均为严格 JSON，支持空快照与嵌套异常数值', async () => {
  const fallback = main.sanitizeJson(undefined)
  assertJsonTree(fallback)
  assert.deepEqual(fallback.tasks, [])
  type Snapshot = import('./protocol').Snapshot
  type Action = import('./protocol').Action
  let get!: () => Promise<Snapshot>
  let act!: (input: Action | { type: 'refresh' }) => Promise<Snapshot>
  const events: Snapshot[] = []
  const api = {
    storage: {
      get: async () => null,
      set: async (_: string, value: unknown) => assertJsonTree(value)
    },
    panels: {
      handle(name: string, handler: typeof get & typeof act) {
        if (name === 'hub.get') get = handler
        if (name === 'hub.act') act = handler
      },
      post(name: string, value: Snapshot) {
        assert.equal(name, 'hub.changed')
        assertJsonTree(value)
        events.push(value)
      }
    },
    host: { call: async () => ({}) }
  } as unknown as Parameters<typeof main.start>[0]
  const session = {
    ...c,
    stale: undefined,
    lastActivityAt: NaN,
    needs: {
      key: 'k',
      text: '?',
      items: [
        {
          number: '1',
          eventId: 'e',
          title: 'Title',
          text: '?',
          gist: '',
          decisions: []
        }
      ]
    }
  }
  await main.start(api, async () => ({}), [session])
  const before = await get()
  assertJsonTree(before)
  assert.equal(before.sessions[0].lastActivityAt, null)
  assert.ok(!('stale' in before.sessions[0]))
  assert.equal(main.sanitizeJson({ ...before, now: Infinity }).now, null)
  const actions: (Action | { type: 'refresh' })[] = [
    { type: 'refresh' },
    { kind: 'refresh' },
    { kind: 'watch', binding },
    { kind: 'dismiss', binding },
    { kind: 'plan', binding },
    { kind: 'open-session', binding },
    { kind: 'language', language: 'en' },
    { kind: 'decide', binding, eventId: 'e', choices: [], note: 'ok' }
  ]
  for (const action of actions) assertJsonTree(await act(action))
  const id = (await get()).tasks[0].id
  assertJsonTree(await act({ kind: 'open', id }))
  assertJsonTree(await act({ kind: 'edit', id, edit: { binding: null } }))
  assert.ok(events.length >= actions.length + 1)
})

test('CLI 在截断前清洗邮件头并保留原始回复签名', async () => {
  const raw = '──── From: ' + 'x'.repeat(260) + ' (worker_done) ──── Subject: 已收口\n正文'
  const { sessions } = await syncSessions(async (args) => {
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'list') return { bots: [{ name: 'Bot' }] }
    if (args[1] === 'chats')
      return { chats: [{ id: 'id', lastSaid: raw, lastAsked: '<<< [Orca: system] 继续 >>>' }] }
    return { items: [] }
  }, [])
  assert.equal(sessions[0].lastSaid, '已收口\n正文')
  assert.equal(sessions[0].lastAsked, '继续')
  assert.equal(sessions[0].replySignature, raw)
})

test('置顶随盯盘和计划转换，移出保留独立任务', () => {
  const state = initialState()
  const act = (kind: 'watch' | 'plan' | 'toggle-pin' | 'dismiss') =>
    apply(state, { kind, binding }, [c], 1)
  act('watch')
  act('toggle-pin')
  assert.equal(state.watches?.[0].pinned, true)
  act('plan')
  const task = state.tasks[0]
  assert.equal(task.pinned, true)
  act('toggle-pin')
  assert.equal(task.pinned, false)
  act('toggle-pin')
  apply(state, { kind: 'to-watch', id: task.id }, [c], 2)
  assert.equal(state.watches?.[0].pinned, true)
  act('plan')
  act('dismiss')
  assert.equal(state.tasks.length, 1)
  assert.equal(state.tasks[0].binding, undefined)
  assert.equal(state.tasks[0].pinned, undefined)
  assert.equal(state.tasks[0].title, c.title)
})

test('模拟 execFile 关联 Bot 主工作区，最后一条已读才清侧栏，失败不回滚', async () => {
  const writes: string[][] = []
  const bot = binding.botName
  const run = cli((_, args, _opts, cb) => {
    if (args[1] === 'set') {
      writes.push(args)
      if (args.includes('--unread')) return cb(Error('offline'), '')
    }
    const result =
      args[1] === 'ps'
        ? {
            worktrees: [
              { bot, worktreeId: 'other' },
              { bot, botHome: true, worktreeId: 'folder:mock', unread: true }
            ]
          }
        : args[1] === 'list'
          ? { bots: [{ name: bot }] }
          : args[1] === 'chats'
            ? {
                chats: [binding.chatId, 'second'].map((id) => ({
                  id,
                  lastSaid: 'reply',
                  lastActivityAt: Date.now()
                }))
              }
            : { items: [] }
    cb(null, JSON.stringify({ ok: true, result }))
  }, '/mock')
  const { sessions } = await syncSessions(run, [])
  assert.equal(sessions[0].worktreeId, 'folder:mock')
  assert.equal(sessions[0].hostUnread, true)
  const w = await mountWorker(
    { default: (orca) => main.start(orca, run, sessions) },
    { host: mockHost() }
  )
  try {
    const second = { botName: bot, chatId: 'second' }
    await w.request('hub.act', { kind: 'watch', binding })
    await w.request('hub.act', { kind: 'watch', binding: second })
    const first = await w.request('hub.act', { kind: 'toggle-unread', binding })
    assert.ok(first.summary.includes('Unread 1'))
    assert.equal(writes.length, 0)
    const toggle = { kind: 'toggle-unread' as const, binding: second }
    const read = await w.request('hub.act', toggle)
    assert.equal(read.reads?.[JSON.stringify([bot, 'second'])], 'reply')
    const marked = await w.request('hub.act', toggle)
    assert.equal(marked.manualUnread?.[JSON.stringify([bot, 'second'])], true)
    const opened = await w.request('hub.act', { kind: 'open-session', binding: second })
    assert.deepEqual(opened.manualUnread, {})
    assert.deepEqual(
      writes,
      ['--read', '--unread', '--read'].map((flag) => [
        'worktree',
        'set',
        '--worktree',
        'folder:mock',
        flag,
        '--json'
      ])
    )
  } finally {
    await w.deactivate()
  }
})

test('真实参数模拟全文与快捷回复，保留代码、排除静默消息并同步已读', async () => {
  const calls: string[][] = []
  const text = '  ' + '代码'.repeat(250) + '\n>>>'
  const run = cli((_, args, _opts, cb) => {
    calls.push(args)
    cb(
      null,
      JSON.stringify({
        ok: true,
        result: {
          entries: [
            { kind: 'message', role: 'user', text: '[Orca: system] ──── From: A ────\n问题' },
            { kind: 'message', role: 'assistant', text },
            { kind: 'message', role: 'assistant', text: ' NO_REPLY ' },
            { kind: 'tool', text: 'irrelevant' }
          ]
        }
      })
    )
  }, '/mock')
  const w = await mountWorker(
    { default: (orca) => main.start(orca, run, [{ ...c, worktreeId: 'home' }]) },
    { host: mockHost() }
  )
  try {
    const id = 'orca_session_id:' + c.chatId
    assert.deepEqual(await w.request('hub.read', binding), {
      messages: [
        { role: 'user', text: '问题' },
        { role: 'assistant', text }
      ]
    })
    const s = await w.request('hub.act', { kind: 'reply-session', binding, text: '- ok $(echo hi)\n下一行\n' })
    assert.equal(s.reads?.[JSON.stringify([c.botName, c.chatId])], c.replySignature)
    assert.deepEqual(calls, [
      ['agent', 'read', id, '--limit', '16', '--json'],
      ['agent', 'send', '--id', id, '--text=- ok $(echo hi)\n下一行\n', '--json'],
      ['worktree', 'set', '--worktree', 'home', '--read', '--json']
    ])
    assert.deepEqual(w.refusals, [])
  } finally {
    await w.deactivate()
  }
})

test('blocked 与 waiting 按会话匹配，授权通知每周期一次并汇总状态栏', async () => {
  const host = mockHost()
  let status = 'waiting'
  const run = cli((_, args, _opts, cb) => {
    const result =
      args[0] === 'agent'
        ? { agents: [{ orcaSessionId: c.chatId, mainAgentState: status, toolName: 'Shell' }] }
        : args[0] === 'worktree'
          ? { worktrees: [] }
          : args[1] === 'list'
            ? { bots: [{ name: c.botName }] }
            : args[1] === 'chats'
              ? { chats: [{ id: c.chatId }, { id: 'other' }] }
              : { items: [] }
    cb(null, JSON.stringify({ ok: true, result }))
  }, '/mock')
  const w = await mountWorker(
    { default: (orca) => main.start(orca, run), deactivate: main.deactivate },
    { host }
  )
  try {
    const refresh = () => w.request('hub.act', { kind: 'refresh' })
    const s = await refresh()
    assert.ok(!s.summary.includes('Auth'))
    assert.equal(host.calls.filter((x) => x.method === 'notifications.show').length, 0)
    const watched = await w.request('hub.act', { kind: 'watch', binding })
    assert.match(watched.summary, /◆ Auth 1/)
    assert.equal(s.sessions.filter((x) => x.permissionBlocked).length, 1)
    assert.equal(s.sessions.find((x) => x.permissionBlocked)?.toolName, 'Shell')
    await refresh()
    assert.equal(host.calls.filter((x) => x.method === 'notifications.show').length, 1)
    status = 'idle'
    await refresh()
    status = 'blocked'
    await refresh()
    assert.equal(host.calls.filter((x) => x.method === 'notifications.show').length, 2)
  } finally {
    await w.deactivate()
  }
})

test('工作区权限标记优先匹配具体会话，agent list 失败仍可更新', async () => {
  const run = cli((_, args, _opts, cb) => {
    if (args[0] === 'agent') return cb(Error('offline'), '')
    const result =
      args[0] === 'worktree'
        ? {
            worktrees: [
              {
                bot: c.botName,
                sidebarStatus: 'permission',
                agents: [
                  { orcaSessionId: c.chatId, mainAgent: { state: 'blocked', toolName: 'Edit' } }
                ]
              }
            ]
          }
        : args[1] === 'list'
          ? { bots: [{ name: c.botName }] }
          : args[1] === 'chats'
            ? { chats: [{ id: c.chatId }, { id: 'other' }] }
            : { items: [] }
    cb(null, JSON.stringify({ ok: true, result }))
  }, '/mock')
  const { sessions } = await syncSessions(run, [])
  assert.deepEqual(
    sessions.filter((s) => s.permissionBlocked).map((s) => s.toolName),
    ['Edit']
  )
})

test('介入标记随置顶、已读、决策回执、授权变化，独立任务到期静默', () => {
  const s = initialState()
  const session: Session = { ...c, running: true }
  const urgent = () => evaluate(s, [session], 100).urgent
  assert.equal(urgent(), false)
  apply(s, { kind: 'watch', binding }, [session], 100)
  apply(s, { kind: 'toggle-pin', binding }, [session], 100)
  assert.equal(urgent(), true)
  apply(s, { kind: 'read-session', binding }, [session], 100)
  assert.equal(urgent(), false)
  session.needs = { key: 'q', text: '?', items: [
    { eventId: 'evt', number: '1', title: '?', text: '?', gist: '', decisions: [] }
  ] }
  assert.equal(urgent(), true)
  s.sent = [JSON.stringify([bindingKey(binding), 'evt'])]
  assert.equal(urgent(), false)
  session.permissionBlocked = true
  assert.equal(urgent(), true)
  delete session.permissionBlocked
  assert.equal(urgent(), false)
  apply(s, { kind: 'create', edit: { title: '提醒', priority: 'P3', reminderAt: 100 } }, [], 100)
  assert.equal(urgent(), false)
  s.tasks[0].done = true
  assert.equal(urgent(), false)
})

test('后台 Bot 侧栏消点或激活时同步计划与自由会话，轻量轮询仅查工作区', async () => {
  const hub = initialState()
  apply(hub, { kind: 'pin', binding }, [c], 0)
  const host = mockHost({ storage: { hub } })
  const home = {
    bot: c.botName, worktreeId: 'folder:test', workspaceKind: 'folder-workspace',
    unread: true, isActive: false
  }
  let reply = '一'
  const calls: string[] = []
  const w = await mountWorker({
    default: (orca) => main.start(orca, async ([command, sub]) => {
      calls.push(command)
      if (command === 'worktree') return { worktrees: [home] }
      if (command === 'agent') return { agents: [] }
      if (sub === 'list') return { bots: [{ name: c.botName }] }
      if (sub === 'chats') return { chats: [c.chatId, 'other'].map(id => ({ id, lastSaid: reply })) }
      return { items: [] }
    }),
    deactivate: main.deactivate
  }, { host })
  try {
    for (const activate of [false, true]) {
      home.unread = true
      const s = await w.request('hub.act', { kind: 'refresh' })
      assert.equal(s.sessions[0].hostActive, false)
      assert.equal(unread(s.tasks[0], s.sessions[0]), true)
      home.isActive = home.unread = activate
      calls.length = 0
      await w.request('hub.sync')
      assert.deepEqual(calls, ['worktree'])
      const after = await w.request('hub.get')
      assert.equal(unread(after.tasks[0], after.sessions[0]), false)
      assert.equal(after.reads?.[bindingKey({ ...binding, chatId: 'other' })], reply)
      assert.equal((host.data().storage.hub as typeof hub).tasks[0].lastReadSignature, reply)
      reply = '二'
    }
  } finally {
    await w.deactivate()
  }
})

test('同工作区新回复跨轮询及重启保留，切回或再次提问消除', () => {
  let state = initialState()
  const chat = { ...c, worktreeId: 'home', hostActive: true, hostUnread: false }
  apply(state, { kind: 'pin', binding }, [chat], 0)
  const sample = (changes: Partial<Session>) => {
    const old = { ...chat }
    Object.assign(chat, changes)
    syncReads(state, [chat], [old], 100)
    return unread(state.tasks[0], chat)
  }
  assert.equal(sample({}), false)
  assert.equal(sample({ replySignature: '新' }), true)
  state = JSON.parse(JSON.stringify(state))
  assert.equal(sample({}), true)
  assert.equal(sample({ hostActive: false }), true)
  assert.equal(sample({ hostActive: true }), false)
  assert.equal(sample({ replySignature: '再答' }), true)
  assert.equal(sample({ lastAsked: '追问' }), false)
})

test('漏采侧栏未读时对齐宿主已读，手动未读保留五秒', () => {
  const state = initialState()
  const chat = { ...c, worktreeId: 'home', hostActive: false, hostUnread: false }
  const key = bindingKey(chat)
  syncReads(state, [chat], [], 0)
  assert.equal(state.reads?.[key], c.replySignature)
  apply(state, { kind: 'toggle-unread', binding }, [chat], 100)
  syncReads(state, [chat], [chat], 5099)
  assert.equal(state.manualUnread?.[key], true)
  syncReads(state, [chat], [chat], 5100)
  assert.equal(state.manualUnread?.[key], undefined)
})

test('派工按最新 ID 去重，优先来源会话并拒绝同名误配，等待中的协调会话保持运行', async () => {
  const chats = [
    { id: 'a', title: 'A' }, { id: 'b', title: 'B' },
    { id: 'c', title: '同名' }, { id: 'd', title: '同名' },
    { id: 'home', title: 'Home', home: true }
  ]
  const link = { kind: 'dispatch', state: 'working', ref: 'old', latest: 'new' }
  const items = [{ status: 'waiting', chat: { id: 'a' }, links: [
    link, link, { ...link, latest: '', ref: 'fallback' },
    { ...link, latest: 'ended', state: 'completed' },
    { ...link, latest: 'other', kind: 'pr' }
  ] }]
  const work = [
    { dispatchId: 'new', state: 'working', source: { title: 'B' } },
    { dispatchId: 'direct', state: 'working', source: { chatId: 'b', title: 'A' } },
    { dispatchId: 'byTitle', state: 'working', source: { title: 'B' } },
    { dispatchId: 'ambiguous', state: 'working', source: { title: '同名' } },
    { dispatchId: 'done', state: 'completed', source: { title: 'A' } },
    { dispatchId: 'homeJob', state: 'working', source: { chatId: 'home' } }
  ]
  let calls = 0
  let offline = false
  const poll = () => syncSessions(async (args) => {
    if (args[0] === 'agent') return { agents: [] }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'chats') return { chats }
    if (args[1] === 'item') return { items }
    assert.deepEqual(args, ['bot', 'work', 'list', '--bot=Bot', '--json'])
    calls++
    if (offline) throw Error('offline')
    return { items: work }
  }, [], [], 'Bot')
  const result = await poll()
  assert.equal(calls, 1)
  assert.deepEqual(result.sessions.map(s => [s.chatId, s.workerCount, s.running]), [
    ['a', 2, true], ['b', 2, true], ['c', 0, false], ['d', 0, false], ['home', 1, true]
  ])
  offline = true
  const fallback = await poll()
  assert.deepEqual(fallback.sessions.map(s => s.workerCount), [2, 0, 0, 0, 0])
  assert.equal(fallback.sessions[0].running, true)
})

test('FOLLOW caches running panels, rediscovers after failure and tolerates unavailable hosts', async () => {
  let lists = 0
  let key = 'demo.task-hub'
  const opened: string[] = []
  const run = async (args: string[]) => {
    if (args[0] === 'bot') return {}
    if (args[1] === 'list') {
      lists++
      if (!key) throw new Error('offline')
      return { plugins: [
        { pluginKey: 'other.task-hub', status: 'running', panels: [{ id: 'other' }] },
        { pluginKey: 'inactive.task-hub', status: 'stopped', panels: [{ id: 'task-hub' }] },
        { pluginKey: key, status: 'running', panels: [{ id: 'task-hub' }] }
      ] }
    }
    opened.push(args[2])
    if (args[2] !== key) throw new Error('unloaded')
    return {}
  }
  await openChat(run, binding, true)
  await openChat(run, binding, true)
  assert.equal(lists, 1)
  key = 'local.task-hub'
  await openChat(run, binding, true)
  assert.deepEqual(opened, ['demo.task-hub', 'demo.task-hub', 'demo.task-hub', key])
  key = ''
  await openChat(run, binding, true)
  assert.equal(lists, 3)
})

test('Fresh installations use English and saved Chinese survives startup', async () => {
  assert.equal(initialState().settings?.language, 'en')
  const host = mockHost({ storage: { checkSessions: [], hub: { ...initialState(), settings: { language: 'zh' } } } })
  const worker = await mountWorker(main, { host })
  assert.equal((await worker.request('hub.get')).settings?.language, 'zh')
  await worker.deactivate()
})

test('选项只拆纯文本中第一个带空格的竖线，结构化标签保持原样', () => {
  const label = 'Group(Schedule|Priority) 与 Sort(Smart|Manual)'
  const replies = [label + ' | detail | extra', 'a|b', { label: 'a | b', detail: 'c', recommended: true }]
  const q = parseQuestion({ question: { decisions: [{ replies }] } })
  assert.deepEqual(q.decisions[0].replies, [
    { label, detail: 'detail | extra', recommended: false },
    { label: 'a|b', detail: '', recommended: false },
    { label: 'a | b', detail: 'c', recommended: true }
  ])
})

test('优先级分组移动跨桶可见邻居，保留被过滤任务的位置', () => {
  const state = initialState()
  for (const title of ['a', 'b', 'c']) apply(state, { kind: 'create', edit: { title } }, [], 10)
  const [a, b, c] = state.tasks
  b.bucket = 'later'
  c.reminderAt = 5
  apply(state, { kind: 'task-group', mode: 'priority' }, [], 10)
  apply(state, { kind: 'move', id: c.id, direction: 1,
    visibleIds: [c.id, a.id]
  }, [], 10)
  assert.deepEqual([a.order, b.order, c.order], [1, 2, 3])
})

test('移动拒绝边界、过滤后单项和过期分组，保持快照与手动顺序', async () => {
  const hub = initialState()
  for (const title of ['a', 'b', 'c', 'd'])
    apply(hub, { kind: 'create', edit: { title } }, [], 10)
  const [a, b, other, done] = hub.tasks
  a.order = 42
  b.order = 17
  other.bucket = 'later'
  done.done = true
  const host = mockHost({ storage: { hub, checkSessions: [] } })
  const w = await mountWorker(main, { host })
  const before = await w.request('hub.get')
  const original = JSON.stringify(host.data().storage.hub)
  for (const [id, direction, visibleIds] of [
    [a.id, -1, [a.id, b.id]], [b.id, 1, [a.id, b.id]],
    [other.id, 1, [other.id]], [a.id, -1, [a.id]], [a.id, 1, [a.id]],
    [a.id, 1, [a.id, done.id]], [a.id, 1, [a.id, other.id]],
    [a.id, 1, [a.id, b.id, 'gone']], [a.id, 1, [a.id, a.id]]
  ] as [string, -1 | 1, string[]][]) {
    const after = await w.request('hub.act', { kind: 'move', id, direction, visibleIds })
    assert.deepEqual(after, before)
    assert.equal(JSON.stringify(host.data().storage.hub), original)
  }
  await w.deactivate()
})

test('按点击时的序列交换，忽略后台活动变化，隐藏任务保留 order', () => {
  const hub = initialState()
  const chats = ['a', 'b', 'c', 'hidden'].map((chatId, i) => ({ ...c, chatId, lastActivityAt: i }))
  for (const chat of chats)
    apply(hub, { kind: 'create', edit: { title: chat.chatId, binding: chat } }, chats, 10)
  const [a, b, cTask, hidden] = hub.tasks
  hidden.priority = 'P3'
  const visibleIds = [a.id, b.id, cTask.id]
  chats[2].permissionBlocked = true
  apply(hub, { kind: 'move', id: a.id, direction: 1, visibleIds }, chats, 12)
  assert.deepEqual(hub.tasks.map(t => t.order), [2, 1, 3, 4])
  assert.equal(hub.settings?.taskSort, 'manual')
  apply(hub, { kind: 'move', id: a.id, direction: 1, visibleIds: [b.id, a.id, cTask.id] }, chats, 13)
  assert.deepEqual(hub.tasks.map(t => t.order), [3, 1, 2, 4])
})

test('旧存档补齐排期和智能默认值，语言变更与 worker 重启保留视图偏好', async () => {
  const host = mockHost({ storage: { checkSessions: [], hub: { ...initialState(), settings: { language: 'zh' } } } })
  const w = await mountWorker(main, { host })
  assert.deepEqual((await w.request('hub.get')).settings, { workStartHour:14,workEndHour:22,language: 'zh', taskGroup: 'schedule', taskSort: 'smart' })
  await w.request('hub.act', { kind: 'task-group', mode: 'priority' })
  await w.request('hub.act', { kind: 'task-sort', mode: 'manual' })
  await w.request('hub.act', { kind: 'language', language: 'en' })
  await w.deactivate()
  const restored = await mountWorker(main, { host: mockHost({ storage: JSON.parse(JSON.stringify(host.data().storage)) }) })
  assert.deepEqual((await restored.request('hub.get')).settings, { workStartHour:14,workEndHour:22,language: 'en', taskGroup: 'priority', taskSort: 'manual' })
  await restored.deactivate()
})

test('旧存档跨排期重号时，只为可见优先级组分配新顺序', () => {
  const hub = initialState()
  for (const title of ['a', 'b', 'c'])
    apply(hub, { kind: 'create', edit: { title } }, [], 10)
  const [a, b, hidden] = hub.tasks
  b.bucket = 'later'
  b.order = a.order
  hidden.priority = 'P2'
  apply(hub, { kind: 'task-group', mode: 'priority' }, [], 10)
  apply(hub, { kind: 'move', id: a.id, direction: 1, visibleIds: [a.id, b.id] }, [], 10)
  assert.ok(b.order < a.order)
  assert.equal(hidden.order, 3)
  assert.equal(hub.settings?.taskGroup, 'priority')
  assert.equal(hub.settings?.taskSort, 'manual')
})

test('优先级分组先校验所有可见组，再一次性固化点击时的顺序', () => {
  const hub = initialState()
  for (const title of ['a', 'b', 'c', 'd', 'hidden'])
    apply(hub, { kind: 'create', edit: { title } }, [], 10)
  const [a, b, c, d, hidden] = hub.tasks
  c.priority = d.priority = hidden.priority = 'P2'
  hidden.bucket = 'later'
  apply(hub, { kind: 'task-group', mode: 'priority' }, [], 10)
  const before = JSON.stringify(hub)
  const move = (other: string[]) => apply(hub, {
    kind: 'move', id: a.id, direction: 1, visibleGroups: [[a.id, b.id], other]
  }, [], 11)
  for (const invalid of [[d.id, 'gone'], [d.id, d.id], [c.id, a.id], []]) {
    assert.equal(move(invalid), false)
    assert.equal(JSON.stringify(hub), before)
  }
  move([d.id, c.id])
  assert.deepEqual(hub.tasks.map(t => t.order), [2, 1, 4, 3, 5])
  assert.equal(hub.settings?.taskSort, 'manual')
})

test('A shared permission badge cannot implicate a watched sibling', async () => {
  for (const state of ['waiting', 'blocked', 'permission', 'idle']) {
    const { sessions } = await syncSessions(async (args) => {
      if (args[0] === 'worktree')
        return { worktrees: [{ bot: c.botName, worktreeId: 'home', sidebarStatus: 'permission' }] }
      if (args[0] === 'agent')
        return { agents: [{ orcaSessionId: 'other', worktreeId: 'home', state }] }
      if (args[1] === 'list') return { bots: [{ name: c.botName }] }
      if (args[1] === 'chats') return { chats: [{ id: c.chatId }, { id: 'other' }] }
      return { items: [] }
    }, [])
    const hub = initialState()
    apply(hub, { kind: 'watch', binding }, sessions, 1)
    assert.deepEqual(sessions.filter((x) => x.permissionBlocked).map((x) => x.chatId),
      state === 'idle' ? [] : ['other'])
    const result = evaluate(hub, sessions, 2)
    assert.deepEqual(result.notices, [])
    assert.ok(!result.summary.includes('Auth'))
  }
})

test('An idle named main agent does not own a shared folder permission badge', async () => {
  for (const sibling of [true, false]) {
    const { sessions } = await syncSessions(async (args) => {
      if (args[0] === 'worktree') return { worktrees: [{
        bot: c.botName, worktreeId: 'home', sidebarStatus: 'permission',
        mainAgent: { orcaSessionId: c.chatId, state: 'idle' }
      }] }
      if (args[0] === 'agent') return { agents: sibling
        ? [{ orcaSessionId: 'other', worktreeId: 'home', state: 'blocked' }] : [] }
      if (args[1] === 'list') return { bots: [{ name: c.botName }] }
      if (args[1] === 'chats') return { chats: [{ id: c.chatId }, { id: 'other' }] }
      return { items: [] }
    }, [])
    const hub = initialState()
    apply(hub, { kind: 'watch', binding }, sessions, 10)
    assert.deepEqual(sessions.filter((x) => x.permissionBlocked).map((x) => x.chatId),
      sibling ? ['other'] : [])
    assert.deepEqual(evaluate(hub, sessions, 11).notices, [])
  }
})

test('Roster entries advertised by another server never resolve against local chats', async () => {
  const requests: string[] = []
  const result = await syncSessions(async (args) => {
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[0] === 'agent') return { agents: [] }
    if (args[1] === 'list') return { bots: [
      { name: 'Studio' }, { name: 'Studio', server: { on: 'peer' } },
      { name: 'External', server: { on: 'peer' } }
    ] }
    if (args[1] === 'chats') {
      requests.push(args[2])
      return { chats: [{ id: 'home', home: true }] }
    }
    return { items: [] }
  }, [])
  assert.deepEqual(requests, ['--bot=Studio'])
  assert.equal(result.sessions.length, 1)
})
