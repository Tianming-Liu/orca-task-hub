// @ts-ignore Shared with the HTML panel.
import { stripEnvelope } from './envelope.js'
// @ts-ignore Node 由 Orca 的 worker 提供，面板类型包不包含 Node 类型。
import { execFile } from 'node:child_process'
// @ts-ignore Node 由 Orca 的 worker 提供。
import { env } from 'node:process'
import {
  validSessionPart,
  validId,
  bindingKey,
  type Binding,
  type Observation,
  type Session
} from './protocol'

const defaultCli = '/Applications/Orca.app/Contents/Resources/bin/orca'
type Execute = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; encoding: 'utf8' },
  callback: (error: Error | null, stdout: string) => void
) => unknown
export type Run = (args: string[], timeout?: number) => Promise<Record<string, unknown>>

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
const str = (value: unknown) => (typeof value === 'string' ? value : '')
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

export function sendMessage(run: Run, chatId: string, text: string) {
  const id = 'orca_session_id:' + chatId.replace(/^orca_session_id:/, '')
  return run(['agent', 'send', '--id', id, '--text=' + text, '--json'])
}

export function parseResult(stdout: string): Record<string, unknown> {
  const envelope = object(JSON.parse(stdout))
  const result = object(envelope?.result)
  if (envelope?.ok !== true || !result) throw new Error('Orca 命令未返回有效结果')
  return result
}

export function cli(
  execute: Execute = execFile,
  command = env.ORCA_CLI_COMMAND || defaultCli
): Run {
  return (args, timeout) =>
    new Promise((resolve, reject) => {
      execute(
        command,
        args,
        {
          timeout: timeout ?? (args[0] === 'agent' ? 12000 : 4500),
          maxBuffer: 8 * 1024 * 1024,
          encoding: 'utf8'
        },
        (error, stdout) => {
          if (error) return reject(new Error('Orca 命令失败或超时'))
          try {
            resolve(parseResult(stdout))
          } catch (failure) {
            reject(failure)
          }
        }
      )
    })
}

function rows(result: Record<string, unknown>, field: string) {
  const value = result[field]
  if (!Array.isArray(value)) throw new Error('Orca 列表格式无效')
  return value.flatMap((entry) => {
    const row = object(entry)
    return row ? [row] : []
  })
}

const panelId = 'task-hub'
const publishedKey = 'tianming-liu.task-hub'
const localKey = 'local.task-hub'
const panelKeys = new WeakMap<Run, string>()

export async function followPanel(run: Run) {
  const open = (key: string) => run(['plugin', 'open', key, '--panel', panelId, '--json'])
  const cached = panelKeys.get(run)
  if (cached) {
    try {
      await open(cached)
      return
    } catch {
      panelKeys.delete(run)
    }
  }

  const candidates = new Set<string>()
  try {
    const plugins = rows(await run(['plugin', 'list', '--json']), 'plugins')
    for (const plugin of plugins) {
      const key = str(plugin.pluginKey)
      if (plugin.status !== 'running' || !/^[a-z0-9-]+\.task-hub$/.test(key)) continue
      if (!Array.isArray(plugin.panels) || !plugin.panels.some((p) => object(p)?.id === panelId))
        continue
      candidates.add(key)
    }
  } catch {
    // Older hosts may not expose the list. Try the known install keys below.
  }
  candidates.add(publishedKey)
  candidates.add(localKey)
  for (const key of candidates) {
    try {
      await open(key)
      panelKeys.set(run, key)
      return
    } catch {
      // The chat is already open. A missing panel must not turn that into a failure.
    }
  }
}

export async function openChat(run: Run, binding: Binding, follow: boolean, focus = true) {
  bindingKey(binding)
  await run([
    'bot',
    'chats',
    'open',
    '--chat=' + binding.chatId,
    '--bot=' + binding.botName,
    ...(focus ? ['--focus'] : []),
    '--json'
  ])
  if (follow) await followPanel(run)
}

type DecisionRead = (botName: string, success: boolean) => void

async function listItems(run: Run, bot: string) {
  const items: Record<string, unknown>[] = []
  const cursors = new Set<string>()
  let cursor = ''
  do {
    const data = await run([
      'bot',
      'item',
      'list',
      '--bot=' + bot,
      '--json',
      ...(cursor ? ['--cursor=' + cursor] : [])
    ])
    items.push(...rows(data, 'items'))
    if (cursor) cursors.add(cursor)
    cursor = str(data.nextCursor)
  } while (cursor && !cursors.has(cursor))
  return items
}

function records(value: unknown) {
  return Array.isArray(value)
    ? value.map(object).filter((v): v is Record<string, unknown> => !!v)
    : []
}

function workerCounts(
  chats: Record<string, unknown>[],
  items: Record<string, unknown>[],
  work: Record<string, unknown>[],
  home: string
) {
  const active = new Set(['starting', 'working', 'running', 'in_progress'])
  const owners = new Map<string, string>()
  for (const item of items) {
    const chatId = str(object(item.chat)?.id) || home
    if (!chatId || item.closed === true || item.status === 'closed') continue
    for (const link of records(item.links)) {
      if (link.kind !== 'dispatch' || !active.has(str(link.state))) continue
      const id = str(link.latest) || str(link.ref)
      if (id) owners.set(id, chatId)
    }
  }
  for (const entry of work) {
    const id = str(entry.dispatchId)
    const source = object(entry.source)
    if (!id || entry.state !== 'working' || !source) continue
    // Explicit chat IDs outrank title-only matches, including across the two lists.
    const chatId = str(source.chatId)
    if (chatId) owners.set(id, chatId)
    else if (!owners.has(id) && str(source.title)) {
      const matches = chats.filter((c) => c.closed !== true && c.title === source.title)
      if (matches.length === 1) owners.set(id, str(matches[0].id))
    }
  }
  const counts = new Map<string, number>()
  for (const chatId of owners.values()) counts.set(chatId, (counts.get(chatId) ?? 0) + 1)
  return counts
}

function parseReply(value: unknown) {
  if (typeof value === 'string') {
    const bar = value.indexOf(' | ')
    return {
      label: (bar < 0 ? value : value.slice(0, bar)).trim(),
      detail: bar < 0 ? '' : value.slice(bar + 3).trim(),
      recommended: false
    }
  }
  const r = object(value)
  return { label: str(r?.label), detail: str(r?.detail), recommended: r?.recommended === true }
}

export function parseQuestion(item: Record<string, unknown>) {
  const q = object(item.question)
  const number = String(item.number ?? item.uid ?? '?')
  return {
    number,
    title: str(item.title),
    text: stripEnvelope(str(q?.text)),
    gist: stripEnvelope(str(q?.gist)),
    eventId: str(q?.eventId) || JSON.stringify([number, q ?? item.title]),
    decisions: records(q?.decisions).map((d) => ({
      question: str(d.question),
      multi: d.multi === true,
      replies: (Array.isArray(d.replies) ? d.replies : Array.isArray(d.options) ? d.options : [])
        .map(parseReply)
        .filter((r) => r.label)
    }))
  }
}

function applyItems(sessions: Session[], items: Record<string, unknown>[], home: string) {
  for (const session of sessions) {
    const matching = items.filter((item) => (object(item.chat)?.id ?? home) === session.chatId)
    const needs = matching.filter((item) => item.status === 'needs_you')
    if (needs.length) {
      const question = object(needs[0].question)
      session.needs = {
        items: needs.map(parseQuestion),
        key: JSON.stringify(
          needs
            .map((item) => [
              item.uid ?? item.number,
              object(item.question)?.eventId ?? object(item.question)?.text ?? null
            ])
            .sort()
        ),
        text: stripEnvelope(
          str(question?.text) || str(question?.gist) || str(needs[0].title)
        ).slice(0, 240)
      }
    }
    session.running ||= matching.some((item) => item.status === 'in_progress')
  }
}

export async function readSession(run: Run, chatId: string, history = false, limit = history ? 80 : 16) {
  const result = await run([
    'agent',
    'read',
    'orca_session_id:' + chatId.replace(/^orca_session_id:/, ''),
    '--limit',
    String(limit),
    '--json'
  ])
  const messages = rows(result, 'entries').flatMap(
    ({ kind, role, text, createdAt, timestamp, at, createdAtMs, timestampMs, ts }) => {
      if (kind !== 'message' || (role !== 'user' && role !== 'assistant')) return []
      const body = role === 'user' ? stripEnvelope(str(text)) : str(text)
      const raw = createdAtMs ?? timestampMs ?? createdAt ?? timestamp ?? at ?? ts
      const ms = typeof raw === 'string' && !Number.isFinite(+raw) ? Date.parse(raw) : Number(raw)
      const time = history && Number.isFinite(ms) ? { at: ms } : {}
      return body.trim() && body.trim() !== 'NO_REPLY' ? [{ role, text: body, ...time }] : []
    }
  )
  if (history) return { messages }
  const last = messages.map((m) => m.role).lastIndexOf('assistant')
  return { messages: last < 0 ? [] : messages.slice(Math.max(0, last - 2), last + 1) }
}

function hostFields(local: Record<string, unknown>[]) {
  const valid = local.filter((w) => str(w.worktreeId))
  const home =
    valid.find((w) => w.botHome === true) ??
    valid.find((w) => w.workspaceKind === 'folder-workspace')
  return {
    worktreeId: str((home ?? valid[0])?.worktreeId) || undefined,
    hostUnread: home && Boolean(home.unread),
    hostActive: home && Boolean(home.isActive)
  }
}

export async function syncHosts(run: Run, sessions: Session[]) {
  const worktrees = rows(await run(['worktree', 'ps', '--json']), 'worktrees')
  return sessions.map((c) => ({
    ...c,
    ...hostFields(worktrees.filter((w) => w.bot === c.botName))
  }))
}

// bots.roster includes other servers. bots.chats resolves names only on the selected runtime.
function botNames(bots: Record<string, unknown>[]) {
  return [...new Set(bots.filter((bot) => !bot.server).map((bot) => str(bot.name)).filter(validSessionPart))]
}

function chatRows(
  chats: Record<string, unknown>[], botName: string, runtimeId?: string,
  counts = new Map<string, number>()
): Session[] {
  return chats.flatMap((chat): Session[] => {
    const chatId = str(chat.id)
    if (!validSessionPart(chatId) || chat.closed === true) return []
    const title = str(chat.title) || chatId
    const lastSaid = str(chat.lastSaid)
    return [
      {
        ...(runtimeId ? { runtimeId } : {}),
        botName,
        chatId,
        title,
        lastActivityAt: num(chat.lastActivityAt),
        lastAsked: stripEnvelope(str(chat.lastAsked)).slice(0, 240),
        lastSaid: stripEnvelope(lastSaid).slice(0, 240),
        replySignature: lastSaid,
        workerCount: counts.get(chatId) ?? 0,
        running: counts.has(chatId)
      }
    ]
  })
}

// Discover chats before requesting optional activity and decision metadata.
// Reuse the exact roster and chat responses for enrichment, including failures.
export async function remoteSessions(
  run: Run, previous: Session[], saved: Observation[] | undefined, id: string,
  show: (sessions: Session[]) => Promise<void>,
  onDecisionRead?: DecisionRead
) {
  const roster = await run(['bot', 'list', '--json'])
  const names = botNames(rows(roster, 'bots'))
  const chats = new Map<string, Record<string, unknown>>()
  let cursor = 0
  async function consume() {
    while (cursor < names.length) {
      const name = names[cursor++]
      const flag = '--bot=' + name
      let candidates: Session[]
      try {
        const data = await run(['bot', 'chats', flag, '--json'])
        candidates = chatRows(rows(data, 'chats'), name, id)
        chats.set(flag, data)
      } catch {
        // One inaccessible bot must not hide the others.
        continue
      }
      if (candidates.length) await show(candidates)
    }
  }
  await Promise.all([consume(), consume()])
  if (names.length && !chats.size) throw Error('Chat list unavailable')
  // Keep enrichment within the same two-call budget as candidate discovery.
  const lanes = [Promise.resolve(), Promise.resolve()]
  let lane = 0
  const cached: Run = async (args, timeout) => {
    if (args[0] === 'bot' && args[1] === 'list') return { bots: names.map((name) => ({ name })) }
    if (args[1] !== 'chats') {
      const i = lane++ % lanes.length
      const job = lanes[i].then(() => run(args, timeout))
      lanes[i] = job.then(() => {}, () => {})
      return job
    }
    const result = chats.get(args[2])
    if (!result) throw Error('Chat list unavailable')
    return result
  }
  const result = await syncSessions(cached, previous, saved, undefined, id, true, onDecisionRead)
  return { sessions: result.sessions, partial: chats.size < names.length }
}

export async function syncSessions(
  run: Run,
  previous: Session[],
  saved: Observation[] = [],
  onlyBot?: string,
  runtimeId?: string,
  remote = false,
  onDecisionRead?: DecisionRead
) {
  const observations = new Map([...saved, ...previous].map((c) => [bindingKey(c), c]))
  const degraded: string[] = []
  const [bots, worktrees, agents] = await Promise.allSettled([
    onlyBot
      ? Promise.resolve([{ name: onlyBot }])
      : run(['bot', 'list', '--json']).then((data) => rows(data, 'bots')),
    run(['worktree', 'ps', '--json']).then((data) => rows(data, 'worktrees')),
    run(['agent', 'list', '--json']).then((data) => rows(data, 'agents'))
  ])
  if (worktrees.status === 'rejected') degraded.push('运行态')
  if (bots.status === 'rejected') {
    return {
      sessions: previous.map((session) => ({ ...session, stale: true })),
      degraded: ['Bot 列表', ...degraded]
    }
  }

  const names = botNames(bots.value)
  const grouped: Session[][] = []
  let cursor = 0
  async function consume() {
    while (cursor < names.length) {
      const index = cursor++
      grouped[index] = await loadBot(names[index])
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(names.length, remote ? 2 : names.length) }, consume)
  )

  async function loadBot(botName: string): Promise<Session[]> {
    const [chats, items, work] = await Promise.allSettled([
      run(['bot', 'chats', '--bot=' + botName, '--json']).then((data) => rows(data, 'chats')),
      // Report as soon as pagination settles, before work or sibling bots finish.
      listItems(run, botName).then(
        (items) => {
          onDecisionRead?.(botName, true)
          return items
        },
        (error) => {
          onDecisionRead?.(botName, false)
          throw error
        }
      ),
      run(['bot', 'work', 'list', '--bot=' + botName, '--json']).then((data) => rows(data, 'items'))
    ])
    if (chats.status === 'rejected') {
      degraded.push(botName)
      return previous
        .filter((session) => session.botName === botName)
        .map((session) => ({ ...session, stale: true }))
    }
    const home = str(chats.value.find((c) => c.home === true)?.id)
    const counts = workerCounts(
      chats.value,
      items.status === 'fulfilled' ? items.value : [],
      work.status === 'fulfilled' ? work.value : [],
      home
    )
    const sessions = chatRows(chats.value, botName, runtimeId, counts)
    const local =
      worktrees.status === 'fulfilled' ? worktrees.value.filter((w) => w.bot === botName) : []
    const homes = local.filter((w) => w.botHome === true)
    const workspace = hostFields(local)
    const candidates = [
      ...(agents.status === 'fulfilled' ? agents.value : []),
      ...local.flatMap((w) => records(w.agents))
    ]
    const blocked = (a: Record<string, unknown>) =>
      [a.state, a.mainAgentState, object(a.mainAgent)?.state, a.status, a.sidebarStatus].some(
        (x) => x === 'blocked' || x === 'waiting' || x === 'permission'
      )
    const shared = chats.value.filter((chat) => chat.closed !== true).length > 1
    for (const session of sessions) {
      Object.assign(session, workspace)
      const matches = (entry: Record<string, unknown>) =>
        !!entry.orcaSessionId &&
        str(entry.orcaSessionId).replace(/^orca_session_id:/, '') ===
          session.chatId.replace(/^orca_session_id:/, '')
      const linked = candidates.filter(matches)
      let confirmedIdle = linked.some((a) => a.state === 'idle' || a.mainAgentState === 'idle')
      const source =
        linked.find(blocked) ??
        local.find((w) => {
          const main = object(w.mainAgent)
          const identified = main?.orcaSessionId ? main : w
          if (identified.orcaSessionId && !matches(identified)) return false
          // A folder badge aggregates all children. Only a direct agent state
          // can attribute a block to its named main session on a shared folder.
          if (identified.orcaSessionId && (main?.state === 'idle' || w.mainAgentState === 'idle'))
            confirmedIdle = true
          if (confirmedIdle) return false
          if (identified.orcaSessionId && blocked({
            state: main?.state ?? w.mainAgentState ?? w.state
          })) return true
          if (shared) return false
          const siblings = records(w.agents)
          const otherBlocked = candidates.some((a) =>
            a.orcaSessionId && blocked(a) && !matches(a) &&
            (a.bot === botName || a.botName === botName ||
              (w.worktreeId && a.worktreeId === w.worktreeId) || siblings.includes(a))
          )
          if (otherBlocked) return false
          return blocked(w)
        })
      // A positive match is actionable, but a partial scan cannot prove clearance.
      session.authKnown = !!source || (agents.status === 'fulfilled' && worktrees.status === 'fulfilled')
      if (source) {
        session.permissionBlocked = true
        session.toolName =
          str(source.toolName) || str(object(source.mainAgent)?.toolName) || undefined
      } else if (!confirmedIdle && (agents.status === 'rejected' || worktrees.status === 'rejected')) {
        const old = previous.find((c) => bindingKey(c) === bindingKey(session))
        if (old?.permissionBlocked) {
          session.permissionBlocked = true
          session.toolName = old.toolName
        }
      }
      session.running ||=
        linked.some((a) => a.state === 'working' || a.mainAgentState === 'working') ||
        homes.some((home) =>
          records(home.agents).some(
            (agent) =>
              agent.state === 'working' &&
              !agent.orcaSessionId &&
              agent.conversationName === session.title &&
              sessions.filter((chat) => chat.title === session.title).length === 1
          )
        )
    }
    if (items.status === 'fulfilled') applyItems(sessions, items.value, home)
    else {
      degraded.push(botName)
      for (const session of sessions) {
        const old = previous.find((entry) => bindingKey(entry) === bindingKey(session))
        if (old?.needs) {
          session.needs = old.needs
          session.decisionStale = true
        }
        if (!remote) session.stale = true
      }
    }
    for (const c of sessions) {
      // 活跃时间也会随提问变化。仅在长摘要与提问均未变、且不在运行时推断未读。
      const old = observations.get(bindingKey(c))
      if (!old || c.lastSaid.length < 200 || c.lastSaid !== old.lastSaid) continue
      c.replySignature = old.replySignature
      if (
        !c.running &&
        c.lastAsked === old.lastAsked &&
        old.lastActivityAt > 0 &&
        c.lastActivityAt > old.lastActivityAt
      ) {
        c.replySignature = JSON.stringify([c.lastSaid, c.lastActivityAt])
      }
    }
    return sessions
  }

  return { sessions: grouped.flat(), degraded: [...new Set(degraded)].sort() }
}

export function scoped(run: Run, selector: string): Run {
  if (selector !== 'local' && !validId(selector)) throw Error('Invalid environment')
  return (args, timeout) =>
    run(
      [...args, '--environment', selector],
      timeout ??
        (selector === 'local'
          ? args[0] === 'worktree' && args[1] === 'ps'
            ? 1500
            : undefined
          : args[0] === 'status'
            ? 8000
            : (args[0] === 'agent' && args[1] !== 'list') || args.includes('open')
              ? 8000
              : 10000)
    )
}

export function runtime(result: Record<string, unknown>) {
  return str(object(result.runtime)?.runtimeId)
}
export async function discover(run: Run) {
  return rows(await run(['environment', 'list', '--json']), 'environments').flatMap((e) =>
    validId(e.id)
      ? [
          {
            id: str(e.id),
            name: str(e.name) || str(e.id),
            // Keep a newly paired server selectable before its first runtime report.
            runtimeId: validId(e.runtimeId) ? e.runtimeId : str(e.id),
            ...(validId(e.installationId) ? { installationId: e.installationId } : {}),
            hostPlatform: str(e.hostPlatform)
          }
        ]
      : []
  )
}

export class Circuit {
  failures = 0
  retryAt = 0
  fail(now = Date.now()) {
    if (++this.failures >= 2)
      this.retryAt = now + Math.min(120000, 15000 * 2 ** (this.failures - 2))
  }
  reset() {
    this.retryAt = this.failures = 0
  }
  async probe(run: Run, id: string | undefined, now = Date.now()) {
    if (!this.retryAt || now < this.retryAt) return false
    const live = runtime(await run(['status', '--json']))
    if (!validId(live) || (id && live !== id)) throw Error('Runtime mismatch')
    this.reset()
    return true
  }
}
