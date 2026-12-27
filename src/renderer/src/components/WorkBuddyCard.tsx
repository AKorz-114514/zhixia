import { useCallback, useEffect, useState } from 'react'
import type { WorkBuddyProviderId, WorkBuddyStatus } from '../../../shared/api'
import { DEFAULT_WORKBUDDY_REDIRECT_URI, WORKBUDDY_PROVIDERS } from '../../../core/workbuddy'

export function WorkBuddyCard() {
  const [status, setStatus] = useState<WorkBuddyStatus | null>(null)
  const [provider, setProvider] = useState<WorkBuddyProviderId>('workbuddy')
  const [clientId, setClientId] = useState('')
  const [redirectUri, setRedirectUri] = useState(DEFAULT_WORKBUDDY_REDIRECT_URI)
  const [clientSecret, setClientSecret] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null)

  const applyStatus = useCallback((next: WorkBuddyStatus) => {
    setStatus(next)
    setProvider(next.provider)
    setClientId(next.clientId)
    setRedirectUri(next.redirectUri)
  }, [])

  const load = useCallback(async () => {
    try {
      applyStatus(await window.zhixia.workbuddy.status())
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    }
  }, [applyStatus])

  useEffect(() => {
    void load()
  }, [load])

  const save = async (clearSecret = false) => {
    setBusy(clearSecret ? 'clear' : 'save')
    setMessage(null)
    try {
      const result = await window.zhixia.workbuddy.saveConfig({
        provider,
        clientId,
        redirectUri,
        ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
        clearSecret
      })
      if (result.status) applyStatus(result.status)
      if (result.ok) {
        setClientSecret('')
        setMessage({ kind: 'ok', text: result.message ?? 'WorkBuddy 配置已保存' })
      } else {
        setMessage({ kind: 'error', text: result.error ?? '保存失败' })
      }
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const login = async () => {
    setBusy('login')
    setMessage({ kind: 'info', text: '已打开系统浏览器，请完成 WorkBuddy 授权；完成后会自动回到这里。' })
    try {
      const result = await window.zhixia.workbuddy.login()
      if (result.status) applyStatus(result.status)
      setMessage({ kind: result.ok ? 'ok' : 'error', text: result.ok ? result.message ?? 'WorkBuddy 登录成功' : result.error ?? '登录失败' })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const refresh = async () => {
    setBusy('refresh')
    setMessage(null)
    try {
      const result = await window.zhixia.workbuddy.refresh()
      if (result.status) applyStatus(result.status)
      setMessage({ kind: result.ok ? 'ok' : 'error', text: result.ok ? result.message ?? '登录状态已刷新' : result.error ?? '刷新失败' })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const logout = async () => {
    if (!window.confirm('退出 WorkBuddy 登录？知匣会删除本机保存的 WorkBuddy 登录令牌，不影响你的笔记。')) return
    setBusy('logout')
    setMessage(null)
    try {
      const result = await window.zhixia.workbuddy.logout()
      if (result.status) applyStatus(result.status)
      setMessage({ kind: 'ok', text: result.message ?? '已退出 WorkBuddy 登录' })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const def = WORKBUDDY_PROVIDERS[provider]
  const account = status?.profile
  const providerLabel = WORKBUDDY_PROVIDERS[status?.provider ?? provider]?.label ?? 'WorkBuddy'

  return (
    <section className="panel settings-panel workbuddy-panel">
      <div className="panel-kicker">WorkBuddy 连接</div>
      <div className="workbuddy-head">
        <div>
          <h2>把 WorkBuddy 账号连接到知匣</h2>
          <p className="panel-text">
            登录只用于读取 WorkBuddy 公开资料与维护账号状态，不会自动上传笔记或替代模型服务。官方 OAuth 采用机密客户端；知匣不内置任何应用密钥，需使用你在 WorkBuddy 控制台登记的自建应用。
          </p>
        </div>
        <span className={`workbuddy-state ${status?.loggedIn ? 'on' : ''}`}>
          {status?.loggedIn ? (status.expired ? '登录已过期' : '已连接') : '未连接'}
        </span>
      </div>

      {status?.loggedIn && account ? (
        <div className="workbuddy-account">
          <div className="workbuddy-avatar" aria-hidden="true">{account.nickname.slice(0, 1).toUpperCase()}</div>
          <div>
            <strong>{account.nickname}</strong>
            <div className="micro-note">{providerLabel} · 用户标识 {account.subject.slice(0, 12)}{account.subject.length > 12 ? '…' : ''}</div>
            {status.expiresAt ? <div className="micro-note">访问令牌有效期至 {new Date(status.expiresAt).toLocaleString()}</div> : null}
          </div>
          <div className="workbuddy-actions">
            <button className="btn small" onClick={() => void refresh()} disabled={busy !== null}>{busy === 'refresh' ? '刷新中…' : '刷新登录'}</button>
            <button className="btn small ghost" onClick={() => void logout()} disabled={busy !== null}>退出登录</button>
          </div>
        </div>
      ) : (
        <div className="workbuddy-form">
          <label className="field">
            <span>授权来源</span>
            <select value={provider} onChange={(event) => setProvider(event.target.value as WorkBuddyProviderId)}>
              {Object.values(WORKBUDDY_PROVIDERS).map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </select>
            <small className="micro-note">{def.description}</small>
          </label>
          <div className="form-grid">
            <label className="field">
              <span>Client ID</span>
              <input value={clientId} onChange={(event) => setClientId(event.target.value)} placeholder="WorkBuddy 控制台创建的自建应用 Client ID" autoComplete="off" />
            </label>
            <label className="field">
              <span>回调地址（需与控制台登记完全一致）</span>
              <input value={redirectUri} onChange={(event) => setRedirectUri(event.target.value)} placeholder={DEFAULT_WORKBUDDY_REDIRECT_URI} />
            </label>
          </div>
          <label className="field">
            <span>Client Secret {status?.hasClientSecret ? <em className="key-state">已保存</em> : <em className="key-state off">未保存</em>}</span>
            <div className="key-row">
              <input
                type="password"
                value={clientSecret}
                onChange={(event) => setClientSecret(event.target.value)}
                placeholder={status?.hasClientSecret ? '已保存；输入新值可替换' : '仅保存在本机系统安全存储中'}
                autoComplete="off"
              />
              {status?.hasClientSecret ? (
                <button className="btn small ghost" onClick={() => void save(true)} disabled={busy !== null}>清除</button>
              ) : null}
            </div>
          </label>
          <div className="workbuddy-note">
            <p>
              官方文档要求在工作端应用服务器交换授权码；本页实现的是“自带 OAuth 应用”的本机回环登录，需要在你自己的 WorkBuddy 应用中登记上面的回调地址。公开发布版本不应内置共享的 Client Secret。
            </p>
            <a href={def.docsUrl} target="_blank" rel="noreferrer">查看 {def.label} 官方 OAuth 文档</a>
          </div>
          <div className="settings-actions">
            <button className="btn" onClick={() => void save()} disabled={busy !== null || !clientId.trim() || !redirectUri.trim()}>
              {busy === 'save' ? '保存中…' : '保存 WorkBuddy 配置'}
            </button>
            <button className="btn primary" onClick={() => void login()} disabled={busy !== null || !status?.clientId || !status?.hasClientSecret}>
              {busy === 'login' ? '等待浏览器授权…' : '登录 WorkBuddy'}
            </button>
          </div>
        </div>
      )}

      {status?.warning ? <div className="micro-note workbuddy-warning">{status.warning}</div> : null}
      {message ? <div className={`inline-message ${message.kind}`}>{message.text}</div> : null}
    </section>
  )
}
