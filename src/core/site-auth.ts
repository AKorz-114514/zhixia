/**
 * Site-account model for importing pages that need a logged-in session
 * (for example Zhihu). This module is pure: no filesystem, no Electron and no
 * network. It owns validation, sanitising, host matching and the plaintext
 * `SiteAccount` shape; the encrypted persistence lives in `src/main/site-auth.ts`.
 *
 * Secrets (cookie values) must never be written to logs or included in error
 * messages. Every error raised here names only a field or a header name.
 */

import { isIP } from 'node:net'
import { newId, nowIso } from './ids.js'

export const SITE_ACCOUNT_NAME_MAX_LENGTH = 80
export const SITE_ACCOUNT_COOKIE_MAX_LENGTH = 16 * 1024
export const SITE_ACCOUNT_USER_AGENT_MAX_LENGTH = 512
export const SITE_ACCOUNT_HEADER_VALUE_MAX_LENGTH = 2048
export const SITE_ACCOUNT_MAX_HEADERS = 16
export const SITE_ACCOUNT_MAX_COUNT = 100
export const SITE_ACCOUNT_HOST_MAX_LENGTH = 253

/**
 * Headers an account (or a `fetchWebPage` call) may add on top of `accept` and
 * `user-agent`. Everything credential-bearing or connection-controlling
 * (`cookie`, `authorization`, `proxy-authorization`, `host`, `content-length`,
 * `connection`, ...) is deliberately absent.
 */
export const SAFE_REQUEST_HEADER_NAMES = [
  'accept',
  'accept-language',
  'cache-control',
  'dnt',
  'pragma',
  'referer',
  'x-client-version',
  'x-lang',
  'x-locale',
  'x-requested-with'
] as const

const SAFE_REQUEST_HEADERS: ReadonlySet<string> = new Set(SAFE_REQUEST_HEADER_NAMES)

export interface SiteAccount {
  id: string
  name: string
  /**
   * Exact host (`www.zhihu.com`) or wildcard pattern (`*.zhihu.com`).
   * A wildcard covers the apex domain and every subdomain, never a
   * look-alike such as `evilzhihu.com`.
   */
  host: string
  /** Cookie header value, e.g. `z_c0=...; d_c0=...`. Secret, main-process only. */
  cookie: string
  userAgent?: string
  /** Extra allowlisted request headers. Never `cookie` / `authorization`. */
  headers?: Record<string, string>
  createdAt: string
  updatedAt: string
}

/** Cookie-free view safe to send to the renderer. */
export interface PublicSiteAccount {
  id: string
  name: string
  host: string
  userAgent?: string
  headers?: Record<string, string>
  createdAt: string
  updatedAt: string
  hasCookie: boolean
  cookieCount: number
}

/** The `fetchWebPage` auth options derived from an account. */
export interface SiteAccountAuth {
  cookie: string
  userAgent?: string
  headers?: Record<string, string>
}

export type SiteAuthErrorCode =
  | 'INVALID_ACCOUNT'
  | 'INVALID_HOST'
  | 'INVALID_NAME'
  | 'INVALID_COOKIE'
  | 'INVALID_USER_AGENT'
  | 'INVALID_HEADER'
  | 'UNSAFE_HEADER'
  | 'INVALID_URL'

export class SiteAuthValidationError extends Error {
  readonly code: SiteAuthErrorCode

  constructor(code: SiteAuthErrorCode, message: string) {
    super(message)
    this.name = 'SiteAuthValidationError'
    this.code = code
  }
}

function fail(code: SiteAuthErrorCode, message: string): never {
  throw new SiteAuthValidationError(code, message)
}

// ---------------------------------------------------------------------------
// Hosts / host patterns
// ---------------------------------------------------------------------------

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i

/**
 * Normalizes a site host or host pattern to lower-case ASCII:
 * `https://WWW.Zhihu.com/question/1` -> `www.zhihu.com`,
 * `*.Zhihu.COM` -> `*.zhihu.com`, `[::1]:8080` -> `::1`.
 * Bare hosts may carry a path, port or trailing dot; those are stripped.
 * Throws {@link SiteAuthValidationError} with code `INVALID_HOST`.
 */
export function normalizeSiteHost(raw: string): string {
  if (typeof raw !== 'string') fail('INVALID_HOST', '站点域名必须是字符串')
  let input = raw.trim()
  if (!input) fail('INVALID_HOST', '站点域名不能为空')

  let wildcard = false
  if (input.startsWith('*.')) {
    wildcard = true
    input = input.slice(2).trim()
  } else if (input.includes('*')) {
    fail('INVALID_HOST', '站点域名只能使用 *.example.com 形式的通配符')
  }
  if (!input) fail('INVALID_HOST', '站点域名不能为空')

  if (SCHEME_PREFIX.test(input)) {
    let parsed: URL
    try {
      parsed = new URL(input)
    } catch {
      fail('INVALID_HOST', '站点域名无效：请输入 example.com 或 *.example.com 形式的域名')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      fail('INVALID_HOST', '仅支持 http/https 站点地址')
    }
    input = parsed.hostname
  } else if (input.startsWith('[')) {
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(input)
    if (!bracketed) fail('INVALID_HOST', '站点域名无效：请输入 example.com 或 *.example.com 形式的域名')
    input = bracketed[1]
  } else if (isIP(input) === 0) {
    if (input.includes('@')) fail('INVALID_HOST', '站点域名不能包含用户名或端口认证信息')
    input = input.replace(/[/?#].*$/, '')
    input = input.replace(/:\d+$/, '')
  }

  input = input.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!input) fail('INVALID_HOST', '站点域名不能为空')
  if (input.length > SITE_ACCOUNT_HOST_MAX_LENGTH) fail('INVALID_HOST', '站点域名过长')

  // Convert IDN hosts (e.g. 例子.测试) to ASCII punycode before validating labels.
  if (/[^\x00-\x7f]/.test(input)) {
    try {
      input = new URL(`http://${input}`).hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '')
    } catch {
      fail('INVALID_HOST', '站点域名无效：请输入 example.com 或 *.example.com 形式的域名')
    }
    if (/[^\x00-\x7f]/.test(input)) fail('INVALID_HOST', '站点域名无效')
  }

  const ipVersion = isIP(input)
  if (wildcard) {
    if (ipVersion !== 0) fail('INVALID_HOST', '通配符只能用于域名，不能用于 IP 地址')
    const labels = input.split('.')
    if (labels.length < 2) fail('INVALID_HOST', '通配符域名至少需要两级，例如 *.example.com')
    if (!labels.every((label) => HOST_LABEL.test(label))) fail('INVALID_HOST', '站点域名无效')
    return `*.${input}`
  }

  if (ipVersion !== 0) return input
  const labels = input.split('.')
  if (labels.length === 0 || !labels.every((label) => HOST_LABEL.test(label))) {
    fail('INVALID_HOST', '站点域名无效：请输入 example.com 或 *.example.com 形式的域名')
  }
  return input
}

/** Lower-case hostname of an http(s) URL (brackets and trailing dot removed), or undefined. */
export function siteHostFromUrl(url: string): string | undefined {
  if (typeof url !== 'string') return undefined
  try {
    const parsed = new URL(url.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
    return host || undefined
  } catch {
    return undefined
  }
}

/**
 * True when `host` matches the site account `pattern`. Patterns are validated
 * first; an invalid pattern or host never matches. Wildcards (`*.zhihu.com`)
 * match the apex and any depth of subdomain.
 */
export function siteHostMatches(pattern: string, host: string): boolean {
  let normalizedPattern: string
  let normalizedHost: string
  try {
    normalizedPattern = normalizeSiteHost(pattern)
    normalizedHost = normalizeSiteHost(host)
  } catch {
    return false
  }
  return normalizedHostMatchesPattern(normalizedHost, normalizedPattern)
}

function normalizedHostMatchesPattern(normalizedHost: string, normalizedPattern: string): boolean {
  if (normalizedPattern.startsWith('*.')) {
    const base = normalizedPattern.slice(2)
    return normalizedHost === base || normalizedHost.endsWith(`.${base}`)
  }
  return normalizedHost === normalizedPattern
}

// ---------------------------------------------------------------------------
// Cookie / user-agent / headers
// ---------------------------------------------------------------------------

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const COOKIE_PREFIX = /^cookie\s*:\s*/i

/**
 * Validates and canonicalises a Cookie header value (`a=1; b=2`). A leading
 * `Cookie:` label is stripped. Rejects empty input, missing `=`, invalid cookie
 * names, control characters (header injection) and oversized values. The error
 * message never contains the cookie text.
 */
export function normalizeCookieHeader(raw: string): string {
  if (typeof raw !== 'string') fail('INVALID_COOKIE', 'Cookie 必须是字符串')
  let text = raw.trim()
  if (!text) fail('INVALID_COOKIE', 'Cookie 不能为空')
  text = text.replace(COOKIE_PREFIX, '')
  if (text.length > SITE_ACCOUNT_COOKIE_MAX_LENGTH) {
    fail('INVALID_COOKIE', 'Cookie 过长（超过 16384 个字符）')
  }
  if (CONTROL_CHARS.test(text)) fail('INVALID_COOKIE', 'Cookie 包含非法控制字符')

  const pairs: string[] = []
  for (const part of text.split(';')) {
    const piece = part.trim()
    if (!piece) continue
    const equals = piece.indexOf('=')
    if (equals <= 0) fail('INVALID_COOKIE', 'Cookie 格式无效：每一项必须是 name=value')
    const name = piece.slice(0, equals).trim()
    const value = piece.slice(equals + 1).trim()
    if (!COOKIE_NAME.test(name)) fail('INVALID_COOKIE', 'Cookie 名称无效')
    pairs.push(`${name}=${value}`)
  }
  if (pairs.length === 0) fail('INVALID_COOKIE', 'Cookie 不能为空')
  const normalized = pairs.join('; ')
  if (normalized.length > SITE_ACCOUNT_COOKIE_MAX_LENGTH) {
    fail('INVALID_COOKIE', 'Cookie 过长（超过 16384 个字符）')
  }
  return normalized
}

/** Non-throwing variant used by fetch code paths: undefined when invalid. */
export function sanitizeCookieHeader(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    return normalizeCookieHeader(raw)
  } catch {
    return undefined
  }
}

/** Trims a user agent; empty clears it. Rejects control characters and oversized values. */
export function normalizeUserAgent(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') fail('INVALID_USER_AGENT', 'User-Agent 必须是字符串')
  const value = raw.trim()
  if (!value) return undefined
  if (value.length > SITE_ACCOUNT_USER_AGENT_MAX_LENGTH) {
    fail('INVALID_USER_AGENT', `User-Agent 过长（超过 ${SITE_ACCOUNT_USER_AGENT_MAX_LENGTH} 个字符）`)
  }
  if (CONTROL_CHARS.test(value) || /[^\x20-\x7e]/.test(value)) {
    fail('INVALID_USER_AGENT', 'User-Agent 包含非法字符')
  }
  return value
}

/** Non-throwing variant used by fetch code paths: undefined when invalid. */
export function sanitizeUserAgent(raw: unknown): string | undefined {
  try {
    return normalizeUserAgent(raw)
  } catch {
    return undefined
  }
}

function headerLabel(name: string): string {
  return /^[a-z0-9-]+$/.test(name) ? name : '未知请求头'
}

/**
 * Filters a header map down to the safe allowlist, lower-casing names,
 * trimming values and dropping entries with control characters or oversized
 * values. By default unsafe entries are silently dropped (safe for fetch);
 * `{ strict: true }` throws a {@link SiteAuthValidationError} naming the
 * offending header (never its value), which is what account validation uses.
 */
export function sanitizeRequestHeaders(
  input: unknown,
  options: { strict?: boolean } = {}
): Record<string, string> {
  const strict = options.strict === true
  const result: Record<string, string> = {}
  if (input === undefined || input === null) return result
  if (typeof input !== 'object' || Array.isArray(input)) {
    if (strict) fail('INVALID_HEADER', '请求头必须是键值对象')
    return result
  }

  let accepted = 0
  for (const [rawName, rawValue] of Object.entries(input as Record<string, unknown>)) {
    const name = rawName.trim().toLowerCase()
    if (!SAFE_REQUEST_HEADERS.has(name)) {
      if (strict) {
        fail('UNSAFE_HEADER', `不允许的请求头：${headerLabel(name)}。此字段只接受安全请求头白名单`)
      }
      continue
    }
    if (typeof rawValue !== 'string') {
      if (strict) fail('INVALID_HEADER', `请求头 ${name} 的值必须是字符串`)
      continue
    }
    const value = rawValue.trim()
    if (!value) {
      if (strict) fail('INVALID_HEADER', `请求头 ${name} 的值不能为空`)
      continue
    }
    if (value.length > SITE_ACCOUNT_HEADER_VALUE_MAX_LENGTH) {
      if (strict) fail('INVALID_HEADER', `请求头 ${name} 的值过长`)
      continue
    }
    if (CONTROL_CHARS.test(value) || /[^\x20-\x7e]/.test(value)) {
      if (strict) fail('INVALID_HEADER', `请求头 ${name} 的值包含非法字符`)
      continue
    }
    accepted += 1
    if (accepted > SITE_ACCOUNT_MAX_HEADERS) {
      if (strict) fail('INVALID_HEADER', `自定义请求头最多 ${SITE_ACCOUNT_MAX_HEADERS} 个`)
      break
    }
    result[name] = value
  }
  return result
}

/** Restricts free-form header names to the allowlist (case-insensitive). */
export function isSafeRequestHeaderName(name: string): boolean {
  return typeof name === 'string' && SAFE_REQUEST_HEADERS.has(name.trim().toLowerCase())
}

// ---------------------------------------------------------------------------
// Account fields / public view
// ---------------------------------------------------------------------------

export function normalizeSiteAccountName(raw: unknown): string {
  if (typeof raw !== 'string') fail('INVALID_NAME', '站点账号名称必须是字符串')
  const name = raw.replace(/\s+/g, ' ').trim()
  if (!name) fail('INVALID_NAME', '站点账号名称不能为空')
  if (name.length > SITE_ACCOUNT_NAME_MAX_LENGTH) {
    fail('INVALID_NAME', `站点账号名称过长（超过 ${SITE_ACCOUNT_NAME_MAX_LENGTH} 个字符）`)
  }
  if (CONTROL_CHARS.test(name)) fail('INVALID_NAME', '站点账号名称包含非法控制字符')
  return name
}

/** Number of `name=value` pairs in a cookie header. */
export function countCookiePairs(cookie: string): number {
  if (typeof cookie !== 'string' || !cookie.trim()) return 0
  return cookie.split(';').filter((part) => part.trim()).length
}

/** Cookie-free view for IPC/renderer and logs. */
export function toPublicSiteAccount(account: SiteAccount): PublicSiteAccount {
  const publicAccount: PublicSiteAccount = {
    id: account.id,
    name: account.name,
    host: account.host,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
    hasCookie: Boolean(account.cookie),
    cookieCount: countCookiePairs(account.cookie)
  }
  if (account.userAgent) publicAccount.userAgent = account.userAgent
  if (account.headers && Object.keys(account.headers).length > 0) {
    publicAccount.headers = { ...account.headers }
  }
  return publicAccount
}

/** Extracts the `fetchWebPage` auth options from a stored account. */
export function siteAccountAuth(account: SiteAccount): SiteAccountAuth {
  const auth: SiteAccountAuth = { cookie: account.cookie }
  if (account.userAgent) auth.userAgent = account.userAgent
  if (account.headers && Object.keys(account.headers).length > 0) auth.headers = { ...account.headers }
  return auth
}

/**
 * Builds a Cookie header from Electron cookie records (e.g. from a login
 * capture window) and validates the result. Names/values are never echoed.
 */
export function buildCookieHeader(cookies: ReadonlyArray<{ name: string; value: string }>): string {
  if (!Array.isArray(cookies)) fail('INVALID_COOKIE', 'Cookie 列表无效')
  const parts: string[] = []
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') {
      fail('INVALID_COOKIE', 'Cookie 记录无效')
    }
    parts.push(`${cookie.name}=${cookie.value}`)
  }
  return normalizeCookieHeader(parts.join('; '))
}

// ---------------------------------------------------------------------------
// Domain grouping (used for cross-site redirect protection)
// ---------------------------------------------------------------------------

/**
 * Common two-label public suffixes used to approximate the registrable domain
 * without pulling in the Public Suffix List. Good enough for deciding whether
 * a redirect stayed on the same site.
 */
const MULTI_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  'ac.cn',
  'ac.jp',
  'ac.uk',
  'co.id',
  'co.il',
  'co.in',
  'co.jp',
  'co.kr',
  'co.nz',
  'co.th',
  'co.uk',
  'co.za',
  'com.ar',
  'com.au',
  'com.br',
  'com.cn',
  'com.co',
  'com.eg',
  'com.hk',
  'com.mx',
  'com.my',
  'com.ng',
  'com.pe',
  'com.ph',
  'com.pk',
  'com.pl',
  'com.ru',
  'com.sa',
  'com.sg',
  'com.tr',
  'com.tw',
  'com.ua',
  'com.vn',
  'edu.cn',
  'go.jp',
  'gov.cn',
  'gov.uk',
  'net.cn',
  'net.au',
  'ne.jp',
  'or.jp',
  'or.kr',
  'org.au',
  'org.cn',
  'org.uk'
])

function normalizeHostnameForSite(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
}

/**
 * Approximate registrable domain: `www.zhihu.com` -> `zhihu.com`,
 * `a.b.example.com.cn` -> `example.com.cn`. IPs and single-label hosts are
 * returned as-is.
 */
export function siteKeyForHost(host: string): string {
  const normalized = normalizeHostnameForSite(host)
  if (!normalized || isIP(normalized) !== 0) return normalized
  const labels = normalized.split('.')
  if (labels.length <= 2) return normalized
  const lastTwo = labels.slice(-2).join('.')
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo)) return labels.slice(-3).join('.')
  return lastTwo
}

/** True when two host names belong to the same site (registrable domain). */
export function isSameSiteHost(a: string, b: string): boolean {
  const left = siteKeyForHost(a)
  const right = siteKeyForHost(b)
  return left !== '' && left === right
}

/**
 * Derives a suggested account host pattern from a URL, e.g.
 * `https://www.zhihu.com/question/1` -> `*.zhihu.com`. IPs and single-label
 * hosts are returned exact. With `{ wildcard: false }` the exact hostname is
 * returned. Throws `INVALID_URL` for non-http(s) or malformed input.
 */
export function hostPatternFromUrl(url: string, options: { wildcard?: boolean } = {}): string {
  const host = siteHostFromUrl(url)
  if (!host) fail('INVALID_URL', '站点地址无效：仅支持 http/https 链接')
  if (options.wildcard === false || isIP(host) !== 0) return host
  const key = siteKeyForHost(host)
  if (!key.includes('.')) return host
  return `*.${key}`
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/** True when the account's host/host pattern covers the http(s) URL. */
export function matchSiteAccount(account: Pick<SiteAccount, 'host'>, url: string): boolean {
  const host = siteHostFromUrl(url)
  if (!host) return false
  return siteHostMatches(account.host, host)
}

/**
 * Picks the most specific account for a URL:
 * exact host > wildcard with more domain labels; ties go to the most recently
 * updated account. Invalid URLs or invalid account hosts never match.
 */
export function findBestSiteAccount(accounts: readonly SiteAccount[], url: string): SiteAccount | undefined {
  const host = siteHostFromUrl(url)
  if (!host) return undefined
  let best: SiteAccount | undefined
  let bestScore = -1
  for (const account of accounts) {
    let pattern: string
    try {
      pattern = normalizeSiteHost(account.host)
    } catch {
      continue
    }
    if (!normalizedHostMatchesPattern(host, pattern)) continue
    const isWildcard = pattern.startsWith('*.')
    const labels = (isWildcard ? pattern.slice(2) : pattern).split('.').length
    const score = (isWildcard ? 0 : 10_000) + labels
    if (
      score > bestScore ||
      (score === bestScore && best !== undefined && account.updatedAt > best.updatedAt)
    ) {
      best = account
      bestScore = score
    }
  }
  return best
}

/**
 * Builds a fresh account record for tests or callers that already hold
 * validated fields. The store normally does this itself.
 */
export function createSiteAccount(
  input: {
    name: string
    host: string
    cookie: string
    userAgent?: string
    headers?: Record<string, string>
  },
  options: { id?: string; createdAt?: string; updatedAt?: string } = {}
): SiteAccount {
  const normalizedHeaders = sanitizeRequestHeaders(input.headers, { strict: true })
  const userAgent = normalizeUserAgent(input.userAgent)
  const account: SiteAccount = {
    id: options.id ?? newId('sa'),
    name: normalizeSiteAccountName(input.name),
    host: normalizeSiteHost(input.host),
    cookie: normalizeCookieHeader(input.cookie),
    createdAt: options.createdAt ?? nowIso(),
    updatedAt: options.updatedAt ?? options.createdAt ?? nowIso()
  }
  if (userAgent) account.userAgent = userAgent
  if (Object.keys(normalizedHeaders).length > 0) account.headers = normalizedHeaders
  return account
}
