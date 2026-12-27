export type WorkBuddyProvider = 'workbuddy' | 'workbuddy-code'

export interface WorkBuddyProviderDefinition {
  id: WorkBuddyProvider
  label: string
  description: string
  authorizeUrl: string
  tokenUrl: string
  userInfoUrl: string
  userInfoMethod: 'GET' | 'POST'
  scope: string
  docsUrl: string
  notes: string
}

export const WORKBUDDY_PROVIDERS: Record<WorkBuddyProvider, WorkBuddyProviderDefinition> = {
  workbuddy: {
    id: 'workbuddy',
    label: 'WorkBuddy 开放平台',
    description: '通用 WorkBuddy 账号；需要先申请第三方应用并审核通过。',
    authorizeUrl: 'https://www.workbuddy.cn/openapi/v2/authorize',
    tokenUrl: 'https://www.workbuddy.cn/openapi/v2/token',
    userInfoUrl: 'https://www.workbuddy.cn/openapi/v2/user/profile',
    userInfoMethod: 'GET',
    scope: 'user.profile.readable',
    docsUrl: 'https://open.workbuddy.cn/docs/third-party-app',
    notes: '官方要求用应用密钥在服务端交换授权码；桌面端只适合自带 OAuth 应用凭据的自建场景。回环地址是否可登记以开放平台控制台为准。'
  },
  'workbuddy-code': {
    id: 'workbuddy-code',
    label: 'WorkBuddy Code',
    description: 'WorkBuddy Code（原 CodeBuddy）账号；使用 OIDC 登录。',
    authorizeUrl: 'https://tencent.sso.copilot.tencent.com/authorize',
    tokenUrl: 'https://copilot.tencent.com/oauth2/token',
    userInfoUrl: 'https://copilot.tencent.com/oauth2/userinfo',
    userInfoMethod: 'POST',
    scope: 'openid',
    docsUrl: 'https://www.workbuddy.cn/apiDocs/open-platform.html',
    notes: '官方示例使用 http://localhost 回环回调；当前手册与示例的授权地址不同，若登录失败可在文档中核对后在控制台登记的回调地址。'
  }
}

export const DEFAULT_WORKBUDDY_PROVIDER: WorkBuddyProvider = 'workbuddy'
export const DEFAULT_WORKBUDDY_REDIRECT_URI = 'http://127.0.0.1:53682/callback'

export function isWorkBuddyProvider(value: unknown): value is WorkBuddyProvider {
  return value === 'workbuddy' || value === 'workbuddy-code'
}

export function getWorkBuddyProvider(value: unknown): WorkBuddyProviderDefinition | null {
  return isWorkBuddyProvider(value) ? WORKBUDDY_PROVIDERS[value] : null
}

/** Only loopback HTTP redirect URLs are accepted by the credential flow. */
export function validateWorkBuddyRedirectUri(raw: string): { ok: true; url: URL } | { ok: false; error: string } {
  const text = raw.trim()
  if (!text) return { ok: false, error: '请填写回调地址' }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { ok: false, error: '回调地址不是有效的 URL' }
  }
  if (url.protocol !== 'http:') return { ok: false, error: '回调地址必须使用 http:// 回环地址' }
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    return { ok: false, error: '回调地址的主机必须是 127.0.0.1 或 localhost' }
  }
  if (url.username || url.password) return { ok: false, error: '回调地址不能包含用户名或密码' }
  if (url.hash) return { ok: false, error: '回调地址不能包含片段（#）' }
  const port = Number(url.port)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { ok: false, error: '回调地址必须使用 1024–65535 之间的固定端口' }
  }
  if (!url.pathname || url.pathname === '/') {
    return { ok: false, error: '回调地址需要包含明确路径，例如 /callback' }
  }
  return { ok: true, url }
}

export function buildWorkBuddyAuthorizeUrl(
  provider: WorkBuddyProviderDefinition,
  input: { clientId: string; redirectUri: string; state: string }
): string {
  const url = new URL(provider.authorizeUrl)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', input.clientId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('scope', provider.scope)
  url.searchParams.set('state', input.state)
  return url.toString()
}

export function workBuddyExpiresAt(expiresIn: unknown, now = Date.now()): string | undefined {
  const seconds = typeof expiresIn === 'number' ? expiresIn : Number(expiresIn)
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined
  return new Date(now + seconds * 1000).toISOString()
}
