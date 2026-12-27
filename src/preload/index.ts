import { contextBridge, ipcRenderer } from 'electron'
import type {
  ImportOptions,
  ImportSiteOptions,
  QuizGenerateOptions,
  SaveSettingsInput,
  SiteAccountInput,
  WorkBuddyConfigInput,
  ZhixiaApi,
  ExportTemplate
} from '../shared/api'

const api: ZhixiaApi = {
  app: {
    info: () => ipcRenderer.invoke('app:info'),
    openDataDir: () => ipcRenderer.invoke('app:openDataDir'),
    openLibraryDir: () => ipcRenderer.invoke('app:openLibraryDir'),
    onNavigate: (listener) => {
      const handler = (_event: unknown, target: unknown) => {
        if (target === 'review') listener('review')
      }
      ipcRenderer.on('app:navigate', handler)
      return () => ipcRenderer.removeListener('app:navigate', handler)
    }
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    save: (input: SaveSettingsInput) => ipcRenderer.invoke('settings:save', input),
    saveKey: (apiKey: string) => ipcRenderer.invoke('settings:saveKey', apiKey),
    clearKey: () => ipcRenderer.invoke('settings:clearKey'),
    test: (input?: SaveSettingsInput) => ipcRenderer.invoke('settings:test', input),
    saveUsageSettings: (input) => ipcRenderer.invoke('settings:saveUsageSettings', input),
    usage: () => ipcRenderer.invoke('settings:usage'),
    clearUsage: () => ipcRenderer.invoke('settings:clearUsage'),
    skills: () => ipcRenderer.invoke('settings:skills'),
    saveSkillOverride: (id: string, override: string) =>
      ipcRenderer.invoke('settings:saveSkillOverride', id, override),
    resetSkillOverride: (id: string) => ipcRenderer.invoke('settings:resetSkillOverride', id)
  },
  notes: {
    list: () => ipcRenderer.invoke('notes:list'),
    search: (options) => ipcRenderer.invoke('notes:search', options),
    smartSearch: (options) => ipcRenderer.invoke('notes:smartSearch', options),
    graph: () => ipcRenderer.invoke('notes:graph'),
    similar: (noteId: string, limit?: number) => ipcRenderer.invoke('notes:similar', noteId, limit),
    get: (noteId: string) => ipcRenderer.invoke('notes:get', noteId),
    save: (pkg) => ipcRenderer.invoke('notes:save', pkg),
    versions: (noteId: string) => ipcRenderer.invoke('notes:versions', noteId),
    restoreVersion: (noteId: string, revision: number) =>
      ipcRenderer.invoke('notes:restoreVersion', noteId, revision),
    delete: (noteId: string) => ipcRenderer.invoke('notes:delete', noteId),
    importFiles: (options?: ImportOptions) => ipcRenderer.invoke('notes:importFiles', options),
    importUrl: (url: string, options?: ImportOptions) => ipcRenderer.invoke('notes:importUrl', url, options),
    importSite: (url: string, options?: ImportSiteOptions) =>
      ipcRenderer.invoke('notes:importSite', url, options),
    split: (noteId: string, indexes?: number[]) =>
      ipcRenderer.invoke('notes:split', noteId, indexes),
    merge: (noteIds: string[], title?: string) =>
      ipcRenderer.invoke('notes:merge', noteIds, title),
    exportDocx: (noteId: string, blockIds?: string[], template?: ExportTemplate) =>
      ipcRenderer.invoke('notes:exportDocx', noteId, blockIds, template),
    exportPdf: (noteId: string, blockIds?: string[], template?: ExportTemplate) =>
      ipcRenderer.invoke('notes:exportPdf', noteId, blockIds, template),
    exportNot: (noteId: string, blockIds?: string[]) =>
      ipcRenderer.invoke('notes:exportNot', noteId, blockIds),
    rebuildIndex: () => ipcRenderer.invoke('notes:rebuildIndex'),
    verify: (noteId: string) => ipcRenderer.invoke('notes:verify', noteId),
    organize: (noteId: string) => ipcRenderer.invoke('notes:organize', noteId),
    generateDiagram: (noteId: string, blockIds?: string[], instruction?: string) =>
      ipcRenderer.invoke('notes:generate-diagram', noteId, blockIds, instruction)
  },
  quiz: {
    generate: (noteIds: string | string[], count?: number, difficulty?: number, options?: QuizGenerateOptions) =>
      ipcRenderer.invoke('quiz:generate', noteIds, count, difficulty, options),
    grade: (quiz, answers) => ipcRenderer.invoke('quiz:grade', quiz, answers),
    gradeSubjective: (quiz, answers) =>
      ipcRenderer.invoke('quiz:gradeSubjective', quiz, answers),
    saveMistakes: (quiz, answers) =>
      ipcRenderer.invoke('quiz:saveMistakes', quiz, answers),
    exportHtml: (quiz) => ipcRenderer.invoke('quiz:exportHtml', quiz)
  },
  learning: {
    listQuizAttempts: (query) => ipcRenderer.invoke('learning:listQuizAttempts', query),
    listVerifyReports: () => ipcRenderer.invoke('learning:listVerifyReports'),
    latestVerifyReport: (noteId: string) => ipcRenderer.invoke('learning:latestVerifyReport', noteId)
  },
  plugins: {
    list: () => ipcRenderer.invoke('plugins:list'),
    run: (pluginId: string, commandId: string, noteId?: string) =>
      ipcRenderer.invoke('plugins:run', pluginId, commandId, noteId),
    installExample: () => ipcRenderer.invoke('plugins:installExample'),
    openDir: () => ipcRenderer.invoke('plugins:openDir')
  },
  workbuddy: {
    status: () => ipcRenderer.invoke('workbuddy:status'),
    saveConfig: (input: WorkBuddyConfigInput) => ipcRenderer.invoke('workbuddy:saveConfig', input),
    login: () => ipcRenderer.invoke('workbuddy:login'),
    refresh: () => ipcRenderer.invoke('workbuddy:refresh'),
    logout: () => ipcRenderer.invoke('workbuddy:logout')
  },
  siteAccounts: {
    list: () => ipcRenderer.invoke('siteAccounts:list'),
    storage: () => ipcRenderer.invoke('siteAccounts:storage'),
    upsert: (input: SiteAccountInput) => ipcRenderer.invoke('siteAccounts:upsert', input),
    delete: (id: string) => ipcRenderer.invoke('siteAccounts:delete', id)
  },
  review: {
    plan: (limit?: number) => ipcRenderer.invoke('review:plan', limit),
    grade: (noteId: string, grade) => ipcRenderer.invoke('review:grade', noteId, grade),
    settings: () => ipcRenderer.invoke('review:settings'),
    saveSettings: (input) => ipcRenderer.invoke('review:saveSettings', input)
  }
}

contextBridge.exposeInMainWorld('zhixia', api)
