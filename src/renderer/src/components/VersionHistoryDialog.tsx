import { useEffect, useState } from 'react'
import type { NotePackageData } from '../../../core/types'
import type { NoteVersion } from '../../../shared/api'
import { formatDate, formatTime } from '../lib'

export function VersionHistoryDialog({
  noteId,
  onClose,
  onRestored,
  onToast
}: {
  noteId: string
  onClose: () => void
  onRestored: (pkg: NotePackageData) => void
  onToast: (kind: 'ok' | 'error' | 'info', message: string) => void
}) {
  const [versions, setVersions] = useState<NoteVersion[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)

  const load = async () => {
    setLoading(true)
    setError('')
    try {
      const result = await window.zhixia.notes.versions(noteId)
      if (!result.ok) {
        setError(result.error ?? '读取历史版本失败')
        setVersions([])
      } else {
        setVersions(result.versions ?? [])
      }
    } catch (err) {
      setError((err as Error).message)
      setVersions([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void load() }, [noteId])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && busy === null) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const restore = async (version: NoteVersion) => {
    if (busy !== null || version.current) return
    if (!window.confirm(`恢复到版本 v${version.revision}？\n\n当前内容会先保留在历史版本中，恢复操作会生成一个新的修订号。`)) return
    setBusy(version.revision)
    setError('')
    try {
      const result = await window.zhixia.notes.restoreVersion(noteId, version.revision)
      if (!result.ok || !result.pkg) {
        setError(result.error ?? '恢复历史版本失败')
        return
      }
      onRestored(result.pkg)
      onToast('ok', `已恢复到 v${version.revision}，当前修订为 v${result.pkg.manifest.revision}`)
      onClose()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="verify-overlay" role="dialog" aria-modal="true" aria-label="历史版本">
      <div className="verify-dialog version-dialog">
        <header className="verify-head">
          <div>
            <div className="eyebrow">历史版本 / VERSIONS</div>
            <h2>回到这个笔记的上一版</h2>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={busy !== null} aria-label="关闭历史版本">×</button>
        </header>
        <p className="verify-note">
          每次保存都会保留一份旧版本。恢复不会删除现在的版本，而是以旧内容生成一个新的修订；最多保留最近 20 份历史。
        </p>
        {error ? <div className="version-error" role="alert">{error}</div> : null}
        {loading && versions === null ? (
          <p className="side-empty">正在读取历史版本…</p>
        ) : (
          <div className="version-list">
            {(versions ?? []).length === 0 ? (
              <p className="side-empty">还没有可恢复的历史版本。保存过一次修改后，这里会出现旧版本。</p>
            ) : (
              (versions ?? []).map((version) => (
                <article key={version.revision} className="version-row">
                  <div className="version-main">
                    <div className="version-title">
                      <strong>v{version.revision}</strong>
                      {version.current ? <span className="pill">当前版本</span> : null}
                    </div>
                    <p title={version.title}>{version.title || '未命名笔记'}</p>
                    <span className="version-date">
                      {formatDate(version.updatedAt)} {formatTime(version.updatedAt)}
                    </span>
                  </div>
                  <button
                    className="btn small"
                    onClick={() => void restore(version)}
                    disabled={busy !== null || version.current}
                  >
                    {version.current ? '当前内容' : busy === version.revision ? '恢复中…' : '恢复此版本'}
                  </button>
                </article>
              ))
            )}
          </div>
        )}
        <footer className="verify-foot">
          <button className="btn" onClick={onClose} disabled={busy !== null}>关闭</button>
        </footer>
      </div>
    </div>
  )
}
