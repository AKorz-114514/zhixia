import { safeStorage, shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { WorkBuddyActionResponse, WorkBuddyConfigInput, WorkBuddyProfile, WorkBuddyStatus } from '../shared/api'
import {
  DEFAULT_WORKBUDDY_PROVIDER,
  DEFAULT_WORKBUDDY_REDIRECT_URI,
  buildWorkBuddyAuthorizeUrl,
  getWorkBuddyProvider,
  isWorkBuddyProvider,
  validateWorkBuddyRedirectUri,
  workBuddyExpiresAt,
  type WorkBuddyProvider,
  type WorkBuddyProviderDefinition
} from '../core/workbuddy'

interface WorkBuddyConfig {
  provider: WorkBuddyProvider
  clientId: string
  redirectUri: string
}

interface WorkBuddySession {
  provider: WorkBuddyProvider
  clientId: string
  profile: WorkBuddyProfile
  accessToken: string
  refreshToken?: string
  expiresAt?: string
  scope?: string
  updatedAt: string
}

interface EncryptedEnvelope {
  scheme: 'safeStorage'
  payload: string
}

const CONFIG_FILE = 'workbuddy-config.json'
const SECRET_FILE = 'workbuddy-secrets.json'
const SESSION_FILE = 'workbuddy-session.json'
const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000
const REQUEST_TIMEOUT_MS = 30 * 1000

function defaultConfig(): WorkBuddyConfig {
  return {
    provider: DEFAULT_WORKBUDDY_PROVIDER,
    clientId: '',
    redirectUri: DEFAULT_WORKBUDDY_REDIRECT_URI
  }
}

/**
 * WorkBuddy OAuth adapter for desktops.
 *
 * WorkBuddy's official OAuth applications are confidential clients: the token
 * endpoint requires a client_secret and the provider documentation describes the
 * exchange on an application server. 知匣 never ships a shared credential. The
 * advanced "bring your own OAuth application" flow below is for developers who
 * registered their own WorkBuddy application and accept a loopback callback.
 */
export class WorkBuddyAuth {
  readonly dataDir: string
  private readonly configPath: string
  private readonly secretPath: string
  private readonly sessionPath: string
  private config: WorkBuddyConfig
  private clientSecret: string | null = null
  private session: WorkBuddySession | null = null
  private activeLoginCleanup: (() => void) | null = null

  constructor(dataDir: string) {
    this.dataDir = dataDir
    this.configPath = join(dataDir, CONFIG_FILE)
    this.secretPath = join(dataDir, SECRET_FILE)
    this.sessionPath = join(dataDir, SESSION_FILE)
    this.config = this.readConfig()
    this.clientSecret = this.readEncrypted<string>(this.secretPath, 'clientSecret')
    this.session = this.readEncrypted<WorkBuddySession>(this.sessionPath, 'session')
  }

  private readConfig(): WorkBuddyConfig {
    try {
      if (!existsSync(this.configPath)) return defaultConfig()
      const raw = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<WorkBuddyConfig>
      const provider = isWorkBuddyProvider(raw.provider) ? raw.provider : DEFAULT_WORKBUDDY_PROVIDER
      const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim().slice(0, 300) : ''
      const redirect = validateWorkBuddyRedirectUri(typeof raw.redirectUri === 'string' ? raw.redirectUri : DEFAULT_WORKBUDDY_REDIRECT_URI)
      return {
        provider,
        clientId,
        redirectUri: redirect.ok ? redirect.url.toString() : DEFAULT_WORKBUDDY_REDIRECT_URI
      }
    } catch {
      return defaultConfig()
    }
  }

  private writeConfig(): void {
    mkdirSync(this.dataDir, { recursive: true })
    const temp = `${this.configPath}.tmp`
    writeFileSync(temp, JSON.stringify(this.config, null, 2), 'utf8')
    renameSync(temp, this.configPath)
  }

  private readEncrypted<T>(path: string, key: string): T | null {
    try {
      if (!existsSync(path) || !safeStorage.isEncryptionAvailable()) return null
      const envelope = JSON.parse(readFileSync(path, 'utf8')) as Partial<EncryptedEnvelope>
      if (envelope.scheme !== 'safeStorage' || typeof envelope.payload !== 'string') return null
      const raw = safeStorage.decryptString(Buffer.from(envelope.payload, 'base64'))
      const parsed = JSON.parse(raw) as Record<string, unknown>
      const value = parsed[key]
      return (value ?? null) as T | null
    } catch {
      return null
    }
  }

  private writeEncrypted(path: string, key: string, value: unknown): boolean {
    if (!safeStorage.isEncryptionAvailable()) return false
    try {
      mkdirSync(this.dataDir, { recursive: true })
      const payload: EncryptedEnvelope = {
        scheme: 'safeStorage',
        payload: safeStorage.encryptString(JSON.stringify({ [key]: value })).toString('base64')
      }
      const temp = `${path}.tmp`
      writeFileSync(temp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
      renameSync(temp, path)
      return true
    } catch {
      return false
    }
  }

  private removeFile(path: string): void {
    try {
      if (existsSync(path)) unlinkSync(path)
    } catch {
      // best effort cleanup; the file is encrypted and unusable without this OS account
    }
  }

  getStatus(): WorkBuddyStatus {
    const def = getWorkBuddyProvider(this.config.provider) ?? getWorkBuddyProvider(DEFAULT_WORKBUDDY_PROVIDER)!
    const session = this.matchingSession()
    const expired = Boolean(session?.expiresAt && Date.parse(session.expiresAt) <= Date.now())
    let warning = ''
    if (!this.config.clientId) warning = '尚未配置 WorkBuddy OAuth 应用。请填写自建应用的 Client ID、回调地址与 Client Secret。'
    else if (!this.hasClientSecret) warning = '尚未保存 WorkBuddy Client Secret。官方令牌接口需要应用密钥。'
    else if (!safeStorage.isEncryptionAvailable()) warning = '系统安全存储不可用；WorkBuddy 凭据只保留在本次会话内存中。'
    return {
      provider: this.config.provider,
      clientId: this.config.clientId,
      redirectUri: this.config.redirectUri,
      hasClientSecret: this.hasClientSecret,
      loggedIn: Boolean(session),
      profile: session?.profile,
      expiresAt: session?.expiresAt,
      expired,
      warning: warning || undefined,
      docsUrl: def.docsUrl
    }
  }

  private get hasClientSecret(): boolean {
    return Boolean(this.clientSecret)
  }

  private matchingSession(): WorkBuddySession | null {
    if (!this.session) return null
    if (this.session.provider !== this.config.provider) return null
    if (this.session.clientId !== this.config.clientId) return null
    return this.session
  }

  saveConfig(input: WorkBuddyConfigInput): WorkBuddyActionResponse {
    if (!input || typeof input !== 'object') return { ok: false, error: '无效的 WorkBuddy 配置' }
    if (!isWorkBuddyProvider(input.provider)) return { ok: false, error: '不支持的 WorkBuddy 授权来源' }
    const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : ''
    if (!clientId || clientId.length > 300) return { ok: false, error: 'Client ID 不能为空，且不能超过 300 个字符' }
    const redirect = validateWorkBuddyRedirectUri(typeof input.redirectUri === 'string' ? input.redirectUri : '')
    if (!redirect.ok) return { ok: false, error: redirect.error }

    const next: WorkBuddyConfig = {
      provider: input.provider,
      clientId,
      redirectUri: redirect.url.toString()
    }
    const identityChanged = next.provider !== this.config.provider || next.clientId !== this.config.clientId
    this.config = next
    this.writeConfig()
    if (identityChanged) this.clearSession()

    if (input.clearSecret) {
      this.clientSecret = null
      this.removeFile(this.secretPath)
      this.clearSession()
    } else if (typeof input.clientSecret === 'string' && input.clientSecret.trim()) {
      this.clientSecret = input.clientSecret.trim()
      this.writeEncrypted(this.secretPath, 'clientSecret', this.clientSecret)
    }
    return { ok: true, status: this.getStatus(), message: 'WorkBuddy 登录配置已保存' }
  }

  async login(): Promise<WorkBuddyActionResponse> {
    if (this.activeLoginCleanup) return { ok: false, error: '已有一个 WorkBuddy 登录流程正在进行' }
    const def = getWorkBuddyProvider(this.config.provider)
    if (!def) return { ok: false, error: 'WorkBuddy 授权来源无效' }
    if (!this.config.clientId) return { ok: false, error: '请先填写 Client ID' }
    if (!this.clientSecret) return { ok: false, error: '请先保存 Client Secret' }
    if (this.matchingSession() && !this.isExpired()) {
      return { ok: true, status: this.getStatus(), message: 'WorkBuddy 已登录' }
    }
    const redirect = validateWorkBuddyRedirectUri(this.config.redirectUri)
    if (!redirect.ok) return { ok: false, error: redirect.error }
    const redirectUrl = redirect.url

    const state = randomBytes(24).toString('base64url')
    const callback = await this.startCallbackServer(redirectUrl, state)
    this.activeLoginCleanup = callback.cleanup
    try {
      const authorizeUrl = buildWorkBuddyAuthorizeUrl(def, {
        clientId: this.config.clientId,
        redirectUri: this.config.redirectUri,
        state
      })
      await shell.openExternal(authorizeUrl)
      const code = await callback.code
      const token = await this.exchangeCode(def.tokenUrl, code, this.config.redirectUri)
      const session = await this.createSession(def, token)
      this.applySession(session)
      return { ok: true, status: this.getStatus(), message: 'WorkBuddy 登录成功' }
    } catch (error) {
      return { ok: false, status: this.getStatus(), error: error instanceof Error ? error.message : String(error) }
    } finally {
      callback.cleanup()
      this.activeLoginCleanup = null
    }
  }

  private isExpired(): boolean {
    const session = this.matchingSession()
    return Boolean(session?.expiresAt && Date.parse(session.expiresAt) <= Date.now())
  }

  private startCallbackServer(
    redirectUrl: URL,
    expectedState: string
  ): Promise<{ code: Promise<string>; cleanup: () => void }> {
    return new Promise((resolve, reject) => {
      let settled = false
      let timer: NodeJS.Timeout | null = null
      let server: Server | null = null
      let resolveCode: ((code: string) => void) | null = null
      let rejectCode: ((error: Error) => void) | null = null
      const code = new Promise<string>((res, rej) => {
        resolveCode = res
        rejectCode = rej
      })

      const cleanup = () => {
        if (timer) clearTimeout(timer)
        timer = null
        try {
          server?.closeAllConnections?.()
          server?.close()
        } catch {
          // ignore close errors
        }
        server = null
      }

      const fail = (error: Error) => {
        if (settled) return
        settled = true
        cleanup()
        rejectCode?.(error)
      }

      server = createServer((request, response) => {
        try {
          if (request.method !== 'GET') {
            response.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
            response.end('Method Not Allowed')
            return
          }
          const requestUrl = new URL(request.url ?? '/', redirectUrl.origin)
          if (requestUrl.pathname !== redirectUrl.pathname) {
            response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
            response.end('Not Found')
            return
          }
          if (requestUrl.searchParams.get('state') !== expectedState) {
            response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            response.end('Invalid OAuth state')
            return
          }
          const oauthError = requestUrl.searchParams.get('error')
          if (oauthError) {
            const description = requestUrl.searchParams.get('error_description') ?? ''
            response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
            response.end('<!doctype html><meta charset="utf-8"><title>WorkBuddy 登录失败</title><p>WorkBuddy 授权未完成，请返回知匣查看原因。</p>')
            fail(new Error(`WorkBuddy 授权失败：${oauthError}${description ? `（${description.slice(0, 200)}）` : ''}`))
            return
          }
          const authCode = requestUrl.searchParams.get('code')
          if (!authCode) {
            response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            response.end('Missing OAuth code')
            return
          }
          if (settled) {
            response.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' })
            response.end('Already completed')
            return
          }
          settled = true
          response.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'"
          })
          response.end('<!doctype html><meta charset="utf-8"><title>WorkBuddy 登录完成</title><style>body{font-family:system-ui,sans-serif;background:#f7f4ee;color:#1f2f33;margin:0;display:grid;place-items:center;min-height:100vh}.card{max-width:520px;padding:32px;background:#fffdf8;border:1px solid #e7dfd2;border-radius:18px;text-align:center}h1{font-size:26px;margin:0 0 12px}p{line-height:1.7;color:#54615f}</style><div class="card"><h1>登录完成</h1><p>可以关闭此页面并回到知匣了。若知匣没有显示登录结果，请重新点击登录。</p></div>')
          resolveCode?.(authCode)
          if (timer) clearTimeout(timer)
          timer = null
          setTimeout(() => {
            cleanup()
          }, 200)
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)))
        }
      })

      server.once('error', (error) => {
        if (settled) return
        settled = true
        cleanup()
        const code = (error as NodeJS.ErrnoException).code
        const message = code === 'EADDRINUSE'
          ? `本机回调地址端口 ${redirectUrl.port} 已被占用，请关闭占用程序或修改回调端口`
          : `无法启动 WorkBuddy 登录回调：${error.message}`
        reject(new Error(message))
      })

      server.listen(Number(redirectUrl.port), redirectUrl.hostname, () => {
        if (settled) return
        timer = setTimeout(() => {
          fail(new Error('WorkBuddy 登录超时，请重试'))
        }, CALLBACK_TIMEOUT_MS)
        resolve({ code, cleanup })
      })
    })
  }

  private async exchangeCode(tokenUrl: string, code: string, redirectUri: string): Promise<Record<string, unknown>> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: this.config.clientId,
      client_secret: this.clientSecret ?? '',
      redirect_uri: redirectUri
    })
    return this.postToken(tokenUrl, body)
  }

  private async postToken(tokenUrl: string, body: URLSearchParams): Promise<Record<string, unknown>> {
    const response = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    const text = await response.text()
    let data: Record<string, unknown>
    try {
      data = JSON.parse(text) as Record<string, unknown>
    } catch {
      throw new Error(`WorkBuddy 令牌接口返回了无法解析的数据（HTTP ${response.status}）`)
    }
    if (!response.ok || (typeof data.error === 'string' && data.error)) {
      const oauthError = typeof data.error === 'string' ? data.error : `HTTP ${response.status}`
      const description = typeof data.error_description === 'string' ? data.error_description.slice(0, 200) : ''
      throw new Error(`WorkBuddy 令牌交换失败：${oauthError}${description ? `（${description}）` : ''}`)
    }
    return data
  }

  private async fetchProfile(provider: WorkBuddyProvider, accessToken: string): Promise<{ profile: WorkBuddyProfile; tokenSubject?: string }> {
    const def = getWorkBuddyProvider(provider)
    if (!def) throw new Error('WorkBuddy 授权来源无效')
    const response = await fetch(def.userInfoUrl, {
      method: def.userInfoMethod,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`
      },
      ...(def.userInfoMethod === 'POST' ? { body: '' } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    const text = await response.text()
    let parsed: Record<string, unknown> = {}
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      if (!response.ok) throw new Error(`WorkBuddy 用户资料读取失败（HTTP ${response.status}）`)
      throw new Error('WorkBuddy 用户资料不是有效的 JSON')
    }
    if (!response.ok) throw new Error(`WorkBuddy 用户资料读取失败（HTTP ${response.status}）`)
    const payload = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
      ? parsed.data as Record<string, unknown>
      : parsed
    const subjectValue = payload.open_id ?? payload.openid ?? payload.sub ?? payload.user_id ?? parsed.open_id ?? parsed.openid
    if (typeof subjectValue !== 'string' || !subjectValue) throw new Error('WorkBuddy 未返回可识别的用户标识')
    const nicknameValue = payload.nickname ?? payload.name ?? payload.display_name ?? payload.preferred_username ?? 'WorkBuddy 用户'
    const avatarValue = payload.avatar ?? payload.avatar_url ?? payload.picture
    const avatar = typeof avatarValue === 'string' && /^https?:\/\//i.test(avatarValue) ? avatarValue : undefined
    return {
      profile: {
        provider,
        subject: subjectValue,
        nickname: String(nicknameValue).slice(0, 200) || 'WorkBuddy 用户',
        ...(avatar ? { avatarUrl: avatar } : {})
      }
    }
  }

  private async createSession(def: WorkBuddyProviderDefinition, token: Record<string, unknown>): Promise<WorkBuddySession> {
    const accessToken = token.access_token
    if (typeof accessToken !== 'string' || !accessToken) throw new Error('WorkBuddy 未返回访问令牌')
    const profileResult = await this.fetchProfile(def.id, accessToken)
    const tokenSubject = token.open_id ?? token.openid
    const profile = tokenSubject && typeof tokenSubject === 'string'
      ? { ...profileResult.profile, subject: tokenSubject }
      : profileResult.profile
    return {
      provider: def.id,
      clientId: this.config.clientId,
      profile,
      accessToken,
      refreshToken: typeof token.refresh_token === 'string' ? token.refresh_token : undefined,
      expiresAt: workBuddyExpiresAt(token.expires_in),
      scope: typeof token.scope === 'string' ? token.scope : undefined,
      updatedAt: new Date().toISOString()
    }
  }

  private applySession(session: WorkBuddySession): void {
    this.session = session
    if (!this.writeEncrypted(this.sessionPath, 'session', session)) {
      // keep the session in memory; safeStorage is unavailable on this machine
    }
  }

  private clearSession(): void {
    this.session = null
    this.removeFile(this.sessionPath)
  }

  async refresh(): Promise<WorkBuddyActionResponse> {
    const session = this.matchingSession()
    if (!session) return { ok: false, status: this.getStatus(), error: '尚未登录 WorkBuddy' }
    if (!session.refreshToken) return { ok: false, status: this.getStatus(), error: 'WorkBuddy 未返回刷新令牌，请重新登录' }
    if (!this.clientSecret) return { ok: false, status: this.getStatus(), error: '缺少 WorkBuddy Client Secret' }
    const def = getWorkBuddyProvider(this.config.provider)
    if (!def) return { ok: false, status: this.getStatus(), error: 'WorkBuddy 授权来源无效' }
    try {
      const token = await this.postToken(def.tokenUrl, new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: session.refreshToken,
        client_id: this.config.clientId,
        client_secret: this.clientSecret
      }))
      const accessToken = typeof token.access_token === 'string' ? token.access_token : ''
      if (!accessToken) throw new Error('WorkBuddy 刷新接口未返回访问令牌')
      const next: WorkBuddySession = {
        ...session,
        accessToken,
        refreshToken: typeof token.refresh_token === 'string' ? token.refresh_token : session.refreshToken,
        expiresAt: workBuddyExpiresAt(token.expires_in) ?? session.expiresAt,
        scope: typeof token.scope === 'string' ? token.scope : session.scope,
        updatedAt: new Date().toISOString()
      }
      this.applySession(next)
      return { ok: true, status: this.getStatus(), message: 'WorkBuddy 登录状态已刷新' }
    } catch (error) {
      return { ok: false, status: this.getStatus(), error: error instanceof Error ? error.message : String(error) }
    }
  }

  logout(): WorkBuddyActionResponse {
    this.clearSession()
    return { ok: true, status: this.getStatus(), message: '已退出 WorkBuddy 登录' }
  }
}
