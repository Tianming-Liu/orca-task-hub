import { assert, test } from 'orca/testing'
// @ts-ignore The Orca test SDK omits Node's negative regexp assertion.
import { doesNotMatch } from 'node:assert/strict'
// @ts-ignore Orca runs tests in Node, outside the browser frame.
import { readFileSync } from 'node:fs'
// @ts-ignore Node types are not part of the plugin SDK.
import { runInNewContext } from 'node:vm'
import { apply } from './model'
import type { Action } from './protocol'

import {
  cleanSnippet,
  computeTelemetry,
  detectReminderPreset,
  detectTargetPreset,
  activeRows,
  formatAge,
  formatDue,
  groupTasks,
  parseLocalDateTime,
  parsePositiveMinutes,
  validateTaskForm
  // @ts-ignore Shared browser module
} from './panel-view.js'
import { initialState, type Session, type Snapshot, type Task } from './protocol'

const now = Date.parse('2026-12-28T12:00:00')

const sessions: Session[] = [
  {
    botName: 'API Bot',
    chatId: 'api-1',
    title: 'api-server',
    lastActivityAt: now - 5 * 60000,
    lastAsked: '请确认',
    lastSaid: '已准备方案 **A/B** 与 `metrics`',
    replySignature: 'sig-api-1',
    running: false,
    needs: { key: 'q1', text: '是否选用方案 A？' }
  },
  {
    botName: 'Docs Bot',
    chatId: 'docs-1',
    title: 'docs-site',
    lastActivityAt: now - 2 * 60000,
    lastAsked: '重构 UI',
    lastSaid: '正在执行测试',
    replySignature: 'sig-docs-1',
    running: true
  },
  {
    botName: 'CI Bot',
    chatId: 'ci-1',
    title: 'build-log',
    lastActivityAt: now - 3 * 3600000,
    lastAsked: '检查构建',
    lastSaid: '构建成功',
    replySignature: 'sig-ci-1',
    running: false
  }
]

test('任务统计、活跃去重与未读状态准确反映任务和跨 Bot 态势', () => {
  const tasks: Task[] = [
    {
      id: 't1',
      source: 'bot-session',
      binding: { botName: 'API Bot', chatId: 'api-1' },
      title: 'api-server',
      priority: 'P0',
      bucket: 'today',
      order: 1,
      lastReadSignature: 'old-sig',
      reminderAt: now - 1000
    },
    {
      id: 't2',
      source: 'manual',
      title: '整理周报',
      priority: 'P3',
      bucket: 'later',
      order: 2
    },
    {
      id: 't3',
      source: 'manual',
      title: '已完成项',
      priority: 'P1',
      bucket: 'today',
      order: 3,
      done: true
    }
  ]
  const snapshot: Snapshot = {
    ...initialState(),
    tasks,
    sessions,
    watches: sessions,
    degraded: [],
    now,
    summary: 'TASK HUB',
    urgent: true
  }

  const telemetry = computeTelemetry(snapshot)
  assert.equal(telemetry.p0, 1)
  assert.equal(telemetry.p0Urgent, 1)
  assert.equal(telemetry.needs, 1)
  assert.equal(telemetry.unread, 1)
  assert.equal(telemetry.reminders, 0)
  assert.equal(telemetry.overdue, 0)
  assert.equal(telemetry.todayCount, 1)
  assert.equal(telemetry.activeTaskCount, 2)
  assert.equal(telemetry.botCount, 3)
  assert.equal(telemetry.sessionCount, 3)
  assert.equal(telemetry.liveNeeds, 1)
  assert.equal(telemetry.liveRunning, 1)

  const rows = activeRows({
    sessions: [...sessions, sessions[0]],
    tasks,
    watches: sessions,
    now
  })
  assert.equal(rows.length, 3)
  assert.equal(rows[0].kind, 'task')
  assert.equal(rows[1].kind, 'watch')
  assert.equal(rows[2].kind, 'watch')

  assert.equal(rows[0].fresh, true)
})

test('任务按排期和级别分组', () => {
  const groupedByBucket = groupTasks(
    [
      { id: '1', source: 'manual', title: 'A', priority: 'P2', bucket: 'later', order: 2 },
      { id: '2', source: 'manual', title: 'B', priority: 'P0', bucket: 'today', order: 1 },
      {
        id: '3',
        source: 'manual',
        title: 'C',
        priority: 'P1',
        bucket: 'today',
        order: 3,
        done: true
      }
    ],
    'bucket'
  )
  assert.equal(groupedByBucket.active.length, 2)
  assert.equal(groupedByBucket.done.length, 1)
  assert.deepEqual(
    groupedByBucket.groups.map((g: { key: string }) => g.key),
    ['today', 'later']
  )

  const groupedByPriority = groupTasks(groupedByBucket.active, 'priority')
  assert.deepEqual(
    groupedByPriority.groups.map((g: { key: string }) => g.key),
    ['P0', 'P2']
  )
})

test('摘要清洗、相对时间、倒计时及表单校验覆盖边界条件', () => {
  assert.equal(
    cleanSnippet('## **重点** `API` [修复项](item:42) \n 已完成'),
    '重点 API 修复项 已完成'
  )
  assert.equal(formatAge(now - 20 * 1000, now), '刚刚')
  assert.equal(formatAge(now - 18 * 60000, now), '18m')
  assert.equal(formatAge(now - 5 * 3600000, now), '5h')
  assert.equal(formatAge(now - 48 * 3600000, now), '2d')

  assert.equal(formatDue(now - 1000, now, 'reminderAt').overdue, true)
  assert.equal(formatDue(now + 25 * 60000, now, 'reminderAt').text, '回看 25m')
  assert.equal(formatDue(now + 3 * 3600000, now, 'targetAt').text, '目标 3h')

  assert.equal(parsePositiveMinutes('30'), 30)
  assert.ok(Number.isNaN(parsePositiveMinutes('0')))
  assert.ok(Number.isNaN(parsePositiveMinutes('-5')))
  assert.ok(Number.isFinite(parseLocalDateTime('2026-12-28 18:30')))
  assert.ok(Number.isNaN(parseLocalDateTime('2026-02-31 18:30')))

  assert.ok(
    validateTaskForm({
      draft: { title: '   ', priority: 'P1', bucket: 'today' },
      task: null,
      customMinutes: '',
      customDate: '',
      now
    }).error
  )

  const valid = validateTaskForm({
    draft: { title: '发布版本', priority: 'P0', bucket: 'today', notes: '核验日志' },
    task: null,
    customMinutes: '45',
    customDate: '2026-12-28 18:00',
    now
  })
  assert.equal(valid.error, undefined)
  assert.equal(valid.changes.reminderAt, now + 45 * 60000)
  assert.ok(Number.isFinite(valid.changes.targetAt))
})

test('L2 分桶/优先级筛选与 L4 提醒/目标档位识别准确工作', () => {
  const taskPool: Task[] = [
    { id: '1', source: 'manual', title: 'P0 今日', priority: 'P0', bucket: 'today', order: 1 },
    { id: '2', source: 'manual', title: 'P1 进行', priority: 'P1', bucket: 'active', order: 2 },
    { id: '3', source: 'manual', title: 'P2 进行', priority: 'P2', bucket: 'active', order: 3 },
    { id: '4', source: 'manual', title: 'P3 稍后', priority: 'P3', bucket: 'later', order: 4 }
  ]

  const activeOnly = groupTasks(taskPool, 'bucket', {
    bucketFilter: 'active',
    p0p1Only: false
  })
  assert.equal(activeOnly.active.length, 2)
  assert.equal(activeOnly.allActiveCount, 4)
  assert.deepEqual(
    activeOnly.groups.map((g: { key: string }) => g.key),
    ['active']
  )

  const activeHigh = groupTasks(taskPool, 'bucket', {
    bucketFilter: 'active',
    p0p1Only: true
  })
  for (const [bucketFilter, count] of Object.entries({ all: 2, active: 1, today: 1, later: 0 })) {
    assert.equal(groupTasks(taskPool, 'priority', { bucketFilter, p0p1Only: true }).active.length, count)
  }
  assert.equal(activeHigh.active.length, 1)
  assert.equal(activeHigh.active[0].id, '2')

  assert.equal(detectReminderPreset(null, now), 'clear')
  assert.equal(detectReminderPreset(now + 30 * 60000, now), '30')
  assert.equal(detectReminderPreset(now + 120 * 60000, now), '120')
  assert.equal(detectReminderPreset(now + 360 * 60000, now), 'custom')

  const at18 = new Date(now)
  at18.setHours(18, 0, 0, 0)
  assert.equal(detectTargetPreset(null), 'clear')
  assert.equal(detectTargetPreset(at18.getTime()), '18')
})

const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8')
const frame = source('panel.html')

test('面板只加载本地外部资源，尺寸、颜色和三种分隔线各有唯一来源', () => {
  const styles = [...frame.matchAll(/<link rel="stylesheet" href="\.\/([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(styles, [
    'styles/tokens.css',
    'styles/presets.css',
    'styles/primitives.css',
    'panel.css'
  ])
  const [tokens, presets, primitives, layout] = styles.map(source)
  assert.deepEqual(
    [...tokens.matchAll(/--h-[\w-]+: (\d+)px/g)].map((m) => m[1]),
    ['18', '22', '26', '32']
  )
  for (const mode of ['mono', 'soft']) assert.ok(presets.includes(`data-preset="${mode}"`))
  assert.ok(!/#[a-f0-9]{3,8}\b|rgb\(/i.test(primitives + layout))
  assert.equal((primitives + layout).match(/dashed/g)?.length, 1)
  assert.equal(layout.match(/var\(--partition\)/g)?.length, 2)
  assert.ok(layout.includes('grid-template-columns: repeat(2, 1fr)'))
  assert.ok(!frame.includes('telemetry-root'))
  assert.ok(!/gradient|box-shadow|text-shadow/i.test(styles.map(source).join('')))
  assert.ok(!/\dpx/.test(primitives + layout.replace(/^@container.*$/gm, '')))
  assert.ok(
    !/\sstyle\s*=|<style|\son\w+\s*=|<script(?! type="module" src="\.\/panel\.js"><\/script>)/i.test(
      frame
    )
  )
  assert.equal(frame.match(/<script/g)?.length, 1)
})

test('固定筛选栏与列表共享稳定滚动槽，全文与弹窗沿用窄轨', () => {
  assert.match(frame, /id="tabs-root"[^]*id="subbar-root"[^]*id="viewport"[^]*id="footer-root"/)
  assert.match(source('styles/tokens.css'), /--w-scrollbar: 6px/)
  const css = source('panel.css')
  assert.match(css, /:is\(\.tui-subbar, \.tui-viewport, \.tui-modal-body, \.ui-transcript\) \{\s*scrollbar-gutter: stable/)
  assert.match(css, /::-webkit-scrollbar \{\s*width: var\(--w-scrollbar\)/)
})

test('标题、Bot 前缀、折叠头与弹窗省略文字保留下伸部，普通标签不裁切', () => {
  const css = source('styles/primitives.css') + source('panel.css')
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*text-overflow: ellipsis;[^{}]*)\}/g))
    assert.match(rule[2], /line-height: 1\.35;/, rule[1])
  doesNotMatch(css, /line-height:\s*1\s*;/)
  doesNotMatch(css, /\.ui-label\s*\{[^}]*overflow:\s*hidden/)
  assert.match(css, /\.tui-task-head\s*\{ height: var\(--h-ctrl-sm\)/)
})

// Execute the frame with its real event listeners and the same reducer used by the worker.
async function panel(preset = 'checkout', settings: Snapshot['settings'] = { language: 'zh' }) {
  const unsafe = '"><img src=x onerror=oops>&\''
  const snapshot: Snapshot = {
    ...initialState(),
    settings,
    now,
    urgent: false,
    summary: '',
    degraded: [unsafe],
    sessions: [...sessions, { ...sessions[2], title: unsafe, botName: unsafe, chatId: unsafe }]
  }
  snapshot.watches = snapshot.sessions.map(({ botName, chatId, title }) => ({ botName, chatId, title }))
  const attrs: Record<string, string> = {}
  const prefs = new Map([['orca-task-hub.preset', preset]])
  const calls: Action[] = []
  type Listener = (event: unknown) => void
  const listeners = new Map<string, Listener>()
  const elements = new Map<string, { innerHTML: string; hidden: boolean }>()
  const focusedOptions: string[] = []
  let reads = 0, replyFocus = 0
  function node(id: string) {
    return {
      innerHTML: '',
      hidden: false,
      focus() {},
      querySelectorAll(selector: string) {
        if (selector !== '.ui-decision-opt') return []
        return [...this.innerHTML.matchAll(/<button[^>]+data-action="choose"[^>]*>/g)].map(([html]) => {
          const dataset = Object.fromEntries([...html.matchAll(/data-(key|i|j)="([^"]+)"/g)]
            .map(([, k, v]) => [k, v.replaceAll('&quot;', '"').replaceAll('&amp;', '&')]))
          return { dataset, focus(opts: {preventScroll: boolean}) {
            if (opts.preventScroll) focusedOptions.push(JSON.stringify([dataset.key,dataset.i,dataset.j]))
          } }
        })
      },
      querySelector(selector: string) {
        if (selector === '.ui-reply-drawer textarea' && this.innerHTML.includes('data-reply='))
          return { focus() { replyFocus++ } }
        return null
      },
      addEventListener: (name: string, fn: Listener) => listeners.set(id + name, fn)
    }
  }
  for (const [, id] of frame.matchAll(/ id="([^"]+)"/g)) elements.set(id, node(id))
  const document = {
    ...node(''),
    visibilityState: 'visible',
    documentElement: { dataset: attrs, classList: { contains: () => false } },
    getElementById: (id: string) => elements.get(id)
  }
  let polls = 0
  const window = {
    addEventListener: (name: string, fn: Listener) => listeners.set(name, fn),
    setInterval: (fn: Listener, ms: number) => listeners.set('timer-' + ms, fn),
    localStorage: {
      getItem: (k: string) => prefs.get(k),
      setItem: (k: string, v: string) => prefs.set(k, v)
    },
    orca: {
      on: (name: string, fn: Listener) => listeners.set(name, fn),
      plugin: {
        on: (name: string, fn: Listener) => listeners.set(name, fn),
        request: async (_: string, action?: Action) => {
          if (_ === 'hub.sync') return ++polls
          if (_ === 'hub.read') {
            reads++
            return { messages: [{ role: 'assistant', text: '完整原文<code>' }] }
          }
          if (action?.kind === 'reply-session') {
            calls.push(action)
            return snapshot
          }
          if (action) {
            calls.push(action)
            if (action.kind === 'delete' && action.id === 'missing') throw Error(unsafe)
            apply(snapshot, action, snapshot.sessions, now)
          }
          return snapshot
        }
      }
    }
  }
  const code = ['slots.js','keys.js','envelope.js', 'panel-i18n.js', 'panel-view.js', 'panel-ui.js', 'panel.js']
    .map(source)
    .join('\n')
    .replace(/^import \{[^}]*\} from .*$/gm, '')
    .replace(/^export /gm, '')
  runInNewContext(code, {
    window,
    document,
    setTimeout: () => {},
    MutationObserver: class {
      observe() {}
    }
  })
  const html = (id = 'viewport') => elements.get(id)!.innerHTML
  async function fire(name: string, target = {}) {
    listeners.get(name)!({ target, preventDefault() {} })
    await Promise.resolve()
    await Promise.resolve()
    for (const el of elements.values()) {
      assert.ok(!/<(?:img|script|style)\b|<[^>]*\sstyle\s*=/.test(el.innerHTML))
      for (const [btn] of el.innerHTML.matchAll(/<button\b[^>]*>/g))
        assert.match(
          btn,
          /class="(?:ui-btn |tui-title"|ui-dot-btn"|ui-decision-head"|ui-auth-addon"|ui-reply-link")/
        )
    }
  }
  const click = (action: string, data = {}) =>
    fire('click', { closest: () => ({ dataset: { action, ...data } }) })
  await Promise.resolve()
  await Promise.resolve()
  return { focusedOptions, click, fire, html, attrs, prefs, snapshot, calls, listeners, unsafe, document, polls: () => polls, reads: () => reads, replyFocus: () => replyFocus }
}

test('可见面板在聚焦、恢复可见与定时器触发时轻量刷新，隐藏时暂停', async () => {
  const { document, fire, polls } = await panel()
  document.visibilityState = 'hidden'
  await fire('timer-4500')
  await fire('visibilitychange')
  assert.equal(polls(), 0)
  document.visibilityState = 'visible'
  for (const event of ['visibilitychange', 'focus', 'timer-4500'])
    await fire(event)
  assert.equal(polls(), 3)
})

test('面板真实 DOM 模板隔离图标、文本与不可信数据，预设随宿主主题变化保留', async () => {
  const { click, html, attrs, prefs, listeners, calls, unsafe } = await panel('unknown')
  assert.equal(attrs.preset, 'checkout')
  assert.ok(html('tabs-root').includes('活跃会话'))
  assert.ok(!/[▸▶▾▼▴]/.test(html('tabs-root')))
  assert.equal(html('tabs-root').match(/role="tab"/g)?.length, 2)
  assert.ok(html().includes('&quot;&gt;&lt;img'))
  assert.ok(!html().includes(unsafe))
  assert.ok(html('footer-root').includes('拍板 1'))
  assert.ok(!/BOTS|CHATS|运行 0/.test(html('footer-root')))
  assert.equal(html('header-root').match(/ui-btn--icon/g)?.length, 3)
  assert.ok(html('header-root').includes('data-icon="settings"'))
  assert.ok(!html().includes('ui-decision-addon'))
  await click('open-rules')
  for (const preset of ['mono', 'soft', 'checkout', 'mono']) {
    await click('set-preset', { preset })
    listeners.get('theme')!({ colorScheme: 'dark' })
    assert.equal(attrs.theme, 'dark')
    assert.equal(attrs.preset, preset)
    assert.equal(prefs.get('orca-task-hub.preset'), preset)
    assert.equal(html('modal-root').match(/ui-seg__btn is-active/g)?.length, 3)
    assert.equal(html('modal-root').match(/data-icon="bullet"/g)?.length, 8)
  }
  await click('set-preset', { preset: unsafe })
  assert.equal(attrs.preset, 'mono')
  assert.equal((await panel('soft')).attrs.preset, 'soft')
  assert.equal(calls.length, 0)
})

test('盯盘、转为任务、队列抽屉、排序、已读与任务分组共用事件入口', async () => {
  const { click, fire, html, snapshot, calls } = await panel()
  snapshot.watches = []
  const binding = { bot: 'API Bot', chat: 'api-1' }
  await click('delete-task', { id: 'missing' })
  assert.ok(html('banner-root').includes('操作失败'))
  await click('dismiss-error')
  assert.ok(!html('banner-root').includes('操作失败'))
  await click('toggle-follow')
  assert.equal(snapshot.follow, false)
  await click('refresh')
  await click('picker')
  assert.ok(html('modal-root').includes('>任务<'))
  await click('watch', binding)
  assert.ok(html().includes('data-action="dismiss"'))
  await click('switch-tab', { tab: 'all' })
  assert.ok(!html().includes('api-1'))
  assert.equal(snapshot.tasks.length, 0)
  await click('switch-tab', { tab: 'active' })
  await click('open-session', binding)
  await click('plan', binding)
  await fire('modal-rootsubmit')
  await click('switch-tab',{tab:'active'})
  assert.equal(snapshot.watches?.length, 0)
  assert.equal(html().match(/api-server<\/span>/g)?.length, 1)
  assert.ok(
    html()
      .split('</article>')
      .some(
        (card) =>
          card.includes('api-server') &&
          card.includes('data-action="toggle-ops"') &&
          !card.includes('>盯盘<')
      )
  )
  const task = snapshot.tasks[0]
  const id = task.id
  await click('toggle-ops', { id })
  assert.equal(html().match(/class="ui-seg"/g)?.length, 1)
  for (const action of ['set-priority']) {
    await click(action, { id, priority: 'P0' })
    assert.equal(task.priority, 'P0')
  }
  assert.ok(html().includes('data-action="replan"'))

  await click('move-task', { id, dir: '-1' })
  await click('mark-read', { id })
  await click('open-task', { id })
  assert.deepEqual(
    calls.slice(-2).map((a) => a.kind),
    ['read', 'open']
  )
  task.bucket='later'
  await click('switch-tab', { tab: 'all' })
  await click('set-bucket-filter', { bucket: 'today' })
  assert.ok(html().includes('无匹配任务'))
  await click('reset-task-filters')
  await click('toggle-high-priority')
  await click('set-group', { mode: 'priority' })
  assert.ok(html().includes('P0 · '))
  await click('delete-task', { id })
  assert.equal(snapshot.tasks.length, 0)
})

test('新建、编辑、完成、恢复、删除与规则弹窗支持快捷档位、表单校验和取消', async () => {
  const { click, fire, html, snapshot, unsafe, listeners } = await panel()
  await click('open-new')
  await fire('modal-rootsubmit')
  assert.ok(html('modal-root').includes('请填写任务标题'))
  await fire('modal-rootinput', { name: 'title', value: unsafe })
  assert.ok(!html('modal-root').includes('agent_estimate'))
  await fire('modal-rootchange', { name: 'binding', value: '["API Bot","api-1"]' })
  assert.ok(html('modal-root').includes('agent_estimate'))
  await click('modal-priority', { priority: 'P2' })
  await click('slot',{slot:'tomorrow_mid'})

  await fire('modal-rootsubmit')
  const t = snapshot.tasks[0]
  assert.ok(t.targetAt && !t.reminderAt && t.binding)
  assert.equal(t.title, unsafe)
  assert.equal(t.priority, 'P2')
  assert.equal(t.targetSlot,'tomorrow_mid')
  await click('edit-task', { id: t.id })
  await click('slot',{slot:'agent_estimate'})

  await fire('modal-rootsubmit')
  assert.equal(t.targetAt, null)
  assert.equal(t.reminderAt,undefined)
  await click('toggle-done', { id: t.id, done: 'true' })
  await click('toggle-done-list')
  assert.ok(html().includes('is-done'))
  assert.ok(html().includes('data-icon="down"'))
  await click('toggle-done', { id: t.id, done: 'false' })
  await click('edit-task', { id: t.id })
  await click('modal-delete')
  assert.equal(snapshot.tasks.length, 0)
  await click('open-rules')
  await click('toggle-rule', { priority: 'P2' })
  assert.equal(snapshot.rules.P2.enabled, false)
  await fire('modal-rootinput', { name: 'timeout', value: '0' })
  await click('save-timeout')
  assert.ok(html('modal-root').includes('正整数'))
  await click('rule-timeout-preset', { mins: '60' })
  await click('save-timeout')
  assert.equal(snapshot.rules.P0.timeoutMinutes, 60)
  await click('open-new')
  await click('close-modal')
  assert.equal(html('modal-root'), '')
  await click('open-rules')
  listeners.get('keydown')!({ key: 'Escape', preventDefault() {} })
  assert.equal(html('modal-root'), '')
})

test('三题拍板按题编号，每项说明与推荐标记都在所属按钮内', async () => {
  const { click, html, snapshot } = await panel()
  const decisions = ['01', '02', '03'].map((n) => ({
    question: `问题${n}`,
    multi: n === '02',
    replies: ['A', 'B'].map((label) => ({
      label, detail: `说明${n}${label}`, recommended: label === 'A'
    }))
  }))
  const c = { ...snapshot.sessions[0], needs: {
    key: 'q', text: '?',
    items: [{ number: '7', title: '选择', eventId: 'e', gist: '背景', text: '?', decisions }]
  } }
  snapshot.sessions[0] = c
  await click('tray', { key: JSON.stringify([c.botName, c.chatId]) })
  const markup = html()
  const groups = markup.split('<div class="ui-decision-group">').slice(1)
  assert.equal(groups.length, 3)
  assert.equal(markup.match(/class="ui-opt-detail"/g)?.length, 6)
  groups.forEach((group, i) => {
    assert.ok(group.includes(`<span class="ui-q-idx">0${i + 1}</span>${decisions[i].question}`))
    const options = [...group.matchAll(/<button class="[^"]*ui-decision-opt[^"]*"[^>]*>.*?<\/button>/g)]
    assert.equal(options.length, 2)
    options.forEach(([option], j) => {
      const reply = decisions[i].replies[j]
      assert.ok(option.includes(`<span class="ui-opt-detail">${reply.detail}</span>`))
      assert.equal(option.includes('ui-opt-rec'), reply.recommended)
    })
  })
})

test('默认勾选推荐项，副说明点击可切换，部分或全部题作答均可空备注提交', async () => {
  for (const complete of [false, true]) {
    const { click, fire, html, snapshot, calls } = await panel()
    const decisions = [1, 0, -1].map((rec, i) => ({
      question: `Q${i}`,
      multi: i === 1,
      replies: ['A', 'B'].map((label, j) => ({ label, detail: label, recommended: j === rec }))
    }))
    const c = snapshot.sessions[0] = {
      ...snapshot.sessions[0],
      needs: {
        key: 'q', text: '?',
        items: [{ number: '7', title: '选择', eventId: 'e', gist: '', text: '?', decisions }]
      }
    }
    const session = JSON.stringify([c.botName, c.chatId])
    const key = JSON.stringify([session, 'e'])
    await click('tray', { key: session })
    const options = () => [...html().matchAll(/<button [^>]*ui-decision-opt[^>]*>.*?<\/button>/g)]
    const selected = () => options().map(([btn]) => btn.includes('aria-pressed="true"'))
    assert.deepEqual(selected(), [false, true, true, false, false, false])
    const [button] = options()[0]
    assert.match(button, /class="ui-opt-detail">A</)
    await fire('click', {
      className: 'ui-opt-detail',
      closest(selector: string) {
        assert.equal(selector, '[data-action]')
        const dataset = Object.fromEntries(
          [...button.matchAll(/data-(action|i|j|multi)="([^"]+)"/g)].map(([, k, v]) => [k, v])
        )
        return { dataset: { ...dataset, key } }
      }
    })
    assert.deepEqual(selected(), [true, false, true, false, false, false])
    await click('tray', { key: session })
    await click('tray', { key: session })
    assert.deepEqual(selected(), [true, false, true, false, false, false])
    if (complete) await click('choose', { key, i: '2', j: '1', multi: 'false' })
    assert.ok(!/<button [^>]*disabled[^>]*data-action="submit-answer"/.test(html()))
    await click('submit-answer', { key })
    const last = calls.at(-1)
    assert.ok(last?.kind === 'decide' && last.note === '')
    if (last?.kind === 'decide')
      assert.equal(JSON.stringify(last.choices), complete ? '[[0],[0],[1]]' : '[[0],[0],[]]')
  }
})

test('双语切换、两视图拍板、选项与输入、静态标题无折叠箭头', async () => {
  const { click, fire, html, snapshot, calls, unsafe, listeners } = await panel()
  const c: Session = (snapshot.sessions[0] = { ...snapshot.sessions[0], running: false })
  c.needs = {
    key: 'q',
    text: '?',
    items: [
      {
        number: '7',
        title: unsafe,
        eventId: 'e',
        gist: 'Context',
        text: '?',
        decisions: [
          {
            question: 'Which?',
            multi: true,
            replies: ['A', 'B'].map((label) => ({ label, detail: unsafe, recommended: true }))
          }
        ]
      }
    ]
  }
  await click('language')
  assert.equal(snapshot.settings?.language, 'en')
  assert.ok(html('tabs-root').includes('ACTIVE'))
  assert.match(html(), /is-intervention-block/)
  assert.match(html(), /已准备方案 A\/B 与 metrics[\s\S]*ui-decision-addon[\s\S]*Which\?/)
  assert.ok(!/ui-decision-body|>DECIDE<|>WATCH<|>READ<|>Ask</.test(html()))
  assert.match(html(), /title="Ignore"/)
  assert.ok(!html().includes('data-action="watch"'))
  const session = JSON.stringify([c.botName, c.chatId])
  const key = JSON.stringify([session, 'e'])
  await click('tray', { key: session })
  assert.ok(html().includes('data-icon="up"'))
  assert.ok(!html().includes('ui-q-idx'))
  for (const badge of ['REC', '推荐']) {
    const options = [...html().matchAll(/<button [^>]*ui-decision-opt[^>]*>.*?<\/button>/g)]
    assert.equal(options.length, 2)
    for (const [option] of options) {
      assert.ok(option.includes('data-icon="star"') && option.includes(`</svg>${badge}</span>`))
      assert.ok(!/ui-truncate/.test(option))
    }
    await click('language')
  }
  await click('choose', { key, i: '0', j: '0', multi: 'true' })
  await click('choose', { key, i: '0', j: '1', multi: 'true' })
  assert.match(html(), /<button [^>]*disabled[^>]*data-action="submit-answer"/)
  await click('submit-answer', { key })
  assert.ok(!calls.some((action) => action.kind === 'decide'))
  const submit = { disabled: true }
  const input = (value: string) => fire('viewportinput', {
    dataset: { answer: key }, value,
    closest: () => ({ querySelector: () => submit })
  })
  await input('OK')
  assert.equal(submit.disabled, false)
  await input('   ')
  assert.equal(submit.disabled, true)
  await click('choose', { key, i: '0', j: '0', multi: 'true' })
  await click('choose', { key, i: '0', j: '1', multi: 'true' })
  await input('OK')
  await click('submit-answer', { key })
  assert.match(html(), /ui-decision-sent/)
  snapshot.sent = [key]
  c.running = true
  listeners.get('hub.changed')!(snapshot)
  assert.ok(!html().includes('ui-decision-sent'))
  assert.ok(!html().includes('is-intervention-block'))
  assert.ok(!html('footer-root').includes('ui-block-count'))
  c.running = false
  snapshot.sent = []
  const last = calls.at(-1)
  assert.ok(
    last?.kind === 'decide' && JSON.stringify(last.choices) === '[[0,1]]' && last.note === 'OK'
  )
  await click('plan', { bot: c.botName, chat: c.chatId })
  await fire('modal-rootsubmit')
  await click('switch-tab',{tab:'active'})
  await click('switch-tab', { tab: 'all' })
  assert.ok(html().includes('SUBMIT') && html().includes('已准备方案 A/B 与 metrics'))
  assert.ok(!/ui-sec-title[^>]*>[^<]*<span[^>]*>[▸▶]/.test(html()))
  await click('open-rules')
  assert.ok(html('modal-root').includes('LANGUAGE'))
  await click('language', { language: 'zh' })
  assert.ok(html('tabs-root').includes('>任务<'))
})

test('未盯盘的活跃会话仅在挑选器可见，底栏空态不堆零值', async () => {
  const { snapshot, click, html } = await panel()
  snapshot.watches = []
  snapshot.sessions = [{ ...sessions[2], lastActivityAt: now, running: true, permissionBlocked: true, needs: sessions[0].needs }]
  await click('language')
  assert.ok(html('footer-root').includes('ALL CLEAR'))
  assert.ok(html().includes('No watched sessions yet'))
  assert.ok(!html().includes('ci-1'))
  await click('picker')
  assert.ok(html('modal-root').includes('ci-1'))
})

test('摘要去掉 Orca 邮件信封、系统前缀和边界符，保留主题正文', () => {
  assert.equal(
    cleanSnippet(
      '<<< [Orca: system] ──── From: structworker_695d (worker_done) ────\nSubject: 已完成\n**验收通过** >>>'
    ),
    '已完成 验收通过'
  )
})

test('两视图操作合入顶行，只读信息无按钮外框', async () => {
  const { fire,click, html, snapshot } = await panel()
  const { botName, chatId } = snapshot.sessions[0]
  await click('plan', { bot: botName, chat: chatId })
  await fire('modal-rootsubmit')
  await click('switch-tab',{tab:'active'})
  for (const tab of ['active', 'all']) {
    await click('switch-tab', { tab })
    const rows = (name: string, root = 'viewport') =>
      Array.from(
        html(root).matchAll(new RegExp('<div class="tui-' + name + '"[^>]*>(.*?)</div>', 'gs')),
        (m) => m[1]
      )
    assert.ok(!/tui-task-meta|tui-task-actions|cycle-priority/.test(html()))
    const actions = rows('task-head')
    assert.ok(html().includes('data-action="toggle-ops"'))
    assert.ok(actions.some((row) => row.includes('data-icon="external"')))
    assert.equal(
      actions.some((row) => row.includes('data-action="toggle-done"')),
      tab === 'all'
    )
    assert.ok(
      !/border|background/.test(source('styles/primitives.css').split('.ui-tag {')[1].split('}')[0])
    )
    doesNotMatch(html(), /tui-filter-bar/)
    const filters = rows('filter-bar', 'subbar-root')
    assert.ok(filters.length)
    for (const row of filters) {
      assert.ok(row.includes('ui-btn--sm') && !row.includes('ui-btn--md'))
    }
  }
})

test('会话选择器与卡片同步普通、盯盘、任务和退回状态', async () => {
  const { fire,click, html, snapshot } = await panel()
  const c = snapshot.sessions[0]
  snapshot.sessions = [c]
  const binding = { bot: c.botName, chat: c.chatId }
  await click('language')
  await click('dismiss', binding)
  await click('picker')
  assert.ok(html('modal-root').includes('data-action="watch"'))
  await click('watch', binding)
  assert.ok(html().includes('class="ui-dot-btn"'))
  await click('read-session', binding)
  assert.ok(!html().includes('data-action="read-session"'))
  await click('picker')
  assert.ok(!html('modal-root').includes('data-action="watch"'))
  assert.ok(html('modal-root').includes('>WATCH<'))
  await click('plan', binding)
  await fire('modal-rootsubmit')
  await click('switch-tab',{tab:'active'})
  const id = snapshot.tasks[0].id
  await click('toggle-ops', { id })
  for (const label of ['TO WATCH', 'DELETE']) assert.ok(html().includes('>' + label + '<'))
  await click('picker')
  assert.ok(html('modal-root').includes('P1 · TASK'))
  assert.ok(!html('modal-root').includes('data-action="plan"'))
  await click('close-modal')
  await click('to-watch', { id })
  assert.equal(snapshot.tasks.length, 0)
  assert.ok(html().includes('title="Ignore"') && !html().includes('>WATCH<'))
})

test('手动任务标题为静态文本，完成框可操作', async () => {
  const { click, fire, html } = await panel()
  await click('open-new')
  await fire('modal-rootinput', { name: 'title', value: '手动任务' })
  await fire('modal-rootsubmit')
  assert.match(html(), /<span class="tui-title ui-truncate">手动任务<\/span>/)
  assert.ok(!/data-icon="external"|data-action="open-task"/.test(html()))
  assert.match(html(), /data-action="toggle-done"/)
})

test('旧版显式置顶优先于待拍板，取消后移出', async () => {
  const { click, html, snapshot } = await panel()
  const chat = { ...sessions[2], running: false, needs: undefined, lastActivityAt: now }
  snapshot.sessions = [sessions[0], chat]
  snapshot.watches = [sessions[0], { ...chat, pinned: true, auto: true }]
  const data = { bot: chat.botName, chat: chat.chatId }
  await click('refresh')
  snapshot.now += 13 * 3600000
  assert.equal(activeRows(snapshot)[0].c.chatId, chat.chatId)
  assert.match(
    html(),
    /tui-controls[\s\S]*toggle-pin[\s\S]*aria-pressed="true"[\s\S]*dismiss[\s\S]*data-action="plan"/
  )
  await click('toggle-pin', data)
  assert.equal(activeRows(snapshot).length, 1)
  assert.equal(activeRows(snapshot)[0].c.chatId, sessions[0].chatId)
})

test('会话操作等宽纵排，决策选项随文字换行增高', async () => {
  const { html } = await panel()
  const stack = html().match(/<div class="tui-controls">(.*?)<\/div>/)?.[1] || ''
  const buttons = [...stack.matchAll(/<button .*?<\/button>/g)].map(([button]) => button)
  assert.equal(buttons.length, 3)
  for (const [i, action] of ['toggle-pin', 'dismiss', 'plan'].entries()) {
    assert.ok(buttons[i].includes(`data-action="${action}"`))
    assert.match(buttons[i], /<svg [^>]*viewBox="0 0 16 16"[^>]*stroke="currentColor"/)
    assert.ok(!/ui-btn--subtle|\sstyle\s*=/.test(buttons[i]))
  }
  const css = source('panel.css')
  assert.match(css, /\.is-session \.tui-controls \{[^}]*flex-direction: column/)
  const option = css.match(/\.ui-decision-opt \{([^}]*)\}/)?.[1] || ''
  for (const rule of [
    'width: 100%',
    'height: auto',
    'min-height: var(--h-ctrl-md)',
    'white-space: normal',
    'line-height: 1.4',
    'align-items: flex-start'
  ])
    assert.ok(option.includes(rule))
})

test('中英顶栏与规则统一使用 SVG，分级名称和说明一一对应', async () => {
  const { html, click } = await panel()
  for (const [language, names, notes] of [
    [
      'en',
      ['紧急主线', '今日重点', '常规跟进', '低优后台'],
      [
        '拍板催办与排期风险',
        '待拍板与排期风险',
        '节点进度风险',
        '后台节点风险'
      ]
    ],
    [
      'zh',
      ['Critical', 'Focus', 'Routine', 'Backlog'],
      [
        'Decision escalation & risk',
        'Decisions & risk',
        'Checkpoint risk',
        'Background risk'
      ]
    ]
  ] as const) {
    await click('open-rules')
    assert.match(html('modal-root'), /data-language="en"[^]*?>EN<[^]*?data-language="zh"[^]*?>CN</)
    const rows = html('modal-root').split('class="tui-rule-row"').slice(1)
    assert.equal(rows.length, 4)
    rows.forEach((row, i) => {
      assert.ok(row.includes(`>P${i}<`))
      assert.ok(row.includes(`<strong>${names[i]}</strong><small>${notes[i]}</small>`))
    })
    assert.deepEqual(
      [...html('header-root').matchAll(/data-icon="([^"]+)"/g)].map((m) => m[1]),
      ['brand', 'square', language, 'settings', 'refresh']
    )
    for (const id of ['header-root', 'viewport', 'footer-root', 'modal-root']) {
      assert.ok(!/[■□⚙↻×▾▴↗★●]|\sstyle\s*=/.test(html(id)))
      for (const [svg] of html(id).matchAll(/<svg[^>]*>/g)) assert.match(svg, /viewBox="0 0 16 16"/)
    }
    await click('close-modal')
    await click('language')
  }
})

test('未读按钮双向切换消息字重、页脚及运行与闲置状态', async () => {
  for (const c of sessions.slice(0, 2)) {
    const { click, html, snapshot } = await panel()
    snapshot.sessions = [c]
    const data = { bot: c.botName, chat: c.chatId }
    await click('language')
    assert.match(html(), /data-action="toggle-unread"/)
    assert.match(html(), />UNREAD</)
    assert.match(html(), /tui-summary-text is-unread/)
    assert.match(html('footer-root'), /Unread 1/)
    await click('toggle-unread', data)
    assert.ok(html().includes('data-status="' + (c.running ? 'running' : 'ring') + '"'))
    assert.ok(!html().includes('is-unread'))
    assert.ok(!html('footer-root').includes('Unread'))
    await click('language')
    await click('toggle-unread', data)
    assert.match(html(), />未读</)
    assert.match(html(), /tui-summary-text is-unread/)
    assert.match(html('footer-root'), /未读 1/)
  }
})

test('Reply and Note restore multiline drafts and selections on hub.changed and reset after Enter', async () => {
  for (const field of ['reply', 'answer']) {
    const { snapshot, click, fire, calls, listeners, html, document } = await panel()
    const c = snapshot.sessions[0] = {
      ...snapshot.sessions[0],
      needs: {
        key: 'q', text: '?',
        items: [{ eventId: 'event', number: '1', title: '?', text: '?', gist: '', decisions: [] }]
      }
    }
    const session = JSON.stringify([c.botName, c.chatId])
    const key = field === 'reply' ? session : JSON.stringify([session, 'event'])
    await click(field === 'reply' ? 'toggle-reply' : 'tray', { key: session })
    const value = '\nfirst\nsecond\n'
    const submit = { dataset: { action: 'submit-answer', key }, disabled: false }
    const target = {
      dataset: { [field]: key }, value,
      matches: () => true,
      parentElement: { dataset: { replicatedValue: '' } },
      closest: () => ({ querySelector: () => submit }),
      selectionStart: 2, selectionEnd: 6, selectionDirection: 'backward', scrollTop: 12
    }
    await fire('viewportinput', target)
    assert.equal(target.parentElement.dataset.replicatedValue, value)
    let focused = false
    let selection: unknown[] = []
    const restored = {
      dataset: target.dataset, scrollTop: 0,
      focus() { focused = true },
      setSelectionRange(...args: unknown[]) { selection = args }
    }
    Object.assign(document, { activeElement: target })
    Object.assign(document.getElementById('viewport')!, {
      querySelectorAll: (selector: string) => selector === '[data-' + field + ']' ? [restored] : []
    })
    listeners.get('hub.changed')!(snapshot)
    assert.ok(focused)
    assert.deepEqual(selection, [2, 6, 'backward'])
    assert.equal(restored.scrollTop, 12)
    assert.ok(html().includes('data-replicated-value="' + value + '"'))
    assert.ok(html().includes('<textarea rows="1" data-' + field))
    assert.ok(html().includes('>\n' + value + '</textarea>'))
    let prevented = false
    const enter = (shiftKey: boolean) => listeners.get('viewportkeydown')!({
      target, key: 'Enter', shiftKey, preventDefault() { prevented = true }, stopPropagation() {}
    })
    enter(true)
    assert.ok(!prevented && !calls.length)
    enter(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.ok(prevented)
    assert.equal(calls.length, 1)
    const action = calls[0]
    assert.equal(action.kind === 'reply-session' ? action.text : action.kind === 'decide' && action.note, value)
    assert.ok(html().includes('data-replicated-value=""'))
    assert.match(html(), /<textarea [^>]*><\/textarea>/)
  }
})

test('固定两行预览、全文抽屉、中文选词保护和回复防重', async () => {
  const { snapshot, click, fire, calls, listeners, html, reads, replyFocus } = await panel()
  const c = snapshot.sessions[0]
  const key = JSON.stringify([c.botName, c.chatId])
  assert.match(
    source('panel.css'),
    /\.ui-preview .tui-summary-text[^}]*-webkit-line-clamp: 2;[^}]*height: var\(--preview-height\)/
  )
  assert.match(source('styles/tokens.css'), /--preview-height: 31px/)
  assert.match(
    source('panel.css'),
    /\.ui-decision-head, .ui-auth-addon, .ui-decision-sent [^}]*var\(--fs-addon\)/
  )
  assert.match(source('styles/tokens.css'), /--fs-addon: 10.5px/)
  assert.equal(cleanSnippet('[Task Hub decision item#23] OK'), 'OK')
  assert.equal(cleanSnippet('[Task Hub 拍板 item#23] 好'), '好')
  assert.match(html(), /data-action="full-message"[^>]*aria-expanded="false"/)
  assert.match(html(), /data-action="toggle-reply"[^>]*aria-expanded="false"/)
  await click('toggle-reply', { key })
  assert.equal(reads(), 0)
  assert.equal(replyFocus(), 1)
  assert.match(html(), /data-reply=/)
  doesNotMatch(html(), /ui-transcript/)
  await click('toggle-reply', { key })
  await click('full-message', { key })
  assert.equal(reads(), 1)
  doesNotMatch(html(), /data-reply=/)
  await click('toggle-reply', { key })
  assert.equal(reads(), 1)
  assert.match(html(), /data-action="full-message"[^>]*aria-expanded="true"/)
  assert.match(html(), /data-action="toggle-reply"[^>]*aria-expanded="true"/)
  assert.match(html(), /ui-transcript[\s\S]*data-reply=/)
  assert.match(html(), /ui-reply-drawer[\s\S]*完整原文&lt;code&gt;/)
  const target = { dataset: { reply: key }, value: '  你好  ' }
  await fire('viewportinput', target)
  const enter = (extra = {}) =>
    listeners.get('viewportkeydown')!({ target, key: 'Enter', preventDefault() {}, ...extra })
  enter({ isComposing: true })
  enter({ keyCode: 229 })
  enter({ repeat: true })
  enter({ shiftKey: true })
  assert.equal(calls.length, 0)
  enter()
  await click('reply-session', { key })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].kind === 'reply-session' && calls[0].text === '你好')
  await click('full-message', { key })
  assert.match(html(), /data-reply=[^>]*><\/textarea>/)
  doesNotMatch(html(), /ui-transcript/)
  await click('toggle-reply', { key })
  assert.ok(!html().includes('ui-reply-drawer'))
})

test('待授权进入待处理、显示工具与底栏、点击跳转', async () => {
  const { snapshot, click, calls, html, listeners } = await panel()
  const c = {
    ...snapshot.sessions[0],
    permissionBlocked: true,
    toolName: 'Shell',
    lastActivityAt: 1,
    running: false,
    needs: undefined,
    replySignature: ''
  }
  snapshot.sessions = [c]
  listeners.get('hub.changed')!(snapshot)
  await click('filter', { filter: 'pending' })
  assert.match(
    html(),
    /data-status="diamond"[\s\S]*ui-auth-addon" data-action="open-session"[\s\S]*Shell/
  )
  assert.match(html('footer-root'), /授权 1/)
  await click('open-session', { bot: c.botName, chat: c.chatId })
  assert.equal(calls.at(-1)?.kind, 'open-session')
})

test('两视图仅点亮聚焦未读、排期风险与未解除的阻塞，阻塞优先', async () => {
  const { html, snapshot, listeners, click } = await panel()
  const c = { ...sessions[1] }
  snapshot.sessions = [c]
  const binding = { botName: c.botName, chatId: c.chatId }
  const render = (level: string) => {
    listeners.get('hub.changed')!(snapshot)
    assert.deepEqual(html().match(/is-intervention-\w+/g) || [], level ? ['is-intervention-' + level] : [])
    assert.ok(!html().includes('rail-live'))
  }
  render('')
  assert.match(html(), /data-status="dot"[\s\S]*tui-summary-text is-unread/)
  apply(snapshot, { kind: 'toggle-pin', binding }, [c], now)
  render('focus')
  c.permissionBlocked = true
  render('block')
  assert.match(html('footer-root'), /ui-block-count[\s\S]*授权 1/)
  delete c.permissionBlocked
  render('focus')
  apply(snapshot, { kind: 'read-session', binding }, [c], now)
  render('')
  assert.match(html(), /data-status="running"/)
  for (const markup of [html(), html('footer-root')]) {
    const icons = [...markup.matchAll(/<svg class="ui-glyph" data-icon="running" viewBox="0 0 16 16"[^>]*>(.*?)<\/svg>/g)]
    assert.equal(icons.length, 1)
    doesNotMatch(icons[0][0], /style=|is-blinking/)
    const dots = [...icons[0][1].matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="1\.25" fill="currentColor" stroke="none"\/>/g)]
    assert.equal(dots.length, 8)
    dots.forEach(([, x, y], i) => {
      const angle = i * Math.PI / 4
      assert.ok(Math.abs(Number(x) - 8 + 4.6 * Math.sin(angle)) < 0.001)
      assert.ok(Math.abs(Number(y) - 8 + 4.6 * Math.cos(angle)) < 0.001)
    })
  }
  assert.ok(!html('footer-root').includes('ui-block-count'))
  const task: Task = { id: 'due', title: 'due', order: 1, source: 'bot-session', binding,
    bucket: 'today', priority: 'P2' }
  snapshot.tasks = [task]
  for (const tab of ['active', 'all']) {
    await click('switch-tab', { tab })
    for (const priority of ['P0', 'P1', 'P2', 'P3'] as const) {
      task.priority = priority
      render(priority === 'P0' || priority === 'P1' ? 'focus' : '')
    }
    task.targetAt = now
    render('')
    task.risk='overdue'
    render('focus')
    assert.match(html(), /ui-tag--due/)
    task.done = true
    if (tab === 'all') render('')
    task.done = false
    delete task.targetAt
    delete task.risk
    render('')
  }
})

test('控件与顶栏保持单色，彩色令牌限于介入卡片和阻塞计数', async () => {
  const { html } = await panel()
  assert.ok(!/tui-pulse|is-intervention|toggle-live/.test(html('header-root') + html('tabs-root')))
  assert.ok(!/--tone-/.test(source('styles/primitives.css')))
  const css = source('panel.css')
  assert.match(css, /\.tui-tab\[aria-selected="true"\] \{\s*border-top-color: var\(--ink-primary\)/)
  for (const rule of css.matchAll(/([^{}]+)\{[^{}]*var\(--tone-[^{}]+\}/g)) {
    for (const selector of rule[1].split(',')) {
      assert.match(selector, /is-intervention-|ui-block-count|ui-decision-head|ui-auth-addon/)
    }
  }
  assert.ok(!/--tone-live/.test(source('styles/presets.css')))
})

test('运行点阵仅在圆点上做顺时针追逐，八个相位覆盖一个周期', () => {
  const css = source('panel.css')
  assert.ok(css.includes('.ui-glyph[data-icon="running"] > circle { animation: tui-run-orbit 0.88s linear infinite; }'))
  const phases = [...css.matchAll(/circle:nth-child\((\d)\) \{ animation-delay: (-?[\d.]+)s;/g)]
  assert.equal(phases.length, 8)
  phases.forEach(([, index, delay], i) => {
    assert.equal(Number(index), i + 1)
    assert.ok(Math.abs(Number(delay) + i * 0.11) < 0.001)
  })
  assert.match(css, /@keyframes tui-run-orbit\s*\{\s*0% \{ opacity: 1; \}\s*35% \{ opacity: 0\.45; \}\s*70%, 100% \{ opacity: 0\.14; \}/)
  doesNotMatch(css, /tui-run-blink|is-blinking|gradient|box-shadow|text-shadow/i)
})

test('运行槽显示当前会话的 worker 数量，底栏保留会话数，无 worker 不加括号', async () => {
  const { snapshot, click, html, listeners } = await panel()
  const c = { ...sessions[1], workerCount: 2 }
  snapshot.sessions = [c]
  await click('toggle-unread', { bot: c.botName, chat: c.chatId })
  assert.match(html(), /<\/svg>运行\(2\)<\/button>/)
  assert.match(html('footer-root'), /运行 1/)
  c.workerCount = 1
  await click('language')
  assert.match(html(), /<\/svg>RUN\(1\)<\/button>/)
  c.workerCount = 0
  listeners.get('hub.changed')!(snapshot)
  assert.match(html(), /<\/svg>RUN<\/button>/)
  await click('language')
  assert.match(html(), /<\/svg>运行<\/button>/)
  assert.match(source('styles/tokens.css'), /--status-width: 8\.5ch;/)
  assert.match(source('styles/primitives.css'), /\.ui-dot-btn \{[^}]*white-space: nowrap;/)
  assert.ok(source('panel.css').includes('grid-template-columns: var(--status-width) minmax(0, 1fr) var(--w-action-col)'))
})

test('Decision restores the clicked option and submits once from option or note outside IME', async () => {
  for (const option of [true, false]) {
    const { click, listeners, snapshot, calls, focusedOptions, fire } = await panel()
    const c = (snapshot.sessions[0] = {
      ...snapshot.sessions[0],
      needs: {
        key: 'q',
        text: '?',
        items: [
          {
            number: '1',
            title: '?',
            eventId: 'event',
            gist: '',
            text: '?',
            decisions: [
              {
                question: '?',
                multi: false,
                replies: ['A', 'B'].map((label) => ({ label, detail: '', recommended: false }))
              }
            ]
          }
        ]
      }
    })
    const session = JSON.stringify([c.botName, c.chatId])
    const key = JSON.stringify([session, 'event'])
    await click('tray', { key: session })
    await click('choose', { key, i: '0', j: '1', multi: 'false' })
    assert.equal(focusedOptions.at(-1), JSON.stringify([key, '0', '1']))
    const submit = { dataset: { action: 'submit-answer', key }, disabled: false }
    const target = {
      dataset: option ? { action: 'choose', key } : { answer: key },
      closest: () => ({ querySelector: () => submit }),
      value: 'Note\n第二行\n'
    }
    if (!option) await fire('viewportinput', target)
    let prevented = false,
      stopped = false
    const enter = (extra = {}) =>
      listeners.get('viewportkeydown')!({
        target,
        key: 'Enter',
        preventDefault() {
          prevented = true
        },
        stopPropagation() {
          stopped = true
        },
        ...extra
      })
    for (const flags of [
      { keyCode: 229 },
      { isComposing: true },
      { shiftKey: true },
      { repeat: true },
      { altKey: true },
      { key: ' ' }
    ])
      enter(flags)
    assert.ok(!calls.some((a) => a.kind === 'decide'))
    prevented = false
    enter()
    assert.ok(prevented && stopped)
    assert.equal(calls.filter((a) => a.kind === 'decide').length, 1)
    const sent = calls.at(-1)
    assert.ok(
      sent?.kind === 'decide' && sent.choices[0][0] === 1 && sent.note === (option ? '' : 'Note\n第二行\n')
    )
  }
})

test('Other replaces REC, survives fixed selection and Skip, and submits mixed answers outside IME', async () => {
  const { click, fire, html, snapshot, calls, listeners } = await panel()
  const c = snapshot.sessions[0]
  const decisions = ['Q1', 'Q2'].map((question) => ({
    question, multi: false,
    replies: ['A', 'Other...'].map((label) => ({ label, detail: '', recommended: label === 'A' }))
  }))
  c.needs = { key: 'q', text: '?', items: [
    { number: '1', title: '?', text: '?', gist: '', eventId: 'e', decisions }
  ] }
  const session = JSON.stringify([c.botName, c.chatId])
  const key = JSON.stringify([session, 'e'])
  await click('tray', { key: session })
  assert.equal(html().match(/ui-decision-other-input/g)?.length, 2)
  assert.equal(html().match(/data-action="choose"/g)?.length, 2)
  const fixed = (i: string) => click('choose', { key, i, j: '0', multi: 'false' })
  await fixed('1')
  const submit = { dataset: { action: 'submit-answer', key }, disabled: false }
  const toggle = { setAttribute() {}, innerHTML: '' }
  const row = {
    dataset: { multi: 'false' }, parentElement: { querySelectorAll: () => [] },
    classList: { toggle() {} }, querySelector: () => toggle
  }
  const target = {
    dataset: { answer: key, i: '0' }, value: ' 自定义 ',
    closest: (selector: string) => selector === '.ui-other' ? row : { querySelector: () => submit }
  }
  const before = html()
  await fire('viewportinput', target)
  assert.equal(html(), before)
  assert.match(toggle.innerHTML, /data-icon="dot"/)
  await fixed('0')
  assert.match(html(), /value=" 自定义 "/)
  await fixed('0')
  assert.match(html(), /<button [^>]*disabled[^>]*data-action="submit-answer"/)
  await fire('viewportinput', target)
  target.value = ' '
  await fire('viewportinput', target)
  assert.equal(submit.disabled, true)
  target.value = ' 自定义 '
  await fire('viewportinput', target)
  assert.equal(submit.disabled, false)
  await fixed('1')
  const enter = (flags = {}) => listeners.get('viewportkeydown')!({
    key: 'Enter', target, preventDefault() {}, stopPropagation() {}, ...flags
  })
  enter({ isComposing: true })
  enter({ keyCode: 229 })
  assert.ok(!calls.some((a) => a.kind === 'decide'))
  enter()
  const sent = calls.at(-1)
  assert.ok(sent?.kind === 'decide')
  assert.equal(JSON.stringify(sent.choices), '[[],[0]]')
  assert.equal(JSON.stringify(sent.other), '["自定义",""]')
  assert.equal(sent.note, '')
})

test('任务工具栏按开放任务显示，筛选可叠加重置，移动固化智能顺序', async () => {
  const { click, snapshot, html, prefs } = await panel()
  const bar = () => html('subbar-root')
  await click('switch-tab', { tab: 'all' })
  doesNotMatch(bar(), /tui-task-tools/)
  assert.equal((bar() + html()).match(/data-action="open-new"/g)?.length, 1)
  assert.ok(html().includes('暂无任务。可点右上角「+ 新建任务」，或在「01 活跃会话」卡片右侧点「任务」转入。'))
  snapshot.tasks = ['P3', 'P0', 'P1'].map((p, i) => ({
    priority: p as Task['priority'], id: p, title: 'test-' + p, order: i + 1,
    bucket: i === 0 ? 'today' : 'later', source: 'manual'
  }))
  await click('set-bucket-filter', { bucket: 'today' })
  await click('toggle-high-priority')
  assert.match(bar(), /tui-task-tools/)
  assert.match(html(), /reset-task-filters/)
  assert.match(html('footer-root'), /0\/3/)
  await click('reset-task-filters')
  assert.match(html(), /test-P3/)
  assert.match(html(), /test-P0/)
  snapshot.tasks[0].bucket = 'later'
  await click('set-sort', { mode: 'manual' })
  assert.match(html(), /test-P3[^]*test-P0/)
  await click('set-sort', { mode: 'smart' })
  assert.match(html(), /test-P0[^]*test-P1[^]*test-P3/)
  await click('move-task', { id: 'P1', dir: '-1' })
  assert.equal(snapshot.settings?.taskSort, 'manual')
  assert.equal(prefs.has('orca-task-hub.sort'), false)
  assert.match(html(), /test-P1[^]*test-P0[^]*test-P3/)
})

test('智能排序实时响应拍板、授权与排期风险，再按优先级、目标及活跃度排序', () => {
  const chats = [
    sessions[0],
    { ...sessions[1], permissionBlocked: true },
    { ...sessions[2], needs: undefined, lastActivityAt: now }
  ]
  const tasks = ['P0', 'P0', 'P0', 'P3', 'P2', 'P1'].map((priority, i) => ({
    id: String(i), order: i, priority, bucket: 'today',
    binding: [undefined, chats[2], undefined, chats[0], chats[1]][i],
    targetAt: i === 2 ? now + 10 : undefined,
    reminderAt: i === 5 ? now : undefined
  }))
  const order = (time: number, sortMode = 'smart') =>
    groupTasks(tasks, 'bucket', { sortMode }, chats, time).active.map((t: Task) => t.id).join('')
  assert.equal(order(now - 1), '432105')
  assert.equal(order(now), '432105')
  Object.assign(tasks[5],{risk:'lag'})
  assert.equal(order(now), '543210')
  assert.equal(order(now, 'manual'), '012345')
})

test('抽屉禁用边界移动，连续下移按第一次交换后的顺序执行', async () => {
  const { snapshot, html, click, calls } = await panel()
  snapshot.tasks = ['a', 'b', 'c'].map((id, i) => ({
    id, title: 'task-' + id, order: i + 1, source: 'manual', bucket: 'today', priority: i ? 'P2' : 'P0'
  }))
  await click('switch-tab', { tab: 'all' })
  await click('toggle-ops', { id: 'a' })
  const disabled = () => Array.from(html().matchAll(/<button[^>]*data-action="move-task"[^>]*>/g),
    ([tag]) => tag.includes('disabled'))
  assert.deepEqual(disabled(), [true, false])
  await click('move-task', { id: 'a', dir: '-1' })
  await click('toggle-high-priority')
  assert.deepEqual(disabled(), [true, true])
  await click('move-task', { id: 'a', dir: '1' })
  assert.equal(calls.filter(a => a.kind === 'move').length, 0)
  await click('reset-task-filters')
  const down = () => click('move-task', { id: 'a', dir: '1' })
  await Promise.all([down(), down()])
  // The delegated DOM listener does not return the asynchronous queue.
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(disabled(), [false, true])
  assert.deepEqual(snapshot.tasks.map(t => t.order), [3, 1, 2])
  assert.equal(snapshot.settings?.taskSort, 'manual')
})

test('面板重建不依赖本地缓存，按后端视图偏好恢复分组和排序', async () => {
  const first = await panel()
  await first.click('set-sort', { mode: 'manual' })
  await first.click('set-group', { mode: 'priority' })
  const restored = await panel('checkout', first.snapshot.settings)
  restored.snapshot.tasks = [{
    id: 'one', title: 'one', order: 1, source: 'manual', bucket: 'today', priority: 'P1'
  }]
  await restored.click('switch-tab', { tab: 'all' })
  const bar = restored.html('subbar-root')
  assert.match(bar, /data-mode="manual" aria-pressed="true"/)
  assert.match(bar, /data-mode="priority" aria-pressed="true"/)
})

test('soft 暗色辅助文字在最亮的凹面背景上达到 4.5:1', () => {
  const css = source('styles/presets.css').split('[data-preset="soft"][data-theme="dark"]')[1]
  const luminance = (role: string) => {
    const hex = css.match(new RegExp('--' + role + ': #([0-9a-f]{6})'))![1]
    const rgb = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    return rgb.reduce((sum, v, i) => sum + [0.2126, 0.7152, 0.0722][i] *
      (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4), 0)
  }
  for (const ink of ['ink-muted', 'ink-secondary'])
    assert.ok((luminance(ink) + 0.05) / (luminance('surface-recessed') + 0.05) >= 4.5)
})

test('智能下移只交换今日相邻项，切入手动时保留稍后组所见顺序和隐藏项原序', async () => {
  const { snapshot, click, html } = await panel()
  snapshot.tasks = ['a', 'b', 'c', 'd', 'hidden'].map((id, i) => ({
    id, title: 'task-' + id, source: 'manual', order: [10, 20, 30, 40, 35][i],
    bucket: i < 2 ? 'today' : 'later',
    priority: i === 4 ? 'P3' : i % 2 ? 'P0' : 'P1'
  }))
  await click('switch-tab', { tab: 'all' })
  await click('toggle-high-priority')
  await click('toggle-ops', { id: 'b' })
  assert.match(html(), /task-b[^]*task-a[^]*task-d[^]*task-c/)
  await click('move-task', { id: 'b', dir: '1' })
  assert.equal(snapshot.settings?.taskSort, 'manual')
  assert.match(html(), /task-a[^]*task-b[^]*task-d[^]*task-c/)
  assert.deepEqual(snapshot.tasks.map(t => t.order), [10, 20, 40, 30, 35])
})

test('中英文会话操作、筛选、任务页和空状态统一使用任务名称', async () => {
  for (const language of ['en', 'zh'] as const) {
    const { fire,click, html, snapshot } = await panel('checkout', { language })
    const en = language === 'en'
    const c = snapshot.sessions[0]
    const binding = { bot: c.botName, chat: c.chatId }
    assert.ok(html('tabs-root').includes(en ? '>TASKS<' : '>任务<'))
    assert.ok(html('subbar-root').includes(en ? '>Task<' : '>任务<'))
    const promote = html().match(/<button [^>]*data-action="plan"[^>]*>.*?<\/button>/)?.[0] ?? ''
    assert.ok(promote.includes(en ? '>TASK<' : '>任务<'))
    assert.ok(promote.includes(en ? 'title="Promote to task"' : 'title="转为任务"'))
    assert.match(promote, /data-icon="plan"/)
    await click('switch-tab', { tab: 'all' })
    assert.ok(html().includes(en
      ? 'No open tasks. Click + NEW TASK above, or click TASK on a session in 01 ACTIVE.'
      : '暂无任务。可点右上角「+ 新建任务」，或在「01 活跃会话」卡片右侧点「任务」转入。'))
    await click('switch-tab', { tab: 'active' })
    await click('plan', binding)
    await fire('modal-rootsubmit')
    await click('switch-tab',{tab:'active'})
    assert.ok(html().includes(en ? 'title="Edit task"' : 'title="编辑任务"'))
    await click('toggle-ops', { id: snapshot.tasks[0].id })
    assert.ok(html().includes(en ? '>Schedule<' : '>排期<'))
    doesNotMatch(html() + html('footer-root') + html('subbar-root'), /计划|\bPLAN\b/)
  }
})

test('Offline cards disable both full messages and replies', async () => {
  const { snapshot, html, listeners } = await panel()
  snapshot.sessions = [{ ...snapshot.sessions[0], envOffline: true }]
  listeners.get('hub.changed')!(snapshot)
  assert.match(html(), /data-action="full-message" disabled/)
  assert.match(html(), /data-action="toggle-reply" disabled/)
})

test('Only explicit watches and open bindings survive activity changes and filters', async () => {
  const { snapshot, click, html } = await panel()
  snapshot.watches = []
  const c = { ...sessions[0], running: true, permissionBlocked: true, hostUnread: true }
  snapshot.sessions = [c]
  const binding = { botName: c.botName, chatId: c.chatId }
  const telemetry = computeTelemetry(snapshot)
  assert.deepEqual([telemetry.sessionCount, telemetry.liveRunning, telemetry.liveNeeds], [0, 0, 0])
  assert.deepEqual(activeRows(snapshot), [])
  apply(snapshot, { kind: 'plan', binding }, [c], now)
  assert.equal(activeRows(snapshot).length, 1)
  await click('filter', { filter: 'watch' })
  assert.ok(html().includes('暂无匹配会话'))
  snapshot.tasks[0].done = true
  assert.deepEqual(activeRows(snapshot), [])
  snapshot.tasks[0].done = false
  apply(snapshot, { kind: 'dismiss', binding }, [c], now)
  c.lastActivityAt++
  c.lastSaid = c.replySignature = 'new reply'
  apply(snapshot, { kind: 'toggle-pin', binding }, [c], now)
  assert.equal(snapshot.tasks.length, 1)
  assert.equal(snapshot.tasks[0].binding, undefined)
  assert.deepEqual(activeRows(snapshot), [])
})

test('Dismiss clears the draft and the same event with more questions renders a fresh form', async () => {
  const { snapshot, click, html, listeners } = await panel()
  const c = (snapshot.sessions[0] = {
    ...snapshot.sessions[0],
    decisionSig: 'v1',
    needs: {
      key: 'q',
      text: 'q',
      items: [
        {
          eventId: 'e',
          number: '1',
          title: 'q',
          text: 'q',
          gist: '',
          decisions: [
            {
              question: 'one',
              multi: false,
              replies: [{ label: 'YES', detail: '', recommended: false }]
            }
          ]
        }
      ]
    }
  })
  const session = JSON.stringify([c.botName, c.chatId])
  await click('tray', { key: session })
  await click('choose', { key: JSON.stringify([session, 'e', 'v1']), i: '0', j: '0' })
  await click('dismiss-decision', { key: session, sig: 'v1' })
  c.decisionSig = 'v2'
  c.needs.items[0].decisions.push({ ...c.needs.items[0].decisions[0], question: 'two' })
  listeners.get('hub.changed')!(snapshot)
  await click('tray', { key: session })
  assert.equal(html().match(/data-action="choose"/g)?.length, 2)
  assert.ok(!html().includes('ui-decision-opt is-active'))
})
test('Compact actions keep identical labels and both guides document negotiated schedules', () => {
  const js = source('panel.js')
  assert.ok(!/Hide reply|Hide message|收起全文|收起回复/.test(js))
  assert.ok(source('panel.css').includes('flex-wrap: nowrap'))
  for (const file of ['../README.md', '../README_CN.md']) {
    const guide = source(file)
    for (const word of [
      '[AUTO]',
      '14:00–22:00',
      'Decision',
      file.includes('CN') ? '问进度' : 'Status?'
    ])
      assert.ok(guide.includes(word))
    assert.ok(!/30 minutes or two hours|2 小时后回看/.test(guide))
  }
})

test('Status on task cards carries the chosen ID while Active requests the entire session', async () => {
  const { snapshot, html, click, calls } = await panel()
  const c = snapshot.sessions[0]
  snapshot.tasks = ['first', 'second'].map((id, order) => ({
    id,
    title: id,
    binding: c,
    order,
    source: 'manual',
    priority: 'P1',
    bucket: 'today'
  }))
  await click('switch-tab', { tab: 'active' })
  assert.ok(!html().includes('data-task="second"'))
  await click('switch-tab', { tab: 'all' })
  assert.ok(html().includes('data-task="second"'))
  await click('status', { key: JSON.stringify([c.botName, c.chatId]), task: 'second' })
  const action = calls.at(-1)
  assert.ok(action?.kind === 'status' && action.taskId === 'second')
})

test('Picker offers paired hosts inline and updates results without replacing the search field', async () => {
  const { click, html, snapshot, listeners, calls, document } = await panel('checkout', { language: 'en' })
  snapshot.localRuntimeId = 'A'
  const host = { id: 'paired', name: 'Studio', runtimeId: 'B', enabled: false, loading: false, scanError: false }
  snapshot.hosts = [host]
  await click('picker')
  assert.ok(html('modal-root').includes('@Studio') && html('modal-root').includes('Local'))
  await click('scan-host', { id: host.id })
  assert.equal(calls.at(-1)?.kind, 'environment')
  assert.equal(snapshot.environments?.paired.enabled, true)
  const query = { value: 'needle' }
  const results = { innerHTML: '', scrollTop: 9 }
  const bar = { innerHTML: '' }
  const nodes = new Map<string, object>([['#query', query], ['#results', results], ['#picker-hosts', bar]])
  Object.assign(document.getElementById('modal-root')!, { querySelector: (key: string) => nodes.get(key) })
  const change = () => listeners.get('hub.changed')!(snapshot)
  host.enabled = host.loading = true
  change()
  assert.ok(bar.innerHTML.includes('Loading'))
  host.loading = false
  host.scanError = true
  change()
  assert.ok(bar.innerHTML.includes('Retry'))
  host.scanError = false
  snapshot.sessions.push({ ...sessions[0], runtimeId: 'B', title: 'needle result' })
  change()
  assert.ok(results.innerHTML.includes('needle result') && results.innerHTML.includes('data-runtime="B"'))
  assert.equal(results.scrollTop, 9)
  assert.equal(query.value, 'needle')
})

test('Machine choices are escaped, hidden on a single device, and shared by task binding and panel sync', async () => {
  const { click, html, snapshot, calls } = await panel('checkout', { language: 'en' })
  snapshot.localRuntimeId = 'A'
  await click('picker')
  assert.ok(!html('modal-root').includes('data-action="scan-host"'))
  await click('close-modal')
  snapshot.hosts = [{ id: 'paired', name: '<Studio>', runtimeId: 'B' }]
  await click('open-new')
  assert.ok(html('modal-root').includes('@&lt;Studio&gt;'))
  await click('scan-host', { id: 'paired' })
  await click('close-modal')
  assert.deepEqual({ ...calls.at(-1) }, { kind: 'environment', id: 'paired', enabled: false })
  snapshot.syncConfig = { mode: 'client', targetEnvId: 'paired' }
  snapshot.syncStatus = 'Setup'
  await click('open-rules')
  const section = html('modal-root')
  assert.ok(section.includes('PANEL SYNC') && section.includes('This Mac') && section.includes('Retry'))
  assert.equal(section.match(/data-action="sync-location"/g)?.length, 3)
  doesNotMatch(section, /Local Sync Hub|Mirror|sessions-mode|<Studio>/)
  await click('sync-retry')
  assert.deepEqual({ ...calls.at(-1) }, { kind: 'mirror', mode: 'client', targetEnvId: 'paired' })
})

test('Source chip mouse presses preserve the composing query while click still switches machines', async () => {
  const { click, document, listeners, calls, snapshot } = await panel()
  snapshot.localRuntimeId = 'A'
  snapshot.hosts = [{ id: 'paired', name: 'Studio', runtimeId: 'B' }]
  await click('picker')
  const query = { id: 'query', value: 'zhong', selectionStart: 5 }
  Object.assign(document, { activeElement: query })
  let prevented = 0
  const press = (chip: boolean) => listeners.get('modal-rootmousedown')!({
    button: 0, target: { closest: () => chip }, preventDefault() { prevented++ }
  })
  press(true)
  press(false)
  await click('scan-host', { id: 'paired' })
  assert.equal(calls.at(-1)?.kind, 'environment')
  assert.equal(prevented, 1)
  assert.equal(query.value, 'zhong')
  Object.assign(document, { activeElement: null })
  press(true)
  assert.equal(prevented, 1)
})
