import { Icon } from '../ui'
import type { PublicSettings } from '../../../shared/api'

export type View = 'library' | 'review' | 'map' | 'import' | 'plugins' | 'settings'

export function Sidebar({
  view,
  onNavigate,
  count,
  settings
}: {
  view: View
  onNavigate: (view: View) => void
  count: number
  settings: PublicSettings | null
}) {
  const provider = settings?.provider === 'mock' ? '演示模式' : settings?.provider === 'deepseek' ? 'DeepSeek' : 'OpenAI 兼容'
  return (
    <aside className="sidebar">
      <div className="brand-block">
        <div className="brand-mark">匣</div>
        <div>
          <div className="brand-name">知匣</div>
          <div className="brand-sub">本地知识笔记</div>
        </div>
      </div>

      <nav className="nav" aria-label="主导航">
        <button className={`nav-item ${view === 'library' ? 'active' : ''}`} onClick={() => onNavigate('library')}>
          <Icon name="library" />
          <span>资料库</span>
          <span className="nav-count">{count}</span>
        </button>
        <button className={`nav-item ${view === 'review' ? 'active' : ''}`} onClick={() => onNavigate('review')}>
          <Icon name="review" />
          <span>复习</span>
        </button>
        <button className={`nav-item ${view === 'map' ? 'active' : ''}`} onClick={() => onNavigate('map')}>
          <Icon name="map" />
          <span>知识地图</span>
        </button>
        <button className={`nav-item ${view === 'import' ? 'active' : ''}`} onClick={() => onNavigate('import')}>
          <Icon name="import" />
          <span>导入</span>
        </button>
        <button className={`nav-item ${view === 'plugins' ? 'active' : ''}`} onClick={() => onNavigate('plugins')}>
          <Icon name="plugins" />
          <span>扩展</span>
        </button>
        <button className={`nav-item ${view === 'settings' ? 'active' : ''}`} onClick={() => onNavigate('settings')}>
          <Icon name="settings" />
          <span>设置</span>
        </button>
      </nav>

      <div className="sidebar-foot">
        <div className="local-badge"><span className="dot" />本地优先</div>
        <div className="provider-line">{provider}</div>
        <div className="privacy-line">内容默认只在本机；只有你主动发起的 AI 任务才会联网。</div>
      </div>
    </aside>
  )
}
