/**
 * M0 local search layer for Zhixia.
 *
 * Built on Node's built-in `node:sqlite` (no native modules). Requires FTS5
 * (`unicode61 remove_diacritics 2`) and JSON1, both verified at runtime:
 * Node v26.13.1 / SQLite 3.54.1.
 *
 * Design notes
 * ------------
 * - `notes` holds one row per note; `blocks` holds the original flattened
 *   block text (for LIKE fallback + snippets); `notes_fts` is a standalone
 *   FTS5 table whose rowid equals `notes.rowid` (maintained by indexNote).
 * - Chinese has no word boundaries, so we index *both* Intl.Segmenter words
 *   and all adjacent CJK bigrams. Query tokens use the same Segmenter for
 *   word extraction and the same bigram scheme, so any >= 2 char CJK term
 *   matches regardless of how the segmenter splits it.
 * - A single-character CJK term (or a term with no FTS-able token) is not
 *   forced through FTS5; it is enforced with parameterized LIKE predicates
 *   over title / summary / blocks. Quoted phrases and `-excluded` terms are
 *   always enforced with LIKE (or NOT EXISTS over blocks), never spliced into
 *   the FTS5 MATCH expression.
 * - Filter semantics: `types` / `statuses` / `subjects` match any listed
 *   value; `tags` requires ALL listed tags; `knowledgePoint` matches a
 *   knowledge-point name or path exactly. Filters are parameterized and
 *   use JSON1 `json_each`.
 * - Sort: relevance (bm25, lower is better) -> updated DESC -> importance
 *   DESC -> difficulty ASC. Like/list mode has no bm25, so relevance falls
 *   back to updated DESC. `score` is the raw bm25 value for FTS hits and 0
 *   otherwise.
 */

import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import { normalizeSourceHash } from './batch'
import type {
  Block,
  BlockData,
  KnowledgePointRef,
  NoteMetadata,
  NotePackageData,
  NoteStatus,
  NoteSummary,
  NoteType,
  ReviewGrade,
  ReviewState
} from './types'

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface SearchFilters {
  types?: NoteType[]
  statuses?: NoteStatus[]
  subjects?: string[]
  /** Every listed tag must be present on the note. */
  tags?: string[]
  /** Exact knowledge-point name or path, e.g. "导数" or "数学 / 函数 / 导数". */
  knowledgePoint?: string
  /** Inclusive lower bound on metadata.importance (1-5). */
  minImportance?: number
  /** Inclusive upper bound on metadata.difficulty (1-5). */
  maxDifficulty?: number
}

export interface SearchOptions {
  query?: string
  filters?: SearchFilters
  limit?: number
  offset?: number
  sort?: 'relevance' | 'updated' | 'importance' | 'difficulty'
}

export interface SearchHit {
  note: NoteSummary
  snippet: string
  score: number
}

export interface SearchResult {
  hits: SearchHit[]
  total: number
  tookMs: number
  queryMode: 'fts' | 'like' | 'list'
}

export interface ParsedSearchQuery {
  include: string[]
  exclude: string[]
  phrases: string[]
}

export interface SearchStats {
  notes: number
  blocks: number
}

// ---------------------------------------------------------------------------
// Tokenization
// ---------------------------------------------------------------------------

const CJK_CLASS = '\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF'
const CJK_RUN_RE = new RegExp(`^[${CJK_CLASS}]+$`)
const CJK_RUN_GLOBAL_RE = new RegExp(`[${CJK_CLASS}]+`, 'g')
/** Non-CJK letter/number runs (Latin words, digits, etc.). */
const NON_CJK_WORD_RE = /[\p{L}\p{N}]+/gu

/** Words dropped from the FTS expression. Single CJK chars never enter FTS. */
const STOPWORDS = new Set<string>([
  // Chinese single-character function words
  '的', '了', '和', '是', '在', '我', '你', '他', '她', '它', '有', '与', '及', '或', '就', '都',
  '而', '也', '很', '吗', '呢', '吧', '啊', '之', '其', '为', '以', '于', '个', '这', '那', '不',
  '没', '被', '把', '让', '给', '对', '但', '又', '还', '要', '会', '能', '可', '着', '过', '们',
  '等', '来', '去',
  // Chinese multi-character function words
  '一个', '一些', '一下', '一种', '我们', '你们', '他们', '她们', '它们', '咱们', '自己', '这个',
  '那个', '这些', '那些', '这里', '那里', '这样', '那样', '什么', '怎么', '怎样', '为什么', '以及',
  '还是', '或者', '但是', '可是', '不过', '因为', '所以', '如果', '虽然', '然后', '而且', '并且',
  '已经', '可以', '可能', '应该', '需要', '进行', '通过', '关于', '对于', '由于', '根据', '作为',
  '没有', '不是', '就是', '只是', '还有', '也是', '都是', '非常', '比较', '很多', '许多', '任何',
  '每个', '所有', '其他', '其它', '其中', '之一',
  // English function words
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'as', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'and', 'or', 'but', 'not', 'no', 'it', 'its', 'this',
  'that', 'these', 'those', 'i', 'you', 'he', 'she', 'we', 'they', 'them', 'his', 'her', 'our',
  'your', 'their', 'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'can', 'could',
  'should', 'if', 'then', 'than', 'so', 'such', 'into', 'about', 'over', 'under', 'again', 'once',
  'here', 'there', 'when', 'where', 'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more',
  'most', 'other', 'some', 'only', 'own', 'same', 'too', 'very', 'just', 'also'
])

/** Cap tokens per indexed field so pathological notes cannot bloat the index. */
const MAX_INDEX_TOKENS = 12000
const MAX_QUERY_TOKENS = 512

const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })

/**
 * Add all adjacent CJK bigrams of each maximal CJK run in `text`. Bigrams are
 * taken across the raw text (not only inside segmenter words) so that a query
 * like "卷积" still matches "卷积神经网络" even when the segmenter splits the
 * latter into 卷 | 积 | 神经 | 网络.
 */
function addCjkBigrams(text: string, out: Set<string>, limit: number): void {
  CJK_RUN_GLOBAL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CJK_RUN_GLOBAL_RE.exec(text)) !== null) {
    const run = match[0]
    for (let i = 0; i + 1 < run.length && out.size < limit; i++) {
      const bigram = run.slice(i, i + 2)
      if (!STOPWORDS.has(bigram)) out.add(bigram)
    }
    if (out.size >= limit) break
  }
}

/**
 * Tokens for indexing: CJK bigrams (primary matching tokens), whole CJK words
 * from Intl.Segmenter (length >= 2, non-stopword), and lowercased
 * Latin/alphanumeric tokens. Deduplicated and capped.
 */
export function segmentText(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return []
  const out = new Set<string>()
  addCjkBigrams(text, out, MAX_INDEX_TOKENS)
  if (out.size < MAX_INDEX_TOKENS) {
    for (const seg of segmenter.segment(text)) {
      if (!seg.isWordLike) continue
      const word = seg.segment
      if (CJK_RUN_RE.test(word)) {
        if (word.length >= 2 && !STOPWORDS.has(word)) out.add(word)
      } else {
        for (const run of word.match(NON_CJK_WORD_RE) ?? []) {
          if (CJK_RUN_RE.test(run)) continue
          const token = run.toLowerCase()
          if (!STOPWORDS.has(token)) out.add(token)
        }
      }
      if (out.size >= MAX_INDEX_TOKENS) break
    }
  }
  return [...out]
}

interface TermAnalysis {
  /** FTS tokens for the term: CJK bigrams + lowercased Latin tokens. */
  tokens: string[]
  /** True when the term contains at least one word-like segment. */
  meaningful: boolean
}

/**
 * Analyze one query term. Uses the same Segmenter as the index. Each CJK
 * segmenter word contributes its *internal* bigrams (never bigrams spanning
 * two words), so query "切线斜率" (切线 | 斜率) matches content
 * "切线的斜率" (切线 | 的 | 斜率) instead of demanding a "线斜" bigram that
 * the content never had. The index still stores all bigrams of every maximal
 * CJK run, which covers words whose segmentation differs between index and
 * query (e.g. "卷积" vs "卷积神经网络" -> 卷 | 积 | 神经 | 网络).
 */
function analyzeQueryTerm(term: string): TermAnalysis {
  const tokens = new Set<string>()
  let meaningful = false
  for (const seg of segmenter.segment(term)) {
    if (!seg.isWordLike) continue
    meaningful = true
    const word = seg.segment
    if (CJK_RUN_RE.test(word)) {
      // Single-character CJK words carry no FTS bigram (LIKE fallback covers them).
      for (let i = 0; i + 1 < word.length && tokens.size < MAX_QUERY_TOKENS; i++) {
        const bigram = word.slice(i, i + 2)
        if (!STOPWORDS.has(bigram)) tokens.add(bigram)
      }
    } else {
      for (const run of word.match(NON_CJK_WORD_RE) ?? []) {
        if (CJK_RUN_RE.test(run)) continue
        const token = run.toLowerCase()
        if (!STOPWORDS.has(token) && tokens.size < MAX_QUERY_TOKENS) tokens.add(token)
      }
    }
  }
  return { tokens: [...tokens], meaningful }
}

// ---------------------------------------------------------------------------
// Query parsing / FTS5 expression building
// ---------------------------------------------------------------------------

/**
 * Parse the user query syntax:
 *   foo bar        -> include ["foo", "bar"]
 *   "foo bar"      -> phrases ["foo bar"]
 *   -foo -"a b"    -> exclude ["foo", "a b"]
 * Values are trimmed and deduplicated (first occurrence wins). Never throws.
 */
export function parseSearchQuery(query: string): ParsedSearchQuery {
  const include: string[] = []
  const exclude: string[] = []
  const phrases: string[] = []
  if (typeof query !== 'string') return { include, exclude, phrases }
  const source = query.trim()
  let i = 0
  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i])) i++
    if (i >= source.length) break
    let negated = false
    if (source[i] === '-') {
      negated = true
      i++
    }
    if (i < source.length && source[i] === '"') {
      i++ // opening quote
      let value = ''
      while (i < source.length && source[i] !== '"') value += source[i++]
      if (i < source.length) i++ // closing quote (unterminated quotes run to end)
      value = value.trim()
      if (value.length > 0) (negated ? exclude : phrases).push(value)
    } else {
      let value = ''
      while (i < source.length && !/\s/.test(source[i])) {
        if (source[i] === '"') {
          i++
          while (i < source.length && source[i] !== '"') value += source[i++]
          if (i < source.length) i++
        } else {
          value += source[i++]
        }
      }
      value = value.trim()
      if (value.length > 0) (negated ? exclude : include).push(value)
    }
  }
  return {
    include: [...new Set(include)],
    exclude: [...new Set(exclude)],
    phrases: [...new Set(phrases)]
  }
}

interface QueryPlan extends ParsedSearchQuery {
  /** FTS tokens from the included terms. */
  ftsTerms: string[]
  /** Share of the included terms that could not produce an FTS token (LIKE-enforced). */
  likeTerms: string[]
  /** Safe FTS5 MATCH expression, or "" when no FTS-able token exists. */
  ftsQuery: string
}

function planQuery(query: string): QueryPlan {
  const parsed = parseSearchQuery(query)
  const fts = new Set<string>()
  const likeTerms: string[] = []
  for (const term of parsed.include) {
    const analysis = analyzeQueryTerm(term)
    if (analysis.tokens.length > 0) {
      for (const token of analysis.tokens) fts.add(token)
    } else if (analysis.meaningful) {
      likeTerms.push(term)
    }
  }
  const ftsTerms = [...fts]
  return {
    ...parsed,
    ftsTerms,
    likeTerms,
    // Every token is quoted (and any embedded quote doubled) so raw FTS5 syntax
    // from user input can never reach MATCH.
    ftsQuery: ftsTerms.map((token) => `"${token.replace(/"/g, '""')}"`).join(' AND ')
  }
}

/**
 * Build a safe FTS5 MATCH expression from the query's *included* terms.
 * Tokens are double-quoted and joined with AND. Quoted phrases and `-excluded`
 * terms are deliberately omitted (search() applies them via LIKE/NOT EXISTS).
 * Returns "" when the query has no FTS-able token (caller should fall back to
 * LIKE, or list mode for an empty query).
 */
export function buildFtsQuery(query: string): string {
  return planQuery(query).ftsQuery
}

// ---------------------------------------------------------------------------
// Text extraction / snippets
// ---------------------------------------------------------------------------

/** Flatten the searchable text of one block. Asset paths are never included. */
function flattenBlockText(data: BlockData): string {
  const parts: string[] = []
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value.length > 0) parts.push(value)
  }
  push(data.title)
  push(data.stem)
  push(data.text)
  push(data.caption)
  push(data.alt)
  if (Array.isArray(data.items)) for (const item of data.items) push(item)
  if (Array.isArray(data.header)) for (const cell of data.header) push(cell)
  if (Array.isArray(data.rows)) {
    for (const row of data.rows) {
      if (Array.isArray(row)) for (const cell of row) push(cell)
    }
  }
  if (Array.isArray(data.options)) for (const option of data.options) push(option)
  push(data.answer)
  push(data.analysis)
  push(data.latex)
  return parts.join(' ')
}

const SNIPPET_TARGET = 160
const SNIPPET_LEAD = 50

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Plain-text snippet (no HTML): the first block containing an included term
 * or phrase, trimmed to ~160 chars around the match. Falls back to the summary,
 * then the first non-empty block, then the title.
 */
function makeSnippet(blocks: string[], terms: string[], summary: string, title: string): string {
  const wanted = [...new Set(terms.map((term) => term.trim()).filter((term) => term.length > 0))]
  const lowered = wanted.map((term) => term.toLowerCase())
  for (const rawBlock of blocks) {
    const text = normalizeText(rawBlock)
    if (text.length === 0 || lowered.length === 0) continue
    const lower = text.toLowerCase()
    let index = -1
    for (const term of lowered) {
      const at = lower.indexOf(term)
      if (at >= 0 && (index < 0 || at < index)) index = at
    }
    if (index < 0) continue
    let start = Math.max(0, index - SNIPPET_LEAD)
    const end = Math.min(text.length, start + SNIPPET_TARGET)
    if (end - start < SNIPPET_TARGET) start = Math.max(0, end - SNIPPET_TARGET)
    let snippet = text.slice(start, end)
    if (start > 0) snippet = `…${snippet}`
    if (end < text.length) snippet = `${snippet}…`
    return snippet
  }
  for (const candidate of [summary, ...blocks, title]) {
    const text = normalizeText(candidate)
    if (text.length === 0) continue
    return text.length > SNIPPET_TARGET ? `${text.slice(0, SNIPPET_TARGET)}…` : text
  }
  return ''
}

// ---------------------------------------------------------------------------
// SQL helpers
// ---------------------------------------------------------------------------

/** Escape LIKE wildcards; queries use `ESCAPE '\'`. */
function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&')
}

function likePattern(term: string): string {
  return `%${escapeLike(term)}%`
}

/**
 * Positive literal match over the note's title, summary and any block text.
 * Placeholders: pattern x3.
 */
const LIKE_CONDITION =
  "(n.title LIKE ? ESCAPE '\\' OR n.summary LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM blocks b WHERE b.note_id = n.id AND b.text LIKE ? ESCAPE '\\'))"

function likeParams(term: string): SQLInputValue[] {
  const pattern = likePattern(term)
  return [pattern, pattern, pattern]
}

const NOTE_COLUMNS = [
  'n.id AS id',
  'n.path AS path',
  'n.title AS title',
  'n.summary AS summary',
  'n.created_at AS created_at',
  'n.updated_at AS updated_at',
  'n.revision AS revision',
  'n.subjects_json AS subjects_json',
  'n.primary_subject AS primary_subject',
  'n.knowledge_json AS knowledge_json',
  'n.importance AS importance',
  'n.difficulty AS difficulty',
  'n.types_json AS types_json',
  'n.status AS status',
  'n.tags_json AS tags_json',
  'n.block_count AS block_count',
  'n.source_count AS source_count',
  'n.review_json AS review_json'
].join(', ')

/** Column weights for bm25: title, body, tags, knowledge. */
const BM25_WEIGHTS = '10.0, 1.0, 5.0, 5.0'

type QueryMode = 'fts' | 'like' | 'list'
type SearchSort = NonNullable<SearchOptions['sort']>
type Row = Record<string, SQLOutputValue>

interface WhereFragment {
  clauses: string[]
  params: SQLInputValue[]
}

function asString(value: SQLOutputValue | undefined, fallback = ''): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return fallback
  return String(value)
}

function asNumber(value: SQLOutputValue | undefined, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  return fallback
}

function parseJsonArray(value: SQLOutputValue | undefined): unknown[] {
  if (typeof value !== 'string' || value.length === 0) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function toStringArray(values: unknown[]): string[] {
  return values.filter((value): value is string => typeof value === 'string')
}

function uniqueStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

/** Build parameterized filter predicates over the `n` (notes) alias. */
function buildFilterClauses(filters: SearchFilters | undefined): WhereFragment {
  const clauses: string[] = []
  const params: SQLInputValue[] = []
  if (!filters) return { clauses, params }

  const types = uniqueStrings(filters.types)
  if (types.length > 0) {
    clauses.push(
      'EXISTS (SELECT 1 FROM json_each(n.types_json) je WHERE je.value IN (SELECT value FROM json_each(?)))'
    )
    params.push(JSON.stringify(types))
  }

  const statuses = uniqueStrings(filters.statuses)
  if (statuses.length > 0) {
    clauses.push('n.status IN (SELECT value FROM json_each(?))')
    params.push(JSON.stringify(statuses))
  }

  // Subjects: any listed value matches; primarySubject counts as a subject too.
  const subjects = uniqueStrings(filters.subjects)
  if (subjects.length > 0) {
    const json = JSON.stringify(subjects)
    clauses.push(
      '(EXISTS (SELECT 1 FROM json_each(n.subjects_json) je WHERE je.value IN (SELECT value FROM json_each(?))) OR ' +
        '(n.primary_subject IS NOT NULL AND n.primary_subject IN (SELECT value FROM json_each(?))))'
    )
    params.push(json, json)
  }

  // Tags: every listed tag must be present.
  for (const tag of uniqueStrings(filters.tags)) {
    clauses.push('EXISTS (SELECT 1 FROM json_each(n.tags_json) je WHERE je.value = ?)')
    params.push(tag)
  }

  if (typeof filters.knowledgePoint === 'string' && filters.knowledgePoint.length > 0) {
    clauses.push(
      "EXISTS (SELECT 1 FROM json_each(n.knowledge_json) kp WHERE json_extract(kp.value, '$.name') = ? OR " +
        "EXISTS (SELECT 1 FROM json_each(json_extract(kp.value, '$.paths')) p WHERE p.value = ?))"
    )
    params.push(filters.knowledgePoint, filters.knowledgePoint)
  }

  if (typeof filters.minImportance === 'number' && Number.isFinite(filters.minImportance)) {
    clauses.push('n.importance >= ?')
    params.push(filters.minImportance)
  }

  if (typeof filters.maxDifficulty === 'number' && Number.isFinite(filters.maxDifficulty)) {
    clauses.push('n.difficulty <= ?')
    params.push(filters.maxDifficulty)
  }

  return { clauses, params }
}

function orderBySql(sort: SearchSort, fts: boolean): string {
  switch (sort) {
    case 'updated':
      return 'n.updated_at DESC, n.id ASC'
    case 'importance':
      return 'n.importance DESC, n.updated_at DESC, n.id ASC'
    case 'difficulty':
      return 'n.difficulty ASC, n.updated_at DESC, n.id ASC'
    case 'relevance':
    default:
      return fts ? 'score ASC, n.updated_at DESC, n.id ASC' : 'n.updated_at DESC, n.id ASC'
  }
}

const REVIEW_GRADES: ReviewGrade[] = ['again', 'hard', 'good', 'easy']

function parseReviewState(value: unknown): ReviewState | undefined {
  let parsed: unknown
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  const raw = parsed as Record<string, unknown>
  const lastGrade = raw.lastGrade
  if (!REVIEW_GRADES.includes(lastGrade as ReviewGrade)) return undefined
  if (
    typeof raw.dueAt !== 'string' ||
    typeof raw.lastReviewedAt !== 'string' ||
    !Number.isFinite(Date.parse(raw.dueAt)) ||
    !Number.isFinite(Date.parse(raw.lastReviewedAt)) ||
    typeof raw.intervalDays !== 'number' ||
    !Number.isFinite(raw.intervalDays) ||
    typeof raw.ease !== 'number' ||
    !Number.isFinite(raw.ease) ||
    typeof raw.reps !== 'number' ||
    !Number.isFinite(raw.reps) ||
    typeof raw.lapses !== 'number' ||
    !Number.isFinite(raw.lapses)
  ) {
    return undefined
  }
  return {
    dueAt: raw.dueAt,
    intervalDays: Math.max(0, Math.trunc(raw.intervalDays)),
    ease: raw.ease,
    reps: Math.max(0, Math.trunc(raw.reps)),
    lapses: Math.max(0, Math.trunc(raw.lapses)),
    lastReviewedAt: raw.lastReviewedAt,
    lastGrade: lastGrade as ReviewGrade
  }
}

function rowToNoteSummary(row: Row): NoteSummary {
  const subjects = toStringArray(parseJsonArray(row.subjects_json))
  const knowledgePoints: KnowledgePointRef[] = []
  for (const item of parseJsonArray(row.knowledge_json)) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Record<string, unknown>
    if (typeof raw.id !== 'string' || typeof raw.name !== 'string') continue
    const ref: KnowledgePointRef = { id: raw.id, name: raw.name }
    if (Array.isArray(raw.paths)) ref.paths = toStringArray(raw.paths)
    if (typeof raw.confidence === 'number') ref.confidence = raw.confidence
    knowledgePoints.push(ref)
  }
  const primary = row.primary_subject
  const metadata: NoteMetadata = {
    subjects,
    knowledgePoints,
    importance: asNumber(row.importance, 3),
    difficulty: asNumber(row.difficulty, 3),
    types: toStringArray(parseJsonArray(row.types_json)) as NoteType[],
    status: (typeof row.status === 'string' && row.status.length > 0 ? row.status : 'unorganized') as NoteStatus,
    tags: toStringArray(parseJsonArray(row.tags_json))
  }
  if (typeof primary === 'string' && primary.length > 0) metadata.primarySubject = primary
  const review = parseReviewState(row.review_json)
  if (review) metadata.review = review
  return {
    id: asString(row.id),
    title: asString(row.title),
    path: asString(row.path),
    summary: asString(row.summary),
    metadata,
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    revision: asNumber(row.revision, 1),
    blockCount: asNumber(row.block_count, 0),
    sourceCount: asNumber(row.source_count, 0)
  }
}

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

function normalizeLimit(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_LIMIT
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit)))
}

function normalizeOffset(offset: unknown): number {
  if (typeof offset !== 'number' || !Number.isFinite(offset)) return 0
  return Math.max(0, Math.trunc(offset))
}

function hashContent(title: string, summary: string, blocks: { id: string; text: string; dataJson: string }[]): string {
  const hash = createHash('sha256')
  hash.update(title)
  hash.update('\u0000')
  hash.update(summary)
  for (const block of blocks) {
    hash.update('\u0000')
    hash.update(block.id)
    hash.update('\u0000')
    hash.update(block.text)
    hash.update('\u0000')
    hash.update(block.dataJson)
  }
  return hash.digest('hex')
}

// ---------------------------------------------------------------------------
// SearchIndex
// ---------------------------------------------------------------------------

export class SearchIndex {
  private readonly db: DatabaseSync
  private closed = false

  private getRowId!: StatementSync
  private upsertNote!: StatementSync
  private deleteBlocks!: StatementSync
  private insertBlock!: StatementSync
  private deleteFtsRow!: StatementSync
  private insertFtsRow!: StatementSync
  private deleteNoteRow!: StatementSync
  private deleteNoteSourceHashes!: StatementSync
  private insertNoteSourceHash!: StatementSync
  private findNoteIdsBySourceHashStmt!: StatementSync
  private countNotesStmt!: StatementSync
  private countBlocksStmt!: StatementSync

  constructor(dbPath: string) {
    if (typeof dbPath !== 'string' || dbPath.length === 0) {
      throw new Error('SearchIndex requires a non-empty database path')
    }
    if (dbPath === ':memory:') {
      this.db = new DatabaseSync(':memory:')
    } else {
      const absolute = resolve(dbPath)
      mkdirSync(dirname(absolute), { recursive: true })
      this.db = new DatabaseSync(absolute)
    }
    this.db.exec('PRAGMA foreign_keys = ON')
    if (dbPath !== ':memory:') {
      try {
        this.db.exec('PRAGMA journal_mode = WAL')
        this.db.exec('PRAGMA synchronous = NORMAL')
      } catch {
        // WAL is an optimization; fall back to SQLite defaults if unavailable.
      }
    }
    this.migrate()
    this.prepareStatements()
  }

  /**
   * Create tables/indexes/FTS5 table if missing. Idempotent; called by the
   * constructor, exposed for callers that want to run migrations explicitly.
   * Fails loudly when FTS5 or JSON1 is unavailable.
   */
  migrate(): void {
    this.assertOpen()
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 1,
        subjects_json TEXT NOT NULL DEFAULT '[]',
        primary_subject TEXT,
        knowledge_json TEXT NOT NULL DEFAULT '[]',
        importance INTEGER NOT NULL DEFAULT 3,
        difficulty INTEGER NOT NULL DEFAULT 3,
        types_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'unorganized',
        tags_json TEXT NOT NULL DEFAULT '[]',
        block_count INTEGER NOT NULL DEFAULT 0,
        source_count INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL DEFAULT '',
        source_hash TEXT NOT NULL DEFAULT '',
        review_json TEXT NOT NULL DEFAULT 'null'
      );
      CREATE TABLE IF NOT EXISTS blocks (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        type TEXT NOT NULL DEFAULT 'paragraph',
        text TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT 'source_excerpt',
        data_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_blocks_note_position ON blocks(note_id, position);
      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        title,
        body,
        tags,
        knowledge,
        tokenize = 'unicode61 remove_diacritics 2'
      );
      CREATE TABLE IF NOT EXISTS note_source_hashes (
        note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        content_hash TEXT NOT NULL,
        PRIMARY KEY (note_id, content_hash)
      );
    `)
    // Additive, idempotent migrations for older index databases. SQLite has no
    // ADD COLUMN IF NOT EXISTS, so check PRAGMA table_info first. Nothing here
    // drops or rebuilds existing tables, so old indexes keep their rows.
    const columns = this.db
      .prepare('PRAGMA table_info(notes)')
      .all()
      .map((column) => asString(column.name))
    const ensureColumn = (name: string, definition: string): void => {
      if (!columns.includes(name)) {
        this.db.exec(`ALTER TABLE notes ADD COLUMN ${name} ${definition}`)
        columns.push(name)
      }
    }
    ensureColumn('review_json', "TEXT NOT NULL DEFAULT 'null'")
    ensureColumn('content_hash', "TEXT NOT NULL DEFAULT ''")
    ensureColumn('source_hash', "TEXT NOT NULL DEFAULT ''")
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_note_source_hashes_hash ON note_source_hashes(content_hash);
      CREATE INDEX IF NOT EXISTS idx_notes_content_hash ON notes(content_hash);
      CREATE INDEX IF NOT EXISTS idx_notes_source_hash ON notes(source_hash);
    `)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private prepareStatements(): void {
    this.getRowId = this.db.prepare('SELECT rowid AS rowid FROM notes WHERE id = ?')
    this.upsertNote = this.db.prepare(`
      INSERT INTO notes (
        id, path, title, summary, created_at, updated_at, revision,
        subjects_json, primary_subject, knowledge_json, importance, difficulty,
        types_json, status, tags_json, block_count, source_count, content_hash,
        source_hash, review_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        path = excluded.path,
        title = excluded.title,
        summary = excluded.summary,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        revision = excluded.revision,
        subjects_json = excluded.subjects_json,
        primary_subject = excluded.primary_subject,
        knowledge_json = excluded.knowledge_json,
        importance = excluded.importance,
        difficulty = excluded.difficulty,
        types_json = excluded.types_json,
        status = excluded.status,
        tags_json = excluded.tags_json,
        block_count = excluded.block_count,
        source_count = excluded.source_count,
        content_hash = excluded.content_hash,
        source_hash = CASE WHEN excluded.source_hash <> '' THEN excluded.source_hash ELSE notes.source_hash END,
        review_json = excluded.review_json
    `)
    this.deleteBlocks = this.db.prepare('DELETE FROM blocks WHERE note_id = ?')
    this.insertBlock = this.db.prepare(
      'INSERT INTO blocks (id, note_id, position, type, text, origin, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    this.deleteFtsRow = this.db.prepare('DELETE FROM notes_fts WHERE rowid = ?')
    this.insertFtsRow = this.db.prepare(
      'INSERT INTO notes_fts (rowid, title, body, tags, knowledge) VALUES (?, ?, ?, ?, ?)'
    )
    this.deleteNoteRow = this.db.prepare('DELETE FROM notes WHERE id = ?')
    this.deleteNoteSourceHashes = this.db.prepare('DELETE FROM note_source_hashes WHERE note_id = ?')
    this.insertNoteSourceHash = this.db.prepare(
      'INSERT OR IGNORE INTO note_source_hashes (note_id, content_hash) VALUES (?, ?)'
    )
    this.findNoteIdsBySourceHashStmt = this.db.prepare(`
      SELECT note_id FROM (
        SELECT note_id AS note_id FROM note_source_hashes WHERE content_hash = ?
        UNION
        SELECT id AS note_id FROM notes WHERE source_hash = ?
        UNION
        SELECT id AS note_id FROM notes WHERE content_hash = ?
      ) ORDER BY note_id ASC
    `)
    this.countNotesStmt = this.db.prepare('SELECT COUNT(*) AS c FROM notes')
    this.countBlocksStmt = this.db.prepare('SELECT COUNT(*) AS c FROM blocks')
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('SearchIndex is closed')
  }

  /** Run `fn` atomically. Uses SAVEPOINTs so it composes with indexNote(). */
  private withSavepoint(name: string, fn: () => void): void {
    this.db.exec(`SAVEPOINT ${name}`)
    try {
      fn()
      this.db.exec(`RELEASE ${name}`)
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO ${name}`)
        this.db.exec(`RELEASE ${name}`)
      } catch {
        // Preserve the original error.
      }
      throw error
    }
  }

  /**
   * Run `fn` inside one transaction. Useful for bulk indexing: wrapping many
   * indexNote() calls in a single outer transaction is dramatically faster.
   * Nested calls (and indexNote's own savepoints) are supported.
   */
  transaction<T>(fn: () => T): T {
    this.assertOpen()
    let result!: T
    this.withSavepoint('zhixia_tx', () => {
      result = fn()
    })
    return result
  }

  /**
   * Insert or update one note: upsert `notes`, replace its `blocks`, refresh
   * its `notes_fts` row (rowid === notes.rowid). Idempotent and atomic.
   *
   * `sourceHash` is an optional fingerprint of the note's primary source
   * (e.g. sha256 of the imported file bytes). When omitted, the previously
   * stored source hash (if any) is preserved across re-indexing.
   */
  indexNote(pkg: NotePackageData, filePath?: string, sourceHash?: string): void {
    this.assertOpen()
    const manifest = pkg.manifest
    if (!manifest || typeof manifest.noteId !== 'string' || manifest.noteId.length === 0) {
      throw new Error('indexNote: pkg.manifest.noteId is required')
    }
    const noteId = manifest.noteId
    const title = typeof manifest.title === 'string' ? manifest.title : ''
    const summary = typeof manifest.summary === 'string' ? manifest.summary : ''
    const metadata: NoteMetadata = manifest.metadata ?? {
      subjects: [],
      knowledgePoints: [],
      importance: 3,
      difficulty: 3,
      types: ['detail_note'],
      status: 'unorganized',
      tags: []
    }
    const sourceBlocks: Block[] = Array.isArray(pkg.blocks) ? pkg.blocks : []

    const blocks = sourceBlocks.map((block, index) => {
      const data: BlockData = block.data ?? {}
      const text = flattenBlockText(data)
      return {
        id: typeof block.id === 'string' && block.id.length > 0 ? block.id : `${noteId}_blk_${index}`,
        type: typeof block.type === 'string' ? block.type : 'paragraph',
        origin: typeof block.origin === 'string' ? block.origin : 'source_excerpt',
        text,
        dataJson: JSON.stringify(data)
      }
    })

    const subjects = uniqueStrings(metadata.subjects)
    const tags = uniqueStrings(metadata.tags)
    const types = uniqueStrings(metadata.types)
    const status = typeof metadata.status === 'string' && metadata.status.length > 0 ? metadata.status : 'unorganized'
    const primarySubject = typeof metadata.primarySubject === 'string' && metadata.primarySubject.length > 0 ? metadata.primarySubject : null
    const knowledgePoints = Array.isArray(metadata.knowledgePoints) ? metadata.knowledgePoints : []
    const knowledgeNames: string[] = []
    const knowledgePaths: string[] = []
    for (const kp of knowledgePoints) {
      if (!kp || typeof kp !== 'object') continue
      if (typeof kp.name === 'string' && kp.name.length > 0) knowledgeNames.push(kp.name)
      if (Array.isArray(kp.paths)) {
        for (const path of kp.paths) if (typeof path === 'string' && path.length > 0) knowledgePaths.push(path)
      }
    }
    const importance = Number.isFinite(metadata.importance) ? Math.trunc(metadata.importance) : 3
    const difficulty = Number.isFinite(metadata.difficulty) ? Math.trunc(metadata.difficulty) : 3

    // Tokenized fields (the same segmenter/tokenizer used for queries).
    const titleTokens = segmentText(title).join(' ')
    const bodyTokens = segmentText([summary, ...blocks.map((block) => block.text)].filter((part) => part.length > 0).join('\n')).join(' ')
    const tagTokens = segmentText(tags.join(' ')).join(' ')
    const knowledgeTokens = segmentText(
      [...knowledgeNames, ...knowledgePaths, ...subjects, primarySubject ?? ''].filter((part) => part.length > 0).join('\n')
    ).join(' ')

    const contentHash = normalizeSourceHash(
      manifest.hashes?.['blocks.jsonl'] ??
        manifest.hashes?.['manifest.json'] ??
        hashContent(title, summary, blocks)
    )
    const noteSourceHash = normalizeSourceHash(sourceHash)
    // Every distinct source content hash in the package, normalized. These are
    // what findNoteIdsBySourceHash() matches for existing notes.
    const sourceHashes = new Set<string>()
    for (const source of Array.isArray(pkg.sources) ? pkg.sources : []) {
      if (!source || typeof source !== 'object') continue
      const normalized = normalizeSourceHash(source.contentHash)
      if (normalized.length > 0) sourceHashes.add(normalized)
    }

    this.withSavepoint('zhixia_index_note', () => {
      this.upsertNote.run(
        noteId,
        filePath ?? '',
        title,
        summary,
        manifest.createdAt ?? '',
        manifest.updatedAt ?? '',
        Number.isFinite(manifest.revision) ? Math.trunc(manifest.revision) : 1,
        JSON.stringify(subjects),
        primarySubject,
        JSON.stringify(knowledgePoints),
        importance,
        difficulty,
        JSON.stringify(types),
        status,
        JSON.stringify(tags),
        blocks.length,
        Array.isArray(pkg.sources) ? pkg.sources.length : 0,
        contentHash,
        noteSourceHash,
        JSON.stringify(metadata.review ?? null)
      )
      const row = this.getRowId.get(noteId)
      if (!row) throw new Error(`indexNote: failed to read rowid for note ${noteId}`)
      const rowid = asNumber(row.rowid)
      this.deleteBlocks.run(noteId)
      for (let position = 0; position < blocks.length; position++) {
        const block = blocks[position]
        this.insertBlock.run(block.id, noteId, position, block.type, block.text, block.origin, block.dataJson)
      }
      this.deleteFtsRow.run(rowid)
      this.insertFtsRow.run(rowid, titleTokens, bodyTokens, tagTokens, knowledgeTokens)
      this.deleteNoteSourceHashes.run(noteId)
      for (const hash of sourceHashes) this.insertNoteSourceHash.run(noteId, hash)
    })
  }

  /** Remove a note, its blocks and its FTS row. No-op for unknown ids. */
  removeNote(noteId: string): void {
    this.assertOpen()
    if (typeof noteId !== 'string' || noteId.length === 0) return
    this.withSavepoint('zhixia_remove_note', () => {
      const row = this.getRowId.get(noteId)
      if (row) {
        const rowid = asNumber(row.rowid)
        this.deleteFtsRow.run(rowid)
      }
      this.deleteBlocks.run(noteId)
      this.deleteNoteSourceHashes.run(noteId)
      this.deleteNoteRow.run(noteId)
    })
  }

  /** Delete every note, block, source hash and FTS row. */
  clear(): void {
    this.assertOpen()
    this.withSavepoint('zhixia_clear', () => {
      this.db.exec('DELETE FROM note_source_hashes; DELETE FROM notes_fts; DELETE FROM blocks; DELETE FROM notes;')
    })
  }

  stats(): SearchStats {
    this.assertOpen()
    const notes = asNumber(this.countNotesStmt.get()?.c)
    const blocks = asNumber(this.countBlocksStmt.get()?.c)
    return { notes, blocks }
  }

  /**
   * Find note ids whose indexed content matches `contentHash`.
   *
   * Matching is a UNION over three normalized, parameterized sources:
   * `note_source_hashes.content_hash` (all `pkg.sources[].contentHash` values
   * recorded by indexNote), `notes.source_hash` (explicit source hash passed
   * to indexNote, e.g. sha256 of the imported file bytes) and
   * `notes.content_hash` (legacy note-level content hash). The hash is
   * trimmed and lowercased; an empty hash always returns [].
   *
   * Results are distinct and sorted by note id for deterministic dedup plans.
   */
  findNoteIdsBySourceHash(contentHash: string): string[] {
    this.assertOpen()
    const normalized = normalizeSourceHash(contentHash)
    if (normalized.length === 0) return []
    const rows = this.findNoteIdsBySourceHashStmt.all(normalized, normalized, normalized)
    return rows.map((row) => asString(row.note_id))
  }

  /**
   * Bulk form of findNoteIdsBySourceHash(). Returns a map keyed by normalized
   * hash; hashes with no matching note are omitted. `existing` is directly
   * usable as the `existing` option of planImportBatch().
   *
   * SQL placeholders are generated only for `?` markers; hash values always
   * travel as bound parameters.
   */
  findNoteIdsBySourceHashes(contentHashes: readonly string[]): Map<string, string[]> {
    this.assertOpen()
    const result = new Map<string, string[]>()
    if (!Array.isArray(contentHashes)) return result
    const unique: string[] = []
    const seen = new Set<string>()
    for (const raw of contentHashes) {
      const normalized = normalizeSourceHash(raw)
      if (normalized.length === 0 || seen.has(normalized)) continue
      seen.add(normalized)
      unique.push(normalized)
    }
    const CHUNK_SIZE = 200
    for (let start = 0; start < unique.length; start += CHUNK_SIZE) {
      const chunk = unique.slice(start, start + CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = this.db
        .prepare(
          `SELECT hash, note_id FROM (
             SELECT content_hash AS hash, note_id AS note_id FROM note_source_hashes WHERE content_hash IN (${placeholders})
             UNION
             SELECT source_hash AS hash, id AS note_id FROM notes WHERE source_hash IN (${placeholders})
             UNION
             SELECT content_hash AS hash, id AS note_id FROM notes WHERE content_hash IN (${placeholders})
           ) ORDER BY hash ASC, note_id ASC`
        )
        .all(...chunk, ...chunk, ...chunk)
      for (const row of rows) {
        const hash = asString(row.hash)
        const noteId = asString(row.note_id)
        if (hash.length === 0 || noteId.length === 0) continue
        const list = result.get(hash)
        if (!list) {
          result.set(hash, [noteId])
        } else if (!list.includes(noteId)) {
          list.push(noteId)
        }
      }
    }
    return result
  }

  /**
   * Return every indexed note, newest first. Used by the knowledge map when it
   * needs the whole library rather than one search page.
   */
  listAll(): NoteSummary[] {
    this.assertOpen()
    const rows = this.db.prepare('SELECT n.* FROM notes n ORDER BY n.updated_at DESC, n.id ASC').all()
    return rows.map(rowToNoteSummary)
  }

  private executeSearch(
    mode: QueryMode,
    plan: QueryPlan,
    filter: WhereFragment,
    sort: SearchSort,
    limit: number,
    offset: number
  ): { rows: Row[]; total: number } {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    let from = 'FROM notes n'
    let scoreExpr = '0'
    let order = orderBySql(sort, false)

    const addLikeRequired = (terms: string[]): void => {
      for (const term of terms) {
        clauses.push(LIKE_CONDITION)
        params.push(...likeParams(term))
      }
    }
    const addExcluded = (terms: string[]): void => {
      for (const term of terms) {
        clauses.push(`NOT ${LIKE_CONDITION}`)
        params.push(...likeParams(term))
      }
    }

    if (mode === 'fts') {
      from = 'FROM notes n JOIN notes_fts ON notes_fts.rowid = n.rowid'
      clauses.push('notes_fts MATCH ?')
      params.push(plan.ftsQuery)
      scoreExpr = `bm25(notes_fts, ${BM25_WEIGHTS})`
      order = orderBySql(sort, true)
      // FTS covers the tokenized included terms; the rest stays literal/SQL.
      addLikeRequired(plan.likeTerms)
      addLikeRequired(plan.phrases)
      addExcluded(plan.exclude)
    } else if (mode === 'like') {
      addLikeRequired(plan.include)
      addLikeRequired(plan.phrases)
      addExcluded(plan.exclude)
    } else {
      addExcluded(plan.exclude)
    }

    clauses.push(...filter.clauses)
    params.push(...filter.params)
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''

    const total = asNumber(this.db.prepare(`SELECT COUNT(*) AS c ${from} ${whereSql}`).get(...params)?.c)
    const rows = this.db
      .prepare(`SELECT ${NOTE_COLUMNS}, ${scoreExpr} AS score ${from} ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...params, limit, offset)
    return { rows, total }
  }

  /**
   * Search notes. Empty query -> list mode. FTS-able included terms -> fts
   * mode (bm25). Otherwise -> like mode. Quoted phrases and -excluded terms
   * are always enforced with LIKE over title/summary/blocks (parameterized).
   */
  search(options: SearchOptions = {}): SearchResult {
    this.assertOpen()
    const started = performance.now()
    const query = typeof options.query === 'string' ? options.query : ''
    const plan = planQuery(query)
    const filter = buildFilterClauses(options.filters)
    const limit = normalizeLimit(options.limit)
    const offset = normalizeOffset(options.offset)
    const sort: SearchSort = options.sort ?? 'relevance'

    let mode: QueryMode
    let outcome: { rows: Row[]; total: number }
    if (plan.ftsQuery.length > 0) {
      try {
        outcome = this.executeSearch('fts', plan, filter, sort, limit, offset)
        mode = 'fts'
      } catch {
        // FTS5 rejected the expression: degrade to parameterized LIKE.
        outcome = this.executeSearch('like', plan, filter, sort, limit, offset)
        mode = 'like'
      }
    } else if (plan.include.length > 0 || plan.phrases.length > 0) {
      outcome = this.executeSearch('like', plan, filter, sort, limit, offset)
      mode = 'like'
    } else {
      outcome = this.executeSearch('list', plan, filter, sort, limit, offset)
      mode = 'list'
    }

    const blocksByNote = new Map<string, string[]>()
    const noteIds = outcome.rows.map((row) => asString(row.id))
    if (noteIds.length > 0) {
      const placeholders = noteIds.map(() => '?').join(', ')
      const blockRows = this.db
        .prepare(`SELECT note_id, text FROM blocks WHERE note_id IN (${placeholders}) ORDER BY note_id ASC, position ASC`)
        .all(...noteIds)
      for (const blockRow of blockRows) {
        const noteId = asString(blockRow.note_id)
        let list = blocksByNote.get(noteId)
        if (!list) {
          list = []
          blocksByNote.set(noteId, list)
        }
        list.push(asString(blockRow.text))
      }
    }

    const snippetTerms = mode === 'list' ? [] : [...plan.phrases, ...plan.include]
    const hits: SearchHit[] = outcome.rows.map((row) => {
      const note = rowToNoteSummary(row)
      const snippet = makeSnippet(blocksByNote.get(note.id) ?? [], snippetTerms, note.summary, note.title)
      return { note, snippet, score: asNumber(row.score, 0) }
    })

    const tookMs = Math.round((performance.now() - started) * 1000) / 1000
    return { hits, total: outcome.total, tookMs, queryMode: mode }
  }
}

/** Kept for symmetry with tests/benchmarks that want the tokenizer's stopword set. */
export function isStopword(token: string): boolean {
  return STOPWORDS.has(token)
}
