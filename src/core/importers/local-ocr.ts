/**
 * Offline image OCR for Zhixia using the OCR engine bundled with Windows 10/11
 * (`Windows.Media.Ocr`), driven through Windows PowerShell 5.1.
 *
 * No cloud service, no npm dependency: the bridge script
 * `local-ocr-script.ps1` lives next to this module (and is copied into
 * `resources/ocr/` for packaged builds). Images are written to a unique temp
 * directory, passed to PowerShell as a plain file path argument, and removed
 * again in `finally`. Image bytes never appear on the command line or in logs.
 *
 * Language policy: the default recognizer must be Chinese (zh-Hans / zh-Hant).
 * When no Chinese OCR language is installed the call throws
 * {@link OcrUnavailableError} with code `LANGUAGE_UNAVAILABLE` instead of
 * silently running an English recognizer. Pass `language: 'auto'` to use the
 * Windows user-profile languages, or an explicit BCP-47 tag to use another
 * installed recognizer.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sniffImageMimeType } from './types.js'

/** Environment variable overriding the bridge script path (useful in packaged builds). */
export const LOCAL_OCR_SCRIPT_ENV = 'ZHIXIA_LOCAL_OCR_SCRIPT'
/** Environment variable overriding the powershell.exe path. */
export const LOCAL_OCR_POWERSHELL_ENV = 'ZHIXIA_OCR_POWERSHELL'

export const LOCAL_OCR_SCRIPT_FILE = 'local-ocr-script.ps1'
export const LOCAL_OCR_DEFAULT_TIMEOUT_MS = 60_000
export const LOCAL_OCR_MAX_OUTPUT_BYTES = 8 * 1024 * 1024
export const LOCAL_OCR_MAX_IMAGE_BYTES = 64 * 1024 * 1024

/** Stable error codes thrown by this module (script codes are passed through). */
export type LocalOcrErrorCode =
  | 'NOT_WINDOWS'
  | 'POWERSHELL_NOT_FOUND'
  | 'SCRIPT_NOT_FOUND'
  | 'OCR_UNAVAILABLE'
  | 'LANGUAGE_UNAVAILABLE'
  | 'INVALID_INPUT'
  | 'INVALID_LANGUAGE'
  | 'IMAGE_TOO_LARGE'
  | 'SPAWN_FAILED'
  | 'OCR_TIMEOUT'
  | 'OCR_OUTPUT_TOO_LARGE'
  | 'PROCESS_ERROR'
  | 'INVALID_OUTPUT'
  | 'IMAGE_DECODE_FAILED'
  | 'OCR_FAILED'

/** Base error for local OCR failures. `code` is stable and safe to branch on. */
export class LocalOcrError extends Error {
  readonly code: string

  constructor(code: LocalOcrErrorCode | (string & {}), message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'LocalOcrError'
    this.code = code
  }
}

/**
 * The machine cannot run local OCR right now: not Windows, Windows PowerShell
 * missing, the WinRT OCR engine is unavailable, or the required language pack
 * (Chinese by default) is not installed.
 */
export class OcrUnavailableError extends LocalOcrError {
  constructor(code: LocalOcrErrorCode | (string & {}), message: string, cause?: unknown) {
    super(code, message, cause)
    this.name = 'OcrUnavailableError'
  }
}

export interface LocalOcrLine {
  text: string
  x?: number
  y?: number
  w?: number
  h?: number
}

export interface LocalOcrResult {
  /** All recognized lines joined with `\n` (line text is normalized, see {@link normalizeOcrLineText}). */
  text: string
  lines: LocalOcrLine[]
  /** BCP-47 tag of the recognizer that actually ran. */
  language?: string
  /** Decoded image size (after EXIF orientation). Line coordinates use this pixel space. */
  width?: number
  height?: number
}

export interface LocalOcrAvailability {
  /** True when Windows.Media.Ocr is usable and at least one recognizer language is installed. */
  available: boolean
  /** Installed OCR recognizer language tags, e.g. `zh-Hans-CN`. */
  languages: string[]
  /** True when a Chinese recognizer is installed (needed by the default language mode). */
  chineseAvailable?: boolean
  /** Preferred installed Chinese tag, e.g. `zh-Hans-CN`. */
  chineseLanguage?: string
  /** Recognizer chosen from the Windows user profile languages, if any. */
  defaultLanguage?: string
  /** OcrEngine.MaxImageDimension; larger images are downscaled internally. */
  maxImageDimension?: number
  /** Human-readable reason when `available` is false. */
  reason?: string
}

export interface LocalOcrOptions {
  /** Path to `local-ocr-script.ps1`. Defaults to env/system-resource/source lookup. */
  scriptPath?: string
  /** Path to Windows PowerShell 5.1. Defaults to `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`. */
  powershellPath?: string
  /** Kill the PowerShell child after this many milliseconds (default 60 s). */
  timeoutMs?: number
  /** Reject when stdout+stderr exceed this many bytes (default 8 MiB). */
  maxOutputBytes?: number
  /** Reject images larger than this many bytes (default 64 MiB). */
  maxImageBytes?: number
  /** Directory used for the temporary image. Defaults to the OS temp directory. */
  tempDir?: string
}

export type DetectLocalOcrOptions = LocalOcrOptions

export interface RecognizeImageOptions extends LocalOcrOptions {
  /** Only used to pick a temp file extension when the magic bytes are unknown. */
  fileName?: string
  /** BCP-47 tag, e.g. `zh-Hans-CN` / `en-US`, or `auto` for user-profile languages. Omit for Chinese-first. */
  language?: string
}

export interface ParsedDetectOutput {
  available: boolean
  languages: string[]
  reason?: string
  defaultLanguage?: string
  maxImageDimension?: number
}

const CHINESE_TAGS = [
  'zh-Hans-CN',
  'zh-Hans',
  'zh-CN',
  'zh-Hans-SG',
  'zh-Hant',
  'zh-Hant-TW',
  'zh-Hant-HK',
  'zh-Hant-MO'
] as const

const IMAGE_EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff'
}

const UNAVAILABLE_CODES = new Set(['OCR_UNAVAILABLE', 'LANGUAGE_UNAVAILABLE', 'NOT_WINDOWS', 'POWERSHELL_NOT_FOUND'])

/**
 * CJK ideographs, kana, hangul and full-width / CJK punctuation. Windows OCR
 * puts a space between every Chinese "word" (`知 识 地 图`); such spaces are
 * removed when both neighbours are CJK-ish. Latin words keep their spaces.
 */
const CJK_CLASS = '\\u2e80-\\u2fdf\\u3000-\\u303f\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff\\uff00-\\uffef'
const CJK_SPACE_RE = new RegExp(`([${CJK_CLASS}])[ \\t]+(?=[${CJK_CLASS}])`, 'g')

/** True for tags like `zh`, `zh-Hans-CN`, `zh-Hant-TW`. */
export function isChineseLanguageTag(tag: string): boolean {
  return /^zh(?:-|$)/i.test(tag.trim())
}

/** Picks the preferred installed Chinese recognizer tag, or undefined when none is installed. */
export function pickChineseLanguage(languages: readonly string[]): string | undefined {
  const lowered = languages.map((tag) => ({ raw: tag, key: tag.toLowerCase() }))
  for (const preferred of CHINESE_TAGS) {
    const hit = lowered.find((entry) => entry.key === preferred.toLowerCase())
    if (hit) return hit.raw
  }
  const fallback = lowered.find((entry) => /^zh(?:-|$)/.test(entry.key))
  return fallback?.raw
}

/**
 * Normalizes one OCR line: NBSP to space, newlines to space, and removes the
 * per-character spaces Windows OCR inserts between CJK/kana/hangul/full-width
 * characters. Exported for pure tests.
 */
export function normalizeOcrLineText(text: string): string {
  return text
    .replace(/\u00a0/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(CJK_SPACE_RE, '$1')
    .replace(/[\t ]+$/gm, '')
    .trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parses the JSON object printed by the bridge script. Tolerates a UTF-8 BOM
 * and stray text around the object (e.g. a PowerShell profile banner) by
 * retrying on the outermost `{...}` slice. Error messages never echo the raw
 * output, because it may contain recognized (private) image content.
 */
export function parseScriptJson(raw: string): Record<string, unknown> {
  const cleaned = raw.replace(/^\uFEFF/, '').trim()
  if (!cleaned) throw new LocalOcrError('INVALID_OUTPUT', '本地 OCR 脚本没有输出任何内容')
  let value: unknown
  try {
    value = JSON.parse(cleaned)
  } catch {
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        value = JSON.parse(cleaned.slice(start, end + 1))
      } catch {
        value = undefined
      }
    }
  }
  if (!isRecord(value)) throw new LocalOcrError('INVALID_OUTPUT', '本地 OCR 脚本输出不是有效的 JSON 对象')
  if (typeof value.ok !== 'boolean') throw new LocalOcrError('INVALID_OUTPUT', '本地 OCR 脚本输出缺少 ok 字段')
  return value
}

function createScriptError(payload: Record<string, unknown>): LocalOcrError {
  const code = typeof payload.code === 'string' && payload.code.trim() ? payload.code.trim() : 'OCR_FAILED'
  const detail = typeof payload.message === 'string' && payload.message.trim() ? payload.message.trim() : code
  if (UNAVAILABLE_CODES.has(code)) return new OcrUnavailableError(code, unavailableMessage(code, detail))
  return new LocalOcrError(code, `本地 OCR 失败（${code}）：${detail}`)
}

function unavailableMessage(code: string, detail: string): string {
  if (code === 'LANGUAGE_UNAVAILABLE') {
    return `Windows 本地 OCR 缺少所需语言包（默认要求中文 zh-Hans/zh-Hant）：${detail}`
  }
  if (code === 'NOT_WINDOWS') return `本地 OCR 仅支持 Windows 10/11（Windows.Media.Ocr）：${detail}`
  if (code === 'POWERSHELL_NOT_FOUND') return `找不到 Windows PowerShell 5.1：${detail}`
  if (code === 'OCR_UNAVAILABLE') return `Windows 本地 OCR 不可用：${detail}`
  return detail
}

function readLanguageTags(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const tags: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const tag = item.trim()
    if (!tag) continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    tags.push(tag)
  }
  return tags
}

function readPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function readCoordinate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

/**
 * Parses a `detect` response. Availability failures are returned (not thrown)
 * so callers can present a reason; only malformed JSON throws.
 */
export function parseDetectOutput(raw: string): ParsedDetectOutput {
  const payload = parseScriptJson(raw)
  if (payload.ok === false) {
    return { available: false, languages: [], reason: createScriptError(payload).message }
  }
  const languages = readLanguageTags(payload.languages)
  const available = payload.available === true && languages.length > 0
  const result: ParsedDetectOutput = { available, languages }
  if (typeof payload.defaultLanguage === 'string' && payload.defaultLanguage.trim()) {
    result.defaultLanguage = payload.defaultLanguage.trim()
  }
  const maxDimension = readPositiveNumber(payload.maxImageDimension)
  if (maxDimension !== undefined) result.maxImageDimension = Math.round(maxDimension)
  if (!available) {
    result.reason = languages.length === 0 ? '系统未安装任何 Windows OCR 识别语言' : 'Windows.Media.Ocr 不可用'
  }
  return result
}

/**
 * Parses a `recognize` response into normalized lines and joined text.
 * `ok:false` payloads throw {@link OcrUnavailableError} or {@link LocalOcrError};
 * malformed JSON throws `INVALID_OUTPUT` without echoing the text.
 */
export function parseRecognizeOutput(raw: string): LocalOcrResult {
  const payload = parseScriptJson(raw)
  if (payload.ok === false) throw createScriptError(payload)

  const rawLines =
    payload.lines === undefined || payload.lines === null
      ? []
      : Array.isArray(payload.lines)
        ? payload.lines
        : [payload.lines]

  const lines: LocalOcrLine[] = []
  for (const item of rawLines) {
    if (!isRecord(item)) continue
    const text = normalizeOcrLineText(typeof item.text === 'string' ? item.text : '')
    if (!text) continue
    const line: LocalOcrLine = { text }
    const x = readCoordinate(item.x)
    const y = readCoordinate(item.y)
    const w = readCoordinate(item.w)
    const h = readCoordinate(item.h)
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) {
      line.x = x
      line.y = y
      line.w = w
      line.h = h
    }
    lines.push(line)
  }

  const result: LocalOcrResult = { text: lines.map((line) => line.text).join('\n'), lines }
  if (typeof payload.language === 'string' && payload.language.trim()) result.language = payload.language.trim()
  const width = readPositiveNumber(payload.width)
  const height = readPositiveNumber(payload.height)
  if (width !== undefined) result.width = Math.round(width)
  if (height !== undefined) result.height = Math.round(height)
  return result
}

function electronResourcesPath(): string | undefined {
  const value = (process as NodeJS.Process & { resourcesPath?: unknown }).resourcesPath
  return typeof value === 'string' && value ? value : undefined
}

/**
 * Resolves the bridge script. Order: explicit option / `ZHIXIA_LOCAL_OCR_SCRIPT`
 * (strict: a configured but missing path throws), `<resources>/ocr/`,
 * `<resources>/`, this module's directory, the electron-vite source fallback,
 * then `cwd/src/core/importers` and `cwd/resources/ocr`.
 */
export function resolveLocalOcrScriptPath(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (override ?? env[LOCAL_OCR_SCRIPT_ENV] ?? '').trim()
  if (explicit) {
    const full = resolve(explicit)
    if (existsSync(full)) return full
    throw new LocalOcrError('SCRIPT_NOT_FOUND', `找不到配置的本地 OCR 脚本：${full}`)
  }

  const candidates: string[] = []
  const resourcesPath = electronResourcesPath()
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'ocr', LOCAL_OCR_SCRIPT_FILE))
    candidates.push(join(resourcesPath, LOCAL_OCR_SCRIPT_FILE))
  }
  try {
    const moduleDir = dirname(fileURLToPath(import.meta.url))
    candidates.push(join(moduleDir, LOCAL_OCR_SCRIPT_FILE))
    // electron-vite dev bundle (out/main/index.js) -> <project>/src/core/importers
    candidates.push(join(moduleDir, '..', '..', 'src', 'core', 'importers', LOCAL_OCR_SCRIPT_FILE))
  } catch {
    // import.meta.url is unavailable in some bundle formats; cwd candidates remain.
  }
  candidates.push(join(process.cwd(), 'src', 'core', 'importers', LOCAL_OCR_SCRIPT_FILE))
  candidates.push(join(process.cwd(), 'resources', 'ocr', LOCAL_OCR_SCRIPT_FILE))

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new LocalOcrError(
    'SCRIPT_NOT_FOUND',
    `找不到本地 OCR 脚本 ${LOCAL_OCR_SCRIPT_FILE}。请确认 src/core/importers/${LOCAL_OCR_SCRIPT_FILE} 存在；打包后需通过 extraResources 将其复制到 resources/ocr/。`
  )
}

/** Resolves Windows PowerShell 5.1 (`powershell.exe`, not `pwsh`). */
export function resolvePowerShellPath(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (override ?? env[LOCAL_OCR_POWERSHELL_ENV] ?? '').trim()
  if (explicit) return explicit
  const root = (env['SystemRoot'] ?? env['windir'] ?? '').trim() || 'C:\\Windows'
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function buildPowerShellArgs(scriptPath: string, scriptArgs: string[]): string[] {
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...scriptArgs]
}

function positiveOrDefault(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

interface RunLimits {
  timeoutMs: number
  maxOutputBytes: number
}

function resolveLimits(options: LocalOcrOptions): RunLimits {
  return {
    timeoutMs: positiveOrDefault(options.timeoutMs, LOCAL_OCR_DEFAULT_TIMEOUT_MS),
    maxOutputBytes: positiveOrDefault(options.maxOutputBytes, LOCAL_OCR_MAX_OUTPUT_BYTES)
  }
}

function summarizeToolOutput(text: string, limit = 300): string {
  const cleaned = text
    .replace(/\u0000/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned
}

function spawnFailure(executable: string, error: NodeJS.ErrnoException): LocalOcrError {
  if (error.code === 'ENOENT') {
    return new OcrUnavailableError(
      'POWERSHELL_NOT_FOUND',
      `找不到 Windows PowerShell 5.1（${executable}）。本地 OCR 需要 Windows 10/11 自带的 powershell.exe。`,
      error
    )
  }
  return new LocalOcrError('SPAWN_FAILED', `无法启动本地 OCR 子进程：${error.message}`, error)
}

interface PowerShellRun {
  stdout: string
  stderr: string
  exitCode: number | null
}

/**
 * Runs powershell.exe without a shell, with a hard timeout and bounded output.
 * Paths and language tags are passed as separate argv entries (never string
 * concatenation, never `-Command`).
 */
function runPowerShell(executable: string, args: string[], limits: RunLimits): Promise<PowerShellRun> {
  return new Promise((resolvePromise, reject) => {
    let child: ChildProcess
    try {
      child = spawn(executable, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false
      })
    } catch (error) {
      reject(spawnFailure(executable, error as NodeJS.ErrnoException))
      return
    }

    let settled = false
    let timedOut = false
    let outputTooLarge = false
    let spawnedFailed: NodeJS.ErrnoException | undefined
    let outputBytes = 0
    let errorBytes = 0
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let hardKillTimer: NodeJS.Timeout | undefined

    const settle = (action: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (hardKillTimer) clearTimeout(hardKillTimer)
      action()
    }

    const killChild = (): void => {
      try {
        child.kill()
      } catch {
        // The child may already be gone; 'close' still settles the promise.
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      killChild()
      // If the child never emits 'close' (stuck in a native wait), settle anyway.
      hardKillTimer = setTimeout(() => {
        settle(() => reject(new LocalOcrError('OCR_TIMEOUT', timeoutMessage(limits.timeoutMs))))
      }, 2_000)
      hardKillTimer.unref?.()
    }, limits.timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled || outputTooLarge) return
      outputBytes += chunk.length
      if (outputBytes > limits.maxOutputBytes) {
        outputTooLarge = true
        killChild()
        return
      }
      stdoutChunks.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled || errorBytes >= limits.maxOutputBytes) return
      errorBytes += chunk.length
      stderrChunks.push(chunk.subarray(0, Math.max(0, limits.maxOutputBytes - (errorBytes - chunk.length))))
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      spawnedFailed = error
      settle(() => reject(spawnFailure(executable, error)))
    })
    child.on('close', (code: number | null) => {
      if (spawnedFailed) return
      if (outputTooLarge) {
        settle(() =>
          reject(new LocalOcrError('OCR_OUTPUT_TOO_LARGE', `本地 OCR 输出超过 ${limits.maxOutputBytes} 字节上限，已终止子进程`))
        )
        return
      }
      if (timedOut) {
        settle(() => reject(new LocalOcrError('OCR_TIMEOUT', timeoutMessage(limits.timeoutMs))))
        return
      }
      settle(() =>
        resolvePromise({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          exitCode: code
        })
      )
    })
  })
}

function timeoutMessage(timeoutMs: number): string {
  return `本地 OCR 超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒未完成，已终止子进程`
}

function validateLanguageTag(language: string): string {
  const trimmed = language.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,34}$/.test(trimmed)) {
    throw new LocalOcrError('INVALID_LANGUAGE', 'OCR 语言标签无效（应为 BCP-47 形式，如 zh-Hans-CN、en-US 或 auto）')
  }
  return trimmed
}

function imageExtensionFor(image: Uint8Array, fileName?: string): string {
  const sniffed = sniffImageMimeType(image)
  if (sniffed && IMAGE_EXTENSION_BY_MIME[sniffed]) return IMAGE_EXTENSION_BY_MIME[sniffed]
  const fromName = fileName ? extname(fileName).toLowerCase() : ''
  return /^\.[a-z0-9]{1,8}$/.test(fromName) ? fromName : '.img'
}

/**
 * Probes the machine's local OCR support. Never throws for an unavailable
 * engine/PowerShell/script: those cases come back as `available: false` with a
 * `reason`. `chineseAvailable` tells whether the default Chinese mode can run.
 */
export async function detectLocalOcr(options: DetectLocalOcrOptions = {}): Promise<LocalOcrAvailability> {
  if (process.platform !== 'win32') {
    return {
      available: false,
      languages: [],
      chineseAvailable: false,
      reason: '本地 OCR 仅支持 Windows 10/11（Windows.Media.Ocr）'
    }
  }

  let scriptPath: string
  try {
    scriptPath = resolveLocalOcrScriptPath(options.scriptPath)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { available: false, languages: [], chineseAvailable: false, reason }
  }

  const executable = resolvePowerShellPath(options.powershellPath)
  if (!existsSync(executable)) {
    return {
      available: false,
      languages: [],
      chineseAvailable: false,
      reason: `找不到 Windows PowerShell 5.1：${executable}`
    }
  }

  try {
    const run = await runPowerShell(executable, buildPowerShellArgs(scriptPath, ['-Mode', 'detect']), resolveLimits(options))
    if (!run.stdout.trim()) {
      const detail = summarizeToolOutput(run.stderr)
      return {
        available: false,
        languages: [],
        chineseAvailable: false,
        reason: `Windows 本地 OCR 探测失败（退出码 ${run.exitCode ?? 'unknown'}）${detail ? `：${detail}` : ''}`
      }
    }
    const parsed = parseDetectOutput(run.stdout)
    const chineseLanguage = pickChineseLanguage(parsed.languages)
    const result: LocalOcrAvailability = {
      available: parsed.available,
      languages: parsed.languages,
      chineseAvailable: Boolean(chineseLanguage)
    }
    if (chineseLanguage) result.chineseLanguage = chineseLanguage
    if (parsed.defaultLanguage) result.defaultLanguage = parsed.defaultLanguage
    if (parsed.maxImageDimension) result.maxImageDimension = parsed.maxImageDimension
    if (!parsed.available) result.reason = parsed.reason
    return result
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { available: false, languages: [], chineseAvailable: false, reason }
  }
}

/**
 * Recognizes text in one image using the local Windows OCR engine.
 *
 * - The image bytes are written to a unique temp dir and removed in `finally`.
 * - A missing engine, or a missing Chinese recognizer in the default mode,
 *   throws {@link OcrUnavailableError} (`OCR_UNAVAILABLE` /
 *   `LANGUAGE_UNAVAILABLE`); it never falls back to an empty result.
 * - An image without text resolves to `{ text: '', lines: [] }`.
 */
export async function recognizeImageLocal(image: Uint8Array, options: RecognizeImageOptions = {}): Promise<LocalOcrResult> {
  if (process.platform !== 'win32') {
    throw new OcrUnavailableError('NOT_WINDOWS', '本地 OCR 仅支持 Windows 10/11（Windows.Media.Ocr），当前系统不是 Windows。')
  }
  if (!(image instanceof Uint8Array)) {
    throw new LocalOcrError('INVALID_INPUT', '图片数据必须是 Uint8Array')
  }
  if (image.byteLength === 0) {
    throw new LocalOcrError('INVALID_INPUT', '图片数据为空')
  }
  const maxImageBytes = positiveOrDefault(options.maxImageBytes, LOCAL_OCR_MAX_IMAGE_BYTES)
  if (image.byteLength > maxImageBytes) {
    throw new LocalOcrError('IMAGE_TOO_LARGE', `图片超过 ${maxImageBytes} 字节上限，未进行本地 OCR`)
  }

  const language = options.language === undefined ? undefined : validateLanguageTag(options.language)
  const scriptPath = resolveLocalOcrScriptPath(options.scriptPath)
  const executable = resolvePowerShellPath(options.powershellPath)
  if (!existsSync(executable)) {
    throw new OcrUnavailableError('POWERSHELL_NOT_FOUND', `找不到 Windows PowerShell 5.1：${executable}`)
  }

  const tempRoot = options.tempDir ?? tmpdir()
  await mkdir(tempRoot, { recursive: true })
  const tempDir = await mkdtemp(join(tempRoot, 'zhixia-ocr-'))
  const keepTemp = process.env.ZHIXIA_KEEP_OCR_TEMP === '1'
  try {
    const imagePath = join(tempDir, `input${imageExtensionFor(image, options.fileName)}`)
    await writeFile(imagePath, image, { mode: 0o600 })

    const scriptArgs = ['-Mode', 'recognize', '-ImagePath', imagePath]
    if (language) scriptArgs.push('-Language', language)
    const run = await runPowerShell(executable, buildPowerShellArgs(scriptPath, scriptArgs), resolveLimits(options))

    if (!run.stdout.trim()) {
      const detail = summarizeToolOutput(run.stderr)
      throw new LocalOcrError(
        'PROCESS_ERROR',
        `本地 OCR 脚本没有输出 JSON（退出码 ${run.exitCode ?? 'unknown'}）${detail ? `：${detail}` : ''}`
      )
    }
    return parseRecognizeOutput(run.stdout)
  } finally {
    if (!keepTemp) {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {
        // Best-effort cleanup; the directory lives under the OS temp folder.
      })
    }
  }
}
