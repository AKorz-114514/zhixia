import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ImportOptions, ImportResult, ImportSiteOptions, NoteDetail, PublicSettings, SearchResult } from '../../shared/api'
import type { SearchFilters } from '../../core/search'
import type { NotePackageData, NoteType } from '../../core/types'
import { ImportView } from './components/ImportView'
import { ExtensionsView } from './components/ExtensionsView'
import {
  EMPTY_ADVANCED_FILTERS,
  buildSearchFilters,
  countActiveFilters,
  type AdvancedFilterState,
  type SearchSort
} from './components/FilterPanel'
import { LibraryView } from './components/LibraryView'
import { KnowledgeMapView } from './components/KnowledgeMapView'
import { ReaderView } from './components/ReaderView'
import { ReviewView } from './components/ReviewView'
import { SettingsView } from './components/SettingsView'
import { Sidebar, type View } from './components/Sidebar'
import { Icon } from './ui'

type ToastKind = 'ok' | 'error' | 'info'
interface ToastState {
  id: number
  kind: ToastKind
  text: string
}

export default function App() {
  const [view, setView] = useState<View>('library')
  const [settings, setSettings] = useState<PublicSettings | null>(null)
  const [result, setResult] = useState<SearchResult | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<NoteType | 'all'>('all')
  const [advancedFilters, setAdvancedFilters] = useState<AdvancedFilterState>(EMPTY_ADVANCED_FILTERS)
  const [sort, setSort] = useState<SearchSort>('relevance')
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState<NoteDetail | null>(null)
  const [importResults, setImportResults] = useState<ImportResult[]>([])
  const [importing, setImporting] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [bootError, setBootError] = useState<string | null>(null)
  const [toast, setToast] = useState<ToastState | null>(null)
  const toastTimer = useRef<number | null>(null)

  // Derived by value so the search effect only sees a new object when a filter actually changes.
  const searchFilters: SearchFilters | undefined = useMemo(
    () => buildSearchFilters(filter, advancedFilters),
    [filter, advancedFilters]
  )
  const activeFilterCount = useMemo(
    () => countActiveFilters(filter, advancedFilters),
    [filter, advancedFilters]
  )

  const resetFilters = useCallback(() => {
    setFilter('all')
    setAdvancedFilters(EMPTY_ADVANCED_FILTERS)
    setSort('relevance')
  }, [])

  const showToast = useCallback((kind: ToastKind, text: string) => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current)
    setToast({ id: Date.now(), kind, text })
    toastTimer.current = window.setTimeout(() => setToast(null), 4200)
  }, [])

  useEffect(() => {
    if (!window.zhixia) {
      setBootError('没有检测到桌面桥接。请通过“知匣”桌面应用打开，而不是直接访问网页。')
      setLoading(false)
      return
    }
    window.zhixia.settings
      .get()
      .then(setSettings)
      .catch((error: Error) => setBootError(error.message))
    const offNavigate = window.zhixia.app.onNavigate((target) => {
      if (target === 'review') {
        setSelected(null)
        setView('review')
        setRefreshKey((key) => key + 1)
      }
    })
    return () => {
      offNavigate()
      if (toastTimer.current) window.clearTimeout(toastTimer.current)
    }
  }, [])

  useEffect(() => {
    const mode = settings?.theme ?? 'light'
    document.documentElement.dataset.theme = mode
    document.documentElement.style.colorScheme = mode
  }, [settings?.theme])

  useEffect(() => {
    if (!window.zhixia || selected) return
    let cancelled = false
    const timer = window.setTimeout(async () => {
      setLoading(true)
      try {
        const next = await window.zhixia.notes.search({
          query: query.trim(),
          filters: searchFilters,
          sort,
          limit: 100
        })
        if (!cancelled) {
          setResult(next)
          setBootError(null)
        }
      } catch (error) {
        if (!cancelled) setBootError((error as Error).message)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }, query ? 180 : 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [query, searchFilters, sort, refreshKey, selected])

  const refresh = () => setRefreshKey((key) => key + 1)

  const openNote = async (noteId: string) => {
    try {
      const detail = await window.zhixia.notes.get(noteId)
      setSelected(detail)
    } catch (error) {
      showToast('error', (error as Error).message)
    }
  }

  const handleSaved = (pkg: NotePackageData) => {
    setSelected((current) => (current ? { ...current, pkg, warnings: [] } : current))
    refresh()
  }

  const handleDeleted = () => {
    setSelected(null)
    refresh()
  }

  const runFileImport = async (options?: ImportOptions) => {
    if (importing) return
    setImporting(true)
    try {
      const imported = await window.zhixia.notes.importFiles(options)
      if (imported.length > 0) {
        setImportResults((current) => [...imported, ...current].slice(0, 20))
        const okCount = imported.filter((item) => item.ok).length
        const skippedCount = imported.filter((item) => item.skipped).length
        showToast(
          okCount > 0 ? 'ok' : skippedCount > 0 ? 'info' : 'error',
          okCount > 0
            ? `已导入 ${okCount} 篇${skippedCount ? `，跳过 ${skippedCount} 篇重复资料` : ''}，等待你核对`
            : skippedCount > 0
              ? `已跳过 ${skippedCount} 篇重复资料`
              : '导入失败，请查看原因'
        )
        refresh()
      }
    } catch (error) {
      showToast('error', (error as Error).message)
    } finally {
      setImporting(false)
    }
  }

  const runUrlImport = async (url: string, options?: ImportOptions) => {
    if (importing) return
    setImporting(true)
    try {
      const imported = await window.zhixia.notes.importUrl(url, options)
      setImportResults((current) => [imported, ...current].slice(0, 20))
      showToast(imported.ok ? 'ok' : 'error', imported.ok ? '网页已导入，等待你核对' : (imported.error ?? '网页导入失败'))
      refresh()
    } catch (error) {
      showToast('error', (error as Error).message)
    } finally {
      setImporting(false)
    }
  }

  const runSiteImport = async (url: string, options: ImportSiteOptions) => {
    if (importing) return
    setImporting(true)
    try {
      const imported = await window.zhixia.notes.importSite(url, options)
      if (imported.length > 0) {
        setImportResults((current) => [...imported, ...current].slice(0, 20))
        const okCount = imported.filter((item) => item.ok).length
        const skippedCount = imported.filter((item) => item.skipped).length
        showToast(
          okCount > 0 ? 'ok' : 'error',
          okCount > 0
            ? `网站抓取完成：导入 ${okCount} 篇${skippedCount ? `，跳过 ${skippedCount} 篇重复资料` : ''}`
            : `网站抓取失败：${imported.find((item) => item.error)?.error ?? '请查看原因'}`
        )
        refresh()
      }
    } catch (error) {
      showToast('error', (error as Error).message)
    } finally {
      setImporting(false)
    }
  }

  const navigate = (next: View) => {
    setSelected(null)
    setView(next)
    setRefreshKey((key) => key + 1)
  }

  return (
    <div className="app-root">
      <Sidebar view={view} onNavigate={navigate} count={result?.total ?? 0} settings={settings} />
      <div className="app-main">
        {bootError ? (
          <div className="boot-error" role="alert">
            <Icon name="warning" />
            <div>
              <strong>应用启动遇到问题</strong>
              <span>{bootError}</span>
            </div>
          </div>
        ) : null}
        {view === 'library' ? (
          <LibraryView
            result={result}
            loading={loading}
            query={query}
            onQuery={setQuery}
            filter={filter}
            onFilter={setFilter}
            advancedFilters={advancedFilters}
            onAdvancedFilters={setAdvancedFilters}
            sort={sort}
            onSortChange={setSort}
            activeFilterCount={activeFilterCount}
            onResetFilters={resetFilters}
            onOpen={(noteId) => void openNote(noteId)}
            onImportFiles={() => void runFileImport()}
            onGoImport={() => navigate('import')}
            onToast={showToast}
            importing={importing}
          />
        ) : view === 'review' ? (
          <ReviewView
            onOpen={(noteId) => void openNote(noteId)}
            onToast={showToast}
          />
        ) : view === 'map' ? (
          <KnowledgeMapView
            onOpen={(noteId) => void openNote(noteId)}
            onGoImport={() => navigate('import')}
          />
        ) : view === 'import' ? (
          <ImportView
            settings={settings}
            results={importResults}
            importing={importing}
            onImportFiles={(options) => void runFileImport(options)}
            onImportUrl={(url, options) => void runUrlImport(url, options)}
            onImportSite={(url, options) => void runSiteImport(url, options)}
            onOpen={(noteId) => void openNote(noteId)}
          />
        ) : view === 'plugins' ? (
          <ExtensionsView
            onOpen={(noteId) => void openNote(noteId)}
            onToast={showToast}
          />
        ) : (
          <SettingsView settings={settings} onChange={setSettings} />
        )}
      </div>
      {selected ? (
        <div className="reader-overlay">
          <ReaderView
            note={selected}
            onBack={() => setSelected(null)}
            onSaved={handleSaved}
            onDeleted={handleDeleted}
            onToast={showToast}
            onOpenNote={(noteId) => void openNote(noteId)}
          />
        </div>
      ) : null}
      {toast ? (
        <div key={toast.id} className={`toast ${toast.kind}`} role="status">
          <Icon name={toast.kind === 'ok' ? 'check' : toast.kind === 'error' ? 'warning' : 'spark'} size={16} />
          <span>{toast.text}</span>
        </div>
      ) : null}
    </div>
  )
}
