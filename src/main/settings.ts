import { app, safeStorage } from 'electron'
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { ProviderKind, PublicSettings, ReasoningEffort, SaveKeyResult, SaveSettingsInput, ThemeMode } from '../shared/api'
import {
  DEFAULT_REVIEW_SETTINGS,
  normalizeReviewSettings,
  type ReviewSettings
} from '../core/review-settings'
import { SKILL_IDS } from '../core/ai/skill-catalog'
import { normalizeApiBaseUrl } from '../core/ai/provider'

export interface StoredSettings {
  provider: ProviderKind
  baseUrl: string
  model: string
  reasoningEffort: ReasoningEffort
  libraryDir: string
  review: ReviewSettings
  theme: ThemeMode
  dailyBudgetUsd: number
  skillOverrides: Record<string, string>
}

interface SecretFile {
  scheme: 'safeStorage'
  apiKey: string
}

const DEFAULT_SETTINGS: Omit<StoredSettings, 'libraryDir'> = {
  provider: 'mock',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  reasoningEffort: 'auto',
  review: { ...DEFAULT_REVIEW_SETTINGS },
  theme: 'light',
  dailyBudgetUsd: 0,
  skillOverrides: {}
}

function normalizeDailyBudget(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return 0
  return Math.max(0, Math.min(10000, Math.round(num * 100) / 100))
}

function normalizeSkillOverrides(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Record<string, string> = {}
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!SKILL_IDS.has(id) || typeof raw !== 'string') continue
    const text = raw.trim().slice(0, 2000)
    if (text) result[id] = text
  }
  return result
}

function normalizeBaseUrl(raw: string): string {
  return normalizeApiBaseUrl(raw)
}

function normalizeModel(raw: string, provider: ProviderKind): string {
  const model = raw.trim()
  if (model) return model
  return provider === 'mock' ? 'mock' : 'deepseek-flash'
}

function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
  return value === 'auto' || value === 'low' || value === 'medium' || value === 'high'
    ? value
    : undefined
}

function defaultReasoningEffort(provider: ProviderKind): ReasoningEffort {
  // Many OpenAI-compatible relays route to reasoning models that spend the whole
  // completion budget on hidden reasoning when no effort hint is supplied.
  // "low" keeps normal use responsive; users can choose auto/medium/high.
  return provider === 'openai' ? 'low' : 'auto'
}

/**
 * Settings and secret storage. The API key is encrypted with Electron safeStorage
 * whenever it is available. If the OS has no secure store, the key is kept only in
 * memory for the current session and never written to disk in plaintext.
 */
export class SettingsStore {
  readonly dataDir: string
  readonly libraryDir: string
  private readonly settingsPath: string
  private readonly secretPath: string
  private cached: StoredSettings
  private memoryKey: string | null = null

  constructor(dataDir = app.getPath('userData')) {
    this.dataDir = dataDir
    this.libraryDir = join(dataDir, 'library')
    this.settingsPath = join(dataDir, 'settings.json')
    this.secretPath = join(dataDir, 'secrets.json')
    this.cached = this.readSettings()
    this.loadKey()
  }

  private readSettings(): StoredSettings {
    const defaults: StoredSettings = {
      ...DEFAULT_SETTINGS,
      libraryDir: this.libraryDir
    }
    try {
      if (!existsSync(this.settingsPath)) return defaults
      const raw = JSON.parse(readFileSync(this.settingsPath, 'utf8')) as Partial<StoredSettings>
      const provider: ProviderKind = raw.provider === 'deepseek' || raw.provider === 'openai' ? raw.provider : 'mock'
      return {
        provider,
        baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl ? normalizeBaseUrl(raw.baseUrl) : defaults.baseUrl,
        model: normalizeModel(raw.model ?? '', provider),
        reasoningEffort: normalizeReasoningEffort(raw.reasoningEffort) ?? defaultReasoningEffort(provider),
        libraryDir: this.libraryDir,
        review: normalizeReviewSettings(raw.review),
        theme: raw.theme === 'dark' ? 'dark' : 'light',
        dailyBudgetUsd: normalizeDailyBudget(raw.dailyBudgetUsd),
        skillOverrides: normalizeSkillOverrides(raw.skillOverrides)
      }
    } catch {
      return defaults
    }
  }

  private loadKey(): void {
    try {
      if (!existsSync(this.secretPath)) return
      const secret = JSON.parse(readFileSync(this.secretPath, 'utf8')) as Partial<SecretFile>
      if (secret.scheme !== 'safeStorage' || typeof secret.apiKey !== 'string') return
      if (!safeStorage.isEncryptionAvailable()) return
      const decrypted = safeStorage.decryptString(Buffer.from(secret.apiKey, 'base64'))
      this.memoryKey = decrypted
    } catch {
      this.memoryKey = null
    }
  }

  private writeSettings(next: StoredSettings): void {
    mkdirSync(this.dataDir, { recursive: true })
    const temp = `${this.settingsPath}.tmp`
    writeFileSync(temp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(temp, this.settingsPath)
  }

  get(): StoredSettings {
    return { ...this.cached }
  }

  getPublic(): PublicSettings {
    return {
      provider: this.cached.provider,
      baseUrl: this.cached.baseUrl,
      model: this.cached.model,
      reasoningEffort: this.cached.reasoningEffort,
      hasKey: Boolean(this.memoryKey),
      libraryDir: this.libraryDir,
      dataDir: this.dataDir,
      review: { ...this.cached.review },
      theme: this.cached.theme,
      dailyBudgetUsd: this.cached.dailyBudgetUsd
    }
  }

  save(input: SaveSettingsInput): PublicSettings {
    if (input.provider !== 'mock' && input.provider !== 'deepseek' && input.provider !== 'openai') {
      throw new Error('未知的模型服务商')
    }
    const next: StoredSettings = {
      provider: input.provider,
      baseUrl: input.provider === 'mock' ? input.baseUrl.trim() || DEFAULT_SETTINGS.baseUrl : normalizeBaseUrl(input.baseUrl),
      model: normalizeModel(input.model, input.provider),
      reasoningEffort: normalizeReasoningEffort(input.reasoningEffort)
        ?? (input.provider === this.cached.provider ? this.cached.reasoningEffort : defaultReasoningEffort(input.provider)),
      libraryDir: this.libraryDir,
      review: { ...this.cached.review },
      theme: input.theme === 'dark' || input.theme === 'light' ? input.theme : this.cached.theme,
      dailyBudgetUsd: this.cached.dailyBudgetUsd,
      skillOverrides: { ...this.cached.skillOverrides }
    }
    this.writeSettings(next)
    this.cached = next
    return this.getPublic()
  }

  getReviewSettings(): ReviewSettings {
    return { ...this.cached.review }
  }

  /**
   * Partially update review preferences. Missing fields keep their current
   * values; malformed fields are normalized independently to safe defaults.
   */
  saveReviewSettings(input: unknown): ReviewSettings {
    const patch =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Partial<ReviewSettings>)
        : {}
    const next = normalizeReviewSettings({
      dailyGoal: patch.dailyGoal !== undefined ? patch.dailyGoal : this.cached.review.dailyGoal,
      reminderEnabled:
        patch.reminderEnabled !== undefined ? patch.reminderEnabled : this.cached.review.reminderEnabled,
      reminderTime: patch.reminderTime !== undefined ? patch.reminderTime : this.cached.review.reminderTime
    })
    const stored: StoredSettings = { ...this.cached, review: next }
    this.writeSettings(stored)
    this.cached = stored
    return { ...next }
  }

  saveUsageSettings(input: unknown): PublicSettings {
    const patch =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as { dailyBudgetUsd?: unknown })
        : {}
    const stored: StoredSettings = {
      ...this.cached,
      dailyBudgetUsd: normalizeDailyBudget(patch.dailyBudgetUsd)
    }
    this.writeSettings(stored)
    this.cached = stored
    return this.getPublic()
  }

  getDailyBudgetUsd(): number {
    return this.cached.dailyBudgetUsd
  }

  getSkillOverrides(): Record<string, string> {
    return { ...this.cached.skillOverrides }
  }

  saveSkillOverride(id: string, override: unknown): void {
    if (!SKILL_IDS.has(id)) throw new Error('未知的内置 Skill')
    const text = typeof override === 'string' ? override.trim().slice(0, 2000) : ''
    const next = { ...this.cached.skillOverrides }
    if (text) next[id] = text
    else delete next[id]
    const stored: StoredSettings = { ...this.cached, skillOverrides: next }
    this.writeSettings(stored)
    this.cached = stored
  }

  getApiKey(): string | null {
    return this.memoryKey
  }

  hasKey(): boolean {
    return Boolean(this.memoryKey)
  }

  saveKey(rawKey: string): SaveKeyResult {
    const apiKey = rawKey.trim()
    if (!apiKey) return { ok: false, message: 'API Key 不能为空', hasKey: this.hasKey() }
    this.memoryKey = apiKey
    try {
      if (safeStorage.isEncryptionAvailable()) {
        mkdirSync(this.dataDir, { recursive: true })
        const encrypted = safeStorage.encryptString(apiKey).toString('base64')
        const payload: SecretFile = { scheme: 'safeStorage', apiKey: encrypted }
        const temp = `${this.secretPath}.tmp`
        writeFileSync(temp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
        renameSync(temp, this.secretPath)
        return { ok: true, message: 'API Key 已使用系统安全存储加密保存', hasKey: true }
      }
      return {
        ok: true,
        message: '系统安全存储不可用，API Key 仅保存在本次会话内存中，重启后需重新输入',
        hasKey: true
      }
    } catch (error) {
      return {
        ok: true,
        message: `密钥未能写入磁盘（${(error as Error).message}）；已保留在本次会话内存中`,
        hasKey: true
      }
    }
  }

  clearKey(): SaveKeyResult {
    this.memoryKey = null
    try {
      if (existsSync(this.secretPath)) {
        // Remove the encrypted secret file entirely; truncating it leaves an
        // empty secrets.json behind and can confuse diagnostics/users.
        unlinkSync(this.secretPath)
      }
    } catch {
      // ignore: an unreadable secret file cannot be used by this app anyway
    }
    return { ok: true, message: 'API Key 已清除', hasKey: false }
  }
}
