/**
 * Local "related notes" / "similar mistakes" recommendation core for Zhixia.
 *
 * This module is deliberately dependency-free and pure TypeScript: it imports
 * nothing (no Electron, DOM, Node built-ins, network or third-party packages),
 * so the main process can adapt `NoteSummary` / `Block` data into
 * `SimilarityNote` objects and call these functions directly. All results are
 * deterministic for a given input (tie-break: ascending note id).
 *
 * What "similar" means here
 * -------------------------
 * Two notes are considered similar when they share wording or metadata:
 * title, summary, subject, knowledge points, tags and block body text are
 * tokenized and compared with a field-weighted TF-IDF cosine. Structured
 * values (subjects / knowledge points / tags) are compared both as whole
 * labels and as their lexical pieces, so an identical knowledge point or tag
 * counts more than an incidental shared character pair. `types` is NOT scored;
 * it is only used as the mistake filter in `findSimilarMistakes`.
 *
 * A positive score is an editorial hint ("these may be worth reading
 * together"), never a factual claim that two notes state the same thing, and
 * never proof that two mistakes share the same root cause. "Similar mistakes"
 * therefore means "mistake notes whose wording/metadata overlaps most with the
 * target", not "mistakes caused by the same misunderstanding".
 *
 * Scoring
 * -------
 * - Tokenization: CJK bigrams (skipping pairs that contain particles such as
 *   的/了, and skipping a small stopword list) + whole CJK words from
 *   `Intl.Segmenter` (which recovers words like "了解"/"不等式" and splits
 *   unknown compounds consistently) + lowercased ASCII letter/digit words.
 *   Punctuation and English/Chinese function words never become tokens.
 * - Each field contributes `fieldWeight * (1 + ln(tf))` per token, where `tf`
 *   is that token's count inside the field (sublinear term frequency). The
 *   default weights favour title and knowledge points, then summary/subject/
 *   tags, and treat the body as supporting evidence.
 * - IDF is computed over the target plus the scored candidates (the target's
 *   own id is excluded), with smoothed weights that stay >= 1. The score is
 *   the cosine similarity of the weighted vectors, clamped to [0, 1].
 * - A candidate with no shared token/field scores exactly 0. A blank target
 *   (or a blank candidate) scores 0 against everything.
 * - Zero-score candidates are kept by default so callers can see "nothing in
 *   common"; pass `minScore` (for example 0.05) to hide them in a UI list.
 */

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Minimal note shape the similarity core needs. The main process adapts its
 * own note model (manifest + block text) to this interface; extra properties
 * are allowed and preserved on the returned `note`.
 */
export interface SimilarityNote {
  id: string
  title: string
  summary?: string
  subjects?: string[]
  /** Knowledge-point names or breadcrumb paths (e.g. "数学 / 函数 / 导数"). */
  knowledgePoints?: string[]
  tags?: string[]
  /** Note types, e.g. "mistake". Only used to filter similar mistakes. */
  types?: string[]
  /** Plain block body text (flattened markdown is fine). */
  text?: string
}

/** Per-field weights used when building a note's token profile. */
export interface SimilarityWeights {
  title: number
  summary: number
  subjects: number
  knowledgePoints: number
  tags: number
  text: number
}

export interface SimilarNotesOptions {
  /** Maximum results. Defaults to 5; 0 (or a negative value) returns []. */
  limit?: number
  /** Inclusive lower bound for kept matches. Defaults to 0 (keep score-0 rows). */
  minScore?: number
  /** Partial overrides for the default field weights. */
  weights?: Partial<SimilarityWeights>
}

export interface SimilarNoteMatch<T extends SimilarityNote = SimilarityNote> {
  note: T
  /** Field-weighted TF-IDF cosine similarity, clamped to [0, 1]. */
  score: number
  /** A few shared keywords (structured labels first), at most MAX_SHARED_KEYWORDS. */
  shared: string[]
}

/**
 * Default field weights: title and knowledge points are the strongest intent
 * signals; summary, subject and tags are medium; body text is supporting
 * evidence and is diluted across many words. `types` is intentionally absent.
 */
export const DEFAULT_SIMILARITY_WEIGHTS: Readonly<Required<SimilarityWeights>> = Object.freeze({
  title: 3,
  summary: 2,
  subjects: 2,
  knowledgePoints: 3,
  tags: 2,
  text: 1
})

export const DEFAULT_SIMILARITY_LIMIT = 5
/** Cap for the illustrative `shared` keyword list. */
export const MAX_SHARED_KEYWORDS = 6

// ---------------------------------------------------------------------------
// Normalization & tokenization
// ---------------------------------------------------------------------------

const CJK_RANGES = '\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF'
const CJK_ONLY_RE = new RegExp(`^[${CJK_RANGES}]+$`)
const TOKEN_RUN_GLOBAL_RE = new RegExp(`[${CJK_RANGES}]+|[a-z0-9]+`, 'g')
const LABEL_PATH_SEPARATOR = /\s*(?:\/|>|→)\s*/u

/**
 * Particle/suffix characters whose presence in a raw bigram usually marks a
 * phrase boundary ("数的", "的几") rather than a lexical word. Whole words
 * containing them (e.g. "目的", "了解", "显著") are still recovered by the
 * segmenter pass in `tokenizeText`, so dropping these bigrams cuts noise
 * without losing those words.
 */
const CJK_PARTICLES = new Set(['的', '了', '着', '过', '吗', '呢', '吧', '啊', '呀', '嘛', '哦'])

/** Chinese function words / discourse fillers that carry no topical signal. */
const CJK_STOPWORDS = new Set([
  '我们', '你们', '他们', '她们', '它们', '咱们', '自己', '这个', '那个', '这些', '那些',
  '这里', '那里', '这样', '那样', '什么', '怎么', '怎样', '为什', '为什么', '一个', '一些',
  '一种', '一样', '一下', '一直', '以及', '还是', '或者', '但是', '可是', '不过', '因为',
  '所以', '如果', '虽然', '然后', '而且', '并且', '已经', '可以', '可能', '应该', '需要',
  '进行', '通过', '关于', '对于', '由于', '根据', '作为', '没有', '不是', '就是', '只是',
  '还有', '也是', '都是', '非常', '比较', '很多', '许多', '任何', '每个', '所有', '其他',
  '其它', '其中', '之一', '时候', '现在', '今天', '明天', '昨天', '起来', '出来', '下来',
  '上来', '进去', '出去', '回来', '回去', '的话', '来说', '而言', '一般', '通常', '例如',
  '比如', '即可', '于是', '同时', '此外', '另外', '因此', '从而', '甚至', '为了', '除了',
  '接着', '沿着', '随着'
])

/** English function words. */
const EN_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'as', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'and', 'or', 'but', 'not', 'no', 'it', 'its', 'this',
  'that', 'these', 'those', 'i', 'you', 'he', 'she', 'we', 'they', 'them', 'his', 'her', 'our',
  'your', 'their', 'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'can', 'could',
  'should', 'if', 'then', 'than', 'so', 'such', 'into', 'about', 'over', 'under', 'again', 'once',
  'here', 'there', 'when', 'where', 'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more',
  'most', 'other', 'some', 'only', 'own', 'same', 'too', 'very', 'just', 'also'
])

const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })

/**
 * Normalize text for comparison: compatibility decomposition (full-width
 * letters/digits, circled numbers, etc.), strip combining marks, lowercase,
 * and replace punctuation/symbols/whitespace with single spaces.
 */
export function normalizeText(input: string | null | undefined): string {
  if (typeof input !== 'string' || input.length === 0) return ''
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/**
 * Tokenize text for similarity scoring.
 *
 * Returns tokens in source order with duplicates preserved (so callers can
 * derive term frequencies):
 * - whole CJK words of length >= 2 from `Intl.Segmenter` (capped by the
 *   stopword list),
 * - raw CJK bigrams from every CJK run, skipping bigrams that contain a
 *   particle or are stopwords (this keeps unknown/technical terms matchable
 *   even when the segmenter splits them into single characters),
 * - a single CJK character only when it is a standalone run, not a particle
 *   or stopword,
 * - lowercased ASCII letter/digit runs, minus English stopwords.
 *
 * Punctuation never reaches a token; a text made only of punctuation and
 * function words produces `[]`.
 */
export function tokenizeText(input: string | null | undefined): string[] {
  const normalized = normalizeText(input)
  if (normalized.length === 0) return []

  const tokens: string[] = []

  // Whole CJK words from the segmenter. This recovers words whose raw bigram
  // would be dropped (e.g. "了解", "目的") and reliably splits compounds the
  // raw bigram pass only sees as overlapping pairs (e.g. "不等式").
  for (const segment of segmenter.segment(normalized)) {
    if (!segment.isWordLike) continue
    const word = segment.segment
    if (word.length < 2 || !CJK_ONLY_RE.test(word)) continue
    if (CJK_STOPWORDS.has(word)) continue
    tokens.push(word)
  }

  // Raw CJK bigrams + English/number words.
  TOKEN_RUN_GLOBAL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TOKEN_RUN_GLOBAL_RE.exec(normalized)) !== null) {
    const run = match[0]
    if (CJK_ONLY_RE.test(run)) {
      if (run.length === 1) {
        if (!CJK_PARTICLES.has(run) && !CJK_STOPWORDS.has(run)) tokens.push(run)
        continue
      }
      for (let i = 0; i + 1 < run.length; i++) {
        if (CJK_PARTICLES.has(run[i]) || CJK_PARTICLES.has(run[i + 1])) continue
        const bigram = run.slice(i, i + 2)
        if (CJK_STOPWORDS.has(bigram)) continue
        tokens.push(bigram)
      }
    } else if (!EN_STOPWORDS.has(run)) {
      tokens.push(run)
    }
  }

  return tokens
}

// ---------------------------------------------------------------------------
// Preparation: field-weighted term frequencies
// ---------------------------------------------------------------------------

interface PreparedNote<T extends SimilarityNote = SimilarityNote> {
  note: T
  /** token -> field-weighted, sublinear term frequency (before IDF). */
  weights: Map<string, number>
  /** Tokens that are whole structured labels shared via subject/kp/tag fields. */
  labels: Set<string>
}

interface StructuredTokens {
  tokens: string[]
  labels: string[]
}

/**
 * Tokenize a structured value list. Each value is split on breadcrumb
 * separators ("/", ">", "→") and contributes both its normalized whole label
 * and its lexical tokens, so exact knowledge-point/tag matches get extra
 * weight while related phrasing still overlaps.
 */
function collectStructuredTokens(values: readonly string[] | undefined): StructuredTokens {
  const tokens: string[] = []
  const labels: string[] = []
  if (!Array.isArray(values)) return { tokens, labels }

  for (const value of values) {
    if (typeof value !== 'string') continue
    const parts = value
      .split(LABEL_PATH_SEPARATOR)
      .map((part) => part.trim())
      .filter(Boolean)
    for (const part of parts.length > 0 ? parts : [value]) {
      const label = normalizeText(part)
      if (label.length === 0) continue
      labels.push(label)
      tokens.push(label, ...tokenizeText(part))
    }
  }
  return { tokens, labels }
}

function addFieldTokens(
  weights: Map<string, number>,
  fieldWeight: number,
  tokens: readonly string[]
): void {
  if (!(fieldWeight > 0) || tokens.length === 0) return
  const counts = new Map<string, number>()
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1)
  for (const [token, count] of counts) {
    // Sublinear TF: repeating a term helps, but a long body cannot inflate a
    // single term without bound.
    const contribution = fieldWeight * (1 + Math.log(count))
    weights.set(token, (weights.get(token) ?? 0) + contribution)
  }
}

function prepareNote<T extends SimilarityNote>(note: T, fields: SimilarityWeights): PreparedNote<T> {
  const weights = new Map<string, number>()
  const labels = new Set<string>()

  addFieldTokens(weights, fields.title, tokenizeText(note.title))
  addFieldTokens(weights, fields.summary, tokenizeText(note.summary))
  addFieldTokens(weights, fields.text, tokenizeText(note.text))

  const subjects = collectStructuredTokens(note.subjects)
  addFieldTokens(weights, fields.subjects, subjects.tokens)
  for (const label of subjects.labels) labels.add(label)

  const knowledgePoints = collectStructuredTokens(note.knowledgePoints)
  addFieldTokens(weights, fields.knowledgePoints, knowledgePoints.tokens)
  for (const label of knowledgePoints.labels) labels.add(label)

  const tags = collectStructuredTokens(note.tags)
  addFieldTokens(weights, fields.tags, tags.tokens)
  for (const label of tags.labels) labels.add(label)

  return { note, weights, labels }
}

// ---------------------------------------------------------------------------
// TF-IDF cosine
// ---------------------------------------------------------------------------

/**
 * Smoothed IDF over the current call's corpus (target + scored candidates,
 * self excluded). Weights stay >= 1 so a shared token never becomes a
 * zero-weight or NaN dimension, even with a one-document corpus.
 */
function computeIdf(prepared: readonly PreparedNote[]): Map<string, number> {
  const documentFrequency = new Map<string, number>()
  for (const note of prepared) {
    for (const token of note.weights.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1)
    }
  }
  const total = prepared.length
  const idf = new Map<string, number>()
  for (const [token, df] of documentFrequency) {
    idf.set(token, Math.log((total + 1) / (df + 1)) + 1)
  }
  return idf
}

function vectorNorm(weights: ReadonlyMap<string, number>, idf: ReadonlyMap<string, number>): number {
  let sum = 0
  for (const [token, weight] of weights) {
    const value = weight * (idf.get(token) ?? 1)
    sum += value * value
  }
  return Math.sqrt(sum)
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

interface SharedCandidate {
  keyword: string
  weight: number
  structured: boolean
}

/**
 * Pick at most `MAX_SHARED_KEYWORDS` shared keywords. Whole structured labels
 * (subject / knowledge point / tag) come first, then lexical tokens by their
 * contribution to the dot product; ties break lexicographically for
 * determinism.
 */
function sharedKeywords(
  target: PreparedNote,
  candidate: PreparedNote,
  idf: ReadonlyMap<string, number>
): string[] {
  const candidates: SharedCandidate[] = []
  for (const [token, targetWeight] of target.weights) {
    const candidateWeight = candidate.weights.get(token)
    if (candidateWeight === undefined) continue
    const inverse = idf.get(token) ?? 1
    candidates.push({
      keyword: token,
      weight: targetWeight * candidateWeight * inverse * inverse,
      structured: target.labels.has(token) && candidate.labels.has(token)
    })
  }

  candidates.sort((a, b) => {
    if (a.structured !== b.structured) return a.structured ? -1 : 1
    if (b.weight !== a.weight) return b.weight - a.weight
    return compareStrings(a.keyword, b.keyword)
  })

  return candidates.slice(0, MAX_SHARED_KEYWORDS).map((candidate) => candidate.keyword)
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const WEIGHT_KEYS: readonly (keyof SimilarityWeights)[] = [
  'title',
  'summary',
  'subjects',
  'knowledgePoints',
  'tags',
  'text'
]

function resolveWeights(overrides: Partial<SimilarityWeights> | undefined): SimilarityWeights {
  const resolved: SimilarityWeights = { ...DEFAULT_SIMILARITY_WEIGHTS }
  if (!overrides) return resolved
  for (const key of WEIGHT_KEYS) {
    const value = overrides[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      resolved[key] = value
    }
  }
  return resolved
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

function normalizeMinScore(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return value
}

/**
 * Rank candidate notes by similarity to `target`.
 *
 * - Same-id candidates are excluded (the target never recommends itself).
 * - Results are sorted by score descending; equal scores sort by ascending
 *   note id, so the output is deterministic regardless of candidate order.
 * - Scores are TF-IDF cosines clamped to [0, 1]; candidates with no shared
 *   tokens/fields score exactly 0 and are kept unless `minScore` filters them.
 * - The target and candidates are never mutated; no state is shared between
 *   calls.
 */
export function scoreSimilarNotes<T extends SimilarityNote>(
  target: SimilarityNote,
  candidates: readonly T[],
  options: SimilarNotesOptions = {}
): SimilarNoteMatch<T>[] {
  const limit = normalizeLimit(options.limit, DEFAULT_SIMILARITY_LIMIT)
  const minScore = normalizeMinScore(options.minScore)
  if (!target || !Array.isArray(candidates) || candidates.length === 0 || limit === 0) return []

  const weights = resolveWeights(options.weights)
  const targetId = target.id
  const others = candidates.filter((candidate) => {
    if (!candidate || typeof candidate.id !== 'string') return false
    return candidate.id !== targetId
  })
  if (others.length === 0) return []

  const preparedTarget = prepareNote(target, weights)
  const preparedCandidates = others.map((candidate) => prepareNote(candidate, weights))

  // Corpus-local IDF: target + candidates (self excluded). Same input =>
  // same scores; nothing is cached between calls.
  const idf = computeIdf([preparedTarget, ...preparedCandidates])
  const targetNorm = vectorNorm(preparedTarget.weights, idf)

  const matches: SimilarNoteMatch<T>[] = []
  for (const prepared of preparedCandidates) {
    let score = 0
    const candidateNorm = vectorNorm(prepared.weights, idf)
    if (targetNorm > 0 && candidateNorm > 0) {
      let dot = 0
      for (const [token, targetWeight] of preparedTarget.weights) {
        const candidateWeight = prepared.weights.get(token)
        if (candidateWeight === undefined) continue
        const inverse = idf.get(token) ?? 1
        dot += targetWeight * candidateWeight * inverse * inverse
      }
      if (dot > 0) {
        score = Math.min(1, Math.max(0, dot / (targetNorm * candidateNorm)))
      }
    }
    if (score < minScore) continue
    matches.push({
      note: prepared.note,
      score,
      shared: sharedKeywords(preparedTarget, prepared, idf)
    })
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return compareStrings(a.note.id ?? '', b.note.id ?? '')
  })
  return matches.slice(0, limit)
}

/**
 * True when `types` contains "mistake" (case-insensitive, trimmed). Only this
 * flag decides whether a note is treated as a mistake; it does not affect
 * similarity scores.
 */
export function isMistakeNote(note: SimilarityNote): boolean {
  const types = note?.types
  if (!Array.isArray(types)) return false
  return types.some((type) => typeof type === 'string' && type.trim().toLowerCase() === 'mistake')
}

/**
 * Find notes similar to `target` among candidates whose `types` contain
 * "mistake".
 *
 * "Similar" here uses exactly the same field-weighted lexical/metadata
 * overlap as `scoreSimilarNotes` (shared knowledge points, subject, tags, and
 * wording), restricted to mistake notes and excluding the target's own id.
 * It ranks *potentially related* mistakes for review; it does not claim they
 * have the same error cause, are equivalent, or are factually identical.
 *
 * The returned shape is compatible with `scoreSimilarNotes`; limit defaults
 * to 5 and zero-score mistakes are kept (the caller may filter on `score`).
 */
export function findSimilarMistakes<T extends SimilarityNote>(
  target: SimilarityNote,
  candidates: readonly T[],
  limit: number = DEFAULT_SIMILARITY_LIMIT
): SimilarNoteMatch<T>[] {
  if (!Array.isArray(candidates)) return []
  const mistakes = candidates.filter((candidate) => candidate != null && isMistakeNote(candidate))
  return scoreSimilarNotes(target, mistakes, { limit })
}
