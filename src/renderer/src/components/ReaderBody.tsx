import type { Block, SourceRecord } from '../../../core/types'
import { BlockView } from './BlockView'

export type ReadingStyle = 'article' | 'table' | 'outline' | 'mistake'

const TYPE_LABELS: Record<string, string> = {
  heading: '标题',
  paragraph: '正文',
  list: '列表',
  table: '表格',
  formula: '公式',
  image: '图片',
  quote: '引用',
  callout: '提示',
  question: '题目',
  code: '代码',
  divider: '分隔'
}

export function ReaderBody({
  blocks,
  mode,
  assetUrls,
  sources
}: {
  blocks: Block[]
  mode: ReadingStyle
  assetUrls: Record<string, string>
  sources: Map<string, SourceRecord>
}) {
  if (mode === 'article') {
    return (
      <article className="reader-content">
        {blocks.map((block) => (
          <BlockView key={block.id} block={block} assetUrls={assetUrls} sources={sources} />
        ))}
      </article>
    )
  }

  if (mode === 'table') {
    return (
      <article className="reader-content reader-table-wrap">
        <table className="reading-table">
          <thead>
            <tr>
              <th>类型</th>
              <th>内容</th>
            </tr>
          </thead>
          <tbody>
            {blocks.map((block) => (
              <tr key={block.id}>
                <td className="reading-table-type">{TYPE_LABELS[block.type] ?? block.type}</td>
                <td><BlockView block={block} assetUrls={assetUrls} sources={sources} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </article>
    )
  }

  if (mode === 'outline') {
    return (
      <article className="reader-content reader-outline">
        {blocks.map((block, index) => (
          <div key={block.id} className={`outline-item ${block.type === 'heading' ? 'is-heading' : ''}`}>
            <span className="outline-index">{index + 1}</span>
            <div className="outline-content">
              <BlockView block={block} assetUrls={assetUrls} sources={sources} />
            </div>
          </div>
        ))}
      </article>
    )
  }

  let questionIndex = 0
  return (
    <article className="reader-content reader-mistakes">
      {blocks.map((block) => {
        if (block.type !== 'question') {
          return <BlockView key={block.id} block={block} assetUrls={assetUrls} sources={sources} />
        }
        questionIndex += 1
        const title = block.data.stem || block.data.text || `错题 ${questionIndex}`
        return (
          <details key={block.id} className="mistake-fold">
            <summary>
              <span>错题 {questionIndex}</span>
              <strong>{title}</strong>
            </summary>
            <div className="mistake-fold-body">
              <BlockView block={block} assetUrls={assetUrls} sources={sources} />
            </div>
          </details>
        )
      })}
    </article>
  )
}
