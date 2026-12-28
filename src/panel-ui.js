export const PRESETS = ['checkout', 'mono', 'soft']

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const icons = {
  zh: '<path d="M6.5 5V4H3.25L2.25 5V11L3.25 12H6.5V11M9.5 12V4l4.25 8V4"/>',
  en: '<path d="M6.5 4H2.25v8H6.5M2.25 8H6M9.5 12V4l4.25 8V4"/>',
  settings: '<path stroke-width="1" stroke-linecap="butt" shape-rendering="crispEdges" d="M3 5.5H13M6.5 3V8M3 10.5H13M9.5 8V13"/>',
  refresh: '<path d="M3.25 8a4.75 4.75 0 0 1 9-2.1M12.25 3v3h-3M12.75 8a4.75 4.75 0 0 1-9 2.1M3.75 13v-3h3"/>',
  square: '<rect x="3.5" y="3.5" width="9" height="9" fill="currentColor" stroke="none"/>',
  box: '<rect x="3.5" y="3.5" width="9" height="9"/>',
  brand: '<path d="M2 2h12v12H2z"/><path fill="currentColor" d="M6 6h4v4H6z"/>',
  dot: '<circle cx="8" cy="8" r="4" fill="currentColor"/>',
  bullet: '<circle cx="8" cy="8" r="2" fill="currentColor"/>',
  ring: '<circle cx="8" cy="8" r="4.75"/>',
  // Counterclockwise DOM order makes progressively earlier phases chase clockwise.
  running: Array.from({ length: 8 }, (_, i) => {
    const angle = i * Math.PI / 4
    const x = (8 - 4.6 * Math.sin(angle)).toFixed(3)
    const y = (8 - 4.6 * Math.cos(angle)).toFixed(3)
    return `<circle cx="${x}" cy="${y}" r="1.25" fill="currentColor" stroke="none"/>`
  }).join(''),
  close: '<path d="M4 4l8 8M4 12l8-8"/>',
  external: '<path d="M3 13L13 3H5m8 0v8"/>',
  check: '<path d="M2 8l4 5L14 3"/>',
  up: '<path d="M3 10.5l5-5 5 5"/>',
  down: '<path d="M3 5.5l5 5 5-5"/>',
  right: '<path d="M5.5 3l5 5-5 5"/>',
  clock: '<circle cx="8" cy="8" r="6"/><path d="M8 4v4h4"/>',
  raise: '<path d="M8 14V2L3 7m5-5 5 5"/>',
  lower: '<path d="M8 2v12l-5-5m5 5 5-5"/>',
  sort: '<path d="M5 14V2L2 5m3-3 3 3m3-3v12l-3-3m3 3 3-3"/>',
  restore: '<path d="M3 7a5.25 5.25 0 1 1 1 4M3 3v4h4"/>',
  edit: '<path d="M2 14l1-4 8-8 3 3-8 8zM9 4l3 3"/>',
  back: '<path d="M2 7h8a3 3 0 0 1 0 6M6 3L2 7l4 4"/>',
  enter: '<path d="M14 3v6H2l4-4M2 9l4 4"/>',
  diamond: '<path fill="currentColor" d="M8 2l6 6-6 6-6-6z"/>',
  star: '<path fill="currentColor" d="M8 2l2 4 4 .5-3 3 .75 4L8 11.5l-3.75 2 .75-4-3-3L6 6z"/>',
  plus: '<path d="M2 8h12M8 2v12"/>',
  alert: '<path d="M8 2v7m0 4v1"/>',
  pin: '<path d="M4 2h8l-1 2v3l2 3H3l2-3V4Z"/><path d="M8 10v4"/>',
  hide: '<path d="M2 2l12 12M6 3q5-1 9 5l-2 3M10 13Q5 14 1 8l2-3M6 6a2.8 2.8 0 0 0 4 4"/>',
  plan: '<rect x="2" y="2" width="12" height="12" rx="1"/><path d="M5 8h6M8 5v6"/>'
}

export function glyph(icon, filled = false) {
  if (!Object.hasOwn(icons, icon)) return ''
  return `<svg class="ui-glyph" data-icon="${icon}" viewBox="0 0 16 16" aria-hidden="true" fill="${filled ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${icons[icon]}</svg>`
}

export function label(text, extra = '') {
  return `<span class="ui-label${extra ? ' ' + esc(extra) : ''}">${esc(text)}</span>`
}

// Attribute names come from the templates. Snapshot values are always encoded here.
function attributes(values) {
  return Object.entries(values)
    .map(([key, value]) => ` ${key}="${esc(value)}"`)
    .join('')
}

export function button(
  action,
  text,
  {
    icon,
    symbol,
    recommendation,
    detail,
    suffix,
    small = false,
    variant = '',
    data = {},
    title,
    disabled = false,
    pressed,
    expanded,
    radio = false,
    pinned
  } = {}
) {
  const classes = ['ui-btn', small ? 'ui-btn--sm' : 'ui-btn--md']
  if (action === 'choose') classes.push('ui-decision-opt')
  if (!text) classes.push('ui-btn--icon')
  if (variant) classes.push(...variant.split(' ').map((v) => 'ui-btn--' + v))
  const attrs = { type: action ? 'button' : 'submit' }
  if (disabled) attrs.disabled = ''
  if (action) attrs['data-action'] = action
  for (const [key, value] of Object.entries(data)) attrs['data-' + key] = value
  if (title) attrs.title = title
  if (!text) attrs['aria-label'] = title
  if (pressed !== undefined) {
    attrs['aria-pressed'] = pressed
    classes.push('ui-btn--toggle')
    if (pressed) classes.push('is-active')
    if (pressed && action === 'choose') classes.push('is-selected')
    icon = radio ? (pressed ? 'dot' : 'ring') : pressed ? 'square' : 'box'
  }
  if (pinned !== undefined) attrs['aria-pressed'] = pinned
  if (expanded !== undefined) attrs['aria-expanded'] = expanded
  const content =
    (symbol ? glyph(symbol, pinned) : icon ? glyph(icon) : '') +
    (action === 'choose'
      ? `<span class="ui-opt-text">${label(text)}${detail ? `<span class="ui-opt-detail">${esc(detail)}</span>` : ''}</span>`
      : text ? label(text, 'ui-truncate') : '') +
    (recommendation ? `<span class="ui-opt-rec">${glyph('star')}${esc(recommendation)}</span>` : '')
  return `<button class="${esc(classes.join(' '))}"${attributes(attrs)}>${content}${suffix ? glyph(suffix) : ''}</button>`
}

export function unreadDot(action, data, title, text, icon = 'dot') {
  const attrs = { 'data-action': action, title, 'aria-label': title }
  for (const [name, value] of Object.entries(data)) attrs['data-' + name] = value
  return `<button type="button" class="ui-dot-btn"${attributes({ ...attrs, 'data-status': icon })}>${glyph(icon)}${esc(text)}</button>`
}

export function tag(text, tone = '', icon = '', title = '') {
  const cls = tone ? ' ui-tag--' + esc(tone) : ''
  const hint = title ? attributes({ title, 'aria-label': title }) : ''
  return `<span class="ui-tag${cls}${text === '' ? ' ui-tag--icon' : ''}"${hint}>${icon ? glyph(icon) : ''}${text === '' ? '' : label(text, 'ui-truncate')}</span>`
}

export function segment(action, name, options, selected, key, id) {
  const buttons = options.map(([value, text, itemAction = action]) => {
    const active = selected === value
    const cls =
      'ui-btn ui-btn--sm ui-seg__btn' +
      (active ? ' is-active' : '') +
      (value === 'P0' ? ' is-p0' : '')
    const attrs = { 'data-action': itemAction, ['data-' + key]: value, 'aria-pressed': active }
    if (id !== undefined) attrs['data-id'] = id
    return `<button type="button" class="${cls}"${attributes(attrs)}>${glyph('bullet')}${label(text)}</button>`
  })
  return `<div class="ui-seg" role="group" aria-label="${esc(name)}">${buttons.join('')}</div>`
}

export function sectionTitle(text, icon = 'square') {
  return `<span class="ui-sec-title">${glyph(icon)}${label(text, 'ui-truncate')}</span>`
}
