// @ts-ignore Shared browser module
import { draftText } from './envelope.js'
import type { Action, Question } from './protocol'
import { translate } from './i18n'

export function answer(item: Question, action: Extract<Action, { kind: 'decide' }>, language?: string) {
  const note = draftText(action.note)
  const lines = item.decisions.flatMap((d, i) => {
    const indexes = [...new Set(action.choices[i] ?? [])]
    const other = action.other?.[i]?.trim()
    if (other && !d.multi) return [d.question + ' → ' + other]
    if (!indexes.length && !other) return []
    if (!d.multi && indexes.length > 1) throw Error('Invalid selection')
    const labels = indexes.map((index) => {
      if (!Number.isInteger(index) || !d.replies[index]) throw Error('Invalid selection')
      return d.replies[index].label
    })
    if (other) labels.push(other)
    return [d.question + ' → ' + labels.join(language === 'en' ? ', ' : '、')]
  })
  if (!lines.length && !note) throw Error('Empty answer')
  const prefix = '[Task Hub ' + translate(language, '拍板') + ' item#' + item.number + ']'
  const body =
    item.decisions.length > 1 && lines.length ? '\n- ' + lines.join('\n- ') : ' ' + (lines[0] ?? '')
  return prefix + body + (lines.length && note ? '\n' : '') + note
}
