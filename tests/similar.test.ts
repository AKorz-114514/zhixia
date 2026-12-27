import { describe, expect, it } from 'vitest'
import {
  MAX_SHARED_KEYWORDS,
  findSimilarMistakes,
  isMistakeNote,
  normalizeText,
  scoreSimilarNotes,
  tokenizeText,
  type SimilarityNote
} from '../src/core/similar'

function makeNote(partial: Partial<SimilarityNote> & { id: string }): SimilarityNote {
  return { title: '', ...partial }
}

describe('normalizeText / tokenizeText', () => {
  it('normalizes width, case and punctuation', () => {
    expect(normalizeText('  Ｈｅｌｌｏ，WORLD！ 导数（切线） ')).toBe('hello world 导数 切线')
    expect(normalizeText(undefined)).toBe('')
    expect(normalizeText('！！！，，，')).toBe('')
  })

  it('extracts CJK bigrams and English/number words without stopwords or punctuation', () => {
    const tokens = tokenizeText('导数的几何意义与切线，Derivative-Tangent and the 2nd 导数！')
    expect(tokens).toContain('导数')
    expect(tokens).toContain('几何')
    expect(tokens).toContain('意义')
    expect(tokens).toContain('切线')
    expect(tokens).toContain('derivative')
    expect(tokens).toContain('tangent')
    expect(tokens).toContain('2nd')
    // Bigrams crossing the particle "的" are not emitted.
    expect(tokens).not.toContain('数的')
    expect(tokens).not.toContain('的几')
    // English function words and punctuation are dropped.
    expect(tokens).not.toContain('and')
    expect(tokens).not.toContain('the')
    expect(tokens).not.toContain('，')
  })

  it('produces no tokens for punctuation and function words only', () => {
    expect(tokenizeText('的了吗呢 and the of ！！！')).toEqual([])
    expect(tokenizeText('   ')).toEqual([])
  })
})

describe('scoreSimilarNotes', () => {
  const target = makeNote({
    id: 'target',
    title: '导数的几何意义',
    summary: '理解导数与切线斜率之间的关系',
    subjects: ['数学'],
    knowledgePoints: ['导数', '切线'],
    tags: ['高中数学'],
    text: '函数在某一点的导数等于该点切线的斜率，导数反映瞬时变化率。'
  })

  const related = makeNote({
    id: 'related',
    title: '导数的几何意义与切线',
    summary: '导数就是切线斜率，反映瞬时变化率',
    subjects: ['数学'],
    knowledgePoints: ['导数', '切线'],
    tags: ['高中数学'],
    text: '在某点处，切线的斜率等于函数在该点的导数。'
  })

  const somewhatRelated = makeNote({
    id: 'somewhat_related',
    title: '函数的单调性与极值',
    summary: '利用导数判断函数单调性',
    subjects: ['数学'],
    knowledgePoints: ['导数'],
    text: '导数大于零时函数单调递增。'
  })

  const unrelated = makeNote({
    id: 'unrelated',
    title: '光合作用的过程',
    summary: '叶绿体中的光反应和暗反应',
    subjects: ['生物'],
    knowledgePoints: ['光合作用'],
    text: '植物利用光能把二氧化碳和水合成有机物。'
  })

  it('ranks Chinese related notes above partially related and unrelated notes', () => {
    const results = scoreSimilarNotes(target, [unrelated, somewhatRelated, related], { limit: 10 })

    expect(results.map((result) => result.note.id)).toEqual([
      'related',
      'somewhat_related',
      'unrelated'
    ])
    expect(results[0].score).toBeGreaterThan(results[1].score)
    expect(results[1].score).toBeGreaterThan(results[2].score)
    expect(results[2].score).toBe(0)
    for (const result of results) {
      expect(result.score).toBeGreaterThanOrEqual(0)
      expect(result.score).toBeLessThanOrEqual(1)
      expect(result.shared.length).toBeLessThanOrEqual(MAX_SHARED_KEYWORDS)
    }
    // Shared keywords are illustrative: structured labels (导数/切线) appear
    // and there are never too many of them.
    expect(results[0].shared).toContain('导数')
    expect(results[0].shared).toContain('切线')
    expect(results[2].shared).toEqual([])
  })

  it('gives score 0 when only stopwords or punctuation are shared', () => {
    const a = makeNote({
      id: 'a',
      title: '的了吗呢',
      summary: 'and the of',
      text: '！！！？？？'
    })
    const b = makeNote({
      id: 'b',
      title: '的了吗呢',
      summary: 'to in on',
      text: '，，，。。。'
    })

    const [match] = scoreSimilarNotes(a, [b])
    expect(match.score).toBe(0)
    expect(match.shared).toEqual([])
  })

  it('keeps zero-score candidates by default and filters them with minScore', () => {
    const candidates = [related, unrelated]

    const all = scoreSimilarNotes(target, candidates, { limit: 10 })
    expect(all.map((result) => result.note.id)).toEqual(['related', 'unrelated'])
    expect(all[1].score).toBe(0)

    const filtered = scoreSimilarNotes(target, candidates, { limit: 10, minScore: 0.01 })
    expect(filtered.map((result) => result.note.id)).toEqual(['related'])
  })

  it('excludes the candidate whose id equals the target id', () => {
    const sameId = { ...related, id: 'target' }
    const results = scoreSimilarNotes(target, [sameId, related], { limit: 10 })

    expect(results.map((result) => result.note.id)).toEqual(['related'])
  })

  it('honours limit and breaks ties by ascending note id', () => {
    const candidates = ['n7', 'n2', 'n5', 'n1', 'n6', 'n3', 'n4'].map((id) =>
      makeNote({ id, title: '导数的几何意义', text: '切线斜率' })
    )

    const defaults = scoreSimilarNotes(target, candidates)
    expect(defaults).toHaveLength(5)
    expect(defaults.map((result) => result.note.id)).toEqual(['n1', 'n2', 'n3', 'n4', 'n5'])
    expect(defaults[0].score).toBeCloseTo(defaults[4].score, 12)

    expect(scoreSimilarNotes(target, candidates, { limit: 2 }).map((result) => result.note.id)).toEqual([
      'n1',
      'n2'
    ])
    expect(scoreSimilarNotes(target, candidates, { limit: 100 })).toHaveLength(7)
    expect(scoreSimilarNotes(target, candidates, { limit: 0 })).toEqual([])
    expect(scoreSimilarNotes(target, candidates, { limit: -3 })).toEqual([])
  })

  it('handles empty candidate lists and blank target/candidate text', () => {
    expect(scoreSimilarNotes(target, [])).toEqual([])

    const blankTarget = makeNote({ id: 'blank', title: '   ', summary: '', text: '！？。' })
    const candidates = [
      makeNote({ id: 'b', title: '导数与切线', text: '函数' }),
      makeNote({ id: 'a', title: '光合作用', text: '叶绿体' })
    ]
    const blankResults = scoreSimilarNotes(blankTarget, candidates, { limit: 10 })
    // Zero-score candidates are kept and still deterministically ordered by id.
    expect(blankResults.map((result) => result.note.id)).toEqual(['a', 'b'])
    expect(blankResults.every((result) => result.score === 0)).toBe(true)
    expect(blankResults.every((result) => result.shared.length === 0)).toBe(true)

    const blankCandidate = makeNote({ id: 'blank_candidate', title: ' ', text: '！！！！' })
    const [match] = scoreSimilarNotes(target, [blankCandidate])
    expect(match.score).toBe(0)
    expect(match.shared).toEqual([])
  })

  it('weights subject, knowledge point and tag fields above a bare content match', () => {
    const weightedTarget = makeNote({
      id: 'target',
      title: '导数的几何意义',
      summary: '导数与切线斜率',
      subjects: ['数学'],
      knowledgePoints: ['导数'],
      tags: ['易错题'],
      text: '函数在某点的导数等于切线斜率。'
    })
    const base = makeNote({
      id: 'base',
      title: '导数的几何意义',
      summary: '导数与切线斜率',
      text: '函数在某点的导数等于切线斜率。'
    })
    const withSubject = { ...base, id: 'with_subject', subjects: ['数学'] }
    const withKnowledgePoint = { ...base, id: 'with_kp', knowledgePoints: ['导数'] }
    const withTag = { ...base, id: 'with_tag', tags: ['易错题'] }

    const results = scoreSimilarNotes(
      weightedTarget,
      [base, withSubject, withKnowledgePoint, withTag],
      { limit: 10 }
    )
    const scores = new Map(results.map((result) => [result.note.id, result.score]))
    const baseScore = scores.get('base')!

    expect(scores.get('with_subject')!).toBeGreaterThan(baseScore)
    expect(scores.get('with_kp')!).toBeGreaterThan(baseScore)
    expect(scores.get('with_tag')!).toBeGreaterThan(baseScore)

    const sharedById = new Map(results.map((result) => [result.note.id, result.shared]))
    expect(sharedById.get('with_subject')).toContain('数学')
    expect(sharedById.get('with_kp')).toContain('导数')
    expect(sharedById.get('with_tag')).toContain('易错题')
  })

  it('lets callers override field weights', () => {
    const weightedTarget = makeNote({
      id: 'target',
      title: '导数与切线',
      subjects: ['数学'],
      text: '函数单调性'
    })
    const subjectOnly = makeNote({ id: 'subject_only', title: '', subjects: ['数学'] })
    const titleOnly = makeNote({ id: 'title_only', title: '导数与切线' })

    const metadataOnly = scoreSimilarNotes(weightedTarget, [subjectOnly, titleOnly], {
      limit: 10,
      weights: { title: 0, summary: 0, text: 0 }
    })
    const scores = new Map(metadataOnly.map((result) => [result.note.id, result.score]))

    expect(scores.get('subject_only')!).toBeGreaterThan(0)
    expect(scores.get('title_only')!).toBe(0)
  })

  it('is deterministic and gives score 1 to identical content under another id', () => {
    const base = makeNote({
      id: 'a',
      title: '导数的几何意义',
      summary: '切线斜率',
      subjects: ['数学'],
      knowledgePoints: ['导数'],
      tags: ['易错题'],
      text: '函数在某点的导数等于切线斜率。'
    })
    const copy = { ...base, id: 'b' }
    const candidates = [unrelated, related, copy, somewhatRelated]

    const first = scoreSimilarNotes(base, candidates, { limit: 10 })
    const second = scoreSimilarNotes(base, candidates, { limit: 10 })

    expect(first.map((result) => [result.note.id, result.score])).toEqual(
      second.map((result) => [result.note.id, result.score])
    )
    expect(first.map((result) => result.shared)).toEqual(second.map((result) => result.shared))

    const identical = first.find((result) => result.note.id === 'b')!
    expect(identical.score).toBeCloseTo(1, 10)
    expect(identical.shared).toContain('导数')
  })
})

describe('findSimilarMistakes', () => {
  const target = makeNote({
    id: 'm_target',
    title: '利用导数判断函数单调性',
    summary: '根据导数的正负判断单调区间',
    subjects: ['数学'],
    knowledgePoints: ['导数', '函数单调性'],
    tags: ['易错题'],
    types: ['mistake'],
    text: '若导数大于零，则函数在该区间单调递增。'
  })

  const selfDuplicate = makeNote({
    id: 'm_target',
    title: '利用导数判断函数单调性',
    subjects: ['数学'],
    knowledgePoints: ['导数', '函数单调性'],
    types: ['mistake'],
    text: '若导数大于零，则函数在该区间单调递增。'
  })

  // The most similar candidate overall, but it is not a mistake note.
  const similarRegular = makeNote({
    id: 'regular_clone',
    title: '利用导数判断函数单调性',
    summary: '根据导数的正负判断单调区间',
    subjects: ['数学'],
    knowledgePoints: ['导数', '函数单调性'],
    tags: ['易错题'],
    types: ['detail_note'],
    text: '若导数大于零，则函数在该区间单调递增。'
  })

  const similarMistake = makeNote({
    id: 'mistake_similar',
    title: '导数与函数的单调性',
    summary: '导数正负与单调区间',
    subjects: ['数学'],
    knowledgePoints: ['导数', '函数单调性'],
    types: ['mistake', 'detail_note'],
    text: '导数小于零时函数单调递减。'
  })

  const unrelatedMistake = makeNote({
    id: 'mistake_unrelated',
    title: '牛顿第二定律的应用',
    subjects: ['物理'],
    knowledgePoints: ['牛顿第二定律'],
    types: ['mistake'],
    text: '物体的加速度与所受合力成正比。'
  })

  it('only considers candidates whose types include mistake and excludes the target', () => {
    const results = findSimilarMistakes(
      target,
      [selfDuplicate, similarRegular, similarMistake, unrelatedMistake],
      10
    )

    expect(results.map((result) => result.note.id)).toEqual([
      'mistake_similar',
      'mistake_unrelated'
    ])
    expect(results.every((result) => isMistakeNote(result.note))).toBe(true)
    expect(results.every((result) => result.note.id !== target.id)).toBe(true)
    expect(results.find((result) => result.note.id === 'regular_clone')).toBeUndefined()
    expect(results[0].score).toBeGreaterThan(0)
    expect(results[0].shared).toContain('导数')
    // Same type alone ("mistake") is not a similarity signal.
    expect(results[1].score).toBe(0)
  })

  it('uses the same result shape as scoreSimilarNotes', () => {
    const [mistakeResult] = findSimilarMistakes(target, [similarMistake], 1)
    const [allResult] = scoreSimilarNotes(target, [similarMistake], { limit: 1 })

    expect(Object.keys(mistakeResult).sort()).toEqual(Object.keys(allResult).sort())
    expect(mistakeResult.note).toBe(similarMistake)
    expect(mistakeResult.score).toBeCloseTo(allResult.score, 12)
    expect(mistakeResult.shared).toEqual(allResult.shared)
  })

  it('defaults to 5 results, ties by id, and respects an explicit limit', () => {
    const mistakeTarget = makeNote({ id: 'target', title: '导数与切线', types: ['mistake'] })
    const ids = ['m7', 'm2', 'm5', 'm1', 'm6', 'm3', 'm4']
    const candidates = [
      ...ids.map((id) => makeNote({ id, title: '导数与切线', types: ['mistake'] })),
      makeNote({ id: 'regular', title: '导数与切线', types: ['detail_note'] })
    ]

    const defaults = findSimilarMistakes(mistakeTarget, candidates)
    expect(defaults).toHaveLength(5)
    expect(defaults.map((result) => result.note.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])

    expect(findSimilarMistakes(mistakeTarget, candidates, 2).map((result) => result.note.id)).toEqual([
      'm1',
      'm2'
    ])
    expect(findSimilarMistakes(mistakeTarget, candidates, 0)).toEqual([])
    expect(findSimilarMistakes(mistakeTarget, [])).toEqual([])
  })

  it('detects the mistake type tolerantly', () => {
    expect(isMistakeNote(makeNote({ id: 'a', types: ['mistake'] }))).toBe(true)
    expect(isMistakeNote(makeNote({ id: 'b', types: [' MISTAKE '] }))).toBe(true)
    expect(isMistakeNote(makeNote({ id: 'c', types: ['detail_note'] }))).toBe(false)
    expect(isMistakeNote(makeNote({ id: 'd' }))).toBe(false)
  })
})
