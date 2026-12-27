import { BrowserWindow, app, clipboard, dialog, ipcMain, shell } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import type { LibraryService } from './library'
import type { SettingsStore } from './settings'
import { DeepSeekProvider } from '../core/ai/deepseek'
import { MockProvider } from '../core/ai/mock'
import type { ImportOptions, ImportSiteOptions, QuizGenerateOptions, SaveSettingsInput, SiteAccountInput, SkillInfo } from '../shared/api'
import { SKILLS } from '../core/ai/skill-catalog'
import { isTrustedRendererUrl } from './security'
import type { PluginManager } from './plugins'
import type { WorkBuddyAuth } from './workbuddy'
import { PLUGIN_COMMAND_ID_PATTERN, PLUGIN_ID_PATTERN } from '../core/plugins'
import { normalizeQuizAttemptQuery } from '../core/learning-history'
import { normalizeExportTemplate, type ExportTemplate } from '../core/export/template'

function skillList(settings: SettingsStore): SkillInfo[] {
  const overrides = settings.getSkillOverrides()
  return SKILLS.map((skill) => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    version: skill.version,
    prompt: skill.prompt,
    override: overrides[skill.id] ?? ''
  }))
}

function fail(error: unknown): { ok: false; error: string } {
  const message = error instanceof Error ? error.message : String(error)
  return { ok: false, error: message }
}

const NOTE_ID_PATTERN = /^nt_[0-9a-f-]{36}$/i

function requireNoteId(value: unknown): string {
  if (typeof value !== 'string' || !NOTE_ID_PATTERN.test(value)) {
    throw new Error('无效的笔记标识')
  }
  return value
}

function requireNoteIds(value: unknown, max = 20): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    throw new Error('无效的笔记列表')
  }
  return value.map(requireNoteId)
}

function requireRevision(value: unknown): number {
  const revision = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(revision) || revision < 1 || revision > 100000) {
    throw new Error('无效的版本号')
  }
  return revision
}

function siteAccountInput(value: unknown): SiteAccountInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('无效的站点账号数据')
  }
  const record = value as Record<string, unknown>
  const input: SiteAccountInput = {}
  const readString = (key: 'id' | 'name' | 'host' | 'cookie' | 'userAgent', label: string): string | undefined => {
    const raw = record[key]
    if (raw === undefined) return undefined
    if (typeof raw !== 'string') throw new Error(`无效的${label}`)
    return raw
  }
  const id = readString('id', '站点账号标识')
  const name = readString('name', '站点账号名称')
  const host = readString('host', '站点域名')
  const cookie = readString('cookie', ' Cookie')
  const userAgent = readString('userAgent', ' User-Agent')
  if (id !== undefined) input.id = id
  if (name !== undefined) input.name = name
  if (host !== undefined) input.host = host
  if (cookie !== undefined) input.cookie = cookie
  if (userAgent !== undefined) input.userAgent = userAgent
  if (record.headers !== undefined) {
    if (!record.headers || typeof record.headers !== 'object' || Array.isArray(record.headers)) {
      throw new Error('无效的请求头')
    }
    input.headers = record.headers as Record<string, string>
  }
  return input
}

function safeNotePackage(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无效的笔记包')
  const pkg = value as Record<string, unknown>
  const manifest = pkg.manifest as Record<string, unknown> | undefined
  if (!manifest || typeof manifest !== 'object') throw new Error('笔记包缺少 manifest')
  requireNoteId(manifest.noteId)
  if (typeof manifest.title !== 'string' || manifest.title.length > 2000) throw new Error('无效的笔记标题')
  if (!Array.isArray(pkg.blocks) || pkg.blocks.length > 50000) throw new Error('笔记块数量无效')
  if (!Array.isArray(pkg.sources) || pkg.sources.length > 5000) throw new Error('来源数量无效')
  if (!Array.isArray(pkg.relations) || pkg.relations.length > 20000) throw new Error('关系数量无效')
  if (!pkg.assets || typeof pkg.assets !== 'object' || Array.isArray(pkg.assets)) throw new Error('资产表无效')
  if (!pkg.snapshots || typeof pkg.snapshots !== 'object' || Array.isArray(pkg.snapshots)) throw new Error('快照表无效')
  return pkg
}

function handle(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: any[]) => any
): void {
  ipcMain.handle(channel, async (event, ...args) => {
    // Only our own top-level renderer document may call the privileged bridge.
    if (
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      !isTrustedRendererUrl(event.senderFrame.url)
    ) {
      throw new Error('拒绝来自未授权页面的请求')
    }
    return listener(event, ...args)
  })
}

export function registerIpc(
  settings: SettingsStore,
  library: LibraryService,
  onReviewSettingsChanged?: () => void,
  plugins?: PluginManager,
  workbuddy?: WorkBuddyAuth
): void {
  handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron
  }))
  handle('app:openDataDir', async () => {
    await shell.openPath(settings.dataDir)
  })
  handle('app:openLibraryDir', async () => {
    await shell.openPath(settings.libraryDir)
  })

  handle('settings:get', () => settings.getPublic())
  handle('settings:save', (_event, input: SaveSettingsInput) => settings.save(input))
  handle('settings:saveKey', (_event, apiKey: string) => settings.saveKey(apiKey))
  handle('settings:clearKey', () => settings.clearKey())
  handle('settings:test', async (_event, input?: SaveSettingsInput) => {
    const current = settings.getPublic()
    const kind = input?.provider ?? current.provider
    if (kind === 'mock') {
      return { ok: true, message: '演示模式可用（不调用网络模型）', provider: kind, model: 'mock' }
    }
    const apiKey = settings.getApiKey()
    const baseUrl = input?.baseUrl?.trim() || current.baseUrl
    const model = input?.model?.trim() || current.model
    if (!apiKey) {
      return { ok: false, message: '尚未保存 API Key', provider: kind, model }
    }
    try {
      const provider = new DeepSeekProvider({
        apiKey,
        baseUrl,
        model,
        ...(kind === 'openai'
          ? { reasoningEffort: input?.reasoningEffort ?? current.reasoningEffort }
          : {})
      })
      await provider.chat({
        model,
        messages: [
          { role: 'system', content: 'You are a connectivity probe. Reply with OK only.' },
          { role: 'user', content: 'Reply with OK' }
        ],
        // Reasoning-capable relays may spend this budget on hidden analysis
        // before emitting a single content token; 16 tokens yields an empty
        // message and looks like an incompatible API.
        maxTokens: 1024
      })
      return { ok: true, message: '连接成功，模型已返回响应', provider: kind, model }
    } catch (error) {
      // ProviderError messages are intentionally safe; they never contain the key.
      const message = error instanceof Error ? error.message : String(error)
      const hint =
        kind === 'openai' && /^https:\/\//i.test(baseUrl) && /fetch failed|network|ssl|tls|protocol|socket/i.test(message)
          ? ' 若该地址是仅支持 HTTP 的自建中转，请将 Base URL 改为 http:// 后重试（会明文传输 API Key）。'
          : ''
      return { ok: false, message: `${message}${hint}`, provider: kind, model }
    }
  })

  handle('settings:saveUsageSettings', (_event, input) => settings.saveUsageSettings(input))
  handle('settings:usage', () => ({
    ...library.usageReport(),
    dailyBudgetUsd: settings.getDailyBudgetUsd()
  }))
  handle('settings:clearUsage', () => {
    library.clearUsage()
    return {
      ...library.usageReport(),
      dailyBudgetUsd: settings.getDailyBudgetUsd()
    }
  })
  handle('settings:skills', () => skillList(settings))
  handle('settings:saveSkillOverride', (_event, id: string, override: string) => {
    settings.saveSkillOverride(id, override)
    return skillList(settings)
  })
  handle('settings:resetSkillOverride', (_event, id: string) => {
    settings.saveSkillOverride(id, '')
    return skillList(settings)
  })

  handle('notes:list', async () => {
    return library.search({ limit: 100, sort: 'updated' })
  })
  handle('notes:search', async (_event, options) => {
    const safe = { ...options, limit: Math.min(Math.max(1, Number(options?.limit) || 50), 100) }
    return library.search(safe)
  })
  handle('notes:smartSearch', async (_event, options) => {
    const safe = {
      ...options,
      query: String(options?.query ?? '').slice(0, 300),
      limit: Math.min(Math.max(1, Number(options?.limit) || 50), 100)
    }
    return library.smartSearch(safe)
  })
  handle('notes:graph', async () => {
    return library.graph()
  })
  handle('notes:get', async (_event, noteId: string) => {
    return library.get(requireNoteId(noteId))
  })
  handle('notes:save', async (_event, pkg) => {
    return library.save(safeNotePackage(pkg))
  })
  handle('notes:versions', async (_event, noteId: string) => {
    return library.versions(requireNoteId(noteId))
  })
  handle('notes:restoreVersion', async (_event, noteId: string, revision: number) => {
    return library.restoreVersion(requireNoteId(noteId), requireRevision(revision))
  })
  handle('notes:delete', async (_event, noteId: string) => {
    return library.delete(requireNoteId(noteId))
  })
  handle('notes:importFiles', async (event, importOptions?: ImportOptions) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    const dialogOptions = {
      title: '导入资料到知匣',
      properties: ['openFile', 'multiSelections'] as const,
      filters: [
        {
          name: '资料',
          extensions: ['pdf', 'docx', 'txt', 'md', 'html', 'htm', 'png', 'jpg', 'jpeg', 'webp', 'wav', 'ogg', 'oga', 'opus', 'mp4', 'webm', 'not']
        },
        { name: '全部文件', extensions: ['*'] }
      ]
    }
    const opened = owner
      ? await dialog.showOpenDialog(owner, { ...dialogOptions, properties: [...dialogOptions.properties] })
      : await dialog.showOpenDialog({ ...dialogOptions, properties: [...dialogOptions.properties] })
    if (opened.canceled || opened.filePaths.length === 0) return []
    return library.importPaths(opened.filePaths, importOptions)
  })
  handle('notes:importUrl', async (_event, url: string, importOptions?: ImportOptions) => {
    return library.importUrl(url, importOptions)
  })
  handle('notes:importSite', async (_event, url: string, options?: ImportSiteOptions) => {
    return library.importSite(url, options)
  })
  handle('notes:exportDocx', async (event, noteId: string, blockIds?: string[], template?: ExportTemplate) => {
    try {
      return await library.exportDocx(
        requireNoteId(noteId),
        Array.isArray(blockIds) ? blockIds : undefined,
        normalizeExportTemplate(template),
        BrowserWindow.fromWebContents(event.sender)
      )
    } catch (error) {
      return fail(error)
    }
  })
  handle('notes:exportPdf', async (event, noteId: string, blockIds?: string[], template?: ExportTemplate) => {
    try {
      return await library.exportPdf(
        requireNoteId(noteId),
        Array.isArray(blockIds) ? blockIds : undefined,
        normalizeExportTemplate(template),
        BrowserWindow.fromWebContents(event.sender)
      )
    } catch (error) {
      return fail(error)
    }
  })
  handle('notes:exportNot', async (event, noteId: string, blockIds?: string[]) => {
    try {
      return await library.exportNot(
        requireNoteId(noteId),
        Array.isArray(blockIds) ? blockIds : undefined,
        BrowserWindow.fromWebContents(event.sender)
      )
    } catch (error) {
      return fail(error)
    }
  })
  handle('notes:rebuildIndex', async () => {
    return library.rebuildIndex()
  })
  handle('notes:similar', async (_event, noteId: string, limit?: number) => {
    return library.similar(requireNoteId(noteId), limit)
  })
  handle('notes:verify', async (_event, noteId: string) => {
    try {
      return { ok: true, result: await library.verify(requireNoteId(noteId)) }
    } catch (error) {
      return fail(error)
    }
  })
  handle('notes:organize', async (_event, noteId: string) => {
    try {
      const result = await library.organizeNote(requireNoteId(noteId))
      return {
        ok: true,
        pkg: result.pkg,
        warnings: result.warnings,
        corrections: result.corrections
      }
    } catch (error) {
      return fail(error)
    }
  })
  handle('notes:generate-diagram', async (_event, noteId: string, blockIds?: string[], instruction?: string) => {
    // LibraryService is kept as recovered JS-style TS with @ts-nocheck; its
    // default parameter infers never[] here, so keep the IPC boundary typed.
    return library.generateDiagram(requireNoteId(noteId), blockIds as never, instruction)
  })
  handle('notes:split', async (_event, noteId: string, indexes?: number[]) => {
    return library.splitNote(requireNoteId(noteId), indexes)
  })
  handle('notes:merge', async (_event, noteIds: string[], title?: string) => {
    return library.mergeNotes(requireNoteIds(noteIds, 10), title)
  })
  handle('quiz:generate', async (_event, noteIds: string | string[], count?: number, difficulty?: number, options?: QuizGenerateOptions) => {
    try {
      const ids = Array.isArray(noteIds) ? requireNoteIds(noteIds) : requireNoteId(noteIds)
      const result = await library.generateQuiz(ids, count, difficulty, options)
      return { ok: true, quiz: result.quiz, warnings: result.warnings }
    } catch (error) {
      return fail(error)
    }
  })
  handle('quiz:grade', async (_event, quiz, answers) => {
    return library.gradeQuiz(quiz, answers)
  })
  handle('quiz:gradeSubjective', async (_event, quiz, answers) => {
    try {
      return { ok: true, result: await library.gradeSubjective(quiz, answers) }
    } catch (error) {
      return fail(error)
    }
  })
  handle('quiz:saveMistakes', async (_event, quiz, answers) => {
    try {
      return await library.saveMistakeNote(quiz, answers)
    } catch (error) {
      return fail(error)
    }
  })
  handle('quiz:exportHtml', async (event, quiz) => {
    try {
      return await library.exportQuizHtml(quiz, BrowserWindow.fromWebContents(event.sender))
    } catch (error) {
      return fail(error)
    }
  })
  handle('learning:listQuizAttempts', async (_event, query?: unknown) => {
    return library.listQuizAttempts(normalizeQuizAttemptQuery(query))
  })
  handle('learning:listVerifyReports', async () => {
    return library.listVerifyReports()
  })
  handle('learning:latestVerifyReport', async (_event, noteId: unknown) => {
    return library.latestVerifyReport(requireNoteId(noteId))
  })
  handle('review:plan', async (_event, limit?: number) => {
    const safe = Math.min(Math.max(1, Number(limit) || 20), 200)
    return library.reviewPlan(safe)
  })
  handle('review:settings', () => settings.getReviewSettings())
  handle('review:saveSettings', (_event, input: unknown) => {
    const saved = settings.saveReviewSettings(input)
    onReviewSettingsChanged?.()
    return saved
  })
  handle('review:grade', async (_event, noteId: string, grade: string) => {
    const allowed = ['again', 'hard', 'good', 'easy']
    if (!allowed.includes(grade)) throw new Error('无效的复习评分')
    try {
      return await library.reviewGrade(requireNoteId(noteId), grade as 'again' | 'hard' | 'good' | 'easy')
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error))
    }
  })

  handle('siteAccounts:list', async () => library.listSiteAccounts())
  handle('siteAccounts:storage', async () => library.siteAccountStorage())
  handle('siteAccounts:upsert', async (_event, input: unknown) => {
    try {
      const result = library.upsertSiteAccount(siteAccountInput(input))
      return { ok: true, ...result }
    } catch (error) {
      return fail(error)
    }
  })
  handle('siteAccounts:delete', async (_event, id: unknown) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('无效的站点账号标识')
    return library.deleteSiteAccount(id)
  })

  if (plugins) {
    handle('plugins:list', async () => {
      const result = await plugins.list()
      return {
        ok: result.ok,
        plugins: result.plugins.map((plugin) => {
          const { dir: _dir, entry: _entry, ...publicInfo } = plugin
          void _dir
          void _entry
          return publicInfo
        }),
        warnings: result.warnings,
        error: result.error
      }
    })
    handle('plugins:run', async (_event, pluginId: string, commandId: string, noteId?: string) => {
      if (typeof pluginId !== 'string' || !PLUGIN_ID_PATTERN.test(pluginId)) throw new Error('无效的插件标识')
      if (typeof commandId !== 'string' || !PLUGIN_COMMAND_ID_PATTERN.test(commandId)) throw new Error('无效的插件命令')
      const result = await plugins.run(pluginId, commandId, noteId ? requireNoteId(noteId) : undefined)
      if (result.ok && result.clipboard) {
        try {
          clipboard.writeText(result.clipboard)
        } catch {
          // The renderer still receives the output and can copy it manually.
        }
      }
      return result
    })
    handle('plugins:installExample', async () => plugins.installExample())
    handle('plugins:openDir', async () => {
      const error = await shell.openPath(plugins.pluginDir)
      return error ? { ok: false, error } : { ok: true }
    })
  }

  if (workbuddy) {
    handle('workbuddy:status', async () => workbuddy.getStatus())
    handle('workbuddy:saveConfig', async (_event, input) => workbuddy.saveConfig(input))
    handle('workbuddy:login', async () => workbuddy.login())
    handle('workbuddy:refresh', async () => workbuddy.refresh())
    handle('workbuddy:logout', async () => workbuddy.logout())
  }

  // A tiny extra capability used by the M0 report and future CLI integrations.
  handle('ai:probe', async () => {
    const provider = settings.get().provider === 'mock'
      ? new MockProvider()
      : new DeepSeekProvider({
          apiKey: settings.getApiKey() ?? '',
          baseUrl: settings.get().baseUrl,
          model: settings.get().model
        })
    const response = await provider.chat({
      model: settings.get().provider === 'mock' ? 'mock' : settings.get().model,
      messages: [{ role: 'user', content: '只回复 OK' }],
      maxTokens: 16
    })
    return response.content
  })
}
