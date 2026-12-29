export function slots(now, settings = {}, bound = false) {
  const { workStartHour: a = 14, workEndHour: b = 22, language = 'en' } = settings
  const mid = Math.round((a + b) / 2)
  const list =
    new Date(now).getHours() < b - 1
      ? ['tonight_end', 'tomorrow_mid', 'tomorrow_end', 'plus3d_end']
      : ['tomorrow_mid', 'tomorrow_end', 'plus2d_end', 'plus3d_end']
  if (bound) list.push('agent_estimate')
  return list.map((id) => {
    const en = language === 'en'
    if (id === 'agent_estimate')
      return { id, label: en ? 'Agent Estimate' : '由 Agent 评估', at: null }
    const day = id.startsWith('tonight') ? 0 : id.startsWith('tomorrow') ? 1 : Number(id[4])
    const hour = id.endsWith('mid') ? mid : b
    const d = new Date(now)
    d.setDate(d.getDate() + day)
    const name = (en ? ['Tonight', 'Tomorrow', '+2d', '+3d'] : ['今晚', '明天', '后天', '+3天'])[
      day
    ]
    return {
      id,
      label: name + ' ' + String(hour).padStart(2, '0') + ':00',
      at: d.setHours(hour, 0, 0, 0)
    }
  })
}
