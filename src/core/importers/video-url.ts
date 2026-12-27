/**
 * Bilibili public video-page URL importer.
 *
 * Only the two documented public endpoints are used:
 *   - https://api.bilibili.com/x/web-interface/view   (video metadata)
 *   - https://api.bilibili.com/x/player/v2            (public subtitle tracks)
 * plus the subtitle file URLs those endpoints return. No private endpoints,
 * login cookies, DRM or anti-scraping bypasses are involved.
 *
 * Supported page URLs:
 *   - https://www.bilibili.com/video/BV...   (also bilibili.com / m.bilibili.com)
 *   - https://www.bilibili.com/video/av...
 * Unsupported (see `isVideoPageUrl` / `fetchVideoUrl`):
 *   - b23.tv short links (they need an extra redirect hop; not resolved here)
 *   - bangumi, live, space, search, playlist and other non-video pages
 *   - non-Bilibili hosts
 *
 * Subtitle requests are best-effort: when the player API fails, no public
 * track exists, or the subtitle body cannot be fetched/parsed, the importer
 * still returns the video metadata and uses the description as `text`, with a
 * warning. Video metadata errors (HTTP non-2xx, API `code != 0`, invalid JSON,
 * timeout) are fatal and throw an `ImportError` with a stable `code`.
 */

import { ImportError, cleanText, errorMessage, type ParsedImport } from './types.js'
import { parseSubtitles } from './video.js'

export interface FetchVideoUrlOptions {
  /** Injectable fetch implementation (tests / custom agents). Defaults to global fetch. */
  fetchImpl?: typeof fetch
  /** Optional caller abort signal; aborting rejects with `ABORTED`. */
  signal?: AbortSignal
  /** Per-request timeout in milliseconds. Defaults to 15,000. */
  timeoutMs?: number
}

/** `fetchVideoUrl` result plus optional video-specific metadata. */
export type VideoUrlParsedImport = ParsedImport & {
  /** Video duration in seconds when the public view API returned one. */
  durationSeconds?: number
}

const VIEW_API = 'https://api.bilibili.com/x/web-interface/view'
const PLAYER_API = 'https://api.bilibili.com/x/player/v2'
const BILIBILI_ORIGIN = 'https://www.bilibili.com'
const BILIBILI_REFERER = `${BILIBILI_ORIGIN}/`
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_SUBTITLE_TRACKS = 2
const SUBTITLE_FALLBACK_WARNING = '未找到公开字幕，仅保留视频简介'
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const REQUEST_HEADERS: Record<string, string> = {
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
  Referer: BILIBILI_REFERER,
  'User-Agent': BROWSER_USER_AGENT
}

const VIDEO_HOSTS = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'])
// Keep BVID length loose: real IDs are 12 chars, tests/future IDs may differ.
const VIDEO_PATH_PATTERN = /^\/video\/(BV[0-9A-Za-z]+|av\d+)(?:\/|$)/i

interface VideoPageTarget {
  kind: 'bvid' | 'aid'
  /** BVID including its `BV` prefix, or decimal aid digits. */
  value: string
  /** Canonical video page URL used when the API omits an ID. */
  pageUrl: string
}

interface RawSubtitleTrack {
  lan: string
  lanDoc: string
  url: string
  order: number
}

// ---------------------------------------------------------------------------
// URL detection
// ---------------------------------------------------------------------------

/**
 * Parses an http(s) URL, tolerating a missing scheme (e.g.
 * `bilibili.com/video/BV...`) for convenience.
 */
function parseLooseUrl(input: string): URL | undefined {
  const raw = input.trim()
  if (!raw) return undefined
  try {
    return new URL(raw)
  } catch {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return undefined
    try {
      return new URL(`https://${raw.replace(/^\/+/, '')}`)
    } catch {
      return undefined
    }
  }
}

function parseVideoPageTarget(input: string): VideoPageTarget | undefined {
  if (typeof input !== 'string') return undefined
  const parsed = parseLooseUrl(input)
  if (!parsed) return undefined
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  // b23.tv short links are intentionally not supported here; callers should
  // resolve them (or treat them as unsupported). They exist on a different
  // host, so `isVideoPageUrl` returns false for them.
  if (!VIDEO_HOSTS.has(host)) return undefined

  const match = VIDEO_PATH_PATTERN.exec(parsed.pathname)
  if (!match) return undefined
  const rawId = match[1]
  if (/^bv/i.test(rawId)) {
    const bvid = `BV${rawId.slice(2)}`
    return { kind: 'bvid', value: bvid, pageUrl: `${BILIBILI_ORIGIN}/video/${bvid}` }
  }
  const aid = rawId.slice(2).replace(/^0+(?=\d)/, '')
  return { kind: 'aid', value: aid, pageUrl: `${BILIBILI_ORIGIN}/video/av${aid}` }
}

/**
 * True for a Bilibili public video page (`/video/BV...` or `/video/av...`)
 * on `bilibili.com`, `www.bilibili.com` or `m.bilibili.com`.
 *
 * Deliberately false for `b23.tv` short links, bangumi/live/space pages and
 * non-Bilibili hosts. Non-string input returns false.
 */
export function isVideoPageUrl(input: string): boolean {
  return parseVideoPageTarget(input) !== undefined
}

// ---------------------------------------------------------------------------
// Small value helpers
// ---------------------------------------------------------------------------

function asString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function asPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function redactSecrets(message: string): string {
  return message
    .replace(/([?&](?:token|access_key|sign|signature|expires|deadline)=)[^&\s"']+/gi, '$1[已隐藏]')
    .slice(0, 300)
}

function cleanInline(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function publishedAtFromUnix(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const milliseconds = value > 1e12 ? value : value * 1000
  const date = new Date(milliseconds)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

/**
 * Runs one GET request with the Bilibili headers, a per-request timeout and an
 * optional external abort signal. `consume` may throw an `ImportError` (e.g.
 * HTTP/PARSE errors) which is passed through unchanged; network failures and
 * timeouts are mapped to readable `ImportError`s.
 */
async function withRequest<T>(
  fetchImpl: typeof fetch,
  url: string,
  label: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  consume: (response: Response) => Promise<T>
): Promise<T> {
  if (signal?.aborted) throw new ImportError('ABORTED', `已取消获取${label}`)
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onAbort = (): void => controller.abort()
  if (signal) signal.addEventListener('abort', onAbort, { once: true })

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { ...REQUEST_HEADERS },
      redirect: 'follow',
      signal: controller.signal
    })
    return await consume(response)
  } catch (error) {
    if (error instanceof ImportError) throw error
    if (signal?.aborted) {
      throw new ImportError('ABORTED', `已取消获取${label}`, error)
    }
    if (timedOut || controller.signal.aborted) {
      throw new ImportError('TIMEOUT', `获取${label}超时（${timeoutMs} 毫秒）`, error)
    }
    throw new ImportError('FETCH_FAILED', `无法获取${label}：${errorMessage(error)}`, error)
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  label: string,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<Record<string, unknown>> {
  return withRequest(fetchImpl, url, label, timeoutMs, signal, async (response) => {
    if (!response.ok) {
      try {
        await response.body?.cancel()
      } catch {
        // ignore body-cancel failures on error responses
      }
      throw new ImportError('HTTP_ERROR', `获取${label}失败：HTTP ${response.status}`, {
        status: response.status
      })
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch (error) {
      throw new ImportError('PARSE_ERROR', `${label} JSON 解析失败：${errorMessage(error)}`, error)
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ImportError('PARSE_ERROR', `${label}返回的 JSON 格式无效`)
    }
    return payload as Record<string, unknown>
  })
}

function assertApiOk(payload: Record<string, unknown>, label: string): Record<string, unknown> {
  const rawCode = payload.code
  const code =
    typeof rawCode === 'number'
      ? rawCode
      : typeof rawCode === 'string' && rawCode.trim() !== ''
        ? Number(rawCode)
        : Number.NaN
  if (!Number.isFinite(code)) {
    throw new ImportError('PARSE_ERROR', `${label}返回的 JSON 缺少有效的 code 字段`)
  }
  if (code !== 0) {
    const rawMessage = asString(payload.message) ?? asString(payload.msg) ?? ''
    const message = rawMessage ? `：${redactSecrets(rawMessage)}` : ''
    throw new ImportError('API_ERROR', `${label}失败（code ${String(code)}）${message}`)
  }
  const data = payload.data
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new ImportError('PARSE_ERROR', `${label}未返回有效数据`)
  }
  return data as Record<string, unknown>
}

// ---------------------------------------------------------------------------
// Subtitle track selection
// ---------------------------------------------------------------------------

function normalizeSubtitleUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (!value) return undefined
  // Bilibili currently returns protocol-relative URLs; prefer https.
  const absolute = value.startsWith('//') ? `https:${value}` : value
  try {
    const parsed = new URL(absolute)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (!parsed.hostname) return undefined
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return undefined
  }
}

/** Lower value = higher priority. Chinese tracks first, stable within a group. */
function subtitleTrackPriority(track: RawSubtitleTrack): number {
  const lan = track.lan.toLowerCase()
  const doc = track.lanDoc.toLowerCase()
  if (lan === 'zh-cn' || lan === 'zh-hans' || lan === 'zh-chs' || lan === 'zh') return 0
  if (lan.startsWith('zh')) return 1
  if (lan === 'ai-zh') return 2
  if (lan.endsWith('-zh') || doc.includes('中文') || doc.includes('chinese')) return 3
  return 10
}

/**
 * Extracts, deduplicates (by normalized URL), priority-sorts and truncates
 * the public subtitle tracks from a player/v2 `data` object.
 */
function extractSubtitleTracks(playerData: Record<string, unknown>): RawSubtitleTrack[] {
  const subtitle = playerData.subtitle
  if (!subtitle || typeof subtitle !== 'object' || Array.isArray(subtitle)) return []
  const subtitles = (subtitle as Record<string, unknown>).subtitles
  if (!Array.isArray(subtitles)) return []

  const tracks: RawSubtitleTrack[] = []
  const seenUrls = new Set<string>()
  subtitles.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return
    const record = entry as Record<string, unknown>
    const url = normalizeSubtitleUrl(record.subtitle_url)
    if (!url || seenUrls.has(url)) return
    seenUrls.add(url)
    tracks.push({
      lan: asString(record.lan) ?? '',
      lanDoc: asString(record.lan_doc) ?? '',
      url,
      order: index
    })
  })

  tracks.sort(
    (left, right) =>
      subtitleTrackPriority(left) - subtitleTrackPriority(right) || left.order - right.order
  )
  return tracks.slice(0, MAX_SUBTITLE_TRACKS)
}

// ---------------------------------------------------------------------------
// Subtitle payload parsing
// ---------------------------------------------------------------------------

function padTwo(value: number): string {
  return String(value).padStart(2, '0')
}

function srtTimestamp(seconds: number): string {
  const totalMilliseconds = Math.round(Math.max(0, seconds) * 1000)
  const milliseconds = totalMilliseconds % 1000
  const totalSeconds = Math.floor(totalMilliseconds / 1000)
  const secondsPart = totalSeconds % 60
  const minutes = Math.floor(totalSeconds / 60) % 60
  const hours = Math.floor(totalSeconds / 3600)
  return `${padTwo(hours)}:${padTwo(minutes)}:${padTwo(secondsPart)},${String(milliseconds).padStart(3, '0')}`
}

/** Converts a Bilibili subtitle JSON `body` array into SRT for `parseSubtitles`. */
function subtitleBodyToSrt(body: unknown[]): string {
  const blocks: string[] = []
  let number = 1
  for (const entry of body) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const content = record.content
    if (typeof content !== 'string') continue
    const text = content.replace(/\r\n?/g, '\n').trim()
    if (!text) continue
    const from = typeof record.from === 'number' && Number.isFinite(record.from) ? record.from : 0
    const to = typeof record.to === 'number' && Number.isFinite(record.to) ? record.to : from
    blocks.push(
      String(number),
      `${srtTimestamp(from)} --> ${srtTimestamp(Math.max(from, to))}`,
      text,
      ''
    )
    number++
  }
  return blocks.join('\n')
}

/**
 * Parses either SRT/WebVTT text or Bilibili's JSON subtitle file
 * (`{ body: [{ from, to, content }] }`) via the shared `parseSubtitles`.
 */
function parseSubtitlePayload(raw: string): string | undefined {
  const trimmed = raw.replace(/^\uFEFF+/, '').trim()
  if (!trimmed) return undefined

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const body = (parsed as Record<string, unknown>).body
        if (Array.isArray(body)) {
          const srt = subtitleBodyToSrt(body)
          if (srt) {
            const text = parseSubtitles(srt, 'srt').text.trim()
            if (text) return text
          }
        }
      }
    } catch {
      // Not JSON; fall through to SRT/WebVTT parsing.
    }
  }

  const text = parseSubtitles(trimmed).text.trim()
  return text || undefined
}

// ---------------------------------------------------------------------------
// Bilibili API helpers
// ---------------------------------------------------------------------------

function buildViewApiUrl(target: VideoPageTarget): string {
  const params = new URLSearchParams()
  if (target.kind === 'bvid') params.set('bvid', target.value)
  else params.set('aid', target.value)
  return `${VIEW_API}?${params.toString()}`
}

function buildPlayerApiUrl(
  cid: number,
  bvid: string | undefined,
  aid: number | undefined
): string | undefined {
  const params = new URLSearchParams()
  params.set('cid', String(cid))
  if (bvid) params.set('bvid', bvid)
  else if (aid !== undefined) params.set('aid', String(aid))
  else return undefined
  return `${PLAYER_API}?${params.toString()}`
}

function firstCid(data: Record<string, unknown>): number | undefined {
  const direct = asPositiveNumber(data.cid)
  if (direct !== undefined) return direct
  const pages = data.pages
  if (Array.isArray(pages) && pages.length > 0) {
    const first = pages[0]
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      return asPositiveNumber((first as Record<string, unknown>).cid)
    }
  }
  return undefined
}

function videoAuthor(data: Record<string, unknown>): string | undefined {
  const owner = data.owner
  if (!owner || typeof owner !== 'object' || Array.isArray(owner)) return undefined
  return asString((owner as Record<string, unknown>).name)
}

// ---------------------------------------------------------------------------
// Public importer
// ---------------------------------------------------------------------------

/**
 * Fetches public Bilibili video metadata and subtitles and returns a
 * `ParsedImport` snapshot suitable for creating a note.
 *
 * - Uses `x/web-interface/view` for metadata and `x/player/v2` for subtitle
 *   tracks. Chinese tracks are preferred; at most two tracks are fetched.
 * - If usable subtitle text exists, it becomes `text` and `pages[0].text`.
 * - Otherwise the video description becomes `text`, with the warning
 *   `未找到公开字幕，仅保留视频简介`. Nothing is fabricated.
 * - `title`, `author`, `publishedAt`, `finalUrl` and `durationSeconds` (extra)
 *   are filled when available. `kind` and `sourceKind` are `'video'`, and
 *   `mimeType` is `'text/plain'`.
 * - View API HTTP non-2xx / API code != 0 / invalid JSON / timeout reject with
 *   an `ImportError` whose `code` is `HTTP_ERROR` / `API_ERROR` /
 *   `PARSE_ERROR` / `TIMEOUT` (network failures use `FETCH_FAILED`, aborts use
 *   `ABORTED`). Subtitle acquisition failures are non-fatal.
 * - Unsupported or malformed URLs reject with code `UNSUPPORTED_URL` before
 *   any request is made.
 */
export async function fetchVideoUrl(
  url: string,
  options: FetchVideoUrlOptions = {}
): Promise<ParsedImport> {
  const target = parseVideoPageTarget(url)
  if (!target) {
    throw new ImportError(
      'UNSUPPORTED_URL',
      '不支持的视频链接：仅支持 Bilibili 视频页（bilibili.com/video/BV... 或 av...）；b23.tv 短链暂不支持'
    )
  }

  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS
  const signal = options.signal

  const viewPayload = await fetchJson(
    fetchImpl,
    buildViewApiUrl(target),
    '视频信息',
    timeoutMs,
    signal
  )
  const data = assertApiOk(viewPayload, '获取视频信息')

  const apiBvid = asString(data.bvid)
  const resolvedBvid =
    apiBvid && /^BV[0-9A-Za-z]+$/.test(apiBvid)
      ? apiBvid
      : target.kind === 'bvid'
        ? target.value
        : undefined
  const apiAid = asPositiveNumber(data.aid)
  const resolvedAid =
    apiAid !== undefined ? Math.trunc(apiAid) : target.kind === 'aid' ? Number(target.value) : undefined

  const title =
    cleanInline(asString(data.title) ?? '') ||
    `Bilibili 视频 ${resolvedBvid ?? (resolvedAid !== undefined ? `av${resolvedAid}` : target.value)}`
  const description = typeof data.desc === 'string' ? cleanText(data.desc) : ''
  const author = videoAuthor(data)
  const publishedAt = publishedAtFromUnix(data.pubdate)
  const duration = typeof data.duration === 'number' && Number.isFinite(data.duration) && data.duration >= 0 ? data.duration : undefined

  // Subtitle acquisition is best-effort; errors here never discard metadata.
  let tracks: RawSubtitleTrack[] = []
  const cid = firstCid(data)
  if (cid !== undefined) {
    const playerUrl = buildPlayerApiUrl(cid, resolvedBvid, resolvedAid)
    if (playerUrl) {
      try {
        const playerPayload = await fetchJson(fetchImpl, playerUrl, '字幕轨道', timeoutMs, signal)
        tracks = extractSubtitleTracks(assertApiOk(playerPayload, '获取字幕轨道'))
      } catch (error) {
        if (error instanceof ImportError && error.code === 'ABORTED') throw error
        tracks = []
      }
    }
  }

  const transcripts: string[] = []
  const seenTexts = new Set<string>()
  for (const track of tracks) {
    try {
      const text = await withRequest(fetchImpl, track.url, '字幕', timeoutMs, signal, async (response) => {
        if (!response.ok) {
          try {
            await response.body?.cancel()
          } catch {
            // ignore
          }
          return undefined
        }
        let raw: string
        try {
          raw = await response.text()
        } catch (error) {
          throw new ImportError('PARSE_ERROR', `读取字幕失败：${errorMessage(error)}`, error)
        }
        return parseSubtitlePayload(raw)
      })
      if (!text) continue
      const key = text.replace(/\s+/g, ' ').trim()
      if (!key || seenTexts.has(key)) continue
      seenTexts.add(key)
      transcripts.push(text)
    } catch (error) {
      if (error instanceof ImportError && error.code === 'ABORTED') throw error
      // Fetch/parse failures on individual tracks are ignored; if nothing else
      // succeeds the description fallback + warning below applies.
    }
  }

  const subtitleText = transcripts.join('\n\n').trim()
  const warnings: string[] = []
  let text: string
  if (subtitleText) {
    text = subtitleText
  } else {
    text = description
    warnings.push(SUBTITLE_FALLBACK_WARNING)
  }

  let finalUrl = target.pageUrl
  if (resolvedBvid) finalUrl = `${BILIBILI_ORIGIN}/video/${resolvedBvid}`
  else if (resolvedAid !== undefined) finalUrl = `${BILIBILI_ORIGIN}/video/av${resolvedAid}`

  const result: VideoUrlParsedImport = {
    kind: 'video',
    sourceKind: 'video',
    title,
    text,
    pages: [{ page: 1, text }],
    mimeType: 'text/plain',
    images: [],
    warnings,
    siteName: 'bilibili.com',
    finalUrl
  }
  if (author) result.author = author
  if (publishedAt) result.publishedAt = publishedAt
  if (duration !== undefined) result.durationSeconds = duration
  return result
}
