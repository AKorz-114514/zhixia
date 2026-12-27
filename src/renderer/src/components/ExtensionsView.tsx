import { useCallback, useEffect, useMemo, useState } from 'react'
import type { NoteSummary, PluginListResponse, PluginRunResponse, PluginSummary } from '../../../shared/api'

type PluginCommand = PluginSummary['commands'][number]

export function ExtensionsView({
  onOpen,
  onToast
}: {
  onOpen: (noteId: string) => void
  onToast: (kind: 'ok' | 'error' | 'info', text: string) => void
}) {
  const [list, setList] = useState<PluginListResponse | null>(null)
  const [notes, setNotes] = useState<NoteSummary[]>([])
  const [selectedNoteId, setSelectedNoteId] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [result, setResult] = useState<{ plugin: PluginSummary; command: PluginCommand; response: PluginRunResponse } | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [pluginsResult, noteResult] = await Promise.all([
        window.zhixia.plugins.list(),
        window.zhixia.notes.list()
      ])
      setList(pluginsResult)
      const nextNotes = noteResult.hits.map((hit) => hit.note)
      setNotes(nextNotes)
      setSelectedNoteId((current) => (current && nextNotes.some((note) => note.id === current) ? current : nextNotes[0]?.id ?? ''))
    } catch (error) {
      onToast('error', (error as Error).message)
    } finally {
      setLoading(false)
    }
  }, [onToast])

  useEffect(() => {
    void load()
  }, [load])

  const hasExamples = useMemo(() => list?.plugins.some((plugin) => plugin.id === 'word-count') ?? false, [list])

  const installExample = async () => {
    setBusy('install')
    try {
      const installed = await window.zhixia.plugins.installExample()
      if (!installed.ok) {
        onToast('error', installed.error ?? '安装示例插件失败')
        return
      }
      onToast('ok', installed.installed ? '示例插件已安装，可在下方直接运行' : '示例插件已经安装过了')
      await load()
    } catch (error) {
      onToast('error', (error as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const openDir = async () => {
    try {
      const opened = await window.zhixia.plugins.openDir()
      if (!opened.ok) onToast('error', opened.error ?? '无法打开插件目录')
    } catch (error) {
      onToast('error', (error as Error).message)
    }
  }

  const run = async (plugin: PluginSummary, command: PluginCommand) => {
    if (command.needsNote && !selectedNoteId) {
      onToast('info', '请先选择一篇笔记，再运行需要笔记上下文的插件')
      return
    }
    const key = `${plugin.id}:${command.id}`
    setBusy(key)
    setResult(null)
    try {
      const response = await window.zhixia.plugins.run(plugin.id, command.id, selectedNoteId || undefined)
      setResult({ plugin, command, response })
      if (response.ok) {
        onToast('ok', response.createdNoteId
          ? '插件已创建一篇新笔记'
          : response.appended
            ? '插件内容已追加并保存为新版本'
            : response.message ?? '插件执行完成')
        if (response.createdNoteId || response.appended) await load()
      } else {
        onToast('error', response.error ?? '插件执行失败')
      }
    } catch (error) {
      onToast('error', (error as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const copyOutput = async () => {
    const text = result?.response.output || result?.response.message || ''
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      onToast('ok', '已复制插件输出')
    } catch {
      onToast('error', '无法复制，请手动选择上方文本')
    }
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <div className="eyebrow">扩展 / EXTENSIONS</div>
          <h1>让知匣按你的方式生长。</h1>
          <p className="lede">插件在本机运行，只在明确点击命令时执行。公开 API 见仓库文档，安装前请确认来源可信。</p>
        </div>
        <div className="head-actions">
          <button className="btn small ghost" onClick={() => void load()} disabled={loading || busy !== null}>刷新</button>
          <button className="btn small ghost" onClick={() => void openDir()}>打开插件目录</button>
          {!hasExamples ? (
            <button className="btn small" onClick={() => void installExample()} disabled={busy !== null}>
              {busy === 'install' ? '安装中…' : '安装示例插件'}
            </button>
          ) : null}
        </div>
      </header>

      <section className="panel plugin-scope-panel">
        <div>
          <div className="panel-kicker">笔记上下文</div>
          <h2>选择插件要使用的笔记</h2>
          <p className="panel-text">需要笔记上下文的插件会读取所选笔记的标题、来源元数据和正文块。插件只能通过知匣返回结果，不能直接写入笔记库。</p>
        </div>
        <label className="field plugin-note-field">
          <span>当前笔记（{notes.length} 篇可选）</span>
          <select value={selectedNoteId} onChange={(event) => setSelectedNoteId(event.target.value)} disabled={notes.length === 0}>
            {notes.length === 0 ? <option value="">资料库里还没有笔记</option> : null}
            {notes.map((note) => (
              <option key={note.id} value={note.id}>{note.title}</option>
            ))}
          </select>
        </label>
      </section>

      <section className="panel plugin-security-note">
        <strong>插件安全边界</strong>
        <p>插件是本地执行的第三方代码，拥有当前 Windows 用户的权限。知匣不会自动启动插件，也不会把 API Key 通过环境变量传给插件；请只安装你信任的插件。需要联网或读写其他文件的能力由插件自身代码决定，请自行审查。</p>
      </section>

      {list && list.warnings.length > 0 ? (
        <section className="inline-message error" role="status">
          {list.warnings.map((warning) => <div key={warning}>{warning}</div>)}
        </section>
      ) : null}

      {loading ? (
        <div className="empty-state compact"><p>正在读取插件目录…</p></div>
      ) : list?.plugins.length ? (
        <div className="plugin-grid">
          {list.plugins.map((plugin) => (
            <section className="panel plugin-card" key={plugin.id}>
              <header className="plugin-card-head">
                <div>
                  <div className="panel-kicker">插件</div>
                  <h2>{plugin.name}</h2>
                  <div className="plugin-meta">{plugin.id} · v{plugin.version}{plugin.author ? ` · ${plugin.author}` : ''}</div>
                </div>
                {plugin.homepage ? (
                  <a className="plugin-link" href={plugin.homepage} target="_blank" rel="noreferrer">主页</a>
                ) : null}
              </header>
              <p className="panel-text">{plugin.description}</p>
              <div className="plugin-command-list">
                {plugin.commands.map((command) => (
                  <div className="plugin-command" key={command.id}>
                    <div>
                      <strong>{command.title}</strong>
                      {command.description ? <small>{command.description}</small> : null}
                      {command.needsNote ? <em>需要笔记上下文</em> : null}
                    </div>
                    <button
                      className="btn small"
                      onClick={() => void run(plugin, command)}
                      disabled={busy !== null || (command.needsNote && !selectedNoteId)}
                    >
                      {busy === `${plugin.id}:${command.id}` ? '运行中…' : '运行'}
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <h2>还没有安装插件</h2>
          <p>插件是数据目录下 <code>plugins/&lt;id&gt;/</code> 的独立文件夹，包含公开的 <code>plugin.json</code> 入口清单。可以先安装示例插件，或把社区插件复制进插件目录。</p>
          <div className="empty-actions">
            <button className="btn primary" onClick={() => void installExample()} disabled={busy !== null}>
              {busy === 'install' ? '安装中…' : '安装示例插件'}
            </button>
            <button className="btn ghost" onClick={() => void openDir()}>打开插件目录</button>
          </div>
        </div>
      )}

      {result ? (
        <section className={`panel plugin-result ${result.response.ok ? '' : 'failed'}`}>
          <div className="plugin-result-head">
            <div>
              <div className="panel-kicker">执行结果</div>
              <h2>{result.plugin.name} · {result.command.title}</h2>
            </div>
            <div className="head-actions">
              {result.response.createdNoteId ? (
                <button className="btn small" onClick={() => onOpen(result.response.createdNoteId!)}>打开新笔记</button>
              ) : result.response.appended && selectedNoteId ? (
                <button className="btn small" onClick={() => onOpen(selectedNoteId)}>打开笔记</button>
              ) : null}
              {result.response.output || result.response.message ? (
                <button className="btn small ghost" onClick={() => void copyOutput()}>复制输出</button>
              ) : null}
            </div>
          </div>
          {result.response.ok ? (
            <>
              {result.response.message ? <p className="panel-text">{result.response.message}</p> : null}
              {result.response.output ? <pre className="plugin-output">{result.response.output}</pre> : null}
              {result.response.createdNoteId ? <p className="micro-note">已创建新笔记，原笔记未改变。</p> : null}
              {result.response.appended ? <p className="micro-note">已将输出追加到所选笔记，并保存为新版本。</p> : null}
              {result.response.clipboard ? <p className="micro-note">输出已写入系统剪贴板。</p> : null}
            </>
          ) : (
            <div className="inline-message error">{result.response.error ?? '插件执行失败'}</div>
          )}
        </section>
      ) : null}
    </div>
  )
}
