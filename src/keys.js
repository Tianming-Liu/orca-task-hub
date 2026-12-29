export function validSessionPart(part) {
  return (
    typeof part === 'string' &&
    part.length <= 1024 &&
    !!part.trim() &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(part)
  )
}

function checkSessionParts(botName, chatId) {
  for (const part of [botName, chatId])
    if (!validSessionPart(part)) throw Error('Invalid session identifier')
}

export function bindingKey({ runtimeId, botName, chatId }) {
  checkSessionParts(botName, chatId)
  return JSON.stringify(runtimeId ? [runtimeId, botName, chatId] : [botName, chatId])
}

export function decodeKey(key, local) {
  const parts = JSON.parse(key)
  if (
    !Array.isArray(parts) ||
    ![2, 3].includes(parts.length) ||
    parts.some((part) => typeof part !== 'string' || !part.trim())
  )
    throw Error('Invalid session key')
  const [runtimeId, botName, chatId] = parts.length === 3 ? parts : [local, ...parts]
  checkSessionParts(botName, chatId)
  return runtimeId ? { runtimeId, botName, chatId } : { botName, chatId }
}
