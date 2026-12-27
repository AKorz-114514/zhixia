import { useMemo, useState } from 'react'
import type { ImportOptions, ImportResult, PublicSettings } from '../../../shared/api'
import { Icon, Spinner } from '../ui'

export function ImportView({
  settings,
  results,
  importing,
  onImportFiles,
  onImportUrl,
  onImportSite,
  onOpen
}: {
  settings: PublicSettings | null
  results: ImportResult[]
  importing: boolean
  onImportFiles: (options?: ImportOptions) => void
  onImportUrl: (url: string, options?: ImportOptions) => void
  onImportSite: (url: string, options: { maxPages: number; maxDepth: number } & ImportOptions) => void
  onOpen: (noteId: string) => void
}) {
  const [url, setUrl] = useState('')
  const [siteMode, setSiteMode] = useState(false)
  const [maxPages, setMaxPages] = useState(10)
  const [maxDepth, setMaxDepth] = useState(1)
  const [parseMode, setParseMode] = useState<NonNullable<ImportOptions['parseMode']>>('auto')
  const [ocrEngine, setOcrEngine] = useState<NonNullable<ImportOptions['ocrEngine']>>('auto')
  const [ocrPages, setOcrPages] = useState('')
  const [maxAiChars, setMaxAiChars] = useState('')
  const providerLabel = settings?.provider === 'mock' ? '演示模式（不联网）' : settings?.provider === 'deepseek' ? 'DeepSeek' : 'OpenAI 兼容'
  const trimmed = url.trim()
  const validUrl = /^https?:\/\/\S+$/i.test(trimmed)
  const options = useMemo<ImportOptions>(() => {
    const parsedLimit = Number(maxAiChars.trim())
    return {
      parseMode,
      ocrEngine,
      ...(ocrPages.trim() ? { ocrPages: ocrPages.trim() } : {}),
      ...(maxAiChars.trim() && Number.isFinite(parsedLimit) && parsedLimit >= 0
        ? { maxAiChars: Math.floor(parsedLimit) }
        : {})
    }
  }, [parseMode, ocrEngine, ocrPages, maxAiChars])
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <div className="eyebrow">导入 / IMPORT</div>
          <h1>先保留来源，再整理内容。</h1>
          <p className="lede">导入不是“上传按钮”：每一步都可中断、可重试、可回到原文。</p>
        </div>
      </header>

      <div className="import-grid">
        <section className="panel">
          <div className="panel-kicker">本地资料</div>
          <h2>选择文件</h2>
          <p className="panel-text">
            支持 PDF、Word（.docx）、Markdown / 纯文本、HTML、图片、WAV / Ogg 音频、视频原件、SRT / WebVTT 字幕，以及知匣自己的 .not 笔记包。原始文件、解析快照和来源信息会一并保留。
          </p>
          <p className="micro-note">
            图片与扫描 PDF 可按页 OCR，Word 内嵌图片也会自动逐张 OCR（支持 DeepSeek 与本地 Windows OCR）；WAV / Ogg Opus 音频可转写为文字（单段 ≤120 秒）。
          </p>
          <button className="btn primary" onClick={() => onImportFiles(options)} disabled={importing}>
            <Icon name="file" />
            {importing ? '正在解析与整理…' : '选择文件导入'}
          </button>
          <div className="format-list">
            <span>PDF</span><span>DOCX</span><span>TXT / MD</span><span>HTML</span><span>PNG / JPG</span><span>WAV / OGG</span><span>.NOT</span>
          </div>
        </section>

        <section className="panel">
          <div className="panel-kicker">网页与网站</div>
          <h2>从一个网址开始</h2>
          <p className="panel-text">
            只抓取公开可访问的页面正文。登录页、付费墙、反爬站点会明确失败，不会绕过限制。
          </p>
          <form
            className="url-form"
            onSubmit={(event) => {
              event.preventDefault()
              if (!validUrl || importing) return
              if (siteMode) onImportSite(trimmed, { maxPages, maxDepth, ...options })
              else onImportUrl(trimmed, options)
            }}
          >
            <div className="url-input-wrap">
              <Icon name="link" />
              <input
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://example.com/article"
                aria-label="网页地址"
              />
            </div>
            <button className="btn secondary" type="submit" disabled={!validUrl || importing}>
              {importing ? <Spinner /> : siteMode ? '抓取网站' : '抓取并整理'}
            </button>
          </form>
          <label className="site-toggle">
            <input type="checkbox" checked={siteMode} onChange={(event) => setSiteMode(event.target.checked)} />
            <span>抓取同源网站页面</span>
          </label>
          {siteMode ? (
            <div className="site-options">
              <label>
                最多
                <select value={maxPages} onChange={(event) => setMaxPages(Number(event.target.value))}>
                  {[5, 10, 15, 20, 30].map((value) => <option key={value} value={value}>{value} 页</option>)}
                </select>
              </label>
              <label>
                最多
                <select value={maxDepth} onChange={(event) => setMaxDepth(Number(event.target.value))}>
                  <option value={0}>仅起始页</option>
                  <option value={1}>1 层链接</option>
                  <option value={2}>2 层链接</option>
                </select>
              </label>
              <span>只访问同源链接，遵守 robots.txt；超过限制会停止。</span>
            </div>
          ) : (
            <p className="micro-note">默认只读单页正文。勾选后可做有范围限制的同源网站抓取。</p>
          )}
        </section>
      </div>

      <section className="import-options" aria-label="导入选项">
        <div className="import-options-head">
          <strong>导入选项</strong>
          <span>这些选项只影响本次导入，可随时按需切换。</span>
        </div>
        <div className="import-options-grid">
          <label>
            整理方式
            <select value={parseMode} onChange={(event) => setParseMode(event.target.value as NonNullable<ImportOptions['parseMode']>)}>
              <option value="auto">自动（跟随当前服务商）</option>
              <option value="local">仅本地解析，不调用 AI</option>
              <option value="ai">AI 整理（失败保留原文）</option>
            </select>
          </label>
          <label>
            OCR 引擎
            <select value={ocrEngine} onChange={(event) => setOcrEngine(event.target.value as NonNullable<ImportOptions['ocrEngine']>)}>
              <option value="auto">自动（DeepSeek 优先，本地回退）</option>
              <option value="deepseek">DeepSeek</option>
              <option value="local">本机 Windows OCR</option>
            </select>
          </label>
          <label>
            PDF OCR 页码
            <input
              value={ocrPages}
              onChange={(event) => setOcrPages(event.target.value)}
              placeholder="留空自动；例：1,3-5"
            />
          </label>
          <label>
            AI 输入上限（字符）
            <input
              type="number"
              min={0}
              value={maxAiChars}
              onChange={(event) => setMaxAiChars(event.target.value)}
              placeholder="默认不截断；输入数字可设上限"
            />
          </label>
        </div>
        <p className="micro-note">
          PDF 页码最多 40 页；选择页码后会只 OCR 这些页。AI 输入默认整份发送、不自动截断；填写上限可控制模型费用和时间。
        </p>
      </section>

      <section className="provider-note">
        <div className="provider-note-icon"><Icon name="warning" /></div>
        <div>
          <strong>当前整理方式：{providerLabel}</strong>
          <p>
            {settings?.provider === 'mock'
              ? '演示模式不会调用网络模型；图片、扫描 PDF 和 Word 内嵌图片仍可用本机 Windows OCR 在离线状态识别，失败时保留原图。其余资料会生成可编辑的整理稿。'
              : 'DeepSeek 模式下，AI 整理会发送正文；图片、扫描 PDF 与 Word 内嵌图片的 OCR、WAV/Ogg 音频的转写会单独上传到 DeepSeek 工具接口，OCR 失败时可回退到本地 Windows OCR。原始文件始终保留在本机。'}
          </p>
        </div>
      </section>

      {results.length > 0 ? (
        <section className="import-results">
          <div className="section-head">
            <h2>本次导入</h2>
            <span>
              {results.filter((item) => item.ok).length} 成功
              {results.some((item) => item.skipped)
                ? ` · ${results.filter((item) => item.skipped).length} 跳过`
                : ''}
            </span>
          </div>
          <div className="result-list">
            {results.map((item, index) => (
              <div key={`${item.noteId ?? 'fail'}-${index}`} className={`result-item ${item.ok ? 'ok' : item.skipped ? 'skipped' : 'fail'}`}>
                <div className="result-icon"><Icon name={item.ok ? 'check' : 'warning'} /></div>
                <div className="result-body">
                  <strong>{item.title ?? (item.ok ? '导入成功' : item.skipped ? '已跳过重复资料' : '导入失败')}</strong>
                  {item.ok ? (
                    <span className="result-sub">
                      {item.usedAi ? `已由 ${item.provider === 'mock' ? '演示模式' : item.provider} 生成待核对稿` : '已保留原文块'}
                    </span>
                  ) : (
                    <span className="result-sub">{item.error ?? '未知错误'}</span>
                  )}
                  {item.warnings.length > 0 ? (
                    <ul className="warnings">
                      {item.warnings.slice(0, 3).map((warning, warningIndex) => (
                        <li key={warningIndex}>{warning}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                {item.ok && item.noteId ? (
                  <button className="btn small" onClick={() => onOpen(item.noteId as string)}>打开</button>
                ) : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  )
}
