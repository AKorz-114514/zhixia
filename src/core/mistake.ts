import { newBlockId } from './ids'
import type { Block, SourceRef } from './types'
import type { Quiz, QuizAnswer, QuizGrade, QuizQuestion } from './quiz'

export interface MistakeBlocksResult {
  blocks: Block[]
  /** Automatically graded questions answered incorrectly. */
  wrongCount: number
  /** Questions that need manual review (currently short-answer questions). */
  manualCount: number
}

const TYPE_LABELS: Record<QuizQuestion['type'], string> = {
  single: '单选',
  multiple: '多选',
  judge: '判断',
  fill: '填空',
  short: '简答'
}

function formatAnswer(answer: QuizAnswer | undefined): string {
  if (answer === undefined) return '（未作答）'
  const text = Array.isArray(answer)
    ? answer.map((part) => String(part).trim()).filter(Boolean).join('；')
    : String(answer).trim()
  return text || '（未作答）'
}

function refsForQuestion(
  question: QuizQuestion,
  sourceRefsByBlockId: Record<string, SourceRef[]>
): SourceRef[] {
  const refs: SourceRef[] = []
  for (const blockId of question.sourceBlockIds) {
    for (const ref of sourceRefsByBlockId[blockId] ?? []) refs.push(ref)
  }
  return refs
}

/**
 * Turn the mistakes of a graded quiz into ordinary note blocks.
 *
 * The note deliberately keeps the original question, the expected answer,
 * the user's answer and the source references. The caller assembles a fresh
 * `.not` package and copies the cited source snapshots.
 *
 * Only questions with `correct === false` or `needsManual === true` are
 * included. A short-answer question is included even though local grading is
 * inconclusive, so the learner can review it against the AI/manual feedback.
 */
export function buildMistakeBlocks(input: {
  quiz: Quiz
  grade: QuizGrade
  sourceRefsByBlockId?: Record<string, SourceRef[]>
}): MistakeBlocksResult {
  const details = new Map(input.grade.details.map((detail) => [detail.questionId, detail]))
  const refsByBlock = input.sourceRefsByBlockId ?? {}
  const blocks: Block[] = []
  let wrongCount = 0
  let manualCount = 0

  input.quiz.questions.forEach((question, index) => {
    const detail = details.get(question.id)
    if (!detail) return
    const wrong = detail.correct === false
    const manual = detail.needsManual
    if (!wrong && !manual) return
    if (wrong) wrongCount += 1
    if (manual) manualCount += 1

    const refs = refsForQuestion(question, refsByBlock)
    const derivedFrom = question.sourceBlockIds[0]
    blocks.push({
      id: newBlockId(),
      type: 'heading',
      version: 1,
      data: {
        text: `第 ${index + 1} 题 · ${TYPE_LABELS[question.type]}${manual ? '（需人工核对）' : '（回答错误）'}`,
        level: 3
      },
      sourceRefs: [],
      origin: 'normalized',
      status: 'accepted'
    })
    blocks.push({
      id: newBlockId(),
      type: 'question',
      version: 1,
      data: {
        stem: question.stem,
        questionType: question.type,
        ...(question.options ? { options: question.options } : {}),
        answer: detail.expected || question.answer,
        ...(detail.explanation ?? question.explanation
          ? { analysis: detail.explanation ?? question.explanation }
          : {}),
        ...(question.difficulty ? { difficulty: question.difficulty } : {})
      },
      sourceRefs: refs,
      origin: 'ai_paraphrase',
      status: 'needs_review',
      ...(derivedFrom ? { derivedFrom } : {})
    })
    blocks.push({
      id: newBlockId(),
      type: 'paragraph',
      version: 1,
      data: { text: `你的答案：${formatAnswer(detail.userAnswer)}` },
      sourceRefs: [],
      origin: 'user_edit',
      status: 'accepted'
    })
  })

  return { blocks, wrongCount, manualCount }
}
