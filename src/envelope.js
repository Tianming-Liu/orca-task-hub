// Remove transport metadata before clipping a preview. Keep the message body intact.
export function stripEnvelope(text) {
  return text
    .replace(/─+\s*From:[^\r\n]*?─+\s*(?:Subject:\s*)?/gi, ' ')
    .replace(/\[Orca:[^\]]*\]/gi, ' ')
    .replace(/<<<|>>>/g, ' ')
    .trim()
}

// Keep intentional blank lines and indentation, but reject whitespace-only drafts.
export function draftText(value) {
  const trimmed = value.trim()
  return trimmed && value.includes('\n') ? value : trimmed
}
