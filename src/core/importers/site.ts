/**
 * Pure site-crawling planning helpers: URL normalization, link extraction,
 * robots.txt matching and a small deterministic page planner.
 *
 * This module never performs network requests and never touches the DOM
 * implementation (no jsdom). The caller fetches pages/robots.txt and decides
 * what to do with the plan. Only publicly reachable http(s) URLs are handled;
 * nothing here tries to bypass logins, paywalls, anti-bot measures or DRM.
 */

export interface SiteLink {
  /** Normalized absolute http(s) URL without a fragment. */
  url: string
  /** Cleaned anchor text (falls back to the anchor's `title` attribute). */
  anchorText: string
}

export interface SitePage extends SiteLink {
  /** Distance from the page passed to `planSitePages`: the start page is 0. */
  depth: number
}

export interface RobotsRule {
  type: 'allow' | 'disallow'
  path: string
}

export interface RobotsRules {
  /** Requested user agent, or `*` when the parser defaulted to the wildcard group. */
  userAgent: string
  /** Lower-cased group tokens whose rules were selected. */
  matchedGroups: string[]
  rules: RobotsRule[]
  crawlDelaySeconds?: number
  sitemaps: string[]
}

export interface SitePlanOptions {
  /** Keep links on the same scheme + host + port as the start page. Defaults to true. */
  sameOrigin?: boolean
  /** Maximum total pages tracked by the state (start page included). Hard-capped at 30. */
  maxPages?: number
  /** Maximum depth below the start page. Starts at 0; hard-capped at 2. */
  maxDepth?: number
  /** Optional robots policy/rules; disallowed links are skipped. */
  robots?: RobotsRules | readonly RobotsRule[]
}

export interface SitePlanState {
  /** URLs already visited or emitted. The planner marks pages as seen before returning them. */
  visited: Set<string>
  /** Depth per URL. Created by `createSitePlanState`; filled in when omitted. */
  depths?: Map<string, number>
}

const DEFAULT_MAX_PAGES = 30
const HARD_MAX_PAGES = 30
const DEFAULT_MAX_DEPTH = 2
const HARD_MAX_DEPTH = 2

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

function preview(value: string): string {
  const oneLine = value.replace(/\s+/g, ' ').trim()
  return oneLine.length > 200 ? `${oneLine.slice(0, 197)}...` : oneLine
}

function parseHttpUrl(input: string, baseUrl: string | undefined, label: string): URL {
  if (typeof input !== 'string') throw new TypeError(`${label} 必须是字符串`)
  const raw = input.trim()
  if (!raw) throw new TypeError(`${label} 不能为空`)

  let parsed: URL
  if (baseUrl !== undefined) {
    const base = parseHttpUrl(baseUrl, undefined, 'baseUrl')
    try {
      parsed = new URL(raw, base)
    } catch {
      throw new Error(`无效的 ${label}：${preview(raw)}`)
    }
  } else {
    try {
      parsed = new URL(raw)
    } catch {
      throw new Error(`无效的 ${label}：${preview(raw)}`)
    }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http/https ${label}，收到 ${parsed.protocol}`)
  }
  if (!parsed.hostname) throw new Error(`无效的 ${label}：${preview(raw)}`)
  return parsed
}

/** Best-effort http(s) URL parser used for individual links; never throws. */
function tryHttpUrl(input: unknown, base?: URL): URL | undefined {
  if (typeof input !== 'string') return undefined
  const raw = input.trim()
  if (!raw) return undefined
  try {
    const parsed = base ? new URL(raw, base) : new URL(raw)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return undefined
    }
    parsed.hash = ''
    return parsed
  } catch {
    return undefined
  }
}

/**
 * Resolves a URL against an optional base and returns a normalized absolute
 * http(s) URL with the fragment removed. Throws a descriptive Error for empty,
 * relative-without-base, non-http(s) or otherwise invalid input.
 */
export function normalizeUrl(input: string, baseUrl?: string): string {
  const parsed = parseHttpUrl(input, baseUrl, 'URL')
  parsed.hash = ''
  return parsed.toString()
}

/**
 * True when both inputs are valid http(s) URLs with the same scheme, host and
 * port. Invalid URLs compare as false. Fragments and paths are irrelevant.
 */
export function sameOrigin(a: string, b: string): boolean {
  const left = tryHttpUrl(a)
  const right = tryHttpUrl(b)
  return left !== undefined && right !== undefined && left.origin === right.origin
}

// ---------------------------------------------------------------------------
// HTML entity/tag helpers (deliberately minimal; no jsdom)
// ---------------------------------------------------------------------------

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  copy: '©',
  deg: '°',
  divide: '÷',
  euro: '€',
  gt: '>',
  hellip: '…',
  laquo: '«',
  ldquo: '“',
  lt: '<',
  mdash: '—',
  middot: '·',
  nbsp: '\u00a0',
  ndash: '–',
  para: '¶',
  pound: '£',
  quot: '"',
  raquo: '»',
  rdquo: '”',
  reg: '®',
  sect: '§',
  times: '×',
  trade: '™',
  yen: '¥'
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

/** Collapses whitespace and removes control characters from text/labels. */
function cleanLabel(input: string): string {
  return decodeHtmlEntities(input)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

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

/** Returns the index just past the matching raw-text close tag, or html.length. */
function skipRawText(html: string, tag: string, from: number): number {
  if (tag === 'plaintext') return html.length
  const closePattern = new RegExp(`</${tag}\\s*>`, 'ig')
  closePattern.lastIndex = from
  const match = closePattern.exec(html)
  return match ? match.index + match[0].length : html.length
}

// ---------------------------------------------------------------------------
// Link extraction
// ---------------------------------------------------------------------------

const ATTACHMENT_EXTENSIONS = new Set([
  // documents
  'pdf',
  'doc',
  'docx',
  'rtf',
  'odt',
  'ods',
  'odp',
  'epub',
  // archives / installers
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  'zst',
  'exe',
  'msi',
  'dmg',
  'apk',
  'iso',
  'bin',
  'jar',
  'swf',
  // images
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'tif',
  'tiff',
  'svg',
  'ico',
  'avif',
  'heic',
  'heif',
  'psd',
  'ai',
  'eps',
  // audio
  'mp3',
  'wav',
  'm4a',
  'aac',
  'ogg',
  'oga',
  'flac',
  'opus',
  'wma',
  'amr',
  'mid',
  'midi',
  // video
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
  // web fonts
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot'
])

function isAttachmentUrl(url: URL): boolean {
  let path: string
  try {
    path = decodeURIComponent(url.pathname)
  } catch {
    path = url.pathname
  }
  const base = path.slice(path.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return false
  return ATTACHMENT_EXTENSIONS.has(base.slice(dot + 1).toLowerCase())
}

interface RawAnchor {
  href?: string
  title?: string
  textParts: string[]
}

function finalizeAnchor(anchors: RawAnchor[], anchor: RawAnchor | undefined): void {
  if (anchor) anchors.push(anchor)
}

function collectAnchors(html: string): { anchors: RawAnchor[]; baseHref?: string } {
  const anchors: RawAnchor[] = []
  let baseHref: string | undefined
  let active: RawAnchor | undefined
  let index = 0

  while (index < html.length) {
    const lt = html.indexOf('<', index)
    if (lt < 0) {
      if (active) active.textParts.push(html.slice(index))
      break
    }

    if (lt > index && active) active.textParts.push(html.slice(index, lt))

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
    if (end < 0) {
      if (active) active.textParts.push(html.slice(lt))
      break
    }
    const content = html.slice(lt + 1, end)

    if (content.startsWith('/')) {
      const closeMatch = /^\/\s*([a-zA-Z][a-zA-Z0-9:_-]*)/.exec(content)
      if (closeMatch && closeMatch[1].toLowerCase() === 'a') {
        finalizeAnchor(anchors, active)
        active = undefined
      }
      index = end + 1
      continue
    }

    const tag = readStartTag(html, lt)
    if (!tag) {
      if (active) active.textParts.push('<')
      index = lt + 1
      continue
    }

    if (RAW_TEXT_TAGS.has(tag.name) && !tag.selfClosing) {
      index = skipRawText(html, tag.name, end + 1)
      continue
    }

    if (tag.name === 'base' && baseHref === undefined) {
      const href = tag.attributes.href
      if (href !== undefined && href.trim() !== '') baseHref = href
    } else if (tag.name === 'a') {
      finalizeAnchor(anchors, active)
      const anchor: RawAnchor = { textParts: [] }
      if (tag.attributes.href !== undefined) anchor.href = tag.attributes.href
      if (tag.attributes.title !== undefined) anchor.title = tag.attributes.title
      if (tag.selfClosing) anchors.push(anchor)
      else active = anchor
    } else if (active && tag.name === 'img') {
      const alt = tag.attributes.alt
      if (alt) active.textParts.push(` ${alt} `)
    }

    index = end + 1
  }

  finalizeAnchor(anchors, active)
  return { anchors, baseHref }
}

/**
 * Extracts navigable links from an HTML string without jsdom.
 *
 * - Relative links are resolved against the first `<base href>` (if valid and
 *   http/https), otherwise against `baseUrl`.
 * - Fragments are removed; fragment-only anchors are skipped.
 * - Only http/https links survive (mailto:, javascript:, data:, etc. are ignored).
 * - Obvious non-page attachments (PDF, office documents, archives, images,
 *   audio/video, fonts, installers) are filtered by URL path extension.
 * - Duplicate normalized URLs are returned once, in first-seen order. A later
 *   non-empty anchor text fills in an earlier empty one.
 *
 * Invalid `html`/`baseUrl` arguments raise descriptive errors; malformed
 * individual links are skipped.
 */
export function extractLinks(html: string, baseUrl: string): SiteLink[] {
  if (typeof html !== 'string') throw new TypeError('html 必须是字符串')
  const documentBase = parseHttpUrl(baseUrl, undefined, 'baseUrl')
  const { anchors, baseHref } = collectAnchors(html)

  let effectiveBase = documentBase
  if (baseHref !== undefined) {
    const parsedBase = tryHttpUrl(baseHref, documentBase)
    if (parsedBase) effectiveBase = parsedBase
  }

  const links = new Map<string, SiteLink>()
  for (const anchor of anchors) {
    const href = anchor.href?.trim()
    if (!href || href.startsWith('#')) continue
    const resolved = tryHttpUrl(href, effectiveBase)
    if (!resolved || isAttachmentUrl(resolved)) continue

    const url = resolved.toString()
    const rawText = anchor.textParts.join('')
    const anchorText = cleanLabel(rawText) || cleanLabel(anchor.title ?? '')
    const existing = links.get(url)
    if (existing) {
      if (!existing.anchorText && anchorText) existing.anchorText = anchorText
      continue
    }
    links.set(url, { url, anchorText })
  }

  return [...links.values()]
}

// ---------------------------------------------------------------------------
// robots.txt
// ---------------------------------------------------------------------------

interface RobotsGroup {
  userAgents: string[]
  rules: RobotsRule[]
  crawlDelaySeconds?: number
  /** True once the group has seen an Allow/Disallow/Crawl-delay line. */
  hasDirectives: boolean
}

function normalizeAgentToken(value: string): string {
  const lower = value.trim().toLowerCase()
  if (!lower) return ''
  if (lower[0] === '*') return '*'
  return lower.split(/[\s/]/)[0] ?? ''
}

/** Splits a UA string into lower-case tokens, dropping version punctuation noise. */
function userAgentTokens(value: string): Set<string> {
  const tokens = new Set<string>()
  for (const token of value.trim().toLowerCase().split(/[^a-z0-9._+-]+/)) {
    if (token) tokens.add(token)
  }
  return tokens
}

function selectGroups(groups: RobotsGroup[], userAgent?: string): { selected: RobotsGroup[]; matched: string[] } {
  const requested = userAgent?.trim() ?? ''
  const wildcardOnly = requested === '' || requested === '*'
  const selected: RobotsGroup[] = []
  const matched = new Set<string>()

  if (!wildcardOnly) {
    const tokens = userAgentTokens(requested)
    for (const group of groups) {
      const groupMatches = group.userAgents.filter((agent) => agent !== '*' && tokens.has(agent))
      if (groupMatches.length > 0) {
        selected.push(group)
        for (const agent of groupMatches) matched.add(agent)
      }
    }
  }

  if (selected.length === 0) {
    for (const group of groups) {
      if (group.userAgents.includes('*')) {
        selected.push(group)
        matched.add('*')
      }
    }
  }

  return { selected, matched: [...matched] }
}

/**
 * Parses a robots.txt body. Field names and user-agent tokens are matched
 * case-insensitively. Supports `User-agent` groups (`*` and named tokens),
 * `Allow`, `Disallow` (including an empty Disallow, which allows everything),
 * `Crawl-delay` and `Sitemap`; unknown/malformed lines are ignored.
 *
 * `userAgent` selects named groups when their product token occurs in it
 * (e.g. `MyBot` matches `MyBot/1.0`). Specific groups replace `*` groups; if
 * no specific group matches, the `*` groups are used. Multiple matching groups
 * are merged.
 */
export function parseRobotsTxt(text: string, userAgent?: string): RobotsRules {
  if (typeof text !== 'string') throw new TypeError('robots.txt 内容必须是字符串')
  if (userAgent !== undefined && typeof userAgent !== 'string') {
    throw new TypeError('userAgent 必须是字符串')
  }

  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const groups: RobotsGroup[] = []
  const sitemaps = new Set<string>()
  let current: RobotsGroup | undefined

  for (const rawLine of body.split(/\r\n|\r|\n/)) {
    const hash = rawLine.indexOf('#')
    const line = (hash >= 0 ? rawLine.slice(0, hash) : rawLine).trim()
    if (!line) continue
    const colon = line.indexOf(':')
    if (colon < 0) continue

    const field = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()

    if (field === 'user-agent') {
      const token = normalizeAgentToken(value)
      if (!token) continue
      if (!current || current.hasDirectives) {
        current = { userAgents: [], rules: [], hasDirectives: false }
        groups.push(current)
      }
      if (!current.userAgents.includes(token)) current.userAgents.push(token)
      continue
    }

    if (field === 'sitemap') {
      if (value) sitemaps.add(value)
      continue
    }

    if (!current) continue

    if (field === 'allow' || field === 'disallow') {
      current.hasDirectives = true
      // An empty Allow/Disallow contributes no rule; an empty Disallow is the
      // conventional way to explicitly allow everything in the group.
      if (value) current.rules.push({ type: field === 'allow' ? 'allow' : 'disallow', path: value })
      continue
    }

    if (field === 'crawl-delay') {
      current.hasDirectives = true
      const seconds = Number(value)
      if (Number.isFinite(seconds) && seconds >= 0) current.crawlDelaySeconds = seconds
    }
  }

  const { selected, matched } = selectGroups(groups, userAgent)
  const rules: RobotsRule[] = []
  let crawlDelaySeconds: number | undefined
  for (const group of selected) {
    rules.push(...group.rules)
    if (group.crawlDelaySeconds !== undefined) {
      crawlDelaySeconds =
        crawlDelaySeconds === undefined ? group.crawlDelaySeconds : Math.max(crawlDelaySeconds, group.crawlDelaySeconds)
    }
  }

  const result: RobotsRules = {
    userAgent: userAgent?.trim() || '*',
    matchedGroups: matched,
    rules,
    sitemaps: [...sitemaps]
  }
  if (crawlDelaySeconds !== undefined) result.crawlDelaySeconds = crawlDelaySeconds
  return result
}

/** Decodes unreserved percent-escapes and upper-cases reserved escape hex digits. */
function normalizeRobotsTarget(value: string): string {
  return value.replace(/%([0-9a-fA-F]{2})/g, (match, hex: string) => {
    const codePoint = Number.parseInt(hex, 16)
    const char = String.fromCharCode(codePoint)
    if (/[A-Za-z0-9._~-]/.test(char)) return char
    return `%${hex.toUpperCase()}`
  })
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
}

function robotsRuleMatches(pattern: string, target: string): boolean {
  const anchored = pattern.endsWith('$')
  const prefix = anchored ? pattern.slice(0, -1) : pattern
  const source = `^${prefix.split('*').map(escapeRegExp).join('[\\s\\S]*')}${anchored ? '$' : ''}`
  try {
    return new RegExp(source).test(target)
  } catch {
    return false
  }
}

function robotRuleList(
  rules: RobotsRules | readonly RobotsRule[] | null | undefined
): readonly RobotsRule[] | undefined {
  if (Array.isArray(rules)) return rules as readonly RobotsRule[]
  if (rules && typeof rules === 'object' && Array.isArray((rules as RobotsRules).rules)) {
    return (rules as RobotsRules).rules
  }
  return undefined
}

/**
 * Checks a URL against a parsed robots policy (or a bare rule array).
 *
 * The URL path + query string is matched against Allow/Disallow rules. `*`
 * matches any run of characters and a trailing `$` anchors the pattern to the
 * end. The longest matching pattern wins; when an Allow and Disallow pattern
 * have equal length, Allow wins. Paths/queries are case-sensitive (the URL
 * parser already lower-cases scheme and hostname), while percent-encoding hex
 * digits are normalized.
 *
 * An invalid/non-http(s) URL, or a missing/malformed policy, returns `false`
 * (fail closed). Empty rule lists allow everything.
 */
export function isAllowedByRobots(
  url: string,
  rules: RobotsRules | readonly RobotsRule[]
): boolean {
  if (typeof url !== 'string') return false
  const parsed = tryHttpUrl(url)
  if (!parsed) return false
  const list = robotRuleList(rules)
  if (!list) return false

  const target = normalizeRobotsTarget(`${parsed.pathname}${parsed.search}`)
  let best: { length: number; allow: boolean } | undefined

  for (const rule of list) {
    if (!rule || (rule.type !== 'allow' && rule.type !== 'disallow') || typeof rule.path !== 'string') {
      continue
    }
    if (!rule.path) continue
    const pattern = normalizeRobotsTarget(rule.path)
    if (!robotsRuleMatches(pattern, target)) continue

    const length = pattern.length
    const allow = rule.type === 'allow'
    if (
      best === undefined ||
      length > best.length ||
      (length === best.length && allow && !best.allow)
    ) {
      best = { length, allow }
    }
  }

  return best ? best.allow : true
}

// ---------------------------------------------------------------------------
// Crawl planning
// ---------------------------------------------------------------------------

/** Creates an empty planner state. URLs in `visited` are normalized absolute URLs. */
export function createSitePlanState(): SitePlanState {
  return { visited: new Set<string>(), depths: new Map<string, number>() }
}

function integerOption(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string
): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} 必须是有限数字`)
  }
  const integer = Math.floor(value)
  if (integer < minimum) throw new RangeError(`${name} 不能小于 ${minimum}`)
  return Math.min(integer, maximum)
}

/**
 * Produces the pages discovered while expanding one page of a site crawl.
 *
 * Semantics:
 * - The first call with an empty state returns the start page itself (depth 0,
 *   empty anchorText) followed by allowed links at depth 1. The start page is
 *   included only if `state.visited` does not already contain it.
 * - Every returned page is added to `state.visited` and `state.depths`.
 * - Later calls pass a previously returned page's URL and its HTML; that page
 *   is already visited, so only its new same-origin children are returned at
 *   `depth + 1`. A link already present in `state.visited` is never returned
 *   again, even if the current HTML was passed twice.
 * - `maxPages` counts all URLs tracked by the state (the start page included)
 *   and is default/hard-capped at 30. `maxDepth` defaults to and is hard-capped
 *   at 2. `maxPages: 1` returns only the start page; `maxDepth: 0` returns no
 *   links.
 * - Links from `extractLinks` are used, so fragments are gone, attachments
 *   are filtered, and identical URLs are de-duplicated. Same-origin checking
 *   uses the page passed as `startUrl`; disable it explicitly with
 *   `{ sameOrigin: false }`.
 * - If `robots` is supplied, disallowed links are skipped. The start page is
 *   assumed to have been fetched by the caller already.
 *
 * No network requests are made. Invalid URLs/options/state throw descriptive
 * errors; individual bad links are skipped by `extractLinks`.
 */
export function planSitePages(
  startUrl: string,
  html: string,
  options: SitePlanOptions = {},
  state: SitePlanState = createSitePlanState()
): SitePage[] {
  if (typeof html !== 'string') throw new TypeError('html 必须是字符串')
  if (options === null || typeof options !== 'object') throw new TypeError('options 必须是对象')
  if (options.sameOrigin !== undefined && typeof options.sameOrigin !== 'boolean') {
    throw new TypeError('options.sameOrigin 必须是布尔值')
  }
  if (!state || typeof state !== 'object' || !(state.visited instanceof Set)) {
    throw new TypeError('state.visited 必须是 Set')
  }
  let depths = state.depths
  if (depths === undefined) {
    depths = new Map<string, number>()
    state.depths = depths
  } else if (!(depths instanceof Map)) {
    throw new TypeError('state.depths 必须是 Map')
  }

  const maxPages = integerOption(options.maxPages, DEFAULT_MAX_PAGES, 1, HARD_MAX_PAGES, 'options.maxPages')
  const maxDepth = integerOption(options.maxDepth, DEFAULT_MAX_DEPTH, 0, HARD_MAX_DEPTH, 'options.maxDepth')
  const keepSameOrigin = options.sameOrigin !== false

  const start = parseHttpUrl(startUrl, undefined, 'startUrl')
  start.hash = ''
  const startKey = start.toString()
  const knownDepth = depths.get(startKey)
  const currentDepth =
    knownDepth !== undefined && Number.isFinite(knownDepth) ? Math.max(0, Math.floor(knownDepth)) : 0
  if (!depths.has(startKey)) depths.set(startKey, currentDepth)

  const pages: SitePage[] = []
  if (
    currentDepth <= maxDepth &&
    state.visited.size < maxPages &&
    !state.visited.has(startKey)
  ) {
    state.visited.add(startKey)
    pages.push({ url: startKey, depth: currentDepth, anchorText: '' })
  }

  const nextDepth = currentDepth + 1
  if (nextDepth > maxDepth || state.visited.size >= maxPages) return pages

  for (const link of extractLinks(html, startKey)) {
    if (state.visited.size >= maxPages) break
    if (state.visited.has(link.url)) continue
    if (keepSameOrigin && !sameOrigin(link.url, startKey)) continue
    if (options.robots !== undefined && !isAllowedByRobots(link.url, options.robots)) continue

    state.visited.add(link.url)
    depths.set(link.url, nextDepth)
    pages.push({ url: link.url, depth: nextDepth, anchorText: link.anchorText })
  }

  return pages
}
