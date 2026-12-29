// @ts-ignore Node APIs supplied by trusted-worker
import { createHash, randomBytes } from 'node:crypto'
// @ts-ignore Shared with the HTML panel.
import { stripEnvelope } from './envelope.js'
import type { Task, Checkpoint, Session, State, Transcript } from './protocol'
type Settings = State['settings']
export function hash(s: string) {
  let h = 2166136261
  for (const ch of s) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619)
  return (h >>> 0).toString(36)
}
export const shortId = (t: Task) => t.id.slice(-10)
export function nextClock(s: State, now: number): [number, number, string] {
  let [last, n] = s.seenClock ?? [0, 0]
  for (const table of Object.values(s.mirror ?? {}))
    for (const row of Object.values(table as Record<string, { hlc: [number, number, string] }>)) {
      const [ms, count] = row.hlc
      if (ms > last || (ms === last && count > n)) {
        last = ms
        n = count
      }
    }
  const ms = Math.max(now, last)
  const count = ms === last ? n + 1 : 0

  return [ms, count, s.localRuntimeId ?? 'local']
}
// Fixed widths make lexical order match the mirror clock's numeric order.
export function stamp(s: State, now: number) {
  return clockText(nextClock(s, now))
}
export function clockText([ms, count, writer]: [number, number, string]) {
  return String(ms).padStart(16, '0') + '-' + String(count).padStart(10, '0') + '-' + writer
}
export const parseTriggerSig = (c: Session) =>
  JSON.stringify([c.replySignature, c.running, c.lastActivityAt])
type Plan = Pick<Task, 'planStatus' | 'riskText' | 'checkpoints'>
export function scheduleDigest(plan: Plan): string {
  const canonical = [
    plan.planStatus,
    plan.riskText?.trim() || '',
    (plan.checkpoints ?? []).map((cp) => [
      cp.id,
      cp.startAt,
      cp.endAt,
      !!cp.auto,
      cp.items.map((i) => [i.id, i.text.trim(), i.agentDone ?? i.done])
    ])
  ]
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export function saidHash(text: string): string {
  return createHash('sha256').update(stripEnvelope(text).slice(0, 240).trimEnd()).digest('hex').slice(0, 8)
}

export function fullMsgHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

export function assistantHistory(...hashes: string[]) {
  // Last occurrence wins so the effective message survives eviction.
  return [...new Set(hashes.reverse())].slice(0, 8).reverse()
}

export function captureBaseline(t: Task, text: string, now: number) {
  t.seenAssistantHashes = assistantHistory(...(t.seenAssistantHashes ?? []), fullMsgHash(text))
  t.preHandshakeFullCaptured = true
  const prior = parsePlan(text, shortId(t), true, now)
  if (prior && !prior.checkpoints.length) prior.checkpoints = t.checkpoints ?? []
  t.preHandshakeDigest = prior ? scheduleDigest(prior).slice(0, 24) : 'none'
}

export function resetHandshake(t: Task) {
  delete t.seenAssistantHashes
  delete t.currentAssistantHash
  delete t.preHandshakeFullCaptured
  delete t.handshakeToken
  delete t.handshakeState
  delete t.preHandshakeDigest
  delete t.preHandshakeSaidHash
}

// Staged on a private task copy until send succeeds. Keep the full plan digest for item merges.
export function stageHandshake(t: Task, session: Session | undefined, now: number) {
  t.handshakeToken = 'hs-' + randomBytes(9).toString('base64url')
  t.handshakeState = 'waiting'
  delete t.currentAssistantHash
  t.preHandshakeFullCaptured = false
  t.preHandshakeSaidHash = saidHash(session?.lastSaid ?? '')
  let digest = t.scheduleDigest
  if (!digest && t.planStatus && t.planStatus !== 'pending') digest = scheduleDigest(t)
  if (!digest && t.preHandshakeDigest !== 'none') digest = t.preHandshakeDigest
  // A newly bound chat may already end in a complete unrelated bare plan.
  if (!digest && session) {
    const prior = parsePlan(session.lastSaid, shortId(t), true, now)
    if (prior) digest = scheduleDigest(prior)
  }
  t.preHandshakeDigest = digest?.slice(0, 24) ?? 'none'
}

const requestMarker = (t: Task) => '[TASK-HUB ' + shortId(t) + ' #' + t.handshakeToken + ']'

// Only a current request or a changed plan can establish a new delegation.
export function eligibleReply(t: Task, messages: Transcript['messages'], now = Date.now(), unique = true) {
  if (t.handshakeState === 'unsent') return
  const marker = t.handshakeToken ? requestMarker(t) : '[TASK-HUB ' + shortId(t) + ']'
  let latest: Transcript['messages'][number] | undefined
  let anchored = false
  let previousRequest = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'assistant') latest ??= m
    if (m.role !== 'user') continue
    if (!m.text.includes(marker)) {
      if (m.text.includes('[TASK-HUB ' + shortId(t) + ' #hs-')) previousRequest = true
      continue
    }
    if (!t.handshakeToken) {
      const token = m.text.match(/\[hub-request:(\d+)\]/)
      if (!token && m.text.trimStart().startsWith('### ')) continue
      if (token && t.handshakeAt != null && +token[1] !== t.handshakeAt) return
    }
    anchored = true
    break
  }
  if (!latest || (latest.at != null && latest.at < (t.handshakeAt ?? 0))) return
  // Only a still-open request can authorize an exact repeat from history.
  if (!anchored || t.handshakeState !== 'waiting') {
    const hash = fullMsgHash(latest.text)
    if (hash === t.currentAssistantHash || t.seenAssistantHashes?.includes(hash)) return
  }
  if (!anchored && t.handshakeState === 'waiting') {
    // A previous request still in the window rules out rollover past this request.
    if (previousRequest) return
    const samePreview = saidHash(latest.text) === t.preHandshakeSaidHash
    const allowBare = unique && (t.preHandshakeFullCaptured || !samePreview)
    const candidate = parsePlan(latest.text, shortId(t), allowBare, now)
    if (!candidate) return
    if (!candidate.checkpoints.length) candidate.checkpoints = t.checkpoints ?? []
    if (
      scheduleDigest(candidate).slice(0, 24) === t.preHandshakeDigest?.slice(0, 24) &&
      samePreview
    ) return
  }
  return latest.text
}
// Both readers and mirror merges use the same item-level conflict rule.
export function mergeManual(
  item: Checkpoint['items'][number],
  prior: Checkpoint['items'][number],
  scheduleHlc: string,
  sameContent = false
) {
  if (!prior.manualHlc || prior.manualHlc <= (item.manualHlc ?? '')) return
  const changed = (item.agentDone ?? item.done) !== (prior.agentDone ?? prior.done)
  if (!sameContent && changed && scheduleHlc > prior.manualHlc) return
  item.manualHlc = prior.manualHlc
  item.manualDone = prior.manualDone
  if (prior.manualBaseDigest) item.manualBaseDigest = prior.manualBaseDigest
  else delete item.manualBaseDigest
}
// An unchanged sibling keeps its own last agent edit, independent of plan revisions.
export function reconcileItems(cps: Checkpoint[], previous: Task, started: string) {
  const prior = new Map(
    previous.checkpoints?.flatMap((c) => c.items.map((i) => [i.id, i] as const))
  )
  for (const cp of cps)
    for (const item of cp.items) {
      const old = prior.get(item.id)
      const changed = !old || (old.agentDone ?? old.done) !== (item.agentDone ?? item.done)
      item.agentHlc = changed ? started : (old.agentHlc ?? previous.scheduleHlc)
      if (old) mergeManual(item, old, started)
    }
}
export function parsePlan(text: string, id: string, unique: boolean, now: number) {
  const lines = text
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean)
  const header = /^###\s+\[TASK-HUB(?:\s+([^\]\s]+))?\]$/i
  const blocks = new Map<string, { index: number; endIndex: number }>()
  let end = lines.length
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(header)
    if (!m) continue
    const key = m[1] ?? ''
    if (!blocks.has(key)) blocks.set(key, { index: i, endIndex: end })
    end = i
  }
  const match = blocks.get(id) ?? (unique ? blocks.get('') : undefined)
  if (!match) return
  const { index, endIndex } = match
  const status = lines[index + 1]?.match(
    /^>\s*status\s*[:：]\s*(ON_TRACK|AT_RISK\s*[:：]\s*(.+))$/i
  )
  if (!status) return
  const checkpoints: Checkpoint[] = []
  let cp: Checkpoint | undefined
  for (const line of lines.slice(index + 2, endIndex)) {
    if (!line) continue
    const m = line.match(
      /^####\s+(?:(\d{4})-)?(\d\d)-(\d\d)\s+(\d\d):(\d\d)\s*[-–—]\s*(次日)?\s*(\d\d):(\d\d)(?:\s+(\[AUTO\]))?$/i
    )
    if (m) {
      if (checkpoints.length >= 8) break
      const [, year, month, day, h, min, next, e, em, auto] = m
      const ref = new Date(now).getFullYear()
      const distance = (year: number) => Math.abs(+new Date(year, +month - 1, +day, +h, +min) - now)
      const y = year ? +year : [ref - 1, ref, ref + 1].sort((a, b) => distance(a) - distance(b))[0]
      const start = new Date(y, +month - 1, +day, +h, +min)
      if (
        start.getFullYear() !== y ||
        start.getMonth() !== +month - 1 ||
        start.getDate() !== +day ||
        +h > 23 ||
        +min > 59 ||
        +em > 59 ||
        +e > 24 ||
        (+e === 24 && +em)
      )
        return
      const end = new Date(start)
      end.setHours(+e, +em)
      if (next || end <= start) end.setDate(end.getDate() + 1)
      cp = {
        id: String(+start),
        label: line.slice(5),
        startAt: +start,
        endAt: +end,
        auto: !!auto,
        items: []
      }
      checkpoints.push(cp)
      continue
    }
    const todo = line.match(/^- \[([ xX])\](?:\s+(.*))?$/)
    if (!todo || !cp) return
    const title = Array.from(todo[2]?.trim() || '')
      .slice(0, 80)
      .join('')
    if (!title || cp.items.length >= 6) continue
    const itemId =
      checkpoints.length + '-' + hash(title.normalize('NFKC').toLowerCase().replace(/\s+/g, ' '))
    if (!cp.items.some((i) => i.id === itemId))
      cp.items.push({ id: itemId, text: title, agentDone: todo[1] !== ' ', done: todo[1] !== ' ' })
  }
  const riskText = status[2]?.trim().slice(0, 240)
  if (!riskText && !checkpoints.some((c) => c.items.length)) return
  return {
    planStatus: riskText ? ('at_risk' as const) : ('on_track' as const),
    riskText,
    checkpoints: checkpoints.filter((c) => c.items.length)
  }
}
export const current = (t: Task) =>
  t.checkpoints?.find((c) => c.items.some((i) => !(i.manualDone ?? i.agentDone ?? i.done)))
export function bucket(t: Task, c: Session | undefined, now: number, s: Settings) {
  const cp = current(t)
  if (
    (cp && now >= cp.startAt) ||
    c?.running ||
    c?.needs ||
    c?.permissionBlocked ||
    t.planStatus === 'at_risk'
  )
    return 'active'
  return (cp?.startAt ?? t.targetAt ?? Infinity) <=
    new Date(now).setHours(s?.workEndHour ?? 22, 0, 0, 0)
    ? 'today'
    : 'later'
}
function elapsed(start: number, end: number, a: number, b: number) {
  let total = 0
  const day = new Date(start)
  day.setHours(0, 0, 0, 0)
  while (+day < end) {
    total += Math.max(
      0,
      Math.min(end, new Date(day).setHours(b)) - Math.max(start, new Date(day).setHours(a))
    )
    day.setDate(day.getDate() + 1)
  }
  return total
}
export function risk(t: Task, c: Session | undefined, now: number, s: Settings, pending = false) {
  const cp = current(t),
    a = s?.workStartHour ?? 14,
    b = s?.workEndHour ?? 22,
    h = new Date(now).getHours()
  if (t.done || (t.planStatus === 'pending' && t.handshakeAt != null)) return
  if (t.planStatus === 'at_risk') return 'explicit'
  if (!cp) return
  if (cp?.auto) return now >= cp.endAt && h >= a && h < b ? 'overdue' : undefined
  if (h < a || h >= b) return
  if (!cp || now < cp.startAt) return
  if (now >= cp.endAt) return 'overdue'
  // A missing sample cannot prove that an existing lag recovered.
  if (c?.running && !c.stale && !c.envOffline) return
  if (
    !(pending && t.risk === 'lag') &&
    (!c || c.stale || c.envOffline || !c.lastActivityAt || now - c.lastActivityAt < 1200000)
  )
    return
  const r = elapsed(cp.startAt, now, a, b) / elapsed(cp.startAt, cp.endAt, a, b)
  const gap =
    r - cp.items.filter((i) => i.manualDone ?? i.agentDone ?? i.done).length / cp.items.length
  if (r >= 0.75 && gap >= (t.risk === 'lag' ? 0.25 : 0.35)) return 'lag'
}
const hh = (h: number) => String(h).padStart(2, '0') + ':00'
export function handshake(t: Task, s: Settings, now: number) {
  const a = s?.workStartHour ?? 14,
    b = s?.workEndHour ?? 22,
    zh = s?.language === 'zh'
  const date = (n: number) => {
    const d = new Date(n)
    return [
      d.getFullYear(),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0')
    ].join('-')
  }
  const due =
    t.targetAt && t.targetSlot !== 'agent_estimate'
      ? date(t.targetAt) + ' ' + new Date(t.targetAt).toTimeString().slice(0, 5)
      : zh
        ? '请评估截止时间'
        : 'Estimate deadline'
  const window = hh(a) + '-' + hh(b),
    night = hh(b % 24) + '-' + hh(a) + ' [AUTO]'
  const sampleDay = new Date(now)
  if (sampleDay.getHours() >= b) sampleDay.setDate(sampleDay.getDate() + 1)
  return [
    t.priority + ' ' + (t.alias || t.title) + ' ' +
      (t.handshakeToken ? requestMarker(t) : '[hub-request:' + (t.handshakeAt ?? now) + ']'),
    (zh ? '截止 ' : 'Deadline ') + due,
    zh
      ? '首轮根据项目实际进度评估可行性，过紧请用 AT_RISK: 原因 并建议缩减或顺延。工作窗 ' +
        window +
        '，按约4h拆分。夜间休眠，仅无人值守训练或跑批可选 ' +
        night +
        '。完成自勾 [x]，动态重排，每次更新在回复末尾附完整清单：'
      : 'Assess actual project progress in your first reply. If tight use AT_RISK: reason and suggest cuts or extension. Split ' +
        window +
        ' into ~4h checkpoints. Rest overnight. Optional ' +
        night +
        ' only for unattended training or batches. Self-check [x], re-plan and end updates with the full list:',
    '### [TASK-HUB ' + shortId(t) + ']',
    '> status: ON_TRACK',
    '#### ' + date(+sampleDay) + ' ' + hh(a) + '-' + hh(Math.min(a + 4, b)),
    zh ? '- [ ] 可验证成果' : '- [ ] Verifiable result'
  ].join('\n')
}
export function statusText(t: Task | Task[] | undefined, s: Settings) {
  const tasks = Array.isArray(t) ? t : t ? [t] : []
  const zh = s?.language === 'zh'
  return (
    (zh
      ? '当前进度如何？请简述已完成部分、正在执行的后台步骤、阻塞与预计耗时（请勿打断在途后台任务）。'
      : 'Quick status check: what is done so far, what background work is currently running, and any blockers or ETA? (Please keep running background tasks uninterrupted.)') +
    (tasks.length
      ? (zh ? ' 请刷新状态和勾选 ' : ' Refresh status and checks in ') +
        tasks.map((task) => '### [TASK-HUB ' + shortId(task) + ']').join(', ') +
        ' 4h Todo [x]/[ ]'
      : '')
  )
}
