/**
 * Subtitle parsing plus track/video-source extraction from public HTML.
 *
 * Scope: only handles publicly exposed `<track>` elements, standalone subtitle
 * files (`.vtt` / `.srt` / `.webvtt`) and ordinary `<video>`/`<source>` tags.
 * It does not call Bilibili/YouTube private APIs, bypass DRM, logins, paywalls
 * or anti-scraping measures, and it never performs network requests itself.
 */

export type SubtitleFormat = 'srt' | 'vtt'
export type SubtitleFormatHint = SubtitleFormat | 'webvtt' | 'auto'
export type DetectedSubtitleFormat = SubtitleFormat | 'unknown'

export interface SubtitleCue {
  /** Cue start in integer milliseconds. */
  startMs: number
  /** Cue end in integer milliseconds. */
  endMs: number
  /** Cleaned cue text; multiple source lines are preserved with `\n`. */
  text: string
}

export interface ParsedSubtitles {
  /** Format used for parsing; `unknown` means auto-detection found no cues. */
  format: DetectedSubtitleFormat
  cues: SubtitleCue[]
  /** Readable transcript: cues merged into paragraphs (see `buildTranscript`). */
  text: string
}

export type SubtitleTrackKind = 'subtitles' | 'captions'

export interface SubtitleTrack {
  /** Normalized absolute http(s) URL, relative `src` resolved against the page/base. */
  url: string
  label: string
  /** BCP 47 language from `srclang` (or a `lang` fallback attribute). */
  lang: string
  kind: SubtitleTrackKind
}

export interface VideoSource {
  /** Normalized absolute http(s) URL. */
  url: string
  type: string
}

const SUBTITLE_EXTENSIONS = new Set(['vtt', 'srt', 'webvtt'])
const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'm4v',
  'webm',
  'mov',
  'mkv',
  'avi',
  'wmv',
  'flv',
  'mpg',
  'mpeg',
  '3gp',
  'ogv',
  'm3u8',
  'mpd'
])
const VIDEO_MANIFEST_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'application/dash+xml'
])

// ---------------------------------------------------------------------------
// Small text/URL helpers (no jsdom, no dependencies)
// ---------------------------------------------------------------------------

function preview(value: string): string {
  const oneLine = value.replace(/\s+/g, ' ').trim()
  return oneLine.length > 200 ? `${oneLine.slice(0, 197)}...` : oneLine
}

function parseBaseUrl(baseUrl: string): URL {
  if (typeof baseUrl !== 'string') throw new TypeError('baseUrl 必须是字符串')
  const raw = baseUrl.trim()
  if (!raw) throw new TypeError('baseUrl 不能为空')
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`无效的 baseUrl：${preview(raw)}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http/https baseUrl，收到 ${parsed.protocol}`)
  }
  if (!parsed.hostname) throw new Error(`无效的 baseUrl：${preview(raw)}`)
  parsed.hash = ''
  return parsed
}

/** Resolves one URL; returns undefined for invalid, non-http(s) or empty input. */
function resolveHttpUrl(input: unknown, base: URL): string | undefined {
  if (typeof input !== 'string') return undefined
  const raw = input.trim()
  if (!raw) return undefined
  try {
    const parsed = new URL(raw, base)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return undefined
    }
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return undefined
  }
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  copy: '©',
  gt: '>',
  hellip: '…',
  laquo: '«',
  ldquo: '“',
  lt: '<',
  mdash: '—',
  middot: '·',
  nbsp: '\u00a0',
  ndash: '–',
  quot: '"',
  raquo: '»',
  rdquo: '”',
  reg: '®',
  trade: '™'
}

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, body: string) => {
    if (body[0] === '#') {
      const hexadecimal = body[1] === 'x' || body[1] === 'X'
      const digits = hexadecimal ? body.slice(2) : body.slice(1)
      const codePoint = Number.parseInt(digits, hexadecimal ? 16 : 10)
      if (
        !Number.isFinite(codePoint) ||
        codePoint <= 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return match
      }
      try {
        return String.fromCodePoint(codePoint)
      } catch {
        return match
      }
    }
    return NAMED_HTML_ENTITIES[body.toLowerCase()] ?? match
  })
}

function cleanLabel(input: string): string {
  return decodeHtmlEntities(input)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// ---------------------------------------------------------------------------
// Subtitle URL detection
// ---------------------------------------------------------------------------

/**
 * True when the URL path ends in .vtt, .srt or .webvtt (case-insensitive).
 * Query strings and fragments are ignored. Absolute URLs must be http/https;
 * relative paths are accepted too (useful before a base URL is known).
 */
export function isSubtitleUrl(url: string): boolean {
  if (typeof url !== 'string') return false
  const raw = url.trim()
  if (!raw) return false

  let pathname: string
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      return false
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    pathname = parsed.pathname
  } else {
    pathname = raw.split('#')[0].split('?')[0]
  }

  const segment = pathname.slice(pathname.lastIndexOf('/') + 1).toLowerCase()
  const dot = segment.lastIndexOf('.')
  if (dot <= 0 || dot === segment.length - 1) return false
  return SUBTITLE_EXTENSIONS.has(segment.slice(dot + 1))
}

// ---------------------------------------------------------------------------
// SRT / WebVTT parsing
// ---------------------------------------------------------------------------

// Hours are optional (WebVTT allows MM:SS.mmm); SRT normally uses HH:MM:SS,mmm.
// Fractional seconds may use '.' or ',' and 1-3 digits; extra text after the
// end timestamp is treated as WebVTT cue settings.
const TIMING_LINE_PATTERN =
  /^\s*((?:\d{1,3}:)?\d{1,2}:\d{1,2}[.,]\d{1,3})\s*-->\s*((?:\d{1,3}:)?\d{1,2}:\d{1,2}[.,]\d{1,3})(?:\s+.*)?\s*$/
const TIMESTAMP_PATTERN = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/

function parseTimestampMs(value: string): number | undefined {
  const match = TIMESTAMP_PATTERN.exec(value.trim())
  if (!match) return undefined
  const hours = match[1] === undefined ? 0 : Number(match[1])
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  if (minutes > 59 || seconds > 59) return undefined
  const milliseconds = Number(`${match[4]}000`.slice(0, 3))
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + milliseconds
}

interface ParsedTiming {
  startMs: number
  endMs: number
  separator: ',' | '.'
}

function parseTimingLine(line: string): ParsedTiming | undefined {
  const match = TIMING_LINE_PATTERN.exec(line)
  if (!match) return undefined
  const startMs = parseTimestampMs(match[1])
  const endMs = parseTimestampMs(match[2])
  if (startMs === undefined || endMs === undefined) return undefined
  return {
    startMs,
    // Malformed reversed timings are clamped instead of crashing/dropping text.
    endMs: Math.max(startMs, endMs),
    separator: match[1].includes(',') || match[2].includes(',') ? ',' : '.'
  }
}

function detectSubtitleFormat(text: string, format?: string): DetectedSubtitleFormat {
  const hint = typeof format === 'string' ? format.trim().toLowerCase() : ''
  if (hint === 'srt') return 'srt'
  if (hint === 'vtt' || hint === 'webvtt') return 'vtt'

  const lines = text.split('\n')
  const firstLine = (lines[0] ?? '').trim()
  if (/^WEBVTT(?:\s|$)/i.test(firstLine)) return 'vtt'

  let sawDot = false
  let sawComma = false
  for (const line of lines) {
    const timing = parseTimingLine(line)
    if (!timing) continue
    if (timing.separator === ',') sawComma = true
    else sawDot = true
    if (sawComma) return 'srt'
  }
  if (sawDot) return 'vtt'
  return 'unknown'
}

/** Strips subtitle markup while keeping the spoken text (+ line structure). */
function cleanCueText(rawLines: string[]): string {
  if (rawLines.length === 0) return ''
  const raw = rawLines.join('\n')
  const withBreaks = raw.replace(/<br\s*\/?>/gi, '\n')
  // Strip WebVTT cue tags such as <v Roger>, <c.yellow>, <00:00:01.000> and
  // simple SRT HTML tags (<i>, <b>, <font ...>). Decode entities afterwards so
  // an escaped "&lt;" stays literal text instead of becoming a tag.
  const withoutTags = withBreaks.replace(/<[^>]*>/g, '')
  const decoded = decodeHtmlEntities(withoutTags)
  return decoded
    .split('\n')
    .map((line) =>
      line
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter((line) => line.length > 0)
    .join('\n')
}

// Paragraph heuristics for the readable transcript. Cues close in time are
// joined into one paragraph; pauses, long accumulated text, or a full sentence
// after a reasonable chunk start a new paragraph.
const PARAGRAPH_GAP_MS = 2_000
const PARAGRAPH_SENTENCE_MIN_CHARS = 80
const PARAGRAPH_MAX_CHARS = 600
const TERMINAL_PUNCTUATION = /[.!?。！？…]["'”’)\]]*$/
const CJK_BOUNDARY = /[\u2e80-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/

function joinTranscript(left: string, right: string): string {
  if (!left) return right
  const leftChar = left[left.length - 1]
  const rightChar = right[0]
  if (leftChar && rightChar && CJK_BOUNDARY.test(leftChar) && CJK_BOUNDARY.test(rightChar)) {
    return `${left}${right}`
  }
  return `${left} ${right}`
}

/**
 * Merges cues into a readable plain-text transcript:
 * - Multi-line cues are flattened with spaces.
 * - A preceding cue ending in sentence punctuation breaks the paragraph once
 *   the current paragraph has at least 80 characters; otherwise a pause of at
 *   least 2,000 ms starts a new paragraph. Paragraphs also break once they
 *   reach 600 characters.
 * - Adjacent CJK text is joined without an extra space.
 */
function buildTranscript(cues: SubtitleCue[]): string {
  const paragraphs: string[] = []
  let current = ''
  let previousEndMs: number | undefined

  for (const cue of cues) {
    const cueText = cue.text.replace(/\s+/g, ' ').trim()
    if (!cueText) continue

    if (current) {
      const gap = previousEndMs === undefined ? 0 : cue.startMs - previousEndMs
      const sentenceBreak =
        current.length >= PARAGRAPH_SENTENCE_MIN_CHARS && TERMINAL_PUNCTUATION.test(current)
      if (gap >= PARAGRAPH_GAP_MS || sentenceBreak || current.length >= PARAGRAPH_MAX_CHARS) {
        paragraphs.push(current)
        current = ''
      }
    }

    current = joinTranscript(current, cueText)
    previousEndMs = cue.endMs
  }

  if (current) paragraphs.push(current)
  return paragraphs.join('\n\n')
}

/**
 * Parses SRT or WebVTT text.
 *
 * Tolerant by design: BOM/CRLF, leading cue numbers, WebVTT headers/cue ids,
 * NOTE/STYLE/REGION blocks, cue settings, multi-line cues, `<v>`/simple HTML
 * tags, inline WebVTT timestamp tags and basic HTML entities are handled.
 * Invalid timestamps/cues are skipped rather than throwing; a reversed
 * `end --> start` is clamped to `endMs = startMs`. Completely unrecognizable
 * text yields empty cues and text.
 *
 * `format` is a hint (`srt`, `vtt`, `webvtt`, `auto`/omitted). Unknown hints
 * fall back to auto-detection: a WEBVTT header or comma-free timing lines mean
 * WebVTT, comma timestamps mean SRT.
 *
 * Cue times are integer **milliseconds** (`startMs`/`endMs`). `text` is the
 * paragraph-merged transcript; `cue.text` preserves source line breaks.
 */
export function parseSubtitles(text: string, format?: SubtitleFormatHint): ParsedSubtitles {
  const normalized =
    typeof text === 'string'
      ? text.replace(/^\uFEFF+/, '').replace(/\r\n?/g, '\n')
      : ''
  const detected = detectSubtitleFormat(normalized, format)
  const lines = normalized.split('\n')
  const cues: SubtitleCue[] = []
  const skipVttBlocks = detected === 'vtt'
  let index = 0

  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()
    if (!trimmed) {
      index++
      continue
    }

    if (skipVttBlocks && /^(?:NOTE|STYLE|REGION)(?:\s|$)/i.test(trimmed)) {
      index++
      // Skip the metadata block until a blank line. Stop early if the next
      // timing line is encountered (tolerates a missing separating blank).
      while (index < lines.length) {
        if (!lines[index].trim()) {
          index++
          break
        }
        if (parseTimingLine(lines[index])) break
        index++
      }
      continue
    }

    const timing = parseTimingLine(line)
    if (!timing) {
      // Cue numbers, WebVTT ids, headers and stray text before a timing line.
      index++
      continue
    }

    index++
    const body: string[] = []
    while (index < lines.length) {
      const current = lines[index]
      const currentTrimmed = current.trim()
      if (!currentTrimmed) {
        index++
        break
      }
      if (parseTimingLine(current)) break
      // Missing blank line between SRT cues: "2" followed by the next timing.
      if (
        /^\d+$/.test(currentTrimmed) &&
        index + 1 < lines.length &&
        parseTimingLine(lines[index + 1])
      ) {
        break
      }
      body.push(current)
      index++
    }

    const cueText = cleanCueText(body)
    if (cueText) {
      cues.push({ startMs: timing.startMs, endMs: timing.endMs, text: cueText })
    }
  }

  return { format: detected, cues, text: buildTranscript(cues) }
}

// ---------------------------------------------------------------------------
// Public HTML <track>/<video>/<source> extraction
// ---------------------------------------------------------------------------

function findTagEnd(html: string, start: number): number {
  let quote: '"' | "'" | undefined
  for (let index = start + 1; index < html.length; index++) {
    const char = html[index]
    if (quote) {
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '>') return index
  }
  return -1
}

function parseAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {}
  const attributePattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let match: RegExpExecArray | null
  while ((match = attributePattern.exec(source)) !== null) {
    const name = match[1].toLowerCase()
    if (Object.prototype.hasOwnProperty.call(attributes, name)) continue
    attributes[name] = decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? '')
  }
  return attributes
}

interface StartTag {
  name: string
  attributes: Record<string, string>
  selfClosing: boolean
  end: number
}

function readStartTag(html: string, start: number): StartTag | undefined {
  const end = findTagEnd(html, start)
  if (end < 0) return undefined
  const content = html.slice(start + 1, end)
  const nameMatch = /^([a-zA-Z][a-zA-Z0-9:_-]*)/.exec(content)
  if (!nameMatch) return undefined
  const rest = content.slice(nameMatch[0].length)
  return {
    name: nameMatch[1].toLowerCase(),
    attributes: parseAttributes(rest),
    selfClosing: /\/\s*$/.test(rest),
    end
  }
}

const RAW_TEXT_TAGS = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
  'template',
  'plaintext'
])

function skipRawText(html: string, tag: string, from: number): number {
  if (tag === 'plaintext') return html.length
  const closePattern = new RegExp(`</${tag}\\s*>`, 'ig')
  closePattern.lastIndex = from
  const match = closePattern.exec(html)
  return match ? match.index + match[0].length : html.length
}

function* iterateStartTags(html: string): Generator<{ name: string; attributes: Record<string, string> }> {
  let index = 0
  while (index < html.length) {
    const lt = html.indexOf('<', index)
    if (lt < 0) return

    if (html.startsWith('<!--', lt)) {
      const commentEnd = html.indexOf('-->', lt + 4)
      index = commentEnd < 0 ? html.length : commentEnd + 3
      continue
    }

    const marker = html[lt + 1]
    if (marker === '!' || marker === '?') {
      const declarationEnd = html.indexOf('>', lt + 2)
      index = declarationEnd < 0 ? html.length : declarationEnd + 1
      continue
    }

    const end = findTagEnd(html, lt)
    if (end < 0) return
    const content = html.slice(lt + 1, end)
    if (content.startsWith('/')) {
      index = end + 1
      continue
    }

    const tag = readStartTag(html, lt)
    if (!tag) {
      index = lt + 1
      continue
    }

    index = end + 1
    if (RAW_TEXT_TAGS.has(tag.name) && !tag.selfClosing) {
      index = skipRawText(html, tag.name, index)
      continue
    }

    yield { name: tag.name, attributes: tag.attributes }
  }
}

interface RawTrack {
  src: string
  label: string
  lang: string
  kind: SubtitleTrackKind
}

interface RawSource {
  src: string
  type: string
  fromVideo: boolean
}

interface MediaDrafts {
  base: URL
  tracks: RawTrack[]
  sources: RawSource[]
}

function collectMediaDrafts(html: string, baseUrl: string): MediaDrafts {
  if (typeof html !== 'string') throw new TypeError('html 必须是字符串')
  const documentBase = parseBaseUrl(baseUrl)
  let baseHref: string | undefined
  const tracks: RawTrack[] = []
  const sources: RawSource[] = []

  for (const tag of iterateStartTags(html)) {
    if (tag.name === 'base') {
      if (baseHref === undefined) {
        const href = tag.attributes.href?.trim()
        if (href) baseHref = href
      }
      continue
    }

    if (tag.name === 'track') {
      const rawKind = tag.attributes.kind?.trim().toLowerCase()
      let kind: SubtitleTrackKind
      if (rawKind === undefined || rawKind === '' || rawKind === 'subtitles') kind = 'subtitles'
      else if (rawKind === 'captions') kind = 'captions'
      else continue

      const src = tag.attributes.src?.trim()
      if (!src) continue
      tracks.push({
        src,
        label: cleanLabel(tag.attributes.label ?? ''),
        lang: cleanLabel(tag.attributes.srclang ?? tag.attributes.lang ?? ''),
        kind
      })
      continue
    }

    if (tag.name === 'video') {
      const src = tag.attributes.src?.trim()
      if (src) sources.push({ src, type: '', fromVideo: true })
      continue
    }

    if (tag.name === 'source') {
      const src = tag.attributes.src?.trim()
      if (src) sources.push({ src, type: (tag.attributes.type ?? '').trim(), fromVideo: false })
    }
  }

  // HTML applies the first <base href> to the whole document, so resolve after
  // scanning. Invalid/non-http(s) base values are ignored.
  let base = documentBase
  if (baseHref !== undefined) {
    const resolved = resolveHttpUrl(baseHref, documentBase)
    if (resolved) base = new URL(resolved)
  }

  return { base, tracks, sources }
}

/**
 * Extracts subtitle/caption tracks from public HTML:
 * `<track kind="subtitles|captions" src=...>` (or a track with no kind, whose
 * HTML default is subtitles). `descriptions`, `chapters`, `metadata` and
 * unknown kinds are ignored.
 *
 * Relative URLs are resolved against a valid `<base href>` (first one), then
 * `baseUrl`. Only http(s) track URLs survive, so `javascript:`, `data:`,
 * `blob:` and similar schemes are ignored. Duplicate URLs are returned once in
 * document order. `srclang` becomes the returned `lang`; `label` is cleaned.
 *
 * Tracks are returned in a stable order and never fetched here. No private
 * site APIs or DRM handling are attempted.
 */
export function extractSubtitleTracks(html: string, baseUrl: string): SubtitleTrack[] {
  const { base, tracks: drafts } = collectMediaDrafts(html, baseUrl)
  const tracks = new Map<string, SubtitleTrack>()

  for (const draft of drafts) {
    const url = resolveHttpUrl(draft.src, base)
    if (!url) continue
    const existing = tracks.get(url)
    if (existing) {
      if (!existing.label && draft.label) existing.label = draft.label
      if (!existing.lang && draft.lang) existing.lang = draft.lang
      continue
    }
    tracks.set(url, { url, label: draft.label, lang: draft.lang, kind: draft.kind })
  }

  return [...tracks.values()]
}

function sourceLooksLikeVideo(source: RawSource): boolean {
  if (source.fromVideo) return true
  const type = source.type.trim().toLowerCase()
  const mime = type.split(';')[0].trim()
  if (mime) {
    if (mime.startsWith('video/')) return true
    if (mime.startsWith('audio/') || mime.startsWith('image/')) return false
    if (VIDEO_MANIFEST_TYPES.has(mime)) return true
  }

  let path = source.src.split('#')[0].split('?')[0]
  try {
    path = new URL(source.src).pathname
  } catch {
    // Keep the raw path for relative src values.
  }
  const segment = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  const dot = segment.lastIndexOf('.')
  if (dot <= 0 || dot === segment.length - 1) return false
  return VIDEO_EXTENSIONS.has(segment.slice(dot + 1))
}

/**
 * Optional helper: extracts direct public media URLs from `<video src>` and
 * suitable `<source src>` elements. Sources are kept when they are inside a
 * `<video>` tag, have a `video/` or HLS/DASH manifest MIME type, or (when the
 * type is absent/unknown) use a known video extension. Audio/image sources are
 * skipped. Relative URLs resolve like subtitle tracks; non-http(s) URLs are
 * ignored. These are ordinary direct sources only—no platform-specific
 * extraction, login, token generation or DRM bypass is implemented.
 */
export function extractVideoSources(html: string, baseUrl: string): VideoSource[] {
  const { base, sources: drafts } = collectMediaDrafts(html, baseUrl)
  const sources = new Map<string, VideoSource>()

  for (const draft of drafts) {
    if (!sourceLooksLikeVideo(draft)) continue
    const url = resolveHttpUrl(draft.src, base)
    if (!url) continue
    const existing = sources.get(url)
    if (existing) {
      if (!existing.type && draft.type) existing.type = draft.type
      continue
    }
    sources.set(url, { url, type: draft.type })
  }

  return [...sources.values()]
}
