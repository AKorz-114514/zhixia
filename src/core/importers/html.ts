import { JSDOM } from 'jsdom'
import { Readability } from '@mozilla/readability'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import {
  ImportError,
  baseName,
  cleanText,
  decodeTextBytes,
  errorMessage,
  titleFromFileName,
  type ParsedImport
} from './types.js'
import { parseText } from './text.js'
import {
  isSameSiteHost,
  sanitizeCookieHeader,
  sanitizeRequestHeaders,
  sanitizeUserAgent
} from '../site-auth.js'

export interface ParseHtmlOptions {
  /** Maximum number of characters kept in `text`. Defaults to 1,000,000. */
  maxChars?: number
}

export interface FetchWebPageOptions {
  /** Total timeout for connect + headers + body, in milliseconds. Defaults to 15,000. */
  timeoutMs?: number
  /** Maximum response body size in bytes. Defaults to 3 MiB. */
  maxBytes?: number
  /** Allow localhost / private / reserved addresses (tests, local intranet). Defaults to false. */
  allowPrivate?: boolean
  /**
   * Cookie header value from a site account (e.g. `z_c0=...; d_c0=...`).
   * Main process only: never log it or send it to the renderer. It is sent
   * only to the original site and same-site redirect targets.
   */
  cookie?: string
  /** Replaces the default importer User-Agent for same-site requests. */
  userAgent?: string
  /**
   * Extra allowlisted request headers (see `SAFE_REQUEST_HEADER_NAMES`).
   * Unknown, credential-bearing or malformed headers are ignored; they are
   * also stripped on cross-site redirects.
   */
  headers?: Record<string, string>
}

const DEFAULT_MAX_CHARS = 1_000_000
const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_BYTES = 3 * 1024 * 1024
const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const DEFAULT_ACCEPT = 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1'
const DEFAULT_USER_AGENT = 'ZhixiaImporter/0.1 (+https://zhixia.local)'
const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TFOOT',
  'THEAD',
  'TR',
  'UL'
])

function metaContent(document: Document, selectors: string[]): string | undefined {
  for (const selector of selectors) {
    const element = document.querySelector(selector)
    const content = element?.getAttribute('content')?.trim()
    if (content) return content
  }
  return undefined
}

function resolveUrl(href: string | null | undefined, base: string | undefined): string | undefined {
  const raw = href?.trim()
  if (!raw) return undefined
  try {
    return new URL(raw, base).toString()
  } catch {
    return undefined
  }
}

function normalizeHttpUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ImportError('INVALID_URL', `无效的 URL：${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ImportError('UNSUPPORTED_PROTOCOL', `仅支持 http/https 链接，收到 ${url.protocol}`)
  }
  if (!url.hostname) {
    throw new ImportError('INVALID_URL', `无效的 URL：${raw}`)
  }
  return url
}

/** Block-aware plain-text rendering of a DOM subtree, used as the Readability fallback. */
function domText(root: Node): string {
  const out: string[] = []
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      out.push(node.textContent ?? '')
      return
    }
    if (node.nodeType !== 1) return
    const element = node as Element
    const tag = element.tagName.toUpperCase()
    if (tag === 'BR') {
      out.push('\n')
      return
    }
    if (tag === 'TD' || tag === 'TH') out.push(' ')
    const block = BLOCK_TAGS.has(tag)
    if (block) out.push('\n')
    for (const child of Array.from(element.childNodes)) walk(child)
    if (block) out.push('\n')
  }
  walk(root)
  return cleanText(out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n'))
}

/**
 * Extracts the readable article from HTML using JSDOM + Readability.
 * Scripts are never executed (JSDOM's default) and script/style/noscript
 * nodes are removed before parsing. When Readability returns nothing, falls
 * back to the cleaned body text and records a warning.
 */
export async function parseHtml(
  html: string,
  url?: string,
  options: ParseHtmlOptions = {}
): Promise<ParsedImport> {
  const maxChars = options.maxChars !== undefined && options.maxChars > 0 ? Math.floor(options.maxChars) : DEFAULT_MAX_CHARS
  const warnings: string[] = []

  let baseUrl: string | undefined
  let parsedUrl: URL | undefined
  if (url !== undefined) {
    const candidate = url.trim()
    if (candidate) {
      parsedUrl = normalizeHttpUrl(candidate)
      baseUrl = parsedUrl.toString()
    }
  }

  const dom = new JSDOM(typeof html === 'string' ? html : '', {
    url: baseUrl ?? 'about:blank',
    contentType: 'text/html',
    // runScripts stays unset: scripts are parsed but never executed, and no
    // subresources (images, stylesheets, frames) are fetched.
    pretendToBeVisual: false
  })

  try {
    const document = dom.window.document

    // Snapshot metadata before Readability mutates the document.
    const documentTitle = document.title.trim() || undefined
    const metaTitle = metaContent(document, [
      'meta[property="og:title"]',
      'meta[name="twitter:title"]',
      'meta[name="title"]'
    ])
    const metaAuthor = metaContent(document, [
      'meta[name="author"]',
      'meta[property="article:author"]',
      'meta[name="byl"]',
      'meta[property="og:article:author"]'
    ])
    const metaSiteName = metaContent(document, [
      'meta[property="og:site_name"]',
      'meta[name="application-name"]',
      'meta[name="apple-mobile-web-app-title"]'
    ])
    const metaPublished = metaContent(document, [
      'meta[property="article:published_time"]',
      'meta[name="article:published_time"]',
      'meta[name="date"]',
      'meta[name="pubdate"]',
      'meta[itemprop="datePublished"]'
    ])
    const timeElement = document.querySelector('time[datetime]')
    const timeDatetime = timeElement?.getAttribute('datetime')?.trim() || undefined
    const canonicalHref = document.querySelector('link[rel="canonical"]')?.getAttribute('href')?.trim() || undefined
    const canonicalUrl = resolveUrl(canonicalHref, baseUrl)

    // Never let scripts, styles or noscript contents leak into extracted text.
    for (const element of Array.from(document.querySelectorAll('script, style, noscript'))) {
      element.remove()
    }

    const fallbackText = document.body ? domText(document.body) : ''

    let article: ReturnType<Readability<string>['parse']> = null
    try {
      article = new Readability(document).parse()
    } catch (error) {
      warnings.push(`Readability 解析失败，已回退为页面全文：${errorMessage(error)}`)
    }

    let text = cleanText(article?.textContent ?? '')
    if (text.length === 0) {
      text = fallbackText
      if (!warnings.some((warning) => warning.startsWith('Readability'))) {
        warnings.push('Readability 未能提取正文，已回退为页面全文')
      }
    }

    if (text.length > maxChars) {
      text = text.slice(0, maxChars)
      warnings.push(`正文内容过长，已截断至 ${maxChars} 个字符`)
    }

    const title = article?.title?.trim() || documentTitle || metaTitle || parsedUrl?.hostname || '未命名网页'
    const author = article?.byline?.trim() || metaAuthor
    const siteName = metaSiteName || article?.siteName?.trim() || parsedUrl?.hostname
    const publishedAt = timeDatetime || article?.publishedTime?.trim() || metaPublished

    if (text.length === 0) {
      warnings.push('未能从网页中提取到正文内容')
    }

    const result: ParsedImport = {
      kind: 'html',
      sourceKind: parsedUrl ? 'url' : 'file',
      title,
      text,
      pages: [{ text }],
      mimeType: 'text/html',
      images: [],
      warnings
    }
    if (author) result.author = author
    if (siteName) result.siteName = siteName
    if (publishedAt) result.publishedAt = publishedAt
    if (canonicalUrl) result.canonicalUrl = canonicalUrl
    if (baseUrl) result.finalUrl = baseUrl
    return result
  } finally {
    dom.window.close()
  }
}

// ---------------------------------------------------------------------------
// Address validation (SSRF guard)
// ---------------------------------------------------------------------------

function ipv4ToBytes(ip: string): number[] | undefined {
  const parts = ip.split('.')
  if (parts.length !== 4) return undefined
  const bytes: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const value = Number(part)
    if (value > 255) return undefined
    bytes.push(value)
  }
  return bytes
}

function isPrivateIPv4Bytes(b: number[]): boolean {
  if (b.length !== 4) return true
  const [a, c, d] = b
  if (a === 0) return true // 0.0.0.0/8 "this network"
  if (a === 10) return true // private
  if (a === 100 && c >= 64 && c <= 127) return true // CGNAT 100.64.0.0/10
  if (a === 127) return true // loopback
  if (a === 169 && c === 254) return true // link-local / cloud metadata
  if (a === 172 && c >= 16 && c <= 31) return true // private
  if (a === 192 && c === 0 && d === 0) return true // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && c === 0 && d === 2) return true // TEST-NET-1
  if (a === 192 && c === 168) return true // private
  if (a === 198 && (c === 18 || c === 19)) return true // benchmarking
  if (a === 198 && c === 51 && d === 100) return true // TEST-NET-2
  if (a === 203 && c === 0 && d === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast, reserved, broadcast
  return false
}

function isPrivateIPv4(ip: string): boolean {
  const bytes = ipv4ToBytes(ip)
  return bytes ? isPrivateIPv4Bytes(bytes) : true
}

/** Parses IPv4-embedded / compressed / zone-scoped IPv6 text into 16 bytes. */
function ipv6ToBytes(input: string): number[] | undefined {
  let text = input.trim().toLowerCase()
  const zone = text.indexOf('%')
  if (zone >= 0) text = text.slice(0, zone)
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  if (!text.includes(':')) return undefined

  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  if (tail.includes('.')) {
    const v4 = ipv4ToBytes(tail)
    if (!v4) return undefined
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const parseGroups = (part: string): string[] => (part ? part.split(':') : [])
  const head = parseGroups(halves[0])
  const rest = halves.length === 2 ? parseGroups(halves[1]) : []
  let groups: string[]
  if (halves.length === 2) {
    const missing = 8 - head.length - rest.length
    if (missing < 1) return undefined
    groups = [...head, ...Array<string>(missing).fill('0'), ...rest]
  } else {
    groups = head
  }
  if (groups.length !== 8) return undefined

  const bytes: number[] = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined
    const value = Number.parseInt(group, 16)
    bytes.push(value >> 8, value & 0xff)
  }
  return bytes
}

function prefixZero(b: number[], start: number, end: number): boolean {
  for (let i = start; i < end; i++) if (b[i] !== 0) return false
  return true
}

function isPrivateIPv6Bytes(b: number[]): boolean {
  if (b.length !== 16) return true

  // ::/96 (IPv4-compatible, includes :: and ::1) is reserved and never a
  // legitimate public destination, so block it outright.
  if (prefixZero(b, 0, 12)) return true
  // ::ffff:0:0/96 (IPv4-mapped) inherits IPv4 rules.
  if (prefixZero(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) {
    return isPrivateIPv4Bytes(b.slice(12))
  }

  // 64:ff9b::/96 well-known NAT64 prefix; 64:ff9b:1::/48 local-use NAT64.
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (prefixZero(b, 4, 12)) return isPrivateIPv4Bytes(b.slice(12))
    if (prefixZero(b, 4, 6)) return true
  }
  // 6to4 2002::/16 embeds an IPv4 address in bytes 2..5.
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateIPv4Bytes(b.slice(2, 6))
  // Teredo 2001:0000::/32 embeds addresses and is deprecated.
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true
  // 2001:db8::/32 documentation, 2001:2::/48 benchmarking, ORCHIDv1/v2.
  if (b[0] === 0x20 && b[1] === 0x01) {
    if (b[2] === 0x0d && b[3] === 0xb8) return true
    if (b[2] === 0x00 && b[3] === 0x02) return true
    if (b[2] === 0x00 && b[3] === 0x10) return true
    if (b[2] === 0x00 && b[3] === 0x20) return true
  }
  // 3fff::/20 documentation prefix.
  if (b[0] === 0x3f && b[1] === 0xff && (b[2] & 0xf0) === 0x00) return true
  // 100::/64 discard-only.
  if (b[0] === 0x01 && b[1] === 0x00 && prefixZero(b, 2, 8)) return true
  // fc00::/7 unique local.
  if ((b[0] & 0xfe) === 0xfc) return true
  // fe80::/10 link-local and fec0::/10 site-local (deprecated).
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true
  // ff00::/8 multicast.
  if (b[0] === 0xff) return true
  return false
}

function isPrivateIPv6(ip: string): boolean {
  const bytes = ipv6ToBytes(ip)
  return bytes ? isPrivateIPv6Bytes(bytes) : true
}

function isBlockedAddress(address: string): boolean {
  const version = isIP(address)
  if (version === 4) return isPrivateIPv4(address)
  if (version === 6) return isPrivateIPv6(address)
  return true
}

const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata', 'metadata.google.internal', 'instance-data'])

async function assertAllowedHost(url: URL, allowPrivate: boolean): Promise<void> {
  if (allowPrivate) return
  const rawHost = url.hostname.toLowerCase()
  const host = rawHost.replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) {
    throw new ImportError('BLOCKED_ADDRESS', '无法确定目标主机地址')
  }
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    throw new ImportError('BLOCKED_ADDRESS', `出于安全考虑，已阻止访问本机或内网地址：${host}`)
  }

  const literalVersion = isIP(host)
  if (literalVersion !== 0) {
    if (isBlockedAddress(host)) {
      throw new ImportError('BLOCKED_ADDRESS', `出于安全考虑，已阻止访问本机、私有或保留地址：${host}`)
    }
    return
  }

  let addresses: Array<{ address: string; family: number }>
  try {
    addresses = await lookup(host, { all: true, verbatim: true })
  } catch (error) {
    throw new ImportError('FETCH_FAILED', `无法解析域名 ${host}：${errorMessage((error as { cause?: unknown })?.cause ?? error)}`, error)
  }
  if (addresses.length === 0) {
    throw new ImportError('FETCH_FAILED', `无法解析域名 ${host}`)
  }
  for (const entry of addresses) {
    if (isBlockedAddress(entry.address)) {
      throw new ImportError(
        'BLOCKED_ADDRESS',
        `出于安全考虑，已阻止访问本机、私有或保留地址：${host}（解析为 ${entry.address}）`
      )
    }
  }
}

function parseCharset(contentType: string): string | undefined {
  const match = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType)
  return match ? match[1] : undefined
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

function fileNameFromUrl(url: URL): string {
  const segment = baseName(decodeURIComponentSafe(url.pathname))
  return segment || url.hostname || '网页'
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Fetches an http/https web page and parses it as HTML or plain text.
 *
 * - Rejects non-http(s) URLs (`UNSUPPORTED_PROTOCOL`, `INVALID_URL`).
 * - Blocks localhost / private / reserved addresses unless `allowPrivate: true`,
 *   after resolving DNS names and checking every returned address.
 * - Follows at most 5 redirects manually and re-checks each hop.
 * - Enforces total time (`timeoutMs`, default 15s) and size (`maxBytes`,
 *   default 3 MiB), then decodes using the content-type charset or UTF-8.
 * - Optional auth (`cookie`/`userAgent`/`headers`) is sent per hop only while
 *   the hop stays on the original site's registrable domain; cross-site
 *   redirects drop the cookie, user agent and extra headers.
 * - HTTP 401/403 become `AUTH_REQUIRED` (no account cookie sent on that hop)
 *   or `AUTH_EXPIRED` (cookie sent but rejected), with a user-facing hint.
 */
export async function fetchWebPage(url: string, options: FetchWebPageOptions = {}): Promise<ParsedImport> {
  const allowPrivate = options.allowPrivate === true
  const timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  const maxBytes = options.maxBytes !== undefined && options.maxBytes > 0 ? Math.floor(options.maxBytes) : DEFAULT_MAX_BYTES

  const initial = normalizeHttpUrl(url)
  const initialHost = initial.hostname
  const accountCookie = sanitizeCookieHeader(options.cookie)
  const accountUserAgent = sanitizeUserAgent(options.userAgent)
  const extraHeaders = sanitizeRequestHeaders(options.headers)
  let current = initial

  for (let redirects = 0; ; redirects++) {
    await assertAllowedHost(current, allowPrivate)

    const sameSite = isSameSiteHost(initialHost, current.hostname)
    const headers: Record<string, string> = {
      accept: DEFAULT_ACCEPT,
      'user-agent': accountUserAgent && sameSite ? accountUserAgent : DEFAULT_USER_AGENT
    }
    if (sameSite) {
      Object.assign(headers, extraHeaders)
      if (accountUserAgent) headers['user-agent'] = accountUserAgent
    }
    const sentAuth = Boolean(accountCookie) && sameSite
    if (sentAuth && accountCookie) headers.cookie = accountCookie

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)

    try {
      let response: Response
      try {
        response = await fetch(current.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          referrerPolicy: 'no-referrer',
          headers
        })
      } catch (error) {
        if (timedOut || controller.signal.aborted) {
          throw new ImportError('TIMEOUT', `获取网页超时（${timeoutMs} 毫秒）：${current.toString()}`, error)
        }
        const cause = (error as { cause?: unknown } | null)?.cause
        throw new ImportError('FETCH_FAILED', `无法获取网页：${errorMessage(cause ?? error)}`, error)
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location')
        try {
          await response.body?.cancel()
        } catch {
          // ignore body-cancel failures on redirect responses
        }
        if (!location) {
          throw new ImportError('FETCH_FAILED', `重定向响应（${response.status}）缺少 Location 头`)
        }
        if (redirects >= MAX_REDIRECTS) {
          throw new ImportError('TOO_MANY_REDIRECTS', `重定向次数过多（超过 ${MAX_REDIRECTS} 次）`)
        }
        let next: URL
        try {
          next = new URL(location, current)
        } catch {
          throw new ImportError('INVALID_URL', `无效的重定向地址：${location}`)
        }
        current = normalizeHttpUrl(next.toString())
        continue
      }

      if (response.status < 200 || response.status >= 300) {
        const status = response.status
        try {
          await response.body?.cancel()
        } catch {
          // ignore
        }
        if (status === 401 || status === 403) {
          const host = current.hostname
          const detail = { status }
          if (sentAuth) {
            throw new ImportError(
              'AUTH_EXPIRED',
              `站点登录可能已失效（HTTP ${status}）：${host}。请更新“站点账号”中的 Cookie 后重试。`,
              detail
            )
          }
          if (accountCookie && !sameSite) {
            throw new ImportError(
              'AUTH_REQUIRED',
              `重定向后的站点需要登录后才能导入（HTTP ${status}）：${host}。出于安全考虑未向跨站目标发送 Cookie，请在“站点账号”中为该站点添加账号后重试。`,
              detail
            )
          }
          throw new ImportError(
            'AUTH_REQUIRED',
            `该页面需要登录后才能导入（HTTP ${status}）：${host}。请在“设置 → 站点账号”中添加该站点的登录 Cookie 后重试。`,
            detail
          )
        }
        throw new ImportError('HTTP_ERROR', `获取网页失败：HTTP ${status}`, { status })
      }

      const contentType = response.headers.get('content-type') ?? ''
      const mimeType = contentType.split(';')[0].trim().toLowerCase()
      const isHtml = mimeType === '' || mimeType === 'text/html' || mimeType === 'application/xhtml+xml'
      const isText = isHtml || mimeType.startsWith('text/')
      if (!isText) {
        try {
          await response.body?.cancel()
        } catch {
          // ignore
        }
        throw new ImportError('UNSUPPORTED_CONTENT_TYPE', `不支持的网页内容类型：${mimeType || '未知'}`)
      }

      const declaredLength = Number(response.headers.get('content-length'))
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        try {
          await response.body?.cancel()
        } catch {
          // ignore
        }
        throw new ImportError('TOO_LARGE', `网页内容过大（超过 ${maxBytes} 字节限制）`)
      }

      const chunks: Uint8Array[] = []
      let total = 0
      try {
        const reader = response.body?.getReader()
        if (reader) {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (value && value.byteLength > 0) {
              total += value.byteLength
              if (total > maxBytes) {
                try {
                  await reader.cancel()
                } catch {
                  // ignore
                }
                throw new ImportError('TOO_LARGE', `网页内容过大（超过 ${maxBytes} 字节限制）`)
              }
              chunks.push(value)
            }
          }
        }
      } catch (error) {
        if (error instanceof ImportError) throw error
        if (timedOut || controller.signal.aborted) {
          throw new ImportError('TIMEOUT', `获取网页超时（${timeoutMs} 毫秒）：${current.toString()}`, error)
        }
        throw new ImportError('FETCH_FAILED', `读取网页内容失败：${errorMessage(error)}`, error)
      }

      const charset = parseCharset(contentType)
      const decoded = decodeTextBytes(concatChunks(chunks, total), charset)
      const finalUrl = current.toString()

      if (isHtml) {
        const parsed = await parseHtml(decoded, finalUrl)
        parsed.kind = 'html'
        parsed.sourceKind = 'url'
        parsed.finalUrl = finalUrl
        parsed.mimeType = 'text/html'
        parsed.rawHtml = decoded
        if (!parsed.siteName) parsed.siteName = current.hostname
        return parsed
      }

      const fileName = fileNameFromUrl(current)
      const parsed = parseText(new TextEncoder().encode(decoded), { fileName })
      parsed.kind = 'text'
      parsed.sourceKind = 'url'
      parsed.title = titleFromFileName(fileName, current.hostname || '未命名网页')
      parsed.mimeType = mimeType || 'text/plain'
      parsed.finalUrl = finalUrl
      parsed.siteName = current.hostname
      return parsed
    } finally {
      clearTimeout(timer)
    }
  }
}
