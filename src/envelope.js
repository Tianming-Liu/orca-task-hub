// Remove transport metadata before clipping a preview. Keep the message body intact.
export function stripEnvelope(text) {
  return text
    .replace(/─+\s*From:[^\r\n]*?─+\s*(?:Subject:\s*)?/gi, ' ')
    .replace(/\[Orca:[^\]]*\]/gi, ' ')
    .replace(/<<<|>>>/g, ' ')
    .trim()
}
