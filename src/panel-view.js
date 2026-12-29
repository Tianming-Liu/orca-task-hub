import { bindingKey } from './keys.js'
export { bindingKey }
import { stripEnvelope } from './envelope.js'

export const PRIORITIES = ['P0', 'P1', 'P2', 'P3']
export const BUCKETS = ['today', 'active', 'later']

export const BUCKET_LABELS = {
  today: '今日聚焦',
  active: '进行中',
  later: '稍后'
}

export const BUCKET_SHORT_LABELS = {
  today: '今日',
  active: '进行',
  later: '稍后'
}

export const REMINDER_PRESETS = [
  { key: '30', label: '30m', mins: 30 },
  { key: '120', label: '2h', mins: 120 }
]

export const TARGET_PRESETS = [12, 18, 22]

export const TIMEOUT_PRESETS = [15, 30, 60]

export const RULE_NAMES = {
  P0: '紧急主线',
  P1: '今日重点',
  P2: '常规跟进',
  P3: '低优后台'
}

export const RULE_NOTES = {
  P0: '拍板/未读即弹 · 超时催办',
  P1: '待拍板与到期提醒',
  P2: '目标与回看到期提醒',
  P3: '静音免扰 · 仅回看到期'
}

export function lookupSession(sessions, binding) {
  if (!binding) return undefined
  const key = bindingKey(binding)
  return sessions.find((s) => bindingKey(s) === key)
}

export function isTaskUnread(task, session) {
  return Boolean(session?.replySignature && session.replySignature !== task.lastReadSignature)
}

export function cleanSnippet(text, maxLen = 140) {
  if (!text) return ''
  const cleaned = stripEnvelope(String(text))
    .replace(/^\[Task Hub (?:decision|拍板) item#[^\]]+\]\s*/i, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#+\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= maxLen) return cleaned
  return cleaned.slice(0, maxLen - 1) + '…'
}

export function formatAge(ts, now) {
  if (!ts || !Number.isFinite(ts)) return '—'
  const diffMin = Math.max(0, Math.floor((now - ts) / 60000))
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin}m`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h`
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay}d`
}

export function formatDue(at, now, kind) {
  const prefix = kind === 'targetAt' ? '目标' : '回看'
  if (at <= now) return { text: `${prefix}已到期`, overdue: true }
  const mins = Math.ceil((at - now) / 60000)
  if (mins < 60) return { text: `${prefix} ${mins}m`, overdue: false }
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return { text: `${prefix} ${hrs}h`, overdue: false }
  return { text: `${prefix} ${formatClock(at)}`, overdue: false }
}

export function formatClock(at) {
  const d = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatSyncTime(at) {
  if (!at || !Number.isFinite(at)) return '--:--'
  const d = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function parseLocalDateTime(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(text)) return Number.NaN
  const at = Date.parse(text.replace(' ', 'T'))
  if (!Number.isFinite(at) || formatClock(at) !== text.slice(5)) return Number.NaN
  return at
}

export function parsePositiveMinutes(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n <= 0 || n > 5256000) return Number.NaN
  return n
}

export function computeTelemetry(snapshot) {
  const tasks = snapshot?.tasks ?? []
  const sessions = snapshot?.sessions ?? []
  const now = snapshot?.now ?? Date.now()

  let p0 = 0
  let p0Urgent = 0
  let needs = 0
  let running = 0
  let unread = 0
  let reminders = 0
  let overdue = 0
  let todayCount = 0
  let activeTaskCount = 0

  for (const t of tasks) {
    if (t.done) continue
    activeTaskCount++
    if (t.bucket === 'today') todayCount++
    const c = lookupSession(sessions, t.binding)
    const fresh = (c && snapshot.manualUnread?.[bindingKey(c)]) || isTaskUnread(t, c)
    const hasDue = [t.reminderAt, t.targetAt].some((at) => at != null && at <= now)
    const hasScheduled = t.reminderAt != null || t.targetAt != null

    if (t.priority === 'P0') {
      p0++
      if (fresh || c?.needs || hasDue) p0Urgent++
    }
    if (c?.needs) needs++
    if (c?.running) running++
    if (t.priority !== 'P3' && fresh) unread++
    if (hasScheduled) reminders++
    if (hasDue) overdue++
  }

  let liveNeeds = 0
  let liveRunning = 0
  const botSet = new Set()
  for (const s of sessions) {
    botSet.add(JSON.stringify([s.runtimeId, s.botName]))
    if (s.needs) liveNeeds++
    if (s.running) liveRunning++
  }

  return {
    p0,
    p0Urgent,
    needs,
    running,
    unread,
    reminders,
    overdue,
    todayCount,
    activeTaskCount,
    sessionCount: sessions.length,
    botCount: botSet.size,
    liveNeeds,
    liveRunning
  }
}

export function matchesTask(t, { bucketFilter = 'all', p0p1Only = false }) {
  return (
    !t.done &&
    (bucketFilter === 'all' || t.bucket === bucketFilter) &&
    (!p0p1Only || t.priority === 'P0' || t.priority === 'P1')
  )
}

export function groupTasks(tasks, mode = 'bucket', filters = {}, sessions = [], now = Date.now()) {
  const { sortMode = 'smart' } = filters
  const allActive = tasks.filter((t) => !t.done)
  if (sortMode === 'manual') {
    allActive.sort((a, b) => a.order - b.order)
  } else {
    const byKey = new Map(sessions.map((c) => [bindingKey(c), c]))
    const ranks = new Map(
      allActive.map((t) => {
        const c = t.binding && byKey.get(bindingKey(t.binding))
        const urgent =
          c?.needs || c?.permissionBlocked || (t.reminderAt != null && t.reminderAt <= now)
        return [t, { urgent: urgent ? 1 : 0, activity: c?.lastActivityAt ?? 0 }]
      })
    )
    allActive.sort(
      (a, b) =>
        ranks.get(b).urgent - ranks.get(a).urgent ||
        a.priority.localeCompare(b.priority) ||
        (a.targetAt ?? Infinity) - (b.targetAt ?? Infinity) ||
        ranks.get(b).activity - ranks.get(a).activity ||
        a.order - b.order
    )
  }
  const active = allActive.filter((t) => matchesTask(t, filters))
  const done = tasks.filter((t) => t.done).sort((a, b) => a.order - b.order)
  const keys = mode === 'priority' ? PRIORITIES : BUCKETS
  const groups = keys
    .map((key) => ({
      key,
      label: mode === 'priority' ? key : BUCKET_LABELS[key],
      items: active.filter((t) => (mode === 'priority' ? t.priority === key : t.bucket === key))
    }))
    .filter((g) => g.items.length > 0)
  return { active, allActive, allActiveCount: allActive.length, done, groups }
}

export function detectReminderPreset(reminderAt, now = Date.now()) {
  if (reminderAt == null) return 'clear'
  const mins = Math.round((reminderAt - now) / 60000)
  if (mins > 0 && mins <= 50) return '30'
  if (mins > 50 && mins <= 180) return '120'
  return 'custom'
}

export function detectTargetPreset(targetAt) {
  if (targetAt == null) return 'clear'
  const d = new Date(targetAt)
  if (d.getMinutes() !== 0) return 'custom'
  const h = d.getHours()
  return TARGET_PRESETS.includes(h) ? String(h) : 'custom'
}

export function validateTaskForm({ draft, task, customMinutes, customDate, now = Date.now() }) {
  const changes = { ...draft }
  const isBotSession = task?.source === 'bot-session'
  if (!isBotSession && !String(changes.title || '').trim()) {
    return { error: '请填写任务标题' }
  }
  if (customMinutes && String(customMinutes).trim()) {
    const mins = parsePositiveMinutes(customMinutes)
    if (!Number.isFinite(mins)) {
      return { error: '回看提醒需为正整数分钟' }
    }
    changes.reminderAt = now + mins * 60000
  }
  if (customDate && String(customDate).trim()) {
    const at = parseLocalDateTime(customDate)
    if (!Number.isFinite(at)) {
      return { error: '目标时间格式：YYYY-MM-DD HH:mm' }
    }
    changes.targetAt = at
  }
  return { changes }
}

export function sessionMessage(session, notes) {
  return cleanSnippet(session?.lastSaid || notes || session?.lastAsked, 150)
}

export function decisionPrompt(item) {
  return cleanSnippet(item.decisions[0]?.question || item.text || item.gist || item.title)
}

// Both tabs and the worker use the same read receipts and decision acknowledgments.
export function cardState(s, c, task, pinned = !!task?.pinned) {
  const key = c && bindingKey(c)
  const fresh =
    !task?.done &&
    Boolean(s.manualUnread?.[key] || isTaskUnread(task || { lastReadSignature: s.reads?.[key] }, c))
  const items = c?.needs?.items
  const decisions = task?.done
    ? []
    : (items || []).filter((item) => !s.sent?.includes(JSON.stringify([key, item.eventId])))
  const hasDecision = !task?.done && (items ? decisions.length > 0 : !!c?.needs)
  const dueNow =
    !task?.done && [task?.reminderAt, task?.targetAt].some((at) => at != null && at <= s.now)
  const focusedUnread = fresh && (pinned || task?.priority === 'P0' || task?.priority === 'P1')
  const interventionLevel = c?.envOffline
    ? 'none'
    : hasDecision || (!task?.done && c?.permissionBlocked)
      ? 'block'
      : focusedUnread || dueNow
        ? 'focus'
        : 'none'
  return {
    c,
    task,
    fresh,
    pinned,
    decisions,
    hasDecision,
    dueNow,
    focusedUnread,
    interventionLevel
  }
}

export function activeRows(s) {
  if (!s) return []
  const sessions = new Map(s.sessions.map((c) => [bindingKey(c), c]))
  const rows = new Map()
  function add(binding, kind, task, pinned = false) {
    const key = bindingKey(binding)
    if (rows.has(key)) return
    const c = sessions.get(key) || {
      ...binding,
      stale: true,
      envOffline: Boolean(binding.runtimeId && binding.runtimeId !== s.localRuntimeId)
    }
    const card = cardState(s, c, task, pinned)
    rows.set(key, {
      ...card,
      kind,
      pending: card.interventionLevel !== 'none' || card.fresh || !!c.running
    })
  }
  for (const t of s.tasks) if (!t.done && t.binding) add(t.binding, 'task', t, t.pinned)
  for (const w of s.watches || []) add(w, 'watch', undefined, w.pinned)
  for (const c of sessions.values()) {
    if (c.permissionBlocked) add(c, 'watch')
    if (s.dismissedAutoSignatures?.[bindingKey(c)]) continue
    if (c.needs || c.running || c.lastActivityAt >= s.now - 12 * 3600000) add(c, 'watch')
  }
  return [...rows.values()].sort(
    (a, b) =>
      Number(!!b.c.permissionBlocked) - Number(!!a.c.permissionBlocked) ||
      Number(b.pinned) - Number(a.pinned) ||
      Number(!!b.c.needs) - Number(!!a.c.needs) ||
      Number(b.pending) - Number(a.pending) ||
      b.c.lastActivityAt - a.c.lastActivityAt
  )
}
