/**
 * 公共社区插件系统的进程与存储层。
 *
 * 安全边界：
 * - 只扫描 `<dataDir>/plugins` 的直接子目录；list() 不执行任何插件代码。
 * - run() 只按插件 id 取已加载的清单，不信任调用方拼出的路径；entry 永远来自
 *   经过 parsePluginManifest 校验的插件目录内普通文件。
 * - 子进程以 ELECTRON_RUN_AS_NODE=1 运行，cwd 限定在插件目录，环境变量只保留
 *   少量系统基础项，不传递任何宿主密钥；不经过 shell。
 * - 只有用户触发的命令返回 ok:true 时才写入笔记；剪贴板内容只是通过
 *   PluginRunResult.clipboard 上抛，由主进程 IPC/UI 决定是否写入系统剪贴板。
 */
import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions
} from 'node:child_process'
import {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Dirent
} from 'node:fs'
import { join, resolve } from 'node:path'
import { newBlockId } from '../core/ids'
import {
  PLUGIN_API_VERSION,
  PLUGIN_COMMAND_ID_PATTERN,
  PLUGIN_ID_PATTERN,
  PLUGIN_MANIFEST_MAX_BYTES,
  blockText,
  createPluginNotePackage,
  parsePluginManifest,
  parsePluginResponse,
  type PluginCommand,
  type PluginCommandResponse,
  type PluginManifest
} from '../core/plugins'
import type { Block, BlockType, NoteMetadata, NotePackageData } from '../core/types'

/** 单次命令的默认超时。 */
export const PLUGIN_TIMEOUT_MS = 20_000
/** 子进程 stdout 的最大字节数，超过即终止并报错。 */
export const PLUGIN_STDOUT_MAX_BYTES = 1024 * 1024
/** 传给插件子进程的环境变量白名单（大小写不敏感）；其余一律不传。 */
export const PLUGIN_ENV_ALLOWLIST = [
  'PATH',
  'SystemRoot',
  'TEMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA'
] as const

export interface PluginLibrary {
  get(id: string): Promise<{ pkg: NotePackageData }>
  save(pkg: NotePackageData): Promise<{ ok: boolean; pkg?: NotePackageData; error?: string }>
}

/** 可注入的子进程启动函数，默认是 child_process.spawn。仅测试时替换。 */
export type PluginSpawn = (
  command: string,
  args: string[],
  options: SpawnOptions
) => ChildProcessWithoutNullStreams

export interface PluginManagerOptions {
  dataDir: string
  library: PluginLibrary
  /** 可选：包含 word-count 示例插件的目录（installExample 使用）。 */
  examplesDir?: string
  /** 可选：覆盖子进程可执行文件，默认 process.execPath。 */
  nodePath?: string
  /** 可选：注入 spawn，仅测试使用。 */
  spawn?: PluginSpawn
  /** 可选：命令超时毫秒数，默认 20000。 */
  timeoutMs?: number
  /** 可选：stdout 上限字节数，默认 1MB。 */
  stdoutLimitBytes?: number
}

export interface PluginInfo extends PluginManifest {
  /** 插件的绝对目录，供主进程“打开目录”等使用。 */
  dir: string
}

/** 传给插件的笔记上下文（request.context.note）。 */
export interface PluginNoteContext {
  id: string
  title: string
  summary: string
  metadata: NoteMetadata
  /** 所有块压平后的纯文本，块之间以空行分隔。 */
  text: string
  blocks: Array<{ id: string; type: BlockType; text: string }>
}

export interface PluginRunResult {
  ok: boolean
  pluginId: string
  commandId: string
  message?: string
  output?: string
  /**
   * 插件希望写入剪贴板的文本。管理器不接触系统剪贴板；主进程处理后应仅在
   * result.ok 为 true 且存在 clipboard 时写入，失败结果不会带该字段。
   */
  clipboard?: string
  createdNoteId?: string
  appended?: boolean
  error?: string
}

export interface PluginListResult {
  ok: boolean
  pluginDir: string
  plugins: PluginInfo[]
  warnings: string[]
  error?: string
}

export interface PluginInstallResult {
  ok: boolean
  /** true 表示本次确实复制了示例；已存在时为 false。 */
  installed: boolean
  pluginDir: string
  pluginId?: string
  error?: string
}

interface LoadedPlugin {
  manifest: PluginManifest
  dirName: string
  dir: string
  entryPath: string
  info: PluginInfo
}

type PluginProcessOutcome = { ok: true; stdout: string } | { ok: false; error: string }

function safeMessage(error: unknown, max = 300): string {
  const raw = error instanceof Error ? error.message : String(error)
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  if (cleaned.length === 0) return '未知错误'
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned
}

/** 文件系统错误的简短说明：只用错误码，避免把宿主绝对路径带给渲染进程。 */
function safeFsError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code
  return '未知错误'
}

function buildPluginEnv(): NodeJS.ProcessEnv {
  const allowed = new Set(PLUGIN_ENV_ALLOWLIST.map((name) => name.toLowerCase()))
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (!allowed.has(key.toLowerCase())) continue
    env[key] = value
  }
  env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

function defaultSpawn(command: string, args: string[], options: SpawnOptions): ChildProcessWithoutNullStreams {
  return spawn(command, args, { ...options, stdio: 'pipe' }) as ChildProcessWithoutNullStreams
}

function cloneInfo(info: PluginInfo): PluginInfo {
  return { ...info, commands: info.commands.map((command) => ({ ...command })) }
}

function comparePluginInfo(a: PluginInfo, b: PluginInfo): number {
  const byName = a.name.localeCompare(b.name, 'zh-CN')
  if (byName !== 0) return byName
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export class PluginManager {
  /** 插件根目录：`<dataDir>/plugins`（绝对路径）。 */
  readonly pluginDir: string
  private readonly library: PluginLibrary
  private readonly examplesDir: string | undefined
  private readonly nodePath: string
  private readonly spawnPlugin: PluginSpawn
  private readonly timeoutMs: number
  private readonly stdoutLimitBytes: number
  private loaded = new Map<string, LoadedPlugin>()
  private warnings: string[] = []
  private scanError: string | undefined

  constructor(options: PluginManagerOptions) {
    if (!options || typeof options.dataDir !== 'string' || options.dataDir.trim() === '') {
      throw new Error('PluginManager 需要 dataDir')
    }
    if (!options.library || typeof options.library.get !== 'function' || typeof options.library.save !== 'function') {
      throw new Error('PluginManager 需要 library.get / library.save')
    }
    this.pluginDir = join(resolve(options.dataDir), 'plugins')
    this.library = options.library
    this.examplesDir = options.examplesDir
    this.nodePath = options.nodePath ?? process.execPath
    this.spawnPlugin = options.spawn ?? defaultSpawn
    this.timeoutMs = options.timeoutMs ?? PLUGIN_TIMEOUT_MS
    this.stdoutLimitBytes = options.stdoutLimitBytes ?? PLUGIN_STDOUT_MAX_BYTES
  }

  /**
   * 扫描插件目录并返回当前可用插件。只读取 plugin.json 与文件元信息，不执行
   * 插件代码；无效插件目录进入 warnings，不影响其他插件。README 说过 list 会
   * 重新读取清单，所以运行前总是以最近一次 list/refresh 的结果为准。
   */
  async list(): Promise<PluginListResult> {
    this.refresh()
    const plugins = [...this.loaded.values()].map((item) => cloneInfo(item.info)).sort(comparePluginInfo)
    const result: PluginListResult = {
      ok: this.scanError === undefined,
      pluginDir: this.pluginDir,
      plugins,
      warnings: [...this.warnings]
    }
    if (this.scanError !== undefined) result.error = this.scanError
    return result
  }

  /**
   * 运行一个插件命令。pluginId / commandId 必须命中最近一次扫描得到的清单；
   * noteId 可选，传入时会读取笔记并把简化上下文放进请求。
   */
  async run(pluginId: string, commandId: string, noteId?: string): Promise<PluginRunResult> {
    const base = {
      pluginId: typeof pluginId === 'string' ? pluginId : '',
      commandId: typeof commandId === 'string' ? commandId : ''
    }
    if (typeof pluginId !== 'string' || !PLUGIN_ID_PATTERN.test(pluginId)) {
      return { ...base, ok: false, error: '插件 id 无效' }
    }
    if (typeof commandId !== 'string' || !PLUGIN_COMMAND_ID_PATTERN.test(commandId)) {
      return { ...base, ok: false, error: '命令 id 无效' }
    }
    if (!this.loaded.has(pluginId)) this.refresh()
    const plugin = this.loaded.get(pluginId)
    if (!plugin) return { ...base, ok: false, error: '插件不存在或未通过校验' }
    const command = plugin.manifest.commands.find((item) => item.id === commandId)
    if (!command) return { ...base, ok: false, error: '插件未提供该命令' }

    let noteContext: PluginNoteContext | undefined
    if (noteId !== undefined) {
      if (typeof noteId !== 'string' || noteId.trim() === '') {
        return { ...base, ok: false, error: '笔记 id 无效' }
      }
      try {
        noteContext = await this.loadNoteContext(noteId)
      } catch (error) {
        return { ...base, ok: false, error: `无法读取笔记：${safeMessage(error)}` }
      }
    } else if (command.needsNote) {
      return { ...base, ok: false, error: '该命令需要笔记上下文，请先打开一篇笔记' }
    }

    const request = {
      apiVersion: PLUGIN_API_VERSION,
      action: 'command',
      commandId,
      context: noteContext ? { note: noteContext } : {}
    }
    const outcome = await this.spawnPluginProcess(
      plugin.entryPath,
      plugin.dir,
      `${JSON.stringify(request)}\n`
    )
    if (!outcome.ok) return { ...base, ok: false, error: outcome.error }

    const stdout = outcome.stdout.trim()
    if (stdout.length === 0) return { ...base, ok: false, error: '插件没有返回任何内容' }
    let rawResponse: unknown
    try {
      rawResponse = JSON.parse(stdout)
    } catch {
      return { ...base, ok: false, error: '插件输出不是有效的 JSON（必须只输出一个 JSON 对象）' }
    }
    if (rawResponse === null || typeof rawResponse !== 'object' || Array.isArray(rawResponse)) {
      return { ...base, ok: false, error: '插件输出必须是单个 JSON 对象' }
    }
    let response: PluginCommandResponse
    try {
      response = parsePluginResponse(rawResponse)
    } catch (error) {
      return { ...base, ok: false, error: safeMessage(error) }
    }

    const result: PluginRunResult = { ...base, ok: response.ok }
    if (response.message !== undefined) result.message = response.message
    if (response.output !== undefined) result.output = response.output
    if (!response.ok) {
      result.error = response.error ?? '插件命令执行失败'
      return result
    }
    if (response.clipboard !== undefined) result.clipboard = response.clipboard

    if (response.newNote !== undefined) {
      let pkg: NotePackageData
      try {
        pkg = createPluginNotePackage(response.newNote)
      } catch (error) {
        result.ok = false
        result.error = `构造新笔记失败：${safeMessage(error)}`
        delete result.clipboard
        return result
      }
      let saved: { ok: boolean; pkg?: NotePackageData; error?: string }
      try {
        saved = await this.library.save(pkg)
      } catch (error) {
        saved = { ok: false, error: safeMessage(error) }
      }
      if (!saved || !saved.ok) {
        result.ok = false
        result.error = `创建笔记失败：${saved?.error ?? '未知错误'}`
        delete result.clipboard
        return result
      }
      result.createdNoteId = saved.pkg?.manifest.noteId ?? pkg.manifest.noteId
    } else if (response.appendText !== undefined) {
      if (noteId === undefined) {
        result.ok = false
        result.error = '命令请求追加内容，但调用时没有提供 noteId'
        delete result.clipboard
        return result
      }
      const appended = await this.appendParagraph(noteId, response.appendText)
      if (!appended.ok) {
        result.ok = false
        result.error = appended.error
        delete result.clipboard
        return result
      }
      result.appended = true
    }
    return result
  }

  /**
   * 可选：示例目录存在时，把其中的 word-count 插件复制到 `<pluginDir>/word-count`。
   * 目标已存在时不覆盖、不报错（installed: false）。
   */
  async installExample(): Promise<PluginInstallResult> {
    if (!this.examplesDir) {
      return { ok: false, installed: false, pluginDir: this.pluginDir, error: '未配置示例插件目录' }
    }
    const sourceDir = resolve(this.examplesDir, 'word-count')
    let source: LoadedPlugin
    try {
      source = this.loadPlugin(sourceDir, 'word-count')
    } catch (error) {
      return {
        ok: false,
        installed: false,
        pluginDir: this.pluginDir,
        error: `示例插件不可用：${safeMessage(error)}`
      }
    }
    try {
      mkdirSync(this.pluginDir, { recursive: true })
    } catch (error) {
      return {
        ok: false,
        installed: false,
        pluginDir: this.pluginDir,
        error: `无法创建插件目录（${safeFsError(error)}）`
      }
    }
    const targetDir = join(this.pluginDir, 'word-count')
    let targetExists = true
    try {
      lstatSync(targetDir)
    } catch {
      targetExists = false
    }
    if (targetExists) {
      this.refresh()
      return { ok: true, installed: false, pluginDir: this.pluginDir, pluginId: source.manifest.id }
    }
    try {
      cpSync(sourceDir, targetDir, {
        recursive: true,
        force: false,
        errorOnExist: true,
        filter: (src) => {
          try {
            return !lstatSync(src).isSymbolicLink()
          } catch {
            return false
          }
        }
      })
    } catch (error) {
      try {
        rmSync(targetDir, { recursive: true, force: true })
      } catch {
        // 清理失败不影响错误上报。
      }
      return {
        ok: false,
        installed: false,
        pluginDir: this.pluginDir,
        error: `安装示例插件失败（${safeFsError(error)}）`
      }
    }
    this.refresh()
    return { ok: true, installed: true, pluginDir: this.pluginDir, pluginId: source.manifest.id }
  }

  // -------------------------------------------------------------------------
  // 内部实现
  // -------------------------------------------------------------------------

  private refresh(): void {
    const loaded = new Map<string, LoadedPlugin>()
    const warnings: string[] = []
    let scanError: string | undefined
    let entries: Dirent[] = []
    try {
      mkdirSync(this.pluginDir, { recursive: true })
      entries = readdirSync(this.pluginDir, { withFileTypes: true })
    } catch (error) {
      scanError = `无法读取插件目录（${safeFsError(error)}）`
    }
    const directories = entries
      .filter((entry) => {
        if (entry.isSymbolicLink()) {
          warnings.push(`插件目录 "${entry.name}" 已忽略：不能是符号链接`)
          return false
        }
        return entry.isDirectory()
      })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of directories) {
      const dir = join(this.pluginDir, entry.name)
      try {
        const plugin = this.loadPlugin(dir, entry.name)
        const existing = loaded.get(plugin.manifest.id)
        if (existing) {
          warnings.push(
            `插件目录 "${entry.name}" 已忽略：插件 id "${plugin.manifest.id}" 与目录 "${existing.dirName}" 重复`
          )
          continue
        }
        loaded.set(plugin.manifest.id, plugin)
      } catch (error) {
        warnings.push(`插件 "${entry.name}" 已忽略：${safeMessage(error)}`)
      }
    }
    this.loaded = loaded
    this.warnings = warnings
    this.scanError = scanError
  }

  private loadPlugin(dir: string, dirName: string): LoadedPlugin {
    const dirStat = lstatSync(dir)
    if (dirStat.isSymbolicLink()) throw new Error('插件目录不能是符号链接')
    if (!dirStat.isDirectory()) throw new Error('不是插件目录')
    const realDir = realpathSync(dir)
    const manifestPath = join(realDir, 'plugin.json')
    let manifestStat
    try {
      manifestStat = lstatSync(manifestPath)
    } catch {
      throw new Error('缺少 plugin.json')
    }
    if (manifestStat.isSymbolicLink()) throw new Error('plugin.json 不能是符号链接')
    if (!manifestStat.isFile()) throw new Error('plugin.json 必须是普通文件')
    if (manifestStat.size > PLUGIN_MANIFEST_MAX_BYTES) {
      throw new Error(`plugin.json 不能超过 ${PLUGIN_MANIFEST_MAX_BYTES / 1024}KB`)
    }
    const bytes = readFileSync(manifestPath)
    if (bytes.length > PLUGIN_MANIFEST_MAX_BYTES) {
      throw new Error(`plugin.json 不能超过 ${PLUGIN_MANIFEST_MAX_BYTES / 1024}KB`)
    }
    let raw: unknown
    try {
      raw = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
    } catch {
      throw new Error('plugin.json 不是有效的 JSON')
    }
    const manifest = parsePluginManifest(raw, realDir)
    const entryPath = join(realDir, ...manifest.entry.split('/'))
    const info: PluginInfo = {
      ...manifest,
      commands: manifest.commands.map((command) => ({ ...command })),
      dir: realDir
    }
    return { manifest, dirName, dir: realDir, entryPath, info }
  }

  private async loadNoteContext(noteId: string): Promise<PluginNoteContext> {
    const current = await this.library.get(noteId)
    const pkg = current?.pkg
    if (!pkg || !pkg.manifest) throw new Error('笔记不存在')
    const blocks = pkg.blocks.map((block) => ({
      id: block.id,
      type: block.type,
      text: blockText(block)
    }))
    const text = blocks
      .map((block) => block.text)
      .filter((value) => value.length > 0)
      .join('\n\n')
    return {
      id: pkg.manifest.noteId,
      title: pkg.manifest.title,
      summary: pkg.manifest.summary ?? '',
      metadata: pkg.manifest.metadata,
      text,
      blocks
    }
  }

  /** 重新读取当前笔记，在末尾追加一个 user_edit 段落块并保存。 */
  private async appendParagraph(
    noteId: string,
    appendText: string
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    let currentPkg: NotePackageData
    try {
      const current = await this.library.get(noteId)
      currentPkg = current?.pkg
      if (!currentPkg || !currentPkg.manifest) return { ok: false, error: '追加内容失败：笔记不存在' }
    } catch (error) {
      return { ok: false, error: `追加内容失败：${safeMessage(error)}` }
    }
    if (currentPkg.manifest.noteId !== noteId) {
      return { ok: false, error: '追加内容失败：读取到的笔记与请求的笔记不一致' }
    }
    if (currentPkg.manifest.metadata?.locked) {
      return { ok: false, error: '追加内容失败：笔记已锁定，请先解锁' }
    }
    const block: Block = {
      id: newBlockId(),
      type: 'paragraph',
      version: 1,
      data: { text: appendText.trim() },
      sourceRefs: [],
      origin: 'user_edit'
    }
    const next: NotePackageData = {
      ...currentPkg,
      blocks: [...currentPkg.blocks, block]
    }
    let saved: { ok: boolean; pkg?: NotePackageData; error?: string }
    try {
      saved = await this.library.save(next)
    } catch (error) {
      return { ok: false, error: `追加内容失败：${safeMessage(error)}` }
    }
    if (!saved || !saved.ok) {
      return { ok: false, error: `追加内容失败：${saved?.error ?? '保存笔记失败'}` }
    }
    return { ok: true }
  }

  /**
   * 启动子进程并收集 stdout。stdin 写入单个 JSON 请求行后立即关闭；stdout 超过上限
   * 或超时会终止子进程并报错。错误信息不包含插件 stderr 内容。
   */
  private spawnPluginProcess(
    entryPath: string,
    cwd: string,
    requestLine: string
  ): Promise<PluginProcessOutcome> {
    return new Promise((resolvePromise) => {
      let child: ChildProcessWithoutNullStreams
      try {
        child = this.spawnPlugin(this.nodePath, [entryPath], {
          cwd,
          env: buildPluginEnv(),
          stdio: 'pipe',
          windowsHide: true,
          shell: false
        })
      } catch (error) {
        resolvePromise({ ok: false, error: `无法启动插件进程：${safeMessage(error)}` })
        return
      }
      let settled = false
      let stdoutBytes = 0
      const chunks: Buffer[] = []
      let timer: ReturnType<typeof setTimeout> | undefined
      const killChild = (): void => {
        try {
          child.kill()
        } catch {
          // 进程可能已经退出。
        }
      }
      const finish = (outcome: PluginProcessOutcome): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        resolvePromise(outcome)
      }
      child.stdout.on('data', (chunk: Buffer | string) => {
        if (settled) return
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        stdoutBytes += buffer.length
        if (stdoutBytes > this.stdoutLimitBytes) {
          killChild()
          finish({
            ok: false,
            error: `插件输出超过 ${Math.max(1, Math.round(this.stdoutLimitBytes / 1024))}KB 上限`
          })
          return
        }
        chunks.push(buffer)
      })
      child.stderr.on('data', () => {
        // 丢弃 stderr：不进入界面错误信息，避免噪声与潜在敏感内容外泄。
      })
      child.on('error', (error) => {
        finish({ ok: false, error: `无法运行插件：${safeMessage(error)}` })
      })
      child.on('close', (code, signal) => {
        if (settled) return
        if (code === 0) {
          finish({ ok: true, stdout: Buffer.concat(chunks).toString('utf8') })
        } else {
          const suffix = signal ? `，信号 ${signal}` : ''
          finish({ ok: false, error: `插件进程异常退出（退出码 ${code ?? '无'}${suffix}）` })
        }
      })
      child.stdin.on('error', () => {
        // 插件可能未读 stdin 就退出；具体原因由 close/error 统一上报。
      })
      try {
        child.stdin.end(requestLine, 'utf8')
      } catch {
        killChild()
        finish({ ok: false, error: '无法向插件进程写入请求' })
        return
      }
      const limitText =
        this.timeoutMs >= 1000
          ? `${Math.round(this.timeoutMs / 100) / 10} 秒`
          : `${this.timeoutMs} 毫秒`
      timer = setTimeout(() => {
        killChild()
        finish({ ok: false, error: `插件执行超时（${limitText}）` })
      }, this.timeoutMs)
    })
  }
}
