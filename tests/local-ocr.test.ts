import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: spawnMock }
})

import {
  LOCAL_OCR_SCRIPT_ENV,
  LocalOcrError,
  OcrUnavailableError,
  detectLocalOcr,
  isChineseLanguageTag,
  normalizeOcrLineText,
  parseDetectOutput,
  parseRecognizeOutput,
  parseScriptJson,
  pickChineseLanguage,
  recognizeImageLocal,
  resolveLocalOcrScriptPath,
  resolvePowerShellPath
} from '../src/core/importers/local-ocr.js'

// ---------------------------------------------------------------------------
// Fake child_process support. spawn is mocked for the whole file; pure parser
// tests never touch it, and no test requires a real Windows OCR engine.
// ---------------------------------------------------------------------------

interface FakeChild extends EventEmitter {
  stdout: EventEmitter
  stderr: EventEmitter
  kill: ReturnType<typeof vi.fn>
}

interface SpawnBehavior {
  stdout?: string
  stderr?: string
  exitCode?: number | null
  hang?: boolean
  killEmitsClose?: boolean
  emitError?: NodeJS.ErrnoException
  onSpawn?: (call: SpawnCall) => void
}

interface SpawnCall {
  command: string
  args: string[]
  options: Record<string, unknown>
  child: FakeChild
}

function installSpawn(behavior: SpawnBehavior = {}): SpawnCall[] {
  const calls: SpawnCall[] = []
  spawnMock.mockImplementation((command: string, args: string[], options: Record<string, unknown>) => {
    const child = new EventEmitter() as FakeChild
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = vi.fn(() => {
      if (behavior.killEmitsClose) queueMicrotask(() => child.emit('close', null))
    })
    const call: SpawnCall = { command, args, options, child }
    calls.push(call)
    behavior.onSpawn?.(call)
    queueMicrotask(() => {
      if (behavior.hang) return
      if (behavior.emitError) {
        child.emit('error', behavior.emitError)
        return
      }
      if (behavior.stdout !== undefined) child.stdout.emit('data', Buffer.from(behavior.stdout, 'utf8'))
      if (behavior.stderr !== undefined) child.stderr.emit('data', Buffer.from(behavior.stderr, 'utf8'))
      child.emit('close', behavior.exitCode ?? 0)
    })
    return child
  })
  return calls
}

function captureError(fn: () => unknown): Error & { code?: string } {
  try {
    fn()
  } catch (error) {
    return error as Error & { code?: string }
  }
  throw new Error('expected the function to throw')
}

async function captureRejection(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await promise
  } catch (error) {
    return error as Error & { code?: string }
  }
  throw new Error('expected the promise to reject')
}

function argAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

let scratchDirs: string[] = []

function makeScratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zhixia-ocr-test-'))
  scratchDirs.push(dir)
  return dir
}

beforeEach(() => {
  spawnMock.mockReset()
})

afterEach(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true })
  scratchDirs = []
})

// ---------------------------------------------------------------------------
// Pure helpers: text normalization and language tags
// ---------------------------------------------------------------------------

describe('normalizeOcrLineText', () => {
  it('removes spaces that Windows OCR inserts between CJK characters', () => {
    expect(normalizeOcrLineText('知 识 地 图')).toBe('知识地图')
    expect(normalizeOcrLineText('把 散 落 的 笔 记 ， 连 成 一 张')).toBe('把散落的笔记，连成一张')
    expect(normalizeOcrLineText('内容默认只在本机；只有我主动发起的')).toBe('内容默认只在本机；只有我主动发起的')
  })

  it('keeps spaces around Latin words and mixed CJK/Latin boundaries', () => {
    expect(normalizeOcrLineText('DeepSeek 内 容 默 认')).toBe('DeepSeek 内容默认')
    expect(normalizeOcrLineText('proposal 修 iJ 测 试')).toBe('proposal 修 iJ 测试')
    expect(normalizeOcrLineText('Hello world')).toBe('Hello world')
    expect(normalizeOcrLineText('AI 任务才会联网。')).toBe('AI 任务才会联网。')
  })

  it('trims and handles NBSP / line breaks', () => {
    expect(normalizeOcrLineText('  空白  ')).toBe('空白')
    expect(normalizeOcrLineText('')).toBe('')
    expect(normalizeOcrLineText('A\u00a0B')).toBe('A B')
    expect(normalizeOcrLineText('第一行\r\n第二行')).toBe('第一行第二行')
    expect(normalizeOcrLineText('first\r\nsecond')).toBe('first second')
  })
})

describe('language tags', () => {
  it('recognizes Chinese tags', () => {
    expect(isChineseLanguageTag('zh-Hans-CN')).toBe(true)
    expect(isChineseLanguageTag('ZH-HANT')).toBe(true)
    expect(isChineseLanguageTag('zh')).toBe(true)
    expect(isChineseLanguageTag('en-US')).toBe(false)
    expect(isChineseLanguageTag('zhu')).toBe(false)
  })

  it('prefers Simplified Chinese, then any other Chinese tag', () => {
    expect(pickChineseLanguage(['en-US', 'zh-Hant-TW', 'zh-Hans-CN'])).toBe('zh-Hans-CN')
    expect(pickChineseLanguage(['en-US', 'zh-Hant-HK'])).toBe('zh-Hant-HK')
    expect(pickChineseLanguage(['en-US', 'ja-JP'])).toBeUndefined()
    expect(pickChineseLanguage([])).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Pure parser tests (no child_process, no real OCR)
// ---------------------------------------------------------------------------

describe('parseScriptJson', () => {
  it('parses plain JSON, a BOM-prefixed object and text around the object', () => {
    expect(parseScriptJson('{"ok":true,"lines":[]}')).toEqual({ ok: true, lines: [] })
    expect(parseScriptJson('\uFEFF{"ok":true}')).toEqual({ ok: true })
    expect(parseScriptJson('WARNING: profile\r\n{"ok":true,"x":1}\r\n')).toEqual({ ok: true, x: 1 })
  })

  it('rejects empty, non-JSON and structurally invalid output without echoing the raw text', () => {
    const empty = captureError(() => parseScriptJson('   '))
    expect(empty.code).toBe('INVALID_OUTPUT')

    const secret = 'TOP-SECRET-IMAGE-TEXT'
    const bad = captureError(() => parseScriptJson(`not json ${secret}`))
    expect(bad).toBeInstanceOf(LocalOcrError)
    expect(bad.code).toBe('INVALID_OUTPUT')
    expect(bad.message).not.toContain(secret)

    const missingOk = captureError(() => parseScriptJson('{"lines":[]}'))
    expect(missingOk.code).toBe('INVALID_OUTPUT')

    const array = captureError(() => parseScriptJson('[1,2,3]'))
    expect(array.code).toBe('INVALID_OUTPUT')
  })
})

describe('parseRecognizeOutput', () => {
  it('normalizes lines, joins text with newlines and rounds bounding boxes', () => {
    const raw = JSON.stringify({
      ok: true,
      language: 'zh-Hans-CN',
      width: 100,
      height: 50,
      lines: [
        { text: '知 识 地 图', x: 10.4, y: 20.6, w: 30.2, h: 5 },
        { text: '   ' },
        { text: 'Hello' }
      ]
    })
    const result = parseRecognizeOutput(raw)
    expect(result.text).toBe('知识地图\nHello')
    expect(result.language).toBe('zh-Hans-CN')
    expect(result.width).toBe(100)
    expect(result.height).toBe(50)
    expect(result.lines).toEqual([
      { text: '知识地图', x: 10, y: 21, w: 30, h: 5 },
      { text: 'Hello' }
    ])
  })

  it('accepts a single line object (PowerShell array unrolling) and empty results', () => {
    expect(parseRecognizeOutput('{"ok":true,"lines":{"text":"单 行"}}')).toEqual({
      text: '单行',
      lines: [{ text: '单行' }]
    })
    expect(parseRecognizeOutput('{"ok":true,"lines":[]}')).toEqual({ text: '', lines: [] })
    expect(parseRecognizeOutput('{"ok":true}')).toEqual({ text: '', lines: [] })
  })

  it('drops invalid coordinates as a group and ignores malformed line entries', () => {
    const raw = JSON.stringify({
      ok: true,
      lines: [
        { text: '坏 坐 标', x: '1', y: 2, w: 3, h: 4 },
        { text: '缺 高 度', x: 1, y: 2, w: 3 },
        { text: '负 值', x: -1, y: 2, w: 3, h: 4 },
        null,
        'text'
      ]
    })
    const result = parseRecognizeOutput(raw)
    expect(result.lines).toEqual([{ text: '坏坐标' }, { text: '缺高度' }, { text: '负值' }])
    expect(result.text).toBe('坏坐标\n缺高度\n负值')
  })

  it('maps script error payloads to OcrUnavailableError or LocalOcrError', () => {
    const language = captureError(() =>
      parseRecognizeOutput(
        JSON.stringify({
          ok: false,
          code: 'LANGUAGE_UNAVAILABLE',
          message: 'No Chinese OCR recognizer is installed. Available: en-US'
        })
      )
    )
    expect(language).toBeInstanceOf(OcrUnavailableError)
    expect(language.code).toBe('LANGUAGE_UNAVAILABLE')
    expect(language.message).toContain('语言包')
    expect(language.message).toContain('No Chinese OCR recognizer')

    const unavailable = captureError(() =>
      parseRecognizeOutput(JSON.stringify({ ok: false, code: 'OCR_UNAVAILABLE', message: 'Windows.Media.Ocr could not be loaded' }))
    )
    expect(unavailable).toBeInstanceOf(OcrUnavailableError)
    expect(unavailable.code).toBe('OCR_UNAVAILABLE')
    expect(unavailable.message).toContain('Windows 本地 OCR 不可用')

    const decode = captureError(() =>
      parseRecognizeOutput(JSON.stringify({ ok: false, code: 'IMAGE_DECODE_FAILED', message: 'unsupported image' }))
    )
    expect(decode).toBeInstanceOf(LocalOcrError)
    expect(decode).not.toBeInstanceOf(OcrUnavailableError)
    expect(decode.code).toBe('IMAGE_DECODE_FAILED')

    const noCode = captureError(() => parseRecognizeOutput('{"ok":false}'))
    expect(noCode.code).toBe('OCR_FAILED')
  })
})

describe('parseDetectOutput', () => {
  it('returns available languages and metadata', () => {
    const parsed = parseDetectOutput(
      JSON.stringify({
        ok: true,
        available: true,
        languages: ['zh-Hans-CN', 'en-US', 'zh-Hans-CN', ''],
        defaultLanguage: 'en-US',
        maxImageDimension: 10000
      })
    )
    expect(parsed).toEqual({
      available: true,
      languages: ['zh-Hans-CN', 'en-US'],
      defaultLanguage: 'en-US',
      maxImageDimension: 10000
    })
  })

  it('reports unavailable engines as data, not exceptions', () => {
    const empty = parseDetectOutput(JSON.stringify({ ok: true, available: false, languages: [] }))
    expect(empty.available).toBe(false)
    expect(empty.reason).toContain('未安装')

    const failed = parseDetectOutput(
      JSON.stringify({ ok: false, code: 'OCR_UNAVAILABLE', message: 'Windows.Media.Ocr is not available' })
    )
    expect(failed.available).toBe(false)
    expect(failed.reason).toContain('Windows 本地 OCR 不可用')

    const badLanguages = parseDetectOutput(JSON.stringify({ ok: true, available: true, languages: 'zh-Hans-CN' }))
    expect(badLanguages.available).toBe(false)
    expect(badLanguages.languages).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Script path resolution (filesystem only)
// ---------------------------------------------------------------------------

describe('resolveLocalOcrScriptPath', () => {
  it('finds the real bridge script shipped next to the module', () => {
    const resolved = resolveLocalOcrScriptPath()
    expect(basename(resolved)).toBe('local-ocr-script.ps1')
    expect(existsSync(resolved)).toBe(true)
  })

  it('honours an explicit override and the environment variable', () => {
    const dir = makeScratchDir()
    const script = join(dir, 'custom-ocr.ps1')
    writeFileSync(script, '# test', 'utf8')
    expect(resolveLocalOcrScriptPath(script)).toBe(script)
    expect(resolveLocalOcrScriptPath(undefined, { [LOCAL_OCR_SCRIPT_ENV]: script } as NodeJS.ProcessEnv)).toBe(script)
  })

  it('throws SCRIPT_NOT_FOUND for a configured but missing path', () => {
    const dir = makeScratchDir()
    const missing = join(dir, 'missing.ps1')
    const error = captureError(() => resolveLocalOcrScriptPath(missing))
    expect(error).toBeInstanceOf(LocalOcrError)
    expect(error.code).toBe('SCRIPT_NOT_FOUND')
  })
})

describe('resolvePowerShellPath', () => {
  it('defaults to Windows PowerShell 5.1 under SystemRoot', () => {
    const resolved = resolvePowerShellPath(undefined, { SystemRoot: 'C:\\Windows' } as NodeJS.ProcessEnv)
    expect(basename(resolved).toLowerCase()).toBe('powershell.exe')
    expect(resolved).toContain('WindowsPowerShell')
    expect(resolved).toContain('v1.0')
  })

  it('honours an explicit override', () => {
    expect(resolvePowerShellPath('D:\\tools\\powershell.exe', {} as NodeJS.ProcessEnv)).toBe('D:\\tools\\powershell.exe')
  })
})

// ---------------------------------------------------------------------------
// spawn-based tests. The module itself rejects non-Windows platforms, so these
// run on win32 only; spawn is always mocked, so no real OCR is needed.
// ---------------------------------------------------------------------------

describe.runIf(process.platform === 'win32')('recognizeImageLocal (mocked powershell)', () => {
  it('writes a unique temp image, passes a safe argv, parses JSON and cleans up', async () => {
    const calls = installSpawn({
      stdout: JSON.stringify({
        ok: true,
        language: 'zh-Hans-CN',
        width: 12,
        height: 34,
        lines: [{ text: '知 匣', x: 1, y: 2, w: 3, h: 4 }]
      }),
      onSpawn: () => undefined
    })
    let bytesAtSpawn: Buffer | undefined
    // Re-install with a reader once the path is known (spawn is synchronous, so
    // reading the temp file inside onSpawn mirrors the real bridge).
    spawnMock.mockImplementationOnce((command: string, args: string[], options: Record<string, unknown>) => {
      const imagePath = argAfter(args, '-ImagePath')
      if (imagePath) bytesAtSpawn = readFileSync(imagePath)
      const child = new EventEmitter() as FakeChild
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = vi.fn()
      calls.push({ command, args, options, child })
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('{"ok":true,"language":"zh-Hans-CN","width":12,"height":34,"lines":[{"text":"知 匣","x":1,"y":2,"w":3,"h":4}]}', 'utf8'))
        child.emit('close', 0)
      })
      return child
    })

    const image = new Uint8Array([...PNG_HEADER, 1, 2, 3, 4])
    const result = await recognizeImageLocal(image, { fileName: 'scan.PNG', language: 'zh-Hans-CN', timeoutMs: 5000 })

    const call = calls[0]!
    const imagePath = argAfter(call.args, '-ImagePath')!
    expect(call.command).toContain('powershell.exe')
    expect(call.options.shell).toBe(false)
    expect(call.options.windowsHide).toBe(true)
    expect(argAfter(call.args, '-ExecutionPolicy')).toBe('Bypass')
    expect(argAfter(call.args, '-File')).toMatch(/local-ocr-script\.ps1$/)
    expect(argAfter(call.args, '-Mode')).toBe('recognize')
    expect(argAfter(call.args, '-Language')).toBe('zh-Hans-CN')
    expect(call.args).not.toContain('-Command')
    expect(basename(imagePath)).toBe('input.png')
    expect(imagePath.startsWith(tmpdir())).toBe(true)
    expect(dirname(imagePath)).toContain('zhixia-ocr-')
    expect(bytesAtSpawn?.equals(Buffer.from(image))).toBe(true)

    expect(result.text).toBe('知匣')
    expect(result.lines).toEqual([{ text: '知匣', x: 1, y: 2, w: 3, h: 4 }])
    expect(result.language).toBe('zh-Hans-CN')
    expect(existsSync(imagePath)).toBe(false)
    expect(existsSync(dirname(imagePath))).toBe(false)
  })

  it('uses a fresh temp directory per call and omits -Language by default (Chinese-first in script)', async () => {
    const paths: string[] = []
    const calls = installSpawn({
      stdout: '{"ok":true,"lines":[{"text":"ok"}]}',
      onSpawn: (call) => {
        paths.push(argAfter(call.args, '-ImagePath')!)
      }
    })
    await recognizeImageLocal(new Uint8Array([1, 2, 3]))
    await recognizeImageLocal(new Uint8Array([1, 2, 3]))

    expect(calls).toHaveLength(2)
    expect(paths[0]).not.toBe(paths[1])
    expect(argAfter(calls[0]!.args, '-Language')).toBeUndefined()
    expect(existsSync(dirname(paths[0]!))).toBe(false)
    expect(existsSync(dirname(paths[1]!))).toBe(false)
  })

  it('uses the fileName extension only when the magic bytes are unknown', async () => {
    const calls = installSpawn({ stdout: '{"ok":true,"lines":[]}' })
    await recognizeImageLocal(new Uint8Array([1, 2, 3, 4]), { fileName: 'photo.JPEG' })
    expect(basename(argAfter(calls[0]!.args, '-ImagePath')!)).toBe('input.jpeg')
    await recognizeImageLocal(new Uint8Array([1, 2, 3, 4]))
    expect(basename(argAfter(calls[1]!.args, '-ImagePath')!)).toBe('input.img')
  })

  it('rejects empty images, oversized images and invalid language tags before spawning', async () => {
    const empty = await captureRejection(recognizeImageLocal(new Uint8Array(0)))
    expect(empty.code).toBe('INVALID_INPUT')

    const tooLarge = await captureRejection(recognizeImageLocal(new Uint8Array([1, 2, 3]), { maxImageBytes: 2 }))
    expect(tooLarge.code).toBe('IMAGE_TOO_LARGE')

    for (const bad of ['zh Hans', 'zh-Hans-CN; calc', '-Command', 'a'.repeat(40), '']) {
      const invalid = await captureRejection(recognizeImageLocal(new Uint8Array([1]), { language: bad }))
      expect(invalid.code).toBe('INVALID_LANGUAGE')
    }
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('surfaces LANGUAGE_UNAVAILABLE as OcrUnavailableError and still cleans the temp dir', async () => {
    const calls = installSpawn({
      stdout: JSON.stringify({
        ok: false,
        code: 'LANGUAGE_UNAVAILABLE',
        message: 'No Chinese OCR recognizer is installed. Available: en-US'
      }),
      exitCode: 1
    })
    const error = await captureRejection(recognizeImageLocal(new Uint8Array([1, 2, 3])))
    expect(error).toBeInstanceOf(OcrUnavailableError)
    expect(error.code).toBe('LANGUAGE_UNAVAILABLE')
    expect(error.message).toContain('语言包')
    const imagePath = argAfter(calls[0]!.args, '-ImagePath')!
    expect(existsSync(imagePath)).toBe(false)
    expect(existsSync(dirname(imagePath))).toBe(false)
  })

  it('maps decode failures to IMAGE_DECODE_FAILED', async () => {
    installSpawn({
      stdout: JSON.stringify({ ok: false, code: 'IMAGE_DECODE_FAILED', message: 'The image format is not supported.' }),
      exitCode: 1
    })
    const error = await captureRejection(recognizeImageLocal(new Uint8Array([1, 2, 3])))
    expect(error).toBeInstanceOf(LocalOcrError)
    expect(error).not.toBeInstanceOf(OcrUnavailableError)
    expect(error.code).toBe('IMAGE_DECODE_FAILED')
  })

  it('reports empty stdout with the exit code and stderr snippet', async () => {
    installSpawn({ stdout: '', stderr: 'Access is denied.\r\nmore detail', exitCode: 1 })
    const error = await captureRejection(recognizeImageLocal(new Uint8Array([1, 2, 3])))
    expect(error).toBeInstanceOf(LocalOcrError)
    expect(error.code).toBe('PROCESS_ERROR')
    expect(error.message).toContain('退出码 1')
    expect(error.message).toContain('Access is denied.')
  })

  it('rejects non-JSON stdout without echoing image content', async () => {
    installSpawn({ stdout: 'garbage TOP-SECRET-IMAGE-TEXT', exitCode: 0 })
    const error = await captureRejection(recognizeImageLocal(new Uint8Array([1, 2, 3])))
    expect(error.code).toBe('INVALID_OUTPUT')
    expect(error.message).not.toContain('TOP-SECRET-IMAGE-TEXT')
  })

  it('kills the child after the timeout and cleans up', async () => {
    const calls = installSpawn({ hang: true, killEmitsClose: true })
    const error = await captureRejection(recognizeImageLocal(new Uint8Array([1, 2, 3]), { timeoutMs: 25 }))
    expect(error).toBeInstanceOf(LocalOcrError)
    expect(error.code).toBe('OCR_TIMEOUT')
    expect(calls[0]!.child.kill).toHaveBeenCalled()
    const imagePath = argAfter(calls[0]!.args, '-ImagePath')!
    expect(existsSync(imagePath)).toBe(false)
    expect(existsSync(dirname(imagePath))).toBe(false)
  })

  it('kills the child when output exceeds maxOutputBytes', async () => {
    const calls = installSpawn({ stdout: 'x'.repeat(200), killEmitsClose: true })
    const error = await captureRejection(
      recognizeImageLocal(new Uint8Array([1, 2, 3]), { maxOutputBytes: 64, timeoutMs: 2000 })
    )
    expect(error.code).toBe('OCR_OUTPUT_TOO_LARGE')
    expect(calls[0]!.child.kill).toHaveBeenCalled()
  })

  it('maps a missing powershell executable to POWERSHELL_NOT_FOUND', async () => {
    // existsSync must pass for the pre-check; the mocked spawn then fails with ENOENT.
    const enoent = Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException
    installSpawn({ emitError: enoent })
    const error = await captureRejection(
      recognizeImageLocal(new Uint8Array([1, 2, 3]), { powershellPath: process.execPath })
    )
    expect(error).toBeInstanceOf(OcrUnavailableError)
    expect(error.code).toBe('POWERSHELL_NOT_FOUND')
  })
})

describe.runIf(process.platform === 'win32')('detectLocalOcr (mocked powershell)', () => {
  it('reports installed languages, Chinese support and metadata', async () => {
    const calls = installSpawn({
      stdout: JSON.stringify({
        ok: true,
        available: true,
        languages: ['en-US', 'zh-Hans-CN'],
        defaultLanguage: 'en-US',
        maxImageDimension: 10000
      })
    })
    const availability = await detectLocalOcr({ powershellPath: process.execPath })
    expect(availability).toEqual({
      available: true,
      languages: ['en-US', 'zh-Hans-CN'],
      chineseAvailable: true,
      chineseLanguage: 'zh-Hans-CN',
      defaultLanguage: 'en-US',
      maxImageDimension: 10000
    })
    expect(argAfter(calls[0]!.args, '-Mode')).toBe('detect')
    expect(calls[0]!.args).not.toContain('-ImagePath')
  })

  it('reports available without Chinese support (recognize will then fail loudly)', async () => {
    installSpawn({
      stdout: JSON.stringify({ ok: true, available: true, languages: ['en-US'], maxImageDimension: 10000 })
    })
    const availability = await detectLocalOcr({ powershellPath: process.execPath })
    expect(availability.available).toBe(true)
    expect(availability.languages).toEqual(['en-US'])
    expect(availability.chineseAvailable).toBe(false)
    expect(availability.chineseLanguage).toBeUndefined()
    expect(availability.reason).toBeUndefined()
  })

  it('returns available:false with a reason when the engine or script is unavailable', async () => {
    installSpawn({
      stdout: JSON.stringify({ ok: false, code: 'OCR_UNAVAILABLE', message: 'Windows.Media.Ocr could not be loaded' }),
      exitCode: 1
    })
    const failed = await detectLocalOcr({ powershellPath: process.execPath })
    expect(failed.available).toBe(false)
    expect(failed.chineseAvailable).toBe(false)
    expect(failed.reason).toContain('Windows 本地 OCR 不可用')

    spawnMock.mockReset()
    installSpawn({ stdout: '', stderr: 'Traceback: powershell failed', exitCode: 1 })
    const empty = await detectLocalOcr({ powershellPath: process.execPath })
    expect(empty.available).toBe(false)
    expect(empty.reason).toContain('powershell failed')

    spawnMock.mockReset()
    const enoent = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException
    installSpawn({ emitError: enoent })
    const spawnFailed = await detectLocalOcr({ powershellPath: process.execPath })
    expect(spawnFailed.available).toBe(false)
    expect(spawnFailed.reason).toContain('PowerShell')

    const missingScript = await detectLocalOcr({
      powershellPath: process.execPath,
      scriptPath: join(tmpdir(), 'zhixia-does-not-exist-ocr.ps1')
    })
    expect(missingScript.available).toBe(false)
    expect(missingScript.reason).toContain('找不到配置的本地 OCR 脚本')
    expect(missingScript.reason).toContain('zhixia-does-not-exist-ocr.ps1')
  })
})

describe('non-Windows platforms', () => {
  it('reports NOT_WINDOWS and never spawns powershell', async () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      const availability = await detectLocalOcr()
      expect(availability.available).toBe(false)
      expect(availability.chineseAvailable).toBe(false)
      expect(availability.reason).toContain('Windows')

      const error = await captureRejection(recognizeImageLocal(new Uint8Array([1])))
      expect(error).toBeInstanceOf(OcrUnavailableError)
      expect(error.code).toBe('NOT_WINDOWS')
      expect(spawnMock).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', original)
    }
  })
})
