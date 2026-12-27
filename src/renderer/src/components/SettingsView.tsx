import { useEffect, useState } from 'react'
import type {
  ProviderKind,
  PublicSettings,
  ReasoningEffort,
  SaveSettingsInput,
  SkillInfo,
  ThemeMode,
  UsageReport
} from '../../../shared/api'
import { Icon } from '../ui'
import { isInsecureApiBaseUrl } from '../../../core/ai/provider'
import { WorkBuddyCard } from './WorkBuddyCard'
import { SiteAccountsCard } from './SiteAccountsCard'

export function SettingsView({
  settings,
  onChange
}: {
  settings: PublicSettings | null
  onChange: (next: PublicSettings) => void
}) {
  const [provider, setProvider] = useState<ProviderKind>('mock')
  const [baseUrl, setBaseUrl] = useState('https://api.deepseek.com')
  const [model, setModel] = useState('deepseek-flash')
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('auto')
  const [theme, setTheme] = useState<ThemeMode>('light')
  const [apiKey, setApiKey] = useState('')
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null)
  const [suggestHttp, setSuggestHttp] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [budget, setBudget] = useState('0')
  const [usage, setUsage] = useState<UsageReport | null>(null)
  const [skills, setSkills] = useState<SkillInfo[]>([])
  const [skillDrafts, setSkillDrafts] = useState<Record<string, string>>({})
  const [usageBusy, setUsageBusy] = useState<string | null>(null)

  useEffect(() => {
    if (!settings) return
    setProvider(settings.provider)
    setBaseUrl(settings.baseUrl)
    setModel(settings.model)
    setReasoningEffort(settings.reasoningEffort ?? (settings.provider === 'openai' ? 'low' : 'auto'))
    setTheme(settings.theme)
    setBudget(String(settings.dailyBudgetUsd ?? 0))
  }, [settings])

  useEffect(() => {
    let alive = true
    void Promise.all([window.zhixia.settings.usage(), window.zhixia.settings.skills()])
      .then(([report, list]) => {
        if (!alive) return
        setUsage(report)
        setSkills(list)
        setSkillDrafts(Object.fromEntries(list.map((skill) => [skill.id, skill.override])))
      })
      .catch((error) => {
        if (alive) setMessage({ kind: 'error', text: (error as Error).message })
      })
    return () => {
      alive = false
    }
  }, [])

  const refreshUsage = async () => {
    setUsage(await window.zhixia.settings.usage())
  }

  const saveBudget = async () => {
    setUsageBusy('budget')
    setMessage(null)
    try {
      const next = await window.zhixia.settings.saveUsageSettings({
        dailyBudgetUsd: Number(budget) || 0
      })
      onChange(next)
      await refreshUsage()
      setMessage({ kind: 'ok', text: '每日 AI 预算已保存' })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setUsageBusy(null)
    }
  }

  const clearUsage = async () => {
    if (!window.confirm('清空本地用量记录？它不会删除任何笔记，只会重置费用与调用统计。')) return
    setUsageBusy('clear')
    setMessage(null)
    try {
      const next = await window.zhixia.settings.clearUsage()
      setUsage(next)
      setMessage({ kind: 'ok', text: '本地用量记录已清空' })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setUsageBusy(null)
    }
  }

  const saveSkill = async (id: string) => {
    setUsageBusy(`skill-${id}`)
    setMessage(null)
    try {
      const list = await window.zhixia.settings.saveSkillOverride(id, skillDrafts[id] ?? '')
      setSkills(list)
      setSkillDrafts(Object.fromEntries(list.map((skill) => [skill.id, skill.override])))
      setMessage({ kind: 'ok', text: 'Skills 参数已保存，后续 AI 调用生效' })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setUsageBusy(null)
    }
  }

  const resetSkill = async (id: string) => {
    setUsageBusy(`skill-${id}`)
    setMessage(null)
    try {
      const list = await window.zhixia.settings.resetSkillOverride(id)
      setSkills(list)
      setSkillDrafts(Object.fromEntries(list.map((skill) => [skill.id, skill.override])))
      setMessage({ kind: 'ok', text: '已恢复内置默认 Prompt' })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setUsageBusy(null)
    }
  }

  if (!settings) {
    return <div className="page"><div className="loading-block">正在读取设置…</div></div>
  }

  const input: SaveSettingsInput = { provider, baseUrl, model, reasoningEffort, theme }

  const saveSettings = async () => {
    setBusy('save')
    setMessage(null)
    try {
      const next = await window.zhixia.settings.save(input)
      onChange(next)
      setMessage({ kind: 'ok', text: '设置已保存' })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const test = async (baseUrlOverride?: string) => {
    const target = baseUrlOverride ? { ...input, baseUrl: baseUrlOverride } : input
    setBusy('test')
    setMessage(null)
    setSuggestHttp(false)
    try {
      const result = await window.zhixia.settings.test(target)
      setMessage({ kind: result.ok ? 'ok' : 'error', text: result.message })
      setSuggestHttp(
        !result.ok &&
        provider === 'openai' &&
        /^https:\/\//i.test(target.baseUrl) &&
        result.message.includes('http://')
      )
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const saveKey = async () => {
    if (!apiKey.trim()) {
      setMessage({ kind: 'error', text: '请先输入 API Key' })
      return
    }
    setBusy('key')
    setMessage(null)
    try {
      const result = await window.zhixia.settings.saveKey(apiKey)
      const next = await window.zhixia.settings.get()
      onChange(next)
      setApiKey('')
      setMessage({ kind: result.ok ? 'ok' : 'error', text: result.message })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const clearKey = async () => {
    setBusy('key')
    setMessage(null)
    try {
      const result = await window.zhixia.settings.clearKey()
      const next = await window.zhixia.settings.get()
      onChange(next)
      setMessage({ kind: 'ok', text: result.message })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const rebuild = async () => {
    setBusy('rebuild')
    setMessage(null)
    try {
      const result = await window.zhixia.notes.rebuildIndex()
      setMessage({ kind: result.ok ? 'ok' : 'error', text: result.ok ? `索引已重建，共 ${result.count} 篇笔记` : (result.error ?? '重建失败') })
    } catch (error) {
      setMessage({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const changeProvider = (value: ProviderKind) => {
    setProvider(value)
    if (value === 'deepseek') {
      setBaseUrl('https://api.deepseek.com')
      setModel('deepseek-flash')
      setReasoningEffort('auto')
    } else if (value === 'openai') {
      setBaseUrl('https://api.openai.com/v1')
      setModel('gpt-4.1-mini')
      setReasoningEffort('low')
    } else {
      setBaseUrl('https://api.deepseek.com')
      setModel('mock')
      setReasoningEffort('auto')
    }
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <div className="eyebrow">设置 / SETTINGS</div>
          <h1>让工具适应你的节奏。</h1>
          <p className="lede">模型、密钥与本地数据都只由你控制；知匣默认不联网。</p>
        </div>
      </header>

      {message ? <div className={`inline-message ${message.kind}`}>{message.text}</div> : null}

      <div className="settings-grid">
        <section className="panel settings-panel">
          <div className="panel-kicker">模型服务</div>
          <h2>选择整理方式</h2>
          <div className="provider-options">
            <label className={`provider-option ${provider === 'mock' ? 'selected' : ''}`}>
              <input type="radio" name="provider" value="mock" checked={provider === 'mock'} onChange={() => changeProvider('mock')} />
              <span>
                <strong>演示模式</strong>
                <small>不联网，生成可编辑的示例整理稿，适合先走通本地流程。</small>
              </span>
            </label>
            <label className={`provider-option ${provider === 'deepseek' ? 'selected' : ''}`}>
              <input type="radio" name="provider" value="deepseek" checked={provider === 'deepseek'} onChange={() => changeProvider('deepseek')} />
              <span>
                <strong>DeepSeek</strong>
                <small>P0 默认的真实模型通道；需要你自己的 API Key。</small>
              </span>
            </label>
            <label className={`provider-option ${provider === 'openai' ? 'selected' : ''}`}>
              <input type="radio" name="provider" value="openai" checked={provider === 'openai'} onChange={() => changeProvider('openai')} />
              <span>
                <strong>OpenAI 兼容</strong>
                <small>任何兼容 /chat/completions 的服务；Base URL 与模型名由你填写。</small>
              </span>
            </label>
          </div>

          <div className="form-grid">
            <label className="field">
              <span>Base URL</span>
              <input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} disabled={provider === 'mock'} />
            </label>
            <label className="field">
              <span>模型</span>
              <input value={model} onChange={(event) => setModel(event.target.value)} disabled={provider === 'mock'} />
            </label>
          </div>
          <label className="field">
            <span>推理强度（兼容中转模型）</span>
            <select
              value={reasoningEffort}
              onChange={(event) => setReasoningEffort(event.target.value as ReasoningEffort)}
              disabled={provider === 'mock'}
            >
              <option value="auto">自动（不传参）</option>
              <option value="low">低（适合快速问答，推荐中转）</option>
              <option value="medium">中</option>
              <option value="high">高</option>
            </select>
            <p className="micro-note">部分 OpenAI 兼容中转会把全部输出预算用于隐藏推理，导致返回空内容或超时；“低”可显著降低耗时与费用，任务复杂时可调高。</p>
          </label>
          <div className="field">
            <span>API Key {settings.hasKey ? <em className="key-state">已保存</em> : <em className="key-state off">未保存</em>}</span>
            <div className="key-row">
              <input
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={settings.hasKey ? '已保存；输入新值可替换' : provider === 'mock' ? '演示模式不需要 Key' : '粘贴你的 API Key'}
                autoComplete="off"
                aria-label="API Key"
              />
              <button className="btn small" onClick={saveKey} disabled={busy !== null || !apiKey.trim()}>
                {busy === 'key' ? '保存中…' : '保存 Key'}
              </button>
              {settings.hasKey ? (
                <button className="btn small ghost" onClick={clearKey} disabled={busy !== null}>清除</button>
              ) : null}
            </div>
            <p className="micro-note">Key 会优先使用系统安全存储加密；若系统不支持，则只保留在本次会话内存中。</p>
            {provider !== 'mock' && isInsecureApiBaseUrl(baseUrl) ? (
              <p className="micro-note insecure-url-note" role="status">
                当前 Base URL 使用 HTTP，API Key 会以明文经过网络。仅建议用于你信任的本地或自建中转。
              </p>
            ) : null}
            <div className="field theme-field">
              <span>界面主题</span>
              <div className="theme-options" role="radiogroup" aria-label="界面主题">
                <label className={`theme-option ${theme === 'light' ? 'selected' : ''}`}>
                  <input type="radio" name="theme" checked={theme === 'light'} onChange={() => setTheme('light')} />
                  <span>纸色浅色</span>
                </label>
                <label className={`theme-option ${theme === 'dark' ? 'selected' : ''}`}>
                  <input type="radio" name="theme" checked={theme === 'dark'} onChange={() => setTheme('dark')} />
                  <span>墨色深色</span>
                </label>
              </div>
            </div>
          </div>

          <div className="settings-actions">
            <button className="btn primary" onClick={saveSettings} disabled={busy !== null}>
              {busy === 'save' ? '保存中…' : '保存设置'}
            </button>
            <button className="btn" onClick={() => void test()} disabled={busy !== null}>
              {busy === 'test' ? '测试中…' : '测试连接'}
            </button>
            {suggestHttp ? (
              <button
                className="btn ghost"
                onClick={() => {
                  const next = baseUrl.replace(/^https:\/\//i, 'http://')
                  setBaseUrl(next)
                  void test(next)
                }}
                disabled={busy !== null}
              >
                改用 HTTP 重试
              </button>
            ) : null}
          </div>
        </section>

        <section className="panel settings-panel">
          <div className="panel-kicker">本地数据</div>
          <h2>你的笔记放在哪里</h2>
          <div className="path-box">
            <span className="path-label">资料</span>
            <code>{settings.libraryDir}</code>
            <button className="btn small" onClick={() => void window.zhixia.app.openLibraryDir()}>打开</button>
          </div>
          <div className="path-box">
            <span className="path-label">索引 / 配置</span>
            <code>{settings.dataDir}</code>
            <button className="btn small" onClick={() => void window.zhixia.app.openDataDir()}>打开</button>
          </div>
          <p className="panel-text">
            每篇笔记都是一个独立的 <code>.not</code> 文件，正文、标签、来源与图片都在包内。SQLite 只是可重建的检索索引。
          </p>
          <button className="btn" onClick={rebuild} disabled={busy !== null}>
            {busy === 'rebuild' ? '正在重建…' : '重建检索索引'}
          </button>
          <div className="security-note">
            <Icon name="check" />
            <div>
              <strong>本地优先的边界</strong>
              <p>默认不上传笔记。只有你点击导入/整理，或测试模型连接时，资料才会发往你配置的服务商。</p>
            </div>
          </div>
        </section>
      </div>

      <WorkBuddyCard />

      <SiteAccountsCard />

      <section className="panel settings-panel usage-panel">
        <div className="panel-kicker">用量与预算</div>
        <h2>让每一次 AI 调用都看得见</h2>
        <p className="panel-text">
          费用按 DeepSeek 高峰列表价保守估算；未知模型只记次数、不猜价格。预算只约束本应用的估算用量，真实账单以服务商为准。
        </p>
        <div className="usage-grid">
          <div className="usage-card">
            <span>今日估算费用</span>
            <strong>${(usage?.summary.todayCostUsd ?? 0).toFixed(4)}</strong>
            <small>{usage?.summary.todayCalls ?? 0} 次调用 · {usage?.summary.todayTokens ?? 0} tokens</small>
          </div>
          <div className="usage-card">
            <span>累计估算费用</span>
            <strong>${(usage?.summary.totalCostUsd ?? 0).toFixed(4)}</strong>
            <small>{usage?.summary.totalCalls ?? 0} 次调用 · {usage?.summary.unknownCostCalls ?? 0} 次价格未知</small>
          </div>
          <div className="usage-card">
            <span>缓存命中 tokens</span>
            <strong>{(usage?.summary.cacheHitTokens ?? 0).toLocaleString()}</strong>
            <small>命中越多，输入费用越低</small>
          </div>
          <label className="field usage-budget">
            <span>每日预算（USD，0 表示不限）</span>
            <div className="key-row">
              <input
                type="number"
                min="0"
                step="0.1"
                value={budget}
                onChange={(event) => setBudget(event.target.value)}
                aria-label="每日 AI 预算"
              />
              <button className="btn small" onClick={() => void saveBudget()} disabled={usageBusy !== null}>
                {usageBusy === 'budget' ? '保存中…' : '保存预算'}
              </button>
            </div>
          </label>
        </div>
        <div className="usage-actions">
          <button className="btn small ghost" onClick={() => void refreshUsage()} disabled={usageBusy !== null}>刷新</button>
          <button className="btn small ghost" onClick={() => void clearUsage()} disabled={usageBusy !== null}>清空用量记录</button>
        </div>
        {usage && usage.events.length > 0 ? (
          <div className="usage-events" aria-label="最近 AI 用量">
            {usage.events.slice(0, 8).map((event) => (
              <div className="usage-event" key={event.id}>
                <span className="usage-event-kind">{event.kind === 'chat' ? '对话' : event.kind === 'ocr' ? 'OCR' : 'ASR'}</span>
                <span className="usage-event-name">{event.operation ?? event.model ?? event.provider}</span>
                <span className="usage-event-meta">{event.totalTokens ? `${event.totalTokens} tok` : event.units ? `${event.units} ${event.kind === 'ocr' ? '页' : 'ms'}` : ''}</span>
                <span className="usage-event-cost">{event.costUsd === null ? '价格未知' : `$${event.costUsd.toFixed(4)}`}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="micro-note">还没有用量记录。执行一次 AI 整理、核验或测验后会出现在这里。</p>
        )}
      </section>

      <section className="panel settings-panel skills-panel">
        <div className="panel-kicker">内置 Skills</div>
        <h2>提示词可查看，也可补充</h2>
        <p className="panel-text">
          内置 Skill 随版本更新。高级用户可以查看原始 Prompt，并追加自己的整理/核验/出题要求；安全与真实性规则不可被覆盖。
        </p>
        <div className="skill-list">
          {skills.map((skill) => (
            <div className="skill-card" key={skill.id}>
              <div className="skill-card-head">
                <div>
                  <strong>{skill.name}</strong>
                  <code>{skill.id} · v{skill.version}</code>
                </div>
                <span className="skill-state">{skill.override ? '已自定义' : '内置默认'}</span>
              </div>
              <p>{skill.description}</p>
              <details>
                <summary>查看内置 Prompt</summary>
                <pre>{skill.prompt}</pre>
              </details>
              <label className="field">
                <span>追加到内置 Prompt 的补充说明（最多 2000 字）</span>
                <textarea
                  rows={3}
                  value={skillDrafts[skill.id] ?? ''}
                  onChange={(event) => setSkillDrafts((drafts) => ({ ...drafts, [skill.id]: event.target.value }))}
                  placeholder={skill.override ? '当前已自定义；修改后点击保存' : '例如：整理时优先保留原文中的数字、日期和公式'}
                />
              </label>
              <div className="skill-actions">
                <button className="btn small" onClick={() => void saveSkill(skill.id)} disabled={usageBusy !== null}>
                  {usageBusy === `skill-${skill.id}` ? '保存中…' : '保存补充说明'}
                </button>
                <button className="btn small ghost" onClick={() => void resetSkill(skill.id)} disabled={usageBusy !== null || !skill.override}>
                  恢复默认
                </button>
              </div>
            </div>
          ))}
          {skills.length === 0 ? <p className="micro-note">正在读取内置 Skills…</p> : null}
        </div>
      </section>
    </div>
  )
}
