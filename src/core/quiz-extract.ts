/**
 * Local question extraction ("原文摘题").
 *
 * Reads existing `type: 'question'` blocks from selected notes and turns them
 * into a quiz without calling a model. Questions without a usable answer are
 * skipped with warnings instead of being guessed.
 */
import type { Block } from './types'
import { isRecord } from './ai/provider'
import { ProviderError } from './ai/types'
import { newId, nowIso } from './ids'
import {
  normalizeQuizPreset,
  normalizeQuizSources,
  QUIZ_MULTI_SOURCE_TITLE,
  resolveQuizCount,
  type Quiz,
  type QuizInput,
  type QuizQuestion,
  type QuizQuestionType,
  type QuizSource,
  type QuizSourceRef
} from './quiz'

export interface ExtractQuizResult {
  quiz: Quiz
  warnings: string[]
}

const TRUE_VALUES = new Set(['true', 't', 'yes', 'y', '1', '正确', '对', '是', '√', '✓'])
const FALSE_VALUES = new Set(['false', 'f', 'no', 'n', '0', '错误', '错', '否', '×', '✗', '✘', 'x'])
const QUESTION_LABEL = /^第\s*\d+\s*题/

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ')
}

function parseJudge(value: unknown): string | undefined {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  const normalized = normalizeText(String(value))
  if (TRUE_VALUES.has(normalized)) return 'true'
  if (FALSE_VALUES.has(normalized)) return 'false'
  return undefined
}

function stripOptionLabel(option: string): string {
  return option.replace(/^\s*[a-z]\s*[.、:：)．]\s*/i, '').trim()
}

function resolveOption(candidate: string, options: string[]): number {
  const normalized = normalizeText(candidate)
  if (!normalized) return -1
  for (let i = 0; i < options.length; i += 1) {
    if (normalizeText(options[i]) === normalized) return i
  }
  const letter = /^([a-z])$/.exec(normalized)
  if (letter) {
    const index = letter[1].charCodeAt(0) - 97
    return index >= 0 && index < options.length ? index : -1
  }
  for (let i = 0; i < options.length; i += 1) {
    if (normalizeText(stripOptionLabel(options[i])) === normalized) return i
  }
  return -1
}

/** Resolve one or several answer fragments (e.g. "A、C" or ["A", "C"]). */
function resolveOptionIndexes(raw: unknown, options: string[]): number[] {
  const values = Array.isArray(raw) ? raw : [raw]
  const indexes: number[] = []
  const add = (candidate: string): void => {
    const whole = resolveOption(candidate, options)
    if (whole >= 0) {
      if (!indexes.includes(whole)) indexes.push(whole)
      return
    }
    const compact = candidate.trim()
    if (/^[a-z]+$/i.test(compact) && compact.length > 1) {
      for (const letter of compact) {
        const index = resolveOption(letter, options)
        if (index >= 0 && !indexes.includes(index)) indexes.push(index)
      }
      return
    }
    for (const part of compact.split(/[,，、;；|｜\n]/)) {
      const index = resolveOption(part, options)
      if (index >= 0 && !indexes.includes(index)) indexes.push(index)
    }
  }
  for (const value of values) {
    if (typeof value === 'string' || typeof value === 'number') add(String(value))
  }
  return indexes
}

function answerText(raw: unknown): string {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => String(item).trim())
      .filter(Boolean)
      .join(' | ')
  }
  return raw === undefined || raw === null ? '' : String(raw).trim()
}

function difficultyOf(value: unknown, fallback?: 1 | 2 | 3 | 4 | 5): 1 | 2 | 3 | 4 | 5 | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.min(5, Math.max(1, Math.round(value))) as 1 | 2 | 3 | 4 | 5
  }
  return fallback
}

function normalizeInputDifficulty(value: unknown): 1 | 2 | 3 | 4 | 5 | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(5, Math.max(1, Math.round(value))) as 1 | 2 | 3 | 4 | 5
}

interface ExtractContext {
  source: QuizSource
  section: string
  difficulty?: 1 | 2 | 3 | 4 | 5
}

function extractOne(
  block: Pick<Block, 'id' | 'data'>,
  context: ExtractContext
): Omit<QuizQuestion, 'id'> | undefined {
  const data = isRecord(block.data) ? block.data : undefined
  if (!data) return undefined
  const stem = typeof data.stem === 'string' ? data.stem.trim() : ''
  if (!stem || data.answer === undefined || data.answer === null) return undefined

  const rawOptions = Array.isArray(data.options)
    ? data.options.filter((option): option is string => typeof option === 'string')
    : []
  const options = rawOptions.map(stripOptionLabel).filter(Boolean)
  const sourceBlockIds = [block.id]
  const base: Omit<QuizQuestion, 'id'> = {
    type: 'fill',
    ...(context.section ? { section: context.section } : {}),
    stem,
    answer: '',
    sourceBlockIds,
    sourceNoteIds: [context.source.noteId],
    ...(context.source.url ? { sourceUrls: [context.source.url] } : {}),
    ...(difficultyOf(data.difficulty, context.difficulty) !== undefined
      ? { difficulty: difficultyOf(data.difficulty, context.difficulty) }
      : {})
  }
  const explanation = typeof data.analysis === 'string' ? data.analysis.trim() : ''

  if (options.length >= 2) {
    // Normalization may create duplicate option texts; such a question is ambiguous.
    const unique = new Set(options.map(normalizeText))
    if (unique.size !== options.length) return undefined
    const indexes = resolveOptionIndexes(data.answer, options)
    if (indexes.length === 0) return undefined
    const declared = data.questionType ?? data.type
    const type: QuizQuestionType =
      declared === 'multiple' || indexes.length > 1 ? 'multiple' : 'single'
    const answer =
      type === 'multiple'
        ? indexes.sort((a, b) => a - b).map((index) => options[index]).join(', ')
        : options[indexes[0]]
    return {
      ...base,
      type,
      options,
      answer,
      ...(explanation ? { explanation } : {})
    }
  }

  const judge = parseJudge(data.answer)
  const declared = data.questionType ?? data.type
  if (declared === 'judge') {
    if (judge === undefined) return undefined
    return { ...base, type: 'judge', answer: judge, ...(explanation ? { explanation } : {}) }
  }
  if (declared !== 'short' && declared !== 'fill' && judge !== undefined) {
    return { ...base, type: 'judge', answer: judge, ...(explanation ? { explanation } : {}) }
  }

  const answer = answerText(data.answer)
  if (!answer) return undefined
  const type: QuizQuestionType =
    declared === 'short' || (declared !== 'fill' && answer.length > 40) ? 'short' : 'fill'
  return { ...base, type, answer, ...(explanation ? { explanation } : {}) }
}

function sectionOf(block: Block, current: string): string {
  const data = isRecord(block.data) ? block.data : undefined
  const text = data && typeof data.text === 'string' ? data.text.trim() : ''
  if (!text || QUESTION_LABEL.test(text)) return current
  if (data && typeof data.level === 'number' && data.level > 2 && current) return current
  return text.slice(0, 80)
}

/**
 * Extract up to `count` questions from the selected notes.
 * Throws INVALID_REQUEST when no usable question block exists.
 */
export function extractQuizFromSources(input: QuizInput): ExtractQuizResult {
  const sources = normalizeQuizSources(input)
  const preset = normalizeQuizPreset(input.preset)
  const desired = resolveQuizCount(input.count, preset)
  const difficulty = normalizeInputDifficulty(input.difficulty)
  const questions: QuizQuestion[] = []
  const warnings: string[] = []
  let skipped = 0
  let sawQuestion = false

  for (const source of sources) {
    let section = ''
    for (const block of source.blocks) {
      if (!isRecord(block)) continue
      if (block.type === 'heading') {
        section = sectionOf(block as unknown as Block, section)
        continue
      }
      if (block.type !== 'question') continue
      sawQuestion = true
      if (questions.length >= desired) break
      const extracted = extractOne(block as unknown as Pick<Block, 'id' | 'data'>, {
        source,
        section,
        ...(difficulty !== undefined ? { difficulty } : {})
      })
      if (!extracted) {
        skipped += 1
        continue
      }
      questions.push({ id: newId('q'), ...extracted })
    }
    if (questions.length >= desired) break
  }

  if (!sawQuestion) {
    throw new ProviderError(
      'INVALID_REQUEST',
      '所选笔记中没有“题目”块。可先导入含题目的笔记，或改用 AI 出题/联网搜题。'
    )
  }
  if (questions.length === 0) {
    throw new ProviderError(
      'INVALID_REQUEST',
      `找到 ${skipped} 个题目块，但都缺少可用题干、选项或答案，无法直接摘题。`
    )
  }
  if (questions.length < desired) {
    warnings.push(`所选笔记只找到 ${questions.length} 道可用题目，少于目标的 ${desired} 题。`)
  }
  if (skipped > 0) {
    warnings.push(`有 ${skipped} 个题目块缺少可用题干、选项或答案，已跳过。`)
  }

  const sourceRefs: QuizSourceRef[] = sources.map((source) => ({
    noteId: source.noteId,
    noteTitle: source.noteTitle,
    ...(source.url ? { url: source.url } : {})
  }))
  const first = sourceRefs[0] ?? { noteId: '', noteTitle: '' }
  const quiz: Quiz = {
    id: newId('quiz'),
    noteId: first.noteId,
    noteTitle: sources.length > 1 ? QUIZ_MULTI_SOURCE_TITLE : first.noteTitle,
    sources: sourceRefs,
    questions,
    createdAt: nowIso(),
    mode: 'extract',
    preset
  }
  return { quiz, warnings }
}
