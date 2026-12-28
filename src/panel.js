import { translatePanel } from './panel-i18n.js'
const english = () => state.snapshot?.settings?.language !== 'zh'
const tr = (text) => translatePanel(text, english())
const localDue = (value) =>
  value.replace(
    /目标|回看|已到期/g,
    (word) => (english() && word === '已到期' ? ' ' : '') + tr(word)
  )
import {
  BUCKETS,
  BUCKET_LABELS,
  BUCKET_SHORT_LABELS,
  PRIORITIES,
  REMINDER_PRESETS,
  RULE_NAMES,
  RULE_NOTES,
  TARGET_PRESETS,
  TIMEOUT_PRESETS,
  bindingKey,
  cleanSnippet,
  computeTelemetry,
  detectReminderPreset,
  detectTargetPreset,
  activeRows,
  formatAge,
  formatClock,
  formatDue,
  formatSyncTime,
  groupTasks,
  cardState,
  lookupSession,
  sessionMessage,
  decisionPrompt,
  validateTaskForm
} from './panel-view.js'

import {
  PRESETS,
  button,
  esc,
  glyph,
  label,
  sectionTitle,
  segment,
  unreadDot,
  tag
} from './panel-ui.js'

const STORAGE_PRESET_KEY = 'orca-task-hub.preset'
const STORAGE_GROUP_KEY = 'orca-task-hub.group'

function readPref(key, fallback) {
  try {
    return window.localStorage.getItem(key) || fallback
  } catch {
    return fallback
  }
}

function writePref(key, value) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Sandboxed frames may disable localStorage; ignore safely.
  }
}

const state = {
  preset: readPref(STORAGE_PRESET_KEY, 'checkout'),
  snapshot: null,
  loading: true,
  syncing: false,
  error: '',
  tab: 'active',
  groupMode: readPref(STORAGE_GROUP_KEY, 'bucket'), // 'bucket' | 'priority'
  bucketFilter: 'all', // 'all' | 'today' | 'active' | 'later'
  priorityFilter: 'all', // 'all' | 'high'
  showDone: false,
  expandedOpsId: '',
  filter: 'all',
  drafts: new Map(),
  receipts: new Map(),
  drawer: null,
  replyKey: '',
  tray: '',
  answers: new Map(),
  sending: new Set(),
  modal: null // null | { kind: 'task', taskId: string | null, draft, customMinutes, customDate, error } | { kind: 'rules', timeout, error }
}

if (!PRESETS.includes(state.preset)) state.preset = 'checkout'
document.documentElement.dataset.preset = state.preset
if (!['bucket', 'priority'].includes(state.groupMode)) state.groupMode = 'bucket'

const els = {
  header: document.getElementById('header-root'),
  banner: document.getElementById('banner-root'),
  tabs: document.getElementById('tabs-root'),
  subbar: document.getElementById('subbar-root'),
  viewport: document.getElementById('viewport'),
  footer: document.getElementById('footer-root'),
  modal: document.getElementById('modal-root')
}

function syncTheme(colorScheme) {
  const html = document.documentElement
  const resolved =
    colorScheme === 'dark' || colorScheme === 'light'
      ? colorScheme
      : html.classList.contains('dark')
        ? 'dark'
        : html.classList.contains('light')
          ? 'light'
          : window.matchMedia?.('(prefers-color-scheme: dark)').matches
            ? 'dark'
            : 'light'
  html.dataset.theme = resolved
}

async function runAction(action, { closeModal = false, isRefresh = false } = {}) {
  state.error = ''
  if (isRefresh) {
    state.syncing = true
    renderHeader()
  }
  try {
    const sending = ['decide', 'reply-session'].includes(action.kind)
    const before = sending && lookupSession(state.snapshot.sessions, action.binding)
    const baseline = before && progressKey(before)
    const next = await window.orca.plugin.request('hub.act', action)
    if (before) {
      const key = bindingKey(before)
      if (!action.eventId) state.drafts.delete(key)
      const receipt = { baseline, eventId: action.eventId }
      state.receipts.set(key, receipt)
      setTimeout(() => {
        if (state.receipts.get(key) !== receipt) return
        state.receipts.delete(key)
        renderViewport()
      }, 2200)
    }
    state.snapshot = next
    state.loading = false
    if (closeModal) state.modal = null
    if (action.kind === 'create') {
      state.tab = 'all'
      state.bucketFilter = state.priorityFilter = 'all'
    }
    renderAll({ preserveModal: !closeModal })
  } catch (err) {
    const msg =
      !english() && err?.message
        ? `操作失败：${err.message}`
        : tr('操作失败，请检查输入或刷新后重试')
    if (state.modal) {
      state.modal.error = msg
      renderModal()
    } else {
      state.error = msg
      renderBanner()
    }
  } finally {
    if (isRefresh) {
      state.syncing = false
      renderHeader()
    }
  }
}

function openTaskModal(taskId = null) {
  const s = state.snapshot
  if (!s) return
  const task = taskId ? s.tasks.find((t) => t.id === taskId) : null
  state.modal = {
    kind: 'task',
    taskId: task?.id ?? null,
    draft: task
      ? {
          title: task.alias || task.title,
          notes: task.notes ?? '',
          priority: task.priority,
          bucket: task.bucket,
          binding: task.binding ?? null,
          reminderAt: task.reminderAt ?? null,
          targetAt: task.targetAt ?? null
        }
      : {
          title: '',
          notes: '',
          priority: 'P1',
          bucket: 'today',
          binding: null,
          reminderAt: null,
          targetAt: null
        },
    customMinutes: '',
    customDate: '',
    error: ''
  }
  renderModal()
  els.modal.querySelector('input[name="title"]')?.focus({ preventScroll: true })
}

function openRulesModal() {
  const s = state.snapshot
  if (!s) return
  state.modal = {
    kind: 'rules',
    timeout: String(s.rules.P0.timeoutMinutes ?? 30),
    error: ''
  }
  renderModal()
}

function closeModal() {
  if (!state.modal) return
  state.modal = null
  renderModal()
}

const priorityOptions = PRIORITIES.map((p) => [p, p])
const bucketOptions = (names) => BUCKETS.map((b) => [b, tr(names[b])])

function timeSegment(reminder, selected, id) {
  const modal = id === undefined
  const options = reminder
    ? REMINDER_PRESETS.map((r) => [r.key, r.label])
    : TARGET_PRESETS.map((h) => [String(h), `${h}:00`])
  const field = reminder ? 'remind' : 'target'
  options.push(['clear', tr('清除'), modal ? `modal-${field}-clear` : `clear-${field}`])
  return segment(
    modal ? `modal-${field}-preset` : `quick-${field}`,
    reminder ? tr('回看提醒') : tr('目标时间'),
    options,
    selected,
    reminder ? 'mins' : 'hour',
    id
  )
}

function renderHeader() {
  const s = state.snapshot
  const follow = s?.follow ?? true
  els.header.innerHTML = `
    <div class="tui-brand">
      ${glyph('brand')}${label('TASK HUB')}
    </div>
    <div class="tui-header-actions">
      ${button('toggle-follow', tr('跟随'), {
        pressed: follow,
        title: tr('跳转侧聊时是否保持 Task Hub 面板跟随打开')
      })}
      ${button('language', '', { icon: english() ? 'zh' : 'en', title: english() ? 'Switch to Chinese' : 'English' })}
      ${button('open-rules', '', { icon: 'settings', title: tr('通知规则配置') })}
      ${button('refresh', '', { icon: 'refresh', title: tr('立即刷新跨 Bot 会话') })}
    </div>`
}

function renderBanner() {
  const degraded = state.snapshot?.degraded ?? []
  const items = []
  if (state.error)
    items.push(`<div class="tui-banner">
    ${glyph('alert')}<span>${esc(state.error)}</span>
    ${button('dismiss-error', '', { icon: 'close', small: true, title: tr('关闭错误提示') })}
  </div>`)
  if (degraded.length)
    items.push(`<div class="tui-banner">
    ${glyph('alert')}<span>${tr('同步受限')} · ${esc(degraded.map(tr).join(' / '))}</span>
  </div>`)
  els.banner.innerHTML = items.join('')
  els.banner.hidden = !items.length
}

function renderTabs() {
  const m = computeTelemetry(state.snapshot)
  const tabs = [
    ['active', tr('活跃会话'), activeRows(state.snapshot).length],
    ['all', tr('计划任务'), m.activeTaskCount]
  ]
  els.tabs.innerHTML = tabs
    .map(([id, name, count], index) => {
      const active = state.tab === id
      return `<button type="button" role="tab" aria-selected="${active}"
      class="ui-btn tui-tab" data-action="switch-tab" data-tab="${esc(id)}">
      ${label('0' + (index + 1), 'tui-tab-idx')}
      ${label(name)}${tag(count)}
    </button>`
    })
    .join('')
}

function cardTitle(text, binding, task) {
  if (!binding) return `<span class="tui-title ui-truncate">${esc(text)}</span>`
  const data = task
    ? `data-id="${esc(task.id)}"`
    : `data-bot="${esc(binding.botName)}" data-chat="${esc(binding.chatId)}"`
  return `<button type="button" class="tui-title" data-action="${task ? 'open-task' : 'open-session'}"
      ${data} title="${esc(text)} — ${esc(tr('点击跳转到侧聊'))}"><span class="tui-bot ui-truncate">${esc(binding.botName)}</span> / ${label(text, 'ui-truncate')}${glyph('external')}</button>`
}

function renderTaskCard(task, snapshot) {
  const c = lookupSession(snapshot.sessions, task.binding)
  return sessionRow(cardState(snapshot, c, task), snapshot)
}

function sessionRow(card, snapshot) {
  const { c, task, fresh, pinned, decisions, focusedUnread, interventionLevel } = card
  const intervention = interventionLevel === 'none' ? '' : ' is-intervention-' + interventionLevel
  const binding = task ? task.binding : c
  const data = task ? { id: task.id } : { bot: c.botName, chat: c.chatId }
  const open = task && state.expandedOpsId === task.id
  const inTasks = state.tab === 'all'
  const check =
    task && inTasks
      ? button('toggle-done', '', {
          small: true,
          icon: task.done ? 'check' : 'box',
          title: tr(task.done ? '恢复' : '完成'),
          data: { ...data, done: !task.done }
        })
      : ''
  const sessionData = binding && { bot: binding.botName, chat: binding.chatId }
  const status =
    !c || task?.done
      ? ''
      : unreadDot(
          'toggle-unread',
          sessionData,
          tr(fresh ? '点击标为已读（同步清除侧边栏未读）' : '点击标为未读（同步点亮侧边栏未读）'),
          c.permissionBlocked
            ? english()
              ? 'AUTH'
              : '待授权'
            : fresh
              ? tr('未读').toUpperCase()
              : c.running
                ? (english() ? 'RUN' : '运行') + (c.workerCount > 0 ? `(${c.workerCount})` : '')
                : tr(formatAge(c.lastActivityAt, snapshot.now)),
          c.permissionBlocked ? 'diamond' : fresh ? 'dot' : c.running ? 'running' : 'ring'
        )
  const actions = inTasks
    ? ''
    : button('toggle-pin', tr('置顶'), {
        small: true,
        symbol: pinned ? 'star' : 'pin',
        variant: pinned ? 'pinned' : '',
        pinned,
        title: tr(pinned ? '取消置顶' : '置顶'),
        data: sessionData
      }) +
      button('dismiss', tr('忽略'), {
        small: true,
        symbol: 'hide',
        data: sessionData,
        title: tr(task ? '移出盯盘并保留独立任务' : '移出盯盘')
      })
  const controls = task
    ? button(
        'toggle-ops',
        inTasks
          ? task.priority + ' · ' + tr(BUCKET_SHORT_LABELS[task.bucket]).toUpperCase()
          : task.priority,
        {
          small: true,
          data,
          expanded: open,
          suffix: open ? 'up' : 'down',
          variant: 'subtle',
          title: tr(open ? '收起操作抽屉' : '展开快捷操作抽屉')
        }
      )
    : button('plan', tr('计划'), { small: true, symbol: 'plan', data })
  const due = ['reminderAt', 'targetAt']
    .filter((field) => task?.[field] != null)
    .map((field) => formatDue(task[field], snapshot.now, field))
    .filter((d) => inTasks || d.overdue)
    .map((d) => tag(localDue(d.text), d.overdue ? 'due' : '', 'clock'))
    .join('')
  const message =
    sessionMessage(c, task?.notes) || (binding && (!c || c.stale) ? tr('会话不可用') : '—')
  const key = c && bindingKey(c)
  const expanded = key && state.drawer?.key === key
  const replying = key && state.replyKey === key
  const preview = `<span class="tui-summary-text${fresh ? ' is-unread' : ''}">${esc(message)}</span>`
  return `<article class="tui-task${intervention}${focusedUnread ? ' is-focused-unread' : ''}${task?.done ? ' is-done' : ''}"${task ? ` data-task-id="${esc(task.id)}"` : ''}>
    <div class="tui-task-main${inTasks ? '' : ' is-session'}">
      <div class="tui-task-head">${check}${inTasks ? status : ''}
        ${cardTitle(task ? task.alias || task.title : c.title, binding, task)}
        ${inTasks ? `<span class="tui-controls">${controls}</span>` : ''}
      </div>
      ${
        inTasks
          ? ''
          : `<div class="tui-controls">${actions}${controls}</div>
        <div class="tui-status">${status}</div>`
      }
      <div class="tui-summary">${
        key
          ? `<div class="ui-preview">${preview}
            <div class="ui-preview-actions">
              <button type="button" class="ui-reply-link" data-action="full-message" data-key="${esc(key)}" aria-expanded="${expanded}">${glyph(expanded ? 'up' : 'down')}${expanded ? (english() ? 'Hide message' : '收起全文') : english() ? 'Full message' : '展开全文'}</button>
              <button type="button" class="ui-reply-link" data-action="toggle-reply" data-key="${esc(key)}" aria-expanded="${replying}">${glyph(replying ? 'up' : 'down')}${replying ? (english() ? 'Hide reply' : '收起回复') : english() ? 'Reply' : '回复'}</button>
            </div></div>`
          : preview
      }
      </div>
      ${due ? `<div class="tui-due">${due}</div>` : ''}
    </div>
    ${
      !task?.done && c?.permissionBlocked
        ? `<button class="ui-auth-addon" data-action="open-session" data-bot="${esc(c.botName)}" data-chat="${esc(c.chatId)}">
      <strong>${glyph('diamond')}${english() ? 'Auth needed' : '待授权'}</strong><span>${c.toolName ? esc(c.toolName) + ' · ' : ''}${english() ? 'Waiting for tool approval (click to open)' : '等待权限确认（点击跳转放行）'}</span>${glyph('external')}</button>`
        : ''
    }
    ${expanded || replying ? replyDrawer(c, key, expanded, replying) : ''}
    ${decisionAddon(c, decisions)}
    ${key && state.receipts.has(key) ? `<div class="ui-sent ui-decision-sent" role="status">${glyph('check')}<strong>${english() ? 'SENT' : '已发送'}</strong> · ${english() ? 'Bot running…' : 'Bot 处理中…'}</div>` : ''}
    ${open ? renderTaskOps(task, snapshot.now) : ''}
  </article>`
}

function renderTaskOps(task, now) {
  const { id, done } = task
  const rows = [
    [
      tr('级别'),
      segment('set-priority', tr('优先级'), priorityOptions, task.priority, 'priority', id)
    ],
    [
      tr('排期'),
      segment(
        'set-bucket',
        tr('排期桶'),
        bucketOptions(BUCKET_SHORT_LABELS),
        task.bucket,
        'bucket',
        id
      )
    ]
  ]
  if (!done)
    rows.push(
      [tr('提醒'), timeSegment(true, detectReminderPreset(task.reminderAt, now), id)],
      [tr('目标'), timeSegment(false, detectTargetPreset(task.targetAt), id)]
    )
  const key = (action, text, icon, data = {}, variant = '') =>
    button(action, text, { icon, data: { id, ...data }, small: true, variant })
  return `
    <div class="tui-ops" role="region" aria-label="${tr('任务快捷操作抽屉')}">
      ${rows.map(([name, control]) => `<div class="tui-ops-row">${label(name)}${control}</div>`).join('')}
      <div class="tui-ops-actions">
        ${done ? '' : key('move-task', tr('上移'), 'raise', { dir: -1 }) + key('move-task', tr('下移'), 'lower', { dir: 1 })}
        ${state.tab === 'all' ? '' : key('toggle-done', done ? tr('恢复') : tr('完成'), done ? 'restore' : 'check', { done: !done })}
        ${key('edit-task', tr('编辑'), 'edit')}
        ${!done && task.binding ? key('to-watch', tr('退回盯盘'), 'back') : ''}
        ${key('delete-task', tr('删除计划'), 'close', {}, 'urgent')}
      </div>
    </div>`
}

function progressKey(c) {
  return JSON.stringify([c.lastActivityAt, c.lastAsked, c.replySignature])
}

async function toggleMessage(key) {
  if (state.drawer?.key === key) {
    state.drawer = null
    return renderViewport()
  }
  const [botName, chatId] = JSON.parse(key)
  return loadTranscript(key, { botName, chatId })
}

async function loadTranscript(key, binding) {
  const drawer = (state.drawer = {
    key,
    signature: lookupSession(state.snapshot.sessions, binding)?.replySignature
  })
  renderViewport()
  try {
    const { messages } = await window.orca.plugin.request('hub.read', binding)
    drawer.text = messages.at(-1)?.text || ''
  } catch {
    drawer.text = ''
  }
  if (state.drawer === drawer) renderViewport()
}

function replyDrawer(c, key, expanded, replying) {
  const text = state.drawer?.text
  const busy = state.sending.has(key)
  return `<div class="ui-reply-drawer">
    ${expanded ? `<div class="ui-transcript" tabindex="0">${esc(text === undefined ? tr('加载中…') : text || (english() ? 'Preview · ' : '摘要 · ') + (c.lastSaid || c.lastAsked || '—'))}</div>` : ''}
    ${replying ? `<div class="tui-answer">${glyph('right')}<textarea rows="1" data-reply="${esc(key)}" ${busy ? 'disabled' : ''} placeholder="${english() ? 'Reply · Enter to send' : '输入回复 · Enter 发送'}">${esc(state.drafts.get(key) || '')}</textarea>
    ${busy ? tag(tr('提交中…')) : button('reply-session', english() ? 'SEND' : '发送', { icon: 'enter', small: true, data: { key } })}</div>` : ''}</div>`
}

async function sendReply(key) {
  const text = state.drafts.get(key)?.trim()
  if (!text || state.sending.has(key)) return
  const [botName, chatId] = JSON.parse(key)
  state.sending.add(key)
  renderViewport()
  try {
    await runAction({ kind: 'reply-session', binding: { botName, chatId }, text })
  } finally {
    state.sending.delete(key)
    renderViewport()
  }
}

function recommendedChoices({ replies, multi }) {
  const indexes = replies.flatMap((reply, i) => reply.recommended ? [i] : [])
  return multi ? indexes : indexes.slice(0, 1)
}

function canSubmitAnswer({ choices, note }) {
  return choices.some((selected) => selected.length > 0) || note.trim().length > 0
}

function decisionAddon(c, pending) {
  if (!pending.length) return ''
  const session = bindingKey(c)
  const keyFor = (item) => JSON.stringify([session, item.eventId])
  const open = state.tray === session
  return `<div class="ui-decision-addon">
    <button type="button" class="ui-decision-head" data-action="tray" data-key="${esc(session)}" aria-expanded="${open}">
      <strong>${glyph('diamond')}${tr('待拍板')}</strong>${label(decisionPrompt(pending[0]), 'ui-truncate')}${glyph(open ? 'up' : 'down')}
    </button>
    ${
      open
        ? pending
            .map((item) => {
              const key = keyFor(item)
              const draft = state.answers.get(key) || {
                choices: item.decisions.map(recommendedChoices),
                note: ''
              }
              state.answers.set(key, draft)
              const questions = item.decisions
                .map((d, i) => {
                  const index = item.decisions.length > 1
                    ? `<span class="ui-q-idx">${String(i + 1).padStart(2, '0')}</span>`
                    : ''
                  const options = d.replies.map((r, j) =>
                    button('choose', r.label, {
                      small: true,
                      radio: !d.multi,
                      detail: r.detail,
                      recommendation: r.recommended ? tr('推荐') : '',
                      pressed: draft.choices[i].includes(j),
                      data: { key, i, j, multi: d.multi }
                    })
                  ).join('')
                  return `<div class="ui-decision-group">
                    <strong>${index}${esc(d.question)}</strong>
                    <div class="ui-decision-opts">${options}</div>
                  </div>`
                })
                .join('')
              const gist =
                item.gist && !item.decisions.some((d) => d.question === item.gist) ? item.gist : ''
              return `<div class="tui-ops ui-decision-body">
        ${gist ? `<small class="ui-decision-gist">${esc(gist)}</small>` : ''}
        ${questions || (item.text !== gist ? esc(item.text || item.title) : '')}
        <div class="tui-answer">
          <div class="ui-input">${glyph('right')}<input data-answer="${esc(key)}"
            value="${esc(draft.note)}" placeholder="${tr(questions ? '可选补充说明…' : '输入回复…')}"></div>
          ${
            state.sending.has(key)
              ? tag(tr('提交中…'))
              : button('submit-answer', tr('确认'), {
                  disabled: !canSubmitAnswer(draft),
                  icon: 'enter',
                  variant: 'urgent',
                  data: { key }
                })
          }
        </div>
      </div>`
            })
            .join('')
        : ''
    }
  </div>`
}

function renderActive(s) {
  const rows = activeRows(s).filter(
    (r) =>
      state.filter === 'all' || (state.filter === 'pending' ? r.pending : r.kind === state.filter)
  )
  els.subbar.innerHTML = `<div class="tui-filter-bar">
    ${[
      ['all', tr('全部')],
      ['pending', tr('待处理')],
      ['watch', tr('仅盯盘')],
      ['task', tr('已转计划')]
    ]
      .map(([filter, name]) =>
        button('filter', name, { small: true, pressed: state.filter === filter, data: { filter } })
      )
      .join('')}
    ${button('picker', tr('加入会话'), { icon: 'plus', small: true, variant: 'primary' })}
  </div>`
  return `<div class="tui-list">${
    rows.map((r) => sessionRow(r, s)).join('') ||
    `<div class="tui-empty-box">${tr('暂无匹配会话')}</div>`
  }</div>`
}

function pickerRows(query) {
  const active = new Map(activeRows(state.snapshot).map((r) => [bindingKey(r.c), r]))
  const q = query.trim().toLowerCase()
  return (
    state.snapshot.sessions
      .filter((c) =>
        [c.botName, c.title, c.lastSaid, c.lastAsked].join(' ').toLowerCase().includes(q)
      )
      .map((c) => {
        const data = { bot: c.botName, chat: c.chatId }
        const row = active.get(bindingKey(c))
        const task = row?.task
        return `<div class="tui-session-row">
      <div>${tag(c.botName, 'bot')} ${esc(c.title)}</div>
      <div class="tui-filter-bar">${
        task
          ? tag(task.priority + ' · ' + tr('已计划'), task.priority.toLowerCase())
          : (row
              ? tag(tr('盯盘'), 'info', 'star')
              : button('watch', tr('盯盘'), { icon: 'plus', small: true, data })) +
            button('plan', tr('计划'), { icon: 'plus', small: true, variant: 'primary', data })
      }</div>
    </div>`
      })
      .join('') || tr('暂无匹配会话')
  )
}

function taskList(tasks, snapshot) {
  return `<div class="tui-list">${tasks.map((t) => renderTaskCard(t, snapshot)).join('')}</div>`
}

function renderAllView(snapshot) {
  const { active, allActiveCount, done, groups } = groupTasks(
    snapshot.tasks,
    state.groupMode,
    state
  )
  const filters = [
    ['all', tr('全部')],
    ['today', tr('今日')],
    ['active', tr('进行中')],
    ['later', tr('稍后')]
  ]
  const hasFilters = state.bucketFilter !== 'all' || state.priorityFilter !== 'all'
  els.subbar.innerHTML = `
    <div class="tui-filter-bar" role="group" aria-label="${tr('分桶与优先级筛选')}">
      ${button('reorder', tr('智能重排'), { icon: 'sort', small: true })}
      ${button('open-new', tr('新建计划'), { icon: 'plus', small: true, variant: 'primary' })}
      ${filters
        .map(([bucket, name]) =>
          button('set-bucket-filter', name, {
            small: true,
            pressed: state.bucketFilter === bucket,
            data: { bucket }
          })
        )
        .join('')}
      ${button('toggle-high-priority', 'P0-P1', { small: true, pressed: state.priorityFilter === 'high' })}
    </div>
    <div class="ui-sec-bar">
      ${sectionTitle(tr('计划任务'))}${tag(`${active.length}/${allActiveCount}`)}
      ${segment(
        'set-group',
        tr('分组方式'),
        [
          ['bucket', tr('按排期')],
          ['priority', tr('按级别')]
        ],
        state.groupMode,
        'mode'
      )}
    </div>`
  return `
    ${
      groups.length
        ? groups
            .map(
              (g) => `
      <section class="tui-group">
        <div class="ui-sec-bar">${sectionTitle(tr(g.label))}${tag(g.items.length)}</div>
        ${taskList(g.items, snapshot)}
      </section>`
            )
            .join('')
        : `
      <div class="tui-empty-box">
        ${hasFilters ? tr('当前筛选条件下无匹配任务') : tr('暂无未完成任务')}
        ${hasFilters ? button('reset-task-filters', tr('重置筛选')) : button('open-new', tr('新建计划'), { icon: 'plus' })}
      </div>`
    }
    ${
      done.length
        ? `<section class="tui-group">
      <button type="button" class="ui-btn ui-btn--sm ui-btn--block ui-sec-bar"
        data-action="toggle-done-list" aria-expanded="${state.showDone}">
        ${sectionTitle(tr('已完成'), state.showDone ? 'down' : 'right')}${tag(done.length)}${label(state.showDone ? tr('收起') : tr('展开'))}
      </button>
      ${state.showDone ? taskList(done, snapshot) : ''}
    </section>`
        : ''
    }`
}

function renderViewport() {
  const s = state.snapshot
  for (const [key, { baseline, eventId }] of state.receipts) {
    const c = s.sessions.find((c) => bindingKey(c) === key)
    if (
      !c ||
      c.running ||
      progressKey(c) !== baseline ||
      (eventId && !c.needs?.items?.some((item) => item.eventId === eventId))
    )
      state.receipts.delete(key)
  }
  if (state.composing) return
  if (state.drawer) {
    const current = s.sessions.find((c) => bindingKey(c) === state.drawer.key)
    if (current && current.replySignature !== state.drawer.signature) {
      void loadTranscript(state.drawer.key, { botName: current.botName, chatId: current.chatId })
      return
    }
  }
  const scroll = els.viewport.querySelector('.ui-transcript')?.scrollTop
  const focused = document.activeElement
  const field = focused?.dataset?.reply ? 'reply' : 'answer'
  const key = focused?.dataset?.[field]
  const start = focused?.selectionStart,
    end = focused?.selectionEnd
  if (!s) els.subbar.innerHTML = ''
  els.viewport.innerHTML = !s
    ? state.loading
      ? tr('加载中…')
      : ''
    : state.tab === 'all'
      ? renderAllView(s)
      : renderActive(s)
  const transcript = els.viewport.querySelector('.ui-transcript')
  if (transcript && scroll) transcript.scrollTop = scroll
  if (key) {
    const next = [...els.viewport.querySelectorAll('[data-' + field + ']')].find(
      (e) => e.dataset[field] === key
    )
    next?.focus({ preventScroll: true })
    next?.setSelectionRange(start, end)
  }
}

function renderFooter() {
  const s = state.snapshot
  const m = computeTelemetry(s)
  const rows = activeRows(s)
  const count = (icon, name, n) => {
    if (!n) return ''
    const content = glyph(icon) + label(name + ' ' + n)
    return icon === 'diamond' ? `<span class="ui-block-count">${content}</span>` : content
  }
  const response =
    count(
      'diamond',
      english() ? 'Auth' : '授权',
      rows.filter((r) => r.c.permissionBlocked).length
    ) +
    count('diamond', tr('拍板'), rows.filter((r) => r.hasDecision).length) +
    count('dot', tr('未读'), rows.filter((r) => r.fresh && r.task?.priority !== 'P3').length)
  const plans = count('', 'P0', m.p0) + count('clock', tr('提醒'), m.reminders)
  els.footer.innerHTML = `<div class="tui-footer-group">${response || label(tr('无待响应'))}
    ${count('running', tr('运行'), rows.filter((r) => r.c.running).length)}</div>
    <div class="tui-footer-group">${plans || label(tr('计划') + ' ' + m.activeTaskCount)}</div>
    <time>${state.syncing ? glyph('refresh') : esc(formatSyncTime(s?.now))}</time>`
}

function modalHeader(title, icon) {
  return `<div class="ui-sec-bar tui-modal-head">
    ${sectionTitle(title, icon)}
    ${button('close-modal', '', { icon: 'close', title: tr('关闭 (Esc)') })}
  </div>`
}

function input(id, name, value, placeholder, attrs = '') {
  return `<div class="ui-input">${glyph('right')}
    <input id="${esc(id)}" name="${esc(name)}" value="${esc(value)}" placeholder="${esc(placeholder)}" ${attrs}>
  </div>`
}

function field(name, content, id = '', hint = '') {
  const heading = id ? `<label for="${esc(id)}">${esc(name)}</label>` : label(name)
  return `<div class="tui-field">
    <div class="tui-field-label">${heading}${hint ? label(hint, 'tui-field-hint') : ''}</div>
    ${content}
  </div>`
}

function renderRules(m, s) {
  const timeout = segment(
    'rule-timeout-preset',
    tr('超时催办快捷档位'),
    TIMEOUT_PRESETS.map((mins) => [mins, `${mins}m`]),
    Number(m.timeout),
    'mins'
  )
  const presets = PRESETS.map((p) => [p, p[0].toUpperCase() + p.slice(1)])
  return `<div class="tui-modal" role="dialog" aria-modal="true" aria-label="${tr('通知规则配置')}">
    ${modalHeader(tr('分级提醒规则'), 'settings')}
    <div class="tui-modal-body">
      ${m.error ? `<div class="tui-banner">${glyph('alert')}${esc(m.error)}</div>` : ''}
      <div>
        ${PRIORITIES.map((p) => {
          const on = s.rules[p].enabled
          return `<div class="tui-rule-row">
            ${tag(p, p.toLowerCase())}<div><strong>${tr(RULE_NAMES[p])}</strong><small>${tr(RULE_NOTES[p])}</small></div>
            ${button('toggle-rule', on ? 'ON' : 'OFF', {
              small: true,
              pressed: on,
              data: { priority: p },
              title: `${p} ${tr('通知')}`
            })}
          </div>`
        }).join('')}
      </div>
      ${field(
        tr('P0 超时催办间隔'),
        timeout +
          input(
            'rule-timeout-input',
            'timeout',
            m.timeout,
            tr('自定义分钟数…'),
            'type="number" min="1"'
          ),
        'rule-timeout-input',
        `${tr('当前')} ${s.rules.P0.timeoutMinutes}m`
      )}
      ${field(
        tr('语言'),
        segment(
          'language',
          tr('语言'),
          [
            ['en', 'EN'],
            ['zh', 'CN']
          ],
          english() ? 'en' : 'zh',
          'language'
        )
      )}
      ${field(tr('UI 预设'), segment('set-preset', tr('UI 预设'), presets, state.preset, 'preset'), '', tr('即时切换'))}
    </div>
    <div class="tui-modal-foot">
      ${label(tr('ESC 关闭'))}
      <div>${button('close-modal', tr('关闭'))}${button('save-timeout', tr('应用规则'), { variant: 'primary' })}</div>
    </div>
  </div>`
}

function renderModal() {
  const m = state.modal
  const s = state.snapshot
  els.modal.hidden = !m || !s
  if (els.modal.hidden) {
    els.modal.innerHTML = ''
    return
  }
  if (m.kind === 'picker') {
    els.modal.innerHTML = `<div class="tui-modal" role="dialog" aria-modal="true">
      ${modalHeader(tr('加入会话'), 'plus')}
      ${m.error ? esc(m.error) : ''}
      ${input('query', 'query', '', tr('搜索 Bot、标题或摘要…'))}
      <div class="tui-modal-body" id="results">${pickerRows('')}</div></div>`
    return
  }
  if (m.kind === 'rules') {
    els.modal.innerHTML = renderRules(m, s)
    return
  }

  const task = m.taskId ? s.tasks.find((t) => t.id === m.taskId) : null
  const d = m.draft
  const reminder = m.customMinutes || detectReminderPreset(d.reminderAt, s.now)
  const target = m.customDate ? 'custom' : detectTargetPreset(d.targetAt)
  const bindings = `<select id="modal-binding" class="ui-input" name="binding">
    <option value="-" ${!d.binding ? 'selected' : ''}>${tr('无绑定（独立任务）')}</option>
    ${s.sessions
      .map((c) => {
        const key = bindingKey(c)
        const selected = d.binding && bindingKey(d.binding) === key
        return `<option value="${esc(key)}" ${selected ? 'selected' : ''}>[${esc(c.botName)}] ${esc(c.title)}</option>`
      })
      .join('')}
  </select>`
  els.modal.innerHTML = `
    <form class="tui-modal" id="task-modal-form" role="dialog" aria-modal="true" aria-label="${task ? tr('编辑任务') : tr('新建任务')}">
      ${modalHeader(task ? tr('编辑任务') : tr('新建计划'), task ? 'edit' : 'plus')}
      <div class="tui-modal-body">
        ${m.error ? `<div class="tui-banner">${glyph('alert')}${esc(m.error)}</div>` : ''}
        ${field(
          tr('任务标题'),
          input('modal-title', 'title', d.title, tr('输入任务标题…'), 'maxlength="120"'),
          'modal-title'
        )}
        ${field(tr('备注说明'), input('modal-notes', 'notes', d.notes, tr('补充上下文或下一步行动…'), 'maxlength="300"'), 'modal-notes')}
        ${field(tr('优先级'), segment('modal-priority', tr('优先级'), priorityOptions, d.priority, 'priority'))}
        ${field(tr('排期桶'), segment('modal-bucket', tr('排期桶'), bucketOptions(BUCKET_LABELS), d.bucket, 'bucket'))}
        ${field(tr('绑定跨 Bot 会话'), bindings, 'modal-binding')}
        ${field(
          tr('回看提醒'),
          timeSegment(true, reminder) +
            input('modal-minutes', 'customMinutes', m.customMinutes, tr('自定义分钟数，如 45')),
          'modal-minutes',
          m.customMinutes
            ? `+${m.customMinutes}m`
            : d.reminderAt
              ? formatClock(d.reminderAt)
              : tr('未设置')
        )}
        ${field(
          tr('目标时间'),
          timeSegment(false, target) +
            input('modal-date', 'customDate', m.customDate, 'YYYY-MM-DD HH:mm'),
          'modal-date',
          m.customDate || (d.targetAt ? formatClock(d.targetAt) : tr('未设置'))
        )}
      </div>
      <div class="tui-modal-foot">
        ${task ? button('modal-delete', tr('删除'), { variant: 'urgent' }) : label(tr('ESC 取消'))}
        <div>${button('close-modal', tr('取消'))}${button(null, tr('保存'), { variant: 'primary' })}</div>
      </div>
    </form>`
}

function renderAll({ preserveModal = false } = {}) {
  document.documentElement.lang = english() ? 'en' : 'zh-CN'
  renderHeader()
  renderBanner()
  els.tabs.setAttribute?.('aria-label', english() ? 'Views' : '主视图')
  renderTabs()
  renderViewport()
  renderFooter()
  if (!preserveModal) renderModal()
}

function handleAction(el) {
  const action = el.dataset.action
  const s = state.snapshot
  switch (action) {
    case 'set-preset':
      if (!PRESETS.includes(el.dataset.preset)) return
      state.preset = el.dataset.preset
      document.documentElement.dataset.preset = state.preset
      writePref(STORAGE_PRESET_KEY, state.preset)
      return renderModal()
    case 'toggle-follow':
      return runAction({ kind: 'follow', value: !(s?.follow ?? true) })
    case 'open-new':
      return openTaskModal(null)
    case 'open-rules':
      return openRulesModal()
    case 'refresh':
      return runAction({ kind: 'refresh' }, { isRefresh: true })
    case 'dismiss-error':
      state.error = ''
      return renderBanner()
    case 'switch-tab':
      state.tab = el.dataset.tab
      state.expandedOpsId = ''
      renderTabs()
      renderViewport()
      return
    case 'language':
      return runAction({
        kind: 'language',
        language: el.dataset.language || (english() ? 'zh' : 'en')
      }).then(renderModal)
    case 'filter':
      state.filter = el.dataset.filter
      return renderViewport()
    case 'picker':
      state.modal = { kind: 'picker' }
      renderModal()
      return els.modal.querySelector('input')?.focus()
    case 'toggle-unread':
    case 'read-session':
      return runAction({
        kind: action,
        binding: { botName: el.dataset.bot, chatId: el.dataset.chat }
      })
    case 'to-watch':
      state.expandedOpsId = ''
      state.filter = 'all'
      return runAction({ kind: action, id: el.dataset.id })
    case 'toggle-pin':
      return runAction({
        kind: action,
        binding: { botName: el.dataset.bot, chatId: el.dataset.chat }
      })
    case 'watch':
    case 'plan':
    case 'dismiss':
      state.filter = 'all'
      return runAction(
        { kind: action, binding: { botName: el.dataset.bot, chatId: el.dataset.chat } },
        { closeModal: true }
      )
    case 'full-message':
      return toggleMessage(el.dataset.key)
    case 'toggle-reply':
      state.replyKey = state.replyKey === el.dataset.key ? '' : el.dataset.key
      renderViewport()
      if (state.replyKey) els.viewport.querySelector('.ui-reply-drawer textarea')?.focus()
      return
    case 'reply-session':
      return sendReply(el.dataset.key)
    case 'tray':
      state.tray = state.tray === el.dataset.key ? '' : el.dataset.key
      return renderViewport()
    case 'choose': {
      const { key, i, j, multi } = el.dataset
      const choices = state.answers.get(key).choices
      const old = choices[i]
      choices[i] = old.includes(+j)
        ? old.filter((x) => x !== +j)
        : multi === 'true'
          ? [...old, +j]
          : [+j]
      return renderViewport()
    }
    case 'submit-answer': {
      const { key } = el.dataset
      if (state.sending.has(key) || s.sent?.includes(key)) return
      const [session, eventId] = JSON.parse(key)
      const [botName, chatId] = JSON.parse(session)
      const draft = state.answers.get(key)
      if (!canSubmitAnswer(draft)) return
      const { choices, note } = draft
      state.sending.add(key)
      renderViewport()
      return runAction({
        kind: 'decide',
        binding: { botName, chatId },
        eventId,
        choices,
        note
      }).finally(() => {
        state.sending.delete(key)
        renderViewport()
      })
    }
    case 'set-bucket-filter':
      state.bucketFilter = el.dataset.bucket
      renderViewport()
      return
    case 'toggle-high-priority':
      state.priorityFilter = state.priorityFilter === 'high' ? 'all' : 'high'
      renderViewport()
      return
    case 'reset-task-filters':
      state.bucketFilter = 'all'
      state.priorityFilter = 'all'
      renderViewport()
      return
    case 'reorder':
      return runAction({ kind: 'reorder' })
    case 'set-group':
      state.groupMode = el.dataset.mode
      writePref(STORAGE_GROUP_KEY, state.groupMode)
      renderViewport()
      return
    case 'toggle-done-list':
      state.showDone = !state.showDone
      renderViewport()
      return
    case 'toggle-ops':
      state.expandedOpsId = state.expandedOpsId === el.dataset.id ? '' : el.dataset.id
      renderViewport()
      return
    case 'set-priority':
      return runAction({ kind: 'edit', id: el.dataset.id, edit: { priority: el.dataset.priority } })
    case 'set-bucket':
      return runAction({ kind: 'edit', id: el.dataset.id, edit: { bucket: el.dataset.bucket } })
    case 'quick-remind':
      return runAction({
        kind: 'edit',
        id: el.dataset.id,
        edit: { reminderAt: Date.now() + Number(el.dataset.mins) * 60000 }
      })
    case 'clear-remind':
      return runAction({ kind: 'edit', id: el.dataset.id, edit: { reminderAt: null } })
    case 'quick-target': {
      const at = new Date().setHours(Number(el.dataset.hour), 0, 0, 0)
      return runAction({ kind: 'edit', id: el.dataset.id, edit: { targetAt: at } })
    }
    case 'clear-target':
      return runAction({ kind: 'edit', id: el.dataset.id, edit: { targetAt: null } })
    case 'move-task':
      return runAction({ kind: 'move', id: el.dataset.id, direction: Number(el.dataset.dir) })
    case 'mark-read':
      return runAction({ kind: 'read', id: el.dataset.id })
    case 'open-task':
      return runAction({ kind: 'open', id: el.dataset.id })
    case 'edit-task':
      return openTaskModal(el.dataset.id)
    case 'toggle-done':
      return runAction({
        kind: 'edit',
        id: el.dataset.id,
        edit: { done: el.dataset.done === 'true' }
      })
    case 'delete-task':
      return runAction({ kind: 'delete', id: el.dataset.id })
    case 'open-session':
      return runAction({
        kind: 'open-session',
        binding: { botName: el.dataset.bot, chatId: el.dataset.chat }
      })
    case 'close-modal':
      return closeModal()
    case 'toggle-rule': {
      const p = el.dataset.priority
      const rule = s?.rules?.[p]
      if (!rule) return
      return runAction({
        kind: 'rule',
        priority: p,
        rule: { ...rule, enabled: !rule.enabled }
      }).then(() => {
        if (state.modal?.kind === 'rules') renderModal()
      })
    }
    case 'rule-timeout-preset':
      if (state.modal?.kind === 'rules') {
        state.modal.timeout = el.dataset.mins
        state.modal.error = ''
        renderModal()
      }
      return
    case 'save-timeout': {
      if (state.modal?.kind !== 'rules' || !s) return
      const n = Number(state.modal.timeout)
      if (!Number.isSafeInteger(n) || n < 1) {
        state.modal.error = tr('超时催办间隔需为正整数分钟')
        return renderModal()
      }
      return runAction(
        { kind: 'rule', priority: 'P0', rule: { ...s.rules.P0, timeoutMinutes: n } },
        { closeModal: true }
      )
    }
    case 'modal-priority':
      if (state.modal?.kind === 'task') {
        state.modal.draft.priority = el.dataset.priority
        renderModal()
      }
      return
    case 'modal-bucket':
      if (state.modal?.kind === 'task') {
        state.modal.draft.bucket = el.dataset.bucket
        renderModal()
      }
      return
    case 'modal-remind-preset':
      if (state.modal?.kind === 'task') {
        state.modal.customMinutes = el.dataset.mins
        state.modal.error = ''
        renderModal()
      }
      return
    case 'modal-remind-clear':
      if (state.modal?.kind === 'task') {
        state.modal.customMinutes = ''
        state.modal.draft.reminderAt = null
        state.modal.error = ''
        renderModal()
      }
      return
    case 'modal-target-preset':
      if (state.modal?.kind === 'task') {
        state.modal.customDate = ''
        state.modal.draft.targetAt = new Date().setHours(Number(el.dataset.hour), 0, 0, 0)
        state.modal.error = ''
        renderModal()
      }
      return
    case 'modal-target-clear':
      if (state.modal?.kind === 'task') {
        state.modal.customDate = ''
        state.modal.draft.targetAt = null
        state.modal.error = ''
        renderModal()
      }
      return
    case 'modal-delete':
      if (state.modal?.kind === 'task' && state.modal.taskId) {
        return runAction({ kind: 'delete', id: state.modal.taskId }, { closeModal: true })
      }
      return
  }
}

document.addEventListener('click', (event) => {
  if (event.target === els.modal) {
    closeModal()
    return
  }
  const btn = event.target.closest('[data-action]')
  if (!btn) return
  void handleAction(btn)
})

els.viewport.addEventListener('compositionstart', () => {
  state.composing = true
})
els.viewport.addEventListener('compositionend', () => {
  state.composing = false
  setTimeout(renderViewport, 0)
})
els.viewport.addEventListener('keydown', (e) => {
  const key = e.target.dataset.reply
  if (
    !key ||
    e.key !== 'Enter' ||
    e.shiftKey ||
    e.isComposing ||
    state.composing ||
    e.keyCode === 229
  )
    return
  e.preventDefault()
  if (!e.repeat) void sendReply(key)
})
els.viewport.addEventListener('input', ({ target }) => {
  if (target.dataset.reply) state.drafts.set(target.dataset.reply, target.value)
  if (target.dataset.answer) {
    const draft = state.answers.get(target.dataset.answer)
    draft.note = target.value
    const submit = target.closest('.tui-answer').querySelector('[data-action="submit-answer"]')
    if (submit) submit.disabled = !canSubmitAnswer(draft)
  }
})

els.modal.addEventListener('input', (event) => {
  if (!state.modal) return
  const target = event.target
  if (target.name === 'query') {
    els.modal.querySelector('#results').innerHTML = pickerRows(target.value)
    return
  }
  if (state.modal.kind === 'rules' && target.name === 'timeout') {
    state.modal.timeout = target.value
    return
  }
  if (state.modal.kind === 'task') {
    if (target.name === 'title') state.modal.draft.title = target.value
    else if (target.name === 'notes') state.modal.draft.notes = target.value
    else if (target.name === 'customMinutes') state.modal.customMinutes = target.value
    else if (target.name === 'customDate') state.modal.customDate = target.value
  }
})

els.modal.addEventListener('change', (event) => {
  if (state.modal?.kind !== 'task' || !state.snapshot) return
  const target = event.target
  if (target.name === 'binding') {
    const val = target.value
    const found = state.snapshot.sessions.find((c) => bindingKey(c) === val)
    state.modal.draft.binding = found ? { botName: found.botName, chatId: found.chatId } : null
  }
})

els.modal.addEventListener('submit', (event) => {
  event.preventDefault()
  if (state.modal?.kind !== 'task' || !state.snapshot) return
  const task = state.modal.taskId
    ? state.snapshot.tasks.find((t) => t.id === state.modal.taskId)
    : null
  const result = validateTaskForm({
    draft: state.modal.draft,
    task,
    customMinutes: state.modal.customMinutes,
    customDate: state.modal.customDate
  })
  if (result.error) {
    state.modal.error = tr(result.error)
    renderModal()
    return
  }
  const action = task
    ? { kind: 'edit', id: task.id, edit: result.changes }
    : { kind: 'create', edit: result.changes }
  void runAction(action, { closeModal: true })
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.modal) {
    event.preventDefault()
    closeModal()
  }
})

function bootstrap() {
  syncTheme()
  new MutationObserver(() => syncTheme()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class']
  })
  window.orca?.on?.('theme', (theme) => syncTheme(theme?.colorScheme))
  const syncHost = () => {
    if (document.visibilityState === 'visible')
      void window.orca.plugin.request('hub.sync').catch(() => {})
  }
  document.addEventListener?.('visibilitychange', syncHost)
  window.addEventListener?.('focus', syncHost)
  window.setInterval?.(syncHost, 4500)
  window.orca?.plugin?.on?.('hub.changed', (snapshot) => {
    state.snapshot = snapshot
    state.loading = false
    renderAll({ preserveModal: Boolean(state.modal) })
  })

  renderAll()
  window.orca.plugin
    .request('hub.get')
    .then((snapshot) => {
      state.snapshot = snapshot
      state.loading = false
      renderAll()
    })
    .catch(() => {
      state.loading = false
      state.error = tr('加载失败，请点击右上角刷新重试')
      renderAll()
    })
}

bootstrap()
