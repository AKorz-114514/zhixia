import { ProviderError, type ChatMessage, type ChatRequest, type ChatResponse, type ProviderAdapter } from './types'
import { estimateTokens, isRecord } from './provider'
import type { IngestInput, IngestPage } from './skills'
import type { SourceRef } from '../types'
import { diagramSvgFromBlocks, type DiagramBlockInput } from './diagram'

export * from './types'

const MAX_BLOCKS = 40
const MAX_BLOCK_CHARS = 2000
const MAX_TITLE_CHARS = 80
const SUMMARY_CHARS = 180
const DEMO_TAG = '演示模式'

interface MockParagraphBlock {
  type: 'paragraph'
  data: { text: string }
  sourceRefs: SourceRef[]
  origin: 'source_excerpt'
  status: 'needs_review'
}

interface SubjectRule {
  subject: string
  keywords: string[]
}

const SUBJECT_RULES: SubjectRule[] = [
  {
    subject: '数学',
    keywords: [
      '数学', '函数', '导数', '微分', '积分', '微积分', '极限', '概率', '几何', '代数', '方程',
      '不等式', '三角', '数列', '向量', '矩阵', '统计', 'math', 'calculus', 'algebra', 'geometry'
    ]
  },
  {
    subject: '计算机',
    keywords: [
      '计算机', '算法', '数据结构', '编程', '代码', '程序', '软件', '硬件', '网络', '数据库',
      '操作系统', '人工智能', '机器学习', '深度学习', '神经网络', 'python', 'javascript',
      'typescript', 'java', 'sql', 'compiler', 'algorithm', 'computer'
    ]
  },
  {
    subject: '英语',
    keywords: [
      '英语', '英文', '单词', '词汇', '语法', '听力', '口语', '阅读', '写作', '翻译',
      'english', 'vocabulary', 'grammar', 'listening', 'reading', 'writing'
    ]
  },
  {
    subject: '学习',
    keywords: ['学习', '复习', '考试', '笔记', '记忆', '备考', '课程', '作业', '计划', 'study', 'exam', 'review', 'note']
  }
]

function titlesFrom(input: IngestInput): string {
  return [input.title ?? '', input.text ?? '', ...(input.pages ?? []).map((page) => page.text ?? '')].join('\n')
}

/** Keyword-derived tags, longest-match wins so "微积分" does not also emit "积分". */
function deriveKeywords(lowerText: string): string[] {
  const found: string[] = []
  for (const rule of SUBJECT_RULES) {
    for (const keyword of rule.keywords) {
      if (!found.includes(keyword) && lowerText.includes(keyword)) found.push(keyword)
    }
  }
  return found.filter((keyword) => !found.some((other) => other !== keyword && other.includes(keyword)))
}

function deriveSubjects(lowerText: string): string[] {
  const subjects: string[] = []
  for (const rule of SUBJECT_RULES) {
    if (rule.keywords.some((keyword) => lowerText.includes(keyword))) subjects.push(rule.subject)
  }
  if (subjects.length === 0) return ['其他']
  return subjects.slice(0, 3)
}

function validPageNumber(page: unknown): number | undefined {
  return typeof page === 'number' && Number.isInteger(page) && page > 0 ? page : undefined
}

function collectPages(input: IngestInput): IngestPage[] {
  if (!Array.isArray(input.pages)) return []
  const pages: IngestPage[] = []
  for (const page of input.pages) {
    if (!page || typeof page.text !== 'string') continue
    const pageNumber = validPageNumber(page.page)
    pages.push(pageNumber !== undefined ? { page: pageNumber, text: page.text } : { text: page.text })
  }
  return pages
}

function deriveTitle(input: IngestInput): string {
  const explicit = (input.title ?? '').trim()
  if (explicit) return explicit.slice(0, MAX_TITLE_CHARS)
  const firstLine = (input.text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  return (firstLine ?? '未命名笔记').slice(0, MAX_TITLE_CHARS) || '未命名笔记'
}

function deriveSummary(input: IngestInput, pages: IngestPage[]): string {
  const fromText = (input.text ?? '').trim()
  const base = fromText || pages.map((page) => page.text).join('\n').trim()
  return base.slice(0, SUMMARY_CHARS)
}

function splitParagraphs(text: string): string[] {
  return text
    .split(/\r?\n+/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0)
}

function chunkParagraph(paragraph: string): string[] {
  if (paragraph.length <= MAX_BLOCK_CHARS) return [paragraph]
  const chunks: string[] = []
  for (let start = 0; start < paragraph.length; start += MAX_BLOCK_CHARS) {
    chunks.push(paragraph.slice(start, start + MAX_BLOCK_CHARS))
  }
  return chunks
}

function buildBlocks(input: IngestInput, pages: IngestPage[]): MockParagraphBlock[] {
  const sources: IngestPage[] = pages.length > 0 ? pages : [{ text: input.text ?? '' }]
  const blocks: MockParagraphBlock[] = []
  outer: for (const source of sources) {
    const ref: SourceRef =
      source.page !== undefined ? { sourceId: input.sourceId, page: source.page } : { sourceId: input.sourceId }
    for (const paragraph of splitParagraphs(source.text)) {
      for (const chunk of chunkParagraph(paragraph)) {
        if (blocks.length >= MAX_BLOCKS) break outer
        blocks.push({
          type: 'paragraph',
          data: { text: chunk },
          sourceRefs: [{ ...ref }],
          origin: 'source_excerpt',
          status: 'needs_review'
        })
      }
    }
  }
  // If page records carried no usable text, fall back to the whole text.
  if (blocks.length === 0 && pages.length > 0) {
    for (const paragraph of splitParagraphs(input.text ?? '')) {
      for (const chunk of chunkParagraph(paragraph)) {
        if (blocks.length >= MAX_BLOCKS) return blocks
        blocks.push({
          type: 'paragraph',
          data: { text: chunk },
          sourceRefs: [{ sourceId: input.sourceId }],
          origin: 'source_excerpt',
          status: 'needs_review'
        })
      }
    }
  }
  return blocks
}

/** Extract an `<input-json>...</input-json>` payload without assuming its shape. */
function extractJsonPayload(messages: ChatMessage[]): unknown {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'user') continue
    // The instruction itself may mention "<input-json>", so anchor on the LAST
    // opening tag; its first closing tag ends the actual payload.
    const start = message.content.lastIndexOf('<input-json>')
    if (start < 0) continue
    const end = message.content.indexOf('</input-json>', start)
    if (end < 0) continue
    try {
      return JSON.parse(message.content.slice(start + '<input-json>'.length, end).trim())
    } catch {
      // Ignore malformed candidate; try the previous message.
    }
  }
  return undefined
}

function blockText(data: unknown): string {
  if (!isRecord(data)) return ''
  for (const key of ['text', 'stem', 'title', 'caption', 'latex']) {
    if (typeof data[key] === 'string' && data[key].trim()) return data[key].trim()
  }
  if (Array.isArray(data.rows)) {
    return data.rows
      .map((row) => (Array.isArray(row) ? row.join(' ') : String(row)))
      .join('\n')
      .trim()
  }
  return ''
}

function buildMockQuiz(payload: unknown): Record<string, unknown> {
  const noteId = isRecord(payload) && typeof payload.noteId === 'string' ? payload.noteId : ''
  const noteTitle = isRecord(payload) && typeof payload.noteTitle === 'string' ? payload.noteTitle : '未命名笔记'
  const requested = isRecord(payload) && typeof payload.count === 'number' ? Math.floor(payload.count) : 5
  const difficulty =
    isRecord(payload) && typeof payload.difficulty === 'number' && payload.difficulty >= 1 && payload.difficulty <= 5
      ? Math.round(payload.difficulty)
      : 3
  const blocks =
    isRecord(payload) && Array.isArray(payload.blocks)
      ? payload.blocks.filter((block): block is Record<string, unknown> => isRecord(block) && typeof block.id === 'string')
      : []
  const candidates = blocks
    .map((block) => ({
      id: block.id as string,
      text: typeof block.text === 'string' ? block.text : blockText(block.data)
    }))
    .filter((item) => item.text.length >= 8)
  if (candidates.length === 0) {
    throw new ProviderError('INVALID_REQUEST', 'MockProvider 出题需要至少一个包含文本的笔记块。')
  }
  const count = Math.max(1, Math.min(20, requested || 5))
  const questions = Array.from({ length: count }, (_, index) => {
    const item = candidates[index % candidates.length]
    const statement = item.text.slice(0, 140)
    return {
      id: `mock_q_${index + 1}`,
      type: 'judge',
      stem: `判断：下面的表述与笔记内容一致吗？\n“${statement}”`,
      answer: 'true',
      explanation: '该表述直接摘自笔记块，因此为正确。演示模式不生成新的事实性内容。',
      sourceBlockIds: [item.id],
      difficulty
    }
  })
  return { noteId, noteTitle, questions }
}

function normalizeForMockGrade(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function bigramSet(text: string): Set<string> {
  const grams = new Set<string>()
  for (let index = 0; index < text.length - 1; index++) grams.add(text.slice(index, index + 2))
  return grams
}

/** Demo-only subjective grading: textual overlap, never a substitute for a real model. */
function buildMockSubjective(payload: unknown): Record<string, unknown> {
  const questions =
    isRecord(payload) && Array.isArray(payload.questions)
      ? payload.questions.filter((item): item is Record<string, unknown> => isRecord(item))
      : []
  if (questions.length === 0) {
    throw new ProviderError('INVALID_REQUEST', 'MockProvider 简答题评分需要至少一道简答题。')
  }
  const items = questions.map((question, index) => {
    const questionId =
      typeof question.questionId === 'string' && question.questionId.trim()
        ? question.questionId
        : `q_${index + 1}`
    const studentAnswer = typeof question.studentAnswer === 'string' ? question.studentAnswer.trim() : ''
    const referenceAnswer =
      typeof question.referenceAnswer === 'string' ? normalizeForMockGrade(question.referenceAnswer) : ''
    const student = normalizeForMockGrade(studentAnswer)
    let score = 0
    if (student && referenceAnswer) {
      if (student === referenceAnswer) score = 5
      else {
        const answerGrams = bigramSet(student)
        const referenceGrams = bigramSet(referenceAnswer)
        const common = [...answerGrams].filter((gram) => referenceGrams.has(gram)).length
        const union = new Set([...answerGrams, ...referenceGrams]).size
        const overlap = union > 0 ? common / union : 0
        score = overlap >= 0.6 ? 4 : overlap >= 0.28 ? 2 : 0
      }
    }
    return {
      questionId,
      score,
      verdict: score >= 4 ? 'correct' : score >= 2 ? 'partial' : 'incorrect',
      feedback: studentAnswer
        ? '演示模式：仅按作答与参考答案的文本相似度给出评分建议，不代表真实评分，请人工核对。'
        : '未作答。'
    }
  })
  return { items }
}

function buildMockVerification(payload: unknown): Record<string, unknown> {
  const blocks =
    isRecord(payload) && Array.isArray(payload.blocks)
      ? payload.blocks.filter((block): block is Record<string, unknown> => isRecord(block) && typeof block.id === 'string')
      : []
  const claims = blocks
    .map((block) => ({
      block,
      text: typeof block.text === 'string' ? block.text : blockText(block.data)
    }))
    .filter((item) => item.text.length >= 8)
    .slice(0, 4)
    .map((item, index) => ({
      id: `claim_${index + 1}`,
      statement: item.text.slice(0, 120),
      status: 'uncertain',
      confidence: 0.3,
      evidence: [{ blockId: item.block.id, quote: item.text.slice(0, 80) }],
      rationale: '演示模式只验证引用片段确实存在于原块，不判断语义是否成立。'
    }))
  return { claims }
}

/** Extract the `<input-json>...</input-json>` payload from the user messages. */
function extractIngestInput(messages: ChatMessage[]): IngestInput {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'user') continue
    const match = /<input-json>([\s\S]*?)<\/input-json>/.exec(message.content)
    if (!match) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(match[1].trim())
    } catch {
      throw new ProviderError('INVALID_REQUEST', 'MockProvider 无法解析 <input-json> 中的 json。')
    }
    if (!isRecord(parsed) || typeof parsed.sourceId !== 'string' || typeof parsed.text !== 'string') {
      throw new ProviderError('INVALID_REQUEST', 'MockProvider 的输入缺少 sourceId 或 text。')
    }
    const pages: IngestPage[] | undefined = Array.isArray(parsed.pages)
      ? parsed.pages
          .filter((page): page is { page?: number; text: string } => isRecord(page) && typeof page.text === 'string')
          .map((page) => ({
            ...(validPageNumber(page.page) !== undefined ? { page: validPageNumber(page.page) } : {}),
            text: page.text
          }))
      : undefined
    return {
      sourceId: parsed.sourceId,
      ...(typeof parsed.title === 'string' ? { title: parsed.title } : {}),
      text: parsed.text,
      ...(pages !== undefined ? { pages } : {}),
      ...(typeof parsed.maxChars === 'number' ? { maxChars: parsed.maxChars } : {})
    }
  }
  throw new ProviderError('INVALID_REQUEST', 'MockProvider 只能处理 ingest.normalize（未找到 <input-json> 输入）。')
}

function buildMockDiagram(payload: unknown): Record<string, unknown> {
  const title = isRecord(payload) && typeof payload.title === 'string' && payload.title.trim()
    ? payload.title.trim()
    : '学习示意图'
  const blocks: DiagramBlockInput[] = []
  const rawBlocks = isRecord(payload) && Array.isArray(payload.blocks) ? payload.blocks : []
  rawBlocks.forEach((item, index) => {
    if (!isRecord(item) || typeof item.text !== 'string') return
    blocks.push({
      id: typeof item.id === 'string' ? item.id : `b${index + 1}`,
      type: typeof item.type === 'string' ? item.type : 'paragraph',
      text: item.text
    })
  })
  return {
    title,
    alt: `演示模式根据 ${blocks.length} 个笔记块生成的结构图`,
    caption: '演示模式生成的本地结构图；配置 AI 后可获得更贴合内容的排版。',
    svg: diagramSvgFromBlocks({ title, blocks })
  }
}

function buildMockEnrichment(input: IngestInput): Record<string, unknown> {
  const pages = collectPages(input)
  const lowerText = titlesFrom(input).toLowerCase()
  const keywords = deriveKeywords(lowerText)
  const tags = [DEMO_TAG, ...keywords].slice(0, 12)
  const subjects = deriveSubjects(lowerText)
  const title = deriveTitle(input)
  const summary = deriveSummary(input, pages)
  const blocks = buildBlocks(input, pages)

  return {
    title,
    summary,
    tags,
    subjects,
    primarySubject: subjects[0],
    knowledgePoints: [{ name: '待确认知识点', paths: ['演示'] }],
    importance: 3,
    difficulty: 3,
    type: 'detail_note',
    blocks,
    // Demo mode never invents factual corrections: it only reformats the input.
    corrections: []
  }
}

/**
 * Deterministic, network-free demo provider for the `ingest.normalize` skill.
 * It only reformats the supplied input and never invents facts.
 */
export class MockProvider implements ProviderAdapter {
  readonly id = 'mock'
  readonly label = '演示模式（Mock Provider）'
  readonly model = 'mock'
  readonly capabilities = { json: true, vision: false }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (req.signal?.aborted) {
      throw new ProviderError('USER_ABORT', 'MockProvider 请求已取消。')
    }
    const systemText = req.messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n')
    const payload = extractJsonPayload(req.messages)
    const isVerification = systemText.includes('事实核查助手')
    const isQuiz = systemText.includes('测验出题助手')
    const isSubjective = systemText.includes('考试评分建议')
    const isDiagram = systemText.includes('AI 画图助手')
    const content = isVerification
      ? JSON.stringify(buildMockVerification(payload))
      : isQuiz
        ? JSON.stringify(buildMockQuiz(payload))
        : isSubjective
          ? JSON.stringify(buildMockSubjective(payload))
          : isDiagram
            ? JSON.stringify(buildMockDiagram(payload))
            : JSON.stringify(buildMockEnrichment(extractIngestInput(req.messages)))

    const promptText = req.messages.map((message) => message.content).join('\n')
    const promptTokens = Math.max(1, estimateTokens(promptText))
    const completionTokens = Math.max(1, estimateTokens(content))
    return {
      content,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens
      },
      model: 'mock',
      finishReason: 'stop'
    }
  }
}
