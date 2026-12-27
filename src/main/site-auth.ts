/**
 * Main-process site-account store.
 *
 * Accounts (including the Cookie header value) are persisted encrypted with
 * Electron's `safeStorage` in `<dataDir>/site-accounts.json`:
 *
 *   { "version": 1, "scheme": "safeStorage", "payload": "<base64 ciphertext>" }
 *
 * The plaintext JSON inside the ciphertext is `{ version: 1, accounts: [...] }`.
 * Nothing in the envelope is readable without the OS key, and the file is
 * written atomically with owner-only permissions where the OS supports it.
 *
 * When `safeStorage` is unavailable (or encryption fails) the store falls back
 * to keeping accounts in memory for the current session, mirroring
 * `SettingsStore`'s API-key behaviour; the encrypted file is not touched in
 * that state. No method logs cookies and no error message contains one.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeStorage } from 'electron'
import {
  SITE_ACCOUNT_MAX_COUNT,
  SiteAuthValidationError,
  findBestSiteAccount,
  normalizeCookieHeader,
  normalizeSiteAccountName,
  normalizeSiteHost,
  normalizeUserAgent,
  sanitizeRequestHeaders,
  siteAccountAuth,
  toPublicSiteAccount,
  type PublicSiteAccount,
  type SiteAccount,
  type SiteAccountAuth
} from '../core/site-auth.js'
import { newId, nowIso } from '../core/ids.js'

const FILE_VERSION = 1
const FILE_NAME = 'site-accounts.json'

interface SiteAccountFile {
  version: number
  scheme: 'safeStorage'
  payload: string
}

interface SiteAccountPayload {
  version: number
  accounts: SiteAccount[]
}

/** Minimal surface of Electron's `safeStorage`; injectable for tests. */
export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface SiteAccountStoreDeps {
  safeStorage?: SafeStorageAdapter
  now?: () => string
  newId?: () => string
}

export interface SiteAccountUpsertInput {
  /** Existing account id when editing; omitted when adding. */
  id?: string
  name?: string
  host?: string
  cookie?: string
  /** Empty string clears the stored user agent. */
  userAgent?: string
  /** Full replacement of the custom header map; `{}` clears it. */
  headers?: Record<string, string>
}

export interface SiteAccountUpsertResult {
  account: PublicSiteAccount
  /** True when the change was written to the encrypted file. */
  persisted: boolean
  message: string
}

export interface SiteAccountDeleteResult {
  ok: boolean
  message: string
}

export interface SiteAccountStorageInfo {
  encryptionAvailable: boolean
  persistent: boolean
  filePath: string
  accountCount: number
  message: string
}

function coerceAccountId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const id = value.trim()
  if (!id || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id)) return undefined
  return id
}

/** Re-validates (and prunes) one record loaded from disk. Returns undefined when unusable. */
function coerceStoredAccount(raw: unknown, fallbackNow: string): SiteAccount | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  try {
    const id = coerceAccountId(record.id)
    if (!id) return undefined
    const name = normalizeSiteAccountName(record.name)
    const host = normalizeSiteHost(typeof record.host === 'string' ? record.host : '')
    const cookie = normalizeCookieHeader(typeof record.cookie === 'string' ? record.cookie : '')
    const userAgent = normalizeUserAgent(record.userAgent)
    const headers = sanitizeRequestHeaders(record.headers, { strict: false })
    const createdAt =
      typeof record.createdAt === 'string' && record.createdAt ? record.createdAt : fallbackNow
    const updatedAt =
      typeof record.updatedAt === 'string' && record.updatedAt ? record.updatedAt : createdAt
    const account: SiteAccount = { id, name, host, cookie, createdAt, updatedAt }
    if (userAgent) account.userAgent = userAgent
    if (Object.keys(headers).length > 0) account.headers = headers
    return account
  } catch {
    return undefined
  }
}

export class SiteAccountStore {
  readonly dataDir: string
  readonly filePath: string

  private readonly storage: SafeStorageAdapter
  private readonly now: () => string
  private readonly createId: () => string
  private accounts: SiteAccount[] = []
  private encryptionAvailable = false
  /** True when the in-memory list matches what is stored in the encrypted file. */
  private persistent = false
  private loadWarning: string | undefined

  constructor(dataDir: string, deps: SiteAccountStoreDeps = {}) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) {
      throw new SiteAuthValidationError('INVALID_ACCOUNT', '站点账号存储目录无效')
    }
    this.dataDir = dataDir
    this.filePath = join(dataDir, FILE_NAME)
    this.storage = deps.safeStorage ?? safeStorage
    this.now = deps.now ?? nowIso
    this.createId = deps.newId ?? (() => newId('sa'))
    this.load()
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  /** Cookie-free accounts, most recently updated first. */
  list(): PublicSiteAccount[] {
    return this.accounts
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.host.localeCompare(b.host))
      .map(toPublicSiteAccount)
  }

  /** Cookie-free account by id, or undefined. */
  get(id: string): PublicSiteAccount | undefined {
    const account = this.accounts.find((candidate) => candidate.id === id)
    return account ? toPublicSiteAccount(account) : undefined
  }

  /**
   * Best matching account for a URL (exact host beats wildcard, longer
   * wildcard beats shorter). Returns a defensive copy including the Cookie
   * value: main process only, never send this to the renderer.
   */
  findForUrl(url: string): SiteAccount | undefined {
    const account = findBestSiteAccount(this.accounts, url)
    if (!account) return undefined
    return {
      ...account,
      ...(account.headers ? { headers: { ...account.headers } } : {})
    }
  }

  /** Cookie-free best match for a URL. */
  getPublicForUrl(url: string): PublicSiteAccount | undefined {
    const account = this.findForUrl(url)
    return account ? toPublicSiteAccount(account) : undefined
  }

  /** `fetchWebPage` auth options for a URL, or undefined when no account matches. */
  getAuthForUrl(url: string): SiteAccountAuth | undefined {
    const account = this.findForUrl(url)
    return account ? siteAccountAuth(account) : undefined
  }

  getStorageInfo(): SiteAccountStorageInfo {
    let message: string
    if (this.loadWarning) message = this.loadWarning
    else if (!this.encryptionAvailable) {
      message = '系统安全存储不可用，站点账号仅保存在本次会话内存中，重启后需重新添加'
    } else if (!this.persistent) message = '站点账号尚未写入磁盘，请检查数据目录是否可写'
    else message = '站点账号已使用系统安全存储加密保存'
    return {
      encryptionAvailable: this.encryptionAvailable,
      persistent: this.persistent,
      filePath: this.filePath,
      accountCount: this.accounts.length,
      message
    }
  }

  // -------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------

  /**
   * Adds or updates an account. When editing (`id` matches an existing
   * account), omitted fields keep their stored values; `cookie` is required
   * when creating. Throws `SiteAuthValidationError` on invalid input; the
   * message never includes the cookie.
   */
  upsert(input: SiteAccountUpsertInput): SiteAccountUpsertResult {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new SiteAuthValidationError('INVALID_ACCOUNT', '站点账号数据无效')
    }
    const requestedId = coerceAccountId(input.id)
    if (input.id !== undefined && !requestedId) {
      throw new SiteAuthValidationError('INVALID_ACCOUNT', '站点账号 ID 无效')
    }
    const existingIndex = requestedId
      ? this.accounts.findIndex((account) => account.id === requestedId)
      : -1
    const existing = existingIndex >= 0 ? this.accounts[existingIndex] : undefined

    const name =
      input.name !== undefined
        ? normalizeSiteAccountName(input.name)
        : existing?.name ?? normalizeSiteAccountName(input.name)
    const host =
      input.host !== undefined ? normalizeSiteHost(input.host) : existing?.host ?? normalizeSiteHost('')

    let cookie: string
    if (input.cookie !== undefined) {
      if (typeof input.cookie !== 'string' || !input.cookie.trim()) {
        throw new SiteAuthValidationError(
          'INVALID_COOKIE',
          existing ? 'Cookie 不能为空；如无需修改请省略该字段' : '站点账号需要 Cookie'
        )
      }
      cookie = normalizeCookieHeader(input.cookie)
    } else if (existing) {
      cookie = existing.cookie
    } else {
      throw new SiteAuthValidationError('INVALID_COOKIE', '站点账号需要 Cookie，请登录后抓取')
    }

    const userAgent =
      input.userAgent !== undefined ? normalizeUserAgent(input.userAgent) : existing?.userAgent
    let headers: Record<string, string> | undefined
    if (input.headers !== undefined) {
      const normalized = sanitizeRequestHeaders(input.headers, { strict: true })
      headers = Object.keys(normalized).length > 0 ? normalized : undefined
    } else if (existing?.headers) {
      headers = { ...existing.headers }
    }

    const duplicate = this.accounts.find(
      (account) => account.id !== existing?.id && account.host === host
    )
    if (duplicate) {
      throw new SiteAuthValidationError('INVALID_ACCOUNT', `已存在相同域名的站点账号：${host}`)
    }
    if (!existing && this.accounts.length >= SITE_ACCOUNT_MAX_COUNT) {
      throw new SiteAuthValidationError(
        'INVALID_ACCOUNT',
        `站点账号数量已达上限（${SITE_ACCOUNT_MAX_COUNT} 个）`
      )
    }

    const timestamp = this.now()
    const account: SiteAccount = {
      id: existing?.id ?? requestedId ?? this.createId(),
      name,
      host,
      cookie,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp
    }
    if (userAgent) account.userAgent = userAgent
    if (headers) account.headers = headers

    const nextAccounts =
      existingIndex >= 0
        ? this.accounts.map((candidate, index) => (index === existingIndex ? account : candidate))
        : [...this.accounts, account]

    const persisted = this.writeEncrypted(nextAccounts)
    this.accounts = nextAccounts
    this.persistent = persisted
    const message = persisted
      ? '站点账号已使用系统安全存储加密保存'
      : this.encryptionAvailable
        ? '站点账号未能写入磁盘，仅在本次会话内存中保留；请检查数据目录是否可写'
        : '系统安全存储不可用，站点账号仅保存在本次会话内存中，重启后需重新添加'
    return { account: toPublicSiteAccount(account), persisted, message }
  }

  /** Removes an account. Missing ids return `{ ok: false }` without throwing. */
  delete(id: string): SiteAccountDeleteResult {
    const accountId = typeof id === 'string' ? id.trim() : ''
    const exists = this.accounts.some((account) => account.id === accountId)
    if (!exists) return { ok: false, message: '未找到该站点账号' }
    const nextAccounts = this.accounts.filter((account) => account.id !== accountId)
    const wasPersistent = this.persistent
    const persisted = this.writeEncrypted(nextAccounts)
    this.accounts = nextAccounts
    this.persistent = persisted
    let message = '站点账号已删除'
    if (!persisted) {
      message = this.encryptionAvailable
        ? '站点账号已从本次会话中移除，但未能更新磁盘文件；磁盘上的旧数据可能仍然存在'
        : wasPersistent
          ? '站点账号已从本次会话中移除；系统安全存储不可用，磁盘上的旧数据未改动'
          : '站点账号已从本次会话中移除'
    }
    return { ok: true, message }
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  private load(): void {
    this.accounts = []
    this.loadWarning = undefined
    try {
      this.encryptionAvailable = this.storage.isEncryptionAvailable()
    } catch {
      this.encryptionAvailable = false
    }
    if (!this.encryptionAvailable) {
      this.persistent = false
      return
    }
    if (!existsSync(this.filePath)) {
      this.persistent = true
      return
    }
    try {
      const envelope = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<SiteAccountFile>
      if (
        !envelope ||
        envelope.version !== FILE_VERSION ||
        envelope.scheme !== 'safeStorage' ||
        typeof envelope.payload !== 'string'
      ) {
        throw new Error('unsupported envelope')
      }
      const decrypted = this.storage.decryptString(Buffer.from(envelope.payload, 'base64'))
      const payload = JSON.parse(decrypted) as Partial<SiteAccountPayload>
      const rawAccounts = Array.isArray(payload?.accounts) ? payload.accounts : []
      const fallbackNow = this.now()
      const seenIds = new Set<string>()
      const seenHosts = new Set<string>()
      const loaded: SiteAccount[] = []
      for (const raw of rawAccounts) {
        const account = coerceStoredAccount(raw, fallbackNow)
        if (!account || seenIds.has(account.id) || seenHosts.has(account.host)) continue
        seenIds.add(account.id)
        seenHosts.add(account.host)
        loaded.push(account)
      }
      this.accounts = loaded
      this.persistent = true
    } catch {
      // Do not surface the raw error: it could include ciphertext or decrypted data.
      this.accounts = []
      this.persistent = false
      this.loadWarning = '站点账号文件无法读取或解密，已忽略其中的数据；下次保存时会重新写入'
    }
  }

  private writeEncrypted(accounts: SiteAccount[]): boolean {
    try {
      this.encryptionAvailable = this.storage.isEncryptionAvailable()
    } catch {
      this.encryptionAvailable = false
    }
    if (!this.encryptionAvailable) return false

    let tempPath: string | undefined
    try {
      const payload: SiteAccountPayload = { version: FILE_VERSION, accounts }
      const ciphertext = this.storage.encryptString(JSON.stringify(payload))
      const envelope: SiteAccountFile = {
        version: FILE_VERSION,
        scheme: 'safeStorage',
        payload: ciphertext.toString('base64')
      }
      mkdirSync(this.dataDir, { recursive: true })
      tempPath = `${this.filePath}.tmp`
      writeFileSync(tempPath, JSON.stringify(envelope, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(tempPath, this.filePath)
      this.loadWarning = undefined
      return true
    } catch {
      if (tempPath) {
        try {
          unlinkSync(tempPath)
        } catch {
          // ignore cleanup failure
        }
      }
      return false
    }
  }
}
