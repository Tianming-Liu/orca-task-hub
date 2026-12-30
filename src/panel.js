import { slots } from './slots.js'
import { draftText } from './envelope.js'
import { decodeKey } from './keys.js'
import { translatePanel } from './panel-i18n.js'
const english = () => state.snapshot?.settings?.language !== 'zh'
const tr = (text) => translatePanel(text, english())
const taskLabel = () => tr('任务').toUpperCase()
const tasksLabel = () => (english() ? 'TASKS' : '任务')
import {
  BUCKETS,
  BUCKET_LABELS,
  BUCKET_SHORT_LABELS,
  PRIORITIES,
  RULE_NAMES,
  RULE_NOTES,
  TIMEOUT_PRESETS,
  bindingKey,
  cleanSnippet,
  computeTelemetry,
  activeRows,
  formatAge,
  formatClock,
  formatSyncTime,
  groupTasks,
  matchesTask,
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
  visibleGroups: [],
  bucketFilter: 'all', // 'all' | 'today' | 'active' | 'later'
  p0p1Only: false,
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
  modal: null // null | { kind: 'task', taskId: string | null, draft, error } | { kind: 'rules', timeout, error }
}

if (!PRESETS.includes(state.preset)) state.preset = 'checkout'
document.documentElement.dataset.preset = state.preset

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
    const sending = ['status', 'decide', 'reply-session'].includes(action.kind)
    const before = sending && lookupSession(state.snapshot.sessions, action.binding)
    const baseline = before && progressKey(before)
    const next = await window.orca.plugin.request('hub.act', action)
    if (before) {
      const key = bindingKey(before)
      if (action.kind === 'decide') clearDrafts(key, action.eventId)
      else if (action.kind === 'reply-session') state.drafts.delete(key)
      const receipt = { baseline, eventId: action.eventId }
      state.receipts.set(key, receipt)
      setTimeout(() => {
        if (state.receipts.get(key) !== receipt) return
        state.receipts.delete(key)
        renderViewport()
      }, 2200)
    }
    if (next.planSendFailed)
      state.error = english()
        ? 'Task saved. Plan request failed. Retry with Re-plan.'
        : '任务已保存，排期请求发送失败，请点击重排期重试。'
    state.snapshot = next
    state.loading = false
    if (closeModal) {
      releasePicker()
      state.modal = null
    }
    if (action.kind === 'create') {
      state.tab = 'all'
      state.bucketFilter = 'all'
      state.p0p1Only = false
    }
    renderAll({ preserveModal: !closeModal })
    return next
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

function openTaskModal(taskId = null, binding = null) {
  const s = state.snapshot
  if (!s) return
  const task = taskId ? s.tasks.find((t) => t.id === taskId) : null
  state.modal = {
    kind: 'task',
    host: state.modal?.host,
    taskId: task?.id ?? null,
    draft: {
      title: task?.alias || task?.title || lookupSession(s.sessions, binding)?.title || '',
      priority: task?.priority || 'P1',
      targetSlot: task?.targetSlot === 'agent_estimate' ? 'agent_estimate' : undefined,
      binding: task?.binding ?? binding
    },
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
    start: s.settings?.workStartHour ?? 14,
    end: s.settings?.workEndHour ?? 22,
    timeout: String(s.rules.P0.timeoutMinutes ?? 30),
    error: ''
  }
  renderModal()
}

function closeModal() {
  if (!state.modal) return
  releasePicker()
  state.modal = null
  renderModal()
}

const priorityOptions = PRIORITIES.map((p) => [p, p])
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
    ['active', tr('活跃会话'), m.sessionCount],
    ['all', tasksLabel(), m.activeTaskCount]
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

function sessionDataFor(b) {
  return { bot: b.botName, chat: b.chatId, ...(b.runtimeId ? { runtime: b.runtimeId } : {}) }
}

function fromButton(el) {
  const { bot, chat, runtime } = el.dataset
  return { botName: bot, chatId: chat, ...(runtime ? { runtimeId: runtime } : {}) }
}

function envLabel(b) {
  if (!b?.runtimeId || b.runtimeId === state.snapshot.localRuntimeId) return ''
  const name =
    state.snapshot.hosts?.find((h) => h.runtimeId === b.runtimeId)?.name ||
    b.envName ||
    b.runtimeId.slice(0, 8)
  return '@' + name + ' · '
}

function cardTitle(text, binding, task) {
  if (!binding) return `<span class="tui-title ui-truncate">${esc(text)}</span>`
  const data = task
    ? `data-id="${esc(task.id)}"`
    : `data-bot="${esc(binding.botName)}" data-chat="${esc(binding.chatId)}" data-runtime="${esc(binding.runtimeId || '')}"`
  return `<button type="button" class="tui-title" data-action="${task ? 'open-task' : 'open-session'}"
      ${data} title="${esc(envLabel(binding) + text)} — ${esc(tr('点击跳转到侧聊'))}">${envLabel(binding) ? label(envLabel(binding), 'ui-truncate tui-host') : ''}<span class="tui-bot ui-truncate">${esc(binding.botName)}</span> / ${label(text, 'ui-truncate')}${glyph('external')}</button>`
}

function renderTaskCard(task, snapshot) {
  const c = lookupSession(snapshot.sessions, task.binding)
  return sessionRow(cardState(snapshot, c, task), snapshot)
}

function sessionRow(card, snapshot) {
  const { c, task, fresh, pinned, decisions, focusedUnread, interventionLevel } = card
  const intervention = interventionLevel === 'none' ? '' : ' is-intervention-' + interventionLevel
  const binding = task ? task.binding : c
  const data = task ? { id: task.id } : sessionDataFor(c)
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
  const sessionData = binding && sessionDataFor(binding)
  const status = c?.envOffline
    ? label(english() ? 'OFFLINE' : '离线', 'tui-offline')
    : !c || task?.done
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
          title: tr(open ? '收起操作抽屉' : inTasks ? '展开快捷操作抽屉' : '编辑任务')
        }
      )
    : button('plan', taskLabel(), { title: tr('转为任务'), small: true, symbol: 'plan', data })
  const cp =
    task?.checkpoints?.find((c) => c.items.some((i) => !(i.manualDone ?? i.agentDone ?? i.done))) ??
    task?.checkpoints?.at(-1)
  const progress = cp
    ? (cp.auto ? 'AUTO ' : '') +
      formatClock(cp.endAt).slice(-5) +
      ' ' +
      cp.items.filter((i) => i.manualDone ?? i.agentDone ?? i.done).length +
      '/' +
      cp.items.length
    : task?.targetAt
      ? formatClock(task.targetAt)
      : task?.planStatus === 'pending'
        ? english()
          ? 'Awaiting plan'
          : '待排期'
        : ''
  const due =
    task && !task.done && (inTasks || task.risk) && (progress || task.risk)
      ? tag((task.risk ? '⚠ ' : '') + progress, task.risk ? 'due' : '', 'clock')
      : ''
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
              <button type="button" class="ui-reply-link" data-action="full-message" ${c.envOffline ? 'disabled' : ''} data-key="${esc(key)}" aria-expanded="${expanded}">${glyph(expanded ? 'up' : 'down')}${english() ? 'Full message' : '展开全文'}</button>
              <button type="button" class="ui-reply-link" data-action="toggle-reply" ${c.envOffline ? 'disabled' : ''} data-key="${esc(key)}" aria-expanded="${replying}">${glyph(replying ? 'up' : 'down')}${english() ? 'Reply' : '回复'}</button>
              <button type="button" class="ui-reply-link" data-action="status" ${inTasks && task && !task.done ? 'data-task="' + esc(task.id) + '"' : ''} data-key="${esc(key)}" ${c.envOffline || state.sending.has(key) ? 'disabled' : ''}>${english() ? 'Status?' : '问进度'}</button>
            </div></div>`
          : preview
      }
      </div>
      ${due ? `<div class="tui-due">${due}</div>` : ''}
    </div>
    ${
      !task?.done && !c?.envOffline && c?.permissionBlocked
        ? `<button class="ui-auth-addon" data-action="open-session" data-bot="${esc(c.botName)}" data-chat="${esc(c.chatId)}" data-runtime="${esc(c.runtimeId || '')}">
      <strong>${glyph('diamond')}${english() ? 'Auth needed' : '待授权'}</strong><span>${c.toolName ? esc(c.toolName) + ' · ' : ''}${english() ? 'Waiting for tool approval (click to open)' : '等待权限确认（点击跳转放行）'}</span>${glyph('external')}</button>`
        : ''
    }
    ${!c?.envOffline && (expanded || replying) ? replyDrawer(c, key, expanded, replying) : ''}
    ${c?.envOffline ? '' : decisionAddon(c, decisions)}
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
    ]
  ]
  if (!done && task.binding)
    rows.push([
      tr('排期'),
      button('replan', english() ? 'Re-plan' : '重排期', { small: true, data: { id } })
    ])
  const todo = (task.checkpoints ?? [])
    .map(
      (cp) =>
        `<section class="hub-list"><strong>${esc(cp.label)}</strong>${cp.items.map((i) => button('check', i.text, { pressed: i.manualDone ?? i.agentDone ?? i.done, small: true, data: { id, item: i.id, done: !(i.manualDone ?? i.agentDone ?? i.done) } })).join('')}</section>`
    )
    .join('')
  const ids = visibleGroup(id)
  const move = (dir, name, icon) =>
    button('move-task', tr(name), {
      icon,
      data: { id, dir },
      small: true,
      disabled: !ids[ids.indexOf(id) + dir]
    })
  const key = (action, text, icon, data = {}, variant = '') =>
    button(action, text, { icon, data: { id, ...data }, small: true, variant })
  return `
    <div class="tui-ops" role="region" aria-label="${tr('任务快捷操作抽屉')}">
      ${task.riskText ? label(task.riskText) : ''}${todo}
      ${rows.map(([name, control]) => `<div class="tui-ops-row">${label(name)}${control}</div>`).join('')}
      <div class="tui-ops-actions">
        ${done ? '' : move(-1, '上移', 'raise') + move(1, '下移', 'lower')}
        ${state.tab === 'all' ? '' : key('toggle-done', done ? tr('恢复') : tr('完成'), done ? 'restore' : 'check', { done: !done })}
        ${key('edit-task', tr('编辑'), 'edit')}
        ${!done && task.binding ? key('to-watch', tr('退回盯盘'), 'back') : ''}
        ${key('delete-task', tr('删除任务'), 'close', {}, 'urgent')}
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
  const binding = decodeKey(key)
  return loadTranscript(key, binding)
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

function autogrow(field, key, value, placeholder, busy) {
  // HTML discards the first newline immediately after a textarea start tag.
  const content = value.startsWith('\n') ? '\n' + value : value
  return `<div class="ui-autogrow" data-replicated-value="${esc(value)}">
    <textarea rows="1" data-${field}="${esc(key)}"
      ${field === 'answer' ? 'class="ui-decision-note"' : ''} ${busy ? 'disabled' : ''} placeholder="${esc(placeholder)}">${esc(content)}</textarea>
  </div>`
}

function replyDrawer(c, key, expanded, replying) {
  const text = state.drawer?.text
  const busy = state.sending.has(key)
  return `<div class="ui-reply-drawer">
    ${expanded ? `<div class="ui-transcript" tabindex="0">${esc(text === undefined ? tr('加载中…') : text || (english() ? 'Preview · ' : '摘要 · ') + (c.lastSaid || c.lastAsked || '—'))}</div>` : ''}
    ${
      replying
        ? `<div class="tui-answer">${glyph('right')}${autogrow('reply', key, state.drafts.get(key) || '', english() ? 'Reply · Enter to send' : '输入回复 · Enter 发送', busy)}
    ${busy ? tag(tr('提交中…')) : button('reply-session', english() ? 'SEND' : '发送', { icon: 'enter', data: { key } })}</div>`
        : ''
    }</div>`
}

async function sendReply(key) {
  const text = draftText(state.drafts.get(key) || '')
  if (!text || state.sending.has(key)) return
  const binding = decodeKey(key)
  state.sending.add(key)
  renderViewport()
  try {
    await runAction({ kind: 'reply-session', binding, text })
  } finally {
    state.sending.delete(key)
    renderViewport()
  }
}

function isOther(reply) {
  return /^(other|其他)(?:\.{3}|…)?$/i.test(reply.label.trim())
}

function recommendedChoices({ replies, multi }) {
  const indexes = replies.flatMap((reply, i) => (reply.recommended && !isOther(reply) ? [i] : []))
  return multi ? indexes : indexes.slice(0, 1)
}

function clearDrafts(session, event) {
  for (const key of state.answers.keys()) {
    const [owner, id] = JSON.parse(key)
    if (owner === session && (!event || id === event)) state.answers.delete(key)
  }
}
function canSubmitAnswer({ choices, other, note }) {
  return (
    choices.some((selected) => Array.isArray(selected) && selected.length > 0) ||
    other.some((o) => o.selected && o.text.trim()) ||
    note.trim().length > 0
  )
}

function otherRow(draft, key, i, multi) {
  const { selected, text } = draft.other[i]
  const hint = english() ? 'Other...' : '其他（自定义输入）...'
  return `<div class="ui-btn ui-btn--sm ui-btn--toggle ui-decision-opt ui-other${selected ? ' is-active is-selected' : ''}"
    data-action="other" data-multi="${multi}">
    <button class="ui-btn ui-other-toggle" type="button" aria-label="${hint}" aria-pressed="${selected}">${glyph(multi ? (selected ? 'square' : 'box') : selected ? 'dot' : 'ring')}</button>
    <input type="text" class="ui-decision-other-input" data-answer="${esc(key)}" data-i="${i}"
      value="${esc(text)}" placeholder="${hint}" aria-label="${hint}">
  </div>`
}

// Keep the live input and its IME composition intact while switching selection.
function selectOther(input, selected) {
  const { answer, i } = input.dataset
  const draft = state.answers.get(answer)
  if (!draft?.other?.[i] || draft.other[i].selected === selected) return
  draft.other[i].selected = selected
  const row = input.closest('.ui-other')
  const multi = row.dataset.multi === 'true'
  if (!multi && selected) {
    draft.choices[i] = []
    for (const fixed of row.parentElement.querySelectorAll('button.is-selected')) {
      fixed.classList.remove('is-active', 'is-selected')
      fixed.setAttribute('aria-pressed', 'false')
      fixed.querySelector('.ui-glyph').outerHTML = glyph('ring')
    }
  }
  row.classList.toggle('is-active', selected)
  row.classList.toggle('is-selected', selected)
  const toggle = row.querySelector('button')
  toggle.setAttribute('aria-pressed', String(selected))
  toggle.innerHTML = glyph(multi ? (selected ? 'square' : 'box') : selected ? 'dot' : 'ring')
  updateSubmit(input, draft)
}

function updateSubmit(input, draft) {
  const submit = input.closest('.ui-decision-body').querySelector('[data-action="submit-answer"]')
  if (submit) submit.disabled = !canSubmitAnswer(draft)
}

function decisionAddon(c, pending) {
  if (!pending.length) return ''
  const session = bindingKey(c)
  const keyFor = (item) =>
    JSON.stringify(c.decisionSig ? [session, item.eventId, c.decisionSig] : [session, item.eventId])
  const open = state.tray === session
  return `<div class="ui-decision-addon">
    <div class="ui-decision-head-row"><button type="button" class="ui-decision-head" data-action="tray" data-key="${esc(session)}" aria-expanded="${open}">
      <strong>${glyph('diamond')}${tr('待拍板')}</strong>${label(decisionPrompt(pending[0]), 'ui-truncate')}${glyph(open ? 'up' : 'down')}
    </button>${button('dismiss-decision', english() ? 'DISMISS' : '忽略', { small: true, data: { key: session, sig: c.decisionSig } })}</div>
    ${
      open
        ? pending
            .map((item) => {
              const key = keyFor(item)
              const draft = state.answers.get(key) || {
                choices: item.decisions.map(recommendedChoices),
                other: item.decisions.map(() => ({ selected: false, text: '' })),
                note: ''
              }
              draft.choices = item.decisions.map((_, i) =>
                Array.isArray(draft.choices?.[i]) ? draft.choices[i] : []
              )
              draft.other = item.decisions.map(
                (_, i) => draft.other?.[i] ?? { selected: false, text: '' }
              )
              state.answers.set(key, draft)
              const questions = item.decisions
                .map((d, i) => {
                  const index =
                    item.decisions.length > 1
                      ? `<span class="ui-q-idx">${String(i + 1).padStart(2, '0')}</span>`
                      : ''
                  const options = d.replies
                    .map((r, j) =>
                      isOther(r)
                        ? ''
                        : button('choose', r.label, {
                            small: true,
                            radio: !d.multi,
                            detail: r.detail,
                            recommendation: r.recommended ? tr('推荐') : '',
                            pressed: draft.choices[i].includes(j),
                            data: { key, i, j, multi: d.multi }
                          })
                    )
                    .join('')
                  return `<div class="ui-decision-group">
                    <strong>${index}${esc(d.question)}</strong>
                    <div class="ui-decision-opts">${options}${otherRow(draft, key, i, d.multi)}</div>
                  </div>`
                })
                .join('')
              const gist =
                item.gist && !item.decisions.some((d) => d.question === item.gist) ? item.gist : ''
              return `<div class="tui-ops ui-decision-body">
        ${gist ? `<small class="ui-decision-gist">${esc(gist)}</small>` : ''}
        ${questions || (item.text !== gist ? esc(item.text || item.title) : '')}
        <div class="tui-answer">
          ${glyph('right')}${autogrow('answer', key, draft.note, tr(questions ? '可选补充说明…' : '输入回复…'), state.sending.has(key))}
          ${
            state.sending.has(key)
              ? tag(tr('提交中…'))
              : c.decisionStale
                ? tag(english() ? 'Awaiting refresh' : '等待刷新')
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
  const all = activeRows(s)
  const rows = all.filter(
    (r) =>
      state.filter === 'all' || (state.filter === 'pending' ? r.pending : r.kind === state.filter)
  )
  const field = s.settings?.taskGroup === 'priority' ? 'priority' : 'bucket'
  const groups = new Map()
  for (const { task } of rows) {
    if (!task) continue
    if (!groups.has(task[field])) groups.set(task[field], [])
    groups.get(task[field]).push(task.id)
  }
  state.visibleGroups = [...groups.values()]
  els.subbar.innerHTML = `<div class="tui-filter-bar">
    ${[
      ['all', tr('全部')],
      ['pending', tr('待处理')],
      ['watch', tr('仅盯盘')],
      ['task', tr('任务')]
    ]
      .map(([filter, name]) =>
        button('filter', name, { small: true, pressed: state.filter === filter, data: { filter } })
      )
      .join('')}
    ${button('picker', tr('加入会话'), { icon: 'plus', small: true, variant: 'create' })}
  </div>`
  return `<div class="tui-list">${
    rows.map((r) => sessionRow(r, s)).join('') ||
    `<div class="tui-empty-box">${all.length ? tr('暂无匹配会话') : tr('暂无盯盘会话。点右上角「+ 加入会话」挑选需要跟进的会话。')}</div>`
  }</div>`
}

function pickerRows(query) {
  const active = new Map(activeRows(state.snapshot).map((r) => [bindingKey(r.c), r]))
  const q = query.trim().toLowerCase()
  return (
    state.snapshot.sessions
      .filter(
        (c) =>
          onSelectedHost(c) &&
          [envLabel(c), c.botName, c.title, c.lastSaid, c.lastAsked]
            .join(' ')
            .toLowerCase()
            .includes(q)
      )
      .map((c) => {
        const data = sessionDataFor(c)
        const row = active.get(bindingKey(c))
        const task = row?.task
        return `<div class="tui-session-row">
      <div>${esc(envLabel(c))}${tag(c.botName, 'bot')} ${esc(c.title)}</div>
      <div class="tui-filter-bar">${
        task
          ? tag(task.priority + ' · ' + taskLabel(), task.priority.toLowerCase())
          : (row
              ? tag(tr('盯盘'), 'info', 'star')
              : button('watch', tr('盯盘'), { icon: 'plus', small: true, data })) +
            button('plan', taskLabel(), {
              title: tr('转为任务'),
              icon: 'plus',
              small: true,
              variant: 'primary',
              data
            })
      }</div>
    </div>`
      })
      .join('') || tr('暂无匹配会话')
  )
}

function taskList(tasks, snapshot) {
  return `<div class="tui-list">${tasks.map((t) => renderTaskCard(t, snapshot)).join('')}</div>`
}

function visibleGroup(id, groups = state.visibleGroups) {
  return groups.find((ids) => ids.includes(id)) ?? []
}

// Serialize rapid clicks. After a successful move the next click uses the new manual order.
const moveQueue = []
async function moveTask(id, direction) {
  if (!visibleGroup(id).length) return
  // Each render replaces these arrays, so queued actions retain the view at click time.
  moveQueue.push({ kind: 'move', id, direction, visibleGroups: state.visibleGroups })
  if (moveQueue.length > 1) return
  while (moveQueue.length) {
    const step = moveQueue[0]
    const visibleIds = visibleGroup(step.id, step.visibleGroups)
    const index = visibleIds.indexOf(step.id)
    if (index >= 0 && visibleIds[index + step.direction]) {
      const result = await runAction(step)
      if (!result) {
        moveQueue.length = 0
        return
      }
      // A hub.changed event may have replaced the rendered arrays during the request.
      const nextIds = visibleGroup(step.id)
      for (const queued of moveQueue.slice(1)) {
        const previous = visibleGroup(step.id, queued.visibleGroups)
        if (previous.length === nextIds.length && previous.every((id) => nextIds.includes(id))) {
          queued.visibleGroups = queued.visibleGroups.map((ids) =>
            ids === previous ? nextIds : ids
          )
        }
      }
    }
    moveQueue.shift()
  }
}

function renderAllView(snapshot) {
  const groupMode = snapshot.settings?.taskGroup ?? 'schedule'
  const sortMode = snapshot.settings?.taskSort ?? 'smart'
  const { allActiveCount, done, groups } = groupTasks(
    snapshot.tasks,
    groupMode,
    { sortMode, bucketFilter: state.bucketFilter, p0p1Only: state.p0p1Only },
    snapshot.sessions,
    snapshot.now
  )
  state.visibleGroups = groups.map((g) => g.items.map((t) => t.id))
  const filters = [
    ['all', tr('全部')],
    ['active', tr('进行中')],
    ['today', tr('今日')],
    ['later', tr('稍后')]
  ]
  const tools = allActiveCount
    ? `
    <div class="tui-task-tools">
      <div>${label(tr('分组'))}${segment(
        'set-group',
        tr('分组'),
        [
          ['schedule', tr('排期')],
          ['priority', tr('优先级')]
        ],
        groupMode,
        'mode'
      )}</div>
      <div>${label(tr('排序'))}${segment(
        'set-sort',
        tr('排序'),
        [
          ['smart', tr('智能')],
          ['manual', tr('手动')]
        ],
        sortMode,
        'mode'
      )}</div>
      ${button('toggle-high-priority', 'P0–P1', { small: true, pressed: state.p0p1Only })}
    </div>`
    : ''
  els.subbar.innerHTML = `
    <div class="tui-filter-bar" role="group" aria-label="${esc(tr('排期'))}">
      ${filters
        .map(([bucket, name]) =>
          button('set-bucket-filter', name, {
            small: true,
            pressed: state.bucketFilter === bucket,
            data: { bucket }
          })
        )
        .join('')}
      ${button('open-new', tr('新建任务').toUpperCase(), { icon: 'plus', small: true, variant: 'create' })}
    </div>${tools}`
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
        ${
          allActiveCount
            ? esc(tr('当前筛选条件下无匹配任务')) +
              button('reset-task-filters', tr('重置筛选'), { small: true, variant: 'subtle' })
            : esc(
                tr(
                  '暂无任务。可点右上角「+ 新建任务」，或在「01 活跃会话」卡片右侧点「任务」转入。'
                )
              )
        }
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

function renderViewport(option) {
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
      void loadTranscript(state.drawer.key, decodeKey(state.drawer.key))
      return
    }
  }
  const scroll = els.viewport.querySelector('.ui-transcript')?.scrollTop
  const focused = option || document.activeElement
  const field = focused?.dataset?.reply ? 'reply' : 'answer'
  const key = focused?.dataset?.[field]
  const start = focused?.selectionStart,
    end = focused?.selectionEnd,
    scrollTop = focused?.scrollTop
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
  if (focused?.dataset?.action === 'choose') {
    const { key, i, j } = focused.dataset
    const next = [...els.viewport.querySelectorAll('.ui-decision-opt')].find(
      ({ dataset: d }) => d.key === key && d.i === i && d.j === j
    )
    next?.focus({ preventScroll: true })
  } else if (key) {
    const next = [...els.viewport.querySelectorAll('[data-' + field + ']')].find(
      (e) => e.dataset[field] === key && e.dataset.i === focused.dataset.i
    )
    next?.focus({ preventScroll: true })
    next?.setSelectionRange(start, end, focused.selectionDirection)
    if (next) next.scrollTop = scrollTop
  }
}

function renderFooter() {
  const s = state.snapshot
  const rows = activeRows(s)
  const m = computeTelemetry(s, rows)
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
  const filtered =
    state.tab === 'all' && m.activeTaskCount && (state.p0p1Only || state.bucketFilter !== 'all')
  const taskSummary = filtered
    ? label(
        tasksLabel() +
          ' ' +
          s.tasks.filter((t) => matchesTask(t, state)).length +
          '/' +
          m.activeTaskCount
      )
    : count('', 'P0', m.p0) + count('clock', english() ? 'Risk' : '风险', m.overdue)
  els.footer.innerHTML = `<div class="tui-footer-group">${response || label(tr('无待响应'))}
    ${count('running', tr('运行'), rows.filter((r) => r.c.running).length)}</div>
    <div class="tui-footer-group">${taskSummary || label(tasksLabel() + ' ' + m.activeTaskCount)}</div>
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

function syncControls(s) {
  if (!s.localRuntimeId) return ''
  const en = english()
  const cfg = s.syncConfig || { mode: 'off' }
  const target = s.hosts?.find(h => h.id === cfg.targetEnvId)
  const option = (mode, text, id = '') => button('sync-location', text, {
    small: true, radio: true, title: text, data: { mode, id },
    pressed: cfg.mode === mode && (!id || cfg.targetEnvId === id)
  })
  let status = ''
  const count = s.syncStatus?.split(' · ')[1]
  if (s.syncStatus?.startsWith('Ready'))
    status = en ? `Synced · ${count} device${count === '1' ? '' : 's'}` : `已同步 · ${count} 台设备`
  else if (s.syncStatus === 'Setup' && target)
    status = en ? `Click "This Mac" once in @${target.name} Panel Sync` : `请先在 @${target.name} 的面板同步中点一次「本机」`
  else if (s.syncStatus === '128 KB')
    status = en ? 'Sync paused · 128 KB limit' : '同步暂停 · 128 KB 上限'
  else if (cfg.mode !== 'off')
    status = cfg.mode === 'client' && (!target || target.offline)
      ? (en ? 'Computer unavailable' : '电脑暂时离线') : (en ? 'Waiting to sync…' : '等待同步…')
  return `<section class="tui-sync">
    <strong>${en ? 'PANEL SYNC' : '跨设备面板同步'}</strong>
    <small>${en ? 'Keep watched sessions, pins, read state, and tasks in sync across Macs' : '让多台电脑的盯盘、置顶、已读与任务排期保持一致'}</small>
    <div class="tui-host-filter">${option('off', en ? 'Off' : '关闭')}${option('hub', en ? 'This Mac' : '本机')}${(s.hosts || []).map(h => option('client', '@' + h.name, h.id)).join('')}</div>
    ${status ? `<div><small>${esc(status)}</small>${['Setup', 'Pending'].includes(s.syncStatus) ?
      button('sync-retry', en ? 'Retry' : '重试', { small: true }) : ''}</div>` : ''}
  </section>`
}

function pickerHosts(s, m) {
  const en = english()
  const chip = (id, name) => button('scan-host', name, {
    small: true, title: name, pressed: (m.host || '') === id, data: { id }
  })
  const h = s.hosts?.find(x => x.id === m.host)
  const failed = h?.offline || h?.scanError
  const loading = h && (h.loading || (m.requesting && !failed))
  const status = loading ? (en ? 'Loading @' : '正在读取 @') + h.name + '…'
    : failed ? (en ? 'Chat list unavailable or incomplete' : '会话列表读取失败或不完整')
    : s.discoveryFailed || (m.host && !h) ? (en ? 'Host list unavailable' : '主机列表读取失败') : ''
  const retry = failed ? button('scan-host', en ? 'Retry' : '重试', { small: true, data: { id: h.id } })
    : button('refresh', en ? 'Retry' : '重试', { small: true })
  return (s.hosts?.length ? `<div class="tui-host-filter">${chip('', en ? 'Local' : '本机')}${s.hosts.map(x => chip(x.id, '@' + x.name)).join('')}</div>` : '') +
    (status ? `<div class="picker-host" role="status"><span>${esc(status)}</span>${loading ? '' : retry}</div>` : '')
}

function onSelectedHost(c) {
  const s = state.snapshot
  const id = state.modal?.host
  if (!id) return !c.runtimeId || !s.localRuntimeId || c.runtimeId === s.localRuntimeId
  return !!c.runtimeId && c.runtimeId === s.hosts?.find(h => h.id === id)?.runtimeId
}

function releasePicker() {
  const id = state.modal?.host
  if (id) void window.orca.plugin.request('hub.act', { kind: 'environment', id, enabled: false }).catch(() => {})
}

function refreshPicker() {
  const m = state.modal
  if (!m || !['task', 'picker'].includes(m.kind)) return
  const bar = els.modal.querySelector('#picker-hosts')
  if (!bar) return
  bar.innerHTML = pickerHosts(state.snapshot, m)
  if (m.kind === 'task') {
    const select = els.modal.querySelector('#modal-binding')
    if (select) {
      const options = bindingOptions(state.snapshot, m.draft)
      if (m.lastSelect !== select || m.lastOptions !== options) {
        select.innerHTML = options
        m.lastSelect = select
        m.lastOptions = options
      }
    }
    return
  }
  const results = els.modal.querySelector('#results')
  if (!results) return
  const scroll = results.scrollTop
  m.query = els.modal.querySelector('#query')?.value ?? ''
  results.innerHTML = pickerRows(m.query)
  results.scrollTop = scroll
}

function bindingOptions(s, d) {
  const key = d.binding && bindingKey(d.binding)
  const rows = s.sessions.filter(onSelectedHost)
  if (key && !rows.some(c => bindingKey(c) === key))
    rows.unshift(lookupSession(s.sessions, d.binding) || { ...d.binding, title: d.binding.chatId })
  return `<option value="-" ${!key ? 'selected' : ''}>${tr('无绑定（独立任务）')}</option>` +
    rows.map(c => `<option value="${esc(bindingKey(c))}" ${key === bindingKey(c) ? 'selected' : ''}>[${esc(envLabel(c) + c.botName)}] ${esc(c.title)}</option>`).join('')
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
      ${field(english() ? 'Work hours' : '工作时间', `<div class="hub-hours">${input('work-start', 'start', m.start, '14', 'type="number" min="0" max="23"')}–${input('work-end', 'end', m.end, '22', 'type="number" min="1" max="24"')}</div>`)}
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
      ${syncControls(s)}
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
      <div id="picker-hosts">${pickerHosts(s, m)}</div>
      ${input('query', 'query', m.query || '', tr('搜索 Bot、标题或摘要…'))}
      <div class="tui-modal-body" id="results">${pickerRows(m.query || '')}</div></div>`
    return
  }
  if (m.kind === 'rules') {
    els.modal.innerHTML = renderRules(m, s)
    return
  }

  const task = m.taskId ? s.tasks.find((t) => t.id === m.taskId) : null
  const d = m.draft
  const options = slots(s.now, s.settings, !!d.binding)
  if (!options.some((o) => o.id === d.targetSlot))
    d.targetSlot = task && task.targetAt && !m.changed ? undefined : options[0].id
  const bindings = `<div id="picker-hosts">${pickerHosts(s, m)}</div>
    <select id="modal-binding" class="ui-input" name="binding">${bindingOptions(s, d)}</select>`
  els.modal.innerHTML = `
    <form class="tui-modal" id="task-modal-form" role="dialog" aria-modal="true" aria-label="${task ? tr('编辑任务') : tr('新建任务')}">
      ${modalHeader(task ? tr('编辑任务') : tr('新建任务'), task ? 'edit' : 'plus')}
      <div class="tui-modal-body">
        ${m.error ? `<div class="tui-banner">${glyph('alert')}${esc(m.error)}</div>` : ''}
        ${field(
          tr('任务标题'),
          input('modal-title', 'title', d.title, tr('输入任务标题…'), 'maxlength="120"'),
          'modal-title'
        )}
        ${field(tr('优先级'), segment('modal-priority', tr('优先级'), priorityOptions, d.priority, 'priority'))}
        ${field(tr('绑定跨 Bot 会话'), bindings, 'modal-binding')}
        ${field(tr('目标时间'), `<div class="hub-slots">${options.map((o) => button('slot', o.label, { small: true, pressed: d.targetSlot === o.id, data: { slot: o.id } })).join('')}</div>`, '', !d.targetSlot && task?.targetAt ? formatClock(task.targetAt) : '')}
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
    case 'scan-host': {
      const m = state.modal
      const id = el.dataset.id
      const prior = m.host
      m.host = id
      m.requesting = !!id
      refreshPicker()
      if (!id && !prior) return
      return runAction({ kind: 'environment', id: id || prior, enabled: !!id }).then(() => {
        if (state.modal !== m || m.host !== id) return
        m.requesting = false
        refreshPicker()
      })
    }
    case 'sync-retry':
    case 'sync-location': {
      const retry = action === 'sync-retry'
      const mode = retry ? s.syncConfig.mode : el.dataset.mode
      const targetEnvId = retry ? s.syncConfig.targetEnvId : el.dataset.id || null
      return runAction({ kind: 'mirror', mode, targetEnvId }).then(() => {
        if (state.modal?.kind === 'rules') renderModal()
      })
    }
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
      renderFooter()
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
        binding: fromButton(el)
      })
    case 'to-watch':
      state.expandedOpsId = ''
      state.filter = 'all'
      return runAction({ kind: action, id: el.dataset.id })
    case 'toggle-pin':
      return runAction({
        kind: action,
        binding: fromButton(el)
      })
    case 'plan':
      return openTaskModal(null, fromButton(el))
    case 'dismiss-decision':
      clearDrafts(el.dataset.key)
      if (state.tray === el.dataset.key) state.tray = ''
      return runAction({ kind: action, binding: decodeKey(el.dataset.key), sig: el.dataset.sig })
    case 'status': {
      const { key } = el.dataset
      if (state.sending.has(key) || state.receipts.has(key)) return
      state.sending.add(key)
      return runAction({
        kind: action,
        binding: decodeKey(key),
        ...(el.dataset.task ? { taskId: el.dataset.task } : {})
      }).finally(() => {
        state.sending.delete(key)
        renderViewport()
      })
    }
    case 'check':
      return runAction({
        kind: action,
        id: el.dataset.id,
        item: el.dataset.item,
        done: el.dataset.done === 'true'
      })
    case 'replan':
      return runAction({ kind: action, id: el.dataset.id })
    case 'watch':
    case 'dismiss':
      state.filter = 'all'
      return runAction({ kind: action, binding: fromButton(el) }, { closeModal: true })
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
      const draft = state.answers.get(key)
      if (!draft?.other?.[i]) return
      const { choices, other } = draft
      if (multi !== 'true') other[i].selected = false
      const old = Array.isArray(choices?.[i]) ? choices[i] : []
      choices[i] = old.includes(+j)
        ? old.filter((x) => x !== +j)
        : multi === 'true'
          ? [...old, +j]
          : [+j]
      renderViewport(el)
      return
    }
    case 'submit-answer': {
      const { key } = el.dataset
      if (state.sending.has(key) || s.sent?.includes(key)) return
      const [session, eventId, sig] = JSON.parse(key)
      const binding = decodeKey(session)
      const draft = state.answers.get(key)
      if (
        !draft ||
        (sig && lookupSession(s.sessions, binding)?.decisionSig !== sig) ||
        !canSubmitAnswer(draft)
      )
        return
      const { choices, note } = draft
      state.sending.add(key)
      renderViewport()
      return runAction({
        kind: 'decide',
        binding,
        eventId,
        choices: draft.other.map((_, i) => (Array.isArray(choices?.[i]) ? [...choices[i]] : [])),
        other: draft.other.map((o) => (o.selected ? o.text.trim() : '')),
        note
      }).finally(() => {
        state.sending.delete(key)
        renderViewport()
      })
    }
    case 'set-bucket-filter':
      state.bucketFilter = el.dataset.bucket
      renderFooter()
      renderViewport()
      return
    case 'toggle-high-priority':
      state.p0p1Only = !state.p0p1Only
      renderFooter()
      renderViewport()
      return
    case 'reset-task-filters':
      state.bucketFilter = 'all'
      state.p0p1Only = false
      renderFooter()
      renderViewport()
      return
    case 'set-sort':
      return runAction({ kind: 'task-sort', mode: el.dataset.mode })
    case 'set-group':
      return runAction({ kind: 'task-group', mode: el.dataset.mode })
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
    case 'move-task':
      return moveTask(el.dataset.id, Number(el.dataset.dir))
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
        binding: fromButton(el)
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
      const { start, end } = state.modal
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end > 24 ||
        start >= end
      ) {
        state.modal.error = english()
          ? 'Use whole hours, 0 ≤ start < end ≤ 24'
          : '请输入整数小时，0 ≤ 开始 < 结束 ≤ 24'
        return renderModal()
      }
      const n = Number(state.modal.timeout)
      if (!Number.isSafeInteger(n) || n < 1) {
        state.modal.error = tr('超时催办间隔需为正整数分钟')
        return renderModal()
      }
      return runAction(
        { kind: 'rule', start, end, priority: 'P0', rule: { ...s.rules.P0, timeoutMinutes: n } },
        { closeModal: true }
      )
    }
    case 'modal-priority':
      if (state.modal?.kind === 'task') {
        state.modal.draft.priority = el.dataset.priority
        renderModal()
      }
      return
    case 'slot':
      state.modal.draft.targetSlot = el.dataset.slot
      state.modal.changed = true
      return renderModal()
    case 'modal-delete':
      if (state.modal?.kind === 'task' && state.modal.taskId) {
        return runAction({ kind: 'delete', id: state.modal.taskId }, { closeModal: true })
      }
      return
  }
}

// Keep native IME pre-edit and selection intact. Keyboard focus still follows Tab.
els.modal.addEventListener('mousedown', (event) => {
  if (event.button === 0 && document.activeElement?.id === 'query' &&
      event.target.closest('[data-action="scan-host"], [data-action="refresh"]'))
    event.preventDefault()
})

document.addEventListener('click', (event) => {
  if (event.target === els.modal) {
    closeModal()
    return
  }
  const btn = event.target.closest('[data-action]')
  if (!btn) return
  if (btn.dataset.action === 'dismiss-decision') event.stopPropagation?.()
  if (btn.dataset.action === 'other') {
    const input = btn.querySelector('input')
    const toggle = btn.querySelector('button')
    const uncheck =
      btn.dataset.multi === 'true' &&
      toggle.contains(event.target) &&
      toggle.getAttribute('aria-pressed') === 'true'
    selectOther(input, !uncheck)
    if (!uncheck && event.target !== input) input.focus()
    return
  }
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
  if (e.key !== 'Enter' || e.isComposing || state.composing || e.keyCode === 229) return
  const { reply, answer, action, key } = e.target.dataset
  const option = action === 'choose'
  if (!reply && !answer && !option) return
  // Even a repeated or modified Enter must not synthesize a second option click.
  if (option) e.preventDefault()
  if (e.shiftKey || e.altKey || (e.ctrlKey && e.metaKey)) return
  e.preventDefault()
  if (e.repeat) return
  if (reply) return void sendReply(reply)
  e.stopPropagation()
  const submit = e.target
    .closest('.ui-decision-body')
    .querySelector('[data-action="submit-answer"]')
  if (submit && !submit.disabled && submit.dataset.key === (answer || key))
    void handleAction(submit)
})
els.viewport.addEventListener('input', ({ target }) => {
  if (target.matches?.('.ui-autogrow textarea'))
    target.parentElement.dataset.replicatedValue = target.value
  if (target.dataset.reply) state.drafts.set(target.dataset.reply, target.value)
  if (target.dataset.answer) {
    const draft = state.answers.get(target.dataset.answer)
    if (!draft) return
    const { i } = target.dataset
    if (i === undefined) draft.note = target.value
    else {
      draft.other[i].text = target.value
      if (target.value.trim()) selectOther(target, true)
    }
    updateSubmit(target, draft)
  }
})

els.modal.addEventListener('input', (event) => {
  if (!state.modal) return
  const target = event.target
  if (target.name === 'query') {
    els.modal.querySelector('#results').innerHTML = pickerRows(target.value)
    return
  }
  if (state.modal.kind === 'rules' && ['start', 'end'].includes(target.name))
    state.modal[target.name] = target.value === '' ? NaN : Number(target.value)
  if (state.modal.kind === 'rules' && target.name === 'timeout') {
    state.modal.timeout = target.value
    return
  }
  if (state.modal.kind === 'task') {
    if (target.name === 'title') state.modal.draft.title = target.value
  }
})

els.modal.addEventListener('change', (event) => {
  if (state.modal?.kind !== 'task' || !state.snapshot) return
  const target = event.target
  if (target.name === 'binding') {
    const val = target.value
    const found = state.snapshot.sessions.find((c) => bindingKey(c) === val)
    state.modal.draft.binding = found ? decodeKey(bindingKey(found)) : null
    renderModal()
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
    task
  })
  if (result.error) {
    state.modal.error = tr(result.error)
    renderModal()
    return
  }
  if (result.changes.targetSlot === undefined) delete result.changes.targetSlot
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
      void window.orca.plugin.request('hub.sync', { picker: state.modal?.host || '' }).catch(() => {})
  }
  document.addEventListener?.('visibilitychange', syncHost)
  window.addEventListener?.('focus', syncHost)
  window.addEventListener?.('pagehide', releasePicker)
  window.setInterval?.(syncHost, 4500)
  window.orca?.plugin?.on?.('hub.changed', (snapshot) => {
    state.snapshot = snapshot
    state.loading = false
    renderAll({ preserveModal: Boolean(state.modal) })
    refreshPicker()
    if (state.modal?.kind === 'rules') {
      const section = els.modal.querySelector?.('.tui-sync')
      if (section) section.outerHTML = syncControls(snapshot)
    }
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
