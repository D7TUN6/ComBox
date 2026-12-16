export type AttachmentToken = {
  id: string
  filename: string
  mimeType: string
  kind: string
  /** Optional comma separated markers ("round","voice") kept next to the token. */
  flags?: string
}

// Upper bound for attachment-token extraction. Matching itself is O(n) (see
// below), but an explicit cap bounds worst-case CPU on adversarial inputs
// (e.g. a multi-megabyte paste) to a small constant. Inputs above the cap
// keep their FULL text — only token extraction is skipped — so this cap
// never truncates user data, it only declines to parse tokens in absurdly
// large messages.
const MAX_MESSAGE_CHARS = 200_000

// Tokens are extracted with a hand-written linear scanner (indexOf-based)
// instead of a regex: no backtracking surface at all on uncontrolled input.
// Field bounds mirror the encoder (ids are UUID-sized, percent-encoded
// fields of realistic filenames stay far below 2048 chars), so legitimate
// messages parse exactly as before; only malformed or absurd candidates
// are left as plain text.
const TOKEN_PREFIX = '[[att:'

// Single-character repetition only (`\n` repeated) — linear, no nested
// quantifiers, no backtracking ambiguity. Not part of the finding.
const COLLAPSE_BLANK_LINES_RE = /\n{3,}/g

function safeDecodeComponent(value: string): string | null {
  try {
    return decodeURIComponent(value)
  } catch {
    // Malformed `%`-escapes are uncontrolled input: keep the token as plain
    // text instead of propagating URIError out of the parser (the old code
    // let the exception escape parseMessageContent entirely).
    return null
  }
}

function collapseBlankLines(value: string): string {
  return value.replace(COLLAPSE_BLANK_LINES_RE, '\n\n').trim()
}

export function encodeAttachmentToken(token: AttachmentToken): string {
  const base = `[[att:${token.id}|${encodeURIComponent(token.filename)}|${encodeURIComponent(token.mimeType)}|${encodeURIComponent(token.kind)}`
  const flags = (token.flags || '').trim()
  return flags ? `${base}|${encodeURIComponent(flags)}]]` : `${base}]]`
}

export function attachmentTokenFlags(token: AttachmentToken): string[] {
  return (token.flags || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

export function parseMessageContent(raw: string): { text: string; attachments: AttachmentToken[] } {
  const attachments: AttachmentToken[] = []
  const input = typeof raw === 'string' ? raw : ''
  if (input.length > MAX_MESSAGE_CHARS) {
    // Defense in depth: keep the full text, skip token extraction.
    return { text: collapseBlankLines(input), attachments }
  }

  let text = ''
  let i = 0
  while (i < input.length) {
    const start = input.indexOf(TOKEN_PREFIX, i)
    if (start === -1) {
      text += input.slice(i)
      break
    }
    const end = input.indexOf(']]', start + TOKEN_PREFIX.length)
    if (end === -1) {
      text += input.slice(i)
      break
    }
    const inner = input.slice(start + TOKEN_PREFIX.length, end)
    const parts = inner.split('|')
    const [id, filename, mimeType, kind, flags] = parts
    const valid =
      (parts.length === 4 || parts.length === 5) &&
      id.length >= 1 &&
      id.length <= 256 &&
      filename.length <= 2048 &&
      mimeType.length <= 2048 &&
      kind.length <= 2048 &&
      (flags === undefined || flags.length <= 2048) &&
      !parts.some((field) => field.includes(']'))
    if (!valid) {
      text += input.slice(i, start + TOKEN_PREFIX.length)
      i = start + TOKEN_PREFIX.length
      continue
    }
    text += input.slice(i, start)
    const decodedFilename = safeDecodeComponent(filename)
    const decodedMimeType = safeDecodeComponent(mimeType)
    const decodedKind = safeDecodeComponent(kind || 'file')
    let decodedFlags: string | undefined
    let decodeOk = decodedFilename !== null && decodedMimeType !== null && decodedKind !== null
    if (decodeOk && flags !== undefined) {
      const decoded = safeDecodeComponent(flags)
      if (decoded === null) decodeOk = false
      else decodedFlags = decoded ? decoded : undefined
    }
    if (!decodeOk) {
      text += input.slice(start, end + 2)
    } else {
      attachments.push({
        id: id.trim(),
        filename: decodedFilename as string,
        mimeType: decodedMimeType as string,
        kind: decodedKind as string,
        flags: decodedFlags,
      })
    }
    i = end + 2
  }

  return {
    text: collapseBlankLines(text),
    attachments,
  }
}
