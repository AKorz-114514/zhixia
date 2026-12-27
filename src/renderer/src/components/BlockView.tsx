import type { Block, SourceRecord } from '../../../core/types'
import { ORIGIN_LABELS, sourceLabel } from '../lib'

function SourceChips({ block, sources }: { block: Block; sources: Map<string, SourceRecord> }) {
  if (!block.sourceRefs?.length) return null
  return (
    <div className="block-sources">
      {block.sourceRefs.slice(0, 4).map((ref, index) => {
        const source = sources.get(ref.sourceId)
        return (
          <span key={`${ref.sourceId}-${index}`} className="source-chip" title={ref.quote ?? ''}>
            {source ? sourceLabel(source) : '来源'}
            {ref.page ? ` · 第 ${ref.page} 页` : ''}
            {ref.timeStart !== undefined ? ` · ${Math.floor(ref.timeStart / 60)}:${String(Math.floor(ref.timeStart % 60)).padStart(2, '0')}` : ''}
          </span>
        )
      })}
    </div>
  )
}

export function BlockView({
  block,
  assetUrls,
  sources
}: {
  block: Block
  assetUrls: Record<string, string>
  sources: Map<string, SourceRecord>
}) {
  const d = block.data
  const showOrigin = block.origin === 'ai_paraphrase' || block.origin === 'ai_inference'
  let content
  switch (block.type) {
    case 'heading': {
      const level = Math.min(Math.max(d.level ?? 2, 1), 4)
      const Tag = (`h${Math.min(level + 1, 5)}`) as 'h2' | 'h3' | 'h4' | 'h5'
      content = <Tag>{d.text}</Tag>
      break
    }
    case 'paragraph':
      content = <p className="block-paragraph">{d.text}</p>
      break
    case 'list': {
      const children = (d.items ?? []).map((item, index) => <li key={index}>{item}</li>)
      content = d.ordered ? <ol>{children}</ol> : <ul>{children}</ul>
      break
    }
    case 'table': {
      content = (
        <div className="table-wrap">
          <table>
            {d.header?.length ? (
              <thead><tr>{d.header.map((cell, index) => <th key={index}>{cell}</th>)}</tr></thead>
            ) : null}
            <tbody>
              {(d.rows ?? []).map((row, rowIndex) => (
                <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )
      break
    }
    case 'formula':
      content = <pre className="formula-block">{d.latex ?? d.text}</pre>
      break
    case 'image': {
      const src = assetUrls[d.assetPath ?? ''] ?? assetUrls[d.svgPath ?? '']
      content = src ? (
        <figure className="block-image">
          <img src={src} alt={d.alt ?? ''} />
          {d.caption ? <figcaption>{d.caption}</figcaption> : null}
        </figure>
      ) : (
        <div className="missing-asset">图片资源缺失{d.alt ? `：${d.alt}` : ''}</div>
      )
      break
    }
    case 'quote':
      content = <blockquote>{d.text}</blockquote>
      break
    case 'callout':
      content = (
        <div className={`callout ${d.tone ?? 'info'}`}>
          <strong>{d.title ?? '提示'}</strong>
          <p>{d.text}</p>
        </div>
      )
      break
    case 'question':
      content = (
        <div className="question-block">
          <div className="question-stem">{d.stem ?? d.text}</div>
          {(d.options ?? []).length > 0 ? (
            <ol className="question-options">
              {(d.options ?? []).map((option, index) => (
                <li key={index}><span>{String.fromCharCode(65 + index)}</span>{option}</li>
              ))}
            </ol>
          ) : null}
          {d.answer || d.analysis ? (
            <details className="question-answer">
              <summary>查看答案与解析</summary>
              {d.answer ? <p><strong>答案：</strong>{d.answer}</p> : null}
              {d.analysis ? <p><strong>解析：</strong>{d.analysis}</p> : null}
            </details>
          ) : null}
        </div>
      )
      break
    case 'code':
      content = <pre className="code-block"><code>{d.text}</code></pre>
      break
    case 'divider':
      content = <hr />
      break
    default:
      content = d.text ? <p className="block-paragraph">{d.text}</p> : null
  }

  return (
    <section className="block" data-block-type={block.type} data-origin={block.origin}>
      {content}
      {showOrigin || block.sourceRefs?.length ? (
        <div className="block-foot">
          {showOrigin ? <span className="origin-badge">{ORIGIN_LABELS[block.origin]}</span> : null}
          <SourceChips block={block} sources={sources} />
        </div>
      ) : null}
    </section>
  )
}
