import { useCallback, useEffect, useState } from 'react'
import type { PublicSiteAccount, SiteAccountInput, SiteAccountStorageInfo } from '../../../shared/api'

interface AccountFormState {
  id?: string
  name: string
  host: string
  cookie: string
  userAgent: string
}

const EMPTY_FORM: AccountFormState = { name: '', host: '', cookie: '', userAgent: '' }

type Message = { kind: 'ok' | 'error' | 'info'; text: string }

export function SiteAccountsCard() {
  const [accounts, setAccounts] = useState<PublicSiteAccount[]>([])
  const [storage, setStorage] = useState<SiteAccountStorageInfo | null>(null)
  const [form, setForm] = useState<AccountFormState>(EMPTY_FORM)
  const [revealCookie, setRevealCookie] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<Message | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [nextAccounts, nextStorage] = await Promise.all([
        window.zhixia.siteAccounts.list(),
        window.zhixia.siteAccounts.storage()
      ])
      setAccounts(nextAccounts)
      setStorage(nextStorage)
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const resetForm = () => {
    setForm(EMPTY_FORM)
    setRevealCookie(false)
  }

  const startEdit = (account: PublicSiteAccount) => {
    setForm({
      id: account.id,
      name: account.name,
      host: account.host,
      cookie: '',
      userAgent: account.userAgent ?? ''
    })
    setRevealCookie(false)
    setMessage(null)
  }

  const save = async () => {
    const editing = Boolean(form.id)
    if (!form.name.trim()) {
      setMessage({ kind: 'error', text: '请填写站点名称，例如：知乎' })
      return
    }
    if (!form.host.trim()) {
      setMessage({ kind: 'error', text: '请填写站点域名，例如：www.zhihu.com 或 *.zhihu.com' })
      return
    }
    if (!editing && !form.cookie.trim()) {
      setMessage({ kind: 'error', text: '新账号需要粘贴已登录浏览器的 Cookie' })
      return
    }
    setBusy('save')
    setMessage(null)
    try {
      const input: SiteAccountInput = {
        name: form.name.trim(),
        host: form.host.trim()
      }
      if (form.id) input.id = form.id
      const userAgent = form.userAgent.trim()
      // Editing with an empty value clears the stored User-Agent; creating omits it.
      if (userAgent || editing) input.userAgent = userAgent
      if (form.cookie.trim()) input.cookie = form.cookie.trim()
      const result = await window.zhixia.siteAccounts.upsert(input)
      if (!result.ok) {
        setMessage({ kind: 'error', text: result.error ?? '保存失败' })
        return
      }
      await refresh()
      resetForm()
      setMessage({ kind: 'ok', text: result.message ?? '站点账号已保存' })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const remove = async (account: PublicSiteAccount) => {
    if (
      !window.confirm(
        `删除站点账号“${account.name}”（${account.host}）？保存的 Cookie 会从本机移除，不会删除任何笔记。`
      )
    ) {
      return
    }
    setBusy(`delete-${account.id}`)
    setMessage(null)
    try {
      const result = await window.zhixia.siteAccounts.delete(account.id)
      await refresh()
      if (form.id === account.id) resetForm()
      setMessage({ kind: result.ok ? 'ok' : 'error', text: result.message })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const encrypted = Boolean(storage?.encryptionAvailable && storage?.persistent)
  const storageLabel = !storage
    ? '读取中'
    : encrypted
      ? '已加密保存'
      : !storage.encryptionAvailable
        ? '仅本次会话'
        : '未写入磁盘'

  return (
    <section className="panel settings-panel site-accounts-panel">
      <div className="panel-kicker">站点账号 / SITE ACCOUNTS</div>
      <div className="site-accounts-head">
        <div>
          <h2>让需要登录的页面也能导入</h2>
          <p className="panel-text">
            添加站点账号后，导入网页或整站抓取只会在该站点范围内携带登录 Cookie。Cookie 仅在主进程使用，不会显示在界面、日志或导入结果中。
          </p>
        </div>
        <span className={`site-accounts-state ${encrypted ? 'on' : ''}`}>{storageLabel}</span>
      </div>

      <div className="site-accounts-list">
        {accounts.length === 0 ? (
          <p className="micro-note site-accounts-empty">
            还没有站点账号。不加账号也可以正常导入公开网页；添加后即可导入需要登录的页面。
          </p>
        ) : (
          accounts.map((account) => (
            <div className="site-account-row" key={account.id}>
              <div>
                <strong>{account.name}</strong>
                <div className="micro-note">
                  {account.host} · {account.cookieCount} 个 Cookie
                  {account.userAgent ? ' · 自定义 User-Agent' : ''}
                </div>
              </div>
              <div className="workbuddy-actions">
                <button
                  className="btn small"
                  onClick={() => startEdit(account)}
                  disabled={busy !== null}
                >
                  {form.id === account.id ? '编辑中' : '编辑'}
                </button>
                <button
                  className="btn small ghost"
                  onClick={() => void remove(account)}
                  disabled={busy !== null}
                >
                  {busy === `delete-${account.id}` ? '删除中…' : '删除'}
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="site-accounts-form">
        <div className="panel-kicker">{form.id ? '编辑站点账号' : '添加站点账号'}</div>
        <div className="form-grid">
          <label className="field">
            <span>名称</span>
            <input
              value={form.name}
              onChange={(event) => setForm({ ...form, name: event.target.value })}
              placeholder="例如：知乎"
              autoComplete="off"
            />
          </label>
          <label className="field">
            <span>站点域名（支持 *.example.com）</span>
            <input
              value={form.host}
              onChange={(event) => setForm({ ...form, host: event.target.value })}
              placeholder="www.zhihu.com 或 *.zhihu.com"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        </div>
        <label className="field">
          <span>
            Cookie {form.id ? <em className="key-state">已保存，留空保持不变</em> : null}
          </span>
          <textarea
            className={`site-account-cookie ${revealCookie ? 'reveal' : ''}`}
            rows={3}
            value={form.cookie}
            onChange={(event) => setForm({ ...form, cookie: event.target.value })}
            placeholder={
              form.id
                ? '已保存的 Cookie 不会回显；需要更换时粘贴新的 Cookie'
                : '粘贴浏览器 Network 请求头中的整行 Cookie 值'
            }
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <div className="site-account-cookie-tools">
          <button
            type="button"
            className="btn small ghost"
            onClick={() => setRevealCookie((value) => !value)}
            disabled={busy !== null}
          >
            {revealCookie ? '隐藏输入' : '显示输入'}
          </button>
          <span className="micro-note">
            Cookie 使用密码输入框遮罩；保存后不会回显。
          </span>
        </div>
        <label className="field">
          <span>User-Agent（可选）</span>
          <input
            value={form.userAgent}
            onChange={(event) => setForm({ ...form, userAgent: event.target.value })}
            placeholder="留空使用默认下载 User-Agent"
            autoComplete="off"
            spellCheck={false}
          />
        </label>

        <div className="site-accounts-note">
          <p>
            <strong>如何获取 Cookie：</strong>在浏览器登录目标站点 → 打开 DevTools → Network（网络）→
            刷新页面并点开任意一个请求 → 复制请求头中的 Cookie 值。
          </p>
          <p>
            请只为你本人有权访问的账号和服务使用此功能，不要用它绕过站点权限或付费限制。Cookie 保存在系统安全存储（Electron
            safeStorage）中；若系统不支持加密，则仅保存在本次会话内存中。
          </p>
        </div>

        <p className="micro-note site-accounts-storage" role="status">
          {storage ? storage.message : '正在读取站点账号存储状态…'}
        </p>

        <div className="settings-actions">
          <button className="btn primary" onClick={() => void save()} disabled={busy !== null}>
            {busy === 'save' ? '保存中…' : form.id ? '保存修改' : '添加账号'}
          </button>
          {form.id ? (
            <button
              className="btn"
              onClick={() => {
                resetForm()
                setMessage(null)
              }}
              disabled={busy !== null}
            >
              取消编辑
            </button>
          ) : null}
        </div>
      </div>

      {message ? <div className={`inline-message ${message.kind}`}>{message.text}</div> : null}
    </section>
  )
}
