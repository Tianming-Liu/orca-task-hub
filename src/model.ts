// @ts-ignore Share the panel's deduplication and automatic watch window.
import { activeRows, groupTasks } from './panel-view.js'
import { translate } from './i18n'
import {
  DEFAULT_SETTINGS,
  bindingKey,
  buckets,
  priorities,
  unread,
  type Action,
  type Binding,
  type Session,
  type State,
  type Task
} from './protocol'

export function lookup(sessions: Session[], b?: Binding | null) {
  return (b && sessions.find((c) => bindingKey(c) === bindingKey(b))) || undefined
}

export function apply(state: State, action: Action, sessions: Session[], now: number) {
  const tasks = state.tasks
  function removeTask(task?: Task) {
    if (!task) return
    state.tasks = tasks.filter((t) => t !== task)
    if (state.mirror) (state.removedTasks ??= []).push(task.id)
  }
  const next = () => Math.max(0, ...tasks.map((t) => t.order)) + 1
  const create = (source: Task['source'], title: string): Task => ({
    id: state.localRuntimeId
      ? [now, state.localRuntimeId.slice(0, 8), (state.seq = (state.seq ?? 0) + 1)].join('-')
      : now + '-' + next(),
    title,
    source,
    priority: 'P1',
    bucket: 'today',
    order: next()
  })
  switch (action.kind) {
    case 'task-sort':
      state.settings = {
        ...DEFAULT_SETTINGS,
        ...state.settings,
        taskSort: action.mode === 'manual' ? 'manual' : 'smart'
      }
      return
    case 'task-group':
      state.settings = {
        ...DEFAULT_SETTINGS,
        ...state.settings,
        taskGroup: action.mode === 'priority' ? 'priority' : 'schedule'
      }
      return
    case 'language':
      state.settings = {
        ...DEFAULT_SETTINGS,
        ...state.settings,
        language: action.language === 'en' ? 'en' : 'zh'
      }
      return
    case 'environment':
      ;(state.environments ??= {})[action.id] = { enabled: action.enabled }
      return
    case 'mirror':
      state.syncConfig = { mode: action.mode, targetEnvId: action.targetEnvId }
      return
    case 'reply-session':
    case 'decide':
      return
    case 'toggle-pin': {
      const key = bindingKey(action.binding)
      const task = tasks.find((t) => !t.done && t.binding && bindingKey(t.binding) === key)
      const watch = state.watches?.find((w) => bindingKey(w) === key)
      if (task) task.pinned = !task.pinned
      else if (watch?.auto && watch.pinned)
        state.watches = state.watches?.filter((w) => w !== watch)
      else if (watch) watch.pinned = !watch.pinned
      else {
        const c = lookup(sessions, action.binding)
        if (!c) throw Error('会话不可用')
        ;(state.watches ??= []).push({
          ...action.binding,
          title: c.title,
          pinned: true,
          auto: true
        })
      }
      delete state.dismissedAutoSignatures?.[key]
      delete state.ignoredAtActivityMs?.[key]
      return
    }
    case 'watch':
    case 'dismiss':
    case 'plan': {
      const c = lookup(sessions, action.binding)
      const key = bindingKey(action.binding)
      if (action.kind !== 'plan')
        state.watches = (state.watches ?? []).filter((w) => bindingKey(w) !== key)
      if (action.kind === 'dismiss') {
        for (const task of tasks) {
          if (!task.done && task.binding && bindingKey(task.binding) === key)
            apply(state, { kind: 'edit', id: task.id, edit: { binding: null } }, sessions, now)
        }
        if (c) {
          ;(state.dismissedAutoSignatures ??= {})[key] = activity(c)
          ;(state.ignoredAtActivityMs ??= {})[key] = c.lastActivityAt
        }
        return
      }
      if (!c) throw Error('会话不可用')
      delete state.dismissedAutoSignatures?.[key]
      delete state.ignoredAtActivityMs?.[key]
      if (tasks.some((t) => !t.done && t.binding && bindingKey(t.binding) === key)) return
      const binding = {
        ...(c.runtimeId ? { runtimeId: c.runtimeId } : {}),
        botName: c.botName,
        chatId: c.chatId
      }
      if (action.kind === 'watch') (state.watches ??= []).push({ ...binding, title: c.title })
      else apply(state, { kind: 'create', edit: { title: c.title, binding } }, sessions, now)
      return
    }
    case 'follow':
      state.follow = action.value
      return
    case 'rule':
      if (
        !priorities.includes(action.priority) ||
        !Number.isSafeInteger(action.rule.timeoutMinutes) ||
        action.rule.timeoutMinutes < 1
      )
        throw Error('规则无效')
      state.rules[action.priority] = action.rule
      return
    case 'pin':
    case 'unpin': {
      const existing = tasks.find(
        (t) =>
          t.source === 'bot-session' &&
          t.binding &&
          bindingKey(t.binding) === bindingKey(action.binding)
      )
      if (action.kind === 'unpin') removeTask(existing)
      else if (!existing) {
        const c = lookup(sessions, action.binding)
        if (!c) throw Error('找不到会话')
        tasks.push({
          ...create('bot-session', c.title),
          binding: {
            ...(c.runtimeId ? { runtimeId: c.runtimeId } : {}),
            botName: c.botName,
            chatId: c.chatId
          },
          lastReadSignature: c.replySignature
        })
      }
      return
    }
    case 'toggle-unread':
    case 'read-session':
    case 'open-session': {
      const c = lookup(sessions, action.binding)
      if (c) {
        const key = bindingKey(c)
        if (action.kind === 'toggle-unread' && !state.manualUnread?.[key]) {
          const task = tasks.find((t) => !t.done && t.binding && bindingKey(t.binding) === key)
          const baseline = task ? task.lastReadSignature : state.reads?.[key]
          if (!c.replySignature || baseline === c.replySignature) {
            ;(state.manualUnread ??= {})[key] = true
            ;(state.manualUnreadAt ??= {})[key] = now
            return
          }
        }
        delete state.manualUnread?.[key]
        delete state.manualUnreadAt?.[key]
        delete state.unreadWhileActive?.[key]
        const reads = (state.reads ??= {})
        reads[key] = c.replySignature
        for (const task of tasks) {
          if (task.binding && bindingKey(task.binding) === bindingKey(action.binding)) {
            task.lastReadSignature = c.replySignature
          }
        }
      }
      return
    }
    case 'move': {
      const { direction, id } = action
      // Older panels sent only the clicked group.
      const visibleGroups = 'visibleGroups' in action ? action.visibleGroups : [action.visibleIds]
      if (!Array.isArray(visibleGroups) || (direction !== -1 && direction !== 1)) return false
      const field = state.settings?.taskGroup === 'priority' ? 'priority' : 'bucket'
      const open = new Map(tasks.filter((t) => !t.done).map((t) => [t.id, t]))
      const groups = new Map<string, Task[]>()
      const seen = new Set<string>()
      // Validate the whole rendered snapshot before changing any order, including other groups.
      for (const ids of visibleGroups) {
        if (!Array.isArray(ids) || !ids.length) return false
        const key = open.get(ids[0])?.[field]
        if (!key || groups.has(key)) return false
        const list: Task[] = []
        for (const taskId of ids) {
          const task = open.get(taskId)
          if (!task || task[field] !== key || seen.has(taskId)) return false
          seen.add(taskId)
          list.push(task)
        }
        groups.set(key, list)
      }
      const task = open.get(id)
      if (!task) return false
      const list = groups.get(task[field])
      if (!list) return false
      const index = list.indexOf(task)
      const target = index + direction
      if (index < 0 || !list[target]) return false
      ;[list[index], list[target]] = [list[target], list[index]]

      // Switching to manual freezes every visible group in its own existing order slots.
      for (const items of groups.values()) {
        if (items !== list && state.settings?.taskSort === 'manual') continue
        const slots = items.map((t) => t.order).sort((a, b) => a - b)
        // Legacy per-bucket ties need fresh slots. Never renumber filtered-out tasks.
        if (new Set(slots).size !== slots.length) {
          const start = next()
          items.forEach((t, i) => (t.order = start + i))
        } else {
          items.forEach((t, i) => (t.order = slots[i]))
        }
      }
      state.settings = { ...DEFAULT_SETTINGS, ...state.settings, taskSort: 'manual' }
      return true
    }
    case 'reorder':
      groupTasks(tasks, 'bucket', {}, sessions, now).allActive.forEach(
        (task: Task, i: number) => (task.order = i + 1)
      )
      return
    case 'refresh':
      return
  }
  const t = action.kind === 'create' ? create('manual', '') : tasks.find((t) => t.id === action.id)
  if (!t) throw Error('任务不存在')
  switch (action.kind) {
    case 'to-watch': {
      if (!t.binding || t.done) throw Error('任务无效')
      const key = bindingKey(t.binding)
      if (
        tasks.some(
          (other) =>
            other !== t && !other.done && other.binding && bindingKey(other.binding) === key
        )
      )
        throw Error('任务无效')
      const title = lookup(sessions, t.binding)?.title || t.title
      removeTask(t)
      state.watches = [
        ...(state.watches ?? []).filter((w) => bindingKey(w) !== key),
        { ...t.binding, title, ...(t.pinned ? { pinned: true } : {}) }
      ]
      delete state.dismissedAutoSignatures?.[key]
      delete state.ignoredAtActivityMs?.[key]
      if (t.lastReadSignature != null) (state.reads ??= {})[key] = t.lastReadSignature
      return
    }
    case 'delete':
      removeTask(t)
      return
    case 'read':
    case 'open': {
      if (t.binding) apply(state, { kind: 'read-session', binding: t.binding }, sessions, now)
      return
    }
    case 'create':
    case 'edit': {
      const e = action.edit
      if (e.title !== undefined) {
        if (t.source === 'bot-session') t.alias = e.title.trim()
        else t.title = e.title.trim()
      }
      if (
        !t.title ||
        (e.priority && !priorities.includes(e.priority)) ||
        (e.bucket && !buckets.includes(e.bucket))
      )
        throw Error('任务无效')
      if (e.priority) t.priority = e.priority
      if (e.bucket && e.bucket !== t.bucket) {
        t.bucket = e.bucket
        t.order = next()
      }
      if (e.notes !== undefined) t.notes = e.notes.trim()
      if (e.done !== undefined) {
        if (t.done && !e.done) t.order = next()
        t.done = e.done
      }
      if (
        e.binding !== undefined &&
        (e.binding && bindingKey(e.binding)) !== (t.binding && bindingKey(t.binding))
      ) {
        const c = lookup(sessions, e.binding)
        if (e.binding && !c) throw Error('会话不可用')
        if (t.source === 'bot-session') {
          t.source = 'manual'
          t.title = t.alias || t.title
          delete t.alias
        }
        delete t.pinned
        if (c && state.watches?.some((w) => w.pinned && bindingKey(w) === bindingKey(c)))
          t.pinned = true
        if (c)
          t.binding = {
            ...(c.runtimeId ? { runtimeId: c.runtimeId } : {}),
            botName: c.botName,
            chatId: c.chatId
          }
        else delete t.binding
        t.lastReadSignature = c?.replySignature ?? ''
        delete t.lastNotifiedSignature
        delete t.pendingSince
      }
      for (const k of ['targetAt', 'reminderAt'] as const) {
        if (e[k] !== undefined && e[k] !== t[k]) {
          if (e[k] !== null && !Number.isFinite(e[k])) throw Error('时间无效')
          t[k] = e[k]
          if (t.notifiedDue) delete t.notifiedDue[k]
        }
      }
      if (t.binding && !t.done && state.watches)
        state.watches = state.watches.filter((w) => bindingKey(w) !== bindingKey(t.binding!))
      if (action.kind === 'create') tasks.push(t)
    }
  }
}

// Compare every sibling against the same previous workspace sample.
export function syncReads(state: State, current: Session[], previous: Session[], now: number) {
  const before = state.hostStates ?? {}
  const hosts = { ...before }
  const old = new Map(previous.map((c) => [bindingKey(c), c]))
  for (const c of current) {
    const { worktreeId: id, hostActive: active, hostUnread: badge } = c
    if (!id || c.envOffline || c.stale || active == null || badge == null) continue
    const hostKey = c.runtimeId ? JSON.stringify([c.runtimeId, id]) : id
    hosts[hostKey] = { active, unread: badge }
    const key = bindingKey(c)
    const task = state.tasks.find((t) => !t.done && t.binding && bindingKey(t.binding) === key)
    const baseline = task ? task.lastReadSignature : state.reads?.[key]
    const manual = state.manualUnread?.[key]
    if (!manual && (!c.replySignature || c.replySignature === baseline)) {
      delete state.unreadWhileActive?.[key]
      continue
    }
    const prev = before[hostKey]
    const entered = prev?.active === false && active
    const cleared = prev?.unread === true && !badge
    const protectedReply = state.unreadWhileActive?.[key]
    const asked = protectedReply && protectedReply.asked !== c.lastAsked
    if (!entered && !cleared && !asked) {
      if (manual && now - (state.manualUnreadAt?.[key] ?? -Infinity) < 5000) continue
      if (protectedReply?.signature === c.replySignature) continue
      delete state.unreadWhileActive?.[key]
      if (!manual && active && !badge && old.get(key)?.replySignature !== c.replySignature) {
        ;(state.unreadWhileActive ??= {})[key] = { signature: c.replySignature, asked: c.lastAsked }
        continue
      }
      if (badge && !active) continue
    }
    apply(state, { kind: 'read-session', binding: c }, [c], now)
  }
  if (Object.keys(hosts).length) state.hostStates = hosts
}

export const activity = (c: Session) => JSON.stringify([c.replySignature, c.needs?.key, c.running])

export function evaluate(state: State, sessions: Session[], now: number) {
  const tr = (text: string) => translate(state.settings?.language, text)
  for (const c of sessions) {
    const key = bindingKey(c)
    const dismissed = state.dismissedAutoSignatures?.[key]
    if (
      !c.stale &&
      !c.envOffline &&
      dismissed &&
      c.lastActivityAt > (state.ignoredAtActivityMs?.[key] ?? 0)
    ) {
      const [reply, needs] = JSON.parse(dismissed)
      if ((c.replySignature && reply !== c.replySignature) || (c.needs && needs !== c.needs.key)) {
        delete state.dismissedAutoSignatures![key]
        delete state.ignoredAtActivityMs?.[key]
      }
    }
  }
  const notices: { title: string; body: string }[] = []
  const auth = sessions.filter((c) => c.permissionBlocked && !c.envOffline)
  for (const c of auth) {
    if (!state.authNotified?.includes(bindingKey(c)))
      notices.push({
        title: '◆ ' + tr('待授权') + ' · ' + c.botName,
        body: [c.title, c.toolName].filter(Boolean).join(' · ')
      })
  }
  // An empty startup snapshot carries no evidence of a resolved approval.
  if (auth.length) state.authNotified = auth.map(bindingKey)
  else if (sessions.length) delete state.authNotified
  let p0 = 0,
    hasDue = false,
    due = 0,
    today = 0
  for (const t of state.tasks) {
    const c = lookup(sessions, t.binding)
    if (c && t.source === 'bot-session') t.title = c.title
    if (t.done) {
      delete t.pendingSince
      continue
    }
    const p = t.priority
    const rule = state.rules[p]
    const fresh = (c && state.manualUnread?.[bindingKey(c)]) || unread(t, c)
    const reasons: string[] = []
    if (t.bucket === 'today') today++
    const times = (['reminderAt', 'targetAt'] as const).filter((k) => t[k] != null && t[k]! <= now)
    if (times.length) hasDue = true
    if (p !== 'P3') {
      if (p === 'P0' && (fresh || c?.needs || times.length)) p0++
      if (times.length) due++
    }
    if (!rule.enabled) {
      delete t.pendingSince
      continue
    }
    if (c && !c.stale && !c.envOffline) {
      const question = (p === 'P0' || p === 'P1') && c.needs?.key
      const reply = p === 'P0' && unread(t, c) && c.replySignature
      const signature = JSON.stringify([question || '', reply || ''])
      if (question || reply) {
        const old = t.lastNotifiedSignature
        if (old !== signature) {
          const [prevQ, prevR] = old ? JSON.parse(old) : []
          if (question && question !== prevQ) reasons.push('待拍板')
          if (reply && reply !== prevR) reasons.push('未读')
          t.lastNotifiedSignature = signature
        }
      } else delete t.lastNotifiedSignature
      if (p === 'P0' && (question || reply)) {
        if (t.pendingSince === undefined || (question && question !== t.pendingKey)) {
          t.pendingKey = question || ''
          t.pendingSince = now
          delete t.lastEscalatedAt
        } else if (
          t.lastEscalatedAt === undefined &&
          now - t.pendingSince >= rule.timeoutMinutes * 60000
        ) {
          reasons.push('超时催办')
          t.lastEscalatedAt = now
        }
        if (!question) delete t.pendingKey
      } else delete t.pendingSince
    }
    for (const k of times) {
      if ((p === 'P3' && k === 'targetAt') || t.notifiedDue?.[k] === t[k]) continue
      reasons.push(k === 'targetAt' ? '目标到期' : '回看到期')
      t.notifiedDue ??= {}
      t.notifiedDue[k] = t[k]!
    }
    if (reasons.length) {
      t.lastNotifiedAt = now
      notices.push({
        title: '[' + p + '] ' + (t.alias || t.title),
        body: reasons.map(tr).join(' · ')
      })
    }
  }
  const rows = activeRows({ ...state, sessions, now })
  const needs = rows.filter((row: { hasDecision: boolean }) => row.hasDecision).length
  const replies = rows.filter(
    ({ fresh, task }: { fresh: boolean; task?: Task }) => fresh && task?.priority !== 'P3'
  ).length
  const parts = [
    auth.length && '◆ ' + tr('授权') + ' ' + auth.length,
    p0 && 'P0:' + p0,
    needs && tr('待拍板') + ' ' + needs,
    replies && tr('未读') + ' ' + replies,
    due && tr('到期') + ' ' + due
  ].filter(Boolean)
  return {
    notices,
    urgent:
      hasDue ||
      rows.some(
        (row: { interventionLevel: 'none' | 'block' | 'focus' }) => row.interventionLevel !== 'none'
      ),
    summary: 'TASK HUB · ' + (parts.join(' · ') || tr('今日') + ' ' + today)
  }
}
