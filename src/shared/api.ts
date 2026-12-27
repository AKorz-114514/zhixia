import type { NotePackageData, NoteSummary, ReviewGrade, ReviewGradeResult, ReviewPlan } from '../core/types'
import type { SearchFilters, SearchOptions, SearchResult } from '../core/search'

/** Local search enhanced by AI query expansion; never replaces local results on failure. */
export interface SmartSearchResponse extends SearchResult {
  ai: boolean
  expansions: string[]
  warning?: string
}
import type { VerificationResult } from '../core/verify'
import type { Quiz, QuizAnswer, QuizGrade, QuizMode, QuizPreset } from '../core/quiz'
import type { SubjectiveGradeResult } from '../core/ai/quiz-subjective'
import type { KnowledgeGraphData } from '../core/graph'
import type { ReviewSettings } from '../core/review-settings'
import type { AiCorrection } from '../core/ai/schema'
import type { UsageEvent, UsageSummary } from '../core/usage'
import type { PluginCommand, PluginManifest } from '../core/plugins'
import type { WorkBuddyProvider } from '../core/workbuddy'
import type { PublicSiteAccount } from '../core/site-auth'
import type { QuizAttemptList, QuizAttemptQuery, VerifyReportRecord } from '../core/learning-history'
import type { ExportTemplate } from '../core/export/template'

export type { ExportTemplate } from '../core/export/template'

export type ProviderKind = 'mock' | 'deepseek' | 'openai'
export type ReasoningEffort = 'auto' | 'low' | 'medium' | 'high'
export type ThemeMode = 'light' | 'dark'

export interface PublicSettings {
  provider: ProviderKind
  baseUrl: string
  model: string
  /** Optional reasoning effort hint for OpenAI-compatible reasoning relays. */
  reasoningEffort: ReasoningEffort
  hasKey: boolean
  libraryDir: string
  dataDir: string
  review: ReviewSettings
  theme: ThemeMode
  /** Daily AI budget in USD; 0 means unlimited. Estimates are shown beside the value. */
  dailyBudgetUsd: number
}

export interface UsageReport {
  summary: UsageSummary
  events: UsageEvent[]
  dailyBudgetUsd: number
}

export interface SkillInfo {
  id: string
  name: string
  description: string
  version: string
  /** Built-in prompt text, available for inspection in the settings UI. */
  prompt: string
  /** User-supplied additional instructions; empty when the built-in default is active. */
  override: string
}

export interface SaveSettingsInput {
  provider: ProviderKind
  baseUrl: string
  model: string
  reasoningEffort?: ReasoningEffort
  theme?: ThemeMode
}

export interface ImportResult {
  ok: boolean
  noteId?: string
  title?: string
  error?: string
  warnings: string[]
  usedAi: boolean
  provider: ProviderKind
  /** True when the source was intentionally skipped because the same content already exists. */
  skipped?: boolean
  duplicateNoteId?: string
}

export interface ExportResult {
  ok: boolean
  path?: string
  error?: string
}

export interface VerifyResponse {
  ok: boolean
  result?: VerificationResult
  error?: string
}

export interface OrganizeResponse {
  ok: boolean
  /** Candidate package. It is not written to disk until the caller explicitly saves it. */
  pkg?: NotePackageData
  warnings?: string[]
  /** Verifiable errors fixed in the candidate; only snippets locateable in the source are kept. */
  corrections?: AiCorrection[]
  error?: string
}

export interface QuizResponse {
  ok: boolean
  quiz?: Quiz
  warnings?: string[]
  error?: string
}

export interface QuizGenerateOptions {
  mode?: QuizMode
  preset?: QuizPreset
}

export interface DiagramResponse {
  ok: boolean
  pkg?: NotePackageData
  blockId?: string
  title?: string
  alt?: string
  caption?: string
  warnings?: string[]
  error?: string
}

export interface SubjectiveQuizGradeResponse {
  ok: boolean
  result?: SubjectiveGradeResult
  error?: string
}

export interface SaveMistakesResponse {
  ok: boolean
  noteId?: string
  title?: string
  wrongCount?: number
  manualCount?: number
  error?: string
}

export interface TestProviderResult {
  ok: boolean
  message: string
  provider: ProviderKind
  model: string
}

export interface SaveKeyResult {
  ok: boolean
  message: string
  hasKey: boolean
}

export interface NoteDetail {
  pkg: NotePackageData
  warnings: string[]
}

export interface NoteVersion {
  revision: number
  title: string
  updatedAt: string
  /** True for the version currently stored in the library. */
  current: boolean
}

export interface SplitNotesResponse {
  ok: boolean
  notes?: Array<{ id: string; title: string; blockCount: number }>
  error?: string
}

export interface MergeNotesResponse {
  ok: boolean
  noteId?: string
  title?: string
  blockCount?: number
  warnings?: string[]
  error?: string
}

export interface SimilarNoteView {
  id: string
  title: string
  summary: string
  score: number
  shared: string[]
  subjects: string[]
  types: string[]
  updatedAt: string
}

export interface SimilarResponse {
  related: SimilarNoteView[]
  mistakes: SimilarNoteView[]
}

export interface AppInfo {
  version: string
  platform: string
  electron: string
}

export interface BeforeImportEvent {
  kind: 'file' | 'url'
  name: string
}

/** User-controlled strategy for one import run. */
export interface ImportOptions {
  /** `local` skips AI organization and keeps source blocks; `ai` forces it; `auto` follows the configured provider. */
  parseMode?: 'local' | 'ai' | 'auto'
  /** Which OCR engine may be used for images, PDF pages, DOCX media. */
  ocrEngine?: 'auto' | 'deepseek' | 'local'
  /** 1-based PDF pages such as `1,3-5`; empty means automatic detection. */
  ocrPages?: string
  /** AI input limit; 0 means no truncation. */
  maxAiChars?: number
}

export interface ImportSiteOptions extends ImportOptions {
  maxPages?: number
  maxDepth?: number
}

export interface PluginSummary extends Omit<PluginManifest, 'entry'> {
  /** Commands mirrored for typed renderer code. */
  commands: PluginCommand[]
}

export interface PluginListResponse {
  ok: boolean
  plugins: PluginSummary[]
  warnings: string[]
  error?: string
}

export interface PluginRunResponse {
  ok: boolean
  pluginId: string
  commandId: string
  message?: string
  output?: string
  clipboard?: string
  createdNoteId?: string
  appended?: boolean
  error?: string
}

export interface PluginInstallResponse {
  ok: boolean
  installed: boolean
  pluginId?: string
  error?: string
}

export type WorkBuddyProviderId = WorkBuddyProvider

export interface WorkBuddyConfigInput {
  provider: WorkBuddyProvider
  clientId: string
  redirectUri: string
  /** New secret entered by the user. Omit to keep the existing encrypted secret. */
  clientSecret?: string
  clearSecret?: boolean
}

export interface WorkBuddyProfile {
  provider: WorkBuddyProvider
  subject: string
  nickname: string
  avatarUrl?: string
}

export interface WorkBuddyStatus {
  provider: WorkBuddyProvider
  clientId: string
  redirectUri: string
  hasClientSecret: boolean
  loggedIn: boolean
  profile?: WorkBuddyProfile
  expiresAt?: string
  expired?: boolean
  warning?: string
  docsUrl: string
}

export interface WorkBuddyActionResponse {
  ok: boolean
  status?: WorkBuddyStatus
  error?: string
  message?: string
}

/**
 * Public view of a site account, safe to send to the renderer: it carries only
 * the Cookie count, never Cookie values or header values.
 */
export type { PublicSiteAccount }

export interface SiteAccountInput {
  /** Existing account id when editing; omitted when creating. */
  id?: string
  name?: string
  /** Exact host or wildcard such as `*.example.com`. */
  host?: string
  /** New Cookie header value. Omit when editing to keep the stored one. */
  cookie?: string
  userAgent?: string
  headers?: Record<string, string>
}

export interface SiteAccountStorageInfo {
  /** True when the OS keychain / DPAPI encryption is available. */
  encryptionAvailable: boolean
  /** True when accounts survive an app restart. */
  persistent: boolean
  filePath: string
  accountCount: number
  message: string
}

export interface SiteAccountSaveResult {
  ok: boolean
  account?: PublicSiteAccount
  persisted?: boolean
  message?: string
  error?: string
}

export interface SiteAccountDeleteResult {
  ok: boolean
  message: string
}

export interface ZhixiaApi {
  app: {
    info(): Promise<AppInfo>
    openDataDir(): Promise<void>
    openLibraryDir(): Promise<void>
    /** Main-process navigation requests, e.g. clicking a review reminder. Returns an unsubscribe function. */
    onNavigate(listener: (target: 'review') => void): () => void
  }
  settings: {
    get(): Promise<PublicSettings>
    save(input: SaveSettingsInput): Promise<PublicSettings>
    saveKey(apiKey: string): Promise<SaveKeyResult>
    clearKey(): Promise<SaveKeyResult>
    test(input?: SaveSettingsInput): Promise<TestProviderResult>
    saveUsageSettings(input: { dailyBudgetUsd: number }): Promise<PublicSettings>
    usage(): Promise<UsageReport>
    clearUsage(): Promise<UsageReport>
    skills(): Promise<SkillInfo[]>
    saveSkillOverride(id: string, override: string): Promise<SkillInfo[]>
    resetSkillOverride(id: string): Promise<SkillInfo[]>
  }
  notes: {
    list(): Promise<SearchResult>
    search(options: SearchOptions & { filters?: SearchFilters }): Promise<SearchResult>
    smartSearch(options: SearchOptions & { filters?: SearchFilters }): Promise<SmartSearchResponse>
    /** Full note summaries and relation records for the knowledge-map view. */
    graph(): Promise<KnowledgeGraphData>
    /** Locally computed related notes and similar mistake notes. */
    similar(noteId: string, limit?: number): Promise<SimilarResponse>
    get(noteId: string): Promise<NoteDetail>
    save(pkg: NotePackageData): Promise<{ ok: boolean; pkg?: NotePackageData; error?: string }>
    /** Revision history kept in the local data directory. */
    versions(noteId: string): Promise<{ ok: boolean; versions?: NoteVersion[]; error?: string }>
    restoreVersion(noteId: string, revision: number): Promise<{ ok: boolean; pkg?: NotePackageData; error?: string }>
    delete(noteId: string): Promise<{ ok: boolean; error?: string }>
    importFiles(options?: ImportOptions): Promise<ImportResult[]>
    importUrl(url: string, options?: ImportOptions): Promise<ImportResult>
    importSite(url: string, options?: ImportSiteOptions): Promise<ImportResult[]>
    /** Split one note by its heading sections into new notes; the original note is kept. */
    split(noteId: string, indexes?: number[]): Promise<SplitNotesResponse>
    /** Merge selected notes into one new note; the source notes are kept. */
    merge(noteIds: string[], title?: string): Promise<MergeNotesResponse>
    /** Built-in layout template for Word/PDF export; defaults to `standard`. */
    exportDocx(noteId: string, blockIds?: string[], template?: ExportTemplate): Promise<ExportResult>
    exportPdf(noteId: string, blockIds?: string[], template?: ExportTemplate): Promise<ExportResult>
    exportNot(noteId: string, blockIds?: string[]): Promise<ExportResult>
    rebuildIndex(): Promise<{ ok: boolean; count: number; error?: string }>
    verify(noteId: string): Promise<VerifyResponse>
    /** Re-run AI normalization over an existing note and return a reviewable candidate without saving. */
    organize(noteId: string): Promise<OrganizeResponse>
    /** Draw a self-contained SVG from selected blocks and append it as a new note version. */
    generateDiagram(noteId: string, blockIds?: string[], instruction?: string): Promise<DiagramResponse>
  }
  quiz: {
    /** Generate a quiz from one note or a multi-note selection. */
    generate(noteIds: string | string[], count?: number, difficulty?: number, options?: QuizGenerateOptions): Promise<QuizResponse>
    grade(quiz: Quiz, answers: Record<string, QuizAnswer>): Promise<QuizGrade>
    /** AI suggestions for short-answer questions; never applies a final grade automatically. */
    gradeSubjective(quiz: Quiz, answers: Record<string, QuizAnswer>): Promise<SubjectiveQuizGradeResponse>
    /** Save the wrong / manually reviewed answers as a new mistake note. */
    saveMistakes(quiz: Quiz, answers: Record<string, QuizAnswer>): Promise<SaveMistakesResponse>
    /** Export the current generated quiz as a standalone offline HTML self-test. */
    exportHtml(quiz: Quiz): Promise<ExportResult>
  }
  learning: {
    /** Locally recorded quiz attempts (newest first) with score summary and trend. */
    listQuizAttempts(query?: QuizAttemptQuery): Promise<QuizAttemptList>
    /** Latest saved verification report per note, newest first. */
    listVerifyReports(): Promise<VerifyReportRecord[]>
    /** Latest saved verification report for one note, if it has ever been verified. */
    latestVerifyReport(noteId: string): Promise<VerifyReportRecord | null>
  }
  plugins: {
    list(): Promise<PluginListResponse>
    run(pluginId: string, commandId: string, noteId?: string): Promise<PluginRunResponse>
    installExample(): Promise<PluginInstallResponse>
    openDir(): Promise<{ ok: boolean; error?: string }>
  }
  workbuddy: {
    status(): Promise<WorkBuddyStatus>
    saveConfig(input: WorkBuddyConfigInput): Promise<WorkBuddyActionResponse>
    login(): Promise<WorkBuddyActionResponse>
    refresh(): Promise<WorkBuddyActionResponse>
    logout(): Promise<WorkBuddyActionResponse>
  }
  siteAccounts: {
    /** Accounts safe for the UI: never includes Cookie or header values. */
    list(): Promise<PublicSiteAccount[]>
    /** Whether accounts are persisted and whether storage is OS-encrypted. */
    storage(): Promise<SiteAccountStorageInfo>
    /** Create or update an account; cookie values are written only, never returned. */
    upsert(input: SiteAccountInput): Promise<SiteAccountSaveResult>
    delete(id: string): Promise<SiteAccountDeleteResult>
  }
  review: {
    plan(limit?: number): Promise<ReviewPlan>
    grade(noteId: string, grade: ReviewGrade): Promise<ReviewGradeResult>
    settings(): Promise<ReviewSettings>
    saveSettings(input: Partial<ReviewSettings>): Promise<ReviewSettings>
  }
}

export type { NoteSummary, SearchResult, SearchOptions, SearchFilters }
